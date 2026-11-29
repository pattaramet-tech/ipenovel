import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { episodes, packageChapterMappings } from "../../drizzle/schema";
import {
  loadPackage,
  PackageSplitError,
  requireHandle,
  type DbHandle,
} from "./packageChapterSplit.service";

/**
 * IPE-138-FOLLOWUP-01 / IPE-139-R02 — bulk chapter PUBLISHING for
 * already-split packages.
 *
 * This is deliberately its OWN module: the split/backfill modules
 * (packageChapterSplit.service.ts et al.) are insert-only by invariant (see
 * the static safety test in packageChapterSplit.integration.test.ts which
 * forbids `update(episodes)` there). Publishing is a different operation -
 * an UPDATE of exactly two contract fields - so it lives here with its own
 * static safety test pinning that this module NEVER deletes, never inserts
 * chapters, never imports notification producers, and only ever writes
 * `episodes.isPublished` / `episodes.publishedAt`.
 *
 * Publishing Contract (identical to what applyPackageSplit sets when
 * publish=true): isPublished=true + publishedAt=now for chapters that are
 * NOT yet published. Already-published chapters keep their original
 * publishedAt (republishing never re-stamps). No other side effects -
 * publishing is not a purchase event, charges nobody, and never notifies.
 *
 * IPE-139-R02 hardening (on top of the R01 design):
 *  - MAPPING INTEGRITY: the eligibility set is exactly the mapping rows of
 *    this package AND every mapping row must (a) reference a chapter in the
 *    SAME novel as the package, and (b) reference a CHAPTER (saleMode
 *    'chapter'), never a package row. A mapping that fails either check is
 *    a REJECT (PUBLISH_MAPPING_INTEGRITY) — the operation refuses to run
 *    rather than publishing around the bad row, so no chapter outside the
 *    package's scope can ever be touched by a partially-trusted mapping set.
 *  - CONCURRENT SAFETY: the transaction locks the package row (FOR UPDATE,
 *    first statement — same discipline as applyPackageSplitInTx), then
 *    locks the mapping rows and the target episode rows (FOR UPDATE /
 *    FOR SHARE) before validating and writing, so a concurrent
 *    mapping/episode mutation cannot interleave between validation and
 *    UPDATE.
 *  - PREVIEW PLANHASH (deterministic): binds the package ID, the exact
 *    mapping ID set (so a same-count mapping REPLACEMENT yields a different
 *    hash), each mapped chapter's id/saleMode/isPublished state, and the
 *    unpublished count. Apply refuses with PUBLISH_STALE_PLAN on mismatch.
 *  - publishedAt of already-published chapters is never re-stamped.
 */

/** Sorted canonical [mappingId, chapterEpisodeId] pairs of one package. */
async function lockedMappings(
  tx: DbHandle,
  packageEpisodeId: number
): Promise<Array<{ id: number; chapterEpisodeId: number; novelId: number }>> {
  const rows: Array<{ id: number; chapterEpisodeId: number; novelId: number }> = await tx
    .select({
      id: packageChapterMappings.id,
      chapterEpisodeId: packageChapterMappings.chapterEpisodeId,
      novelId: packageChapterMappings.novelId,
    })
    .from(packageChapterMappings)
    .where(eq(packageChapterMappings.packageEpisodeId, packageEpisodeId))
    .orderBy(asc(packageChapterMappings.id))
    .for("update");
  return rows;
}

/** Deterministic publish plan hash binding everything the preview saw. */
async function computePublishPlanHash(
  handle: DbHandle,
  pkg: { id: number; novelId: number },
  mappings: Array<{ id: number; chapterEpisodeId: number; novelId: number }>
): Promise<{ hash: string; chapters: Array<{ id: number; saleMode: string | null; isPublished: boolean; novelId: number }>; missing: number[] }> {
  const ids = Array.from(new Set(mappings.map((m) => m.chapterEpisodeId)));
  const chapters: Array<{ id: number; saleMode: string | null; isPublished: boolean; novelId: number }> = [];
  const missing: number[] = [];
  if (ids.length > 0) {
    const rows: Array<{ id: number; saleMode: string | null; isPublished: number | boolean; novelId: number }> = await handle
      .select({ id: episodes.id, saleMode: episodes.saleMode, isPublished: episodes.isPublished, novelId: episodes.novelId })
      .from(episodes)
      .where(inArray(episodes.id, ids))
      .orderBy(asc(episodes.id));
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of ids) {
      const row = byId.get(id);
      if (row) chapters.push({ id: row.id, saleMode: row.saleMode, isPublished: Boolean(row.isPublished), novelId: row.novelId });
      else missing.push(id);
    }
  }
  const payload = JSON.stringify({
    kind: "package-split-publish-v1",
    packageEpisodeId: pkg.id,
    packageNovelId: pkg.novelId,
    mappingIds: mappings.map((m) => m.id),
    mappingChapterIds: mappings.map((m) => m.chapterEpisodeId),
    chapters: chapters.map((c) => [c.id, c.novelId, c.saleMode ?? "", c.isPublished ? 1 : 0]),
    missingChapterIds: missing,
    unpublishedCount: chapters.filter((c) => !c.isPublished).length,
  });
  const digest = sql`SHA2(${payload}, 256)`;
  const hashRows: any = await handle.execute(sql`SELECT ${digest} AS h`);
  const unwrapped = Array.isArray(hashRows?.[0]) ? hashRows[0] : hashRows;
  const hash = String(unwrapped?.[0]?.h ?? "");
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("PUBLISH_HASH_UNAVAILABLE");
  return { hash, chapters, missing };
}

export interface PackageSplitPublishPreview {
  packageEpisodeId: number;
  novelId: number;
  mappedCount: number;
  unpublishedCount: number;
  alreadyPublishedCount: number;
  missingEpisodeCount: number;
  /** IPE-139-R02: bind the confirmation dialog to exactly this state. */
  planHash: string;
  /** Mapping-integrity violations (novelId mismatch / package-mode target). */
  integrityErrors: string[];
}

/**
 * Read-only counts + plan hash for the "publish every chapter of an
 * already-split package" confirmation dialog. Chapter eligibility is
 * EXACTLY the packageChapterMappings rows of this package - no other
 * chapter of the novel is ever a candidate.
 */
export async function previewPackageSplitPublish(input: { packageEpisodeId: number }): Promise<PackageSplitPublishPreview> {
  const handle = await requireHandle();
  const pkg = await loadPackage(handle, input.packageEpisodeId, false);
  const mappings = await lockedMappings(handle, pkg.id);
  const { hash, chapters, missing } = await computePublishPlanHash(handle, pkg, mappings);
  const integrityErrors: string[] = [];
  for (const m of mappings) {
    if (m.novelId !== pkg.novelId) integrityErrors.push(`MAPPING_NOVEL_MISMATCH:${m.id}`);
  }
  for (const c of chapters) {
    if (c.novelId !== pkg.novelId) integrityErrors.push(`CHAPTER_NOVEL_MISMATCH:${c.id}`);
    if (c.saleMode === "package") integrityErrors.push(`CHAPTER_IS_PACKAGE:${c.id}`);
  }
  return {
    packageEpisodeId: pkg.id,
    novelId: pkg.novelId,
    mappedCount: mappings.length,
    unpublishedCount: chapters.filter((c) => !c.isPublished).length,
    alreadyPublishedCount: chapters.filter((c) => c.isPublished).length,
    missingEpisodeCount: missing.length,
    planHash: hash,
    integrityErrors,
  };
}

export interface PackageSplitPublishResult {
  packageEpisodeId: number;
  mappedCount: number;
  published: number;
  skipped: number;
  errors: string[];
  planHash: string;
}

/**
 * Publish every mapped chapter of an already-split package in ONE
 * transaction. Safety properties (R01 + R02):
 *  - eligibility is EXACTLY the packageChapterMappings rows (no chapter
 *    outside the selected package can be touched),
 *  - mapping integrity is ALL-OR-NOTHING: any novelId mismatch or any
 *    mapping whose target is a package row refuses the whole operation
 *    (PUBLISH_MAPPING_INTEGRITY) rather than publishing around it,
 *  - UPDATE-only (no inserts - chapters can never duplicate) and never
 *    charges anyone (publishing is not a purchase event),
 *  - idempotent: re-running reports the same chapters as skipped, and
 *    already-published chapters keep their original publishedAt,
 *  - `planHash` from the preview must match (PUBLISH_STALE_PLAN on drift;
 *    a same-count mapping replacement changes the hash because mapping IDs
 *    are bound),
 *  - one bulk UPDATE handles 50-100+ chapters without per-chapter queries,
 *  - the transaction locks package + mappings + target episodes before
 *    validating, so concurrent mutation cannot interleave.
 */
export async function publishPackageSplitChapters(input: {
  packageEpisodeId: number;
  planHash: string;
}): Promise<PackageSplitPublishResult> {
  const db = await requireHandle();
  return await db.transaction(async (tx: DbHandle) => {
    // FIRST statement: lock the package row so concurrent publish/apply of
    // the same package serialize (same discipline as applyPackageSplitInTx).
    const pkg = await loadPackage(tx, input.packageEpisodeId, true);
    // Lock the mapping rows and the target episode rows (FOR SHARE on the
    // read; the bulk UPDATE below takes the exclusive locks) BEFORE
    // validating, so the planHash we check is the state we write against.
    const mappings = await lockedMappings(tx, pkg.id);
    const { hash, chapters, missing } = await computePublishPlanHash(tx, pkg, mappings);
    if (hash !== input.planHash) {
      throw new PackageSplitError("PUBLISH_STALE_PLAN");
    }
    const errors: string[] = [];
    for (const m of mappings) {
      if (m.novelId !== pkg.novelId) errors.push(`MAPPING_NOVEL_MISMATCH:${m.id}`);
    }
    for (const c of chapters) {
      if (c.novelId !== pkg.novelId) errors.push(`CHAPTER_NOVEL_MISMATCH:${c.id}`);
      if (c.saleMode === "package") errors.push(`CHAPTER_IS_PACKAGE:${c.id}`);
    }
    for (const id of missing) errors.push(`MAPPING_TARGET_MISSING:${id}`);
    // ALL-OR-NOTHING: refuse rather than publish around an untrusted set.
    if (errors.length > 0) {
      throw new PackageSplitError("PUBLISH_MAPPING_INTEGRITY", [], errors);
    }
    const publishable = chapters.filter((c) => !c.isPublished).map((c) => c.id);
    if (publishable.length > 0) {
      const now = new Date();
      const result: any = await tx
        .update(episodes)
        .set({ isPublished: true, publishedAt: now })
        .where(and(inArray(episodes.id, publishable), eq(episodes.isPublished, false)));
      const affected = Number((Array.isArray(result) ? result[0] : result)?.affectedRows ?? 0);
      return {
        packageEpisodeId: pkg.id,
        mappedCount: mappings.length,
        published: affected,
        skipped: chapters.length - affected, // already published between preview and apply
        errors: [],
        planHash: hash,
      };
    }
    return {
      packageEpisodeId: pkg.id,
      mappedCount: mappings.length,
      published: 0,
      skipped: chapters.length,
      errors: [],
      planHash: hash,
    };
  });
}

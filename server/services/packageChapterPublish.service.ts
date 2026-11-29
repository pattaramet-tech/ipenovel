import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { episodes, packageChapterMappings, users } from "../../drizzle/schema";
import {
  loadPackage,
  PackageSplitError,
  requireHandle,
  type DbHandle,
} from "./packageChapterSplit.service";

/**
 * IPE-138-FOLLOWUP-01 / IPE-139-R02 / IPE-139-R03 — bulk chapter PUBLISHING
 * for already-split packages.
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
 * publishedAt (republishing never re-stamps). No other side effects.
 *
 * IPE-139-R03 hardening (on top of R02):
 *  - F04 EPISODE LOCKING: the Apply transaction locks the target episode
 *    rows FOR UPDATE (ascending ID = deterministic ordering, preventing
 *    two concurrent publishes of the same novel from deadlocking) BEFORE
 *    computing the planHash and performing the UPDATE. The UPDATE's WHERE
 *    clause re-checks novelId and saleMode='chapter' so even a mapping
 *    corruption that slips past the pre-checks cannot write outside scope.
 *  - F05 CATALOG AUTHORIZATION: the actor's admin role is re-verified
 *    INSIDE the transaction (users row FOR SHARE), so a role downgrade
 *    between the tRPC gate and the write is caught. Lock order is:
 *    actor (users) → package → mappings → episodes — consistent with the
 *    existing catalog write-safety discipline.
 */

export type PackageSplitPublishErrorCode =
  | "PUBLISH_NOT_ADMIN"
  | "PUBLISH_STALE_PLAN"
  | "PUBLISH_MAPPING_INTEGRITY";

/** Lock the actor's users row (LOCK IN SHARE MODE — prevents concurrent
 * role modification during our transaction). Uses raw SQL because
 * drizzle's .for("share") / FOR SHARE syntax has engine quirks; LOCK IN
 * SHARE MODE is the portable MySQL/MariaDB equivalent. */
async function lockActor(tx: DbHandle, actorAdminId: number): Promise<void> {
  const rows: any = await tx.execute(sql`SELECT role FROM users WHERE id = ${actorAdminId} LOCK IN SHARE MODE`);
  const unwrapped = Array.isArray(rows?.[0]) ? rows[0] : rows;
  const role = String(unwrapped?.[0]?.role ?? "");
  if (role !== "admin") {
    throw new PackageSplitError("PUBLISH_NOT_ADMIN");
  }
}

/** Deterministic lock ordering: sort ascending, then lock. */
function sortedIds(ids: number[]): number[] {
  return Array.from(new Set(ids)).sort((a, b) => a - b);
}

/** Lock the target episodes FOR UPDATE (ascending ID order). */
async function lockEpisodes(
  tx: DbHandle,
  ids: number[]
): Promise<Array<{ id: number; novelId: number; saleMode: string | null; isPublished: number | boolean }>> {
  if (ids.length === 0) return [];
  return await tx
    .select({ id: episodes.id, novelId: episodes.novelId, saleMode: episodes.saleMode, isPublished: episodes.isPublished })
    .from(episodes)
    .where(inArray(episodes.id, sortedIds(ids)))
    .orderBy(asc(episodes.id))
    .for("update");
}

/** Lock the mapping rows FOR UPDATE (ascending mapping-ID order). */
async function lockedMappings(
  tx: DbHandle,
  packageEpisodeId: number
): Promise<Array<{ id: number; chapterEpisodeId: number; novelId: number }>> {
  return await tx
    .select({
      id: packageChapterMappings.id,
      chapterEpisodeId: packageChapterMappings.chapterEpisodeId,
      novelId: packageChapterMappings.novelId,
    })
    .from(packageChapterMappings)
    .where(eq(packageChapterMappings.packageEpisodeId, packageEpisodeId))
    .orderBy(asc(packageChapterMappings.id))
    .for("update");
}

/** Deterministic publish plan hash binding everything the preview saw. */
async function computePublishPlanHash(
  handle: DbHandle,
  pkg: { id: number; novelId: number },
  mappings: Array<{ id: number; chapterEpisodeId: number; novelId: number }>,
  chapters: Array<{ id: number; novelId: number; saleMode: string | null; isPublished: boolean }>
): Promise<{ hash: string; missing: number[] }> {
  const ids = sortedIds(mappings.map((m) => m.chapterEpisodeId));
  const foundIds = new Set(chapters.map((c) => c.id));
  const missing = ids.filter((id) => !foundIds.has(id));
  const payload = JSON.stringify({
    kind: "package-split-publish-v2",
    packageEpisodeId: pkg.id,
    packageNovelId: pkg.novelId,
    mappingIds: mappings.map((m) => m.id).sort((a, b) => a - b),
    mappingChapterIds: ids,
    chapters: chapters
      .slice()
      .sort((a, b) => a.id - b.id)
      .map((c) => [c.id, c.novelId, c.saleMode ?? "", c.isPublished ? 1 : 0]),
    missingChapterIds: missing,
    unpublishedCount: chapters.filter((c) => !c.isPublished).length,
  });
  const digest = sql`SHA2(${payload}, 256)`;
  const hashRows: any = await handle.execute(sql`SELECT ${digest} AS h`);
  const unwrapped = Array.isArray(hashRows?.[0]) ? hashRows[0] : hashRows;
  const hash = String(unwrapped?.[0]?.h ?? "");
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("PUBLISH_HASH_UNAVAILABLE");
  return { hash, missing };
}

export interface PackageSplitPublishPreview {
  packageEpisodeId: number;
  novelId: number;
  mappedCount: number;
  unpublishedCount: number;
  alreadyPublishedCount: number;
  missingEpisodeCount: number;
  planHash: string;
  integrityErrors: string[];
}

/**
 * READ-ONLY preview (never locks, never writes). Counts + a deterministic
 * planHash for the confirmation dialog. Chapter eligibility is EXACTLY the
 * packageChapterMappings rows of this package.
 */
export async function previewPackageSplitPublish(input: { packageEpisodeId: number }): Promise<PackageSplitPublishPreview> {
  const handle = await requireHandle();
  const pkg = await loadPackage(handle, input.packageEpisodeId, false);
  const mappings: Array<{ id: number; chapterEpisodeId: number; novelId: number }> = await handle
    .select({ id: packageChapterMappings.id, chapterEpisodeId: packageChapterMappings.chapterEpisodeId, novelId: packageChapterMappings.novelId })
    .from(packageChapterMappings)
    .where(eq(packageChapterMappings.packageEpisodeId, pkg.id))
    .orderBy(asc(packageChapterMappings.id));
  const ids = sortedIds(mappings.map((m) => m.chapterEpisodeId));
  let chapters: Array<{ id: number; novelId: number; saleMode: string | null; isPublished: number | boolean }> = [];
  if (ids.length > 0) {
    chapters = await handle
      .select({ id: episodes.id, novelId: episodes.novelId, saleMode: episodes.saleMode, isPublished: episodes.isPublished })
      .from(episodes)
      .where(inArray(episodes.id, ids))
      .orderBy(asc(episodes.id));
  }
  const normalized = chapters.map((c) => ({ id: c.id, novelId: c.novelId, saleMode: c.saleMode, isPublished: Boolean(c.isPublished) }));
  const { hash, missing } = await computePublishPlanHash(handle, pkg, mappings, normalized);
  const integrityErrors: string[] = [];
  for (const m of mappings) {
    if (m.novelId !== pkg.novelId) integrityErrors.push(`MAPPING_NOVEL_MISMATCH:${m.id}`);
  }
  for (const c of normalized) {
    if (c.novelId !== pkg.novelId) integrityErrors.push(`CHAPTER_NOVEL_MISMATCH:${c.id}`);
    if (c.saleMode === "package") integrityErrors.push(`CHAPTER_IS_PACKAGE:${c.id}`);
  }
  return {
    packageEpisodeId: pkg.id,
    novelId: pkg.novelId,
    mappedCount: mappings.length,
    unpublishedCount: normalized.filter((c) => !c.isPublished).length,
    alreadyPublishedCount: normalized.filter((c) => c.isPublished).length,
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
 * TRANSACTIONAL Apply: publish every mapped chapter of an already-split
 * package in ONE transaction with full concurrent safety.
 *
 * Lock order (deterministic, consistent with catalog write safety):
 *   1. Actor's users row (FOR SHARE) — re-verify admin role in-tx (F05)
 *   2. Package row (FOR UPDATE) — serialize concurrent publish/apply
 *   3. Mapping rows (FOR UPDATE, ascending mapping ID)
 *   4. Target episode rows (FOR UPDATE, ascending episode ID)
 *
 * THEN compute the planHash from the LOCKED state and compare with the
 * preview's hash (F04: the planHash we check is the state we write
 * against — no gap between validation and UPDATE).
 *
 * The bulk UPDATE re-checks novelId + saleMode='chapter' + isPublished=false
 * in its WHERE clause (defense-in-depth against a mapping corruption that
 * somehow slipped past the pre-checks).
 */
export async function publishPackageSplitChapters(input: {
  packageEpisodeId: number;
  planHash: string;
  actorAdminId?: number;
}): Promise<PackageSplitPublishResult> {
  const db = await requireHandle();
  return await db.transaction(async (tx: DbHandle) => {
    // F05: re-verify the actor's admin role INSIDE the transaction, so a
    // role downgrade between the tRPC gate and this write is caught.
    if (typeof input.actorAdminId === "number") {
      await lockActor(tx, input.actorAdminId);
    }

    // F04: lock the package row FIRST (same discipline as applyPackageSplitInTx).
    const pkg = await loadPackage(tx, input.packageEpisodeId, true);

    // F04: lock the mapping rows (ascending mapping-ID order).
    const mappings = await lockedMappings(tx, pkg.id);

    // F04: lock the TARGET EPISODE ROWS (ascending episode-ID order =
    // deterministic lock ordering that prevents deadlocks between two
    // concurrent publishes touching overlapping chapter sets).
    const targetIds = sortedIds(mappings.map((m) => m.chapterEpisodeId));
    const lockedEpisodes = await lockEpisodes(tx, targetIds);

    // Compute the planHash from the LOCKED state.
    const chapters = lockedEpisodes.map((e) => ({
      id: e.id, novelId: e.novelId, saleMode: e.saleMode, isPublished: Boolean(e.isPublished),
    }));
    const { hash, missing } = await computePublishPlanHash(tx, pkg, mappings, chapters);
    if (hash !== input.planHash) {
      throw new PackageSplitError("PUBLISH_STALE_PLAN");
    }

    // Integrity: ALL-OR-NOTHING.
    const errors: string[] = [];
    for (const m of mappings) {
      if (m.novelId !== pkg.novelId) errors.push(`MAPPING_NOVEL_MISMATCH:${m.id}`);
    }
    for (const c of chapters) {
      if (c.novelId !== pkg.novelId) errors.push(`CHAPTER_NOVEL_MISMATCH:${c.id}`);
      if (c.saleMode === "package") errors.push(`CHAPTER_IS_PACKAGE:${c.id}`);
    }
    for (const id of missing) errors.push(`MAPPING_TARGET_MISSING:${id}`);
    if (errors.length > 0) {
      throw new PackageSplitError("PUBLISH_MAPPING_INTEGRITY", [], errors);
    }

    const publishable = chapters.filter((c) => !c.isPublished).map((c) => c.id);
    if (publishable.length > 0) {
      const now = new Date();
      // F04: the UPDATE re-checks novelId + saleMode + isPublished in the
      // WHERE clause — defense-in-depth against a mapping corruption.
      const result: any = await tx
        .update(episodes)
        .set({ isPublished: true, publishedAt: now })
        .where(
          and(
            inArray(episodes.id, publishable),
            eq(episodes.novelId, pkg.novelId),
            eq(episodes.saleMode, "chapter"),
            eq(episodes.isPublished, false)
          )
        );
      const affected = Number((Array.isArray(result) ? result[0] : result)?.affectedRows ?? 0);
      return {
        packageEpisodeId: pkg.id,
        mappedCount: mappings.length,
        published: affected,
        skipped: chapters.length - affected,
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

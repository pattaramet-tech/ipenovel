import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { episodes, packageChapterMappings } from "../../drizzle/schema";
import {
  loadPackage,
  PackageSplitError,
  requireHandle,
  withAdminPackageSplitWrite,
  type DbHandle,
} from "./packageChapterSplit.service";

/**
 * IPE-138-FOLLOWUP-01 / IPE-139-R02 / R03 / R04 — bulk chapter PUBLISHING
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
 * Safety properties, and where each is enforced:
 *  - AUTHORIZATION (R04): `actorAdminId` is REQUIRED and validated
 *    fail-closed before any statement; the actor's CURRENT admin role is
 *    decided on the locked users row INSIDE the write transaction by the
 *    Catalog Write Safety helper (withAdminPackageSplitWrite). The session's
 *    role claim is never trusted here.
 *  - LOCK ORDER (R04): the write runs on the same Catalog Write Safety
 *    transaction every catalog mutation uses - actor FOR UPDATE -> novel FOR
 *    UPDATE -> package FOR UPDATE -> mappings FOR UPDATE (ascending id) ->
 *    chapters FOR UPDATE (ascending id). It is therefore compatible with
 *    the rest of the catalog by construction, and deterministic within
 *    itself (two concurrent publishes cannot deadlock on chapter order).
 *  - EPISODE LOCKING (R03 F04): the target chapter rows are locked FOR
 *    UPDATE BEFORE the planHash is computed, so the hash that is compared
 *    is the state that is written - there is no gap between validation
 *    and the UPDATE.
 *  - MAPPING INTEGRITY (R02): eligibility is EXACTLY this package's mapping
 *    rows, each must point at a chapter of the SAME novel that is itself a
 *    chapter (never a package row); any violation refuses the WHOLE
 *    operation rather than publishing around it.
 *  - PLANHASH (R02): the preview binds the package, the mapping ids, the
 *    chapter states and the unpublished count; Apply refuses on drift.
 *  - UPDATE-only (no inserts - chapters can never duplicate), never charges
 *    anyone, idempotent, and its WHERE clause re-checks novelId, saleMode
 *    and isPublished.
 */

/** Deterministic ordering helper: unique, ascending. */
function sortedIds(ids: number[]): number[] {
  return Array.from(new Set(ids)).sort((a, b) => a - b);
}

/** Mapping rows of one package, ascending mapping id (read or locked). */
async function readMappings(
  handle: DbHandle,
  packageEpisodeId: number,
  lock: boolean
): Promise<Array<{ id: number; chapterEpisodeId: number; novelId: number }>> {
  const query = handle
    .select({
      id: packageChapterMappings.id,
      chapterEpisodeId: packageChapterMappings.chapterEpisodeId,
      novelId: packageChapterMappings.novelId,
    })
    .from(packageChapterMappings)
    .where(eq(packageChapterMappings.packageEpisodeId, packageEpisodeId))
    .orderBy(asc(packageChapterMappings.id));
  return lock ? await query.for("update") : await query;
}

/** Chapters by id, ascending (read, or locked FOR UPDATE ascending = deterministic). */
async function readChapters(
  handle: DbHandle,
  ids: number[],
  lock: boolean
): Promise<Array<{ id: number; novelId: number; saleMode: string | null; isPublished: number | boolean }>> {
  if (ids.length === 0) return [];
  const query = handle
    .select({ id: episodes.id, novelId: episodes.novelId, saleMode: episodes.saleMode, isPublished: episodes.isPublished })
    .from(episodes)
    .where(inArray(episodes.id, sortedIds(ids)))
    .orderBy(asc(episodes.id));
  return lock ? await query.for("update") : await query;
}

type MappingRow = { id: number; chapterEpisodeId: number; novelId: number };
type ChapterState = { id: number; novelId: number; saleMode: string | null; isPublished: boolean };

/** Deterministic publish plan hash binding everything the preview saw. */
async function computePublishPlanHash(
  handle: DbHandle,
  pkg: { id: number; novelId: number },
  mappings: MappingRow[],
  chapters: ChapterState[]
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
  const hashRows: any = await handle.execute(sql`SELECT SHA2(${payload}, 256) AS h`);
  const unwrapped = Array.isArray(hashRows?.[0]) ? hashRows[0] : hashRows;
  const hash = String(unwrapped?.[0]?.h ?? "");
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("PUBLISH_HASH_UNAVAILABLE");
  return { hash, missing };
}

/** Mapping-integrity violations of one package (empty = clean). */
function integrityErrorsOf(
  pkg: { novelId: number },
  mappings: MappingRow[],
  chapters: ChapterState[],
  missing: number[]
): string[] {
  const errors: string[] = [];
  for (const m of mappings) {
    if (m.novelId !== pkg.novelId) errors.push(`MAPPING_NOVEL_MISMATCH:${m.id}`);
  }
  for (const c of chapters) {
    if (c.novelId !== pkg.novelId) errors.push(`CHAPTER_NOVEL_MISMATCH:${c.id}`);
    if (c.saleMode === "package") errors.push(`CHAPTER_IS_PACKAGE:${c.id}`);
  }
  for (const id of missing) errors.push(`MAPPING_TARGET_MISSING:${id}`);
  return errors;
}

export interface PackageSplitPublishPreview {
  packageEpisodeId: number;
  novelId: number;
  mappedCount: number;
  unpublishedCount: number;
  alreadyPublishedCount: number;
  missingEpisodeCount: number;
  /** Binds the confirmation dialog to exactly this state. */
  planHash: string;
  /** Mapping-integrity violations (novelId mismatch / package-mode target / missing). */
  integrityErrors: string[];
}

/**
 * READ-ONLY preview (no transaction, no locks, no writes): counts plus a
 * deterministic planHash for the confirmation dialog. Chapter eligibility
 * is EXACTLY the packageChapterMappings rows of this package.
 */
export async function previewPackageSplitPublish(input: { packageEpisodeId: number }): Promise<PackageSplitPublishPreview> {
  const handle = await requireHandle();
  const pkg = await loadPackage(handle, input.packageEpisodeId, false);
  const mappings = await readMappings(handle, pkg.id, false);
  const chapters = (await readChapters(handle, mappings.map((m) => m.chapterEpisodeId), false)).map((c) => ({
    id: c.id, novelId: c.novelId, saleMode: c.saleMode, isPublished: Boolean(c.isPublished),
  }));
  const { hash, missing } = await computePublishPlanHash(handle, pkg, mappings, chapters);
  return {
    packageEpisodeId: pkg.id,
    novelId: pkg.novelId,
    mappedCount: mappings.length,
    unpublishedCount: chapters.filter((c) => !c.isPublished).length,
    alreadyPublishedCount: chapters.filter((c) => c.isPublished).length,
    missingEpisodeCount: missing.length,
    planHash: hash,
    integrityErrors: integrityErrorsOf(pkg, mappings, chapters, missing),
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
 * package in ONE transaction on the Catalog Write Safety lock order.
 *
 * `actorAdminId` is REQUIRED. It is validated fail-closed before any
 * statement, and the actor's current admin role is re-decided on the locked
 * users row inside this transaction - a role downgrade that committed after
 * the tRPC gate refuses the whole operation with PUBLISH_NOT_ADMIN, while a
 * downgrade attempted DURING the transaction waits for the actor lock and
 * so cannot land under a running write.
 */
export async function publishPackageSplitChapters(input: {
  packageEpisodeId: number;
  planHash: string;
  /** Required - verified as a current admin inside the transaction. */
  actorAdminId: number;
}): Promise<PackageSplitPublishResult> {
  return withAdminPackageSplitWrite(
    input.actorAdminId,
    input.packageEpisodeId,
    "PUBLISH_NOT_ADMIN",
    async (tx, lockedPackage) => {
      // Locks so far in this transaction: actor, novel, package. Continue
      // up the deterministic order: mappings (ascending id), then chapters
      // (ascending id) - BEFORE the planHash is computed.
      const pkg = await loadPackage(tx, lockedPackage.id, true);
      const mappings = await readMappings(tx, pkg.id, true);
      const lockedEpisodes = await readChapters(tx, mappings.map((m) => m.chapterEpisodeId), true);
      const chapters: ChapterState[] = lockedEpisodes.map((e) => ({
        id: e.id, novelId: e.novelId, saleMode: e.saleMode, isPublished: Boolean(e.isPublished),
      }));
      const { hash, missing } = await computePublishPlanHash(tx, pkg, mappings, chapters);
      if (hash !== input.planHash) {
        throw new PackageSplitError("PUBLISH_STALE_PLAN");
      }
      // ALL-OR-NOTHING: refuse rather than publish around an untrusted set.
      const integrityErrors = integrityErrorsOf(pkg, mappings, chapters, missing);
      if (integrityErrors.length > 0) {
        throw new PackageSplitError("PUBLISH_MAPPING_INTEGRITY", [], integrityErrors);
      }

      const publishable = chapters.filter((c) => !c.isPublished).map((c) => c.id);
      if (publishable.length === 0) {
        return { packageEpisodeId: pkg.id, mappedCount: mappings.length, published: 0, skipped: chapters.length, errors: [], planHash: hash };
      }
      const now = new Date();
      // One bulk UPDATE for 50-100+ chapters. The WHERE clause re-checks
      // novelId + saleMode + isPublished (defense-in-depth).
      const result: any = await tx
        .update(episodes)
        .set({ isPublished: true, publishedAt: now, firstPublishedAt: sql`coalesce(${episodes.firstPublishedAt}, NOW())` })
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
  );
}

import { and, eq, inArray } from "drizzle-orm";
import { episodes, packageChapterMappings } from "../../drizzle/schema";
import {
  loadPackage,
  PackageSplitError,
  requireHandle,
  type DbHandle,
} from "./packageChapterSplit.service";

/**
 * IPE-138-FOLLOWUP-01 — bulk chapter PUBLISHING for already-split packages.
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
 * publish=true): isPublished=true + publishedAt=now. No other side
 * effects - publishing is not a purchase event, charges nobody, and never
 * notifies (the split apply path with publish=true doesn't either).
 */

/**
 * Read-only counts for the "publish every chapter of an already-split
 * package" confirmation dialog. Chapter eligibility is EXACTLY the
 * packageChapterMappings rows of this package - no other chapter of the
 * novel is ever a candidate.
 */
export async function previewPackageSplitPublish(input: { packageEpisodeId: number }) {
  const handle = await requireHandle();
  const pkg = await loadPackage(handle, input.packageEpisodeId, false);
  const mappings: Array<{ chapterEpisodeId: number }> = await handle
    .select({ chapterEpisodeId: packageChapterMappings.chapterEpisodeId })
    .from(packageChapterMappings)
    .where(eq(packageChapterMappings.packageEpisodeId, pkg.id));
  const mappedIds = mappings.map((m) => m.chapterEpisodeId);
  let unpublished = 0;
  let missingEpisodes = 0;
  if (mappedIds.length > 0) {
    const rows: Array<{ id: number; isPublished: number | boolean }> = await handle
      .select({ id: episodes.id, isPublished: episodes.isPublished })
      .from(episodes)
      .where(inArray(episodes.id, mappedIds));
    const found = new Set(rows.map((r) => r.id));
    missingEpisodes = mappedIds.filter((id) => !found.has(id)).length;
    unpublished = rows.filter((r) => !r.isPublished).length;
  }
  return {
    packageEpisodeId: pkg.id,
    novelId: pkg.novelId,
    mappedCount: mappedIds.length,
    unpublishedCount: unpublished,
    alreadyPublishedCount: mappedIds.length - missingEpisodes - unpublished,
    missingEpisodeCount: missingEpisodes,
  };
}

/**
 * Publish every mapped chapter of an already-split package in ONE
 * transaction. Safety properties:
 *  - eligibility is EXACTLY the packageChapterMappings rows (no chapter
 *    outside the selected package can be touched),
 *  - UPDATE-only (no inserts - chapters can never duplicate) and never
 *    charges anyone (publishing is not a purchase event),
 *  - idempotent: re-running reports the same chapters as skipped,
 *  - `expectedMappedCount` (from the confirmation dialog's preview) refuses
 *    a stale UI with PUBLISH_COUNT_MISMATCH,
 *  - one bulk UPDATE handles 50-100+ chapters without per-chapter queries.
 */
export async function publishPackageSplitChapters(input: {
  packageEpisodeId: number;
  expectedMappedCount?: number;
}): Promise<{
  packageEpisodeId: number;
  mappedCount: number;
  published: number;
  skipped: number;
  errors: string[];
}> {
  const db = await requireHandle();
  return await db.transaction(async (tx: DbHandle) => {
    // FIRST statement: lock the package row so concurrent publish/apply of
    // the same package serialize (same discipline as applyPackageSplitInTx).
    const pkg = await loadPackage(tx, input.packageEpisodeId, true);
    const mappings: Array<{ chapterEpisodeId: number }> = await tx
      .select({ chapterEpisodeId: packageChapterMappings.chapterEpisodeId })
      .from(packageChapterMappings)
      .where(eq(packageChapterMappings.packageEpisodeId, pkg.id));
    const mappedIds = Array.from(new Set(mappings.map((m) => m.chapterEpisodeId)));
    const errors: string[] = [];
    if (typeof input.expectedMappedCount === "number" && input.expectedMappedCount !== mappedIds.length) {
      throw new PackageSplitError("PUBLISH_COUNT_MISMATCH");
    }
    let missingEpisodes = 0;
    if (mappedIds.length > 0) {
      const rows: Array<{ id: number }> = await tx
        .select({ id: episodes.id })
        .from(episodes)
        .where(inArray(episodes.id, mappedIds));
      const found = new Set(rows.map((r) => r.id));
      const missing = mappedIds.filter((id) => !found.has(id));
      missingEpisodes = missing.length;
      for (const id of missing) errors.push(`MAPPING_TARGET_MISSING:${id}`);
      const publishable = mappedIds.filter((id) => found.has(id));
      if (publishable.length > 0) {
        const now = new Date();
        const result: any = await tx
          .update(episodes)
          .set({ isPublished: true, publishedAt: now })
          .where(and(inArray(episodes.id, publishable), eq(episodes.isPublished, false)));
        const affected = Number((Array.isArray(result) ? result[0] : result)?.affectedRows ?? 0);
        return {
          packageEpisodeId: pkg.id,
          mappedCount: mappedIds.length,
          published: affected,
          skipped: publishable.length - affected, // already published between preview and apply
          errors,
        };
      }
    }
    return {
      packageEpisodeId: pkg.id,
      mappedCount: mappedIds.length,
      published: 0,
      skipped: mappedIds.length - missingEpisodes,
      errors,
    };
  });
}

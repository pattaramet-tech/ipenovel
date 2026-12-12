import { and, eq, sql } from "drizzle-orm";
import {
  adminGiftEntitlements,
  cartItems,
  type Episode,
  episodePurchases,
  orderItems,
  packageChapterMappings,
  packageUpgradeCreditItems,
  purchases,
  readingProgress,
  workspaceEditorialEpisodeStages,
} from "../../drizzle/schema";
import { RANGE_EPISODE_NUMBER_PATTERN } from "./readerService";

/**
 * IPE-PLUGIN-002C-R1: the transactional mutation guard for EPISODE rows.
 *
 * It answers one question inside the caller's transaction: may this episode
 * row be changed as a DRAFT? The answer is a positive proof, so anything that
 * is not proven safe is refused:
 *
 *   EPISODE_NOT_DRAFT          it is published, or ever was (firstPublishedAt
 *                              is never cleared, so an unpublish cannot hide it)
 *   EPISODE_PURCHASED          a purchase, order line, cart line or package-
 *                              upgrade credit names it - any channel, any status
 *   EPISODE_ENTITLED           an administrator granted it to a reader
 *   EPISODE_PACKAGE            it is a package, or is mapped into one (as the
 *                              chapter or as the package)
 *   EPISODE_LEGACY_FILE        it carries a legacy file: its text is not the
 *                              caller's to change
 *   EPISODE_IN_EDITORIAL_FLOW  it was staged through Writer Studio: the staged
 *                              hashes and the controlled publish own it
 *
 * Why every table read is a LOCKING read. Three ways a reader gains an
 * episode never lock the episode row - the wallet purchase (the publication
 * check runs before its transaction), the payment approval (no publication
 * re-check at all) and the administrator gift (a plain read). The caller
 * holds the episode row, which serializes it against every publish path, but
 * a purchase that commits DURING the caller's transaction would otherwise be
 * invisible: under REPEATABLE READ a plain SELECT answers from the snapshot
 * taken when the transaction started. `FOR UPDATE` reads the latest committed
 * rows and holds the index range of this episode id, so an entitlement insert
 * for this episode waits until the caller commits. The two are therefore
 * serialized: either the entitlement is there and the write is refused, or
 * the write is over before the entitlement comes into existence. Content
 * never changes under an entitlement that already exists.
 *
 * The tables are the reader's own (server/services/readerService.ts
 * hasPurchasedEpisode, server/services/packageOwnershipService.ts
 * entitledEpisodeIds and isChapterCoveredByOwnedPackage) plus the sources a
 * reader never needs but a writer must respect (cart lines, upgrade credits,
 * reading progress, editorial stages). A static test keeps the two sets in
 * step. This is a row-level check at the moment of writing; it is not a
 * checksum and does not depend on one.
 */

export type EpisodeDraftMutationBlock =
  | "EPISODE_NOT_DRAFT"
  | "EPISODE_PURCHASED"
  | "EPISODE_ENTITLED"
  | "EPISODE_PACKAGE"
  | "EPISODE_LEGACY_FILE"
  | "EPISODE_IN_EDITORIAL_FLOW";

export class EpisodeDraftMutationGuardError extends Error {
  constructor(
    readonly code: EpisodeDraftMutationBlock,
    message: string = code
  ) {
    super(message);
    this.name = "EpisodeDraftMutationGuardError";
  }
}

/** The part of an episode row the guard reads. */
export type EpisodeDraftGuardRow = Pick<
  Episode,
  "id" | "novelId" | "episodeNumber" | "isPublished" | "publishedAt" | "firstPublishedAt" | "saleMode" | "fileUrl" | "fileMimeType" | "fileSize"
>;

function nonEmpty(value: unknown): boolean {
  return value !== null && value !== undefined && String(value).trim().length > 0;
}

/**
 * What the row itself says - no table read. The same three columns decide
 * "published" as before R1; a number written as a legacy range ("436 - 508")
 * and a file reference are a package and a legacy file whatever the saleMode
 * column says (the column arrived in migration 0023 with a default).
 */
export function episodeRowDraftBlocks(episode: EpisodeDraftGuardRow): EpisodeDraftMutationBlock[] {
  const blocks: EpisodeDraftMutationBlock[] = [];
  // The driver maps the flag to a boolean; the number form is accepted so the check cannot miss on a raw row.
  if (episode.isPublished === true || Number(episode.isPublished) === 1 || episode.publishedAt != null || episode.firstPublishedAt != null) {
    blocks.push("EPISODE_NOT_DRAFT");
  }
  if (nonEmpty(episode.fileUrl) || nonEmpty(episode.fileMimeType) || episode.fileSize != null) {
    blocks.push("EPISODE_LEGACY_FILE");
  }
  if (episode.saleMode === "package" || RANGE_EPISODE_NUMBER_PATTERN.test(String(episode.episodeNumber ?? ""))) {
    blocks.push("EPISODE_PACKAGE");
  }
  return blocks;
}

/** A locking existence read: true when the query returned a row. */
async function exists(read: Promise<Array<unknown>>): Promise<boolean> {
  return (await read).length > 0;
}

/**
 * The reads of one episode id on tables indexed by it, each with
 * `LIMIT 1 FOR UPDATE`.
 */
function episodeIdReads(tx: any, episodeId: number) {
  const one = sql<number>`1`;
  return {
    walletPurchase: () => exists(tx.select({ one }).from(episodePurchases).where(eq(episodePurchases.episodeId, episodeId)).limit(1).for("update")),
    orderPurchase: () => exists(tx.select({ one }).from(purchases).where(eq(purchases.episodeId, episodeId)).limit(1).for("update")),
    orderLine: () => exists(tx.select({ one }).from(orderItems).where(eq(orderItems.episodeId, episodeId)).limit(1).for("update")),
    cartLine: () => exists(tx.select({ one }).from(cartItems).where(eq(cartItems.episodeId, episodeId)).limit(1).for("update")),
    upgradeCredit: () =>
      exists(tx.select({ one }).from(packageUpgradeCreditItems).where(eq(packageUpgradeCreditItems.chapterEpisodeId, episodeId)).limit(1).for("update")),
    mappedChapter: () =>
      exists(tx.select({ one }).from(packageChapterMappings).where(eq(packageChapterMappings.chapterEpisodeId, episodeId)).limit(1).for("update")),
    mappedPackage: () =>
      exists(tx.select({ one }).from(packageChapterMappings).where(eq(packageChapterMappings.packageEpisodeId, episodeId)).limit(1).for("update")),
    readBySomeone: () => exists(tx.select({ one }).from(readingProgress).where(eq(readingProgress.episodeId, episodeId)).limit(1).for("update")),
    staged: () =>
      exists(tx.select({ one }).from(workspaceEditorialEpisodeStages).where(eq(workspaceEditorialEpisodeStages.episodeId, episodeId)).limit(1).for("update")),
  };
}

/** Every table read of the guard, in the order it takes them - all locking, all on an index that starts with the episode id. */
async function episodeTableDraftBlocks(tx: any, episode: EpisodeDraftGuardRow): Promise<EpisodeDraftMutationBlock[]> {
  const blocks: EpisodeDraftMutationBlock[] = [];
  const reads = episodeIdReads(tx, episode.id);
  // Any channel, any status: a pending or rejected order still names the episode in a purchase's table.
  const purchaseReads: Array<() => Promise<boolean>> = [
    reads.walletPurchase,
    reads.orderPurchase,
    reads.orderLine,
    reads.cartLine,
    reads.upgradeCredit,
  ];
  for (const read of purchaseReads) {
    if (await read()) {
      blocks.push("EPISODE_PURCHASED");
      break;
    }
  }
  // adminGiftEntitlements has no index on episodeId alone; a gift is always one novel's, so the novel index leads.
  const gifts = await tx
    .select({ one: sql<number>`1` })
    .from(adminGiftEntitlements)
    .where(and(eq(adminGiftEntitlements.novelId, episode.novelId), eq(adminGiftEntitlements.episodeId, episode.id)))
    .limit(1)
    .for("update");
  if (gifts.length > 0) blocks.push("EPISODE_ENTITLED");
  // The chapter and the package side are two single-index reads rather than one OR.
  if ((await reads.mappedChapter()) || (await reads.mappedPackage())) blocks.push("EPISODE_PACKAGE");
  // Nobody can read an episode that was never published.
  if (await reads.readBySomeone()) blocks.push("EPISODE_NOT_DRAFT");
  if (await reads.staged()) blocks.push("EPISODE_IN_EDITORIAL_FLOW");
  return blocks;
}

/**
 * Every reason the episode cannot be changed as a draft, or an empty list.
 * For diagnostics and tests; a writer wants `assertEpisodeMutableAsDraft`,
 * which stops at the first reason.
 */
export async function episodeDraftMutationBlocks(tx: any, episode: EpisodeDraftGuardRow): Promise<EpisodeDraftMutationBlock[]> {
  const blocks = episodeRowDraftBlocks(episode);
  if (blocks.length > 0) return blocks;
  return episodeTableDraftBlocks(tx, episode);
}

/**
 * Throws `EpisodeDraftMutationGuardError` unless the episode is proven to be
 * a plain draft nobody has ever been able to reach: never published, never
 * sold, ordered, claimed or credited, never granted, not a package and not
 * mapped into one, no legacy file, and not staged in Writer Studio.
 *
 * The caller must already hold the episode row (`SELECT ... FOR UPDATE`) and
 * run this before the revision check, so the answer does not depend on the
 * revision the caller happens to hold.
 */
export async function assertEpisodeMutableAsDraft(tx: any, episode: EpisodeDraftGuardRow): Promise<void> {
  const rowBlocks = episodeRowDraftBlocks(episode);
  if (rowBlocks.length > 0) throw new EpisodeDraftMutationGuardError(rowBlocks[0]);
  const tableBlocks = await episodeTableDraftBlocks(tx, episode);
  if (tableBlocks.length > 0) throw new EpisodeDraftMutationGuardError(tableBlocks[0]);
}

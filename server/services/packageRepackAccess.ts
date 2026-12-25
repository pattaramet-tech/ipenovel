import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "../db";
import {
  adminGiftEntitlements,
  episodePurchases,
  orderItems,
  orders,
  packageRepackPacks,
  packageRepackTransferGrants,
  purchases,
} from "../../drizzle/schema";
import {
  currentDerivedAccessBatch,
  derivedOwnedEpisodeIds,
  getDerivedOwnedEpisodeIdsForNovel,
  hasDerivedPackageAccess,
  isPackageMergeTableMissing,
} from "./packageMergeAccess";
import { covers, mergeSpans, type ChapterSpan } from "./packageRepack.domain";

/**
 * IPE-REPACK-01 - a reader's right to a NEW package of a realigned novel, and
 * the composed "may this reader open this package without being charged" that
 * the reader, checkout, the chapter pay guard, the upgrade and the file right
 * all ask.
 *
 * A reader may read a new-layout package when EITHER holds:
 *
 *  - a TRANSFER RIGHT of it (packageRepackTransferGrants): materialized by
 *    the realignment for every buyer whose old packages entirely cover the new
 *    one, independent of any later change to the old packages;
 *  - the same coverage, computed now (live derivation): the chapters of every
 *    registered package the reader holds a REAL entitlement row for, plus the
 *    free chapters, cover the whole new package. This is what an entitlement
 *    that reaches an old package AFTER the realignment runs on - an
 *    administrator's gift, an account merge re-parenting a purchase - so such
 *    a reader is never left paying twice for chapters they hold.
 *
 * So only a reader whose rights cover a whole new package gains it; a reader
 * whose old packages cover part of one gains nothing (no extra paid content is
 * ever given). The chapters are the registered ones (packageRepackPacks, read
 * off each text when the realignment was proven) - no package text is ever
 * parsed to answer an access question.
 *
 * The right to the OLD packages is unchanged: their buyers hold their own
 * entitlement rows, exactly as before.
 *
 * Which packages are OFF SALE, and which may not be changed, is answered by
 * the same function every catalog writer and checkout already asks -
 * listActiveMergeParticipation (packageMergeAccess.ts), where a realignment's
 * packages take part as a merge's would.
 *
 * Reads happen in the catalog's lock order (the registration first, then the
 * grants, then the entitlement rows) - the order a merge and the realignment's
 * own commit take too, so two of them queue on the first row they share rather
 * than circle. A confirmed deadlock victim is retried by the caller on a fresh
 * transaction (earningsDeadlockRetry), as for every other catalog write.
 *
 * Before migration 0088 is applied no realignment can exist: a missing
 * packageRepack* table therefore means "no right". Every other database error
 * propagates - access is never widened by a failure.
 */

type Handle = any;

export interface TransferredAccessOptions {
  /** Run every read inside this transaction. */
  tx?: Handle;
  /** Locking reads (FOR UPDATE) - pass with `tx` when the answer decides a write. */
  lock?: boolean;
  /** A still-pending order for an old package counts as ownership - pay guards only. */
  includeLiveOrders?: boolean;
}

export type RepackRole = "retired" | "target";

/** A package a realignment registered: its real chapters, as its text held them. */
interface RegisteredPack {
  episodeId: number;
  novelId: number;
  role: RepackRole;
  isFree: boolean;
  span: ChapterSpan;
}

function cleanIds(ids: readonly number[]): number[] {
  return Array.from(new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0)));
}

function maybeLock<T>(query: T, lock: boolean): T {
  return lock ? ((query as any).for("update") as T) : query;
}

async function requireHandle(tx?: Handle): Promise<Handle | null> {
  if (tx) return tx;
  return (await getDb()) ?? null;
}

/**
 * The realignments' registration of some episodes, or of a whole novel. Empty
 * before migration 0088: nothing can have been realigned on such a database.
 */
async function registeredPacks(
  handle: Handle,
  scope: { episodeIds: number[] } | { novelId: number },
  lock: boolean
): Promise<RegisteredPack[]> {
  if ("episodeIds" in scope && scope.episodeIds.length === 0) return [];
  let rows: Array<{ episodeId: number; novelId: number; role: RepackRole; isFree: boolean | number; firstChapter: number; lastChapter: number }>;
  try {
    const query = handle
      .select({
        episodeId: packageRepackPacks.episodeId,
        novelId: packageRepackPacks.novelId,
        role: packageRepackPacks.role,
        isFree: packageRepackPacks.isFree,
        firstChapter: packageRepackPacks.firstChapter,
        lastChapter: packageRepackPacks.lastChapter,
      })
      .from(packageRepackPacks);
    rows = await maybeLock(
      "episodeIds" in scope ? query.where(inArray(packageRepackPacks.episodeId, scope.episodeIds)) : query.where(eq(packageRepackPacks.novelId, scope.novelId)),
      lock
    );
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return [];
    throw error;
  }
  return rows.map((row) => ({
    episodeId: row.episodeId,
    novelId: row.novelId,
    role: row.role,
    isFree: row.isFree === true || row.isFree === 1,
    span: [Number(row.firstChapter), Number(row.lastChapter)] as ChapterSpan,
  }));
}

/**
 * Registered episode ids (among `episodeIds`) the reader holds a TRANSFER
 * RIGHT for. Read AFTER the registration - the grants are the next row in the
 * catalog's lock order.
 */
async function grantedTargets(handle: Handle, userId: number, episodeIds: number[], lock: boolean): Promise<number[]> {
  try {
    const rows: Array<{ targetEpisodeId: number }> = await maybeLock(
      handle
        .select({ targetEpisodeId: packageRepackTransferGrants.targetEpisodeId })
        .from(packageRepackTransferGrants)
        .where(and(eq(packageRepackTransferGrants.userId, userId), inArray(packageRepackTransferGrants.targetEpisodeId, episodeIds))),
      lock
    );
    return rows.map((row) => row.targetEpisodeId);
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return [];
    throw error;
  }
}

/**
 * Episode ids (among `episodeIds`) the reader holds a REAL entitlement row
 * for: an approved order, a wallet purchase or an administrator gift - and,
 * for a pay guard only, a still-pending order. The same three tables
 * readerService.hasPurchasedEpisode reads.
 */
async function heldEpisodes(handle: Handle, userId: number, episodeIds: number[], lock: boolean): Promise<Set<number>> {
  const held = new Set<number>();
  const from = async (table: typeof episodePurchases | typeof purchases | typeof adminGiftEntitlements) => {
    const rows: Array<{ episodeId: number }> = await maybeLock(
      handle.select({ episodeId: table.episodeId }).from(table).where(and(eq(table.userId, userId), inArray(table.episodeId, episodeIds))),
      lock
    );
    rows.forEach((row) => held.add(row.episodeId));
  };
  await from(episodePurchases);
  await from(purchases);
  // The user+episode unique index answers this; an episode-only lookup would scan.
  await from(adminGiftEntitlements);
  return held;
}

/**
 * The new-layout packages of one novel (all of `registered`) the reader may
 * open: a transfer right, or a live coverage by what the reader holds plus
 * the free chapters.
 */
async function ownedTargets(
  handle: Handle,
  userId: number,
  registered: RegisteredPack[],
  candidates: RegisteredPack[],
  options: { lock: boolean; includeLiveOrders: boolean }
): Promise<Set<number>> {
  const owned = new Set<number>();
  // A package a later realignment took off sale is nobody's new package any more.
  const retired = new Set(registered.filter((pack) => pack.role === "retired").map((pack) => pack.episodeId));
  const live = candidates.filter((pack) => !retired.has(pack.episodeId));
  // A materialized grant survives retirement of the target in a later Repack.
  // Only live, paid targets may acquire additional coverage by derivation.
  const candidateIds = cleanIds(candidates.map((pack) => pack.episodeId));
  const open = new Set(candidateIds);
  for (const targetEpisodeId of await grantedTargets(handle, userId, candidateIds, options.lock)) {
    if (open.delete(targetEpisodeId)) owned.add(targetEpisodeId);
  }
  if (!live.some(pack => !pack.isFree && open.has(pack.episodeId))) return owned;

  const held = await heldEpisodes(handle, userId, cleanIds(registered.map((pack) => pack.episodeId)), options.lock);
  if (options.includeLiveOrders) {
    const liveOrders: Array<{ episodeId: number }> = await maybeLock(
      handle
        .select({ episodeId: orderItems.episodeId })
        .from(orderItems)
        .innerJoin(orders, eq(orders.id, orderItems.orderId))
        .where(and(eq(orders.userId, userId), eq(orders.status, "pending"), inArray(orderItems.episodeId, cleanIds(registered.map((pack) => pack.episodeId))))),
      options.lock
    );
    liveOrders.forEach((row) => held.add(row.episodeId));
  }
  // A cart can contain matching ranges in unrelated novels. Never pool
  // free or purchased chapters across titles, even for the same reader.
  const rights = new Map<number, ChapterSpan[]>();
  for (const pack of registered) {
    const free = pack.role === "target" && !retired.has(pack.episodeId) && pack.isFree;
    if (!free && !held.has(pack.episodeId)) continue;
    const spans = rights.get(pack.novelId) ?? [];
    spans.push(pack.span);
    rights.set(pack.novelId, spans);
  }
  for (const [novelId, spans] of Array.from(rights)) rights.set(novelId, mergeSpans(spans));
  for (const pack of live) {
    if (!pack.isFree && open.has(pack.episodeId) && covers(rights.get(pack.novelId) ?? [], pack.span)) {
      owned.add(pack.episodeId);
    }
  }
  return owned;
}

async function registrationOfNovels(handle: Handle, novelIds: number[], lock: boolean): Promise<RegisteredPack[]> {
  const packs: RegisteredPack[] = [];
  for (const novelId of Array.from(new Set(novelIds)).sort((a, b) => a - b)) packs.push(...(await registeredPacks(handle, { novelId }, lock)));
  return packs;
}

/**
 * New-layout packages (among `candidateIds`) this reader may open because of
 * a realignment. Empty when no candidate is registered as one, which is the
 * common case and costs one indexed read.
 */
export async function repackOwnedEpisodeIds(
  userId: number,
  candidateIds: readonly number[],
  options: TransferredAccessOptions = {}
): Promise<Set<number>> {
  const owned = new Set<number>();
  if (!Number.isSafeInteger(userId) || userId <= 0) return owned;
  const targets = cleanIds(candidateIds);
  if (targets.length === 0) return owned;
  const handle = await requireHandle(options.tx);
  if (!handle) return owned;
  const read = { lock: options.lock === true, includeLiveOrders: options.includeLiveOrders === true };

  const registration = await registeredPacks(handle, { episodeIds: targets }, read.lock);
  const candidates = registration.filter((pack) => pack.role === "target");
  if (candidates.length === 0) return owned;
  const packsOfNovel = await registrationOfNovels(handle, candidates.map((pack) => pack.novelId), read.lock);
  for (const episodeId of Array.from(await ownedTargets(handle, userId, packsOfNovel, candidates, read))) owned.add(episodeId);
  return owned;
}

/**
 * Every new-layout package of the novel this reader may open because of a
 * realignment, in a few reads - the form the novel listing uses, so the
 * per-row question below costs nothing there.
 */
export async function getRepackOwnedEpisodeIdsForNovel(userId: number, novelId: number): Promise<Set<number>> {
  const owned = new Set<number>();
  if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(novelId) || novelId <= 0) return owned;
  const handle = await requireHandle();
  if (!handle) return owned;
  const registration = await registeredPacks(handle, { novelId }, false);
  const candidates = registration.filter((pack) => pack.role === "target");
  for (const episodeId of Array.from(await ownedTargets(handle, userId, registration, candidates, { lock: false, includeLiveOrders: false }))) owned.add(episodeId);
  return owned;
}

/** May this user read `episodeId` because a realignment transferred it? */
export async function hasRepackPackageAccess(userId: number, episodeId: number, options: TransferredAccessOptions = {}): Promise<boolean> {
  // A listing that resolved transferred access in batch answers from that set.
  const batch = options.tx ? undefined : currentDerivedAccessBatch();
  if (batch && batch.userId === userId) return batch.owned.has(episodeId);
  return (await repackOwnedEpisodeIds(userId, [episodeId], options)).has(episodeId);
}

/**
 * The composed right - a merged package's target OR a realigned novel's new
 * package - for every caller that decides from a set of episodes.
 */
export async function transferredOwnedEpisodeIds(
  userId: number,
  candidateIds: readonly number[],
  options: TransferredAccessOptions = {}
): Promise<Set<number>> {
  const owned = await derivedOwnedEpisodeIds(userId, candidateIds, options);
  if (owned.size === cleanIds(candidateIds).length) return owned;
  for (const episodeId of Array.from(await repackOwnedEpisodeIds(userId, candidateIds, options))) owned.add(episodeId);
  return owned;
}

/** The composed right for one episode: may this reader open it without being charged? */
export async function hasTransferredPackageAccess(userId: number, episodeId: number, options: TransferredAccessOptions = {}): Promise<boolean> {
  if (await hasDerivedPackageAccess(userId, episodeId, options)) return true;
  return hasRepackPackageAccess(userId, episodeId, options);
}

export async function getTransferredOwnedEpisodeIdsForNovel(userId: number, novelId: number): Promise<Set<number>> {
  const owned = await getDerivedOwnedEpisodeIdsForNovel(userId, novelId);
  for (const episodeId of Array.from(await getRepackOwnedEpisodeIdsForNovel(userId, novelId))) owned.add(episodeId);
  return owned;
}

/**
 * IPE-REPACK-01 - is this package one a realignment took off sale? It is kept
 * for its buyers only: they read it as before, nobody else can buy it. One
 * indexed read; false on a database without migration 0088.
 */
export async function isRepackRetired(episodeId: number): Promise<boolean> {
  if (!Number.isSafeInteger(episodeId) || episodeId <= 0) return false;
  const handle = await requireHandle();
  if (!handle) return false;
  try {
    const rows: Array<{ episodeId: number }> = await handle
      .select({ episodeId: packageRepackPacks.episodeId })
      .from(packageRepackPacks)
      .where(and(eq(packageRepackPacks.episodeId, episodeId), eq(packageRepackPacks.role, "retired")))
      .limit(1);
    return rows.length > 0;
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return false;
    throw error;
  }
}

/** Every package of the novel a realignment took off sale - what a listing marks, and shows only to their buyers. */
export async function retiredPacksOfNovel(novelId: number): Promise<Set<number>> {
  const retired = new Set<number>();
  if (!Number.isSafeInteger(novelId) || novelId <= 0) return retired;
  const handle = await requireHandle();
  if (!handle) return retired;
  try {
    const rows: Array<{ episodeId: number }> = await handle
      .select({ episodeId: packageRepackPacks.episodeId })
      .from(packageRepackPacks)
      .where(and(eq(packageRepackPacks.novelId, novelId), eq(packageRepackPacks.role, "retired")));
    rows.forEach((row) => retired.add(row.episodeId));
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return retired;
    throw error;
  }
  return retired;
}

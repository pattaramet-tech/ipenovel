import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, inArray, or } from "drizzle-orm";
import { getDb } from "../db";
import {
  adminGiftEntitlements,
  episodePurchases,
  orderItems,
  orders,
  packageMergeRecords,
  purchases,
} from "../../drizzle/schema";
import {
  decideMergeProtection,
  MERGED_SOURCE_MUTATION_MESSAGE,
  MERGED_TARGET_MUTATION_MESSAGE,
  TARGET_IDENTITY_COLUMNS,
  type EpisodeChange,
  type MergeParticipation,
  type MergeProtectionCurrent,
} from "./packageMerge.domain";

/**
 * IPE-PACK-MERGE-01 - the one place a reader's DERIVED right to a merged
 * package's target is computed, and the one place catalog writers ask whether
 * an episode may be changed while it takes part in a merge.
 *
 * Derived right: a reader who holds a REAL entitlement to the source package
 * (purchases / episodePurchases / adminGiftEntitlements - the same three
 * tables readerService.hasPurchasedEpisode and packageOwnershipService read)
 * may read the target while the source->target record is 'active'. Nothing is
 * ever written for it: no grant row, no purchase row, no wallet movement. So
 *
 *  - only real source owners gain access, and only for as long as they own it;
 *  - a reader who owns both is granted nothing twice - the link adds no row;
 *  - undo (status -> 'undone') withdraws exactly these rights and nothing else;
 *  - a pending order for the source grants nothing to READ (it never did).
 *
 * Before migration 0086 is applied no record can exist: a missing
 * packageMergeRecords table therefore means "no merge", like
 * packageOwnershipService's fallback for packageChapterMappings. Every other
 * database error propagates - access is never widened by a failure.
 */

type Handle = any;

export class PackageMergeProtectionError extends Error {
  readonly code: "EPISODE_MERGED_SOURCE" | "EPISODE_MERGE_TARGET";
  readonly episodeId: number;

  constructor(code: "EPISODE_MERGED_SOURCE" | "EPISODE_MERGE_TARGET", episodeId: number, message: string) {
    super(message);
    this.name = "PackageMergeProtectionError";
    this.code = code;
    this.episodeId = episodeId;
  }
}

export function isPackageMergeTableMissing(error: unknown): boolean {
  let current: any = error;
  for (let depth = 0; current != null && depth < 4; depth += 1) {
    if (current?.code === "ER_NO_SUCH_TABLE" || current?.errno === 1146) return true;
    current = current?.cause;
  }
  return false;
}

async function requireHandle(tx?: Handle): Promise<Handle | null> {
  if (tx) return tx;
  return (await getDb()) ?? null;
}

function maybeLock<T>(query: T, lock: boolean): T {
  return lock ? ((query as any).for("update") as T) : query;
}

function cleanIds(ids: readonly number[]): number[] {
  return Array.from(new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0)));
}

/** Active links whose TARGET is one of `targetIds`. */
async function activeLinksTo(
  handle: Handle,
  targetIds: number[],
  lock: boolean
): Promise<Array<{ sourceEpisodeId: number; targetEpisodeId: number }>> {
  if (targetIds.length === 0 || !handle) return [];
  try {
    return await maybeLock(
      handle
        .select({
          sourceEpisodeId: packageMergeRecords.sourceEpisodeId,
          targetEpisodeId: packageMergeRecords.targetEpisodeId,
        })
        .from(packageMergeRecords)
        .where(and(eq(packageMergeRecords.status, "active"), inArray(packageMergeRecords.targetEpisodeId, targetIds))),
      lock
    );
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return [];
    throw error;
  }
}

/** Every active link of one novel. */
async function activeLinksOfNovel(novelId: number): Promise<Array<{ sourceEpisodeId: number; targetEpisodeId: number }>> {
  const handle = await requireHandle();
  if (!handle) return [];
  try {
    return await handle
      .select({
        sourceEpisodeId: packageMergeRecords.sourceEpisodeId,
        targetEpisodeId: packageMergeRecords.targetEpisodeId,
      })
      .from(packageMergeRecords)
      .where(and(eq(packageMergeRecords.status, "active"), eq(packageMergeRecords.novelId, novelId)));
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return [];
    throw error;
  }
}

/**
 * Episode IDs (among `candidateIds`) the user holds a REAL entitlement row
 * for: wallet purchase, order purchase or administrator gift. With
 * `includeLiveOrders`, an episode inside the user's still-pending order counts
 * as well - it can still be approved, so a pay guard must refuse to charge for
 * it twice (the same rule packageOwnershipService applies to package coverage).
 */
async function entitledEpisodeIds(
  handle: Handle,
  userId: number,
  candidateIds: number[],
  options: { lock: boolean; includeLiveOrders: boolean }
): Promise<Set<number>> {
  const owned = new Set<number>();
  if (candidateIds.length === 0 || !handle) return owned;

  const walletRows: Array<{ episodeId: number }> = await maybeLock(
    handle
      .select({ episodeId: episodePurchases.episodeId })
      .from(episodePurchases)
      .where(and(eq(episodePurchases.userId, userId), inArray(episodePurchases.episodeId, candidateIds))),
    options.lock
  );
  walletRows.forEach((row) => owned.add(row.episodeId));

  const orderRows: Array<{ episodeId: number }> = await maybeLock(
    handle
      .select({ episodeId: purchases.episodeId })
      .from(purchases)
      .where(and(eq(purchases.userId, userId), inArray(purchases.episodeId, candidateIds))),
    options.lock
  );
  orderRows.forEach((row) => owned.add(row.episodeId));

  // The user+episode unique index answers this; an episode-only lookup would scan.
  const giftRows: Array<{ episodeId: number }> = await maybeLock(
    handle
      .select({ episodeId: adminGiftEntitlements.episodeId })
      .from(adminGiftEntitlements)
      .where(and(eq(adminGiftEntitlements.userId, userId), inArray(adminGiftEntitlements.episodeId, candidateIds))),
    options.lock
  );
  giftRows.forEach((row) => owned.add(row.episodeId));

  if (options.includeLiveOrders) {
    const liveRows: Array<{ episodeId: number }> = await maybeLock(
      handle
        .select({ episodeId: orderItems.episodeId })
        .from(orderItems)
        .innerJoin(orders, eq(orders.id, orderItems.orderId))
        .where(and(eq(orders.userId, userId), eq(orders.status, "pending"), inArray(orderItems.episodeId, candidateIds))),
      options.lock
    );
    liveRows.forEach((row) => owned.add(row.episodeId));
  }
  return owned;
}

export interface DerivedAccessOptions {
  /** Run every read inside this transaction. */
  tx?: Handle;
  /** Locking reads (FOR UPDATE) - pass with `tx` when the answer decides a write. */
  lock?: boolean;
  /** A still-pending order for the source counts as ownership - pay guards only. */
  includeLiveOrders?: boolean;
}

/**
 * Targets (among `candidateIds`) the user effectively owns through an active
 * source->target link. Empty when no candidate is a target of an active merge,
 * which is the common case and costs one indexed read.
 */
export async function derivedOwnedEpisodeIds(
  userId: number,
  candidateIds: readonly number[],
  options: DerivedAccessOptions = {}
): Promise<Set<number>> {
  const derived = new Set<number>();
  if (!Number.isSafeInteger(userId) || userId <= 0) return derived;
  const targets = cleanIds(candidateIds);
  if (targets.length === 0) return derived;
  const handle = await requireHandle(options.tx);
  if (!handle) return derived;

  const links = await activeLinksTo(handle, targets, options.lock === true);
  if (links.length === 0) return derived;

  const lock = options.lock === true;
  const sourceIds = cleanIds(links.map((link) => link.sourceEpisodeId));
  const ownedSources = await entitledEpisodeIds(handle, userId, sourceIds, {
    lock,
    includeLiveOrders: options.includeLiveOrders === true,
  });
  for (const link of links) {
    if (ownedSources.has(link.sourceEpisodeId)) derived.add(link.targetEpisodeId);
  }
  return derived;
}

const derivedAccessBatch = new AsyncLocalStorage<{ userId: number; owned: Set<number> }>();

/** May this user read `episodeId` because they own a package that was merged into it? */
export async function hasDerivedPackageAccess(userId: number, episodeId: number, options: DerivedAccessOptions = {}): Promise<boolean> {
  // A listing that resolved derived access in batch (withDerivedAccessBatch)
  // is answered from that set: the novel page asks per row, and one indexed
  // read per row would be a fourth query on a path that already makes three.
  const batch = options.tx ? undefined : derivedAccessBatch.getStore();
  if (batch && batch.userId === userId) return batch.owned.has(episodeId);
  return (await derivedOwnedEpisodeIds(userId, [episodeId], options)).has(episodeId);
}

/**
 * Runs `fn` with the derived access of ONE user already resolved, so every
 * hasDerivedPackageAccess / hasPurchasedEpisode inside it - including the
 * ones other services make per row - answers from `owned` without a query.
 * Only read paths may use it: a path that decides a write must query under
 * lock (pass `tx`) and is deliberately not served from the batch.
 */
export function withDerivedAccessBatch<T>(userId: number, owned: Set<number>, fn: () => Promise<T>): Promise<T> {
  return derivedAccessBatch.run({ userId, owned }, fn);
}

/**
 * Batch form for a novel listing: every episode of the novel the user
 * effectively owns through a merge, in at most four reads.
 */
export async function getDerivedOwnedEpisodeIdsForNovel(userId: number, novelId: number): Promise<Set<number>> {
  const derived = new Set<number>();
  if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(novelId) || novelId <= 0) return derived;
  const links = await activeLinksOfNovel(novelId);
  if (links.length === 0) return derived;
  const handle = await requireHandle();
  if (!handle) return derived;
  const ownedSources = await entitledEpisodeIds(handle, userId, cleanIds(links.map((link) => link.sourceEpisodeId)), {
    lock: false,
    includeLiveOrders: false,
  });
  for (const link of links) {
    if (ownedSources.has(link.sourceEpisodeId)) derived.add(link.targetEpisodeId);
  }
  return derived;
}

/**
 * How each of `episodeIds` takes part in an ACTIVE merge.
 *
 * Locking by default: the caller is about to decide a write and must not
 * decide on a REPEATABLE READ snapshot taken before a concurrent merge
 * committed. Every caller that locks reads the merge records BEFORE any
 * entitlement row (the same order in checkout, upgrade and the merge itself),
 * so two of them queue instead of interleaving. A read-only preview passes
 * `lock: false`.
 */
export async function listActiveMergeParticipation(
  episodeIds: readonly number[],
  handle?: Handle,
  options: { lock?: boolean } = {}
): Promise<Map<number, MergeParticipation>> {
  const participation = new Map<number, MergeParticipation>();
  const ids = cleanIds(episodeIds);
  if (ids.length === 0) return participation;
  const db = handle ?? (await requireHandle());
  if (!db) return participation;

  let rows: Array<{ id: number; sourceEpisodeId: number; targetEpisodeId: number }>;
  try {
    rows = await maybeLock(
      db
        .select({
          id: packageMergeRecords.id,
          sourceEpisodeId: packageMergeRecords.sourceEpisodeId,
          targetEpisodeId: packageMergeRecords.targetEpisodeId,
        })
        .from(packageMergeRecords)
        .where(
          and(
            eq(packageMergeRecords.status, "active"),
            or(inArray(packageMergeRecords.sourceEpisodeId, ids), inArray(packageMergeRecords.targetEpisodeId, ids))
          )
        ),
      options.lock !== false
    );
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return participation;
    throw error;
  }
  for (const row of rows) {
    if (ids.includes(row.sourceEpisodeId)) {
      participation.set(row.sourceEpisodeId, { recordId: row.id, role: "source", otherEpisodeId: row.targetEpisodeId });
    }
    if (ids.includes(row.targetEpisodeId)) {
      participation.set(row.targetEpisodeId, { recordId: row.id, role: "target", otherEpisodeId: row.sourceEpisodeId });
    }
  }
  return participation;
}

/**
 * True when an update payload names a column that identifies which package
 * the row is (novelId / episodeNumber / saleMode). A content edit also needs the locked
 * label so the replacement still covers every chapter in the package.
 */
export function namesMergeIdentity(data: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(data, "content") || TARGET_IDENTITY_COLUMNS.some((column) => Object.prototype.hasOwnProperty.call(data, column));
}

/**
 * Stops a catalog write on an episode that takes part in an active merge:
 * never the archived source, and never a destructive change to the target
 * (see decideMergeProtection). Every path that updates or deletes an episode
 * row passes through here (db.updateEpisode / db.deleteEpisode and the two
 * Workspace publish writers that update episodes directly).
 *
 * Locking read: the caller is about to write. It comes AFTER the episode row
 * is locked (the catalog's order - episode row, then merge record - which a
 * merge takes too), so the two queue instead of interleaving.
 */
export async function assertEpisodeChangeAllowed(
  handle: Handle,
  episodeId: number,
  change: EpisodeChange,
  current?: MergeProtectionCurrent
): Promise<void> {
  const participation = (await listActiveMergeParticipation([episodeId], handle)).get(episodeId);
  const verdict = decideMergeProtection(participation, change, current);
  if (verdict === "allow") return;
  if (verdict === "blocked_source") {
    throw new PackageMergeProtectionError("EPISODE_MERGED_SOURCE", episodeId, MERGED_SOURCE_MUTATION_MESSAGE);
  }
  throw new PackageMergeProtectionError("EPISODE_MERGE_TARGET", episodeId, MERGED_TARGET_MUTATION_MESSAGE);
}

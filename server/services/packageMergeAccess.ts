import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, inArray, or } from "drizzle-orm";
import { getDb } from "../db";
import {
  adminGiftEntitlements,
  episodePurchases,
  orderItems,
  orders,
  packageMergeRecords,
  packageMergeSourceSnapshots,
  packageMergeTransferGrants,
  packageRepackPacks,
  purchases,
} from "../../drizzle/schema";
import {
  decideMergeProtection,
  MERGED_SOURCE_MUTATION_MESSAGE,
  MERGED_TARGET_MUTATION_MESSAGE,
  REPACK_RETIRED_MUTATION_MESSAGE,
  REPACK_TARGET_MUTATION_MESSAGE,
  snapshotTimestamp,
  TARGET_IDENTITY_COLUMNS,
  type EpisodeChange,
  type MergeParticipation,
  type MergeProtectionCurrent,
} from "./packageMerge.domain";

/**
 * IPE-PACK-MERGE-01 - the one place a reader's right to a merged package's
 * TARGET is computed, and the one place catalog writers ask whether an episode
 * may be changed while it takes part in a merge.
 *
 * IPE-PACK-MERGE-03 - that right is DURABLE. When a merge physically removes
 * the source row, every source owner who did not already hold the target is
 * written one row in packageMergeTransferGrants: a transfer right, not a
 * sale. Nothing is ever written to purchases / episodePurchases /
 * adminGiftEntitlements for it, and no money is attached to it.
 *
 * A reader may read the target of an active merge when EITHER holds:
 *
 *  - a transfer grant of that merge (packageMergeTransferGrants) - the right
 *    as it was materialized, independent of the source row and of any later
 *    change to the source's own entitlement rows;
 *  - a REAL entitlement to the source (purchases / episodePurchases /
 *    adminGiftEntitlements - the same three tables readerService.
 *    hasPurchasedEpisode and packageOwnershipService read) - the link as it
 *    worked before 0087. It is what a soft merge that was never converted
 *    runs on, and it also covers an entitlement that reaches the source after
 *    the archive through a path that writes no grant (an account merge
 *    re-parenting a purchase); such a reader bought the package and must not
 *    be left holding a right to nothing.
 *
 * So only real source owners and real grant holders gain access; a reader who
 * owns both is granted nothing twice (no grant row is written for them); undo
 * (status -> 'undone', grants of that merge deleted) withdraws exactly these
 * rights and nothing else; a pending order for the source grants nothing to
 * READ (it never did).
 *
 * This module also resolves the rows of REMOVED source packages for the
 * places that must still name them - a receipt, a library listing - from the
 * immutable snapshot (archivedSourceRowsFor). The snapshot is the only place
 * the original title, label, price and file handle of an archived package
 * exist; nothing is ever looked up in `episodes` for them again.
 *
 * Before migration 0086 is applied no record can exist: a missing
 * packageMergeRecords table therefore means "no merge", like
 * packageOwnershipService's fallback for packageChapterMappings. A missing
 * packageMergeTransferGrants or packageMergeSourceSnapshots table (0087)
 * likewise means "no grant" / "no archived row". Every other database error
 * propagates - access is never widened by a failure.
 */

type Handle = any;

export class PackageMergeProtectionError extends Error {
  readonly code:
    | "EPISODE_MERGED_SOURCE"
    | "EPISODE_MERGE_TARGET"
    // IPE-REPACK-01: a package a realignment took off sale, or a new-layout package it registered.
    | "EPISODE_REPACK_RETIRED"
    | "EPISODE_REPACK_TARGET";
  readonly episodeId: number;

  constructor(
    code: "EPISODE_MERGED_SOURCE" | "EPISODE_MERGE_TARGET" | "EPISODE_REPACK_RETIRED" | "EPISODE_REPACK_TARGET",
    episodeId: number,
    message: string
  ) {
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
 * source->target link - by a transfer grant of that merge, or by their own
 * real entitlement to the source. Empty when no candidate is a target of an
 * active merge, which is the common case and costs one indexed read.
 *
 * Locking reads come in the catalog's order: the merge record first, then the
 * grant, then the entitlement rows - so none of them can interleave with a
 * checkout, an upgrade or the merge itself into a deadlock.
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
  for (const targetEpisodeId of await grantedTargetEpisodeIds(handle, userId, links.map((link) => link.targetEpisodeId), lock)) {
    derived.add(targetEpisodeId);
  }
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

/**
 * IPE-PACK-MERGE-03 - the targets (among `targetIds`) the user holds a
 * transfer grant for. Read AFTER the active links: a grant exists only for an
 * active merge (undo deletes it with the record's status), and the links have
 * already been read under lock when the caller is deciding a write.
 */
async function grantedTargetEpisodeIds(handle: Handle, userId: number, targetIds: number[], lock: boolean): Promise<number[]> {
  if (targetIds.length === 0 || !handle) return [];
  try {
    const rows: Array<{ targetEpisodeId: number }> = await maybeLock(
      handle
        .select({ targetEpisodeId: packageMergeTransferGrants.targetEpisodeId })
        .from(packageMergeTransferGrants)
        // A later merge can reuse the same target. Only that exact active
        // record's matching source, novel and target may authorize a grant.
        .innerJoin(packageMergeRecords, and(
          eq(packageMergeRecords.id, packageMergeTransferGrants.mergeRecordId),
          eq(packageMergeRecords.novelId, packageMergeTransferGrants.novelId),
          eq(packageMergeRecords.sourceEpisodeId, packageMergeTransferGrants.sourceEpisodeId),
          eq(packageMergeRecords.targetEpisodeId, packageMergeTransferGrants.targetEpisodeId),
        ))
        .where(and(
          eq(packageMergeTransferGrants.userId, userId),
          inArray(packageMergeTransferGrants.targetEpisodeId, targetIds),
          eq(packageMergeRecords.status, "active"),
        )),
      lock
    );
    return rows.map((row) => row.targetEpisodeId);
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return [];
    throw error;
  }
}

const derivedAccessBatch = new AsyncLocalStorage<{ userId: number; owned: Set<number> }>();

/**
 * IPE-REPACK-01: the batch a listing already resolved for this reader, for
 * the module that answers the realignment's half of the same question
 * (packageRepackAccess.hasRepackPackageAccess) - so the two halves share one
 * batch and the per-row question costs no query for either.
 */
export function currentDerivedAccessBatch(): { userId: number; owned: Set<number> } | undefined {
  return derivedAccessBatch.getStore();
}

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
  for (const targetEpisodeId of await grantedTargetEpisodeIds(handle, userId, cleanIds(links.map((link) => link.targetEpisodeId)), false)) {
    derived.add(targetEpisodeId);
  }
  const ownedSources = await entitledEpisodeIds(handle, userId, cleanIds(links.map((link) => link.sourceEpisodeId)), {
    lock: false,
    includeLiveOrders: false,
  });
  for (const link of links) {
    if (ownedSources.has(link.sourceEpisodeId)) derived.add(link.targetEpisodeId);
  }
  return derived;
}

// ---------------------------------------------------------------------------
// IPE-PACK-MERGE-03: rows of source packages that were removed from `episodes`
// ---------------------------------------------------------------------------

/** A removed source package as its snapshot holds it - every column but the text, plus where it reads now. */
export interface ArchivedSourceRow {
  id: number;
  novelId: number;
  episodeNumber: string;
  title: string;
  description: string | null;
  isFree: boolean;
  price: string;
  fileUrl: string | null;
  fileSize: number | null;
  fileMimeType: string | null;
  contentFormat: string | null;
  saleMode: "chapter" | "package";
  /** Always false: the package is not in the catalog. */
  isPublished: false;
  publishedAt: Date | null;
  firstPublishedAt: Date | null;
  draftProvenance: string;
  wordCount: number | null;
  sortOrder: number | null;
  createdAt: Date;
  updatedAt: Date;
  /** The merge that archived the package. */
  mergeRecordId: number;
  mergeStatus: "active" | "undone";
  /** The package the reader opens instead while the merge is active; null once it is undone. */
  readEpisodeId: number | null;
}

function metadataDate(value: unknown): Date | null {
  const stamp = snapshotTimestamp(value);
  return stamp ? new Date(stamp.iso) : null;
}

/**
 * The archived row from its metadata JSON. Null for anything that is not
 * shaped as a snapshot row is: a receipt would rather show no title than one
 * that was never the package's.
 */
export function archivedSourceRowFromMetadata(
  metadata: unknown,
  link: { mergeRecordId: number; mergeStatus: "active" | "undone"; targetEpisodeId: number }
): ArchivedSourceRow | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const row = metadata as Record<string, unknown>;
  for (const key of ["id", "novelId", "episodeNumber", "title", "price", "saleMode", "draftProvenance", "createdAt", "updatedAt", "isFree"]) {
    if (!Object.prototype.hasOwnProperty.call(row, key)) return null;
  }
  if (typeof row.id !== "number" || typeof row.novelId !== "number" || typeof row.createdAt !== "object") return null;
  const createdAt = metadataDate(row.createdAt);
  const updatedAt = metadataDate(row.updatedAt);
  if (!createdAt || !updatedAt) return null;
  return {
    id: row.id,
    novelId: row.novelId,
    episodeNumber: String(row.episodeNumber),
    title: String(row.title),
    description: row.description === null || row.description === undefined ? null : String(row.description),
    isFree: row.isFree === 1 || row.isFree === true,
    price: String(row.price),
    fileUrl: row.fileUrl === null || row.fileUrl === undefined ? null : String(row.fileUrl),
    fileSize: typeof row.fileSize === "number" ? row.fileSize : null,
    fileMimeType: row.fileMimeType === null || row.fileMimeType === undefined ? null : String(row.fileMimeType),
    contentFormat: row.contentFormat === null || row.contentFormat === undefined ? null : String(row.contentFormat),
    saleMode: row.saleMode === "chapter" ? "chapter" : "package",
    isPublished: false,
    publishedAt: metadataDate(row.publishedAt),
    firstPublishedAt: metadataDate(row.firstPublishedAt),
    draftProvenance: String(row.draftProvenance),
    wordCount: typeof row.wordCount === "number" ? row.wordCount : null,
    sortOrder: typeof row.sortOrder === "number" ? row.sortOrder : null,
    createdAt,
    updatedAt,
    mergeRecordId: link.mergeRecordId,
    mergeStatus: link.mergeStatus,
    readEpisodeId: link.mergeStatus === "active" ? link.targetEpisodeId : null,
  };
}

/**
 * The removed source packages among `episodeIds`, resolved from their
 * snapshots: the original title, label, price and file handle, and where the
 * package reads now. Never reads `episodes` and never loads the text - the
 * metadata alone is selected. An id that was not archived by a merge (never
 * merged, or merged softly and still in the catalog) is simply absent.
 */
export async function archivedSourceRowsFor(
  episodeIds: readonly number[],
  handle?: Handle,
  options: { lock?: boolean } = {}
): Promise<Map<number, ArchivedSourceRow>> {
  const archived = new Map<number, ArchivedSourceRow>();
  const ids = cleanIds(episodeIds);
  if (ids.length === 0) return archived;
  const db = handle ?? (await requireHandle());
  if (!db) return archived;
  let rows: Array<{ sourceEpisodeId: number; metadataJson: string; mergeRecordId: number; status: "active" | "undone"; targetEpisodeId: number }>;
  try {
    rows = await maybeLock(
      db
        .select({
          sourceEpisodeId: packageMergeSourceSnapshots.sourceEpisodeId,
          metadataJson: packageMergeSourceSnapshots.metadataJson,
          mergeRecordId: packageMergeRecords.id,
          status: packageMergeRecords.status,
          targetEpisodeId: packageMergeRecords.targetEpisodeId,
        })
        .from(packageMergeSourceSnapshots)
        .innerJoin(packageMergeRecords, eq(packageMergeRecords.id, packageMergeSourceSnapshots.mergeRecordId))
        .where(inArray(packageMergeSourceSnapshots.sourceEpisodeId, ids)),
      options.lock === true
    );
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return archived;
    throw error;
  }
  for (const row of rows) {
    let metadata: unknown;
    try {
      metadata = JSON.parse(row.metadataJson);
    } catch {
      continue;
    }
    const archivedRow = archivedSourceRowFromMetadata(metadata, {
      mergeRecordId: row.mergeRecordId,
      mergeStatus: row.status,
      targetEpisodeId: row.targetEpisodeId,
    });
    // The newest snapshot of an id wins: a package can be merged, restored
    // and merged again, and the last archive is the one that removed it.
    if (archivedRow && (!archived.has(row.sourceEpisodeId) || archived.get(row.sourceEpisodeId)!.mergeRecordId < row.mergeRecordId)) {
      archived.set(row.sourceEpisodeId, archivedRow);
    }
  }
  return archived;
}

/** The archived source of one episode id, or null - the single-id form of archivedSourceRowsFor. */
export async function archivedSourceRowFor(episodeId: number, handle?: Handle): Promise<ArchivedSourceRow | null> {
  return (await archivedSourceRowsFor([episodeId], handle)).get(episodeId) ?? null;
}

/**
 * How each of `episodeIds` takes part in an ACTIVE merge - and, since
 * IPE-REPACK-01, in a realignment: a package a realignment took off sale takes
 * part exactly as a merge's source (it is off sale, and never to be changed),
 * a new-layout package it registered exactly as a merge's target. Every
 * catalog writer and the checkout therefore refuse and protect both through
 * this one question, and nothing is widened by a realignment.
 *
 * A realignment's entry carries `origin: "repack"` and its `recordId` is the
 * repack record's id (packageRepackRecords) - a merge must never look that up
 * as its own. The two never share a package (each refuses the other's); should
 * one ever, the stricter role wins.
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
  await addRepackParticipation(db, ids, participation, options.lock !== false);
  return participation;
}

/**
 * IPE-REPACK-01 - the packages among `ids` that a realignment registered,
 * read AFTER the merge records (the catalog's order). A package retired by one
 * realignment and registered as a target by another is off sale: "source".
 * A missing table (0088 not applied) means no realignment, like a missing
 * merge table means no merge.
 */
async function addRepackParticipation(db: Handle, ids: number[], participation: Map<number, MergeParticipation>, lock: boolean): Promise<void> {
  let rows: Array<{ repackRecordId: number; episodeId: number; role: string }>;
  try {
    rows = await maybeLock(
      db
        .select({
          repackRecordId: packageRepackPacks.repackRecordId,
          episodeId: packageRepackPacks.episodeId,
          role: packageRepackPacks.role,
        })
        .from(packageRepackPacks)
        .where(inArray(packageRepackPacks.episodeId, ids)),
      lock
    );
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return;
    throw error;
  }
  for (const row of rows) {
    if (!ids.includes(row.episodeId)) continue;
    const role = row.role === "retired" ? "source" : "target";
    const current = participation.get(row.episodeId);
    if (current && current.role === "source") continue;
    participation.set(row.episodeId, { recordId: row.repackRecordId, role, otherEpisodeId: row.episodeId, origin: "repack" });
  }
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
  // IPE-REPACK-01: the same verdict for a realignment's packages, in its own words.
  const realigned = participation?.origin === "repack";
  if (verdict === "blocked_source") {
    throw new PackageMergeProtectionError(
      realigned ? "EPISODE_REPACK_RETIRED" : "EPISODE_MERGED_SOURCE",
      episodeId,
      realigned ? REPACK_RETIRED_MUTATION_MESSAGE : MERGED_SOURCE_MUTATION_MESSAGE
    );
  }
  throw new PackageMergeProtectionError(
    realigned ? "EPISODE_REPACK_TARGET" : "EPISODE_MERGE_TARGET",
    episodeId,
    realigned ? REPACK_TARGET_MUTATION_MESSAGE : MERGED_TARGET_MUTATION_MESSAGE
  );
}

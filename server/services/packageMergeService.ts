import { and, asc, count, desc, eq, inArray, or, sql } from "drizzle-orm";
import { assertAccountMergeClassifiedMutationsAllowed, getDb } from "../db";
import { isDuplicateKeyError } from "../helpers/databaseErrorClassifier";
import { retryEarningsDeadlock } from "./earningsDeadlockRetry";
import { EPISODE_METADATA_COLUMNS } from "./episodeColumns";
import {
  adminGiftEntitlements,
  cartItems,
  episodePurchases,
  episodes,
  novels,
  orderItems,
  orders,
  packageChapterMappings,
  packageMergeAuditLogs,
  packageMergeRecords,
  packageMergeSourceSnapshots,
  packageMergeTransferGrants,
  packageUpgrades,
  purchases,
  users,
  workspaceEditorialEpisodeStages,
  workspacePublishItems,
} from "../../drizzle/schema";
import {
  EPISODE_METADATA_KEYS,
  EPISODE_TIMESTAMP_KEYS,
  PackageMergeError,
  assertCoverageConfirmations,
  assertMergeAllowed,
  buildConversionFingerprint,
  buildMergeFingerprint,
  evaluateConversion,
  evaluatePackageMerge,
  evaluatePackageTexts,
  isPackageRow,
  parseDependents,
  serializeDependents,
  serializeEpisodeMetadata,
  sha256Text,
  snapshotTimestamp,
  transferRightUserIds,
  verifySourceSnapshot,
  type ArchiveDependents,
  type CoverageConfirmations,
  type FingerprintRow,
  type MergeEvaluation,
  type MergeFingerprintInput,
  type MergeParticipation,
  type OwnershipChannel,
  type PackageCoverage,
  type PackageMergeBlocker,
  type PackageMergeWarning,
  type PackageRowInput,
  type VerifiedSnapshot,
} from "./packageMerge.domain";
import { isPackageMergeTableMissing, listActiveMergeParticipation } from "./packageMergeAccess";
import { resolveSaleMode } from "./readerService";

/**
 * IPE-PACK-MERGE-01/02/03 - admin-only merge of two duplicate published
 * packages, where the source is REMOVED from the catalog.
 *
 * preview  - read-only; loads every fact, evaluates the rules of
 *            packageMerge.domain.ts and returns the result - including the
 *            chapter `coverage` and the affirmations it calls for - with a
 *            fingerprint over exactly what was shown.
 * execute  - ONE transaction: lock actor -> novel -> episode rows -> merge
 *            records, reload the same facts with LOCKING reads, re-evaluate,
 *            refuse on any blocker, on a fingerprint that moved, or on an
 *            affirmation the coverage calls for that was not given (the
 *            coverage is recomputed here, never taken from the preview); then
 *            insert the record, the SNAPSHOT of every column of the source
 *            row, one TRANSFER RIGHT per source owner who lacks the target,
 *            and remove the source: its chapter mappings (each archived with
 *            its id) and its row. Nothing else is written: no order,
 *            purchase, gift, wallet, sale, payout, ledger, progress or
 *            notification row is touched, and no purchase is ever rewritten as
 *            the target.
 * convert  - IPE-PACK-MERGE-03. A merge made before 0087 kept its source as an
 *            unpublished row (a "soft" merge). An administrator may turn ONE
 *            SUCH RECORD, by id, into a physical archive: previewConvert
 *            proves on the rows as they are now - the archived package is
 *            still exactly what was merged, the chapters still hold, nothing
 *            destructive would happen - and convert archives it on the
 *            fingerprint of that preview. Nothing is converted automatically;
 *            an unconverted soft merge keeps working, and undoing it keeps
 *            working, exactly as before.
 * undo     - ONE transaction under the same locks. A soft record is undone as
 *            it always was. An archived record is restored from its snapshot:
 *            both hashes are recomputed, the id and the label must be free
 *            again, the row comes back with its exact id, text, times and file
 *            handle, its mappings come back with their ids, and exactly the
 *            transfer rights of this merge are deleted. A direct purchase or
 *            gift of the target - before or after the merge - is never touched
 *            and no financial row ever is.
 * history  - read-only list with the audit rows attached.
 *
 * Locking reads everywhere a decision is made: under REPEATABLE READ a plain
 * SELECT answers from the snapshot taken when the transaction started, which
 * could predate a concurrent purchase or a concurrent merge that committed
 * while this transaction waited for a lock. Inside loadFacts the merge records
 * are read BEFORE any grant or entitlement row, the same order every other
 * locking reader of both takes (checkout, upgrade), so none of them can
 * interleave into a deadlock.
 */

type Handle = any;

export const MERGE_CONFIRMATION = "MERGE_PACKAGE";
export const UNDO_CONFIRMATION = "UNDO_PACKAGE_MERGE";
export const CONVERT_CONFIRMATION = "CONVERT_PACKAGE_MERGE";
const MAX_HISTORY = 100;
const MAX_OTHER_PACKS = 1000;
/** Chapter numbers listed by name in the record's summary; the counts beside them are always complete. */
const MAX_SUMMARY_CHAPTERS = 200;
/** Transfer rights are written in batches; a merge of a very widely bought package stays one bounded statement per batch. */
const GRANT_INSERT_CHUNK = 500;

function maybeLock<T>(query: T, lock: boolean): T {
  return lock ? ((query as any).for("update") as T) : query;
}

function timeOf(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function priceText(price: unknown): string {
  return price === null || price === undefined ? "" : String(price);
}

function isTrue(value: unknown): boolean {
  return value === true || value === 1;
}

/** A UNIX_TIMESTAMP the database answered: a whole second, or null. Anything else is refused rather than guessed. */
function epochOf(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const epoch = Number(value);
  return Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : null;
}

/** InnoDB refusing a row because another table still references it (1451) or a child row with no parent (1452). */
function isForeignKeyRefusal(error: unknown): boolean {
  let current: any = error;
  for (let depth = 0; current != null && typeof current === "object" && depth < 4; depth += 1) {
    if (current?.errno === 1451 || current?.errno === 1452 || current?.code === "ER_ROW_IS_REFERENCED_2" || current?.code === "ER_NO_REFERENCED_ROW_2") {
      return true;
    }
    current = current?.cause;
  }
  return false;
}

export interface PackageFactsView {
  id: number;
  novelId: number;
  episodeNumber: string;
  title: string;
  price: string;
  isFree: boolean;
  isPublished: boolean;
  contentLength: number;
}

function factsView(row: PackageRowInput | null): PackageFactsView | null {
  if (!row) return null;
  return {
    id: row.id,
    novelId: row.novelId,
    episodeNumber: row.episodeNumber,
    title: row.title,
    price: priceText(row.price),
    isFree: isTrue(row.isFree),
    isPublished: row.isPublished === true,
    contentLength: (row.content ?? "").length,
  };
}

function fingerprintRow(row: PackageRowInput): FingerprintRow {
  return {
    id: row.id,
    episodeNumber: row.episodeNumber,
    title: row.title,
    price: priceText(row.price),
    isFree: isTrue(row.isFree),
    isPublished: row.isPublished === true,
    saleMode: row.saleMode,
    updatedAt: timeOf(row.updatedAt),
    contentSha256: sha256Text(row.content ?? ""),
  };
}

/** A chapter-mapping row as the archive reads it: complete, with its epoch. */
interface MappingRow {
  id: number;
  novelId: number;
  packageEpisodeId: number;
  chapterEpisodeId: number;
  sortOrder: number;
  derivation: string;
  createdAtEpoch: number | null;
}

interface MergeFacts {
  latestMergeId: number;
  novelId: number | null;
  source: PackageRowInput | null;
  target: PackageRowInput | null;
  /** Every mapping row of both packages, complete. */
  mappingRows: MappingRow[];
  mappings: { source: number[]; target: number[]; sourceMappedAsChapter: boolean; targetMappedAsChapter: boolean; invalidChapters?: boolean };
  owners: { source: OwnershipChannel; target: OwnershipChannel };
  commerce: { pendingOrders: number; pendingUpgrades: number; cartLines: number };
  merges: { sourceActive: boolean; targetActive: boolean };
  /** IPE-PACK-MERGE-03 - Writer Studio rows naming the source. */
  editorial: { stages: number; publishItems: number };
  otherPacks: Array<{ id: number; episodeNumber: string }>;
  /** How each of the two packages takes part in an active merge. */
  participation: Map<number, MergeParticipation>;
  /** IPE-REPACK-01 - whether the source / the target takes part in a realignment still in effect. */
  repack: { source: boolean; target: boolean };
}

async function loadEpisodeRows(handle: Handle, ids: number[], lock: boolean): Promise<PackageRowInput[]> {
  if (ids.length === 0) return [];
  return maybeLock(
    handle
      .select({
        id: episodes.id,
        novelId: episodes.novelId,
        episodeNumber: episodes.episodeNumber,
        title: episodes.title,
        price: episodes.price,
        isFree: episodes.isFree,
        isPublished: episodes.isPublished,
        saleMode: episodes.saleMode,
        fileUrl: episodes.fileUrl,
        content: episodes.content,
        updatedAt: episodes.updatedAt,
      })
      .from(episodes)
      .where(inArray(episodes.id, ids))
      .orderBy(asc(episodes.id)),
    lock
  );
}

/** Every column of one episode row - the text included - plus the epoch of each of its timestamps. */
async function loadFullEpisodeRow(handle: Handle, id: number, lock: boolean) {
  return maybeLock(
    handle
      .select({
        ...EPISODE_METADATA_COLUMNS,
        content: episodes.content,
        publishedAtEpoch: sql<number | null>`unix_timestamp(${episodes.publishedAt})`,
        firstPublishedAtEpoch: sql<number | null>`unix_timestamp(${episodes.firstPublishedAt})`,
        createdAtEpoch: sql<number | null>`unix_timestamp(${episodes.createdAt})`,
        updatedAtEpoch: sql<number | null>`unix_timestamp(${episodes.updatedAt})`,
      })
      .from(episodes)
      .where(eq(episodes.id, id))
      .limit(1),
    lock
  );
}

const NO_OWNERS: OwnershipChannel = { order: [], wallet: [], gift: [] };

/** Who holds a REAL entitlement row for one episode, per channel. */
async function ownersOf(handle: Handle, novelId: number, episodeId: number, lock: boolean): Promise<OwnershipChannel> {
  const orderRows: Array<{ userId: number | null }> = await maybeLock(
    handle.select({ userId: purchases.userId }).from(purchases).where(eq(purchases.episodeId, episodeId)),
    lock
  );
  const walletRows: Array<{ userId: number }> = await maybeLock(
    handle.select({ userId: episodePurchases.userId }).from(episodePurchases).where(eq(episodePurchases.episodeId, episodeId)),
    lock
  );
  // The novel index leads on adminGiftEntitlements; an episode-only read would scan.
  const giftRows: Array<{ userId: number }> = await maybeLock(
    handle
      .select({ userId: adminGiftEntitlements.userId })
      .from(adminGiftEntitlements)
      .where(and(eq(adminGiftEntitlements.novelId, novelId), eq(adminGiftEntitlements.episodeId, episodeId))),
    lock
  );
  return {
    order: orderRows.flatMap((row) => (row.userId === null ? [] : [row.userId])),
    wallet: walletRows.map((row) => row.userId),
    gift: giftRows.map((row) => row.userId),
  };
}

/**
 * Commerce still in flight on EITHER package: an order that could still be
 * approved, or an upgrade quote that could still be executed, changes who
 * holds a package after the administrator confirmed who does. Cart lines are
 * counted for the source only - it is the package that goes off sale.
 */
async function liveCommerceOf(handle: Handle, sourceId: number, targetId: number, lock: boolean): Promise<{ pendingOrders: number; pendingUpgrades: number; cartLines: number }> {
  const pending = await maybeLock(
    handle
      .select({ orderId: orderItems.orderId })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(and(inArray(orderItems.episodeId, [sourceId, targetId]), eq(orders.status, "pending"))),
    lock
  );

  const upgrades: Array<{ status: string; quoteExpiresAt: Date | string; orderId: number | null }> = await maybeLock(
    handle
      .select({
        status: packageUpgrades.status,
        quoteExpiresAt: packageUpgrades.quoteExpiresAt,
        orderId: packageUpgrades.orderId,
      })
      .from(packageUpgrades)
      .where(inArray(packageUpgrades.packageEpisodeId, [sourceId, targetId])),
    lock
  );
  const now = Date.now();
  let pendingUpgrades = upgrades.filter((row) => row.status === "quoted" && (timeOf(row.quoteExpiresAt) ?? 0) > now).length;
  const createdOrderIds = Array.from(
    new Set(upgrades.flatMap((row) => (row.status === "order_created" && row.orderId !== null ? [row.orderId] : [])))
  );
  if (createdOrderIds.length > 0) {
    const createdOrders: Array<{ status: string }> = await maybeLock(
      handle.select({ status: orders.status }).from(orders).where(inArray(orders.id, createdOrderIds)),
      lock
    );
    pendingUpgrades += createdOrders.filter((row) => row.status === "pending").length;
  }

  const cartRows: Array<{ id: number }> = await handle.select({ id: cartItems.id }).from(cartItems).where(eq(cartItems.episodeId, sourceId));
  return { pendingOrders: pending.length, pendingUpgrades, cartLines: cartRows.length };
}

/**
 * IPE-PACK-MERGE-03 - the Writer Studio rows that name the source. A stage
 * row holds wees_episode_fk (ON DELETE NO ACTION): the removal would fail. A
 * publish-run item holds wpi_episode_fk (ON DELETE SET NULL): the removal
 * would silently detach it. Either is a blocker, read on the index each
 * table has on the episode id, so a merge locks that range only.
 */
async function editorialFlowOf(handle: Handle, sourceId: number, lock: boolean): Promise<{ stages: number; publishItems: number }> {
  if (sourceId === null || sourceId === undefined) return { stages: 0, publishItems: 0 };
  const stages: Array<{ id: number }> = await maybeLock(
    handle.select({ id: workspaceEditorialEpisodeStages.id }).from(workspaceEditorialEpisodeStages)
      .where(eq(workspaceEditorialEpisodeStages.episodeId, sourceId)).limit(1),
    lock
  );
  const publishItems: Array<{ id: number }> = await maybeLock(
    handle.select({ id: workspacePublishItems.id }).from(workspacePublishItems)
      .where(eq(workspacePublishItems.episodeId, sourceId)).limit(1),
    lock
  );
  return { stages: stages.length, publishItems: publishItems.length };
}

/** Other published packages of the novel - label metadata only, never text. */
async function otherPackagesOf(handle: Handle, novelId: number, excludeIds: number[]): Promise<Array<{ id: number; episodeNumber: string }>> {
  const candidates: Array<{ id: number; episodeNumber: string; saleMode: string | null; fileUrl: string | null }> = await handle
    .select({
      id: episodes.id,
      episodeNumber: episodes.episodeNumber,
      saleMode: episodes.saleMode,
      fileUrl: episodes.fileUrl,
    })
    .from(episodes)
    .where(and(eq(episodes.novelId, novelId), eq(episodes.isPublished, true)))
    .limit(MAX_OTHER_PACKS);
  return candidates
    .filter((row) => !excludeIds.includes(row.id) && resolveSaleMode(row) === "package")
    .map((row) => ({ id: row.id, episodeNumber: row.episodeNumber }));
}

// Mapping rows carry no chapter FK. Two equal sets of dangling ids do not
// prove that a reader still has the chapters after a merge or an Undo.
async function validMappingChapters(
  handle: Handle, novelId: number | null,
  rows: ReadonlyArray<{novelId: number; chapterEpisodeId: number}>, lock: boolean
): Promise<boolean> {
  if (rows.length === 0) return true;
  if (novelId === null || rows.some(r => r.novelId !== novelId)) return false;
  const ids = Array.from(new Set(rows.map(r => r.chapterEpisodeId))).sort((a, b) => a - b);
  const chapters: { id: number; novelId: number; saleMode: string }[] = await maybeLock(
    handle.select({id: episodes.id, novelId: episodes.novelId, saleMode: episodes.saleMode})
      .from(episodes).where(inArray(episodes.id, ids)).orderBy(episodes.id), lock
  );
  return chapters.length === ids.length && chapters.every(c => c.novelId === novelId && c.saleMode === "chapter");
}

async function loadFacts(handle: Handle, sourceId: number, targetId: number, options: { lock: boolean }): Promise<MergeFacts> {
  const lock = options.lock;
  const rows = await loadEpisodeRows(handle, [sourceId, targetId], lock);
  const byId = new Map(rows.map((row) => [row.id, row as PackageRowInput]));
  const source = byId.get(sourceId) ?? null;
  const target = byId.get(targetId) ?? null;
  const novelId = source?.novelId ?? target?.novelId ?? null;

  // Merge records first, before any grant or entitlement row - see the module comment.
  const allParticipation = await listActiveMergeParticipation([sourceId, targetId], handle, { lock });
  // IPE-REPACK-01: a package a realignment registered is refused outright
  // (SOURCE_IN_REPACK / TARGET_IN_REPACK below). The merge's own logic - the
  // replay, the chain check, undo - must only ever see a merge's record: a
  // realignment's entry carries a packageRepackRecords id, not a merge's.
  const repack = {
    source: allParticipation.get(sourceId)?.origin === "repack",
    target: allParticipation.get(targetId)?.origin === "repack",
  };
  const participation = new Map<number, MergeParticipation>();
  for (const [episodeId, entry] of Array.from(allParticipation)) if (entry.origin !== "repack") participation.set(episodeId, entry);

  // The complete rows: an archive removes the source's mappings by id and
  // puts them back by id, so nothing less than the whole row is read here.
  const mappingRows: MappingRow[] = await maybeLock(
    handle
      .select({
        id: packageChapterMappings.id,
        novelId: packageChapterMappings.novelId,
        packageEpisodeId: packageChapterMappings.packageEpisodeId,
        chapterEpisodeId: packageChapterMappings.chapterEpisodeId,
        sortOrder: packageChapterMappings.sortOrder,
        derivation: packageChapterMappings.derivation,
        createdAtEpoch: sql<number | null>`unix_timestamp(${packageChapterMappings.createdAt})`,
      })
      .from(packageChapterMappings)
      .where(
        or(inArray(packageChapterMappings.packageEpisodeId, [sourceId, targetId]), inArray(packageChapterMappings.chapterEpisodeId, [sourceId, targetId]))
      ),
    lock
  );

  const invalidChapters = !(await validMappingChapters(handle, novelId, mappingRows, lock));
  const editorial = source ? await editorialFlowOf(handle, sourceId, lock) : { stages: 0, publishItems: 0 };

  // Commerce before the owners: a pending order is a blocker that throws here,
  // and the transaction then never holds an entitlement lock while it waits
  // for an approval that holds the order row.
  const commerce = source ? await liveCommerceOf(handle, sourceId, targetId, lock) : { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 };

  const owners =
    novelId === null
      ? { source: NO_OWNERS, target: NO_OWNERS }
      : {
          source: source ? await ownersOf(handle, novelId, sourceId, lock) : NO_OWNERS,
          target: target ? await ownersOf(handle, novelId, targetId, lock) : NO_OWNERS,
        };

  // The timestamps of merge and undo can be identical. Bind a new preview to
  // the latest record even when it has already been undone, so a delayed
  // retry cannot silently reapply a merge that an admin just rolled back.
  const [last] = await maybeLock(
    handle.select({ id: packageMergeRecords.id }).from(packageMergeRecords)
      .where(eq(packageMergeRecords.sourceEpisodeId, sourceId))
      .orderBy(desc(packageMergeRecords.id)).limit(1),
    lock
  );
  const otherPacks = novelId === null ? [] : await otherPackagesOf(handle, novelId, [sourceId, targetId]);

  return {
    novelId,
    source,
    target,
    mappingRows,
    mappings: {
      source: mappingRows.filter((row) => row.packageEpisodeId === sourceId).map((row) => row.chapterEpisodeId),
      target: mappingRows.filter((row) => row.packageEpisodeId === targetId).map((row) => row.chapterEpisodeId),
      ...(invalidChapters ? { invalidChapters: true } : {}),
      sourceMappedAsChapter: mappingRows.some((row) => row.chapterEpisodeId === sourceId),
      targetMappedAsChapter: mappingRows.some((row) => row.chapterEpisodeId === targetId),
    },
    owners,
    commerce,
    merges: {
      sourceActive: participation.has(sourceId),
      targetActive: participation.has(targetId),
      ...(repack.source || repack.target ? { sourceInRepack: repack.source, targetInRepack: repack.target } : {}),
    },
    editorial,
    otherPacks,
    latestMergeId: last?.id ?? 0,
    participation,
    repack,
  };
}

function fingerprintOf(actorAdminId: number, facts: MergeFacts, evaluation: MergeEvaluation): string | null {
  if (!facts.novelId || !facts.source || !facts.target) return null;
  const input: MergeFingerprintInput = {
    latestMergeId: facts.latestMergeId,
    actorAdminId,
    novelId: facts.novelId,
    source: fingerprintRow(facts.source),
    target: fingerprintRow(facts.target),
    mappings: facts.mappings,
    owners: { source: facts.owners.source, target: facts.owners.target, overlap: evaluation.effect?.overlapIds ?? [] },
    commerce: facts.commerce,
    editorial: facts.editorial,
    coverage: evaluation.coverage,
  };
  return buildMergeFingerprint(input);
}

export interface PackageMergePreview {
  fingerprint: string | null;
  canMerge: boolean;
  confirmation: typeof MERGE_CONFIRMATION;
  blockers: PackageMergeBlocker[];
  warnings: PackageMergeWarning[];
  source: PackageFactsView | null;
  target: PackageFactsView | null;
  /** How the source's chapters are proven present in the target, and the affirmations that calls for. Complete number lists, never text. */
  coverage: PackageCoverage | null;
  comparison: MergeEvaluation["comparison"];
  ownership: MergeEvaluation["effect"];
  mappings: MergeFacts["mappings"];
  commerce: MergeFacts["commerce"];
  merges: MergeFacts["merges"];
  /** IPE-PACK-MERGE-03: what removing the source would take with it. */
  archive: { mappingsRemoved: number; stageRows: number; publishRunRows: number };
}

/** Read-only. Safe to call as often as the administrator changes the selection. */
export async function previewPackageMerge(
  input: { sourceEpisodeId: number; targetEpisodeId: number },
  actorAdminId: number
): Promise<PackageMergePreview> {
  const database = await getDb();
  if (!database) throw new PackageMergeError("DATABASE_UNAVAILABLE");

  const facts = await loadFacts(database, input.sourceEpisodeId, input.targetEpisodeId, { lock: false });
  const evaluation = evaluatePackageMerge(facts);
  return {
    fingerprint: fingerprintOf(actorAdminId, facts, evaluation),
    canMerge: evaluation.blockers.length === 0,
    confirmation: MERGE_CONFIRMATION,
    blockers: evaluation.blockers,
    warnings: evaluation.warnings,
    source: factsView(facts.source),
    target: factsView(facts.target),
    coverage: evaluation.coverage,
    comparison: evaluation.comparison,
    ownership: evaluation.effect,
    mappings: facts.mappings,
    commerce: facts.commerce,
    merges: facts.merges,
    archive: {
      mappingsRemoved: facts.mappingRows.filter((row) => row.packageEpisodeId === input.sourceEpisodeId).length,
      stageRows: facts.editorial.stages,
      publishRunRows: facts.editorial.publishItems,
    },
  };
}

/**
 * Locks, in the catalog's canonical write order, the actor (whose CURRENT
 * role is re-read - a role change that landed before this lock is the one
 * that counts, never the role on the session), then the novel, then the two
 * episode rows in ascending id. Every merge and undo takes the same locks in
 * the same order, so two of them queue instead of interleaving.
 */
async function lockMergeScope(tx: Handle, actorAdminId: number, episodeIds: number[]): Promise<void> {
  const [actor] = await tx.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, actorAdminId)).for("update");
  if (!actor || actor.role !== "admin") throw new PackageMergeError("ACTOR_NOT_ADMIN");

  const episodeIdsSorted = Array.from(new Set(episodeIds)).sort((a, b) => a - b);
  const owners: Array<{ id: number; novelId: number }> = await tx
    .select({ id: episodes.id, novelId: episodes.novelId })
    .from(episodes)
    .where(inArray(episodes.id, episodeIdsSorted));
  const novelIds = Array.from(new Set(owners.map((row) => row.novelId))).sort((a, b) => a - b);
  if (novelIds.length > 0) {
    await tx
      .select({ id: novels.id })
      .from(novels)
      .where(inArray(novels.id, novelIds))
      .orderBy(asc(novels.id))
      .for("update");
  }
  if (episodeIdsSorted.length > 0) {
    await tx
      .select({ id: episodes.id })
      .from(episodes)
      .where(inArray(episodes.id, episodeIdsSorted))
      .orderBy(asc(episodes.id))
      .for("update");
  }
}

/**
 * What the record keeps of the chapters: how they were proven, how many were
 * paired and how many came extra, and the chapters whose prose differed when
 * the administrator affirmed that - numbers only, bounded. Records merged
 * before IPE-PACK-MERGE-02 carry no `coverage`; the history reads them as before.
 */
function coverageSummaryOf(coverage: PackageCoverage | null) {
  if (!coverage) return null;
  const changed = coverage.matches.filter((match) => !match.bodyEqual).map((match) => match.source);
  return {
    mode: coverage.mode,
    pairedChapters: coverage.matches.length,
    extraChapters: coverage.extra.length,
    changedChapters: changed.slice(0, MAX_SUMMARY_CHAPTERS),
    changedCount: changed.length,
  };
}

function executedSummaryOf(facts: MergeFacts, evaluation: MergeEvaluation) {
  const coverage = evaluation.coverage;
  return JSON.stringify({
    sourceEpisodeId: facts.source?.id ?? null,
    targetEpisodeId: facts.target?.id ?? null,
    coverage: coverageSummaryOf(coverage),
    // What the administrator affirmed beyond the acknowledgement. Execute
    // refuses unless each of these the coverage called for was given.
    confirmations: coverage
      ? { expansion: coverage.requiresExpansionConfirmation, contentChange: coverage.requiresContentConfirmation }
      : null,
    ownership: evaluation.effect
      ? {
          source: evaluation.effect.source,
          target: evaluation.effect.target,
          overlap: evaluation.effect.overlap,
          newRights: evaluation.effect.newRights,
        }
      : null,
  });
}

function parsedSummary(record: { executedSummary: string }): Record<string, unknown> {
  try {
    const parsed = JSON.parse(record.executedSummary);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export interface PackageMergeRecordView {
  id: number;
  novelId: number;
  sourceEpisodeId: number;
  targetEpisodeId: number;
  status: "active" | "undone";
  sourceEpisodeNumber: string;
  /** The original title of the source package, from its snapshot; null for a soft merge, which still has its row. */
  sourceTitle: string | null;
  /** IPE-PACK-MERGE-03: true when the source row was removed and is held in a snapshot. */
  archived: boolean;
  /** Transfer rights the archive wrote for this merge; 0 once it is undone. */
  transferGrants: number;
  executedSummary: Record<string, unknown>;
  executedAt: Date | string;
  undoneAt: Date | string | null;
  mergedBy: { actorAdminId: number; reason: string; at: Date | string } | null;
  undoneBy: { actorAdminId: number; reason: string; at: Date | string } | null;
  /** The administrator who turned a soft merge into a physical archive, and when. */
  convertedBy: { actorAdminId: number; reason: string; at: Date | string } | null;
}

const RECORD_COLUMNS = {
  id: packageMergeRecords.id,
  novelId: packageMergeRecords.novelId,
  sourceEpisodeId: packageMergeRecords.sourceEpisodeId,
  targetEpisodeId: packageMergeRecords.targetEpisodeId,
  status: packageMergeRecords.status,
  sourceEpisodeNumber: packageMergeRecords.sourceEpisodeNumber,
  executedSummary: packageMergeRecords.executedSummary,
  executedAt: packageMergeRecords.executedAt,
  undoneAt: packageMergeRecords.undoneAt,
};

/** A read of what migration 0087 added: on a database that predates it, nothing of it can exist. */
async function readOrAbsentBefore0087<T>(read: () => Promise<T>, absent: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return absent;
    throw error;
  }
}

/**
 * What IPE-PACK-MERGE-03 added to each record, read by record id after the
 * records themselves: the title its snapshot keeps - so the history can name
 * an archived package, whose row is gone - and how many transfer rights it
 * holds. A title and a count, never a reader id or package text.
 */
async function archiveFactsOf(handle: Handle, recordIds: number[]): Promise<{ titles: Map<number, string>; grants: Map<number, number> }> {
  if (recordIds.length === 0) return { titles: new Map(), grants: new Map() };
  const snapshots: Array<{ mergeRecordId: number; sourceTitle: string }> = await readOrAbsentBefore0087(
    () => handle
      .select({ mergeRecordId: packageMergeSourceSnapshots.mergeRecordId, sourceTitle: packageMergeSourceSnapshots.sourceTitle })
      .from(packageMergeSourceSnapshots)
      .where(inArray(packageMergeSourceSnapshots.mergeRecordId, recordIds)),
    []
  );
  const grantCounts: Array<{ mergeRecordId: number; granted: number }> = await readOrAbsentBefore0087(
    () => handle
      .select({ mergeRecordId: packageMergeTransferGrants.mergeRecordId, granted: count() })
      .from(packageMergeTransferGrants)
      .where(inArray(packageMergeTransferGrants.mergeRecordId, recordIds))
      .groupBy(packageMergeTransferGrants.mergeRecordId),
    []
  );
  return {
    titles: new Map(snapshots.map((row) => [row.mergeRecordId, row.sourceTitle])),
    grants: new Map(grantCounts.map((row) => [row.mergeRecordId, Number(row.granted)])),
  };
}

async function readRecords(handle: Handle, where: any, limit: number, lock: boolean): Promise<PackageMergeRecordView[]> {
  const records: Array<any> = await maybeLock(
    handle
      .select(RECORD_COLUMNS)
      .from(packageMergeRecords)
      .where(where)
      .orderBy(desc(packageMergeRecords.id))
      .limit(limit),
    lock
  );
  if (records.length === 0) return [];
  const recordIds = records.map((record) => record.id);
  const audits: Array<any> = await handle
    .select({
      mergeRecordId: packageMergeAuditLogs.mergeRecordId,
      action: packageMergeAuditLogs.action,
      actorAdminId: packageMergeAuditLogs.actorAdminId,
      reason: packageMergeAuditLogs.reason,
      createdAt: packageMergeAuditLogs.createdAt,
    })
    .from(packageMergeAuditLogs)
    .where(inArray(packageMergeAuditLogs.mergeRecordId, recordIds))
    .orderBy(asc(packageMergeAuditLogs.id));
  const auditsByRecord = new Map<number, any[]>();
  for (const audit of audits) {
    const list = auditsByRecord.get(audit.mergeRecordId) ?? [];
    list.push(audit);
    auditsByRecord.set(audit.mergeRecordId, list);
  }
  const archive = await archiveFactsOf(handle, recordIds);
  return records.map((record) => {
    const rows = auditsByRecord.get(record.id) ?? [];
    const merged = rows.find((row) => row.action === "merged") ?? null;
    const undone = rows.find((row) => row.action === "undone") ?? null;
    const converted = rows.find((row) => row.action === "converted") ?? null;
    return {
      id: record.id,
      novelId: record.novelId,
      sourceEpisodeId: record.sourceEpisodeId,
      targetEpisodeId: record.targetEpisodeId,
      status: record.status,
      sourceEpisodeNumber: record.sourceEpisodeNumber,
      sourceTitle: archive.titles.get(record.id) ?? null,
      // Archived means a snapshot row exists for this record - its key, never its text.
      archived: archive.titles.has(record.id),
      transferGrants: archive.grants.get(record.id) ?? 0,
      executedSummary: parsedSummary(record),
      executedAt: record.executedAt,
      undoneAt: record.undoneAt,
      mergedBy: merged ? { actorAdminId: merged.actorAdminId, reason: merged.reason, at: merged.createdAt } : null,
      undoneBy: undone ? { actorAdminId: undone.actorAdminId, reason: undone.reason, at: undone.createdAt } : null,
      convertedBy: converted ? { actorAdminId: converted.actorAdminId, reason: converted.reason, at: converted.createdAt } : null,
    };
  });
}

function affectedRowsOf(result: any): number | null {
  const value = result?.[0]?.affectedRows ?? result?.affectedRows;
  return typeof value === "number" ? value : null;
}

// ---------------------------------------------------------------------------
// IPE-PACK-MERGE-03: the archive itself
// ---------------------------------------------------------------------------

/** What is written about the source when it is removed. */
interface SourceSnapshotValues {
  sourceEpisodeId: number;
  novelId: number;
  sourceTitle: string;
  sourceEpisodeNumber: string;
  fileUrl: string | null;
  metadataJson: string;
  metadataSha256: string;
  content: string;
  contentSha256: string;
  contentLength: number;
  dependentsJson: string;
  dependentsSha256: string;
  restoreIsPublished: boolean;
  archivedByAdminId: number;
  archivedAt: Date;
}

/**
 * The snapshot of a source row: every column but the text as canonical JSON
 * with the database's own epoch for each timestamp, the text itself, and the
 * rows that are removed with it. `restoreIsPublished` is true for every
 * archive - the one a converted soft merge keeps is false only because the
 * soft merge itself set it, and undo gives the package back on sale.
 */
function snapshotValuesOf(
  fullRow: Record<string, any>,
  mappingRows: MappingRow[],
  actorAdminId: number
): SourceSnapshotValues {
  const metadataRow: Record<string, unknown> = {};
  for (const key of EPISODE_METADATA_KEYS) metadataRow[key] = fullRow[key];
  // The database's own epoch for each timestamp, read beside the row.
  const epochs: Record<string, number | null> = {
    publishedAt: epochOf(fullRow.publishedAtEpoch),
    firstPublishedAt: epochOf(fullRow.firstPublishedAtEpoch),
    createdAt: epochOf(fullRow.createdAtEpoch),
    updatedAt: epochOf(fullRow.updatedAtEpoch),
  };
  // A time the database did not state as a whole second is never stored as
  // "no time" - that would put the package back without one of its dates. The
  // archive is refused before anything is written; the four columns are
  // plain TIMESTAMPs, so this is a guard against a future column type.
  for (const key of EPISODE_TIMESTAMP_KEYS) {
    if (fullRow[key] !== null && fullRow[key] !== undefined && epochs[key] === null) {
      throw new PackageMergeError("SOURCE_SNAPSHOT_UNAVAILABLE");
    }
  }
  const metadataJson = serializeEpisodeMetadata(metadataRow, epochs);
  const content: string = fullRow.content ?? "";
  const dependents: ArchiveDependents = {
    version: 1,
    mappings: mappingRows.map((row) => ({
      id: row.id,
      novelId: row.novelId,
      packageEpisodeId: row.packageEpisodeId,
      chapterEpisodeId: row.chapterEpisodeId,
      sortOrder: row.sortOrder,
      derivation: row.derivation,
      createdAt: row.createdAtEpoch === null ? null : { epoch: row.createdAtEpoch, iso: new Date(row.createdAtEpoch * 1000).toISOString() },
    })),
  };
  const dependentsJson = serializeDependents(dependents);
  return {
    sourceEpisodeId: fullRow.id,
    novelId: fullRow.novelId,
    sourceTitle: fullRow.title,
    sourceEpisodeNumber: fullRow.episodeNumber,
    fileUrl: fullRow.fileUrl ?? null,
    metadataJson,
    metadataSha256: sha256Text(metadataJson),
    content,
    contentSha256: sha256Text(content),
    contentLength: content.length,
    dependentsJson,
    dependentsSha256: sha256Text(dependentsJson),
    restoreIsPublished: true,
    archivedByAdminId: actorAdminId,
    archivedAt: new Date(),
  };
}

/** The restored row: every column from the snapshot, timestamps through FROM_UNIXTIME so no time zone is involved. */
function restoredEpisodeValues(verified: VerifiedSnapshot, restoreIsPublished: boolean): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const key of EPISODE_METADATA_KEYS) {
    if ((EPISODE_TIMESTAMP_KEYS as readonly string[]).includes(key)) {
      const stamp = snapshotTimestamp(verified.metadata[key]);
      values[key] = stamp ? sql`from_unixtime(${stamp.epoch})` : null;
      continue;
    }
    const value = verified.metadata[key];
    values[key] = (EPISODE_METADATA_COLUMNS as Record<string, any>)[key]?.dataType === "boolean" ? value === 1 || value === true : value;
  }
  values.isPublished = restoreIsPublished;
  // A row that comes back on sale gets its first-published marker only if it
  // never had one - the rule of every publish path, and of the soft undo.
  if (restoreIsPublished && values.firstPublishedAt === null) values.firstPublishedAt = sql`now()`;
  values.content = verified.content;
  return values;
}

/**
 * Removes the source in the caller's transaction, after every rule held:
 * the snapshot is written FIRST (nothing is removed before every column of
 * the row is recoverable), then one transfer right per source owner who
 * lacks the target, then the mappings the package held, then the row. Each
 * statement is checked: a count that is not what was proven rolls the whole
 * transaction back.
 */
async function archiveSource(
  tx: Handle,
  recordId: number,
  targetId: number,
  snapshot: SourceSnapshotValues,
  mappingRows: MappingRow[],
  grantUserIds: number[]
): Promise<{ grants: number; mappingsRemoved: number }> {
  if (grantUserIds.length) await assertAccountMergeClassifiedMutationsAllowed(grantUserIds, tx);
  await tx.insert(packageMergeSourceSnapshots).values({ mergeRecordId: recordId, ...snapshot });

  for (let offset = 0; offset < grantUserIds.length; offset += GRANT_INSERT_CHUNK) {
    await tx.insert(packageMergeTransferGrants).values(
      grantUserIds.slice(offset, offset + GRANT_INSERT_CHUNK).map((userId) => ({
        mergeRecordId: recordId,
        userId,
        novelId: snapshot.novelId,
        sourceEpisodeId: snapshot.sourceEpisodeId,
        targetEpisodeId: targetId,
      }))
    );
  }

  if (mappingRows.length > 0) {
    const unmapped = await tx.delete(packageChapterMappings).where(eq(packageChapterMappings.packageEpisodeId, snapshot.sourceEpisodeId));
    if (affectedRowsOf(unmapped) !== mappingRows.length) throw new PackageMergeError("PREVIEW_STALE");
  }

  try {
    const removed = await tx.delete(episodes).where(eq(episodes.id, snapshot.sourceEpisodeId));
    if (affectedRowsOf(removed) !== 1) throw new PackageMergeError("PREVIEW_STALE");
  } catch (error) {
    // The database itself refusing the removal - a Writer Studio row that
    // named the package between the proof and this statement. Nothing has
    // been lost: the transaction rolls back whole.
    if (isForeignKeyRefusal(error)) throw new PackageMergeError("SOURCE_IN_EDITORIAL_FLOW");
    throw error;
  }
  return { grants: grantUserIds.length, mappingsRemoved: mappingRows.length };
}

export interface ExecutePackageMergeInput {
  sourceEpisodeId: number;
  targetEpisodeId: number;
  fingerprint: string;
  reason: string;
  confirmation: string;
  /** "Source owners will also read the target's extra chapters" - required when the coverage says so. */
  confirmExpansion?: boolean;
  /** "Source owners will read the target's prose for the chapters that differ" - required when the coverage says so. */
  confirmContentChange?: boolean;
}

/**
 * Removes the source package into the target. Idempotent: a request that
 * arrives after the merge was done - a retry, a double click, or a concurrent
 * call - finds the active record for this exact pair under the locks and
 * returns it with alreadyMerged = true instead of writing anything. The UNIQUE
 * generated markers of packageMergeRecords are the database-level backstop.
 *
 * The two affirmations are decided here under lock, from the coverage
 * recomputed on the locked rows - never trusted from the preview or the
 * request. They are asked for only once the fingerprint matched: a preview
 * that moved is reported as moved, not as a box left unticked on a preview
 * that never showed what the box is about.
 */
export async function executePackageMerge(
  input: ExecutePackageMergeInput,
  actorAdminId: number
): Promise<{ record: PackageMergeRecordView; alreadyMerged: boolean }> {
  if (input.confirmation !== MERGE_CONFIRMATION) throw new PackageMergeError("CONFIRMATION_REQUIRED");
  const sourceId = input.sourceEpisodeId;
  const targetId = input.targetEpisodeId;
  if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(targetId) || sourceId <= 0 || targetId <= 0) {
    throw new PackageMergeError("INVALID_INPUT");
  }
  if (sourceId === targetId) throw new PackageMergeError("SAME_EPISODE");
  if (!/^[a-f0-9]{64}$/.test(input.fingerprint)) throw new PackageMergeError("PREVIEW_STALE");

  const database = await getDb();
  if (!database) throw new PackageMergeError("DATABASE_UNAVAILABLE");

  // A checkout can hold the merge record while it waits for a row this
  // transaction has locked, or the other way round; InnoDB resolves that by
  // making either one the deadlock victim. Nothing has been written when it
  // happens and the whole decision is made again under lock, so a victim is
  // retried on a fresh transaction exactly like every checkout is - it then
  // sees the pending order or the new owner that won the race.
  return retryEarningsDeadlock(() => database.transaction(async (tx: Handle) => {
    await lockMergeScope(tx, actorAdminId, [sourceId, targetId]);

    const facts = await loadFacts(tx, sourceId, targetId, { lock: true });

    // Replay: this exact source is already retired into this exact target.
    const asSource = facts.participation.get(sourceId);
    if (asSource && asSource.role === "source" && asSource.otherEpisodeId === targetId) {
      const [record] = await readRecords(tx, eq(packageMergeRecords.id, asSource.recordId), 1, true);
      if (record && record.status === "active") return { record, alreadyMerged: true };
    }

    const evaluation = evaluatePackageMerge(facts);
    assertMergeAllowed(evaluation);

    const fingerprint = fingerprintOf(actorAdminId, facts, evaluation);
    if (!fingerprint || fingerprint !== input.fingerprint) throw new PackageMergeError("PREVIEW_STALE");
    assertCoverageConfirmations(evaluation.coverage, {
      expansion: input.confirmExpansion === true,
      contentChange: input.confirmContentChange === true,
    });

    // Every column of the row, under the same lock the decision was made on,
    // and the snapshot built from it - BEFORE the first write, so a row that
    // cannot be archived whole is refused with nothing written at all.
    const [fullRow] = await loadFullEpisodeRow(tx, sourceId, true);
    if (!fullRow || fullRow.id !== sourceId) throw new PackageMergeError("PREVIEW_STALE");

    // The mappings the package holds go with it; they are identical to the
    // target's (UNSAFE_MAPPINGS otherwise), so every source owner still reads
    // those chapters - through the target.
    const sourceMappings = facts.mappingRows.filter((row) => row.packageEpisodeId === sourceId);
    const snapshot = snapshotValuesOf(fullRow, sourceMappings, actorAdminId);

    let recordId: number;
    try {
      const inserted = await tx.insert(packageMergeRecords).values({
        novelId: facts.novelId as number,
        sourceEpisodeId: sourceId,
        targetEpisodeId: targetId,
        status: "active",
        previewFingerprint: fingerprint,
        sourceEpisodeNumber: facts.source?.episodeNumber ?? "",
        sourceContentSha256: sha256Text(facts.source?.content ?? ""),
        targetContentSha256: sha256Text(facts.target?.content ?? ""),
        executedSummary: executedSummaryOf(facts, evaluation),
        executedAt: new Date(),
      });
      recordId = Number((inserted as any)?.[0]?.insertId ?? (inserted as any)?.insertId);
    } catch (error) {
      // The generated-marker UNIQUE indexes: another execute won the race.
      if (isDuplicateKeyError(error)) throw new PackageMergeError("SOURCE_ALREADY_MERGED");
      throw error;
    }
    if (!Number.isInteger(recordId) || recordId <= 0) throw new PackageMergeError("PREVIEW_STALE");

    const archived = await archiveSource(tx, recordId, targetId, snapshot, sourceMappings, transferRightUserIds(facts.owners.source, facts.owners.target));

    await tx.insert(packageMergeAuditLogs).values({
      mergeRecordId: recordId,
      action: "merged",
      actorAdminId,
      reason: input.reason,
      safeMetadata: JSON.stringify({
        novelId: facts.novelId,
        sourceEpisodeId: sourceId,
        targetEpisodeId: targetId,
        previewFingerprint: fingerprint,
        // How the chapters were proven and what was affirmed about them - ids and counts only.
        coverage: {
          mode: evaluation.coverage?.mode ?? null,
          pairedChapters: evaluation.coverage?.matches.length ?? 0,
          extraChapters: evaluation.coverage?.extra.length ?? 0,
          changedChapters: evaluation.coverage?.matches.filter((match) => !match.bodyEqual).length ?? 0,
        },
        confirmations: evaluation.coverage
          ? {
              expansion: evaluation.coverage.requiresExpansionConfirmation,
              contentChange: evaluation.coverage.requiresContentConfirmation,
            }
          : null,
        // What the archive wrote and removed - counts only, never a reader id or package text.
        archive: {
          transferGrants: archived.grants,
          mappingsRemoved: archived.mappingsRemoved,
          sourceRowRemoved: true,
          snapshotSha256: snapshot.metadataSha256,
        },
      }),
    });

    const [record] = await readRecords(tx, eq(packageMergeRecords.id, recordId), 1, false);
    return { record, alreadyMerged: false };
  }));
}

// ---------------------------------------------------------------------------
// IPE-PACK-MERGE-03: conversion of a soft merge into a physical archive
// ---------------------------------------------------------------------------

/** The merge record a conversion works on, as the service reads it. */
interface StoredRecord {
  id: number;
  novelId: number;
  sourceEpisodeId: number;
  targetEpisodeId: number;
  status: "active" | "undone";
  sourceEpisodeNumber: string;
  sourceContentSha256: string;
  targetContentSha256: string;
}

async function loadStoredRecord(handle: Handle, recordId: number, lock: boolean): Promise<StoredRecord | null> {
  const [stored] = await maybeLock(
    handle
      .select({
        id: packageMergeRecords.id,
        novelId: packageMergeRecords.novelId,
        sourceEpisodeId: packageMergeRecords.sourceEpisodeId,
        targetEpisodeId: packageMergeRecords.targetEpisodeId,
        status: packageMergeRecords.status,
        sourceEpisodeNumber: packageMergeRecords.sourceEpisodeNumber,
        sourceContentSha256: packageMergeRecords.sourceContentSha256,
        targetContentSha256: packageMergeRecords.targetContentSha256,
      })
      .from(packageMergeRecords)
      .where(eq(packageMergeRecords.id, recordId))
      .limit(1),
    lock
  );
  return stored ?? null;
}

/** Whether a record holds a snapshot - by its key alone, never the text. */
async function hasSnapshot(handle: Handle, recordId: number, lock: boolean): Promise<boolean> {
  const [row] = await maybeLock(
    handle
      .select({ mergeRecordId: packageMergeSourceSnapshots.mergeRecordId })
      .from(packageMergeSourceSnapshots)
      .where(eq(packageMergeSourceSnapshots.mergeRecordId, recordId))
      .limit(1),
    lock
  );
  return row !== undefined;
}

/** The whole snapshot of one record, by record id - for undo, which restores from it. */
async function loadSnapshot(handle: Handle, recordId: number, lock: boolean) {
  const [snapshot] = await maybeLock(
    handle
      .select({
        mergeRecordId: packageMergeSourceSnapshots.mergeRecordId,
        sourceEpisodeId: packageMergeSourceSnapshots.sourceEpisodeId,
        novelId: packageMergeSourceSnapshots.novelId,
        metadataJson: packageMergeSourceSnapshots.metadataJson,
        metadataSha256: packageMergeSourceSnapshots.metadataSha256,
        content: packageMergeSourceSnapshots.content,
        contentSha256: packageMergeSourceSnapshots.contentSha256,
        dependentsJson: packageMergeSourceSnapshots.dependentsJson,
        dependentsSha256: packageMergeSourceSnapshots.dependentsSha256,
        restoreIsPublished: packageMergeSourceSnapshots.restoreIsPublished,
      })
      .from(packageMergeSourceSnapshots)
      .where(eq(packageMergeSourceSnapshots.mergeRecordId, recordId))
      .limit(1),
    lock
  );
  return snapshot ?? null;
}

export interface PackageConversionPreview {
  fingerprint: string | null;
  canConvert: boolean;
  /** True when the record has already been archived - a replay of a conversion reads this and writes nothing. */
  alreadyArchived: boolean;
  confirmation: typeof CONVERT_CONFIRMATION;
  record: PackageMergeRecordView | null;
  blockers: PackageMergeBlocker[];
  warnings: PackageMergeWarning[];
  source: PackageFactsView | null;
  target: PackageFactsView | null;
  coverage: PackageCoverage | null;
  comparison: ReturnType<typeof evaluatePackageTexts>["comparison"] | null;
  ownership: MergeEvaluation["effect"];
  mappings: MergeFacts["mappings"];
  commerce: MergeFacts["commerce"];
  archive: { mappingsRemoved: number; stageRows: number; publishRunRows: number };
}

function conversionFingerprintOf(actorAdminId: number, stored: StoredRecord, facts: MergeFacts, evaluation: ReturnType<typeof evaluateConversion>): string | null {
  if (!facts.novelId || !facts.source || !facts.target) return null;
  return buildConversionFingerprint({
    recordId: stored.id,
    actorAdminId,
    novelId: facts.novelId,
    source: fingerprintRow(facts.source),
    target: fingerprintRow(facts.target),
    mappings: facts.mappings,
    owners: { source: facts.owners.source, target: facts.owners.target, overlap: evaluation.effect?.overlapIds ?? [] },
    commerce: facts.commerce,
    editorial: facts.editorial,
    coverage: evaluation.coverage,
  });
}

/**
 * Read-only. May this soft merge be turned into a physical archive? Proven on
 * the rows as they are now, with the merge's own rules plus the proof that the
 * archived package is still exactly what was merged. An already archived
 * record answers alreadyArchived and needs nothing else.
 */
export async function previewConvertPackageMerge(
  input: { mergeRecordId: number },
  actorAdminId: number
): Promise<PackageConversionPreview> {
  if (!Number.isSafeInteger(input.mergeRecordId) || input.mergeRecordId <= 0) throw new PackageMergeError("RECORD_NOT_FOUND");
  const database = await getDb();
  if (!database) throw new PackageMergeError("DATABASE_UNAVAILABLE");

  const [record] = await readRecords(database, eq(packageMergeRecords.id, input.mergeRecordId), 1, false);
  if (!record) throw new PackageMergeError("RECORD_NOT_FOUND");
  if (record.status !== "active") throw new PackageMergeError("RECORD_NOT_ACTIVE");
  const stored = await loadStoredRecord(database, input.mergeRecordId, false);
  if (!stored) throw new PackageMergeError("RECORD_NOT_FOUND");

  const empty = {
    record,
    confirmation: CONVERT_CONFIRMATION as typeof CONVERT_CONFIRMATION,
    blockers: [] as PackageMergeBlocker[],
    warnings: [] as PackageMergeWarning[],
    coverage: null,
    comparison: null,
    ownership: null,
    archive: { mappingsRemoved: 0, stageRows: 0, publishRunRows: 0 },
  };
  if (record.archived) {
    return { ...empty, fingerprint: null, canConvert: false, alreadyArchived: true, source: null, target: null, mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false }, commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 } };
  }

  const facts = await loadFacts(database, stored.sourceEpisodeId, stored.targetEpisodeId, { lock: false });
  const evaluation = evaluateConversion({
    record: stored,
    source: facts.source,
    target: facts.target,
    mappings: facts.mappings,
    owners: facts.owners,
    commerce: facts.commerce,
    editorial: facts.editorial,
    chained: Array.from(facts.participation.values()).some((entry) => entry.recordId !== stored.id),
    // IPE-REPACK-01: the archive would remove a package a realignment keeps for its buyers.
    repack: facts.repack.source || facts.repack.target,
  });
  return {
    ...empty,
    fingerprint: conversionFingerprintOf(actorAdminId, stored, facts, evaluation),
    canConvert: evaluation.blockers.length === 0,
    alreadyArchived: false,
    blockers: evaluation.blockers,
    warnings: evaluation.warnings,
    source: factsView(facts.source),
    target: factsView(facts.target),
    coverage: evaluation.coverage,
    comparison: evaluation.comparison,
    ownership: evaluation.effect,
    mappings: facts.mappings,
    commerce: facts.commerce,
    archive: {
      mappingsRemoved: facts.mappingRows.filter((row) => row.packageEpisodeId === stored.sourceEpisodeId).length,
      stageRows: facts.editorial.stages,
      publishRunRows: facts.editorial.publishItems,
    },
  };
}

export interface ConvertPackageMergeInput {
  mergeRecordId: number;
  fingerprint: string;
  reason: string;
  confirmation: string;
  confirmExpansion?: boolean;
  confirmContentChange?: boolean;
}

/**
 * Turns ONE soft merge, by id and on its preview's fingerprint, into a
 * physical archive - inside one transaction, under the same locks as a merge.
 * Idempotent: a replay finds the snapshot and returns alreadyConverted.
 *
 * Nothing is converted by a migration or in bulk. The record keeps its id and
 * its summary; a 'converted' audit row is added beside its 'merged' row.
 */
export async function convertPackageMerge(
  input: ConvertPackageMergeInput,
  actorAdminId: number
): Promise<{ record: PackageMergeRecordView; alreadyConverted: boolean }> {
  if (input.confirmation !== CONVERT_CONFIRMATION) throw new PackageMergeError("CONFIRMATION_REQUIRED");
  if (!Number.isSafeInteger(input.mergeRecordId) || input.mergeRecordId <= 0) throw new PackageMergeError("RECORD_NOT_FOUND");
  if (!/^[a-f0-9]{64}$/.test(input.fingerprint)) throw new PackageMergeError("PREVIEW_STALE");

  const database = await getDb();
  if (!database) throw new PackageMergeError("DATABASE_UNAVAILABLE");

  // Only to learn which rows to lock; everything below is re-read under lock.
  const located = await loadStoredRecord(database, input.mergeRecordId, false);
  if (!located) throw new PackageMergeError("RECORD_NOT_FOUND");

  return retryEarningsDeadlock(() => database.transaction(async (tx: Handle) => {
    await lockMergeScope(tx, actorAdminId, [located.sourceEpisodeId, located.targetEpisodeId]);

    const facts = await loadFacts(tx, located.sourceEpisodeId, located.targetEpisodeId, { lock: true });
    const stored = await loadStoredRecord(tx, input.mergeRecordId, true);
    if (!stored) throw new PackageMergeError("RECORD_NOT_FOUND");
    if (stored.status !== "active") throw new PackageMergeError("RECORD_NOT_ACTIVE");

    // Replay: the record was archived already, by this request or another.
    if (await hasSnapshot(tx, stored.id, true)) {
      const [record] = await readRecords(tx, eq(packageMergeRecords.id, stored.id), 1, false);
      if (record) return { record, alreadyConverted: true };
    }

    const evaluation = evaluateConversion({
      record: stored,
      source: facts.source,
      target: facts.target,
      mappings: facts.mappings,
      owners: facts.owners,
      commerce: facts.commerce,
      editorial: facts.editorial,
      chained: Array.from(facts.participation.values()).some((entry) => entry.recordId !== stored.id),
    // IPE-REPACK-01: the archive would remove a package a realignment keeps for its buyers.
    repack: facts.repack.source || facts.repack.target,
    });
    if (evaluation.blockers.length > 0) throw new PackageMergeError(evaluation.blockers[0].code);

    const fingerprint = conversionFingerprintOf(actorAdminId, stored, facts, evaluation);
    if (!fingerprint || fingerprint !== input.fingerprint) throw new PackageMergeError("PREVIEW_STALE");
    assertCoverageConfirmations(evaluation.coverage, {
      expansion: input.confirmExpansion === true,
      contentChange: input.confirmContentChange === true,
    });

    // Every column of the row, under the same lock the decision was made on,
    // and the snapshot built from it - before the archive's first write, so a
    // row that cannot be archived whole is refused with nothing written.
    const [fullRow] = await loadFullEpisodeRow(tx, stored.sourceEpisodeId, true);
    if (!fullRow || fullRow.id !== stored.sourceEpisodeId) throw new PackageMergeError("PREVIEW_STALE");

    const sourceMappings = facts.mappingRows.filter((row) => row.packageEpisodeId === stored.sourceEpisodeId);
    const snapshot = snapshotValuesOf(fullRow, sourceMappings, actorAdminId);
    const archived = await archiveSource(tx, stored.id, stored.targetEpisodeId, snapshot, sourceMappings, transferRightUserIds(facts.owners.source, facts.owners.target));

    await tx.insert(packageMergeAuditLogs).values({
      mergeRecordId: stored.id,
      action: "converted",
      actorAdminId,
      reason: input.reason,
      safeMetadata: JSON.stringify({
        novelId: stored.novelId,
        sourceEpisodeId: stored.sourceEpisodeId,
        targetEpisodeId: stored.targetEpisodeId,
        previewFingerprint: fingerprint,
        coverage: {
          mode: evaluation.coverage?.mode ?? null,
          pairedChapters: evaluation.coverage?.matches.length ?? 0,
          extraChapters: evaluation.coverage?.extra.length ?? 0,
          changedChapters: evaluation.coverage?.matches.filter((match) => !match.bodyEqual).length ?? 0,
        },
        confirmations: evaluation.coverage
          ? { expansion: evaluation.coverage.requiresExpansionConfirmation, contentChange: evaluation.coverage.requiresContentConfirmation }
          : null,
        archive: {
          transferGrants: archived.grants,
          mappingsRemoved: archived.mappingsRemoved,
          sourceRowRemoved: true,
          snapshotSha256: snapshot.metadataSha256,
        },
      }),
    });

    const [record] = await readRecords(tx, eq(packageMergeRecords.id, stored.id), 1, false);
    return { record, alreadyConverted: false };
  }));
}

export interface UndoPackageMergeInput {
  mergeRecordId: number;
  reason: string;
  confirmation: string;
}

/**
 * Restores the source package and ends the transfer rights. Safe by proof, not
 * by assumption: the record is active and no OTHER active merge involves
 * either package. A soft record must still find its row unpublished with the
 * label and the exact text it had when it was retired - exactly the proof undo
 * has always made. An archived record must find its snapshot whole (both
 * hashes recomputed, ids, novel, label and text agreeing with the record) and
 * the exact id and label free again; the row then returns with its exact id,
 * text, times and file handle, and the transfer rights of this merge alone
 * are deleted. Anything else - a snapshot edited behind the application, an
 * id or label taken since - is refused, because republishing would put
 * something other than what was merged back on sale.
 */
export async function undoPackageMerge(
  input: UndoPackageMergeInput,
  actorAdminId: number
): Promise<{ record: PackageMergeRecordView }> {
  if (input.confirmation !== UNDO_CONFIRMATION) throw new PackageMergeError("CONFIRMATION_REQUIRED");
  if (!Number.isSafeInteger(input.mergeRecordId) || input.mergeRecordId <= 0) throw new PackageMergeError("RECORD_NOT_FOUND");

  const database = await getDb();
  if (!database) throw new PackageMergeError("DATABASE_UNAVAILABLE");

  // Only to learn which rows to lock; everything below is re-read under lock.
  const located = await loadStoredRecord(database, input.mergeRecordId, false);
  if (!located) throw new PackageMergeError("RECORD_NOT_FOUND");

  // Retried on a deadlock victim for the same reason as execute: nothing is
  // written before the proof below holds, and the proof is remade each time.
  return retryEarningsDeadlock(() => database.transaction(async (tx: Handle) => {
    await lockMergeScope(tx, actorAdminId, [located.sourceEpisodeId, located.targetEpisodeId]);

    // Record before any entitlement row, like every other locking reader.
    const participation = await listActiveMergeParticipation([located.sourceEpisodeId, located.targetEpisodeId], tx);

    const stored = await loadStoredRecord(tx, input.mergeRecordId, true);
    if (!stored) throw new PackageMergeError("RECORD_NOT_FOUND");
    if (stored.status !== "active") throw new PackageMergeError("RECORD_NOT_ACTIVE");

    // No chain may have formed on top of this merge while it was active.
    for (const entry of Array.from(participation.values())) {
      if (entry.recordId !== stored.id) throw new PackageMergeError("UNDO_UNSAFE");
    }

    const snapshot = await loadSnapshot(tx, stored.id, true);
    let grantsRemoved = 0;
    if (snapshot) {
      grantsRemoved = await restoreArchivedSource(tx, stored, snapshot);
    } else {
      // A soft merge: the row is still there, unpublished. Restore it as before.
      const [source] = await loadEpisodeRows(tx, [stored.sourceEpisodeId], true);
      if (
        !source ||
        source.novelId !== stored.novelId ||
        source.isPublished !== false ||
        source.episodeNumber !== stored.sourceEpisodeNumber ||
        sha256Text(source.content ?? "") !== stored.sourceContentSha256
      ) {
        throw new PackageMergeError("UNDO_UNSAFE");
      }

      // Republish the retired package exactly as it was. publishedAt was never
      // cleared by the merge; the first-published marker is kept (and stamped
      // only if a legacy row never got one), the same rule as every publish path.
      const restored = await tx
        .update(episodes)
        .set({
          isPublished: true,
          firstPublishedAt: sql`coalesce(${episodes.firstPublishedAt}, NOW())`,
        })
        .where(and(eq(episodes.id, stored.sourceEpisodeId), eq(episodes.isPublished, false)));
      if (affectedRowsOf(restored) !== 1) throw new PackageMergeError("UNDO_UNSAFE");
    }

    const closed = await tx
      .update(packageMergeRecords)
      .set({ status: "undone", undoneAt: new Date() })
      .where(and(eq(packageMergeRecords.id, stored.id), eq(packageMergeRecords.status, "active")));
    if (affectedRowsOf(closed) !== 1) throw new PackageMergeError("RECORD_NOT_ACTIVE");

    await tx.insert(packageMergeAuditLogs).values({
      mergeRecordId: stored.id,
      action: "undone",
      actorAdminId,
      reason: input.reason,
      safeMetadata: JSON.stringify({
        novelId: stored.novelId,
        sourceEpisodeId: stored.sourceEpisodeId,
        targetEpisodeId: stored.targetEpisodeId,
        // How the source came back, and exactly what the undo withdrew.
        archive: { restoredFromSnapshot: snapshot !== null, transferGrantsRemoved: grantsRemoved, mappingsRestored: snapshot ? parseDependents(snapshot).mappings.length : 0 },
      }),
    });

    const [record] = await readRecords(tx, eq(packageMergeRecords.id, stored.id), 1, false);
    return { record };
  }));
}

/**
 * IPE-PACK-MERGE-03 - the undo of an archived record. In the caller's
 * transaction, in this order: the snapshot is proven whole, the id and the
 * label are proven free, the target is proven to still be the package every
 * reader was sent to, the row and its mappings are put back exactly, and only
 * then are this merge's transfer rights deleted. Returns how many were.
 */
async function restoreArchivedSource(tx: Handle, stored: StoredRecord, snapshot: any): Promise<number> {
  const verified = verifySourceSnapshot(snapshot, stored);
  const dependents = parseDependents(snapshot);

  // The exact id must be free: another row may have taken it since.
  const [idTaken] = await tx.select({ id: episodes.id }).from(episodes).where(eq(episodes.id, stored.sourceEpisodeId)).limit(1).for("update");
  if (idTaken) throw new PackageMergeError("UNDO_ID_REUSED");
  // So must the label inside the novel (unique_novel_episode).
  const [labelTaken] = await tx
    .select({ id: episodes.id })
    .from(episodes)
    .where(and(eq(episodes.novelId, stored.novelId), eq(episodes.episodeNumber, stored.sourceEpisodeNumber)))
    .limit(1)
    .for("update");
  if (labelTaken) throw new PackageMergeError("UNDO_LABEL_REUSED");
  // And no mapping the archive removed may have been recreated meanwhile.
  if (dependents.mappings.length > 0) {
    const [mappingTaken] = await tx
      .select({ id: packageChapterMappings.id })
      .from(packageChapterMappings)
      .where(inArray(packageChapterMappings.id, dependents.mappings.map((row) => row.id)))
      .limit(1)
      .for("update");
    if (mappingTaken) throw new PackageMergeError("UNDO_DEPENDENTS_REUSED");
    if (dependents.mappings.some(row => row.packageEpisodeId !== stored.sourceEpisodeId) ||
        !(await validMappingChapters(tx, stored.novelId, dependents.mappings, true))) {
      throw new PackageMergeError("UNDO_UNSAFE");
    }
  }

  // The target is what every source reader was sent to; it must still be there,
  // published, the same package of the same novel.
  const [target] = await loadEpisodeRows(tx, [stored.targetEpisodeId], true);
  if (!target || target.novelId !== stored.novelId || target.isPublished !== true || !isPackageRow(target)) {
    throw new PackageMergeError("UNDO_UNSAFE");
  }

  // New merges and converted 0086 merges both restore a published source.
  // A damaged flag must not silently revoke the transferred reading rights.
  if (snapshot.restoreIsPublished !== true) throw new PackageMergeError("UNDO_SNAPSHOT_DAMAGED");
  const restored = true;
  try {
    await tx.insert(episodes).values(restoredEpisodeValues(verified, restored) as any);
  } catch (error) {
    // The database itself refusing the row - the novel of the package is gone.
    // Nothing is put back and nothing is withdrawn; the transaction rolls back whole.
    if (isForeignKeyRefusal(error)) throw new PackageMergeError("UNDO_UNSAFE");
    throw error;
  }
  if (dependents.mappings.length > 0) {
    await tx.insert(packageChapterMappings).values(
      dependents.mappings.map((row) => ({
        id: row.id,
        novelId: row.novelId,
        packageEpisodeId: row.packageEpisodeId,
        chapterEpisodeId: row.chapterEpisodeId,
        sortOrder: row.sortOrder,
        derivation: row.derivation,
        createdAt: row.createdAt ? sql`from_unixtime(${row.createdAt.epoch})` : sql`now()`,
      }))
    );
  }

  // Exactly this merge's transfer rights - by the merge's own id. A direct
  // purchase or gift of the target carries no mergeRecordId and is untouched.
  const recipients: Array<{userId: number}> = await tx
    .select({userId: packageMergeTransferGrants.userId})
    .from(packageMergeTransferGrants)
    .where(eq(packageMergeTransferGrants.mergeRecordId, stored.id)).for("update");
  const recipientIds = recipients.map(r => r.userId);
  if (recipientIds.length) await assertAccountMergeClassifiedMutationsAllowed(recipientIds, tx);
  const grants = await tx.delete(packageMergeTransferGrants).where(eq(packageMergeTransferGrants.mergeRecordId, stored.id));
  return affectedRowsOf(grants) ?? 0;
}

/** Newest first. Filter by novel, or by either package of the merge. */
export async function listPackageMergeHistory(
  input: { novelId?: number; episodeId?: number },
  limit = 50
): Promise<PackageMergeRecordView[]> {
  const database = await getDb();
  // An audit trail that cannot be read is not an empty audit trail: an empty
  // list here would tell the administrator that no merge ever happened.
  if (!database) throw new PackageMergeError("DATABASE_UNAVAILABLE");
  const bounded = Math.min(MAX_HISTORY, Math.max(1, Math.floor(limit) || 50));
  const conditions: any[] = [];
  if (input.novelId !== undefined) conditions.push(eq(packageMergeRecords.novelId, input.novelId));
  if (input.episodeId !== undefined) {
    conditions.push(
      or(eq(packageMergeRecords.sourceEpisodeId, input.episodeId), eq(packageMergeRecords.targetEpisodeId, input.episodeId))
    );
  }
  return readRecords(database, conditions.length ? and(...conditions) : undefined, bounded, false);
}

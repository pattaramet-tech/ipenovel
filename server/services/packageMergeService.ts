import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { getDb } from "../db";
import { isDuplicateKeyError } from "../helpers/databaseErrorClassifier";
import { retryEarningsDeadlock } from "./earningsDeadlockRetry";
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
  packageUpgrades,
  purchases,
  users,
} from "../../drizzle/schema";
import {
  PackageMergeError,
  assertCoverageConfirmations,
  assertMergeAllowed,
  buildMergeFingerprint,
  evaluatePackageMerge,
  sha256Text,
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
} from "./packageMerge.domain";
import { listActiveMergeParticipation } from "./packageMergeAccess";
import { resolveSaleMode } from "./readerService";

/**
 * IPE-PACK-MERGE-01/02 - admin-only merge of two duplicate published packages.
 *
 * preview  - read-only; loads every fact, evaluates the rules of
 *            packageMerge.domain.ts and returns the result - including the
 *            chapter `coverage` and the affirmations it calls for - with a
 *            fingerprint over exactly what was shown.
 * execute  - ONE transaction: lock actor -> novel -> episode rows -> merge
 *            records, reload the same facts with LOCKING reads, re-evaluate,
 *            refuse on any blocker, on a fingerprint that moved, or on an
 *            affirmation the coverage calls for that was not given (the
 *            coverage is recomputed here, never taken from the preview);
 *            then insert the record + audit row and retire the source by
 *            setting isPublished = false. Nothing else is written: no order,
 *            purchase, gift, wallet, sale, payout, progress or mapping row is
 *            touched and no notification producer runs.
 * undo     - ONE transaction under the same locks: prove the archived source is
 *            still exactly what was retired, republish it, mark the record
 *            'undone'. The derived rights end with the link; no financial row
 *            ever existed for them, so none is reversed.
 * history  - read-only list with the audit rows attached.
 *
 * Locking reads everywhere a decision is made: under REPEATABLE READ a plain
 * SELECT answers from the snapshot taken when the transaction started, which
 * could predate a concurrent purchase or a concurrent merge that committed
 * while this transaction waited for a lock. Inside loadFacts the merge records
 * are read BEFORE any entitlement row, the same order every other locking
 * reader of both takes (checkout, upgrade), so none of them can interleave
 * into a deadlock.
 */

type Handle = any;

export const MERGE_CONFIRMATION = "MERGE_PACKAGE";
export const UNDO_CONFIRMATION = "UNDO_PACKAGE_MERGE";
const MAX_HISTORY = 100;
const MAX_OTHER_PACKS = 1000;
/** Chapter numbers listed by name in the record's summary; the counts beside them are always complete. */
const MAX_SUMMARY_CHAPTERS = 200;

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

interface MergeFacts {
  latestMergeId: number;
  novelId: number | null;
  source: PackageRowInput | null;
  target: PackageRowInput | null;
  mappings: { source: number[]; target: number[]; sourceMappedAsChapter: boolean; targetMappedAsChapter: boolean };
  owners: { source: OwnershipChannel; target: OwnershipChannel };
  commerce: { pendingOrders: number; pendingUpgrades: number; cartLines: number };
  merges: { sourceActive: boolean; targetActive: boolean };
  otherPacks: Array<{ id: number; episodeNumber: string }>;
  /** How the two packages take part in an active merge. */
  participation: Map<number, MergeParticipation>;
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

async function loadFacts(handle: Handle, sourceId: number, targetId: number, options: { lock: boolean }): Promise<MergeFacts> {
  const lock = options.lock;
  const rows = await loadEpisodeRows(handle, [sourceId, targetId], lock);
  const byId = new Map(rows.map((row) => [row.id, row as PackageRowInput]));
  const source = byId.get(sourceId) ?? null;
  const target = byId.get(targetId) ?? null;
  const novelId = source?.novelId ?? target?.novelId ?? null;

  // Merge records first, before any entitlement row - see the module comment.
  const participation = await listActiveMergeParticipation([sourceId, targetId], handle, { lock });

  const mappingRows: Array<{ packageEpisodeId: number; chapterEpisodeId: number }> = await maybeLock(
    handle
      .select({
        packageEpisodeId: packageChapterMappings.packageEpisodeId,
        chapterEpisodeId: packageChapterMappings.chapterEpisodeId,
      })
      .from(packageChapterMappings)
      .where(
        or(inArray(packageChapterMappings.packageEpisodeId, [sourceId, targetId]), inArray(packageChapterMappings.chapterEpisodeId, [sourceId, targetId]))
      ),
    lock
  );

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
    mappings: {
      source: mappingRows.filter((row) => row.packageEpisodeId === sourceId).map((row) => row.chapterEpisodeId),
      target: mappingRows.filter((row) => row.packageEpisodeId === targetId).map((row) => row.chapterEpisodeId),
      sourceMappedAsChapter: mappingRows.some((row) => row.chapterEpisodeId === sourceId),
      targetMappedAsChapter: mappingRows.some((row) => row.chapterEpisodeId === targetId),
    },
    owners,
    commerce,
    merges: {
      sourceActive: participation.has(sourceId),
      targetActive: participation.has(targetId),
    },
    otherPacks,
    latestMergeId: last?.id ?? 0,
    participation,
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

function executedSummaryOf(facts: MergeFacts, evaluation: MergeEvaluation): string {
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
  executedSummary: Record<string, unknown>;
  executedAt: Date | string;
  undoneAt: Date | string | null;
  mergedBy: { actorAdminId: number; reason: string; at: Date | string } | null;
  undoneBy: { actorAdminId: number; reason: string; at: Date | string } | null;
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

async function readRecords(handle: Handle, where: any, limit: number, lock: boolean): Promise<PackageMergeRecordView[]> {
  const records: Array<any> = await maybeLock(
    handle.select(RECORD_COLUMNS).from(packageMergeRecords).where(where).orderBy(desc(packageMergeRecords.id)).limit(limit),
    lock
  );
  if (records.length === 0) return [];
  const audits: Array<any> = await handle
    .select({
      mergeRecordId: packageMergeAuditLogs.mergeRecordId,
      action: packageMergeAuditLogs.action,
      actorAdminId: packageMergeAuditLogs.actorAdminId,
      reason: packageMergeAuditLogs.reason,
      createdAt: packageMergeAuditLogs.createdAt,
    })
    .from(packageMergeAuditLogs)
    .where(inArray(packageMergeAuditLogs.mergeRecordId, records.map((record) => record.id)))
    .orderBy(asc(packageMergeAuditLogs.id));
  const auditsByRecord = new Map<number, any[]>();
  for (const audit of audits) {
    const list = auditsByRecord.get(audit.mergeRecordId) ?? [];
    list.push(audit);
    auditsByRecord.set(audit.mergeRecordId, list);
  }
  return records.map((record) => {
    const rows = auditsByRecord.get(record.id) ?? [];
    const merged = rows.find((row) => row.action === "merged") ?? null;
    const undone = rows.find((row) => row.action === "undone") ?? null;
    return {
      id: record.id,
      novelId: record.novelId,
      sourceEpisodeId: record.sourceEpisodeId,
      targetEpisodeId: record.targetEpisodeId,
      status: record.status,
      sourceEpisodeNumber: record.sourceEpisodeNumber,
      executedSummary: parsedSummary(record),
      executedAt: record.executedAt,
      undoneAt: record.undoneAt,
      mergedBy: merged ? { actorAdminId: merged.actorAdminId, reason: merged.reason, at: merged.createdAt } : null,
      undoneBy: undone ? { actorAdminId: undone.actorAdminId, reason: undone.reason, at: undone.createdAt } : null,
    };
  });
}

function affectedRowsOf(result: any): number | null {
  const value = result?.[0]?.affectedRows ?? result?.affectedRows;
  return typeof value === "number" ? value : null;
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
 * Retires the source package into the target. Idempotent: a request that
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

    // Soft delete of the source: unpublished, nothing else. publishedAt and
    // firstPublishedAt stay as they were - the row and its history are kept.
    const retired = await tx
      .update(episodes)
      .set({ isPublished: false })
      .where(and(eq(episodes.id, sourceId), eq(episodes.isPublished, true)));
    if (affectedRowsOf(retired) !== 1) throw new PackageMergeError("PREVIEW_STALE");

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
      }),
    });

    const [record] = await readRecords(tx, eq(packageMergeRecords.id, recordId), 1, false);
    return { record, alreadyMerged: false };
  }));
}

export interface UndoPackageMergeInput {
  mergeRecordId: number;
  reason: string;
  confirmation: string;
}

/**
 * Restores the source package and ends the derived rights. Safe by proof, not
 * by assumption: the record is active, no OTHER active merge involves either
 * package, and the archived source is still unpublished with the label and the
 * exact text it had when it was retired. Anything else - a source that was
 * edited, relabelled or republished behind the guard - is refused, because
 * republishing it would put something other than what was merged back on sale.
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
  const [located] = await readRecords(database, eq(packageMergeRecords.id, input.mergeRecordId), 1, false);
  if (!located) throw new PackageMergeError("RECORD_NOT_FOUND");

  // Retried on a deadlock victim for the same reason as execute: nothing is
  // written before the proof below holds, and the proof is remade each time.
  return retryEarningsDeadlock(() => database.transaction(async (tx: Handle) => {
    await lockMergeScope(tx, actorAdminId, [located.sourceEpisodeId, located.targetEpisodeId]);

    // Record before any entitlement row, like every other locking reader.
    const participation = await listActiveMergeParticipation([located.sourceEpisodeId, located.targetEpisodeId], tx);

    const [stored] = await tx
      .select({
        id: packageMergeRecords.id,
        novelId: packageMergeRecords.novelId,
        sourceEpisodeId: packageMergeRecords.sourceEpisodeId,
        targetEpisodeId: packageMergeRecords.targetEpisodeId,
        status: packageMergeRecords.status,
        sourceEpisodeNumber: packageMergeRecords.sourceEpisodeNumber,
        sourceContentSha256: packageMergeRecords.sourceContentSha256,
      })
      .from(packageMergeRecords)
      .where(eq(packageMergeRecords.id, input.mergeRecordId))
      .limit(1)
      .for("update");
    if (!stored) throw new PackageMergeError("RECORD_NOT_FOUND");
    if (stored.status !== "active") throw new PackageMergeError("RECORD_NOT_ACTIVE");

    // No chain may have formed on top of this merge while it was active.
    for (const entry of Array.from(participation.values())) {
      if (entry.recordId !== stored.id) throw new PackageMergeError("UNDO_UNSAFE");
    }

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
      }),
    });

    const [record] = await readRecords(tx, eq(packageMergeRecords.id, stored.id), 1, false);
    return { record };
  }));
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

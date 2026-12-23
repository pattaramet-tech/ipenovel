/**
 * IPE-PACK-MERGE-03 - the PHYSICAL archive of a merged package, on a real
 * database (TEST_DATABASE_URL, the `ipenovel_test` database only).
 *
 * A merge now removes the source row from `episodes`. Everything a buyer or
 * an administrator depends on must therefore survive without that row:
 *
 *   - every column of the row, in packageMergeSourceSnapshots, exact to the second;
 *   - each source owner's right to read the target, in packageMergeTransferGrants;
 *   - receipts, the bookshelf and the reader's library, which name the package
 *     they bought from its snapshot;
 *   - an undo that puts the row back with its exact id, text, times and file
 *     handle, and withdraws only the transfer rights of that one merge;
 *   - every money row, byte for byte.
 *
 * What this file covers, and packMergeOwnerAcceptance.integration.test.ts does
 * not: the snapshot column by column, the exact restore, the undo refusals
 * (reused id / label, damaged snapshot), chapter mappings removed and put back
 * by id, the conversion of a legacy IPE-PACK-MERGE-01 soft merge, two requests
 * racing, and a failure INSIDE the archive transaction leaving nothing behind.
 *
 * Covers Writer Studio references with both foreign keys enabled. Integration files run one at a time (vitest.integration.config.ts), so the
 * one conditional trigger this file creates can never meet another file's rows.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq, getTableColumns, inArray, sql } from "drizzle-orm";
import {
  adminGiftEntitlements,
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
  payments,
  purchases,
  walletAccounts,
  walletTransactions,
} from "../../drizzle/schema";
import { appRouter } from "../routers";
import type { TrpcContext } from "../_core/context";
import { getTestDb, requireTestDb } from "../test-helpers/testDb";
import { createTestOrder, createTestOrderItem, createTestUser, uniqueTestTag } from "../test-helpers/fixtures";
import { EPISODE_METADATA_COLUMNS } from "./episodeColumns";
import { canReadEpisode } from "./readerService";
import { approvePayment, createOrderFromCart, quoteCartPricing } from "./orderService";
import { EPISODE_METADATA_KEYS, sha256Text } from "./packageMerge.domain";
import {
  CONVERT_CONFIRMATION,
  MERGE_CONFIRMATION,
  UNDO_CONFIRMATION,
  convertPackageMerge,
  executePackageMerge,
  previewConvertPackageMerge,
  previewPackageMerge,
  undoPackageMerge,
} from "./packageMergeService";

const caller = (id: number, role: "admin" | "user" = "user") => appRouter.createCaller({
  user: { id, role, openId: "m03-" + id, name: "Local fixture", loginMethod: "test" },
  req: { protocol: "https", headers: {} }, res: {},
} as TrpcContext);

const SOURCE_LABEL = "9451 - 9500";
const TARGET_LABEL = "451 - 500";
const SOURCE_TITLE = "แพ็กเก่า ฉบับเปลี่ยนชื่อ";
const SOURCE_FILE = "r2p:episodes/m03/source-pack.pdf";
const PUBLISHED_AT = new Date("2024-01-02T03:04:05Z");
const FIRST_PUBLISHED_AT = new Date("2023-12-01T00:00:00Z");
const TIMESTAMP_KEYS = ["publishedAt", "firstPublishedAt", "createdAt", "updatedAt"] as const;

/** The source row with every column, and the epoch the database itself states for each of its times. */
const SOURCE_ROW = {
  ...EPISODE_METADATA_COLUMNS,
  content: episodes.content,
  publishedAtEpoch: sql<number | null>`unix_timestamp(${episodes.publishedAt})`,
  firstPublishedAtEpoch: sql<number | null>`unix_timestamp(${episodes.firstPublishedAt})`,
  createdAtEpoch: sql<number | null>`unix_timestamp(${episodes.createdAt})`,
  updatedAtEpoch: sql<number | null>`unix_timestamp(${episodes.updatedAt})`,
};

async function fixture(options: { stampMarker?: boolean } = {}) {
  const db = getTestDb();
  const tag = uniqueTestTag("m03");
  const adminId = (await createTestUser({ role: "admin" })).id;
  const [buyer, wallet, gift, both, targetOnly, outsider, late] = await Promise.all(
    Array.from({ length: 7 }, async () => (await createTestUser()).id)
  );
  const [{ insertId: novelId }] = await db.insert(novels).values({
    authorUserId: adminId, title: tag, slug: tag, author: "Local author", publicationStatus: "published", storyStatus: "ongoing"
  });
  const content = Array.from({ length: 50 }, (_, i) => `บทที่ ${451 + i} การทดสอบ\nเนื้อหาสำหรับการทดสอบ ${451 + i}`).join("\n\n");
  const makePack = async (episodeNumber: string, price: string) => {
    const [{ insertId }] = await db.insert(episodes).values({
      novelId, episodeNumber, title: episodeNumber, saleMode: "package", isPublished: true,
      isFree: false, price, contentFormat: "plain_text", content
    });
    return insertId;
  };
  const source = await makePack(SOURCE_LABEL, "9999.00");
  const target = await makePack(TARGET_LABEL, "30.00");
  // Values that tell the source row apart in every column, so a restore can be
  // distinguished from a lookalike row created later.
  await db.update(episodes).set({
    title: SOURCE_TITLE,
    description: "รายละเอียดของแพ็กเก่าก่อนถูกรวม",
    fileUrl: SOURCE_FILE,
    fileSize: 4096,
    fileMimeType: "application/pdf",
    wordCount: 6000,
    sortOrder: 7,
    publishedAt: PUBLISHED_AT,
    // A package first published before IPE-PLUGIN-002C may carry no marker at all.
    ...(options.stampMarker === false ? {} : { firstPublishedAt: FIRST_PUBLISHED_AT }),
  }).where(eq(episodes.id, source));

  const orderIds: number[] = [];
  for (const [userId, episodeId] of [[buyer, source], [both, source], [both, target], [targetOnly, target]]) {
    const order = await createTestOrder(userId, { subtotal: "30.00", totalAmount: "30.00" });
    orderIds.push(order.id);
    await createTestOrderItem({ orderId: order.id, novelId, episodeId, unitPrice: "30.00" });
    await db.update(orders).set({ status: "approved", paymentStatus: "approved" }).where(eq(orders.id, order.id));
    await db.insert(payments).values({ orderId: order.id, status: "approved", ocrConfidence: 100, ocrDecision: "auto_approved", approvalSource: "manual" });
    await db.insert(purchases).values({ userId, episodeId, novelId, orderId: order.id });
  }
  const [{ insertId: walletTransactionId }] = await db.insert(walletTransactions).values({
    userId: wallet, type: "debit", amount: "30.00", balanceBefore: "100.00", balanceAfter: "70.00", referenceType: "episode_purchase", referenceId: source
  });
  await db.insert(episodePurchases).values({ userId: wallet, novelId, episodeId: source, pricePaid: "30.00", walletTransactionId });
  await db.insert(adminGiftEntitlements).values({ userId: gift, novelId, episodeId: source, actorAdminId: adminId, reason: "Local fixture", idempotencyKey: tag });

  const admin = caller(adminId, "admin");
  const day = (delta: number) => new Date(Date.now() + delta * 86400000).toISOString().slice(0, 10);
  /** Every money and ownership row of this novel, and the author's sales as the report states them. */
  const financialState = async () => {
    const report = await admin.admin.authorSales.authors({ startDate: day(-1), endDate: day(1) });
    const author = report.authors.find(a => a.authorUserId === adminId);
    expect(author).toBeDefined();
    return {
      sales: author?.salesBreakdown,
      orders: await db.select().from(orders).where(inArray(orders.id, orderIds)).orderBy(orders.id),
      items: await db.select().from(orderItems).where(eq(orderItems.novelId, novelId)).orderBy(orderItems.id),
      payments: await db.select().from(payments).where(inArray(payments.orderId, orderIds)).orderBy(payments.id),
      purchases: await db.select().from(purchases).where(eq(purchases.novelId, novelId)).orderBy(purchases.id),
      wallet: await db.select().from(episodePurchases).where(eq(episodePurchases.novelId, novelId)),
      transactions: await db.select().from(walletTransactions).where(eq(walletTransactions.userId, wallet)),
      gifts: await db.select().from(adminGiftEntitlements).where(eq(adminGiftEntitlements.novelId, novelId))
    };
  };
  return { db, adminId, admin, buyer, wallet, gift, both, targetOnly, outsider, late, source, target, novelId, content, financialState };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const serviceAs = (actorAdminId: number) => ({
  preview: (input: { sourceEpisodeId: number; targetEpisodeId: number }) => previewPackageMerge(input, actorAdminId),
  execute: (input: Parameters<typeof executePackageMerge>[0]) => executePackageMerge(input, actorAdminId),
  undo: (input: Parameters<typeof undoPackageMerge>[0]) => undoPackageMerge(input, actorAdminId),
  previewConvert: (input: { mergeRecordId: number }) => previewConvertPackageMerge(input, actorAdminId),
  convert: (input: Parameters<typeof convertPackageMerge>[0]) => convertPackageMerge(input, actorAdminId),
});

type SourceRow = Record<string, any>;

const sourceRowOf = async (db: Fixture["db"], episodeId: number): Promise<SourceRow> =>
  (await db.select(SOURCE_ROW).from(episodes).where(eq(episodes.id, episodeId)))[0];

const grantsOf = (db: Fixture["db"], recordId: number) =>
  db.select().from(packageMergeTransferGrants).where(eq(packageMergeTransferGrants.mergeRecordId, recordId)).orderBy(packageMergeTransferGrants.userId);

const auditsOf = (db: Fixture["db"], recordId: number) =>
  db.select().from(packageMergeAuditLogs).where(eq(packageMergeAuditLogs.mergeRecordId, recordId)).orderBy(packageMergeAuditLogs.id);

const snapshotOf = async (db: Fixture["db"], recordId: number) =>
  (await db.select().from(packageMergeSourceSnapshots).where(eq(packageMergeSourceSnapshots.mergeRecordId, recordId)))[0];

/** Who holds the source only, the target only, both, or nothing - as the fixture built it. */
const SOURCE_OWNERS = (f: Fixture) => [f.buyer, f.wallet, f.gift, f.both];
const TARGET_OWNERS = (f: Fixture) => [f.both, f.targetOnly];

/** Previews and archives the fixture's pair; returns the record and the source row exactly as it was before. */
async function archive(f: Fixture, reason = "Local archive of a renamed duplicate") {
  const api = serviceAs(f.adminId);
  const before = await sourceRowOf(f.db, f.source);
  const plan = await api.preview({ sourceEpisodeId: f.source, targetEpisodeId: f.target });
  expect(plan.canMerge).toBe(true);
  expect(plan.blockers).toEqual([]);
  const result = await api.execute({
    sourceEpisodeId: f.source, targetEpisodeId: f.target,
    confirmation: MERGE_CONFIRMATION, fingerprint: plan.fingerprint!, reason
  });
  expect(result.alreadyMerged).toBe(false);
  return { record: result.record, before, plan };
}

/**
 * What IPE-PACK-MERGE-01 left behind: an active record and an unpublished
 * source row, with no snapshot and no transfer right. Inserted as that
 * release wrote it, because no code path produces it any more.
 */
async function softMerge(f: Fixture) {
  const [{ insertId: recordId }] = await f.db.insert(packageMergeRecords).values({
    novelId: f.novelId, sourceEpisodeId: f.source, targetEpisodeId: f.target, status: "active",
    previewFingerprint: "0".repeat(64),
    sourceEpisodeNumber: SOURCE_LABEL,
    sourceContentSha256: sha256Text(f.content),
    targetContentSha256: sha256Text(f.content),
    executedSummary: JSON.stringify({ sourceEpisodeId: f.source, targetEpisodeId: f.target, coverage: null, confirmations: null, ownership: null }),
  });
  await f.db.insert(packageMergeAuditLogs).values({ mergeRecordId: recordId, action: "merged", actorAdminId: f.adminId, reason: "IPE-PACK-MERGE-01 soft merge", safeMetadata: "{}" });
  await f.db.update(episodes).set({ isPublished: false }).where(eq(episodes.id, f.source));
  return recordId;
}

const undoInput = (recordId: number) => ({ mergeRecordId: recordId, confirmation: UNDO_CONFIRMATION, reason: "ย้อนกลับการรวมแพ็ก" });

describe("IPE-PACK-MERGE-03 - the physical archive", () => {
  beforeAll(async () => { await requireTestDb(); });

  // The Writer Studio rows a case creates with their real parents, each as the
  // deleter of its own row. afterEach runs them newest first - a child never
  // outlives the row it names, with both foreign keys enforced - after a pass
  // and after a failure midway alike, so no row of the chain is left behind
  // for a later file.
  const studioRows: Array<() => Promise<unknown>> = [];
  afterEach(async () => { while (studioRows.length) await studioRows.pop()!(); });

  it("preserves Writer Studio references added after preview, including a legacy run with no stage", async () => {
    const f = await fixture();
    const { db, source, target, novelId, adminId } = f;
    const ws = await import("../../drizzle/schema");
    const api = serviceAs(adminId);
    const pair = { sourceEpisodeId: source, targetEpisodeId: target };
    const plan = await api.preview(pair);
    expect(plan.canMerge).toBe(true);
    const original = await f.financialState();
    const tag = uniqueTestTag("pm03studio");
    const hash = sha256Text(f.content);
    const [originalSource] = await db.select().from(episodes).where(eq(episodes.id, source));
    // Create genuine parents. Keep both foreign keys enabled throughout.
    const [{insertId: workspaceId}] = await db.insert(ws.workspaceWorkspaces).values({ name: tag, ownerUserId: adminId });
    studioRows.push(() => db.delete(ws.workspaceWorkspaces).where(eq(ws.workspaceWorkspaces.id, workspaceId)));
    const [{insertId: workspaceNovelId}] = await db.insert(ws.workspaceNovels).values({workspaceId, novelId});
    studioRows.push(() => db.delete(ws.workspaceNovels).where(eq(ws.workspaceNovels.id, workspaceNovelId)));
    const [{insertId: connectionId}] = await db.insert(ws.workspaceGoogleConnections).values({
      userId: adminId, providerSubject: tag, keyVersion: 1, grantedScopes: "[]",
    });
    studioRows.push(() => db.delete(ws.workspaceGoogleConnections).where(eq(ws.workspaceGoogleConnections.id, connectionId)));
    const [{insertId: documentId}] = await db.insert(ws.workspaceDocuments).values({
      connectionId, providerFileId: tag, mimeType: "text/plain", titleCache: tag,
    });
    studioRows.push(() => db.delete(ws.workspaceDocuments).where(eq(ws.workspaceDocuments.id, documentId)));
    const [{insertId: snapshotId}] = await db.insert(ws.workspaceDocumentSnapshots).values({
      documentId, providerRevisionId: tag, normalizedSha256: hash, normalizationVersion: 1, byteLength: 2,
    });
    studioRows.push(() => db.delete(ws.workspaceDocumentSnapshots).where(eq(ws.workspaceDocumentSnapshots.id, snapshotId)));
    const [{insertId: destinationId}] = await db.insert(ws.workspacePublishingDestinations).values({
      workspaceNovelId, targetType: "episode", targetId: novelId, policyVersion: "test",
    });
    studioRows.push(() => db.delete(ws.workspacePublishingDestinations).where(eq(ws.workspacePublishingDestinations.id, destinationId)));
    const [{insertId: runId}] = await db.insert(ws.workspacePublishRuns).values({
      destinationId, snapshotId, status: "ready", idempotencyKey: tag,
    });
    studioRows.push(() => db.delete(ws.workspacePublishRuns).where(eq(ws.workspacePublishRuns.id, runId)));
    const [{insertId: itemId}] = await db.insert(ws.workspacePublishItems).values({
      runId, itemKey: tag, episodeId: source, sourceSha256: hash, status: "published",
    });
    studioRows.push(() => db.delete(ws.workspacePublishItems).where(eq(ws.workspacePublishItems.id, itemId)));

    async function verifyRefusal(stageRows: number, publishRunRows: number) {
      const current = await api.preview(pair);
      expect(current.canMerge).toBe(false);
      expect(current.blockers.map(b => b.code)).toContain("SOURCE_IN_EDITORIAL_FLOW");
      expect(current.archive).toMatchObject({ stageRows, publishRunRows });
      await expect(api.execute({ ...pair, fingerprint: plan.fingerprint!, reason: "Stale Writer Studio reference",
        confirmation: MERGE_CONFIRMATION })).rejects.toMatchObject({ code: expect.stringMatching(/^(PREVIEW_STALE|SOURCE_IN_EDITORIAL_FLOW)$/) });
      expect(await db.select().from(episodes).where(eq(episodes.id, source))).toEqual([originalSource]);
      expect(await db.select().from(packageMergeRecords).where(eq(packageMergeRecords.sourceEpisodeId, source))).toHaveLength(0);
      expect(await f.financialState()).toEqual(original);
    }
    await verifyRefusal(0, 1);
    expect((await db.select().from(ws.workspacePublishItems).where(eq(ws.workspacePublishItems.id, itemId)))[0].episodeId).toBe(source);

    const [{insertId: boardId}] = await db.insert(ws.workspaceKanbanBoards).values({workspaceId, name:tag, slug:tag});
    studioRows.push(() => db.delete(ws.workspaceKanbanBoards).where(eq(ws.workspaceKanbanBoards.id, boardId)));
    const [{insertId: columnId}] = await db.insert(ws.workspaceKanbanColumns).values({boardId, key:tag, name:tag, position:1});
    studioRows.push(() => db.delete(ws.workspaceKanbanColumns).where(eq(ws.workspaceKanbanColumns.id, columnId)));
    const [{insertId: cardId}] = await db.insert(ws.workspaceKanbanCards).values({boardId, columnId, logicalItemKey:tag});
    studioRows.push(() => db.delete(ws.workspaceKanbanCards).where(eq(ws.workspaceKanbanCards.id, cardId)));
    const createdByUserId = adminId;
    const [{insertId: workItemId}] = await db.insert(ws.workspaceEditorialWorkItems).values({
      cardId, workspaceNovelId, workItemType:"new_episode", itemKey:tag, createdByUserId,
    });
    studioRows.push(() => db.delete(ws.workspaceEditorialWorkItems).where(eq(ws.workspaceEditorialWorkItems.id, workItemId)));
    const [{insertId: sourceId}] = await db.insert(ws.workspaceEditorialSources).values({
      workItemId, sourceKind:"uploaded_file", sourceKey:tag, mimeType:"text/plain", title:tag, createdByUserId,
    });
    studioRows.push(() => db.delete(ws.workspaceEditorialSources).where(eq(ws.workspaceEditorialSources.id, sourceId)));
    const [{insertId: sourceSnapshotId}] = await db.insert(ws.workspaceEditorialSourceSnapshots).values({
      sourceId, revisionKey:tag, sourceSha256:hash, rawContentJson:"{}", byteLength:2, createdByUserId,
    });
    studioRows.push(() => db.delete(ws.workspaceEditorialSourceSnapshots).where(eq(ws.workspaceEditorialSourceSnapshots.id, sourceSnapshotId)));
    const [{insertId: draftId}] = await db.insert(ws.workspaceEditorialDrafts).values({
      workItemId, sourceSnapshotId, version:1, origin:"source_import", transformCode:"identity",
      draftSha256:hash, presentationJson:"{}", warningsJson:"[]", createdByUserId,
    });
    studioRows.push(() => db.delete(ws.workspaceEditorialDrafts).where(eq(ws.workspaceEditorialDrafts.id, draftId)));
    const [{insertId: checkerRunId}] = await db.insert(ws.workspaceEditorialCheckerRuns).values({
      workItemId, draftId, engineVersion:"1", allowListSha256:hash, idempotencyKey:tag, status:"passed", findingCount:0, createdByUserId,
    });
    studioRows.push(() => db.delete(ws.workspaceEditorialCheckerRuns).where(eq(ws.workspaceEditorialCheckerRuns.id, checkerRunId)));
    const [{insertId: approvalId}] = await db.insert(ws.workspaceEditorialDraftApprovals).values({
      workItemId, draftId, draftVersion:1, approvedDraftSha256:hash, checkerRunId, qcEvidenceSha256:hash,
      payloadSha256:hash, idempotencyKey:tag, approvedByUserId:adminId,
    });
    studioRows.push(() => db.delete(ws.workspaceEditorialDraftApprovals).where(eq(ws.workspaceEditorialDraftApprovals.id, approvalId)));
    const [{insertId: stageId}] = await db.insert(ws.workspaceEditorialEpisodeStages).values({
      workItemId, approvalId, draftId, stagedDraftSha256:hash, qcEvidenceSha256:hash, episodeId:source, novelId,
      episodeNumber:originalSource.episodeNumber, episodeTitle:originalSource.title, contentSha256:hash,
      episodeStateSha256:hash, payloadSha256:hash, idempotencyKey:tag, stagedByUserId:adminId,
    });
    studioRows.push(() => db.delete(ws.workspaceEditorialEpisodeStages).where(eq(ws.workspaceEditorialEpisodeStages.id, stageId)));
    await verifyRefusal(1, 1);
    await db.delete(ws.workspacePublishItems).where(eq(ws.workspacePublishItems.id, itemId));
    await verifyRefusal(1, 0);
    expect((await db.select().from(ws.workspaceEditorialEpisodeStages).where(eq(ws.workspaceEditorialEpisodeStages.id, stageId)))[0].episodeId).toBe(source);
  }, 60_000);

  it("removes the source row, keeps every column of it in a snapshot, and gives each new owner one transfer right", async () => {
    const f = await fixture();
    const { db, adminId, source, target, novelId, content, buyer, wallet, gift } = f;
    const original = await f.financialState();

    const { record, plan, before } = await archive(f);

    // A stale grant with the right target but no matching merge cannot authorize access.
    const [{insertId: stray}] = await db.insert(packageMergeTransferGrants).values({
      mergeRecordId: record.id + 1_000_000_000, userId: f.outsider, novelId,
      sourceEpisodeId: source, targetEpisodeId: target,
    });
    try {
      expect(await canReadEpisode(f.outsider, target)).toBe(false);
    } finally {
      await db.delete(packageMergeTransferGrants).where(eq(packageMergeTransferGrants.id, stray));
    }

    // The preview said what the archive would take with it.
    expect(plan.archive).toEqual({ mappingsRemoved: 0, stageRows: 0, publishRunRows: 0 });
    expect(record).toMatchObject({
      novelId, sourceEpisodeId: source, targetEpisodeId: target, status: "active",
      archived: true, sourceTitle: SOURCE_TITLE, transferGrants: 3,
      mergedBy: { actorAdminId: adminId }, undoneBy: null, convertedBy: null,
    });

    // Removed - not hidden, and not left behind as a draft.
    expect(await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.id, source))).toHaveLength(0);
    expect(await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.id, target))).toEqual([{ id: target }]);

    // Every column of the row, as the database itself stated it.
    const snapshot = await snapshotOf(db, record.id);
    expect(snapshot).toMatchObject({
      mergeRecordId: record.id, sourceEpisodeId: source, novelId,
      sourceTitle: SOURCE_TITLE, sourceEpisodeNumber: SOURCE_LABEL, fileUrl: SOURCE_FILE,
      content, contentSha256: sha256Text(content), contentLength: content.length,
      restoreIsPublished: true, archivedByAdminId: adminId,
    });
    expect(snapshot.metadataSha256).toBe(sha256Text(snapshot.metadataJson));
    expect(snapshot.dependentsSha256).toBe(sha256Text(snapshot.dependentsJson));
    expect(JSON.parse(snapshot.dependentsJson)).toEqual({ version: 1, mappings: [] });
    const metadata = JSON.parse(snapshot.metadataJson);
    expect(Object.keys(metadata)).toEqual([...EPISODE_METADATA_KEYS]);
    for (const key of EPISODE_METADATA_KEYS) {
      if ((TIMESTAMP_KEYS as readonly string[]).includes(key)) {
        const epoch = Number(before[`${key}Epoch`]);
        expect(metadata[key], key).toEqual({ epoch, iso: new Date(epoch * 1000).toISOString() });
      } else {
        const expected = typeof before[key] === "boolean" ? (before[key] ? 1 : 0) : before[key];
        expect(metadata[key], key).toEqual(expected);
      }
    }
    expect(metadata).toMatchObject({ id: source, title: SOURCE_TITLE, price: "9999.00", isFree: 0, isPublished: 1, saleMode: "package", fileUrl: SOURCE_FILE, sortOrder: 7, wordCount: 6000 });

    // One transfer right per source owner who lacked the target; `both`
    // already held it, `targetOnly` never held the source.
    const granted = await grantsOf(db, record.id);
    expect(granted.map(grant => grant.userId)).toEqual([buyer, wallet, gift].sort((a, b) => a - b));
    for (const grant of granted) {
      expect(grant).toMatchObject({ mergeRecordId: record.id, novelId, sourceEpisodeId: source, targetEpisodeId: target });
      expect(grant.id).toBeGreaterThan(0);
    }

    // The audit trail: who archived, and counts - never package text.
    const audit = await auditsOf(db, record.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ mergeRecordId: record.id, action: "merged", actorAdminId: adminId, reason: "Local archive of a renamed duplicate" });
    const safe = JSON.parse(audit[0].safeMetadata ?? "{}");
    expect(safe.archive).toEqual({ transferGrants: 3, mappingsRemoved: 0, sourceRowRemoved: true, snapshotSha256: snapshot.metadataSha256 });
    expect(audit[0].safeMetadata).not.toContain(SOURCE_TITLE);

    // The history names the package from its snapshot, although its row is gone.
    const history = await caller(adminId, "admin").admin.packageMerge.history({ novelId });
    expect(history).toMatchObject([{ id: record.id, status: "active", sourceEpisodeId: source, targetEpisodeId: target, archived: true, sourceTitle: SOURCE_TITLE, sourceEpisodeNumber: SOURCE_LABEL, transferGrants: 3 }]);

    // Both ids stay closed to the catalog: the removed one is nothing to update
    // or delete, and the live one is a merge target.
    const admin = caller(adminId, "admin");
    await expect(admin.admin.episodes.delete({ episodeId: target })).rejects.toThrow();
    await expect(admin.admin.episodes.delete({ episodeId: source })).rejects.toThrow();
    await expect(admin.admin.episodes.update({ episodeId: source, isPublished: true })).rejects.toThrow();
    // ... and the row is still gone and still the target's.
    expect(await db.select({ id: episodes.id }).from(episodes).where(inArray(episodes.id, [source, target]))).toEqual([{ id: target }]);

    expect(await f.financialState()).toEqual(original);
  }, 60_000);

  it("keeps every buyer reading the target, never charges them twice, and puts the source back exactly on undo", async () => {
    const f = await fixture();
    const { db, source, target, novelId, buyer, wallet, gift, both, targetOnly, outsider } = f;
    const original = await f.financialState();
    const { record, before } = await archive(f);

    const holders = [buyer, wallet, gift, both, targetOnly];
    for (const id of holders) {
      expect(await canReadEpisode(id, target)).toBe(true);
      expect(await canReadEpisode(id, source)).toBe(false);
      const toc = await caller(id).novels.episodes({ novelId });
      expect(toc.map(row => row.id)).toEqual([target]);
    }
    // The shelf is built from wallet purchases and gifts; the reader's library
    // from orders. Both open the target and name the package that was bought.
    for (const id of [wallet, gift]) {
      const shelf = await caller(id).reader.myLibrary({ novelId });
      expect(shelf.map(row => row.episode.id)).toEqual([target]);
      expect(shelf[0].receiptEpisode).toMatchObject({ id: source, episodeNumber: SOURCE_LABEL, title: SOURCE_TITLE });
    }
    for (const id of [buyer, both, targetOnly]) {
      const books = await caller(id).myNovels.list();
      expect(books.flatMap(book => book.episodes.map((ep: { id: number }) => ep.id))).toEqual([target]);
    }
    const bought = await caller(buyer).myNovels.list();
    expect(bought[0].episodes[0].purchasedEpisode).toMatchObject({ id: source, episodeNumber: SOURCE_LABEL, title: SOURCE_TITLE });
    for (const id of [buyer, wallet, gift]) {
      // Already owned: not for sale again, by cart or by quote.
      await expect(caller(id).cart.add({ episodeId: target })).rejects.toThrow();
      await expect(quoteCartPricing(String(id), [{ episodeId: target, price: "30.00" }])).rejects.toThrow();
    }
    // The receipt keeps the identity, the original title and the amount of what was bought.
    const orderId = original.purchases.find(p => p.userId === buyer)!.orderId!;
    const item = (await caller(buyer).orders.detail({ orderId })).items[0];
    expect(item).toMatchObject({ episodeId: source, episode: { id: source, title: SOURCE_TITLE, episodeNumber: SOURCE_LABEL }, readEpisodeId: target });
    // Someone who never bought the source still buys the target.
    expect(await canReadEpisode(outsider, target)).toBe(false);
    await caller(outsider).cart.add({ episodeId: target });

    expect(await f.financialState()).toEqual(original);

    // Undo: the row returns exactly - id, label, title, every time, the file handle, the text.
    await serviceAs(f.adminId).undo(undoInput(record.id));
    const after = await sourceRowOf(db, source);
    expect(after).toEqual(before);
    expect(await grantsOf(db, record.id)).toHaveLength(0);
    // The snapshot stays, as the history of what was removed.
    expect((await snapshotOf(db, record.id)).content).toBe(f.content);

    for (const id of [...holders, outsider]) {
      expect(await canReadEpisode(id, source)).toBe(SOURCE_OWNERS(f).includes(id));
      expect(await canReadEpisode(id, target)).toBe(TARGET_OWNERS(f).includes(id));
    }
    const restoredItem = (await caller(buyer).orders.detail({ orderId })).items[0];
    expect(restoredItem).toMatchObject({ episodeId: source, episode: { id: source, title: SOURCE_TITLE }, readEpisodeId: source });
    const undone = await auditsOf(db, record.id);
    expect(undone.map(row => [row.action, row.actorAdminId])).toEqual([["merged", f.adminId], ["undone", f.adminId]]);
    expect(JSON.parse(undone[1].safeMetadata ?? "{}").archive).toEqual({ restoredFromSnapshot: true, transferGrantsRemoved: 3, mappingsRestored: 0 });
    expect(await f.financialState()).toEqual(original);
  }, 60_000);

  it("restores a row that never had a first-published marker with the marker stamped, and nothing else changed", async () => {
    const f = await fixture({ stampMarker: false });
    const { record, before } = await archive(f);
    expect(before.firstPublishedAt).toBeNull();

    await serviceAs(f.adminId).undo(undoInput(record.id));

    const after = await sourceRowOf(f.db, f.source);
    const { firstPublishedAt: _stamped, firstPublishedAtEpoch: _stampedEpoch, ...restoredRest } = after;
    const { firstPublishedAt: _none, firstPublishedAtEpoch: _noneEpoch, ...beforeRest } = before;
    expect(restoredRest).toEqual(beforeRest);
    // It came back on sale, so it has a marker now - the rule of every publish path.
    expect(after.firstPublishedAt).toBeInstanceOf(Date);
    expect(after.firstPublishedAtEpoch).toBeGreaterThan(0);
    expect(after.isPublished).toBe(true);
  }, 60_000);

  it("keeps a target purchase, a target gift and a late source entitlement across the archive, and withdraws only its own rights on undo", async () => {
    const f = await fixture();
    const { db, adminId, source, target, novelId, outsider, late, buyer } = f;
    const { record } = await archive(f);

    // A NEW sale of the target, paid after the archive: a real entitlement, with money.
    const order = await db.transaction(tx => createOrderFromCart(String(outsider), [{ episodeId: target, novelId, price: "30.00" }], undefined, undefined, undefined, tx));
    const [payment] = await db.select().from(payments).where(eq(payments.orderId, order.id));
    await approvePayment(payment.id, String(adminId));
    // A gift of the target made after the archive.
    await db.insert(adminGiftEntitlements).values({ userId: late, novelId, episodeId: target, actorAdminId: adminId, reason: "Gift after the archive", idempotencyKey: uniqueTestTag("m03-gift") });
    const paid = await f.financialState();
    expect(paid.sales).toMatchObject({ gross: 18000, net: 18000 });
    expect(await canReadEpisode(outsider, target)).toBe(true);
    expect(await canReadEpisode(late, target)).toBe(true);

    await serviceAs(f.adminId).undo(undoInput(record.id));

    // Neither the later sale nor the later gift is a transfer right: both survive.
    expect(await canReadEpisode(outsider, target)).toBe(true);
    expect(await canReadEpisode(late, target)).toBe(true);
    expect(await canReadEpisode(outsider, source)).toBe(false);
    expect(await canReadEpisode(late, source)).toBe(false);
    expect(await canReadEpisode(buyer, target)).toBe(false);
    expect(await canReadEpisode(buyer, source)).toBe(true);
    expect(await grantsOf(db, record.id)).toHaveLength(0);
    // No money row was written or changed by the undo.
    expect(await f.financialState()).toEqual(paid);
  }, 60_000);

  it("lets a source entitlement that arrives AFTER the archive read the target through the link, with no new right written", async () => {
    const f = await fixture();
    const { db, adminId, source, target, novelId, late } = f;
    const { record } = await archive(f);
    const grantedBefore = (await grantsOf(db, record.id)).length;

    // As an account merge re-parents a reader's history onto another account:
    // a real entitlement row for the removed package, with no row to attach to.
    await db.insert(adminGiftEntitlements).values({ userId: late, novelId, episodeId: source, actorAdminId: adminId, reason: "Arrived after the archive", idempotencyKey: uniqueTestTag("m03-late") });

    expect(await canReadEpisode(late, target)).toBe(true);
    expect(await canReadEpisode(late, source)).toBe(false);
    expect((await grantsOf(db, record.id)).length).toBe(grantedBefore);
    await expect(caller(late).cart.add({ episodeId: target })).rejects.toThrow();

    await serviceAs(f.adminId).undo(undoInput(record.id));
    expect(await canReadEpisode(late, source)).toBe(true);
    expect(await canReadEpisode(late, target)).toBe(false);
  }, 60_000);

  it("removes the source's chapter mappings with it and puts them back by id on undo", async () => {
    const f = await fixture();
    const { db, source, target, novelId } = f;
    const chapterIds: number[] = [];
    for (const number of [448, 449, 450]) {
      const [{ insertId }] = await db.insert(episodes).values({
        novelId, episodeNumber: String(number), title: `บทที่ ${number}`, saleMode: "chapter", isPublished: true,
        isFree: false, price: "3.00", contentFormat: "plain_text", content: `บทที่ ${number}\nเนื้อหาของบท ${number}`
      });
      chapterIds.push(insertId);
    }
    // Both packages map the SAME chapters, which is what a merge requires of them.
    for (const packageEpisodeId of [source, target]) {
      for (const [index, chapterEpisodeId] of chapterIds.entries()) {
        await db.insert(packageChapterMappings).values({ novelId, packageEpisodeId, chapterEpisodeId, sortOrder: index, derivation: "episode_number_range" });
      }
    }
    // Read with the database's own epoch for the time, so the comparison does not depend on the time zone of this process.
    const MAPPING_ROW = { ...getTableColumns(packageChapterMappings), createdAtEpoch: sql<number | null>`unix_timestamp(${packageChapterMappings.createdAt})` };
    const mappingsOfSource = () => db.select(MAPPING_ROW).from(packageChapterMappings).where(eq(packageChapterMappings.packageEpisodeId, source)).orderBy(packageChapterMappings.id);
    const mappingsOfTarget = () => db.select(MAPPING_ROW).from(packageChapterMappings).where(eq(packageChapterMappings.packageEpisodeId, target)).orderBy(packageChapterMappings.id);
    const chapter = (await db.select().from(episodes).where(eq(episodes.id, chapterIds[0])))[0];
    const sourceMappingsBefore = await mappingsOfSource();
    const targetMappingsBefore = await mappingsOfTarget();
    expect(sourceMappingsBefore).toHaveLength(3);

    const api = serviceAs(f.adminId);
    const plan = await api.preview({ sourceEpisodeId: source, targetEpisodeId: target });
    expect(plan.archive).toMatchObject({ mappingsRemoved: 3, stageRows: 0, publishRunRows: 0 });
    const { record } = await api.execute({ sourceEpisodeId: source, targetEpisodeId: target, confirmation: MERGE_CONFIRMATION, fingerprint: plan.fingerprint!, reason: "Archive with mappings" });

    expect(await mappingsOfSource()).toHaveLength(0);
    expect(await mappingsOfTarget()).toEqual(targetMappingsBefore);
    const snapshot = await snapshotOf(db, record.id);
    const { parseDependents } = await import("./packageMerge.domain");
    const dependents = parseDependents(snapshot);
    expect(dependents.version).toBe(1);
    expect(dependents.mappings.map(row => [row.id, row.novelId, row.packageEpisodeId, row.chapterEpisodeId, row.sortOrder, row.derivation]))
      .toEqual(sourceMappingsBefore.map(row => [row.id, row.novelId, row.packageEpisodeId, row.chapterEpisodeId, row.sortOrder, row.derivation]));
    for (const [index, archived] of dependents.mappings.entries()) {
      expect(archived.createdAt?.epoch).toBe(Number(sourceMappingsBefore[index].createdAtEpoch));
    }
    expect(JSON.parse((await auditsOf(db, record.id))[0].safeMetadata ?? "{}").archive).toMatchObject({ mappingsRemoved: 3, sourceRowRemoved: true });

    // A chapter disappearing after the merge must not leave dangling references on Undo.
    await db.delete(episodes).where(eq(episodes.id, chapter.id));
    await expect(api.undo(undoInput(record.id))).rejects.toMatchObject({code: "UNDO_UNSAFE"});
    expect(await grantsOf(db, record.id)).toHaveLength(3);
    expect(await mappingsOfSource()).toHaveLength(0);
    await db.insert(episodes).values(chapter);
    await api.undo(undoInput(record.id));

    // Every mapping is back with the id, the order and the time it had.
    expect(await mappingsOfSource()).toEqual(sourceMappingsBefore);
    await db.delete(episodes).where(eq(episodes.id, chapter.id));
    const blocked = await api.preview({ sourceEpisodeId: source, targetEpisodeId: target });
    expect(blocked.blockers.map(b => b.code)).toContain("UNSAFE_MAPPINGS");
    expect(blocked.canMerge).toBe(false);
    await db.insert(episodes).values(chapter);
    expect(await mappingsOfTarget()).toEqual(targetMappingsBefore);
    expect(JSON.parse((await auditsOf(db, record.id))[1].safeMetadata ?? "{}").archive).toEqual({ restoredFromSnapshot: true, transferGrantsRemoved: 3, mappingsRestored: 3 });
  }, 60_000);

  it("refuses an undo onto a reused id or label, or from a damaged snapshot, and changes nothing until it is safe", async () => {
    const f = await fixture();
    const { db, adminId, source, target, novelId, content } = f;
    const { record, before } = await archive(f);
    const api = serviceAs(adminId);
    const undo = undoInput(record.id);
    const snapshotBefore = await snapshotOf(db, record.id);

    const expectUntouched = async () => {
      expect(await grantsOf(db, record.id)).toHaveLength(3);
      const [stored] = await db.select().from(packageMergeRecords).where(eq(packageMergeRecords.id, record.id));
      expect(stored.status).toBe("active");
      expect(await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.id, source))).toHaveLength(0);
      expect((await auditsOf(db, record.id)).map(row => row.action)).toEqual(["merged"]);
    };

    // A corrupted restore flag must never silently return paid content to draft.
    await db.update(packageMergeSourceSnapshots).set({ restoreIsPublished: false }).where(eq(packageMergeSourceSnapshots.mergeRecordId, record.id));
    await expect(api.undo(undo)).rejects.toMatchObject({ code: "UNDO_SNAPSHOT_DAMAGED" });
    expect(await grantsOf(db, record.id)).toHaveLength(3);
    await db.update(packageMergeSourceSnapshots).set({ restoreIsPublished: true }).where(eq(packageMergeSourceSnapshots.mergeRecordId, record.id));

    // The text behind the hash was edited.
    await db.update(packageMergeSourceSnapshots).set({ content: `${content} ` }).where(eq(packageMergeSourceSnapshots.mergeRecordId, record.id));
    await expect(api.undo(undo)).rejects.toMatchObject({ code: "UNDO_SNAPSHOT_DAMAGED" });
    await db.update(packageMergeSourceSnapshots).set({ content }).where(eq(packageMergeSourceSnapshots.mergeRecordId, record.id));

    // A metadata value behind its hash was edited - by one word count.
    const edited = JSON.stringify({ ...JSON.parse(snapshotBefore.metadataJson), wordCount: 6001 });
    expect(edited).not.toBe(snapshotBefore.metadataJson);
    await db.update(packageMergeSourceSnapshots).set({ metadataJson: edited }).where(eq(packageMergeSourceSnapshots.mergeRecordId, record.id));
    await expect(api.undo(undo)).rejects.toMatchObject({ code: "UNDO_SNAPSHOT_DAMAGED" });
    await db.update(packageMergeSourceSnapshots).set({ metadataJson: snapshotBefore.metadataJson }).where(eq(packageMergeSourceSnapshots.mergeRecordId, record.id));

    // Another episode of the novel took the label.
    const [{ insertId: labelIntruder }] = await db.insert(episodes).values({
      novelId, episodeNumber: SOURCE_LABEL, title: "แพ็กที่มาใช้เลขเดิม", saleMode: "package", isPublished: false, isFree: false, contentFormat: "plain_text", content: ""
    });
    await expect(api.undo(undo)).rejects.toMatchObject({ code: "UNDO_LABEL_REUSED" });
    await db.delete(episodes).where(eq(episodes.id, labelIntruder));

    // Another episode took the exact id.
    await db.insert(episodes).values({
      id: source, novelId, episodeNumber: "9000 - 9001", title: "แพ็กที่มาใช้ ID เดิม", saleMode: "package", isPublished: false, isFree: false, contentFormat: "plain_text", content: ""
    });
    await expect(api.undo(undo)).rejects.toMatchObject({ code: "UNDO_ID_REUSED" });
    await db.delete(episodes).where(eq(episodes.id, source));

    // The target every reader was sent to went off sale.
    await db.update(episodes).set({ isPublished: false }).where(eq(episodes.id, target));
    await expect(api.undo(undo)).rejects.toMatchObject({ code: "UNDO_UNSAFE" });
    await db.update(episodes).set({ isPublished: true }).where(eq(episodes.id, target));

    // Not an administrator, or without the confirmation literal.
    await expect(serviceAs(f.outsider).undo(undo)).rejects.toMatchObject({ code: "ACTOR_NOT_ADMIN" });
    await expect(api.undo({ ...undo, confirmation: "UNDO" })).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });

    await expectUntouched();

    // With everything as it was, the same request goes through and the row is exact.
    await api.undo(undo);
    expect(await sourceRowOf(db, source)).toEqual(before);
  }, 90_000);
});

describe("IPE-PACK-MERGE-03 - converting a legacy soft merge", () => {
  beforeAll(async () => { await requireTestDb(); });

  it("converts one soft merge on an explicit preview, applies once, keeps every reader, and undoes with the package back on sale", async () => {
    const f = await fixture();
    const { db, adminId, admin, source, target, novelId, content, buyer, wallet, gift, both, targetOnly, outsider } = f;
    const recordId = await softMerge(f);
    const original = await f.financialState();

    // The soft merge still works exactly as before, and converts nobody by itself.
    expect(await canReadEpisode(buyer, target)).toBe(true);
    const [soft] = await admin.admin.packageMerge.history({ novelId });
    expect(soft).toMatchObject({ id: recordId, status: "active", archived: false, sourceTitle: null, transferGrants: 0, convertedBy: null });

    const api = serviceAs(adminId);
    const plan = await api.previewConvert({ mergeRecordId: recordId });
    expect(plan).toMatchObject({ canConvert: true, alreadyArchived: false, confirmation: CONVERT_CONFIRMATION, blockers: [], archive: { mappingsRemoved: 0, stageRows: 0, publishRunRows: 0 } });
    // The two packages are priced differently; that is a warning, never a blocker.
    expect(plan.warnings.map(warning => warning.code)).toContain("PRICE_DIFFERS");
    expect(plan.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.coverage).toMatchObject({ mode: "same", missing: [], extra: [], requiresExpansionConfirmation: false, requiresContentConfirmation: false });
    expect(plan.source).toMatchObject({ id: source, episodeNumber: SOURCE_LABEL, isPublished: false });
    expect(plan.target).toMatchObject({ id: target, episodeNumber: TARGET_LABEL, isPublished: true });

    const command = { mergeRecordId: recordId, fingerprint: plan.fingerprint!, reason: "แปลงการรวมเดิมเป็นเก็บถาวร", confirmation: CONVERT_CONFIRMATION };
    // Role, and the confirmation literal, are enforced by the procedure's input.
    const user = caller(outsider).admin.packageMerge;
    await expect(user.previewConvert({ mergeRecordId: recordId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(user.convert(command)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(admin.admin.packageMerge.convert({ ...command, confirmation: "CONVERT" as typeof CONVERT_CONFIRMATION })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(api.convert({ ...command, confirmation: "CONVERT_PACKAGE" })).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    // The preview of a merge is not the preview of a conversion.
    await expect(api.convert({ ...command, fingerprint: "0".repeat(64) })).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(await db.select().from(packageMergeSourceSnapshots).where(eq(packageMergeSourceSnapshots.mergeRecordId, recordId))).toHaveLength(0);

    const first = await api.convert(command);
    expect(first.alreadyConverted).toBe(false);
    expect(first.record).toMatchObject({ id: recordId, status: "active", archived: true, sourceTitle: SOURCE_TITLE, transferGrants: 3, convertedBy: { actorAdminId: adminId } });

    // The record keeps its id; the row is gone; its whole content is in the snapshot.
    expect(await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.id, source))).toHaveLength(0);
    const snapshot = await snapshotOf(db, recordId);
    expect(snapshot).toMatchObject({ sourceEpisodeId: source, content, contentSha256: sha256Text(content), restoreIsPublished: true, archivedByAdminId: adminId });
    expect((await grantsOf(db, recordId)).map(grant => grant.userId)).toEqual([buyer, wallet, gift].sort((a, b) => a - b));
    const audit = await auditsOf(db, recordId);
    expect(audit.map(row => [row.action, row.actorAdminId])).toEqual([["merged", adminId], ["converted", adminId]]);
    expect(JSON.parse(audit[1].safeMetadata ?? "{}").archive).toMatchObject({ transferGrants: 3, mappingsRemoved: 0, sourceRowRemoved: true });

    // A replay - the same request again, or a preview - writes nothing.
    expect(await api.convert(command)).toMatchObject({ alreadyConverted: true, record: { id: recordId } });
    expect(await api.previewConvert({ mergeRecordId: recordId })).toMatchObject({ canConvert: false, alreadyArchived: true, fingerprint: null });
    expect((await auditsOf(db, recordId)).map(row => row.action)).toEqual(["merged", "converted"]);

    // Every reader keeps the target, by a transfer right now as well as by the link.
    for (const id of [buyer, wallet, gift, both, targetOnly]) {
      expect(await canReadEpisode(id, target)).toBe(true);
      expect(await canReadEpisode(id, source)).toBe(false);
      await expect(caller(id).cart.add({ episodeId: target })).rejects.toThrow();
    }
    expect(await canReadEpisode(outsider, target)).toBe(false);
    expect(await f.financialState()).toEqual(original);

    // Undo gives the package back ON SALE - the soft merge had taken it off - and withdraws only the transfer rights.
    await api.undo(undoInput(recordId));
    const [restored] = await db.select().from(episodes).where(eq(episodes.id, source));
    expect(restored).toMatchObject({ id: source, novelId, episodeNumber: SOURCE_LABEL, title: SOURCE_TITLE, content, isPublished: true, saleMode: "package" });
    expect(await grantsOf(db, recordId)).toHaveLength(0);
    for (const id of [buyer, wallet, gift, both, targetOnly, outsider]) {
      expect(await canReadEpisode(id, source)).toBe([buyer, wallet, gift, both].includes(id));
      expect(await canReadEpisode(id, target)).toBe([both, targetOnly].includes(id));
    }
    expect((await auditsOf(db, recordId)).map(row => row.action)).toEqual(["merged", "converted", "undone"]);
    // The audit row of the conversion survives the undo: the history still says who archived and when.
    const [history] = await admin.admin.packageMerge.history({ novelId });
    expect(history).toMatchObject({ id: recordId, status: "undone", archived: true, transferGrants: 0, convertedBy: { actorAdminId: adminId } });
    expect(await f.financialState()).toEqual(original);
  }, 90_000);

  it("refuses to convert a soft merge whose source changed since it was merged, or while an order is still open, and writes nothing", async () => {
    const f = await fixture();
    const { db, adminId, source, target, novelId, outsider } = f;
    const recordId = await softMerge(f);
    const api = serviceAs(adminId);
    // A blocked preview may carry no fingerprint; the blocker is what refuses, before any fingerprint is compared.
    const convert = (fingerprint: string | null) => api.convert({ mergeRecordId: recordId, fingerprint: fingerprint ?? "0".repeat(64), reason: "แปลงการรวมเดิม", confirmation: CONVERT_CONFIRMATION });
    const expectSoft = async () => {
      const [row] = await db.select({ isPublished: episodes.isPublished, content: episodes.content }).from(episodes).where(eq(episodes.id, source));
      expect(row).toEqual({ isPublished: false, content: f.content });
      expect(await db.select().from(packageMergeSourceSnapshots).where(eq(packageMergeSourceSnapshots.mergeRecordId, recordId))).toHaveLength(0);
      expect(await grantsOf(db, recordId)).toHaveLength(0);
      expect((await auditsOf(db, recordId)).map(row => row.action)).toEqual(["merged"]);
    };

    // The text of the retired package is no longer what was merged (an edit made behind the application).
    await db.update(episodes).set({ content: `${f.content}\n\nเพิ่มหลังการรวม` }).where(eq(episodes.id, source));
    let plan = await api.previewConvert({ mergeRecordId: recordId });
    expect(plan.canConvert).toBe(false);
    expect(plan.blockers.map(blocker => blocker.code)).toContain("SOURCE_CHANGED_SINCE_MERGE");
    // The blocker refuses whatever fingerprint is sent: nothing is compared, nothing is written.
    await expect(convert(plan.fingerprint)).rejects.toMatchObject({ code: "SOURCE_CHANGED_SINCE_MERGE" });
    await expect(convert("0".repeat(64))).rejects.toMatchObject({ code: "SOURCE_CHANGED_SINCE_MERGE" });
    await db.update(episodes).set({ content: f.content }).where(eq(episodes.id, source));

    await expect(convert("0".repeat(64))).rejects.toMatchObject({ code: "PREVIEW_STALE" });

    // A still-pending order on either package: the same blocker a merge has.
    const order = await createTestOrder(outsider, { subtotal: "30.00", totalAmount: "30.00" });
    await createTestOrderItem({ orderId: order.id, novelId, episodeId: target, unitPrice: "30.00" });
    plan = await api.previewConvert({ mergeRecordId: recordId });
    expect(plan.blockers.map(blocker => blocker.code)).toContain("PENDING_ORDERS");
    await expect(convert(plan.fingerprint)).rejects.toMatchObject({ code: "PENDING_ORDERS" });
    await db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, order.id));

    await expectSoft();

    // With the package exactly as merged and nothing in flight, only the
    // fingerprint of THIS preview is accepted.
    plan = await api.previewConvert({ mergeRecordId: recordId });
    expect(plan.canConvert).toBe(true);
    await expect(convert("0".repeat(64))).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(await convert(plan.fingerprint)).toMatchObject({ alreadyConverted: false, record: { id: recordId, archived: true } });
    expect(await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.id, source))).toHaveLength(0);
  }, 60_000);

  it("refuses to convert a record that is unknown or undone, and writes nothing", async () => {
    const f = await fixture();
    const { db, adminId } = f;
    const recordId = await softMerge(f);
    const api = serviceAs(adminId);

    await expect(api.previewConvert({ mergeRecordId: 987654321 })).rejects.toMatchObject({ code: "RECORD_NOT_FOUND" });
    await expect(api.previewConvert({ mergeRecordId: 0 })).rejects.toMatchObject({ code: "RECORD_NOT_FOUND" });
    await expect(api.convert({ mergeRecordId: 987654321, fingerprint: "0".repeat(64), reason: "ไม่มีบันทึกนี้", confirmation: CONVERT_CONFIRMATION })).rejects.toMatchObject({ code: "RECORD_NOT_FOUND" });

    // Undone first, as an administrator may do with any soft merge.
    await api.undo(undoInput(recordId));
    await expect(api.previewConvert({ mergeRecordId: recordId })).rejects.toMatchObject({ code: "RECORD_NOT_ACTIVE" });
    await expect(api.convert({ mergeRecordId: recordId, fingerprint: "0".repeat(64), reason: "บันทึกที่ปิดแล้ว", confirmation: CONVERT_CONFIRMATION })).rejects.toMatchObject({ code: "RECORD_NOT_ACTIVE" });
    expect(await db.select().from(packageMergeSourceSnapshots).where(eq(packageMergeSourceSnapshots.mergeRecordId, recordId))).toHaveLength(0);
  }, 60_000);
});

describe("IPE-PACK-MERGE-03 - concurrent requests and a failure inside the archive", () => {
  beforeAll(async () => { await requireTestDb(); });

  it("archives once under two simultaneous merges, and a later replay returns the archive that exists", async () => {
    const f = await fixture();
    const { db, adminId, source, target, buyer, outsider } = f;
    const original = await f.financialState();
    const api = serviceAs(adminId);
    const plan = await api.preview({ sourceEpisodeId: source, targetEpisodeId: target });
    const command = { sourceEpisodeId: source, targetEpisodeId: target, confirmation: MERGE_CONFIRMATION, fingerprint: plan.fingerprint!, reason: "Two requests at once" };

    const results = await Promise.allSettled([api.execute(command), api.execute(command)]);
    const archived = results.flatMap(result => (result.status === "fulfilled" && !result.value.alreadyMerged ? [result.value.record] : []));
    expect(archived).toHaveLength(1);
    for (const result of results) {
      // The loser either found the archive that exists or was told to look again; it never wrote a second one.
      if (result.status === "fulfilled") expect(result.value.record.id).toBe(archived[0].id);
      else expect(result.reason).toBeInstanceOf(Error);
    }
    expect(await db.select().from(packageMergeRecords).where(eq(packageMergeRecords.sourceEpisodeId, source))).toHaveLength(1);
    expect(await db.select().from(packageMergeSourceSnapshots).where(eq(packageMergeSourceSnapshots.sourceEpisodeId, source))).toHaveLength(1);
    expect(await grantsOf(db, archived[0].id)).toHaveLength(3);
    expect((await auditsOf(db, archived[0].id)).map(row => row.action)).toEqual(["merged"]);

    // A delayed retry of the same confirmed request is a no-op that answers with the record.
    expect(await api.execute(command)).toMatchObject({ alreadyMerged: true, record: { id: archived[0].id, status: "active" } });
    expect((await auditsOf(db, archived[0].id)).map(row => row.action)).toEqual(["merged"]);
    expect(await canReadEpisode(buyer, target)).toBe(true);
    expect(await canReadEpisode(outsider, target)).toBe(false);
    expect(await f.financialState()).toEqual(original);
  }, 60_000);

  it("undoes once under two simultaneous requests, and converts once under two", async () => {
    const f = await fixture();
    const { db, adminId, source, target, buyer } = f;
    const api = serviceAs(adminId);
    const { record } = await archive(f);

    const undone = await Promise.allSettled([api.undo(undoInput(record.id)), api.undo(undoInput(record.id))]);
    expect(undone.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await grantsOf(db, record.id)).toHaveLength(0);
    expect((await auditsOf(db, record.id)).map(row => row.action)).toEqual(["merged", "undone"]);
    expect(await canReadEpisode(buyer, source)).toBe(true);

    // The restored package is merged softly (as a legacy record would be), then two conversions race.
    const recordId = await softMerge(f);
    const plan = await api.previewConvert({ mergeRecordId: recordId });
    expect(plan.canConvert).toBe(true);
    const command = { mergeRecordId: recordId, fingerprint: plan.fingerprint!, reason: "Two conversions at once", confirmation: CONVERT_CONFIRMATION };
    const converted = await Promise.allSettled([api.convert(command), api.convert(command)]);
    expect(converted.flatMap(result => (result.status === "fulfilled" && !result.value.alreadyConverted ? [1] : []))).toHaveLength(1);
    for (const result of converted) {
      if (result.status === "fulfilled") expect(result.value.record.id).toBe(recordId);
    }
    expect(await db.select().from(packageMergeSourceSnapshots).where(eq(packageMergeSourceSnapshots.mergeRecordId, recordId))).toHaveLength(1);
    expect(await grantsOf(db, recordId)).toHaveLength(3);
    expect((await auditsOf(db, recordId)).map(row => row.action)).toEqual(["merged", "converted"]);
    expect(await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.id, source))).toHaveLength(0);
    expect(await canReadEpisode(buyer, target)).toBe(true);
  }, 90_000);

  // The proof that the archive is ONE transaction: the last statement of the
  // merge is made to fail, AFTER the record, the snapshot and the transfer
  // rights were written. Everything must be gone afterwards. The trigger is
  // scoped to one unique reason, so no other row can ever meet it, and it is
  // dropped in `finally`.
  it("leaves nothing behind when the archive fails after its snapshot and rights were written", async () => {
    const f = await fixture();
    const { db, adminId, source, target, buyer } = f;
    const api = serviceAs(adminId);
    const original = await f.financialState();
    const before = await sourceRowOf(db, source);
    const reason = uniqueTestTag("m03_injected_failure");
    expect(reason).toMatch(/^[a-z0-9_]+$/);
    const trigger = "ipn_m03_test_refuse_audit";
    const plan = await api.preview({ sourceEpisodeId: source, targetEpisodeId: target });
    const command = { sourceEpisodeId: source, targetEpisodeId: target, confirmation: MERGE_CONFIRMATION, fingerprint: plan.fingerprint!, reason };

    await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trigger}`));
    await db.execute(sql.raw(
      `CREATE TRIGGER ${trigger} BEFORE INSERT ON packageMergeAuditLogs FOR EACH ROW ` +
      `BEGIN IF NEW.reason = '${reason}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'IPE-PACK-MERGE-03 injected failure'; END IF; END`
    ));
    try {
      await expect(api.execute(command)).rejects.toMatchObject({
        cause: expect.objectContaining({ sqlState: "45000", message: expect.stringContaining("injected failure") }),
      });
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trigger}`));
    }

    // Nothing of the merge survived the rollback.
    expect(await db.select().from(packageMergeRecords).where(eq(packageMergeRecords.sourceEpisodeId, source))).toHaveLength(0);
    expect(await db.select().from(packageMergeSourceSnapshots).where(eq(packageMergeSourceSnapshots.sourceEpisodeId, source))).toHaveLength(0);
    expect(await db.select().from(packageMergeTransferGrants).where(eq(packageMergeTransferGrants.sourceEpisodeId, source))).toHaveLength(0);
    expect(await db.select().from(packageMergeAuditLogs).where(eq(packageMergeAuditLogs.reason, reason))).toHaveLength(0);
    // The source row is exactly as it was - present, on sale, untouched.
    expect(await sourceRowOf(db, source)).toEqual(before);
    expect(await canReadEpisode(buyer, source)).toBe(true);
    expect(await canReadEpisode(buyer, target)).toBe(false);
    expect(await f.financialState()).toEqual(original);

    // The same confirmed request succeeds once the fault is gone: nothing of the failed attempt blocks it.
    const done = await api.execute({ ...command, reason: "Archive after the injected failure" });
    expect(done.alreadyMerged).toBe(false);
    expect(await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.id, source))).toHaveLength(0);
    expect(await canReadEpisode(buyer, target)).toBe(true);
    expect(await f.financialState()).toEqual(original);
  }, 60_000);
});

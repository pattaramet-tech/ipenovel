/**
 * IPE-RELEASE-R02 — REAL-DATABASE merge-boundary qualification for the
 * notification delivery runtime (outbox → inbox), on both engines.
 *
 * A recipient row is a classified mutation of the acting account, so the
 * delivery write point must refuse insertion for accounts whose notification
 * life is closed: an ACTIVE merge source, a COMPLETED merge without a valid
 * historical-compensation release, and a historical compensation DONOR
 * (cancelled merges never block; a completed merge WITH a valid release
 * keeps delivering). "Ineligible" completes the delivery through the normal
 * policy accounting - never a permanent retry loop.
 *
 * Also pins the Source/Target reconciliation policy (IPE-007): notification
 * rows held by the merge TARGET never block a merge - only Source rows do.
 *
 * Real producer paths (wallet top-up approval/rejection) create the events,
 * exactly as the business transactions emit them. NO worker, cron or
 * scheduler is mounted - explicit one-shot `runInAppDeliveryTick()` calls.
 * The concurrent case proves the ordering guarantee: the delivery write
 * point holds the users row FOR SHARE, a merge prepare locks it FOR UPDATE
 * first, so the delivery either runs before the prepare (and the merge's
 * own reconciliation precheck later refuses the now-larger source) or waits
 * and then sees the committed merge and skips - never a stranded row.
 */
import { afterEach, describe, expect, it } from "vitest";
import { count, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import {
  accountMergeCases,
  accountMergeCompensations,
  accountMergeCompensationReceipts,
  notificationEvents,
  notificationOutbox,
  notificationPreferences,
  notificationRecipients,
  topupLogs,
  users,
  walletTopups,
} from "../../drizzle/schema";
import * as db from "../db";
import { IPE007_UNSUPPORTED_DIRECT_TABLES } from "../services/accountMergeDataReconciliationService";
import { buildTestDbConnectionOptions, parseTestDbTransportMode } from "../test-helpers/testDbConnectionOptions";
import { createSqlNotificationDeliveryStore } from "./sqlDeliveryStore";
import { createQualifiedSqlAudienceReader } from "./sqlAudienceReader";
import { runInAppDeliveryTick, DEFAULT_DELIVERY_LIMITS, type DeliveryLimits } from "./deliveryPolicy";
import { readNotificationRuntimeFlags } from "./runtimeGate";
import { createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import { getTestDb } from "../test-helpers/testDb";

function requireTestDb() {
  if (!process.env.TEST_DATABASE_URL) {
    throw new Error("S6 delivery merge-guard tests require TEST_DATABASE_URL=.../ipenovel_test");
  }
  return getTestDb();
}

const FLAGS = readNotificationRuntimeFlags(process.env);
const TICK_LIMITS: DeliveryLimits = { ...DEFAULT_DELIVERY_LIMITS };

function tickNowFn(): Date {
  return new Date(Date.now() + 5_000);
}

function makeStore() {
  return createSqlNotificationDeliveryStore(
    requireTestDb(),
    createQualifiedSqlAudienceReader(requireTestDb()),
    { catalogFanoutEnabled: false, checkinRemindersEnabled: false },
  );
}

const tracked: {
  userIds: number[];
  topupIds: number[];
  eventKeys: string[];
  caseSourceUserIds: number[];
  compensationIds: number[];
} = { userIds: [], topupIds: [], eventKeys: [], caseSourceUserIds: [], compensationIds: [] };

// originAccountRecoveryRequestId is a signed INT column with no FK - unique
// per fixture insert, kept within range.
let fixtureRequestId = 900_000_001;

function trackUser(u: TestUserFixture): TestUserFixture {
  tracked.userIds.push(u.id);
  return u;
}

async function cleanup() {
  const t = requireTestDb();
  const keyRows = tracked.eventKeys.length > 0
    ? await t.select({ id: notificationEvents.id }).from(notificationEvents)
        .where(inArray(notificationEvents.eventKey, tracked.eventKeys)).catch(() => [])
    : [];
  for (const row of keyRows) {
    await t.delete(notificationRecipients).where(eq(notificationRecipients.eventId, row.id)).catch(() => {});
    await t.delete(notificationOutbox).where(eq(notificationOutbox.eventId, row.id)).catch(() => {});
    await t.delete(notificationEvents).where(eq(notificationEvents.id, row.id)).catch(() => {});
  }
  for (const id of tracked.compensationIds) {
    await t.delete(accountMergeCompensationReceipts).where(eq(accountMergeCompensationReceipts.compensationId, id)).catch(() => {});
    await t.delete(accountMergeCompensations).where(eq(accountMergeCompensations.id, id)).catch(() => {});
  }
  for (const sourceId of tracked.caseSourceUserIds) {
    await t.delete(accountMergeCases).where(eq(accountMergeCases.sourceUserId, sourceId)).catch(() => {});
  }
  for (const id of tracked.userIds) {
    await t.delete(notificationRecipients).where(eq(notificationRecipients.userId, id)).catch(() => {});
    await t.delete(notificationEvents).where(eq(notificationEvents.targetUserId, id)).catch(() => {});
  }
  await deleteFixtures({ userIds: tracked.userIds }).catch(() => {});
}

/** Real wallet-topup approval event through the real approval transaction. */
async function approvedTopupEvent(userId: number): Promise<number> {
  const topup = (await db.createWalletTopup(userId, "100.00", `https://example.test/slips/${uniqueTestTag()}.jpg`)) as { id: number };
  tracked.topupIds.push(topup.id);
  await db.approveWalletTopup(topup.id, 9001);
  const eventKey = `notification:v1:wallet_topup_approved:wallet_topups:${topup.id}:credited`;
  tracked.eventKeys.push(eventKey);
  return topup.id;
}

async function claimOne(): Promise<ReturnType<typeof makeStore> extends never ? never : any> {
  const store = makeStore();
  const claimed = await store.claimReadyEvents(tickNowFn(), 10);
  expect(claimed.length, "exactly one topup event must be claimed for this test").toBe(1);
  return { store, claimed };
}

async function mergeCaseFor(
  sourceUserId: number,
  targetUserId: number,
  status: "pending" | "in_progress" | "completed" | "cancelled" | "failed"
): Promise<number> {
  const t = requireTestDb();
  const result = await t.insert(accountMergeCases).values({
    originAccountRecoveryRequestId: fixtureRequestId++,
    sourceUserId,
    targetUserId,
    status,
    createdByAdminId: 2,
  });
  tracked.caseSourceUserIds.push(sourceUserId);
  return Number((result as any)?.[0]?.insertId ?? (result as any)?.insertId ?? 0);
}

async function compensationWithRelease(
  caseId: number,
  donorUserId: number,
  survivorUserId: number,
  googleIdentityId: number
): Promise<number> {
  const t = requireTestDb();
  const digest = `digest-${caseId}-${donorUserId}`;
  // hasValidCompletedHistoricalCompensationRelease requires the compensation
  // and its receipt to agree on the same recovery request id.
  const recoveryRequestId = fixtureRequestId++;
  const result = await t.insert(accountMergeCompensations).values({
    historicalMergeCaseId: caseId,
    recoveryRequestId,
    donorUserId,
    survivorUserId,
    googleIdentityId,
    status: "completed",
    expectedSnapshotDigest: digest,
    createdByAdminId: 2,
  });
  const compensationId = Number((result as any)?.[0]?.insertId ?? (result as any)?.insertId ?? 0);
  tracked.compensationIds.push(compensationId);
  await t.insert(accountMergeCompensationReceipts).values({
    compensationId,
    historicalMergeCaseId: caseId,
    recoveryRequestId,
    donorUserId,
    survivorUserId,
    googleIdentityId,
    expectedSnapshotDigest: digest,
    beforeSnapshot: "{}",
    afterSnapshot: "{}",
    actionCounts: "{}",
    financialProof: "{}",
  });
  return compensationId;
}

describe("S6 delivery merge boundary (IPE-RELEASE-R02)", () => {
  afterEach(async () => {
    await cleanup();
    const leftover = await requireTestDb().select().from(notificationOutbox);
    if (leftover.length > 0) console.log("[MG-PROBE] leftover outbox rows:", JSON.stringify(leftover.map(r => ({ id: String(r.id), eventId: String(r.eventId), state: r.state, leaseToken: r.leaseToken }))));
  });

  it("MG1: an active merge source gains no recipient - ineligible, idempotent, no retry loop", async () => {
    const user = trackUser(await createTestUser());
    const topupId = await approvedTopupEvent(user.id);
    const caseId = await mergeCaseFor(user.id, user.id + 1_000_000, "in_progress");
    const store = makeStore();
    const t = requireTestDb();

    const claimed = await store.claimReadyEvents(tickNowFn(), 10);
    expect(claimed.length).toBe(1);
    expect(await store.insertRecipientIfAbsent(claimed[0], user.id)).toBe("ineligible");
    await expect(store.insertRecipientIfAbsent(claimed[0], user.id)).resolves.toBe("ineligible");
    expect(
      await t.select({ c: count() }).from(notificationRecipients).where(eq(notificationRecipients.userId, user.id))
    ).toMatchObject([{ c: 0 }]);
    // The merge-case row is untouched by the refused delivery (the refusal
    // never mutates anything on either side).
    expect((await t.select().from(accountMergeCases).where(eq(accountMergeCases.id, caseId)))[0].status).toBe("in_progress");
    // The lease is still live: release it cleanly via retry scheduling.
    await store.scheduleRetry(claimed[0], new Date(Date.now() + 60_000), "DELIVERY_ERROR");
  });

  it("MG2: a completed merge without a compensation release gains no recipient", async () => {
    const user = trackUser(await createTestUser());
    await approvedTopupEvent(user.id);
    await mergeCaseFor(user.id, user.id + 1_000_000, "completed");
    const store = makeStore();
    const claimed = await store.claimReadyEvents(tickNowFn(), 10);
    expect(claimed.length).toBe(1);
    expect(await store.insertRecipientIfAbsent(claimed[0], user.id)).toBe("ineligible");
    expect(
      await requireTestDb().select({ c: count() }).from(notificationRecipients).where(eq(notificationRecipients.userId, user.id))
    ).toMatchObject([{ c: 0 }]);
  });

  it("MG3: a cancelled merge never blocks delivery", async () => {
    const user = trackUser(await createTestUser());
    await approvedTopupEvent(user.id);
    await mergeCaseFor(user.id, user.id + 1_000_000, "cancelled");
    const store = makeStore();
    const claimed = await store.claimReadyEvents(tickNowFn(), 10);
    expect(claimed.length).toBe(1);
    expect(await store.insertRecipientIfAbsent(claimed[0], user.id)).toBe("created");
    expect(
      await requireTestDb().select({ c: count() }).from(notificationRecipients).where(eq(notificationRecipients.userId, user.id))
    ).toMatchObject([{ c: 1 }]);
  });

  it("MG4: a completed merge WITH a valid compensation release still delivers", async () => {
    const source = trackUser(await createTestUser());
    const donor = trackUser(await createTestUser());
    const topupId = await approvedTopupEvent(source.id);
    const caseId = await mergeCaseFor(source.id, source.id + 1_000_000, "completed");
    await compensationWithRelease(caseId, donor.id, source.id, 900_001);
    const store = makeStore();
    const claimed = await store.claimReadyEvents(tickNowFn(), 10);
    expect(claimed.length).toBe(1);
    expect(await store.insertRecipientIfAbsent(claimed[0], source.id)).toBe("created");
    expect(
      await requireTestDb().select({ c: count() }).from(notificationRecipients).where(eq(notificationRecipients.userId, source.id))
    ).toMatchObject([{ c: 1 }]);
  });

  it("MG5: a historical compensation donor gains no recipient even without an open case", async () => {
    const user = trackUser(await createTestUser());
    const donorCaseOwner = trackUser(await createTestUser());
    await approvedTopupEvent(user.id);
    // The donor marker lives on accountMergeCompensations, independent of any
    // open case for THIS account.
    const caseId = await mergeCaseFor(donorCaseOwner.id, donorCaseOwner.id + 1_000_000, "completed");
    const t = requireTestDb();
    const digest = `digest-donor-${caseId}`;
    const compensation = await t.insert(accountMergeCompensations).values({
      historicalMergeCaseId: caseId,
      recoveryRequestId: fixtureRequestId++,
      donorUserId: user.id,
      survivorUserId: donorCaseOwner.id,
      googleIdentityId: 900_002,
      status: "completed",
      expectedSnapshotDigest: digest,
      createdByAdminId: 2,
    });
    const compensationId = Number((compensation as any)?.[0]?.insertId ?? (compensation as any)?.insertId ?? 0);
    tracked.compensationIds.push(compensationId);
    await t.insert(accountMergeCompensationReceipts).values({
      compensationId,
      historicalMergeCaseId: caseId,
      recoveryRequestId: fixtureRequestId++,
      donorUserId: user.id,
      survivorUserId: donorCaseOwner.id,
      googleIdentityId: 900_002,
      expectedSnapshotDigest: digest,
      beforeSnapshot: "{}",
      afterSnapshot: "{}",
      actionCounts: "{}",
      financialProof: "{}",
    });

    const store = makeStore();
    const claimed = await store.claimReadyEvents(tickNowFn(), 10);
    expect(claimed.length).toBe(1);
    expect(await store.insertRecipientIfAbsent(claimed[0], user.id)).toBe("ineligible");
    expect(
      await t.select({ c: count() }).from(notificationRecipients).where(eq(notificationRecipients.userId, user.id))
    ).toMatchObject([{ c: 0 }]);
  });

  it("MG6: a merge prepare committing mid-delivery is seen by the waiting write point - never a stranded recipient", async () => {
    const user = trackUser(await createTestUser());
    const target = trackUser(await createTestUser());
    const topupId = await approvedTopupEvent(user.id);
    const store = makeStore();
    const t = requireTestDb();

    const claimed = await store.claimReadyEvents(tickNowFn(), 10);
    expect(claimed.length).toBe(1);

    // A merge prepare holds the users row FOR UPDATE across its whole
    // transaction (its first statement) and commits the merge case inside it.
    // The delivery write point's users FOR SHARE waits behind that lock and
    // only then runs its merge-state assessment against the committed state.
    const prepareStarted = new Promise<void>(resolve => {
      void t.transaction(async (tx: any) => {
        await tx.execute(sql`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`);
        await tx.insert(accountMergeCases).values({
          originAccountRecoveryRequestId: fixtureRequestId++,
          sourceUserId: user.id,
          targetUserId: target.id,
          status: "in_progress",
          createdByAdminId: 2,
        });
        tracked.caseSourceUserIds.push(user.id);
        await new Promise(resolveSleep => setTimeout(resolveSleep, 1_500));
        resolve();
      });
    });
    // Give the prepare a head start so its FOR UPDATE lock is held first.
    await new Promise(resolve => setTimeout(resolve, 300));
    const decision = await store.insertRecipientIfAbsent(claimed[0], user.id);
    expect(decision).toBe("ineligible");
    await prepareStarted;
    expect(
      await t.select({ c: count() }).from(notificationRecipients).where(eq(notificationRecipients.userId, user.id))
    ).toMatchObject([{ c: 0 }]);
    expect(
      (await t.select().from(accountMergeCases).where(eq(accountMergeCases.sourceUserId, user.id)))[0].status
    ).toBe("in_progress");
  });

  it("MG7 (policy): notification rows held by the merge TARGET never block a merge", async () => {
    const source = trackUser(await createTestUser());
    const target = trackUser(await createTestUser());
    // The target holds classified notification state (a preference row);
    // the source holds none.
    await requireTestDb().insert(notificationPreferences).values({
      userId: target.id,
      kind: "order_completed",
      enabled: false,
    });
    const inventory = await db.findAccountMergeTableInventory(source.id, target.id);
    const blocking = inventory.filter(
      row => (IPE007_UNSUPPORTED_DIRECT_TABLES as readonly string[]).includes(row.table) && row.sourceCount > 0
    );
    expect(blocking).toEqual([]);
    // The inventory sees the target's notification rows - and still does not
    // block on them (only Source rows do).
    const preferenceRow = inventory.find(row => row.table === "notificationPreferences");
    expect(preferenceRow).toBeDefined();
    expect(preferenceRow!.targetCount).toBeGreaterThanOrEqual(1);
    expect(inventory.length).toBeGreaterThan(0);
  });

  it("MG8 (tick): an ineligible-only event is COMPLETED by one tick - never retried, no recipient", async () => {
    const user = trackUser(await createTestUser());
    await approvedTopupEvent(user.id);
    await mergeCaseFor(user.id, user.id + 1_000_000, "in_progress");
    const store = makeStore();
    const t = requireTestDb();

    const result = await runInAppDeliveryTick(store, tickNowFn(), TICK_LIMITS);
    expect(result.ineligible).toBe(1);
    expect(result.created).toBe(0);
    expect(result.completed).toBe(1);
    expect(result.retried).toBe(0);
    expect(result.deadLettered).toBe(0);
    expect(await t.select({ c: count() }).from(notificationRecipients).where(eq(notificationRecipients.userId, user.id)))
      .toMatchObject([{ c: 0 }]);
    const event = (await t.select().from(notificationEvents)
      .where(eq(notificationEvents.targetUserId, user.id)))[0];
    const outboxRow = (await t.select().from(notificationOutbox).where(eq(notificationOutbox.eventId, event.id)))[0];
    // state "completed" + fencedUpdate clears the lease: the claim query only
    // ever picks state "pending" rows, so this delivery cannot be retried.
    expect(outboxRow.state).toBe("completed");
    expect(outboxRow.leaseToken).toBeNull();
    // Idempotent: a follow-up tick claims nothing.
    const second = await runInAppDeliveryTick(store, tickNowFn(), TICK_LIMITS);
    expect(second.claimed).toBe(0);
  });

  it("MG9 (producer path): rejectWalletTopup refuses a guarded merge source - no status change, no event", async () => {
    const payer = trackUser(await createTestUser());
    const topup = (await db.createWalletTopup(payer.id, "50.00", `https://example.test/slips/${uniqueTestTag()}.jpg`)) as { id: number };
    tracked.topupIds.push(topup.id);
    await mergeCaseFor(payer.id, payer.id + 1_000_000, "in_progress");
    const t = requireTestDb();

    await expect(db.rejectWalletTopup(topup.id, 9001, "review rejection"))
      .rejects.toMatchObject({ code: "ACCOUNT_MERGE_SOURCE_GUARDED" });
    const topupRow = (await t.select().from(walletTopups).where(eq(walletTopups.id, topup.id)))[0];
    expect(topupRow.status).toBe("pending");
    expect(topupRow.reviewedByUserId).toBeNull();
    expect(await t.select({ c: count() }).from(notificationEvents)
      .where(eq(notificationEvents.eventKey, `notification:v1:wallet_topup_rejected:wallet_topups:${topup.id}:rejected`)))
      .toMatchObject([{ c: 0 }]);
    expect(await t.select({ c: count() }).from(topupLogs).where(eq(topupLogs.userId, payer.id)))
      .toMatchObject([{ c: 0 }]);
  });
});

describe("S6 delivery merge boundary: current-read release semantics (IPE-RELEASE-R02)", () => {
  // A historical compensation completing CONCURRENTLY with a delivery
  // assessment must be SEEN: under REPEATABLE READ a plain read would return
  // the transaction's pre-commit snapshot, the release would read as absent,
  // and the delivery would wrongly skip a notification the reviewed
  // compensation says must still reach its recipient.
  it("MG10 (current read): a historical-compensation release committing during the delivery assessment is honored - the notification is not wrongly skipped", async () => {
    const source = trackUser(await createTestUser());
    const donor = trackUser(await createTestUser());
    const caseId = await mergeCaseFor(source.id, source.id + 1_000_000, "completed");
    const t = requireTestDb();

    // A dedicated connection whose transaction snapshot predates the
    // compensation commit - exactly what a delivery transaction that started
    // earlier holds under REPEATABLE READ. The assessment below mirrors that
    // transaction.
    const options = buildTestDbConnectionOptions(
      process.env.TEST_DATABASE_URL,
      parseTestDbTransportMode(process.env.TEST_DATABASE_TRANSPORT)
    );
    const connection = await mysql.createConnection(options as any);
    try {
      await connection.beginTransaction();
      // First plain read establishes the REPEATABLE READ snapshot - BEFORE
      // the compensation exists (sequential code: the commit below cannot
      // race ahead of this read).
      const [_preRows] = await connection.query(
        "SELECT id FROM accountMergeCases WHERE sourceUserId = ?",
        [source.id]
      );
      // The compensation + receipt now commit on the pool (autocommit per
      // statement) - concurrently with this still-open transaction.
      await compensationWithRelease(caseId, donor.id, source.id, 900_100);

      // Control: a plain (snapshot) read on this connection still sees the
      // pre-commit state - proving the staleness the fix protects against.
      const [staleRows] = await connection.query(
        "SELECT id FROM accountMergeCompensations WHERE historicalMergeCaseId = ?",
        [caseId]
      );
      expect((staleRows as any[]).length).toBe(0);

      // The delivery assessment's release check is a CURRENT read (LOCK IN
      // SHARE MODE): it sees the committed compensation + receipt and honors
      // the release instead of skipping the notification.
      const snapshotDrizzle = drizzle(connection as any);
      const assessment = await db.readAccountMergeDeliveryBlock(source.id, snapshotDrizzle);
      expect(assessment.blocked).toBe(false);
    } finally {
      await connection.end();
    }
  });
});

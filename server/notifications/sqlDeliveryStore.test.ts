import { describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/mysql2";
import {
  buildNotificationClaimQuery,
  createSqlNotificationDeliveryStore,
  parseMysqlUtcTimestamp,
} from "./sqlDeliveryStore";
import type { ClaimedEvent } from "./deliveryPolicy";

const claimed: ClaimedEvent = {
  eventId: "17", eventKey: "notification:v1:order_completed:orders:3:approved",
  kind: "order_completed", leaseToken: "fenced-token", attempt: 1, audienceCursor: null,
};

function fakeDb(
  selectionRows: any[][] = [],
  writeCount = 1,
  shared: {
    /** rows for the LOCK IN SHARE MODE users re-check (IPE-RELEASE-R02). */
    mergeCases?: any[] | null;
    donorCompensations?: any[] | null;
  } = {}
) {
  const queue = [...selectionRows];
  const inserts: Array<{ table: any; values: any }> = [];
  const updates: Array<{ table: any; values: any }> = [];
  const makeQuery = () => {
    const rows = queue.shift() ?? [];
    const chain: any = {
      from: () => chain, innerJoin: () => chain, where: () => chain,
      orderBy: () => chain, limit: () => chain, for: () => chain,
      then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
    };
    return chain;
  };
  const db: any = {
    select: vi.fn(makeQuery),
    // The shared-locking revalidation reads (users/novels/wishlists) and the
    // IPE-RELEASE-R02 merge-block assessment (accountMergeCases +
    // accountMergeCompensations) run as raw parameterized SQL through
    // execute, dispatched by the table each query names.
    execute: vi.fn(async (query: unknown) => {
      const text = JSON.stringify((query as any)?.queryChunks ?? "");
      if (text.includes("FROM accountMergeCases")) return shared.mergeCases ?? [];
      if (text.includes("FROM accountMergeCompensations")) {
        // The release check JOINs the receipts table: its rows are fed
        // through the same ordered queue as the drizzle selects. The donor
        // read has no join and answers from its own fixture.
        if (text.includes("INNER JOIN")) return queue.shift() ?? [];
        return shared.donorCompensations ?? [];
      }
      if (
        text.includes("FROM users") ||
        text.includes("FROM novels") ||
        text.includes("FROM wishlists") ||
        text.includes("FROM dailyCheckins")
      ) {
        return queue.shift() ?? [];
      }
      throw Error("Unexpected raw notification query: " + text.slice(0, 120));
    }),
    insert: vi.fn((table: any) => ({
      values: async (values: any) => { inserts.push({ table, values }); return [{ insertId: 1 }]; },
    })),
    update: vi.fn((table: any) => ({
      set: (values: any) => ({
        where: async () => {
          updates.push({ table, values });
          return [{ affectedRows: writeCount }];
        },
      }),
    })),
    transaction: vi.fn(async (fn: (tx: any) => Promise<any>) => fn(db)),
  };
  return { db, inserts, updates };
}
const reader = vi.fn(async () => ({ userIds: [2], nextCursor: null }));

describe("isolated fenced SQL notification delivery adapter", () => {
  it("renders the real MySQL8 SKIP LOCKED claim with a category gate", () => {
    // .toSQL() never opens a network connection.
    const db = drizzle("mysql://invalid:invalid@localhost:3306/not_connected", { mode: "default" });
    const rendered = buildNotificationClaimQuery(db, new Date("2026-10-25T00:00:00Z"), 5,
      ["order_completed"]).toSQL();
    expect(rendered.sql.toLowerCase()).toContain("for update skip locked");
    expect(rendered.sql).toContain("`notificationOutbox`");
    expect(rendered.sql).toContain("`notificationEvents`");
    expect(rendered.sql.toLowerCase()).toContain(" in (");
    expect(rendered.params).toContain("order_completed");
  });
  it("fails closed without a database and qualified audience reader", () => {
    expect(() => createSqlNotificationDeliveryStore(null, reader)).toThrow("dependencies");
    expect(() => createSqlNotificationDeliveryStore(fakeDb().db, null as any)).toThrow("dependencies");
  });

  it("claims no events when the DB queue is empty", async () => {
    const f = fakeDb([[]]);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.claimReadyEvents(new Date(), 10)).toEqual([]);
    expect(f.updates).toHaveLength(0);
  });

  it("increments attempts and assigns a fresh fenced lease within a transaction", async () => {
    const f = fakeDb([[{
      id: BigInt("1"), eventId: BigInt("17"), eventKey: claimed.eventKey,
      kind: claimed.kind, attempt: 1, audienceCursor: "9",
    }]]);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    const result = await store.claimReadyEvents(new Date("2026-10-25T01:00:00Z"), 1);
    expect(f.db.transaction).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ eventId: "17", kind: claimed.kind, attempt: 2, audienceCursor: "9" });
    expect(result[0].leaseToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(f.updates[0].values).toMatchObject({ state: "leased", attempt: 2, leaseToken: result[0].leaseToken });
  });

  it("never delegates audience reads after the lease is lost", async () => {
    const f = fakeDb([[]]);
    const fn = vi.fn(reader);
    const store = createSqlNotificationDeliveryStore(f.db, fn);
    await expect(store.readAudience(claimed, 100)).rejects.toThrow("lease lost");
    expect(fn).not.toHaveBeenCalled();
  });

  it("delegates only under a live lease and refuses invalid limits", async () => {
    const f = fakeDb([[{ id: BigInt("1") }]]);
    const fn = vi.fn(async () => ({ userIds: [3], nextCursor: null }));
    const store = createSqlNotificationDeliveryStore(f.db, fn);
    expect(await store.readAudience(claimed, 100)).toEqual({ userIds: [3], nextCursor: null });
    expect(fn).toHaveBeenCalledWith(claimed, 100);
    await expect(store.readAudience(claimed, 101)).rejects.toThrow("bound");
  });

  it("refuses delivery to the wrong targeted account before any insertion", async () => {
    const f = fakeDb([[{ id: BigInt("1") }], [{ next: BigInt("7") }], [{ kind: claimed.kind, targetUserId: 99 }]]);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    await expect(store.insertRecipientIfAbsent(claimed, 2)).rejects.toThrow("identity mismatch");
    expect(f.inserts).toHaveLength(0);
    expect(f.updates).toHaveLength(0);
  });

  it("preserves a dismissed tombstone on replay without consuming a sequence", async () => {
    const f = fakeDb([
      [{ id: BigInt("1") }], [{ next: BigInt("7") }], [{ kind: claimed.kind, targetUserId: 2 }],
      [{ dismissedAt: new Date() }],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.insertRecipientIfAbsent(claimed, 2)).toBe("dismissed");
    expect(f.inserts).toHaveLength(0);
    expect(f.updates).toHaveLength(0);
  });

  it("inserts a new recipient with the shared global sequence under the lease", async () => {
    const f = fakeDb([
      [{ id: BigInt("1") }], [{ next: BigInt("7") }],
      [{ kind: claimed.kind, targetUserId: 2, occurredAt: new Date("2026-10-25T00:00:00Z") }], [],
      [{ id: 2, role: "user" }],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.insertRecipientIfAbsent(claimed, 2)).toBe("created");
    expect(f.inserts).toHaveLength(1);
    expect(f.inserts[0].values).toMatchObject({
      eventId: BigInt("17"), userId: 2, receivedSequence: BigInt("7"), category: "finance",
    });
    expect(f.updates[0].values).toEqual({ nextSequence: BigInt("8") });
  });

  it("R40R56: a deleted account is never inserted - CURRENT users re-check inside the transaction", async () => {
    const f = fakeDb([
      [{ id: BigInt("1") }], [{ next: BigInt("7") }],
      [{ kind: claimed.kind, targetUserId: 2, occurredAt: new Date("2026-10-25T00:00:00Z") }], [],
      [],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.insertRecipientIfAbsent(claimed, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
    expect(f.updates).toHaveLength(0);
  });

  it("R40R56: a role flip to author between paging and insertion blocks a fanout insert", async () => {
    const novel = { ...claimed, kind: "novel_published" as const };
    const f = fakeDb([
      [{ id: 1n }], [{ next: 7n }],
      [{ kind: novel.kind, targetUserId: null, occurredAt: new Date("2026-10-25T00:00:00Z") }],
      [], [{ id: 2, role: "author" }], [{ enabled: true, updatedAt: new Date("2026-10-24T00:00:00Z") }],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader, {
      catalogFanoutEnabled: true, checkinRemindersEnabled: false,
    });
    expect(await store.insertRecipientIfAbsent(novel, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
  });

  it("rechecks a committed opt-out under the sequence lock before insert", async () => {
    const f = fakeDb([
      [{ id: 1n }], [{ next: 7n }],
      [{ kind: claimed.kind, targetUserId: 2, occurredAt: new Date("2026-10-25T00:00:00Z") }],
      [], [{ id: 2, role: "user" }], [{ enabled: false, updatedAt: new Date("2026-10-25T01:00:00Z") }],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.insertRecipientIfAbsent(claimed, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
    expect(f.updates).toHaveLength(0);
  });

  it("rejects re-opt-in after the event on a delayed retry", async () => {
    const f = fakeDb([
      [{ id: 1n }], [{ next: 7n }],
      [{ kind: claimed.kind, targetUserId: 2, occurredAt: new Date("2026-10-25T00:00:00Z") }],
      [], [{ id: 2, role: "user" }], [{ enabled: true, updatedAt: new Date("2026-10-25T01:00:00Z") }],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.insertRecipientIfAbsent(claimed, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
  });

  it("allows explicit opt-in committed before the event", async () => {
    const f = fakeDb([
      [{ id: 1n }], [{ next: 7n }],
      [{ kind: claimed.kind, targetUserId: 2, occurredAt: new Date("2026-10-25T00:00:00Z") }],
      [], [{ id: 2, role: "user" }], [{ enabled: true, updatedAt: new Date("2026-10-24T23:00:00Z") }],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.insertRecipientIfAbsent(claimed, 2)).toBe("created");
    expect(f.inserts).toHaveLength(1);
  });

  it("honors default-off new-story notifications at insertion", async () => {
    const novel = { ...claimed, kind: "novel_published" as const };
    const f = fakeDb([
      [{ id: 1n }], [{ next: 7n }],
      [{ kind: novel.kind, sourceId: "5", targetUserId: null, occurredAt: new Date("2026-10-25T00:00:00Z") }],
      [], [{ id: 2, role: "user" }],
      [{ authorUserId: 99, publicationStatus: "published" }], [],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader, {
      catalogFanoutEnabled: true, checkinRemindersEnabled: false,
    });
    expect(await store.insertRecipientIfAbsent(novel, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
  });

  it("R40R56R1: a novel archived between paging and insertion blocks the fanout insert", async () => {
    const novelEvent = { ...claimed, kind: "novel_published" as const };
    const f = fakeDb([
      [{ id: 1n }], [{ next: 7n }],
      [{ kind: novelEvent.kind, sourceId: "5", targetUserId: null, occurredAt: new Date("2026-10-25T00:00:00Z") }],
      [], [{ id: 2, role: "user" }],
      [{ authorUserId: 99, publicationStatus: "archived" }], [],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader, {
      catalogFanoutEnabled: true, checkinRemindersEnabled: false,
    });
    expect(await store.insertRecipientIfAbsent(novelEvent, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
  });

  it("R40R56R1: the novel's own author never receives its fanout regardless of role", async () => {
    const novelEvent = { ...claimed, kind: "novel_published" as const };
    const f = fakeDb([
      [{ id: 1n }], [{ next: 7n }],
      [{ kind: novelEvent.kind, sourceId: "5", targetUserId: null, occurredAt: new Date("2026-10-25T00:00:00Z") }],
      [], [{ id: 2, role: "user" }],
      [{ authorUserId: 2, publicationStatus: "published" }],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader, {
      catalogFanoutEnabled: true, checkinRemindersEnabled: false,
    });
    expect(await store.insertRecipientIfAbsent(novelEvent, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
  });

  it("R40R56R1: a wishlist digest without current membership is not delivered", async () => {
    const digest = { ...claimed, kind: "wishlist_episodes_published" as const };
    const f = fakeDb([
      [{ id: 1n }], [{ next: 7n }],
      [{ kind: digest.kind, sourceId: "5_ep7_0", targetUserId: null, occurredAt: new Date("2026-10-25T00:00:00Z") }],
      [], [{ id: 2, role: "user" }],
      [{ authorUserId: 99, publicationStatus: "published" }], [],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader, {
      catalogFanoutEnabled: true, checkinRemindersEnabled: false,
    });
    expect(await store.insertRecipientIfAbsent(digest, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
  });

  it("R40R56R1: a wishlist follow committed at/after the event is never backfilled", async () => {
    const digest = { ...claimed, kind: "wishlist_episodes_published" as const };
    const eventAt = new Date("2026-10-25T00:00:00Z");
    const f = fakeDb([
      [{ id: 1n }], [{ next: 7n }],
      [{ kind: digest.kind, sourceId: "5_ep7_0", targetUserId: null, occurredAt: eventAt }],
      [], [{ id: 2, role: "user" }],
      [{ authorUserId: 99, publicationStatus: "published" }],
      [{ createdAt: new Date("2026-10-25T00:00:00Z") }],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader, {
      catalogFanoutEnabled: true, checkinRemindersEnabled: false,
    });
    expect(await store.insertRecipientIfAbsent(digest, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
  });

  it("R40R56R1: a pre-event wishlist member receives a digest insert", async () => {
    const digest = { ...claimed, kind: "wishlist_episodes_published" as const };
    const f = fakeDb([
      [{ id: 1n }], [{ next: 7n }],
      [{ kind: digest.kind, sourceId: "5_ep7_0", targetUserId: null, occurredAt: new Date("2026-10-25T00:00:00Z") }],
      [], [{ id: 2, role: "user" }],
      [{ authorUserId: 99, publicationStatus: "published" }],
      [{ createdAt: new Date("2026-10-24T00:00:00Z") }],
      [{ enabled: true, updatedAt: new Date("2026-10-24T00:00:00Z") }],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader, {
      catalogFanoutEnabled: true, checkinRemindersEnabled: false,
    });
    expect(await store.insertRecipientIfAbsent(digest, 2)).toBe("created");
    expect(f.inserts).toHaveLength(1);
  });

  it("refuses unsafe sequence numbers before recipient insertion", async () => {
    const f = fakeDb([[{ id: BigInt("1") }], [{ next: Number.MAX_SAFE_INTEGER + 1 }]]);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    await expect(store.insertRecipientIfAbsent(claimed, 2)).rejects.toThrow("Unsafe notification sequence");
    expect(f.inserts).toHaveLength(0);
  });

  it("fails closed for catalog and check-in categories unless separately enabled", async () => {
    const f = fakeDb([[{ id: BigInt("1") }]]);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    const catalog = { ...claimed, kind: "wishlist_episodes_published" as const };
    const checkin = { ...claimed, kind: "daily_checkin_reminder" as const };
    await expect(store.readAudience(catalog, 100)).rejects.toThrow("disabled");
    await expect(store.insertRecipientIfAbsent(checkin, 2)).rejects.toThrow("disabled");
    expect(f.db.select).not.toHaveBeenCalled();
    const enabledStore = createSqlNotificationDeliveryStore(f.db, reader, {
      catalogFanoutEnabled: true, checkinRemindersEnabled: true,
    });
    expect(await enabledStore.readAudience(catalog, 100)).toEqual({ userIds: [2], nextCursor: null });
  });

  it("rejects non-progressing cursor and refuses a stale write fence", async () => {
    const f = fakeDb([], 0);
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    await expect(store.checkpointAudience({ ...claimed, audienceCursor: "10" }, "9"))
      .rejects.toThrow("cursor");
    await expect(store.completeEvent(claimed)).rejects.toThrow("lease lost");
    expect(f.updates).toHaveLength(1);
  });

  it("rejects unapproved failure codes and invalid event IDs", async () => {
    const f = fakeDb();
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    await expect(store.scheduleRetry(claimed, new Date(), "private SQL error"))
      .rejects.toThrow("retry");
    await expect(store.deadLetter({ ...claimed, eventId: "1 OR 1=1" }, "DELIVERY_ERROR"))
      .rejects.toThrow("event ID");
    expect(f.updates).toHaveLength(0);
  });

  // IPE-RELEASE-R02: the delivery runtime must not create recipient rows for
  // accounts whose notification life is closed (active merge source,
  // completed merge without a valid historical-compensation release,
  // historical compensation donor). "ineligible" completes the delivery -
  // never a permanent retry loop.
  it("IPE-RELEASE-R02: an active merge source is never inserted - reported ineligible", async () => {
    const f = fakeDb([
      [{ id: BigInt("1") }], [{ next: BigInt("7") }],
      [{ kind: claimed.kind, targetUserId: 2, occurredAt: new Date("2026-10-25T00:00:00Z") }], [],
      [{ id: 2, role: "user" }],
    ], 1, { mergeCases: [[{ id: 9, status: "in_progress" }]] });
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.insertRecipientIfAbsent(claimed, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
    expect(f.updates).toHaveLength(0);
  });

  it("IPE-RELEASE-R02: a completed merge without a compensation release is never inserted", async () => {
    const f = fakeDb([
      [{ id: BigInt("1") }], [{ next: BigInt("7") }],
      [{ kind: claimed.kind, targetUserId: 2, occurredAt: new Date("2026-10-25T00:00:00Z") }], [],
      [{ id: 2, role: "user" }],
    ], 1, { mergeCases: [[{ id: 9, status: "completed" }]] });
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.insertRecipientIfAbsent(claimed, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
  });

  it("IPE-RELEASE-R02: a historical compensation donor is never inserted", async () => {
    const f = fakeDb([
      [{ id: BigInt("1") }], [{ next: BigInt("7") }],
      [{ kind: claimed.kind, targetUserId: 2, occurredAt: new Date("2026-10-25T00:00:00Z") }], [],
      [{ id: 2, role: "user" }],
    ], 1, { donorCompensations: [[{ id: 3, historicalMergeCaseId: 2, status: "completed" }]] });
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.insertRecipientIfAbsent(claimed, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
  });

  it("IPE-RELEASE-R02: a cancelled merge does not block delivery", async () => {
    const f = fakeDb([
      [{ id: BigInt("1") }], [{ next: BigInt("7") }],
      [{ kind: claimed.kind, targetUserId: 2, occurredAt: new Date("2026-10-25T00:00:00Z") }], [],
      [{ id: 2, role: "user" }],
    ], 1, { mergeCases: [[{ id: 9, status: "cancelled" }]] });
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.insertRecipientIfAbsent(claimed, 2)).toBe("created");
    expect(f.inserts).toHaveLength(1);
  });

  it("IPE-RELEASE-R02: a completed merge WITH a valid compensation release still delivers", async () => {
    const f = fakeDb([
      [{ id: BigInt("1") }], [{ next: BigInt("7") }],
      [{ kind: claimed.kind, targetUserId: 2, occurredAt: new Date("2026-10-25T00:00:00Z") }], [],
      [{ id: 2, role: "user" }],
      [{ compensationId: 1, historicalMergeCaseId: 9, receiptHistoricalMergeCaseId: 9,
         recoveryRequestId: 4, receiptRecoveryRequestId: 4, survivorUserId: 2,
         receiptSurvivorUserId: 2, donorUserId: 3, receiptDonorUserId: 3,
         googleIdentityId: 8, receiptGoogleIdentityId: 8,
         expectedSnapshotDigest: "digest", receiptExpectedSnapshotDigest: "digest" }],
      [{ enabled: true, updatedAt: new Date("2026-10-24T00:00:00Z") }],
    ], 1, { mergeCases: [[{ id: 9, status: "completed" }]] });
    const store = createSqlNotificationDeliveryStore(f.db, reader);
    expect(await store.insertRecipientIfAbsent(claimed, 2)).toBe("created");
    expect(f.inserts).toHaveLength(1);
  });

  it("IPE-NOTIFICATION-R01: daily_checkin_reminder suppresses delivery if the user already checked in today", async () => {
    const checkinClaimed: ClaimedEvent = {
      ...claimed,
      kind: "daily_checkin_reminder",
      eventKey: "notification:v1:daily_checkin_reminder:checkin_campaign:default:2_20261025",
    };
    const f = fakeDb([
      [{ id: BigInt("1") }],
      [{ next: BigInt("7") }],
      [{ kind: "daily_checkin_reminder", sourceId: "default", targetUserId: 2, occurredAt: new Date("2026-10-25T03:00:00Z") }],
      [],
      [{ id: 2, role: "user" }],
      [{ id: 99 }], // dailyCheckins row exists for today -> already checked in
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader, {
      catalogFanoutEnabled: false,
      checkinRemindersEnabled: true,
    });
    expect(await store.insertRecipientIfAbsent(checkinClaimed, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
    expect(f.updates).toHaveLength(0);
  });

  it("IPE-NOTIFICATION-R01: daily_checkin_reminder delivers when opted-in user has not checked in today", async () => {
    const checkinClaimed: ClaimedEvent = {
      ...claimed,
      kind: "daily_checkin_reminder",
      eventKey: "notification:v1:daily_checkin_reminder:checkin_campaign:default:2_20261025",
    };
    const f = fakeDb([
      [{ id: BigInt("1") }],
      [{ next: BigInt("7") }],
      [{ kind: "daily_checkin_reminder", sourceId: "default", targetUserId: 2, occurredAt: new Date("2026-10-25T03:00:00Z") }],
      [],
      [{ id: 2, role: "user" }],
      [], // dailyCheckins row absent -> eligible to remind
      [{ enabled: true, updatedAt: new Date("2026-10-24T00:00:00Z") }],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader, {
      catalogFanoutEnabled: false,
      checkinRemindersEnabled: true,
    });
    expect(await store.insertRecipientIfAbsent(checkinClaimed, 2)).toBe("created");
    expect(f.inserts).toHaveLength(1);
    expect(f.inserts[0].values).toMatchObject({ userId: 2, category: "engagement" });
  });

  it("IPE-NOTIFICATION-R01: raw MySQL naive UTC wishlist timestamp never shifts into local timezone", async () => {
    expect(parseMysqlUtcTimestamp("2026-10-25 00:01:00").toISOString()).toBe("2026-10-25T00:01:00.000Z");
    const wishlistClaimed: ClaimedEvent = {
      ...claimed,
      kind: "wishlist_episodes_published",
      eventKey: "notification:v1:wishlist_episodes_published:novel_publish_batches:42_ep7_0:first_public",
    };
    const f = fakeDb([
      [{ id: BigInt("1") }],
      [{ next: BigInt("7") }],
      [{
        kind: "wishlist_episodes_published",
        sourceId: "42_ep7_0",
        targetUserId: null,
        occurredAt: new Date("2026-10-25T00:00:00Z"),
      }],
      [],
      [{ id: 2, role: "user" }],
      [{ authorUserId: 99, publicationStatus: "published" }],
      // Raw mysql2 naive UTC string 60s AFTER occurredAt: must be rejected as late follow in ANY host TZ.
      [{ createdAt: "2026-10-25 00:01:00" }],
    ]);
    const store = createSqlNotificationDeliveryStore(f.db, reader, {
      catalogFanoutEnabled: true,
      checkinRemindersEnabled: false,
    });
    expect(await store.insertRecipientIfAbsent(wishlistClaimed, 2)).toBe("ineligible");
    expect(f.inserts).toHaveLength(0);
  });
});

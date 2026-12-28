import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";

// IPE-PLUGIN-002C-R1 - the Transactional Mutation Guard of
// catalog.episode.update_draft, through the real plugin MCP surface against a
// real database (the suite runs on MySQL 8.0, MySQL 8.4 and MariaDB 11.4):
//
//   1. negative tests - an episode that a purchase, an order, a cart, an
//      upgrade credit, a gift, a package, a legacy file, a reader or the
//      editorial flow has touched is refused by its own code, whatever
//      revision the caller holds and for an administrator too;
//   2. a refused write moves nothing and records nothing, so the corrected
//      call with the same key is a first write;
//   3. race tests - a purchase, a gift or a publish that is COMMITTING while
//      the write runs: the write waits for its lock, then refuses;
//   4. every refusal is audited by tool and code only.
//
// IPE-PLUGIN-002C-R2 adds:
//
//   5. an episode that predates the never-published marker (untracked) is
//      refused although nothing in the database names it - the absence of a
//      trace is no proof - with the caller's CURRENT revision, for an
//      administrator too;
//   6. a publish run that names the episode and has no editorial stage
//      refuses it, whatever the item's status; a run that is COMMITTING
//      while the write runs makes the write wait, then refuse - and a run
//      that is rolled back leaves the write through;
//   7. the index the guard's locking read of the publish items needs really
//      exists on this engine, and the engine's plan for the read uses it.
//
// The evidence rows are written directly into the reader's tables (no
// application path sells an unpublished episode). Nothing here changes real
// data: every row is synthetic and is removed.

const envSetup = vi.hoisted(() => {
  process.env.PLUGIN_FOUNDATION_ENABLED = "true";
  if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "plugin-002c-r1-guard-integration-secret-0123456789abcdef";
  if (!process.env.VITE_APP_ID) process.env.VITE_APP_ID = "ipenovel-plugin-002c-r1-guard-integration-app";
});
void envSetup;

import {
  adminGiftEntitlements,
  cartItems,
  episodes,
  episodePurchases,
  novels,
  orderItems,
  packageChapterMappings,
  packageUpgradeCreditItems,
  pluginAuditLogs,
  pluginCatalogWriteRequests,
  pluginOAuthAuthorizations,
  pluginOAuthClients,
  purchases,
  readingProgress,
  workspaceEditorialEpisodeStages,
  workspacePublishItems,
  workspacePublishRuns,
} from "../../drizzle/schema";
import { getTestDb } from "../test-helpers/testDb";
// The website's own episode write path, to publish and unpublish a row the way the admin routes do.
import * as db from "../db";
import { createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import { createPluginMcpHarness } from "../test-helpers/pluginMcpHarness";

const ALL_SCOPES =
  "identity:read workspace:read novel:read pack:read chapter:read draft:read draft:write checker:read checker:run story:read story:write review:read review:write " +
  "catalog:read episode:read episode_content:read " +
  "catalog:write episode:write";

const UPDATE_TOOL = "catalog.episode.update_draft";
const REFUSED_TITLE = "ต้องไม่ถูกเขียน";
/** Parents of evidence rows that no fixture creates (orders, carts, upgrades, editorial work items). */
const PARENT = 2_000_000_001;
/** A revision that cannot be the current one. */
const WRONG_REVISION = "0".repeat(64);

const tag = uniqueTestTag("c002cg");
const harness = createPluginMcpHarness();
const { callTool, consent, ok } = harness;

const createdUserIds: number[] = [];
const createdNovelIds: number[] = [];
let keyCounter = 0;
const key = (purpose: string) => `002cg-${purpose}-${tag}-${(keyCounter += 1)}`;

function insertId(result: unknown): number {
  const header = Array.isArray(result) ? (result[0] as { insertId?: number }) : (result as { insertId?: number });
  return Number(header?.insertId);
}

type Fixture = {
  admin: TestUserFixture;
  authorA: TestUserFixture;
  /** The reader every entitlement row is written for. */
  buyer: TestUserFixture;
  draftA: number;
  grantAdmin: string;
  grantAuthorA: string;
};

let f: Fixture;
let fingerprintBefore = "";

/** The read-only proof over every entitlement and financial table (whole tables, by the engine's own row checksum). */
async function entitlementFingerprint(): Promise<string> {
  const parts: string[] = [];
  for (const table of [
    "episodePurchases",
    "purchases",
    "orders",
    "orderItems",
    "payments",
    "walletAccounts",
    "walletTransactions",
    "packageUpgrades",
    "packageUpgradeCreditItems",
    "adminGiftEntitlements",
  ]) {
    const res: unknown = await getTestDb().execute(sql.raw(`CHECKSUM TABLE \`${table}\``));
    const rows = (Array.isArray(res) ? res[0] : res) as Array<Record<string, unknown>>;
    parts.push(`${table}:${rows.map(row => `${row.Checksum}`).join(",")}`);
  }
  return createHash("sha256").update(parts.join("\n"), "utf8").digest("hex");
}

async function insertNovel(owner: TestUserFixture, label: string): Promise<number> {
  const id = insertId(
    await getTestDb().insert(novels).values({
      title: `นิยาย ${label} ${tag}`,
      slug: `c002cg-${label}-${tag}`,
      author: `ผู้แต่ง ${label}`,
      authorUserId: owner.id,
      description: `เรื่องย่อ ${label} ${tag}`,
      publicationStatus: "archived",
      storyStatus: "ongoing",
    })
  );
  createdNovelIds.push(id);
  return id;
}

/**
 * A plain never-published draft of the author's novel, born the way the
 * application births a draft since R2: TRACKED (episodes.draftProvenance), so
 * its NULL marker is a proof. An episode that predates the marker is the
 * "untracked" scenario below.
 */
async function insertDraftEpisode(novelId: number, episodeNumber: string): Promise<number> {
  return insertId(
    await getTestDb().insert(episodes).values({
      novelId,
      episodeNumber,
      title: `ตอน ${episodeNumber} ${tag}`,
      saleMode: "chapter",
      isPublished: false,
      firstPublishedAt: null,
      publishedAt: null,
      draftProvenance: "tracked",
      price: "0.00",
      isFree: true,
      content: null,
    })
  );
}

const createdRunIds: number[] = [];

/**
 * IPE-PLUGIN-002C-R2 - a Writer Studio publish run that names the episode and
 * has NO editorial stage: the shape of a legacy run. The run's own parents (a
 * destination, a snapshot) are left out the way the stage's are above; the
 * item itself is a fully valid row, its run and its episode both existing.
 * Returns the run's id.
 */
async function insertLegacyPublishRunItem(episodeId: number, status: "pending" | "publishing" | "published" | "failed" | "skipped"): Promise<number> {
  return getTestDb().transaction(async (tx: any) => {
    await tx.execute(sql.raw("SET FOREIGN_KEY_CHECKS = 0"));
    let runId = 0;
    try {
      runId = insertId(
        await tx.insert(workspacePublishRuns).values({
          destinationId: PARENT,
          snapshotId: PARENT,
          status: "ready",
          idempotencyKey: `legacy-run-${tag}-${episodeId}-${status}`,
        })
      );
    } finally {
      await tx.execute(sql.raw("SET FOREIGN_KEY_CHECKS = 1"));
    }
    await tx.insert(workspacePublishItems).values({
      runId,
      // Not an editorial item key: this run never had a stage.
      itemKey: `legacy-chapter-${episodeId}`,
      episodeId,
      sourceSha256: "f".repeat(64),
      status,
    });
    createdRunIds.push(runId);
    return runId;
  });
}

async function removePublishRun(runId: number) {
  const database = getTestDb();
  await database.delete(workspacePublishItems).where(eq(workspacePublishItems.runId, runId));
  await database.delete(workspacePublishRuns).where(eq(workspacePublishRuns.id, runId));
}

async function removePublishRunsNaming(episodeId: number) {
  const database = getTestDb();
  const items = await database
    .select({ runId: workspacePublishItems.runId })
    .from(workspacePublishItems)
    .where(eq(workspacePublishItems.episodeId, episodeId));
  for (const item of items) await removePublishRun(item.runId);
}

/** The publish-run items an episode is named by, and the stage rows it has. */
async function runItemsOf(episodeId: number) {
  return getTestDb().select({ id: workspacePublishItems.id }).from(workspacePublishItems).where(eq(workspacePublishItems.episodeId, episodeId));
}

async function stageRowsOf(episodeId: number) {
  return getTestDb()
    .select({ id: workspaceEditorialEpisodeStages.id })
    .from(workspaceEditorialEpisodeStages)
    .where(eq(workspaceEditorialEpisodeStages.episodeId, episodeId));
}

async function episodeRow(episodeId: number) {
  const rows = await getTestDb().select().from(episodes).where(eq(episodes.id, episodeId)).limit(1);
  if (!rows[0]) throw new Error(`episode ${episodeId} is missing`);
  return rows[0];
}

async function ledgerRowsOf(actorUserId: number, idempotencyKey: string) {
  return getTestDb()
    .select({ id: pluginCatalogWriteRequests.id })
    .from(pluginCatalogWriteRequests)
    .where(and(eq(pluginCatalogWriteRequests.actorUserId, actorUserId), eq(pluginCatalogWriteRequests.idempotencyKey, idempotencyKey)));
}

/** The revision catalog.episode.get reports for one episode. */
async function episodeRevision(accessToken: string, novelId: number, episodeId: number): Promise<string> {
  const detail = await ok(accessToken, "catalog.episode.get", { novelId, episodeId });
  return String(detail.editorRevision);
}

const database = () => getTestDb();

/** Fixture episodes by role; the number each was inserted with, restored after a row-level scenario. */
const ids: Record<string, number> = {};
const numbers: Record<number, string> = {};

// ---------------------------------------------------------------------------
// 1. what makes an episode off limits
// ---------------------------------------------------------------------------

type Scenario = { name: string; code: string; plant: (episodeId: number) => Promise<void>; clear: (episodeId: number) => Promise<void> };

const SCENARIOS: Scenario[] = [
  {
    name: "a wallet purchase names the episode",
    code: "EPISODE_PURCHASED",
    plant: async id => {
      await database().insert(episodePurchases).values({ userId: f.buyer.id, novelId: f.draftA, episodeId: id, pricePaid: "5.00" });
    },
    clear: async id => {
      await database().delete(episodePurchases).where(eq(episodePurchases.episodeId, id));
    },
  },
  {
    name: "a paid order names the episode",
    code: "EPISODE_PURCHASED",
    plant: async id => {
      await database().insert(purchases).values({ userId: f.buyer.id, novelId: f.draftA, episodeId: id, orderId: PARENT });
    },
    clear: async id => {
      await database().delete(purchases).where(eq(purchases.episodeId, id));
    },
  },
  {
    name: "an order line names the episode, paid or not",
    code: "EPISODE_PURCHASED",
    plant: async id => {
      await database().insert(orderItems).values({ orderId: PARENT, novelId: f.draftA, episodeId: id, unitPrice: "5.00", finalPrice: "5.00" });
    },
    clear: async id => {
      await database().delete(orderItems).where(eq(orderItems.episodeId, id));
    },
  },
  {
    name: "a reader's cart holds the episode",
    code: "EPISODE_PURCHASED",
    plant: async id => {
      await database().insert(cartItems).values({ cartId: PARENT, novelId: f.draftA, episodeId: id, price: "5.00" });
    },
    clear: async id => {
      await database().delete(cartItems).where(eq(cartItems.episodeId, id));
    },
  },
  {
    name: "a package-upgrade credit was applied to the episode",
    code: "EPISODE_PURCHASED",
    plant: async id => {
      await database().insert(packageUpgradeCreditItems).values({
        upgradeId: PARENT,
        userId: f.buyer.id,
        novelId: f.draftA,
        chapterEpisodeId: id,
        source: "wallet_purchase",
        sourceRefId: PARENT,
        pricePaidSnapshot: "5.00",
        creditApplied: "5.00",
      });
    },
    clear: async id => {
      await database().delete(packageUpgradeCreditItems).where(eq(packageUpgradeCreditItems.chapterEpisodeId, id));
    },
  },
  {
    name: "an administrator granted the episode to a reader",
    code: "EPISODE_ENTITLED",
    plant: async id => {
      await database().insert(adminGiftEntitlements).values({
        userId: f.buyer.id,
        novelId: f.draftA,
        episodeId: id,
        actorAdminId: f.admin.id,
        reason: `IPE-PLUGIN-002C-R1 fixture ${tag}`,
        idempotencyKey: `gift-${tag}-${id}`,
      });
    },
    clear: async id => {
      await database().delete(adminGiftEntitlements).where(eq(adminGiftEntitlements.episodeId, id));
    },
  },
  {
    name: "the episode is mapped as a chapter of a package",
    code: "EPISODE_PACKAGE",
    plant: async id => {
      await database().insert(packageChapterMappings).values({ novelId: f.draftA, packageEpisodeId: ids.package!, chapterEpisodeId: id });
    },
    clear: async id => {
      await database().delete(packageChapterMappings).where(eq(packageChapterMappings.chapterEpisodeId, id));
    },
  },
  {
    name: "the episode is mapped as a package",
    code: "EPISODE_PACKAGE",
    plant: async id => {
      await database().insert(packageChapterMappings).values({ novelId: f.draftA, packageEpisodeId: id, chapterEpisodeId: ids.chapter! });
    },
    clear: async id => {
      await database().delete(packageChapterMappings).where(eq(packageChapterMappings.packageEpisodeId, id));
    },
  },
  {
    name: "the episode is a package by its column",
    code: "EPISODE_PACKAGE",
    plant: async id => {
      await database().update(episodes).set({ saleMode: "package" }).where(eq(episodes.id, id));
    },
    clear: async id => {
      await database().update(episodes).set({ saleMode: "chapter" }).where(eq(episodes.id, id));
    },
  },
  {
    name: "the episode is a package by its legacy range number",
    code: "EPISODE_PACKAGE",
    plant: async id => {
      await database().update(episodes).set({ episodeNumber: "436 - 508" }).where(eq(episodes.id, id));
    },
    clear: async id => {
      await database().update(episodes).set({ episodeNumber: numbers[id]! }).where(eq(episodes.id, id));
    },
  },
  {
    name: "the episode carries a legacy file",
    code: "EPISODE_LEGACY_FILE",
    plant: async id => {
      await database().update(episodes).set({ fileUrl: "https://legacy.example.test/episode.pdf" }).where(eq(episodes.id, id));
    },
    clear: async id => {
      await database().update(episodes).set({ fileUrl: null }).where(eq(episodes.id, id));
    },
  },
  {
    name: "the episode carries only a legacy file size",
    code: "EPISODE_LEGACY_FILE",
    plant: async id => {
      await database().update(episodes).set({ fileSize: 12345 }).where(eq(episodes.id, id));
    },
    clear: async id => {
      await database().update(episodes).set({ fileSize: null }).where(eq(episodes.id, id));
    },
  },
  {
    name: "a reader's progress names the episode",
    code: "EPISODE_NOT_DRAFT",
    plant: async id => {
      await database().insert(readingProgress).values({ userId: f.buyer.id, novelId: f.draftA, episodeId: id });
    },
    clear: async id => {
      await database().delete(readingProgress).where(eq(readingProgress.episodeId, id));
    },
  },
  {
    name: "the episode is staged in Writer Studio",
    code: "EPISODE_IN_EDITORIAL_FLOW",
    plant: async id => {
      // A stage names a work item, an approval and a draft that a full Writer Studio fixture would create; the
      // guard reads only its episode id. The check is off on this one connection and back on before it is released.
      await database().transaction(async (tx: any) => {
        await tx.execute(sql.raw("SET FOREIGN_KEY_CHECKS = 0"));
        try {
          await tx.insert(workspaceEditorialEpisodeStages).values({
            workItemId: PARENT,
            approvalId: PARENT,
            draftId: PARENT,
            stagedDraftSha256: "a".repeat(64),
            qcEvidenceSha256: "b".repeat(64),
            episodeId: id,
            novelId: f.draftA,
            episodeNumber: numbers[id]!,
            episodeTitle: `ตอน ${tag}`,
            contentSha256: "c".repeat(64),
            episodeStateSha256: "d".repeat(64),
            payloadSha256: "e".repeat(64),
            idempotencyKey: `stage-${tag}-${id}`,
            stagedByUserId: f.authorA.id,
          });
        } finally {
          await tx.execute(sql.raw("SET FOREIGN_KEY_CHECKS = 1"));
        }
      });
    },
    clear: async id => {
      await database().delete(workspaceEditorialEpisodeStages).where(eq(workspaceEditorialEpisodeStages.episodeId, id));
    },
  },
  // ---- IPE-PLUGIN-002C-R2: the two gaps R1 left ----
  {
    name: "the episode predates the never-published marker, so nothing can prove it was never published",
    code: "EPISODE_NOT_DRAFT",
    plant: async id => {
      await database().update(episodes).set({ draftProvenance: "untracked" }).where(eq(episodes.id, id));
    },
    clear: async id => {
      await database().update(episodes).set({ draftProvenance: "tracked" }).where(eq(episodes.id, id));
    },
  },
  {
    name: "a Writer Studio publish run names the episode and it has no editorial stage (a pending item)",
    code: "EPISODE_IN_EDITORIAL_FLOW",
    plant: async id => {
      await insertLegacyPublishRunItem(id, "pending");
    },
    clear: async id => {
      await removePublishRunsNaming(id);
    },
  },
  {
    name: "a Writer Studio publish run names the episode and it has no editorial stage (a failed item)",
    code: "EPISODE_IN_EDITORIAL_FLOW",
    plant: async id => {
      await insertLegacyPublishRunItem(id, "failed");
    },
    clear: async id => {
      await removePublishRunsNaming(id);
    },
  },
];

/** Episodes of the publication, provenance and race tests. */
const OTHER_EPISODES = [
  "formerlyPublishedDated",
  "formerlyPublishedUndated",
  "publishedNow",
  "legacyDraft",
  "publishRunStatuses",
  "publishRunPlan",
  "raceWalletPurchase",
  "raceOrderPurchase",
  "raceAdminGift",
  "racePublish",
  "racePublishRunCommit",
  "racePublishRunRollback",
];

/** Every [tool, code] this file expects the audit trail to hold for its refusals. */
const expectedAudit: Array<[string, string]> = [];

beforeAll(async () => {
  await harness.start();

  const admin = await createTestUser({ role: "admin", name: `002C-R1 guard admin ${tag}` });
  const authorA = await createTestUser({ role: "author", name: `002C-R1 guard author ${tag}` });
  const buyer = await createTestUser({ role: "user", name: `002C-R1 guard buyer ${tag}` });
  createdUserIds.push(admin.id, authorA.id, buyer.id);

  const grantOf = async (user: TestUserFixture) =>
    (await consent(user, await harness.createTestPluginClient(ALL_SCOPES), ALL_SCOPES, "approve", "002C")).accessToken;

  f = {
    admin,
    authorA,
    buyer,
    draftA: await insertNovel(authorA, "draft-a"),
    grantAdmin: await grantOf(admin),
    grantAuthorA: await grantOf(authorA),
  };

  const insert = async (name: string, number: string) => {
    const episodeId = await insertDraftEpisode(f.draftA, number);
    ids[name] = episodeId;
    numbers[episodeId] = number;
  };
  await insert("package", "300");
  await insert("chapter", "301");
  let number = 320;
  for (const scenario of SCENARIOS) {
    await insert(scenario.name, String(number));
    number += 1;
  }
  for (const name of OTHER_EPISODES) {
    await insert(name, String(number));
    number += 1;
  }
  fingerprintBefore = await entitlementFingerprint();
}, 60_000);

afterAll(async () => {
  const connection = getTestDb();
  if (f) {
    await connection.delete(pluginAuditLogs).where(inArray(pluginAuditLogs.clientId, harness.clientIds));
    await connection.delete(pluginCatalogWriteRequests).where(inArray(pluginCatalogWriteRequests.actorUserId, createdUserIds));
    await connection.delete(pluginOAuthAuthorizations).where(inArray(pluginOAuthAuthorizations.clientId, harness.clientIds));
    await connection.delete(pluginOAuthClients).where(inArray(pluginOAuthClients.clientId, harness.clientIds));
    // The runs come out first: their items reference them, and an item's episode reference is set null on delete.
    if (createdRunIds.length > 0) {
      await connection.delete(workspacePublishRuns).where(inArray(workspacePublishRuns.id, createdRunIds));
    }
    const ownEpisodes = await connection.select({ id: episodes.id }).from(episodes).where(inArray(episodes.novelId, createdNovelIds));
    await deleteFixtures({ episodeIds: ownEpisodes.map(row => row.id), novelIds: createdNovelIds, userIds: createdUserIds });
  }
  await harness.stop();
});

/** Asserts a refused update: the in-band code, an unchanged row, no ledger row - and remembers the audit it must produce. */
async function expectRefused(token: string, episodeId: number, code: string, idempotencyKey: string, guarded: Awaited<ReturnType<typeof episodeRow>>) {
  const read = await callTool(token, UPDATE_TOOL, { episodeId, expectedRevision: WRONG_REVISION, title: `${REFUSED_TITLE} ${tag}`, idempotencyKey });
  expect([read.errorCode, read.marker, read.result]).toEqual([null, "CONFLICT", { code }]);
  expect(await episodeRow(episodeId)).toEqual(guarded);
  expect(await ledgerRowsOf(f.authorA.id, idempotencyKey)).toHaveLength(0);
  expect(await ledgerRowsOf(f.admin.id, idempotencyKey)).toHaveLength(0);
  expectedAudit.push([UPDATE_TOOL, code]);
}

// Each scenario is a reason to refuse: the fourteen of R1 and, since R2, an episode that predates the
// never-published marker and a publish run that has no editorial stage (the last three).
describe.each(SCENARIOS)("mutation guard (R1, R2): $name", scenario => {
  it(`is refused as ${scenario.code}, whatever the revision and for an administrator too; nothing moves, nothing is recorded, and the corrected call is a first write`, async () => {
    const episodeId = ids[scenario.name]!;
    await scenario.plant(episodeId);
    try {
      const guarded = await episodeRow(episodeId);
      await expectRefused(f.grantAuthorA, episodeId, scenario.code, key("guard-author"), guarded);
      await expectRefused(f.grantAdmin, episodeId, scenario.code, key("guard-admin"), guarded);
    } finally {
      await scenario.clear(episodeId);
    }

    // With the evidence gone the episode is a plain draft again: the refusal was that evidence and only that.
    const idempotencyKey = key("after");
    const applied = await ok(f.grantAuthorA, UPDATE_TOOL, {
      episodeId,
      expectedRevision: await episodeRevision(f.grantAuthorA, f.draftA, episodeId),
      title: `แก้ได้เมื่อหลักฐานหาย ${tag}`,
      idempotencyKey,
    });
    expect(applied).toMatchObject({ episodeId, replayed: false });
    expect(await ledgerRowsOf(f.authorA.id, idempotencyKey)).toHaveLength(1);
  }, 30_000);
});

describe("R1 mutation guard: an episode that is published, or was published at some point", () => {
  const publishThenUnpublish = async (episodeId: number, unpublish: Parameters<typeof db.updateEpisode>[1]) => {
    await db.updateEpisode(episodeId, { isPublished: true, content: "เนื้อหาเว็บ" });
    await db.updateEpisode(episodeId, unpublish);
  };
  const refuseWithTheCurrentRevision = async (episodeId: number, token: string) => {
    const guarded = await episodeRow(episodeId);
    const read = await callTool(token, UPDATE_TOOL, {
      episodeId,
      expectedRevision: await episodeRevision(token, f.draftA, episodeId),
      title: `${REFUSED_TITLE} ${tag}`,
      idempotencyKey: key("published"),
    });
    expect([read.errorCode, read.marker, read.result]).toEqual([null, "CONFLICT", { code: "EPISODE_NOT_DRAFT" }]);
    expect(await episodeRow(episodeId)).toEqual(guarded);
    expectedAudit.push([UPDATE_TOOL, "EPISODE_NOT_DRAFT"]);
  };

  it("published, then set back to draft with its date kept, is refused as EPISODE_NOT_DRAFT", async () => {
    await publishThenUnpublish(ids.formerlyPublishedDated!, { isPublished: false });
    await refuseWithTheCurrentRevision(ids.formerlyPublishedDated!, f.grantAuthorA);
  }, 30_000);

  it("published, then set back to draft with its date cleared too - the marker outlives both", async () => {
    const episodeId = ids.formerlyPublishedUndated!;
    await publishThenUnpublish(episodeId, { isPublished: false, publishedAt: null });
    const row = await episodeRow(episodeId);
    // The flag and the date both say "draft": only the marker remembers.
    expect([false, 0]).toContain(row.isPublished);
    expect(row.publishedAt).toBeNull();
    expect(row.firstPublishedAt).not.toBeNull();
    await refuseWithTheCurrentRevision(episodeId, f.grantAuthorA);
  }, 30_000);

  it("published now is refused for the author and for an administrator", async () => {
    const episodeId = ids.publishedNow!;
    await db.updateEpisode(episodeId, { isPublished: true, content: "เนื้อหาเว็บ" });
    await refuseWithTheCurrentRevision(episodeId, f.grantAuthorA);
    await refuseWithTheCurrentRevision(episodeId, f.grantAdmin);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 1b. IPE-PLUGIN-002C-R2 - draft provenance, and the publish run
// ---------------------------------------------------------------------------

describe("R2 draft provenance: an episode that predates the never-published marker", () => {
  it("is refused with the caller's CURRENT revision although nothing in the database names it - for the author and for an administrator", async () => {
    const episodeId = ids.legacyDraft!;
    await database().update(episodes).set({ draftProvenance: "untracked" }).where(eq(episodes.id, episodeId));
    const before = await episodeRow(episodeId);
    // The row looks like the plainest draft there is. That look is not a proof.
    expect([false, 0]).toContain(before.isPublished);
    expect(before).toMatchObject({ publishedAt: null, firstPublishedAt: null, draftProvenance: "untracked", saleMode: "chapter", fileUrl: null });
    for (const token of [f.grantAuthorA, f.grantAdmin]) {
      const idempotencyKey = key("legacy");
      const read = await callTool(token, UPDATE_TOOL, {
        episodeId,
        expectedRevision: await episodeRevision(token, f.draftA, episodeId),
        title: `${REFUSED_TITLE} ${tag}`,
        idempotencyKey,
      });
      expect([read.errorCode, read.marker, read.result]).toEqual([null, "CONFLICT", { code: "EPISODE_NOT_DRAFT" }]);
      expect(await episodeRow(episodeId)).toEqual(before);
      expect(await ledgerRowsOf(f.authorA.id, idempotencyKey)).toHaveLength(0);
      expect(await ledgerRowsOf(f.admin.id, idempotencyKey)).toHaveLength(0);
      expectedAudit.push([UPDATE_TOOL, "EPISODE_NOT_DRAFT"]);
    }
  }, 30_000);

  it("stays refused with no evidence row to remove: the refusal is the row's own, not something planted next to it", async () => {
    const episodeId = ids.legacyDraft!;
    // Nothing of the reader's names it, on the two tables R2 added to that set.
    expect(await runItemsOf(episodeId)).toHaveLength(0);
    expect(await stageRowsOf(episodeId)).toHaveLength(0);
    const read = await callTool(f.grantAuthorA, UPDATE_TOOL, {
      episodeId,
      expectedRevision: await episodeRevision(f.grantAuthorA, f.draftA, episodeId),
      content: `${REFUSED_TITLE} ${tag}`,
      idempotencyKey: key("legacy-again"),
    });
    expect(read.result).toEqual({ code: "EPISODE_NOT_DRAFT" });
    expectedAudit.push([UPDATE_TOOL, "EPISODE_NOT_DRAFT"]);
  }, 30_000);

  it("is still the website's to edit, and no update of the website's write path can vouch for it", async () => {
    const episodeId = ids.legacyDraft!;
    // The restriction is the plugin's: the website's own write path edits the row as it always did.
    await db.updateEpisode(episodeId, { content: "เนื้อหาที่เว็บแก้ได้" });
    expect((await episodeRow(episodeId)).content).toBe("เนื้อหาที่เว็บแก้ได้");
    // Provenance is decided at birth. An update that carries the column is not an update of it.
    await db.updateEpisode(episodeId, { draftProvenance: "tracked", title: "ชื่อที่เว็บแก้" } as never);
    expect(await episodeRow(episodeId)).toMatchObject({ draftProvenance: "untracked", title: "ชื่อที่เว็บแก้", content: "เนื้อหาที่เว็บแก้ได้" });
    await db.updateEpisode(episodeId, { content: null, title: `ตอน ${numbers[episodeId]} ${tag}` });
  }, 30_000);
});

describe("R2 publish run: a legacy run that has no editorial stage", () => {
  it("every item status refuses the episode - published, publishing, pending, failed or skipped - and the item alone is what refuses", async () => {
    const episodeId = ids.publishRunStatuses!;
    const revision = await episodeRevision(f.grantAuthorA, f.draftA, episodeId);
    const before = await episodeRow(episodeId);
    const statuses: Array<"published" | "publishing" | "pending" | "failed" | "skipped"> = ["published", "publishing", "pending", "failed", "skipped"];
    for (const status of statuses) {
      const runId = await insertLegacyPublishRunItem(episodeId, status);
      // No stage row anywhere for this episode, and its row says "never published": only the item names it.
      expect(await stageRowsOf(episodeId)).toHaveLength(0);
      expect(before).toMatchObject({ publishedAt: null, firstPublishedAt: null });
      const idempotencyKey = key("run-status");
      const read = await callTool(f.grantAuthorA, UPDATE_TOOL, { episodeId, expectedRevision: revision, title: `${REFUSED_TITLE} ${tag}`, idempotencyKey });
      expect([read.errorCode, read.marker, read.result], status).toEqual([null, "CONFLICT", { code: "EPISODE_IN_EDITORIAL_FLOW" }]);
      expect(await episodeRow(episodeId)).toEqual(before);
      expect(await ledgerRowsOf(f.authorA.id, idempotencyKey)).toHaveLength(0);
      expectedAudit.push([UPDATE_TOOL, "EPISODE_IN_EDITORIAL_FLOW"]);
      await removePublishRun(runId);
    }
    // With the run gone the episode is a plain draft again.
    const applied = await ok(f.grantAuthorA, UPDATE_TOOL, { episodeId, expectedRevision: revision, title: `แก้ได้เมื่อรันหาย ${tag}`, idempotencyKey: key("run-after") });
    expect(applied).toMatchObject({ episodeId, replayed: false });
  }, 60_000);

  it("the index InnoDB built for the item's foreign key is there on this engine, and the engine's plan for the guard's read uses it", async () => {
    const database = getTestDb();
    const rowsOf = (result: unknown) => (Array.isArray(result) ? result[0] : result) as Array<Record<string, unknown>>;
    // Every index whose FIRST column is the episode id.
    const index = rowsOf(
      await database.execute(
        sql.raw(
          "SELECT INDEX_NAME AS indexName, SEQ_IN_INDEX AS position FROM information_schema.STATISTICS " +
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'workspacePublishItems' AND COLUMN_NAME = 'episodeId' AND SEQ_IN_INDEX = 1"
        )
      )
    );
    expect(index.map(row => [String(row.indexName), Number(row.position)])).toEqual([["wpi_episode_fk", 1]]);
    // The status test just deleted five entries under its key. InnoDB can
    // still count delete-marked entries until purge. Use an independent key
    // and check the same unhinted plan both before and after a real insert.
    const episodeId = ids.publishRunPlan!;
    const assertLookup = async (expected: number[]) => {
      const hits = await database.select({ runId: workspacePublishItems.runId })
        .from(workspacePublishItems).where(eq(workspacePublishItems.episodeId, episodeId));
      expect(hits.map(row => row.runId)).toEqual(expected);
      const plan = rowsOf(
        await database.execute(sql.raw(`EXPLAIN SELECT 1 FROM workspacePublishItems WHERE episodeId = ${episodeId} LIMIT 1 FOR UPDATE`))
      );
      const pick = (row: Record<string, unknown>, ...names: string[]) => {
        for (const name of names) if (row[name] !== undefined) return row[name];
        return undefined;
      };
      expect(String(pick(plan[0]!, "key", "KEY"))).toBe("wpi_episode_fk");
      expect(String(pick(plan[0]!, "type", "TYPE"))).toBe("ref");
      // A covering lookup of one index entry - not a scan of the table.
      expect(Number(pick(plan[0]!, "rows", "ROWS"))).toBeLessThanOrEqual(3);
      expect(String(pick(plan[0]!, "Extra", "extra"))).toContain("Using index");
    };
    await assertLookup([]);
    const runId = await insertLegacyPublishRunItem(episodeId, "pending");
    try {
      await assertLookup([runId]);
    } finally {
      await removePublishRun(runId);
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2. concurrent mutation
// ---------------------------------------------------------------------------

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * A transaction that takes its locks, reports that it holds them, and keeps
 * them until release(); finish() then runs and the transaction commits.
 */
function heldTransaction(take: (tx: any) => Promise<void>, finish: (tx: any) => Promise<void> = async () => undefined) {
  let release!: () => void;
  let signal!: () => void;
  const locked = new Promise<void>(resolve => {
    signal = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const done = getTestDb().transaction(async (tx: any) => {
    await take(tx);
    signal();
    await gate;
    await finish(tx);
  });
  return { locked, release: () => release(), done };
}

/** Samples the write twice: while the other transaction holds its lock, the write must not have finished. */
async function expectStillPending(write: Promise<unknown>) {
  let settled = false;
  void write.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  await pause(500);
  const first = settled;
  await pause(1500);
  expect([first, settled], "the write must be waiting on the lock the other transaction holds").toEqual([false, false]);
}

type Race = {
  name: string;
  code: string;
  episodeKey: string;
  take: (tx: any, episodeId: number) => Promise<void>;
  /** How many rows the other transaction left for the episode. */
  granted: (episodeId: number) => Promise<number>;
  cleanup: (episodeId: number) => Promise<void>;
};

const RACES: Race[] = [
  {
    name: "a wallet purchase",
    code: "EPISODE_PURCHASED",
    episodeKey: "raceWalletPurchase",
    take: async (tx, episodeId) => {
      await tx.insert(episodePurchases).values({ userId: f.buyer.id, novelId: f.draftA, episodeId, pricePaid: "5.00" });
    },
    granted: async episodeId => {
      return (await database().select({ id: episodePurchases.id }).from(episodePurchases).where(eq(episodePurchases.episodeId, episodeId))).length;
    },
    cleanup: async episodeId => {
      await database().delete(episodePurchases).where(eq(episodePurchases.episodeId, episodeId));
    },
  },
  {
    name: "an order purchase",
    code: "EPISODE_PURCHASED",
    episodeKey: "raceOrderPurchase",
    take: async (tx, episodeId) => {
      await tx.insert(purchases).values({ userId: f.buyer.id, novelId: f.draftA, episodeId, orderId: PARENT });
    },
    granted: async episodeId => {
      return (await database().select({ id: purchases.id }).from(purchases).where(eq(purchases.episodeId, episodeId))).length;
    },
    cleanup: async episodeId => {
      await database().delete(purchases).where(eq(purchases.episodeId, episodeId));
    },
  },
  {
    name: "an administrator's gift to a reader",
    code: "EPISODE_ENTITLED",
    episodeKey: "raceAdminGift",
    take: async (tx, episodeId) => {
      await tx.insert(adminGiftEntitlements).values({
        userId: f.buyer.id,
        novelId: f.draftA,
        episodeId,
        actorAdminId: f.admin.id,
        reason: `IPE-PLUGIN-002C-R1 race fixture ${tag}`,
        idempotencyKey: `gift-race-${tag}-${episodeId}`,
      });
    },
    granted: async episodeId => {
      return (await database().select({ id: adminGiftEntitlements.id }).from(adminGiftEntitlements).where(eq(adminGiftEntitlements.episodeId, episodeId))).length;
    },
    cleanup: async episodeId => {
      await database().delete(adminGiftEntitlements).where(eq(adminGiftEntitlements.episodeId, episodeId));
    },
  },
];

describe("R1 concurrent mutation: an entitlement that is committing while the write runs", () => {
  it.each(RACES)("$name holds its row lock: the write waits, then refuses as $code", async race => {
    const episodeId = ids[race.episodeKey]!;
    const revision = await episodeRevision(f.grantAuthorA, f.draftA, episodeId);
    const before = await episodeRow(episodeId);
    const idempotencyKey = key("race");

    const grant = heldTransaction(tx => race.take(tx, episodeId));
    await grant.locked;
    const write = callTool(f.grantAuthorA, UPDATE_TOOL, { episodeId, expectedRevision: revision, title: `${REFUSED_TITLE} ${tag}`, idempotencyKey });
    try {
      await expectStillPending(write);
    } finally {
      grant.release();
      await grant.done;
    }
    const read = await write;
    expect([read.errorCode, read.marker, read.result]).toEqual([null, "CONFLICT", { code: race.code }]);
    expect(await episodeRow(episodeId)).toEqual(before);
    expect(await ledgerRowsOf(f.authorA.id, idempotencyKey)).toHaveLength(0);
    // The grant itself is exactly what the other transaction wrote, and it is still there.
    expect(await race.granted(episodeId)).toBe(1);
    await race.cleanup(episodeId);
    expectedAudit.push([UPDATE_TOOL, race.code]);
  }, 30_000);
});

describe("R1 concurrent mutation: a publish that is committing while the write runs", () => {
  it("a publisher holding the episode row: the write waits, then refuses as EPISODE_NOT_DRAFT", async () => {
    const episodeId = ids.racePublish!;
    const revision = await episodeRevision(f.grantAuthorA, f.draftA, episodeId);
    const idempotencyKey = key("race-publish");

    const publish = heldTransaction(
      async tx => {
        await tx.execute(sql`SELECT id FROM episodes WHERE id = ${episodeId} FOR UPDATE`);
      },
      async tx => {
        await tx.update(episodes).set({ isPublished: true, publishedAt: new Date(), firstPublishedAt: new Date() }).where(eq(episodes.id, episodeId));
      }
    );
    await publish.locked;
    const write = callTool(f.grantAuthorA, UPDATE_TOOL, { episodeId, expectedRevision: revision, title: `${REFUSED_TITLE} ${tag}`, idempotencyKey });
    try {
      await expectStillPending(write);
    } finally {
      publish.release();
      await publish.done;
    }
    const read = await write;
    expect([read.errorCode, read.marker, read.result]).toEqual([null, "CONFLICT", { code: "EPISODE_NOT_DRAFT" }]);
    // The publish landed; the plugin's title did not.
    const row = await episodeRow(episodeId);
    expect([true, 1]).toContain(row.isPublished);
    expect(row.title).toBe(`ตอน ${numbers[episodeId]} ${tag}`);
    expect(await ledgerRowsOf(f.authorA.id, idempotencyKey)).toHaveLength(0);
    expectedAudit.push([UPDATE_TOOL, "EPISODE_NOT_DRAFT"]);
  }, 30_000);
});

describe("R2 concurrent mutation: a publish run that is writing its item while the write runs", () => {
  /**
   * A transaction that has inserted a run and an item for the episode and
   * holds them. The check is off for the two inserts on purpose: an item
   * inserted with it on takes a shared lock on the episode row, and the write
   * would wait for THAT. With it off the write gets its episode row as usual
   * and is stopped by the guard's own read of the item - the lock R2 added.
   */
  async function holdPublishRun(episodeId: number, endsIn: "commit" | "rollback") {
    let runId = 0;
    const held = heldTransaction(
      async tx => {
        await tx.execute(sql.raw("SET FOREIGN_KEY_CHECKS = 0"));
        try {
          runId = insertId(
            await tx.insert(workspacePublishRuns).values({
              destinationId: PARENT,
              snapshotId: PARENT,
              status: "ready",
              idempotencyKey: `race-run-${tag}-${episodeId}`,
            })
          );
          await tx.insert(workspacePublishItems).values({
            runId,
            itemKey: `legacy-chapter-${episodeId}`,
            episodeId,
            sourceSha256: "f".repeat(64),
            status: "pending",
          });
        } finally {
          await tx.execute(sql.raw("SET FOREIGN_KEY_CHECKS = 1"));
        }
      },
      // A holder that ends in a rollback dies the way a failed run planner does.
      endsIn === "rollback"
        ? async () => {
            throw new Error("the run planner failed and rolled back");
          }
        : undefined
    );
    await held.locked;
    return { held, runId };
  }

  it("the run commits: the write waits for the item, then refuses as EPISODE_IN_EDITORIAL_FLOW", async () => {
    const episodeId = ids.racePublishRunCommit!;
    const revision = await episodeRevision(f.grantAuthorA, f.draftA, episodeId);
    const before = await episodeRow(episodeId);
    const idempotencyKey = key("race-run");
    const { held, runId } = await holdPublishRun(episodeId, "commit");
    const write = callTool(f.grantAuthorA, UPDATE_TOOL, { episodeId, expectedRevision: revision, title: `${REFUSED_TITLE} ${tag}`, idempotencyKey });
    try {
      await expectStillPending(write);
    } finally {
      held.release();
      await held.done;
    }
    const read = await write;
    expect([read.errorCode, read.marker, read.result]).toEqual([null, "CONFLICT", { code: "EPISODE_IN_EDITORIAL_FLOW" }]);
    expect(await episodeRow(episodeId)).toEqual(before);
    expect(await ledgerRowsOf(f.authorA.id, idempotencyKey)).toHaveLength(0);
    // The run itself is exactly what the other transaction wrote, and it is still there.
    expect(await runItemsOf(episodeId)).toHaveLength(1);
    await removePublishRun(runId);
    expectedAudit.push([UPDATE_TOOL, "EPISODE_IN_EDITORIAL_FLOW"]);
  }, 30_000);

  it("the run is rolled back instead: nothing ever named the episode, and the waiting write goes through", async () => {
    const episodeId = ids.racePublishRunRollback!;
    const revision = await episodeRevision(f.grantAuthorA, f.draftA, episodeId);
    const idempotencyKey = key("race-run-rollback");
    const { held } = await holdPublishRun(episodeId, "rollback");
    const write = callTool(f.grantAuthorA, UPDATE_TOOL, { episodeId, expectedRevision: revision, title: `แก้ได้เมื่อรันถูกยกเลิก ${tag}`, idempotencyKey });
    // While the run's transaction lives, the write waits exactly as it does for one that commits.
    try {
      await expectStillPending(write);
    } finally {
      held.release();
      await held.done.catch(() => undefined);
    }
    const read = await write;
    expect(read.errorCode).toBeNull();
    expect(read.result).toMatchObject({ episodeId, replayed: false });
    expect((await episodeRow(episodeId)).title).toBe(`แก้ได้เมื่อรันถูกยกเลิก ${tag}`);
    expect(await runItemsOf(episodeId)).toHaveLength(0);
    expect(await ledgerRowsOf(f.authorA.id, idempotencyKey)).toHaveLength(1);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3. the audit trail of the refusals above, and the fingerprint
// ---------------------------------------------------------------------------

async function auditRows() {
  return getTestDb()
    .select({ eventType: pluginAuditLogs.eventType, safeMetadata: pluginAuditLogs.safeMetadata })
    .from(pluginAuditLogs)
    .where(inArray(pluginAuditLogs.clientId, harness.clientIds));
}

describe("R1 safe audit of refused writes", () => {
  it("records every refusal above as a deny naming the tool and its code - never an id, a key, a title or content", async () => {
    let rows = await auditRows();
    for (let attempt = 0; attempt < 50 && rows.length < expectedAudit.length; attempt += 1) {
      await pause(100);
      rows = await auditRows();
    }
    const denied = rows.filter(row => row.eventType === "mcp_tool_denied");
    const recorded = denied.map(row => {
      const metadata = JSON.parse(row.safeMetadata) as Record<string, unknown>;
      expect(Object.keys(metadata).sort()).toEqual(["capability", "reason"]);
      return [String(metadata.capability), String(metadata.reason)] as [string, string];
    });
    expect(recorded.sort()).toEqual([...expectedAudit].sort());
    // Nothing a caller sent, nothing stored: no key, no episode id, no title - in what the TOOL calls
    // left behind. (The consent flow's own audit rows are not this suite's: they carry a scope list.)
    const needles = [tag, REFUSED_TITLE, ...Object.values(ids).map(String)];
    for (const row of rows.filter(entry => entry.eventType === "mcp_tool_denied" || entry.eventType === "mcp_tool_allowed")) {
      for (const needle of needles) expect(row.safeMetadata).not.toContain(needle);
    }
  }, 30_000);

  it("nothing here published or changed anything outside the synthetic rows: the entitlement and financial tables are as they were", async () => {
    expect(await entitlementFingerprint()).toBe(fingerprintBefore);
  }, 30_000);
});

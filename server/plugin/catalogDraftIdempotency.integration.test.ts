import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";

// IPE-PLUGIN-002C integration + security suite - durable idempotency, batch
// atomicity and concurrent duplicates, through the real plugin MCP surface
// against a real database:
//
//   1. one idempotency key names ONE write - a retry answers from a ledger
//      that commits in the same transaction as the write, outlives the
//      process, and is scoped to the account, the client and the tool,
//   2. a batch is all-or-nothing,
//   3. requests that race - the same request retried, or different requests
//      after the same number / the same revision - still write once,
//   4. nothing here touches an entitlement or financial row, and nothing
//      publishes.
//
// Every call goes through the real OAuth flow and the real HTTP transport.
// Only synthetic rows are used, and everything this file created is removed.

const envSetup = vi.hoisted(() => {
  process.env.PLUGIN_FOUNDATION_ENABLED = "true";
  if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "plugin-002c-idempotency-secret-0123456789abcdef";
  if (!process.env.VITE_APP_ID) process.env.VITE_APP_ID = "ipenovel-plugin-002c-idempotency-app";
});
void envSetup;

import { episodes, novels, pluginAuditLogs, pluginCatalogWriteRequests, pluginOAuthAuthorizations, pluginOAuthClients } from "../../drizzle/schema";
import { getTestDb } from "../test-helpers/testDb";
import { createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import { createPluginMcpHarness, type PluginMcpHarness, type ToolRead } from "../test-helpers/pluginMcpHarness";

const OLD_SCOPES =
  "identity:read workspace:read novel:read pack:read chapter:read draft:read draft:write checker:read checker:run story:read story:write review:read review:write";
const ALL_SCOPES = `${OLD_SCOPES} catalog:read episode:read episode_content:read catalog:write episode:write`;

type EpisodeDraft = { novelId: number; episodeId: number; episodeNumber: string; title: string; revision: string; replayed: boolean };
type NovelDraft = { novelId: number; title: string; revision: string; replayed: boolean };
type BatchDraft = { novelId: number; episodes: Array<Omit<EpisodeDraft, "novelId" | "replayed">>; replayed: boolean };

const tag = uniqueTestTag("c002ci");
const harness = createPluginMcpHarness();
const { callTool, ok } = harness;

const createdUserIds: number[] = [];
const createdNovelIds: number[] = [];
let keyCounter = 0;
const key = (purpose: string) => `002ci-${purpose}-${tag}-${(keyCounter += 1)}`;
const RACERS = 8;

type Fixture = {
  admin: TestUserFixture;
  authorA: TestUserFixture;
  authorB: TestUserFixture;
  grantAdmin: string;
  grantAuthorA: string;
  grantAuthorB: string;
  /** A second client of author A, holding the same scopes. */
  grantAuthorAOtherClient: string;
  /** Author A's draft novel, created through the plugin. */
  novelA: number;
  novelB: number;
};

let f: Fixture;
let fingerprintBefore = "";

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

const episodeOf = (result: Record<string, unknown>) => result as unknown as EpisodeDraft;
const novelOf = (result: Record<string, unknown>) => result as unknown as NovelDraft;
const batchOf = (result: Record<string, unknown>) => result as unknown as BatchDraft;

async function episodeCount(novelId: number): Promise<number> {
  const rows = await getTestDb().select({ id: episodes.id }).from(episodes).where(eq(episodes.novelId, novelId));
  return rows.length;
}

async function titleOfNovel(novelId: number): Promise<string> {
  const rows = await getTestDb().select({ title: novels.title }).from(novels).where(eq(novels.id, novelId)).limit(1);
  if (!rows[0]) throw new Error(`novel ${novelId} is missing`);
  return rows[0].title;
}

async function titleOfEpisode(episodeId: number): Promise<string> {
  const rows = await getTestDb().select({ title: episodes.title }).from(episodes).where(eq(episodes.id, episodeId)).limit(1);
  if (!rows[0]) throw new Error(`episode ${episodeId} is missing`);
  return rows[0].title;
}

/** The ledger rows that carry one idempotency key, whoever wrote them. */
async function ledgerFor(idempotencyKey: string) {
  return getTestDb()
    .select()
    .from(pluginCatalogWriteRequests)
    .where(eq(pluginCatalogWriteRequests.idempotencyKey, idempotencyKey.toLowerCase()));
}

async function ledgerCount(): Promise<number> {
  const rows = await getTestDb().select({ id: pluginCatalogWriteRequests.id }).from(pluginCatalogWriteRequests);
  return rows.length;
}

/** N identical requests in flight at once. */
function race(run: () => Promise<ToolRead>): Promise<ToolRead[]> {
  return Promise.all(Array.from({ length: RACERS }, () => run()));
}

function countsOf(reads: ToolRead[]): { ok: number; replayed: number; conflicts: Record<string, number> } {
  let succeeded = 0;
  let replayed = 0;
  const conflicts: Record<string, number> = {};
  for (const read of reads) {
    if (read.marker === "CONFLICT") {
      const code = String(read.result?.code);
      conflicts[code] = (conflicts[code] ?? 0) + 1;
    } else if (read.result) {
      succeeded += 1;
      if (read.result.replayed === true) replayed += 1;
    }
  }
  return { ok: succeeded, replayed, conflicts };
}

const episodeCreate = (novelId: number, episodeNumber: string, idempotencyKey: string, title = "ตอนแข่งกันเขียน") =>
  callTool(f.grantAuthorA, "catalog.episode.create_draft", { novelId, episodeNumber, title, idempotencyKey });

beforeAll(async () => {
  await harness.start();

  const admin = await createTestUser({ role: "admin", name: `002Ci admin ${tag}` });
  const authorA = await createTestUser({ role: "author", name: `002Ci author A ${tag}` });
  const authorB = await createTestUser({ role: "author", name: `002Ci author B ${tag}` });
  createdUserIds.push(admin.id, authorA.id, authorB.id);
  const grantOf = async (user: TestUserFixture) =>
    (await harness.consent(user, await harness.createTestPluginClient(ALL_SCOPES), ALL_SCOPES, "approve", "002Ci")).accessToken;

  const grantAuthorA = await grantOf(authorA);
  const novelA = novelOf(await ok(grantAuthorA, "catalog.novel.create_draft", { title: `นิยาย A ${tag}`, idempotencyKey: key("seed") }));
  const grantAuthorB = await grantOf(authorB);
  const novelB = novelOf(await ok(grantAuthorB, "catalog.novel.create_draft", { title: `นิยาย B ${tag}`, idempotencyKey: key("seed") }));
  createdNovelIds.push(novelA.novelId, novelB.novelId);

  f = {
    admin,
    authorA,
    authorB,
    grantAdmin: await grantOf(admin),
    grantAuthorA,
    grantAuthorB: grantAuthorB,
    grantAuthorAOtherClient: await grantOf(authorA),
    novelA: novelA.novelId,
    novelB: novelB.novelId,
  };
  fingerprintBefore = await entitlementFingerprint();
}, 60_000);

afterAll(async () => {
  const db = getTestDb();
  if (f) {
    await db.delete(pluginAuditLogs).where(inArray(pluginAuditLogs.clientId, harness.clientIds));
    await db.delete(pluginCatalogWriteRequests).where(inArray(pluginCatalogWriteRequests.actorUserId, createdUserIds));
    await db.delete(pluginOAuthAuthorizations).where(inArray(pluginOAuthAuthorizations.clientId, harness.clientIds));
    await db.delete(pluginOAuthClients).where(inArray(pluginOAuthClients.clientId, harness.clientIds));
    const ownEpisodes = await db.select({ id: episodes.id }).from(episodes).where(inArray(episodes.novelId, createdNovelIds));
    await deleteFixtures({ episodeIds: ownEpisodes.map(row => row.id), novelIds: createdNovelIds, userIds: createdUserIds });
  }
  await harness.stop();
});

// ---------------------------------------------------------------------------
// 1. durable idempotency
// ---------------------------------------------------------------------------

describe("002C durable idempotency - one key, one write", () => {
  it("a creating tool called twice with the same key and arguments writes once; the second answer is the first, marked as a replay", async () => {
    const scenarios: Array<{
      name: string;
      run: (idempotencyKey: string) => Promise<Record<string, unknown>>;
      count: () => Promise<number>;
      written: number;
    }> = [
      {
        name: "catalog.novel.create_draft",
        run: idempotencyKey => ok(f.grantAuthorA, "catalog.novel.create_draft", { title: `นิยายซ้ำ ${tag} ${idempotencyKey}`, idempotencyKey }),
        count: async () => (await getTestDb().select({ id: novels.id }).from(novels).where(eq(novels.authorUserId, f.authorA.id))).length,
        written: 1,
      },
      {
        name: "catalog.episode.create_draft",
        run: idempotencyKey => ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.novelA, episodeNumber: `i-${tag}`, title: "ตอนเดียว", idempotencyKey }),
        count: () => episodeCount(f.novelA),
        written: 1,
      },
      {
        name: "catalog.episode.batch_create_drafts",
        run: idempotencyKey =>
          ok(f.grantAuthorA, "catalog.episode.batch_create_drafts", {
            novelId: f.novelA,
            episodes: [{ episodeNumber: `ib1-${tag}`, title: "หนึ่ง" }, { episodeNumber: `ib2-${tag}`, title: "สอง" }],
            idempotencyKey,
          }),
        count: () => episodeCount(f.novelA),
        written: 2,
      },
    ];
    for (const scenario of scenarios) {
      const idempotencyKey = key("create");
      const before = await scenario.count();
      const first = await scenario.run(idempotencyKey);
      expect(first.replayed, scenario.name).toBe(false);
      expect(await scenario.count(), scenario.name).toBe(before + scenario.written);
      if (scenario.name === "catalog.novel.create_draft") createdNovelIds.push(Number(first.novelId));

      const written = await scenario.count();
      const second = await scenario.run(idempotencyKey);
      expect(second, scenario.name).toEqual({ ...first, replayed: true });
      expect(await scenario.count(), scenario.name).toBe(written);
      const ledger = await ledgerFor(idempotencyKey);
      expect(ledger.map(row => row.capability), scenario.name).toEqual([scenario.name]);
    }
  });

  it("an update replays too - recognized before the revision, so a retry of an applied edit is not a conflict", async () => {
    const idempotencyKey = key("update");
    const created = episodeOf(await ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.novelA, episodeNumber: `iu-${tag}`, title: "ก่อนแก้", idempotencyKey: key("seed") }));
    const args = { episodeId: created.episodeId, expectedRevision: created.revision, title: "แก้ครั้งเดียว", idempotencyKey };
    const first = episodeOf(await ok(f.grantAuthorA, "catalog.episode.update_draft", args));
    expect(first.replayed).toBe(false);
    expect(await titleOfEpisode(created.episodeId)).toBe("แก้ครั้งเดียว");

    // The row has moved on since (its revision changed), and the retry still
    // carries the OLD revision: it is the same request, so it is answered, not refused.
    expect(first.revision).not.toBe(created.revision);
    const again = await callTool(f.grantAuthorA, "catalog.episode.update_draft", args);
    expect(again.marker).toBeNull();
    expect(again.result).toEqual({ ...first, replayed: true });
    expect(await titleOfEpisode(created.episodeId)).toBe("แก้ครั้งเดียว");
    expect(await ledgerFor(idempotencyKey)).toHaveLength(1);
  });

  it("the same key with DIFFERENT arguments is IDEMPOTENCY_CONFLICT, nothing more is written and the first write stands", async () => {
    const revision = String((await ok(f.grantAuthorA, "catalog.novel.get", { novelId: f.novelA })).revision);
    const scenarios: Array<{ name: string; firstArgs: Record<string, unknown>; changed: Record<string, unknown> }> = [
      { name: "catalog.novel.create_draft", firstArgs: { title: `ชื่อแรก ${tag}`, idempotencyKey: key("diff") }, changed: { title: `ชื่อที่สอง ${tag}` } },
      {
        name: "catalog.episode.create_draft",
        firstArgs: { novelId: f.novelA, episodeNumber: `d-${tag}`, title: "แรก", idempotencyKey: key("diff") },
        changed: { title: "ต่างจากแรก" },
      },
      {
        name: "catalog.novel.update_draft",
        firstArgs: { novelId: f.novelA, expectedRevision: revision, description: "คำโปรย์แรก", idempotencyKey: key("diff") },
        changed: { description: "คำโปรย์ที่สอง" },
      },
    ];
    for (const scenario of scenarios) {
      const ledgerBefore = await ledgerCount();
      const first = await callTool(f.grantAuthorA, scenario.name, scenario.firstArgs);
      expect(first.marker, scenario.name).toBeNull();
      expect(await ledgerCount(), scenario.name).toBe(ledgerBefore + 1);

      const rowsBefore = await episodeCount(f.novelA);
      const second = await callTool(f.grantAuthorA, scenario.name, { ...scenario.firstArgs, ...scenario.changed });
      expect(second.marker, scenario.name).toBe("CONFLICT");
      expect(second.result, scenario.name).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
      // The retry did not write: same ledger, same episodes, and - for the update - the novel still says what the first write put there.
      expect(await ledgerCount(), scenario.name).toBe(ledgerBefore + 1);
      expect(await episodeCount(f.novelA), scenario.name).toBe(rowsBefore);
      if (scenario.name === "catalog.novel.update_draft") {
        expect((await ok(f.grantAuthorA, "catalog.novel.get", { novelId: f.novelA })).description, scenario.name).toBe("คำโปรย์แรก");
      }
    }
    // The second title of the novel-create retry never became a novel.
    expect(await getTestDb().select({ id: novels.id }).from(novels).where(eq(novels.title, `ชื่อที่สอง ${tag}`))).toEqual([]);
    expect((await getTestDb().select({ id: novels.id }).from(novels).where(eq(novels.title, `ชื่อแรก ${tag}`))).length).toBe(1);
    createdNovelIds.push((await getTestDb().select({ id: novels.id }).from(novels).where(eq(novels.title, `ชื่อแรก ${tag}`)))[0].id);
  });

  it("a key is scoped to the tool, the OAuth client and the account - the same key elsewhere is another write", async () => {
    const idempotencyKey = key("scope");
    // The same key on another tool ...
    await ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.novelA, episodeNumber: `sc1-${tag}`, title: "เครื่องมือแรก", idempotencyKey });
    const otherTool = await ok(f.grantAuthorA, "catalog.episode.batch_create_drafts", {
      novelId: f.novelA,
      episodes: [{ episodeNumber: `sc2-${tag}`, title: "เครื่องมือที่สอง" }],
      idempotencyKey,
    });
    expect(batchOf(otherTool).replayed).toBe(false);
    // ... on another client of the same account ...
    const otherClient = await ok(f.grantAuthorAOtherClient, "catalog.episode.create_draft", { novelId: f.novelA, episodeNumber: `sc3-${tag}`, title: "ไคลเอนต์อื่น", idempotencyKey });
    expect(episodeOf(otherClient).replayed).toBe(false);
    // ... and under another account.
    const otherAccount = await ok(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.novelB, episodeNumber: `sc4-${tag}`, title: "บัญชีอื่น", idempotencyKey });
    expect(episodeOf(otherAccount).replayed).toBe(false);

    const ledger = await ledgerFor(idempotencyKey);
    expect(ledger).toHaveLength(4);
    expect(ledger.map(row => row.capability).sort()).toEqual(["catalog.episode.batch_create_drafts", "catalog.episode.create_draft", "catalog.episode.create_draft", "catalog.episode.create_draft"]);
    expect(new Set(ledger.map(row => `${row.actorUserId}:${row.clientId}:${row.capability}`)).size).toBe(4);
    expect(ledger.filter(row => row.actorUserId === f.authorB.id)).toHaveLength(1);
  });

  it("upper and lower case are one key", async () => {
    const upper = key("Case").toUpperCase();
    const first = episodeOf(await ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.novelA, episodeNumber: `case-${tag}`, title: "คีย์เดียวกัน", idempotencyKey: upper }));
    const lower = await callTool(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.novelA, episodeNumber: `case-${tag}`, title: "คีย์เดียวกัน", idempotencyKey: upper.toLowerCase() });
    expect(lower.result).toEqual({ ...first, replayed: true });
    expect(await ledgerFor(upper)).toHaveLength(1);
  });

  it("the ledger outlives the process: a server started fresh answers the first server's write as a replay", async () => {
    const idempotencyKey = key("restart");
    const args = { novelId: f.novelA, episodeNumber: `restart-${tag}`, title: "ข้ามการรีสตาร์ต", idempotencyKey };
    const first = episodeOf(await ok(f.grantAuthorA, "catalog.episode.create_draft", args));

    const restarted: PluginMcpHarness = createPluginMcpHarness();
    await restarted.start();
    try {
      // A new process would have an empty cache by definition; here it is a
      // second server that shares nothing with the first but the database.
      const again = await restarted.callTool(f.grantAuthorA, "catalog.episode.create_draft", args);
      expect(again.marker).toBeNull();
      expect(again.result).toEqual({ ...first, replayed: true });
    } finally {
      await restarted.stop();
    }
    expect(await episodeCount(f.novelA)).toBeGreaterThan(0);
  });

  it("a refused write is not recorded, so the corrected call with the same key is a first write", async () => {
    const taken = episodeOf(await ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.novelA, episodeNumber: `taken-${tag}`, title: "เลขที่ถูกใช้", idempotencyKey: key("seed") }));
    void taken;

    const idempotencyKey = key("retry");
    const refused = await episodeCreate(f.novelA, `taken-${tag}`, idempotencyKey);
    expect(refused.result).toEqual({ code: "EPISODE_NUMBER_CONFLICT" });
    expect(await ledgerFor(idempotencyKey)).toEqual([]);
    const corrected = await episodeCreate(f.novelA, `retry-${tag}`, idempotencyKey);
    expect(episodeOf(corrected.result!).replayed).toBe(false);
    expect(await ledgerFor(idempotencyKey)).toHaveLength(1);

    // The same for a revision refusal.
    const draft = episodeOf(await ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.novelA, episodeNumber: `rev-${tag}`, title: "ก่อนแก้", idempotencyKey: key("seed") }));
    const staleKey = key("stale");
    const stale = await callTool(f.grantAuthorA, "catalog.episode.update_draft", { episodeId: draft.episodeId, expectedRevision: "0".repeat(64), title: "รีวิชันผิด", idempotencyKey: staleKey });
    expect(stale.result).toEqual({ code: "REVISION_CONFLICT" });
    expect(await ledgerFor(staleKey)).toEqual([]);
    const fixed = await callTool(f.grantAuthorA, "catalog.episode.update_draft", { episodeId: draft.episodeId, expectedRevision: draft.revision, title: "รีวิชันถูก", idempotencyKey: staleKey });
    expect(episodeOf(fixed.result!).replayed).toBe(false);
    expect(await titleOfEpisode(draft.episodeId)).toBe("รีวิชันถูก");
  });
});

// ---------------------------------------------------------------------------
// 2. batch atomicity
// ---------------------------------------------------------------------------

describe("002C batch atomicity - all of a batch or none", () => {
  const batch = (numbers: string[], idempotencyKey: string) =>
    callTool(f.grantAuthorA, "catalog.episode.batch_create_drafts", {
      novelId: f.novelA,
      episodes: numbers.map((episodeNumber, index) => ({ episodeNumber, title: `ตอนที่ ${index + 1} ของชุด`, content: `เนื้อหา ${index + 1}` })),
      idempotencyKey,
    });

  it("writes every item, in the order given, and records the batch as ONE write", async () => {
    const idempotencyKey = key("batch");
    const before = await episodeCount(f.novelA);
    const ledgerBefore = await ledgerCount();
    const result = batchOf((await batch([`b1-${tag}`, `b2-${tag}`, `b3-${tag}`], idempotencyKey)).result!);
    expect(result.replayed).toBe(false);
    expect(result.novelId).toBe(f.novelA);
    expect(result.episodes.map(episode => episode.episodeNumber)).toEqual([`b1-${tag}`, `b2-${tag}`, `b3-${tag}`]);
    expect(await episodeCount(f.novelA)).toBe(before + 3);
    expect(await ledgerCount()).toBe(ledgerBefore + 1);
    for (const episode of result.episodes) {
      const detail = await ok(f.grantAuthorA, "catalog.episode.get", { novelId: f.novelA, episodeId: episode.episodeId });
      expect(detail.editorRevision).toBe(episode.revision);
      expect(detail.isPublished).toBe(false);
    }
  });

  it("a number repeated INSIDE the batch refuses the whole batch - no row, no ledger row", async () => {
    const idempotencyKey = key("batch-dup");
    const before = await episodeCount(f.novelA);
    const ledgerBefore = await ledgerCount();
    const read = await batch([`bd1-${tag}`, `bd2-${tag}`, `bd1-${tag}`], idempotencyKey);
    expect(read.marker).toBe("CONFLICT");
    expect(read.result).toEqual({ code: "EPISODE_NUMBER_CONFLICT" });
    expect(await episodeCount(f.novelA)).toBe(before);
    expect(await ledgerCount()).toBe(ledgerBefore);
    // Aliases inside one batch count as a repeat too.
    const alias = await batch(["1200", "1200.0"], idempotencyKey);
    expect(alias.result).toEqual({ code: "EPISODE_NUMBER_CONFLICT" });
    expect(await episodeCount(f.novelA)).toBe(before);
  });

  it("a number the novel already holds refuses the whole batch - the items that were fine included", async () => {
    const held = episodeOf(await ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.novelA, episodeNumber: `held-${tag}`, title: "เลขที่มีอยู่", idempotencyKey: key("seed") }));
    void held;
    const before = await episodeCount(f.novelA);
    const ledgerBefore = await ledgerCount();
    const read = await batch([`ok1-${tag}`, `held-${tag}`, `ok2-${tag}`], key("batch-held"));
    expect(read.result).toEqual({ code: "EPISODE_NUMBER_CONFLICT" });
    expect(await episodeCount(f.novelA)).toBe(before);
    expect(await ledgerCount()).toBe(ledgerBefore);
    const numbers = (await getTestDb().select({ episodeNumber: episodes.episodeNumber }).from(episodes).where(eq(episodes.novelId, f.novelA))).map(row => row.episodeNumber);
    expect(numbers).not.toContain(`ok1-${tag}`);
    expect(numbers).not.toContain(`ok2-${tag}`);
  });

  it("a batch is one write for idempotency: the same key and items replay the whole answer, the same key with other items conflicts", async () => {
    const idempotencyKey = key("batch-replay");
    const first = batchOf((await batch([`br1-${tag}`, `br2-${tag}`], idempotencyKey)).result!);
    const written = await episodeCount(f.novelA);
    const again = batchOf((await batch([`br1-${tag}`, `br2-${tag}`], idempotencyKey)).result!);
    expect(again).toEqual({ ...first, replayed: true });
    expect(await episodeCount(f.novelA)).toBe(written);
    const other = await batch([`br1-${tag}`, `br3-${tag}`], idempotencyKey);
    expect(other.result).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await episodeCount(f.novelA)).toBe(written);
  });

  it("an item that breaks the catalog rules refuses the batch with a fixed sentence, before any row is written", async () => {
    const before = await episodeCount(f.novelA);
    const ledgerBefore = await ledgerCount();
    const read = await callTool(f.grantAuthorA, "catalog.episode.batch_create_drafts", {
      novelId: f.novelA,
      episodes: [
        { episodeNumber: `okb-${tag}`, title: "ปกติ" },
        { episodeNumber: `bad-${tag}`, title: "ฟรีแต่มีราคา", isFree: true, price: "9.00" },
      ],
      idempotencyKey: key("batch-bad"),
    });
    expect(read.errorCode).toBe("INVALID_PARAMS");
    expect(await episodeCount(f.novelA)).toBe(before);
    expect(await ledgerCount()).toBe(ledgerBefore);
  });

  it("more items than the bound are refused by validation, and an empty batch too", async () => {
    const before = await episodeCount(f.novelA);
    const tooMany = await callTool(f.grantAuthorA, "catalog.episode.batch_create_drafts", {
      novelId: f.novelA,
      episodes: Array.from({ length: 21 }, (_, index) => ({ episodeNumber: `tm${index}-${tag}`, title: "เกินจำนวน" })),
      idempotencyKey: key("batch-max"),
    });
    expect(tooMany.errorCode).toBe("INVALID_PARAMS");
    const empty = await callTool(f.grantAuthorA, "catalog.episode.batch_create_drafts", { novelId: f.novelA, episodes: [], idempotencyKey: key("batch-max") });
    expect(empty.errorCode).toBe("INVALID_PARAMS");
    expect(await episodeCount(f.novelA)).toBe(before);
  });

  it("a batch into a novel that does not exist writes nothing - for an admin too", async () => {
    const unknownNovel = 2_000_000_000;
    const read = await callTool(f.grantAdmin, "catalog.episode.batch_create_drafts", {
      novelId: unknownNovel,
      episodes: [{ episodeNumber: `nb-${tag}`, title: "ไม่มีนิยาย" }],
      idempotencyKey: key("batch-unknown"),
    });
    expect(read.marker).toBe("NOT_FOUND");
    expect(await getTestDb().select({ id: episodes.id }).from(episodes).where(eq(episodes.novelId, unknownNovel))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. concurrent duplicates
// ---------------------------------------------------------------------------

describe("002C concurrent duplicates - requests that race still write once", () => {
  it("eight identical creates racing on one key: one episode, one ledger row, one first write and seven replays", async () => {
    const idempotencyKey = key("race-same");
    const before = await episodeCount(f.novelA);
    const reads = await race(() => episodeCreate(f.novelA, `race1-${tag}`, idempotencyKey));
    const tally = countsOf(reads);
    expect(tally).toEqual({ ok: RACERS, replayed: RACERS - 1, conflicts: {} });
    const ids = new Set(reads.map(read => String(read.result?.episodeId)));
    expect(Array.from(ids)).toHaveLength(1);
    expect(await episodeCount(f.novelA)).toBe(before + 1);
    expect(await ledgerFor(idempotencyKey)).toHaveLength(1);
  });

  it("eight creates racing on ONE episode number with different keys: exactly one is written, the rest are number conflicts", async () => {
    const before = await episodeCount(f.novelA);
    const ledgerBefore = await ledgerCount();
    const reads = await race(() => episodeCreate(f.novelA, `race2-${tag}`, key("race-number")));
    const tally = countsOf(reads);
    expect(tally.ok).toBe(1);
    expect(tally.replayed).toBe(0);
    expect(tally.conflicts).toEqual({ EPISODE_NUMBER_CONFLICT: RACERS - 1 });
    expect(await episodeCount(f.novelA)).toBe(before + 1);
    expect(await ledgerCount()).toBe(ledgerBefore + 1);
  });

  it("eight identical novel creates racing on one key: one novel", async () => {
    const idempotencyKey = key("race-novel");
    const novelsBefore = await getTestDb().select({ id: novels.id }).from(novels).where(eq(novels.authorUserId, f.authorA.id));
    const reads = await race(() => callTool(f.grantAuthorA, "catalog.novel.create_draft", { title: `นิยายแข่งกันสร้าง ${tag}`, idempotencyKey }));
    const tally = countsOf(reads);
    expect(tally).toEqual({ ok: RACERS, replayed: RACERS - 1, conflicts: {} });
    const ids = new Set(reads.map(read => String(read.result?.novelId)));
    expect(Array.from(ids)).toHaveLength(1);
    ids.forEach(id => createdNovelIds.push(Number(id)));
    const novelsAfter = await getTestDb().select({ id: novels.id }).from(novels).where(eq(novels.authorUserId, f.authorA.id));
    expect(novelsAfter.length).toBe(novelsBefore.length + 1);
  });

  it("two batches racing on overlapping numbers: one whole batch is written, none of the other", async () => {
    const before = await episodeCount(f.novelA);
    const batchOfTool = (extra: string) =>
      callTool(f.grantAuthorA, "catalog.episode.batch_create_drafts", {
        novelId: f.novelA,
        episodes: [{ episodeNumber: `ov-shared-${tag}`, title: "ซ้อนกัน" }, { episodeNumber: extra, title: "ของฝั่งนั้น" }],
        idempotencyKey: key("race-batch"),
      });
    const [left, right] = await Promise.all([batchOfTool(`ov-left-${tag}`), batchOfTool(`ov-right-${tag}`)]);
    const outcomes = [left, right].map(read => (read.marker === "CONFLICT" ? String(read.result?.code) : "ok"));
    expect(outcomes.sort()).toEqual(["EPISODE_NUMBER_CONFLICT", "ok"]);
    expect(await episodeCount(f.novelA)).toBe(before + 2);
    const numbers = (await getTestDb().select({ episodeNumber: episodes.episodeNumber }).from(episodes).where(eq(episodes.novelId, f.novelA))).map(row => row.episodeNumber);
    // The loser's own item is not there: its whole batch rolled back.
    expect(numbers.filter(number => number === `ov-left-${tag}` || number === `ov-right-${tag}`)).toHaveLength(1);
  });

  it("eight updates racing on one episode with the SAME revision and different keys: one is applied, the rest are revision conflicts", async () => {
    const draft = episodeOf(await ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.novelA, episodeNumber: `raceu-${tag}`, title: "ก่อนแก้", idempotencyKey: key("seed") }));
    const ledgerBefore = await ledgerCount();
    const reads = await race(() =>
      callTool(f.grantAuthorA, "catalog.episode.update_draft", { episodeId: draft.episodeId, expectedRevision: draft.revision, title: "แก้ครั้งเดียว", idempotencyKey: key("race-update") })
    );
    const tally = countsOf(reads);
    expect(tally.ok).toBe(1);
    expect(tally.conflicts).toEqual({ REVISION_CONFLICT: RACERS - 1 });
    expect(await titleOfEpisode(draft.episodeId)).toBe("แก้ครั้งเดียว");
    expect(await ledgerCount()).toBe(ledgerBefore + 1);
  });

  it("eight identical updates racing on one key: applied once, answered eight times, recorded once", async () => {
    const draft = episodeOf(await ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.novelA, episodeNumber: `raceuk-${tag}`, title: "ก่อนแก้", idempotencyKey: key("seed") }));
    const ledgerBefore = await ledgerCount();
    const idempotencyKey = key("race-update-key");
    const reads = await race(() =>
      callTool(f.grantAuthorA, "catalog.episode.update_draft", { episodeId: draft.episodeId, expectedRevision: draft.revision, title: "แก้ด้วยคีย์เดียว", idempotencyKey })
    );
    const tally = countsOf(reads);
    expect(tally).toEqual({ ok: RACERS, replayed: RACERS - 1, conflicts: {} });
    expect(await titleOfEpisode(draft.episodeId)).toBe("แก้ด้วยคีย์เดียว");
    expect(await ledgerFor(idempotencyKey)).toHaveLength(1);
    expect(await ledgerCount()).toBe(ledgerBefore + 1);
  });

  it("nothing here published anything or touched an entitlement or financial table", async () => {
    const own = await getTestDb().select().from(episodes).where(inArray(episodes.novelId, createdNovelIds));
    expect(own.length).toBeGreaterThan(20);
    for (const row of own) {
      expect(row.isPublished, row.episodeNumber).toBe(false);
      expect(row.firstPublishedAt, row.episodeNumber).toBeNull();
      expect(row.saleMode, row.episodeNumber).toBe("chapter");
    }
    expect(await entitlementFingerprint()).toBe(fingerprintBefore);
  });
});

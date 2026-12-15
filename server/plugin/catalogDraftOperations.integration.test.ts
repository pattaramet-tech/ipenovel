import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";

// IPE-PLUGIN-002C-R1 - what a retry of a catalog draft write means once the
// world moved on, and what the write ledger does to the account lifecycle.
// Through the real plugin MCP surface against a real database (MySQL 8.0,
// MySQL 8.4 and MariaDB 11.4):
//
//   1. after a ROLE change - an account that lost catalog access is refused
//      its own retries: authorization is decided per request, never stored;
//   2. after an OWNERSHIP change - the former owner's retry is a plain
//      NOT_FOUND, and the key belongs to whoever sends it now;
//   3. when the TARGET is gone or is no longer a draft - a retry of an
//      applied write is still its first answer (nothing runs twice); a new
//      write is refused by the state;
//   4. the ledger in account recovery, account merge and hard deletion:
//      it blocks exactly like the account's other user-owned rows, and it
//      goes only with the account;
//   5. retention - why a ledger row is never pruned by age: a pruned create
//      turns a late retry into a second create.
//
// No application path moves a novel to another owner or demotes an account
// behind a plugin token, so those changes are written directly. Every row is
// synthetic and is removed.

const envSetup = vi.hoisted(() => {
  process.env.PLUGIN_FOUNDATION_ENABLED = "true";
  if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "plugin-002c-r1-operations-integration-secret-0123456789abcdef";
  if (!process.env.VITE_APP_ID) process.env.VITE_APP_ID = "ipenovel-plugin-002c-r1-operations-integration-app";
});
void envSetup;

import { episodes, novels, pluginAuditLogs, pluginCatalogWriteRequests, pluginOAuthAuthorizations, pluginOAuthClients, users } from "../../drizzle/schema";
import * as db from "../db";
import { getTestDb } from "../test-helpers/testDb";
import { createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import { createPluginMcpHarness } from "../test-helpers/pluginMcpHarness";
import { insertPluginCatalogWriteRequest } from "./store";
import { reconcileAccountMergeOwnedDataCore } from "../services/accountMergeDataReconciliationService";

const ALL_SCOPES =
  "identity:read workspace:read novel:read pack:read chapter:read draft:read draft:write checker:read checker:run story:read story:write review:read review:write " +
  "catalog:read episode:read episode_content:read " +
  "catalog:write episode:write";

const NOVEL_CREATE = "catalog.novel.create_draft";
const NOVEL_UPDATE = "catalog.novel.update_draft";
const EPISODE_CREATE = "catalog.episode.create_draft";
const EPISODE_UPDATE = "catalog.episode.update_draft";
const BATCH_CREATE = "catalog.episode.batch_create_drafts";
const LEDGER_TABLE = "pluginCatalogWriteRequests";
/** The only reasons an audit record of this file may carry. */
const FIXED_REASONS = new Set([
  "ALLOW",
  "CATALOG_FORBIDDEN",
  "TENANT_NOT_FOUND",
  "NOVEL_NOT_DRAFT",
  "EPISODE_NOT_DRAFT",
  "REVISION_CONFLICT",
  "INSUFFICIENT_SCOPE",
  "UNKNOWN_CAPABILITY",
  "SERVER_ERROR",
]);

const tag = uniqueTestTag("c002co");
const harness = createPluginMcpHarness();
const { callTool, consent, ok } = harness;

const createdUserIds: number[] = [];
const createdNovelIds: number[] = [];
let keyCounter = 0;
const key = (purpose: string) => `002co-${purpose}-${tag}-${(keyCounter += 1)}`;

function insertId(result: unknown): number {
  const header = Array.isArray(result) ? (result[0] as { insertId?: number }) : (result as { insertId?: number });
  return Number(header?.insertId);
}

type Fixture = {
  admin: TestUserFixture;
  authorA: TestUserFixture;
  authorB: TestUserFixture;
  grantAdmin: string;
  grantAuthorA: string;
  grantAuthorB: string;
  novelA: number;
  novelB: number;
  novelAdmin: number;
};

let f: Fixture;

async function insertNovel(owner: TestUserFixture, label: string): Promise<number> {
  const id = insertId(
    await getTestDb().insert(novels).values({
      title: `นิยาย ${label} ${tag}`,
      slug: `c002co-${label}-${tag}`,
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
      // Born the way the application births a draft since R2 (tracked), so its NULL marker is a proof.
      draftProvenance: "tracked",
      price: "0.00",
      isFree: true,
      content: null,
    })
  );
}

async function revisionOf(accessToken: string, novelId: number): Promise<string> {
  return String((await ok(accessToken, "catalog.novel.get", { novelId })).revision);
}

async function episodeRevisionOf(accessToken: string, novelId: number, episodeId: number): Promise<string> {
  return String((await ok(accessToken, "catalog.episode.get", { novelId, episodeId })).editorRevision);
}

async function ledgerRowsOf(actorUserId: number) {
  return getTestDb().select({ id: pluginCatalogWriteRequests.id, key: pluginCatalogWriteRequests.idempotencyKey }).from(pluginCatalogWriteRequests).where(eq(pluginCatalogWriteRequests.actorUserId, actorUserId));
}

async function novelsTitled(title: string): Promise<number> {
  return (await getTestDb().select({ id: novels.id }).from(novels).where(eq(novels.title, title))).length;
}

async function episodesOf(novelId: number) {
  return getTestDb().select().from(episodes).where(eq(episodes.novelId, novelId));
}

async function setRole(user: TestUserFixture, role: "admin" | "author" | "user") {
  await getTestDb().update(users).set({ role }).where(eq(users.id, user.id));
}

async function setOwner(novelId: number, ownerUserId: number) {
  await getTestDb().update(novels).set({ authorUserId: ownerUserId }).where(eq(novels.id, novelId));
}

function forgetNovel(novelId: number) {
  const index = createdNovelIds.indexOf(novelId);
  if (index >= 0) createdNovelIds.splice(index, 1);
}

function forgetUser(userId: number) {
  const index = createdUserIds.indexOf(userId);
  if (index >= 0) createdUserIds.splice(index, 1);
}

/** A ledger row written the way a write records it, for an account that may hold nothing else. */
async function insertLedgerRow(actorUserId: number): Promise<string> {
  const idempotencyKey = key("ledger-row");
  await getTestDb().transaction((tx: any) =>
    insertPluginCatalogWriteRequest(tx, { actorUserId, clientId: `plg_002co_${tag}`, capability: NOVEL_CREATE, idempotencyKey, payloadSha256: "a".repeat(64), novelId: 0, responseJson: "{}" })
  );
  return idempotencyKey;
}

/** What a retention job that deleted ledger rows would do. Returns how many rows went. */
async function pruneLedgerRow(idempotencyKey: string): Promise<number> {
  const rows = await getTestDb().select({ id: pluginCatalogWriteRequests.id }).from(pluginCatalogWriteRequests).where(eq(pluginCatalogWriteRequests.idempotencyKey, idempotencyKey));
  await getTestDb().delete(pluginCatalogWriteRequests).where(eq(pluginCatalogWriteRequests.idempotencyKey, idempotencyKey));
  return rows.length;
}

/** A fresh account that holds one ledger row and nothing else. */
async function accountWithOneLedgerRow(name: string) {
  const user = await createTestUser({ role: "user", name: `002C-R1 ${name} ${tag}` });
  createdUserIds.push(user.id);
  await insertLedgerRow(user.id);
  return user;
}

/** Every [tool, reason] this file expects the audit trail to hold. */
const expectedAudit: Array<[string, string]> = [];

/** Asserts a refusal that answers nothing: a protocol denial or an in-band NOT_FOUND, never a stored answer. */
function expectNoAnswer(read: { errorCode: string | null; marker: string | null; result: Record<string, unknown> | null; wire: string }, name: string, errorCode: string | null, marker: string | null) {
  expect([read.errorCode, read.marker, read.result], name).toEqual([errorCode, marker, null]);
  expect(read.wire, name).not.toContain("replayed");
}

beforeAll(async () => {
  await harness.start();

  const admin = await createTestUser({ role: "admin", name: `002C-R1 operations admin ${tag}` });
  const authorA = await createTestUser({ role: "author", name: `002C-R1 operations author A ${tag}` });
  const authorB = await createTestUser({ role: "author", name: `002C-R1 operations author B ${tag}` });
  createdUserIds.push(admin.id, authorA.id, authorB.id);

  const grantOf = async (user: TestUserFixture) =>
    (await consent(user, await harness.createTestPluginClient(ALL_SCOPES), ALL_SCOPES, "approve", "002C")).accessToken;

  f = {
    admin,
    authorA,
    authorB,
    grantAdmin: await grantOf(admin),
    grantAuthorA: await grantOf(authorA),
    grantAuthorB: await grantOf(authorB),
    novelA: await insertNovel(authorA, "novel-a"),
    novelB: await insertNovel(authorB, "novel-b"),
    novelAdmin: await insertNovel(admin, "novel-admin"),
  };
}, 60_000);

afterAll(async () => {
  const database = getTestDb();
  if (f) {
    await database.delete(pluginAuditLogs).where(inArray(pluginAuditLogs.clientId, harness.clientIds));
    await database.delete(pluginCatalogWriteRequests).where(inArray(pluginCatalogWriteRequests.actorUserId, createdUserIds));
    await database.delete(pluginOAuthAuthorizations).where(inArray(pluginOAuthAuthorizations.clientId, harness.clientIds));
    await database.delete(pluginOAuthClients).where(inArray(pluginOAuthClients.clientId, harness.clientIds));
    const ownEpisodes = await database.select({ id: episodes.id }).from(episodes).where(inArray(episodes.novelId, createdNovelIds));
    await deleteFixtures({ episodeIds: ownEpisodes.map(row => row.id), novelIds: createdNovelIds, userIds: createdUserIds });
  }
  await harness.stop();
});

// ---------------------------------------------------------------------------
// 1. after a role change
// ---------------------------------------------------------------------------

type Applied = { name: string; args: Record<string, unknown>; answer: Record<string, unknown> };

/** Applies one write of each tool for its caller, and returns each with the arguments a retry would resend. */
async function applyOneOfEach(token: string, label: string): Promise<Applied[]> {
  const createArgs = { title: `นิยาย ${label} ${tag}`, idempotencyKey: key("create") };
  const created = await ok(token, NOVEL_CREATE, createArgs);
  const novelId = Number(created.novelId);
  createdNovelIds.push(novelId);
  const episodeArgs = { novelId, episodeNumber: "1", title: "ตอนที่ 1", idempotencyKey: key("episode") };
  const episode = await ok(token, EPISODE_CREATE, episodeArgs);
  const episodeId = Number(episode.episodeId);
  const requests: Array<[string, Record<string, unknown>]> = [
    [NOVEL_CREATE, createArgs],
    [
      NOVEL_UPDATE,
      { novelId, expectedRevision: await revisionOf(token, novelId), title: `ชื่อใหม่ ${label} ${tag}`, idempotencyKey: key("novel-update") },
    ],
    [EPISODE_CREATE, episodeArgs],
    [
      EPISODE_UPDATE,
      { episodeId, expectedRevision: await episodeRevisionOf(token, novelId, episodeId), title: `ชื่อตอนใหม่ ${label} ${tag}`, idempotencyKey: key("episode-update") },
    ],
    [BATCH_CREATE, { novelId, episodes: [{ episodeNumber: "2", title: "ตอนที่ 2" }], idempotencyKey: key("batch") }],
  ];
  const applied: Applied[] = [];
  for (const [name, args] of requests) applied.push({ name, args, answer: (await ok(token, name, args)) as Record<string, unknown> });
  return applied;
}

describe("R1 replay after a role change", () => {
  it("an author demoted to a plain account is refused every retry of an earlier write: no stored answer, nothing written", async () => {
    const applied = await applyOneOfEach(f.grantAuthorA, "role");
    const novelId = Number(applied[0]!.answer.novelId);
    const episodesBefore = await episodesOf(novelId);
    const novelsBefore = await novelsTitled(`นิยาย role ${tag}`);
    const ledgerBefore = await ledgerRowsOf(f.authorA.id);

    await setRole(f.authorA, "user");
    try {
      for (const { name, args } of applied) {
        expectNoAnswer(await callTool(f.grantAuthorA, name, args), name, "CATALOG_FORBIDDEN", null);
        expectedAudit.push([name, "CATALOG_FORBIDDEN"]);
      }
    } finally {
      await setRole(f.authorA, "author");
    }
    expect(await episodesOf(novelId)).toEqual(episodesBefore);
    expect(await novelsTitled(`นิยาย role ${tag}`)).toBe(novelsBefore);
    expect(await ledgerRowsOf(f.authorA.id)).toEqual(ledgerBefore);
  }, 60_000);

  it("an administrator demoted to a plain account is refused a retry the same way, and is answered again once restored", async () => {
    const args = { title: `นิยายของผู้ดูแล ${tag}`, idempotencyKey: key("admin-role") };
    const answer = await ok(f.grantAdmin, NOVEL_CREATE, args);
    createdNovelIds.push(Number(answer.novelId));
    await setRole(f.admin, "user");
    try {
      expectNoAnswer(await callTool(f.grantAdmin, NOVEL_CREATE, args), NOVEL_CREATE, "CATALOG_FORBIDDEN", null);
      expectedAudit.push([NOVEL_CREATE, "CATALOG_FORBIDDEN"]);
    } finally {
      await setRole(f.admin, "admin");
    }
    expect(await ok(f.grantAdmin, NOVEL_CREATE, args)).toEqual({ ...answer, replayed: true });
  }, 60_000);

  it("the ledger survives a role change: once the account is an author again, the same retries are replays", async () => {
    const applied = await applyOneOfEach(f.grantAuthorB, "role-back");
    await setRole(f.authorB, "user");
    await setRole(f.authorB, "author");
    for (const { name, args, answer } of applied) {
      expect(await ok(f.grantAuthorB, name, args), name).toEqual({ ...answer, replayed: true });
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 2. after an ownership change
// ---------------------------------------------------------------------------

describe("R1 replay after an ownership change", () => {
  it("the novel moved to another author: the former owner's retries are NOT_FOUND, and the same key is the new owner's own first write", async () => {
    const novelId = f.novelA;
    const episodeId = await insertDraftEpisode(novelId, "401");
    const updateArgs = { novelId, expectedRevision: await revisionOf(f.grantAuthorA, novelId), title: `ชื่อจากเจ้าของเดิม ${tag}`, idempotencyKey: key("ownership-update") };
    await ok(f.grantAuthorA, NOVEL_UPDATE, updateArgs);
    const episodeArgs = { episodeId, expectedRevision: await episodeRevisionOf(f.grantAuthorA, novelId, episodeId), title: `ชื่อตอนจากเจ้าของเดิม ${tag}`, idempotencyKey: key("ownership-episode") };
    await ok(f.grantAuthorA, EPISODE_UPDATE, episodeArgs);

    await setOwner(novelId, f.authorB.id);
    try {
      expectNoAnswer(await callTool(f.grantAuthorA, NOVEL_UPDATE, updateArgs), NOVEL_UPDATE, null, "NOT_FOUND");
      expectedAudit.push([NOVEL_UPDATE, "TENANT_NOT_FOUND"]);
      expectNoAnswer(await callTool(f.grantAuthorA, EPISODE_UPDATE, episodeArgs), EPISODE_UPDATE, null, "NOT_FOUND");
      expectedAudit.push([EPISODE_UPDATE, "TENANT_NOT_FOUND"]);
      // The key is scoped to the account: for the new owner it names a write of its own.
      const own = await ok(f.grantAuthorB, NOVEL_UPDATE, {
        ...updateArgs,
        expectedRevision: await revisionOf(f.grantAuthorB, novelId),
        title: `ชื่อจากเจ้าของใหม่ ${tag}`,
      });
      expect(own).toMatchObject({ replayed: false, title: `ชื่อจากเจ้าของใหม่ ${tag}` });
    } finally {
      await setOwner(novelId, f.authorA.id);
    }
  }, 60_000);

  it("an administrator's own earlier write still replays after the novel changed hands - and writes nothing", async () => {
    const novelId = f.novelB;
    const args = { novelId, expectedRevision: await revisionOf(f.grantAdmin, novelId), description: `เรื่องย่อจากผู้ดูแล ${tag}`, idempotencyKey: key("admin-ownership") };
    const first = await ok(f.grantAdmin, NOVEL_UPDATE, args);
    await setOwner(novelId, f.authorA.id);
    try {
      const rowBefore = (await getTestDb().select().from(novels).where(eq(novels.id, novelId)))[0];
      expect(await ok(f.grantAdmin, NOVEL_UPDATE, args)).toEqual({ ...first, replayed: true });
      expect((await getTestDb().select().from(novels).where(eq(novels.id, novelId)))[0]).toEqual(rowBefore);
    } finally {
      await setOwner(novelId, f.authorB.id);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 3. when the target is gone, or is no longer a draft
// ---------------------------------------------------------------------------

describe("R1 replay when the target is gone, or is no longer a draft", () => {
  it("the episode was deleted: the retry is NOT_FOUND, not the stored answer", async () => {
    const episodeId = await insertDraftEpisode(f.novelB, "411");
    const args = { episodeId, expectedRevision: await episodeRevisionOf(f.grantAuthorB, f.novelB, episodeId), title: `ชื่อตอนที่ถูกลบ ${tag}`, idempotencyKey: key("deleted-episode") };
    await ok(f.grantAuthorB, EPISODE_UPDATE, args);
    await db.deleteEpisode(episodeId);
    expectNoAnswer(await callTool(f.grantAuthorB, EPISODE_UPDATE, args), EPISODE_UPDATE, null, "NOT_FOUND");
    expectedAudit.push([EPISODE_UPDATE, "TENANT_NOT_FOUND"]);
  }, 60_000);

  it("the novel was deleted: a retry of its update and a retry of a batch into it are NOT_FOUND, and nothing is recreated", async () => {
    const novelId = await insertNovel(f.authorB, "deleted");
    const updateArgs = { novelId, expectedRevision: await revisionOf(f.grantAuthorB, novelId), title: `นิยาย deleted ${tag}`, idempotencyKey: key("deleted-novel") };
    await ok(f.grantAuthorB, NOVEL_UPDATE, updateArgs);
    const batchArgs = { novelId, episodes: [{ episodeNumber: "1", title: "ตอนในนิยายที่ถูกลบ" }], idempotencyKey: key("deleted-batch") };
    await ok(f.grantAuthorB, BATCH_CREATE, batchArgs);
    expect(await episodesOf(novelId)).toHaveLength(1);

    // The whole novel, the way the website deletes one: episodes first.
    for (const row of await episodesOf(novelId)) await db.deleteEpisode(row.id);
    await db.deleteNovel(novelId);
    forgetNovel(novelId);

    expectNoAnswer(await callTool(f.grantAuthorB, NOVEL_UPDATE, updateArgs), NOVEL_UPDATE, null, "NOT_FOUND");
    expectedAudit.push([NOVEL_UPDATE, "TENANT_NOT_FOUND"]);
    expectNoAnswer(await callTool(f.grantAuthorB, BATCH_CREATE, batchArgs), BATCH_CREATE, null, "NOT_FOUND");
    expectedAudit.push([BATCH_CREATE, "TENANT_NOT_FOUND"]);
    expect(await novelsTitled(`นิยาย deleted ${tag}`)).toBe(0);
    expect(await episodesOf(novelId)).toHaveLength(0);
  }, 60_000);

  it("a novel that was created and then deleted: the retry is still answered with the first answer - the write did happen - and nothing is created again", async () => {
    const args = { title: `นิยายที่สร้างแล้วลบ ${tag}`, idempotencyKey: key("recreate") };
    const first = await ok(f.grantAuthorB, NOVEL_CREATE, args);
    await db.deleteNovel(Number(first.novelId));
    expect(await novelsTitled(args.title)).toBe(0);
    expect(await ok(f.grantAuthorB, NOVEL_CREATE, args)).toEqual({ ...first, replayed: true });
    expect(await novelsTitled(args.title)).toBe(0);
  }, 60_000);

  it("the novel was published from the website: a retry of an applied update is its stored answer, and a new update is NOVEL_NOT_DRAFT", async () => {
    const novelId = f.novelAdmin;
    const args = { novelId, expectedRevision: await revisionOf(f.grantAdmin, novelId), title: `ชื่อก่อนเผยแพร่ ${tag}`, idempotencyKey: key("published-novel") };
    const first = await ok(f.grantAdmin, NOVEL_UPDATE, args);
    await db.updateNovel(novelId, { publicationStatus: "published" });
    try {
      expect(await ok(f.grantAdmin, NOVEL_UPDATE, args)).toEqual({ ...first, replayed: true });
      const fresh = await callTool(f.grantAdmin, NOVEL_UPDATE, { ...args, expectedRevision: await revisionOf(f.grantAdmin, novelId), idempotencyKey: key("published-novel-new") });
      expect([fresh.errorCode, fresh.marker, fresh.result]).toEqual([null, "CONFLICT", { code: "NOVEL_NOT_DRAFT" }]);
      expectedAudit.push([NOVEL_UPDATE, "NOVEL_NOT_DRAFT"]);
    } finally {
      await db.updateNovel(novelId, { publicationStatus: "archived" });
    }
  }, 60_000);

  it("the episode was published from the website: a retry is its stored answer, and a new update is EPISODE_NOT_DRAFT", async () => {
    const episodeId = await insertDraftEpisode(f.novelB, "421");
    const args = { episodeId, expectedRevision: await episodeRevisionOf(f.grantAuthorB, f.novelB, episodeId), title: `ชื่อก่อนเผยแพร่ตอน ${tag}`, idempotencyKey: key("published-episode") };
    const first = await ok(f.grantAuthorB, EPISODE_UPDATE, args);
    await db.updateEpisode(episodeId, { isPublished: true, content: "เนื้อหาเว็บ" });
    expect(await ok(f.grantAuthorB, EPISODE_UPDATE, args)).toEqual({ ...first, replayed: true });
    const fresh = await callTool(f.grantAuthorB, EPISODE_UPDATE, { ...args, expectedRevision: await episodeRevisionOf(f.grantAuthorB, f.novelB, episodeId), idempotencyKey: key("published-episode-new") });
    expect([fresh.errorCode, fresh.marker, fresh.result]).toEqual([null, "CONFLICT", { code: "EPISODE_NOT_DRAFT" }]);
    expectedAudit.push([EPISODE_UPDATE, "EPISODE_NOT_DRAFT"]);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 4. the ledger in the account lifecycle
// ---------------------------------------------------------------------------

describe("R1 the ledger in the account lifecycle", () => {
  it("a ledger row alone blocks the hard deletion of the account - it is assessed as the account's own data", async () => {
    const target = await createTestUser({ role: "user", name: `002C-R1 delete target ${tag}` });
    createdUserIds.push(target.id);
    expect(await db.getAdminUserDeleteAssessment(target.id, getTestDb())).toEqual({ userId: target.id, canDelete: true, blockers: [] });
    await insertLedgerRow(target.id);
    const assessment = await db.getAdminUserDeleteAssessment(target.id, getTestDb());
    expect(assessment.canDelete).toBe(false);
    expect(assessment.blockers).toEqual([{ table: LEDGER_TABLE, reference: "Plugin Catalog Write Requests", count: 1, category: "user_owned" }]);
  }, 30_000);

  it("a ledger row blocks account recovery - it is user-owned data", async () => {
    const holder = await accountWithOneLedgerRow("recovery holder");
    const findings = await db.findAccountRecoveryUserOwnedData(holder.id, 0, getTestDb());
    expect(findings).toEqual([{ table: LEDGER_TABLE, count: 1 }]);
    const empty = await createTestUser({ role: "user", name: `002C-R1 empty ${tag}` });
    createdUserIds.push(empty.id);
    expect((await db.findAccountRecoveryUserOwnedData(empty.id, 0, getTestDb())).map(finding => finding.table)).not.toContain(LEDGER_TABLE);
  }, 30_000);

  it("a merge that would move ledger rows onto another account is refused as UNSUPPORTED_OWNERSHIP_DOMAIN, and nothing moves", async () => {
    const source = await accountWithOneLedgerRow("merge source");
    const target = await createTestUser({ role: "user", name: `002C-R1 merge target ${tag}` });
    createdUserIds.push(target.id);
    const inventory = await db.findAccountMergeTableInventory(source.id, target.id, getTestDb());
    expect(inventory.find(row => row.table === LEDGER_TABLE)).toMatchObject({ sourceCount: 1, targetCount: 0 });
    await getTestDb().transaction(async (tx: any) => {
      await expect(reconcileAccountMergeOwnedDataCore({ scopeId: 0, sourceUserId: source.id, targetUserId: target.id }, tx)).rejects.toMatchObject({
        code: "UNSUPPORTED_OWNERSHIP_DOMAIN",
      });
    });
    expect(await ledgerRowsOf(source.id)).toHaveLength(1);
    expect(await ledgerRowsOf(target.id)).toHaveLength(0);
  }, 30_000);

  it("a real write through the plugin has the same effect for the writer: deletion blocked, recovery blocked, merge refused", async () => {
    const writer = await createTestUser({ role: "author", name: `002C-R1 real writer ${tag}` });
    createdUserIds.push(writer.id);
    const token = (await consent(writer, await harness.createTestPluginClient(ALL_SCOPES), ALL_SCOPES, "approve", "002C")).accessToken;
    const stranger = await createTestUser({ role: "user", name: `002C-R1 stranger ${tag}` });
    createdUserIds.push(stranger.id);

    const ledgerBlockers = async () => (await db.getAdminUserDeleteAssessment(writer.id, getTestDb())).blockers.filter(blocker => blocker.table === LEDGER_TABLE);
    expect(await ledgerBlockers()).toEqual([]);
    const created = await ok(token, NOVEL_CREATE, { title: `นิยายของนักเขียนจริง ${tag}`, idempotencyKey: key("real-writer") });
    createdNovelIds.push(Number(created.novelId));
    expect(await ledgerBlockers()).toEqual([{ table: LEDGER_TABLE, reference: "Plugin Catalog Write Requests", count: 1, category: "user_owned" }]);
    expect((await db.findAccountRecoveryUserOwnedData(writer.id, 0, getTestDb())).map(finding => finding.table)).toContain(LEDGER_TABLE);
    expect((await db.findAccountMergeTableInventory(writer.id, stranger.id, getTestDb())).find(row => row.table === LEDGER_TABLE)?.sourceCount).toBe(1);
    await getTestDb().transaction(async (tx: any) => {
      await expect(reconcileAccountMergeOwnedDataCore({ scopeId: 0, sourceUserId: writer.id, targetUserId: stranger.id }, tx)).rejects.toMatchObject({
        code: "UNSUPPORTED_OWNERSHIP_DOMAIN",
      });
    });
  }, 60_000);

  it("the ledger goes only with the account: deleting the account deletes its rows", async () => {
    const holder = await accountWithOneLedgerRow("cascade");
    expect(await ledgerRowsOf(holder.id)).toHaveLength(1);
    await getTestDb().delete(users).where(eq(users.id, holder.id));
    forgetUser(holder.id);
    expect(await ledgerRowsOf(holder.id)).toHaveLength(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 5. retention
// ---------------------------------------------------------------------------

describe("R1 retention: why a ledger row is never pruned by age", () => {
  it("while the row exists, a late retry of a create is a replay and creates nothing", async () => {
    const args = { title: `นิยายที่ retry ${tag}`, idempotencyKey: key("retained") };
    const first = await ok(f.grantAuthorB, NOVEL_CREATE, args);
    expect(await ok(f.grantAuthorB, NOVEL_CREATE, args)).toEqual({ ...first, replayed: true });
    expect(await novelsTitled(args.title)).toBe(1);
  }, 30_000);

  it("with the row pruned, the very same retry creates a SECOND novel - which is why create rows are never pruned", async () => {
    const args = { title: `นิยายที่ถูก prune ${tag}`, idempotencyKey: key("pruned") };
    const first = await ok(f.grantAuthorB, NOVEL_CREATE, args);
    expect(await pruneLedgerRow(args.idempotencyKey)).toBe(1);
    const second = await ok(f.grantAuthorB, NOVEL_CREATE, args);
    expect(second).toMatchObject({ replayed: false });
    expect(second.novelId).not.toBe(first.novelId);
    expect(await novelsTitled(args.title)).toBe(2);
  }, 30_000);

  it("with the row pruned, a retry of an update is refused by the revision - the update cannot be applied twice", async () => {
    const novelId = f.novelA;
    const args = { novelId, expectedRevision: await revisionOf(f.grantAuthorA, novelId), title: `ชื่อก่อน prune ${tag}`, idempotencyKey: key("pruned-update") };
    await ok(f.grantAuthorA, NOVEL_UPDATE, args);
    expect(await pruneLedgerRow(args.idempotencyKey)).toBe(1);
    const retry = await callTool(f.grantAuthorA, NOVEL_UPDATE, args);
    expect([retry.errorCode, retry.marker, retry.result]).toEqual([null, "CONFLICT", { code: "REVISION_CONFLICT" }]);
    expect((await getTestDb().select({ title: novels.title }).from(novels).where(eq(novels.id, novelId)))[0]?.title).toBe(`ชื่อก่อน prune ${tag}`);
    expectedAudit.push([NOVEL_UPDATE, "REVISION_CONFLICT"]);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 6. the audit trail of this file's refusals
// ---------------------------------------------------------------------------

describe("R1 safe audit of the refusals above", () => {
  it("records each refusal as a deny naming the tool and a fixed reason - never a stored answer or an argument", async () => {
    const rows = await getTestDb()
      .select({ eventType: pluginAuditLogs.eventType, safeMetadata: pluginAuditLogs.safeMetadata })
      .from(pluginAuditLogs)
      .where(inArray(pluginAuditLogs.clientId, harness.clientIds));
    const recorded: Array<[string, string]> = [];
    // The consent flow writes its own audit events for these clients; the tool records are the two event types here.
    const toolRecords = rows.filter(row => row.eventType === "mcp_tool_allowed" || row.eventType === "mcp_tool_denied");
    expect(toolRecords.length).toBeGreaterThan(expectedAudit.length);
    for (const row of toolRecords) {
      const metadata = JSON.parse(row.safeMetadata) as Record<string, unknown>;
      // Two keys, always: the tool and one of the fixed reasons - nothing else can be in a record.
      expect(Object.keys(metadata).sort(), row.safeMetadata).toEqual(["capability", "reason"]);
      expect(FIXED_REASONS.has(String(metadata.reason)), row.safeMetadata).toBe(true);
      if (row.eventType === "mcp_tool_denied") recorded.push([String(metadata.capability), String(metadata.reason)]);
    }
    const recordedKeys = recorded.map(pair => pair.join(":"));
    for (const pair of expectedAudit) expect(recordedKeys, pair.join(":")).toContain(pair.join(":"));
    for (const row of rows) expect(row.safeMetadata).not.toContain(tag);
  }, 30_000);
});

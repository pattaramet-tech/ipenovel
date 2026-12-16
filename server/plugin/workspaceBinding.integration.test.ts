import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, max, sql } from "drizzle-orm";
import { createHash } from "node:crypto";

// IPE-PLUGIN-002D integration + security suite - Workspace Binding & Catalog
// Integration through the real plugin MCP surface against a real database:
//
//   1. a bind creates exactly the rows the website's bind creates (the binding
//      row, its synthetic source, its five migration-ownership rows) and
//      changes nothing else - not the novel, not an episode;
//   2. a pair is bound at most once: a repeated bind writes nothing, and one
//      idempotency key is one write (the 002C ledger);
//   3. an unbind closes the link and deletes nothing; binding again opens it;
//   4. two proofs on every write - the Workspace (owner or editor) and the
//      novel (the catalog rule) - so a binding never crosses accounts, and a
//      refusal is the same NOT_FOUND for what does not exist;
//   5. concurrent requests: many first binds of one pair make one binding,
//      many retries of one key make one write, and a bind the website is
//      committing at the same moment is absorbed by the unique index;
//   6. the writes sit behind their own scope; the read behind novel:read;
//   7. the website and the plugin agree on one binding;
//   8. the whole editorial workflow runs through the plugin on a novel it
//      created itself - and no step publishes, or edits a published episode;
//   9. nothing here touches an entitlement or financial row.
//   10. (IPE-PLUGIN-002D-R1) a CLOSED binding - unlinked or paused - discloses
//       the binding's metadata and nothing of the novel, to every member grade;
//       access is decided on the rows as they are, after the token was issued;
//       an idempotency key outlives the server.
//
// Every call goes through the real OAuth flow and the real HTTP transport.
// Only synthetic rows are used, and everything this file created is removed.
// Every assertion is scoped to the rows this file owns: a gate job runs many
// suites on ONE database.

const envSetup = vi.hoisted(() => {
  process.env.PLUGIN_FOUNDATION_ENABLED = "true";
  if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "plugin-002d-binding-secret-0123456789abcdef";
  if (!process.env.VITE_APP_ID) process.env.VITE_APP_ID = "ipenovel-plugin-002d-binding-app";
});
void envSetup;

import {
  episodes,
  novels,
  pluginAuditLogs,
  pluginCatalogWriteRequests,
  pluginOAuthAuthorizations,
  pluginOAuthClients,
  users,
  workspaceEditorialReviewCheckpoints,
  workspaceEditorialReviewIssues,
  workspaceMembers,
  workspaceMigrationRegistry,
  workspaceNovelStoryDocuments,
  workspaceNovelStoryEntries,
  workspaceNovels,
  workspaceReadOnlyBindings,
  workspaceWorkspaces,
} from "../../drizzle/schema";
import { COOKIE_NAME } from "@shared/const";
import { ENV } from "../_core/env";
import { sdk } from "../_core/sdk";
import { getTestDb } from "../test-helpers/testDb";
import { createTestEpisode, createTestNovel, createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import {
  PLUGIN_TEST_REDIRECT_URI,
  createPluginMcpHarness,
  pluginTestChallenge,
  pluginTestChallengeParam,
  sortedScopes,
  type PluginTestClient,
  type ToolRead,
} from "../test-helpers/pluginMcpHarness";
import { PLUGIN_PERMISSION_SCOPES } from "./controlPlane";
import { computePkceS256Challenge, generatePluginOpaqueToken } from "./crypto";
import { workspaceBindingWriteBarrier } from "./mcp/bindingWrite";
import { bindPublicationNovel, getWorkspaceDetail, unbindPublicationNovel } from "../workspace/service";

/** The public address the harness server pretends to have while the discovery documents are read. */
const PUBLIC_BASE_URL = "https://ipenovel.example";

const OLD_SCOPES =
  "identity:read workspace:read novel:read pack:read chapter:read draft:read draft:write checker:read checker:run story:read story:write review:read review:write catalog:read episode:read episode_content:read catalog:write episode:write";
const ALL_SCOPES = `${OLD_SCOPES} workspace:write`;

/** The thirty-eight tools that existed before 002D, each under the scope it had then. */
const OLD_TOOLS: Record<string, string> = {
  "identity.whoami": "identity:read",
  "workspace.list": "workspace:read",
  "workspace.get": "workspace:read",
  "novel.list": "novel:read",
  "novel.get": "novel:read",
  "pack.list": "pack:read",
  "pack.get": "pack:read",
  "chapter.list": "chapter:read",
  "chapter.get": "chapter:read",
  "chapter.read": "chapter:read",
  "continuity.scan": "chapter:read",
  "draft.get": "draft:read",
  "checker.get": "checker:read",
  "draft.edit": "draft:write",
  "checker.run": "checker:run",
  "story_standards.get": "story:read",
  "story_standards.set": "story:write",
  "novel_memory.get": "story:read",
  "novel_memory.set": "story:write",
  "story_data.list": "story:read",
  "story_data.upsert": "story:write",
  "issue.list": "review:read",
  "issue.log": "review:write",
  "issue.update": "review:write",
  "review_checkpoint.get": "review:read",
  "review_checkpoint.set": "review:write",
  "catalog.novel.list": "catalog:read",
  "catalog.novel.get": "catalog:read",
  "catalog.category.list": "catalog:read",
  "catalog.episode.list": "episode:read",
  "catalog.episode.get": "episode:read",
  "catalog.episode.read": "episode_content:read",
  "catalog.episode.scan": "episode:read",
  "catalog.novel.create_draft": "catalog:write",
  "catalog.novel.update_draft": "catalog:write",
  "catalog.episode.create_draft": "episode:write",
  "catalog.episode.update_draft": "episode:write",
  "catalog.episode.batch_create_drafts": "episode:write",
};

const tag = uniqueTestTag("d002bi");
const harness = createPluginMcpHarness();
const { callTool, ok } = harness;

const BIND = "workspace.binding.bind";
const UNBIND = "workspace.binding.unbind";
const GET = "workspace.binding.get";
const WRITES = [BIND, UNBIND] as const;

const createdUserIds: number[] = [];
const createdNovelIds: number[] = [];
const createdWorkspaceIds: number[] = [];
const createdEpisodeIds: number[] = [];
let keyCounter = 0;
const key = (purpose: string) => `002d-${purpose}-${tag}-${(keyCounter += 1)}`;

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** What an in-band tenant miss reads like. */
const NOT_FOUND = { marker: "NOT_FOUND", errorCode: null, result: null };

type Role = "owner" | "editor" | "reviewer" | "viewer";

type Fixture = {
  /** An author: the owner of the Workspace wsA. */
  authorA: TestUserFixture;
  /** An author: an editor of wsA. */
  authorC: TestUserFixture;
  /** An author who is not a member of wsA at all. */
  authorB: TestUserFixture;
  /** Authors with a read-grade membership of wsA. */
  reviewerA: TestUserFixture;
  viewerA: TestUserFixture;
  /** An editor of wsA whose account has no catalog access (role user). */
  plainEditor: TestUserFixture;
  /** An administrator who is an editor of wsA, and one who is not a member of any Workspace here. */
  adminMember: TestUserFixture;
  adminOutsider: TestUserFixture;
  wsA: number;
  /** Owned by adminOutsider; no author here is a member of it. */
  wsAdmin: number;
  novelA: number;
  novelC: number;
  novelB: number;
  novelR: number;
  novelV: number;
  /** A novel that has no author at all - only an administrator may bind it. */
  novelLegacy: number;
  clientAll: PluginTestClient;
  clientAllOther: PluginTestClient;
  clientOld: PluginTestClient;
  clientBindingOnly: PluginTestClient;
  /** Links holding every scope. */
  grantA: string;
  grantC: string;
  grantB: string;
  grantReviewer: string;
  grantViewer: string;
  grantPlain: string;
  grantAdminMember: string;
  grantAdminOutsider: string;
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

async function insertNovel(owner: TestUserFixture | null, label: string): Promise<number> {
  const novel = await createTestNovel({ title: `002D ${label} ${tag}`, publicationStatus: "archived" });
  createdNovelIds.push(novel.id);
  if (owner) await getTestDb().update(novels).set({ authorUserId: owner.id }).where(eq(novels.id, novel.id));
  return novel.id;
}

async function insertWorkspace(label: string, owner: TestUserFixture, members: Array<{ user: TestUserFixture; role: Role }>): Promise<number> {
  const db = getTestDb();
  const result: any = await db.insert(workspaceWorkspaces).values({ name: `002D ${label} ${tag}`, ownerUserId: owner.id });
  const workspaceId = Number(result?.[0]?.insertId ?? result?.insertId);
  createdWorkspaceIds.push(workspaceId);
  // What the website's createWorkspace writes: the Workspace and its owner's membership row.
  await db.insert(workspaceMembers).values([
    { workspaceId, userId: owner.id, role: "owner" as const, status: "active" as const },
    ...members.map(member => ({ workspaceId, userId: member.user.id, role: member.role, status: "active" as const })),
  ]);
  return workspaceId;
}

/** Everything a pair consists of - scoped to the pair, never a whole table. */
async function pairRows(workspaceId: number, novelId: number) {
  const db = getTestDb();
  const bindings = await db
    .select({ id: workspaceNovels.id, status: workspaceNovels.status, version: workspaceNovels.version })
    .from(workspaceNovels)
    .where(and(eq(workspaceNovels.workspaceId, workspaceId), eq(workspaceNovels.novelId, novelId)));
  const ids = bindings.map(binding => binding.id);
  const sources = ids.length === 0 ? [] : await db.select().from(workspaceReadOnlyBindings).where(inArray(workspaceReadOnlyBindings.workspaceNovelId, ids));
  const registry = ids.length === 0 ? [] : await db.select().from(workspaceMigrationRegistry).where(inArray(workspaceMigrationRegistry.workspaceNovelId, ids));
  return { bindings, sources, registry };
}

async function novelRow(novelId: number) {
  const rows = await getTestDb().select().from(novels).where(eq(novels.id, novelId));
  return rows[0] ?? null;
}

/** The ledger rows of one key, written by one account. */
async function ledgerFor(actorUserId: number, idempotencyKey: string) {
  return getTestDb()
    .select()
    .from(pluginCatalogWriteRequests)
    .where(and(eq(pluginCatalogWriteRequests.actorUserId, actorUserId), eq(pluginCatalogWriteRequests.idempotencyKey, idempotencyKey.toLowerCase())));
}

type AuditRow = { eventType: string; safeMetadata: string };

/** The tool audit records of this file's clients. The audit is written behind the call, so the read waits for `minimum`. */
async function auditRecords(minimum: number): Promise<AuditRow[]> {
  const db = getTestDb();
  let rows: AuditRow[] = [];
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const all = await db
      .select({ eventType: pluginAuditLogs.eventType, safeMetadata: pluginAuditLogs.safeMetadata })
      .from(pluginAuditLogs)
      .where(inArray(pluginAuditLogs.clientId, harness.clientIds));
    rows = all.filter(row => row.eventType === "mcp_tool_allowed" || row.eventType === "mcp_tool_denied");
    if (rows.length >= minimum) break;
    await pause(100);
  }
  return rows;
}

async function auditCount(): Promise<number> {
  return (await auditRecords(0)).length;
}

/** The records a call appended after `before`, for one tool, as [eventType, reason]. */
async function toolAuditSince(capability: string, before: number): Promise<Array<[string, string]>> {
  const rows = await auditRecords(before + 1);
  const recorded: Array<[string, string]> = [];
  for (const row of rows.slice(before)) {
    const metadata = JSON.parse(row.safeMetadata) as { capability?: string; reason?: string };
    if (metadata.capability === capability) recorded.push([row.eventType, String(metadata.reason)]);
  }
  return recorded;
}

async function missingNovelId(): Promise<number> {
  const rows = await getTestDb().select({ value: max(novels.id) }).from(novels);
  return Number(rows[0]?.value ?? 0) + 1_000_000;
}

async function missingWorkspaceId(): Promise<number> {
  const rows = await getTestDb().select({ value: max(workspaceWorkspaces.id) }).from(workspaceWorkspaces);
  return Number(rows[0]?.value ?? 0) + 1_000_000;
}

/** A signed-in session of one fixture user, for the authorize endpoint. */
async function sessionCookie(user: TestUserFixture): Promise<string> {
  const token = await sdk.signSession({ openId: user.openId, appId: process.env.VITE_APP_ID ?? "", name: `002D ${user.id}` });
  return `${COOKIE_NAME}=${token}`;
}

beforeAll(async () => {
  await harness.start();

  const authorA = await createTestUser({ role: "author", name: `002D author A ${tag}` });
  const authorC = await createTestUser({ role: "author", name: `002D author C ${tag}` });
  const authorB = await createTestUser({ role: "author", name: `002D author B ${tag}` });
  const reviewerA = await createTestUser({ role: "author", name: `002D reviewer ${tag}` });
  const viewerA = await createTestUser({ role: "author", name: `002D viewer ${tag}` });
  const plainEditor = await createTestUser({ role: "user", name: `002D plain editor ${tag}` });
  const adminMember = await createTestUser({ role: "admin", name: `002D admin member ${tag}` });
  const adminOutsider = await createTestUser({ role: "admin", name: `002D admin outsider ${tag}` });
  createdUserIds.push(authorA.id, authorC.id, authorB.id, reviewerA.id, viewerA.id, plainEditor.id, adminMember.id, adminOutsider.id);

  const wsA = await insertWorkspace("studio", authorA, [
    { user: authorC, role: "editor" },
    { user: reviewerA, role: "reviewer" },
    { user: viewerA, role: "viewer" },
    { user: plainEditor, role: "editor" },
    { user: adminMember, role: "editor" },
  ]);
  const wsAdmin = await insertWorkspace("back-office", adminOutsider, []);

  const novelA = await insertNovel(authorA, "novel A");
  const novelC = await insertNovel(authorC, "novel C");
  const novelB = await insertNovel(authorB, "novel B");
  const novelR = await insertNovel(reviewerA, "novel R");
  const novelV = await insertNovel(viewerA, "novel V");
  const novelLegacy = await insertNovel(null, "novel legacy");

  const clientAll = await harness.createTestPluginClient(ALL_SCOPES, "all");
  const clientAllOther = await harness.createTestPluginClient(ALL_SCOPES, "allother");
  const clientOld = await harness.createTestPluginClient(OLD_SCOPES, "old");
  const clientBindingOnly = await harness.createTestPluginClient("workspace:write", "bindonly");
  const link = async (user: TestUserFixture, client: PluginTestClient, scope: string) =>
    (await harness.consent(user, client, scope, "approve", "002D")).accessToken;

  f = {
    authorA,
    authorC,
    authorB,
    reviewerA,
    viewerA,
    plainEditor,
    adminMember,
    adminOutsider,
    wsA,
    wsAdmin,
    novelA,
    novelC,
    novelB,
    novelR,
    novelV,
    novelLegacy,
    clientAll,
    clientAllOther,
    clientOld,
    clientBindingOnly,
    grantA: await link(authorA, clientAll, ALL_SCOPES),
    grantC: await link(authorC, clientAll, ALL_SCOPES),
    grantB: await link(authorB, clientAll, ALL_SCOPES),
    grantReviewer: await link(reviewerA, clientAll, ALL_SCOPES),
    grantViewer: await link(viewerA, clientAll, ALL_SCOPES),
    grantPlain: await link(plainEditor, clientAll, ALL_SCOPES),
    grantAdminMember: await link(adminMember, clientAll, ALL_SCOPES),
    grantAdminOutsider: await link(adminOutsider, clientAll, ALL_SCOPES),
  };
  fingerprintBefore = await entitlementFingerprint();
}, 90_000);

afterAll(async () => {
  const db = getTestDb();
  if (createdUserIds.length > 0) {
    // The plugin rows first: the ledger and the 001E rows name the fixture users.
    await db.delete(pluginAuditLogs).where(inArray(pluginAuditLogs.clientId, harness.clientIds));
    await db.delete(pluginCatalogWriteRequests).where(inArray(pluginCatalogWriteRequests.actorUserId, createdUserIds));
    await db.delete(pluginOAuthAuthorizations).where(inArray(pluginOAuthAuthorizations.clientId, harness.clientIds));
    await db.delete(pluginOAuthClients).where(inArray(pluginOAuthClients.clientId, harness.clientIds));
  }
  if (createdWorkspaceIds.length > 0) {
    const bindingIds = (
      await db.select({ id: workspaceNovels.id }).from(workspaceNovels).where(inArray(workspaceNovels.workspaceId, createdWorkspaceIds))
    ).map(row => row.id);
    if (bindingIds.length > 0) {
      await db.delete(workspaceNovelStoryDocuments).where(inArray(workspaceNovelStoryDocuments.workspaceNovelId, bindingIds));
      await db.delete(workspaceNovelStoryEntries).where(inArray(workspaceNovelStoryEntries.workspaceNovelId, bindingIds));
      await db.delete(workspaceEditorialReviewIssues).where(inArray(workspaceEditorialReviewIssues.workspaceNovelId, bindingIds));
      await db.delete(workspaceEditorialReviewCheckpoints).where(inArray(workspaceEditorialReviewCheckpoints.workspaceNovelId, bindingIds));
    }
    // The bindings, their sources and their ownership rows cascade with the Workspace.
    await db.delete(workspaceWorkspaces).where(inArray(workspaceWorkspaces.id, createdWorkspaceIds));
  }
  if (createdNovelIds.length > 0) {
    const ownEpisodes = await db.select({ id: episodes.id }).from(episodes).where(inArray(episodes.novelId, createdNovelIds));
    await deleteFixtures({ episodeIds: [...ownEpisodes.map(row => row.id), ...createdEpisodeIds], novelIds: createdNovelIds });
  }
  if (createdUserIds.length > 0) await deleteFixtures({ userIds: createdUserIds });
  await harness.stop();
}, 60_000);

// ---------------------------------------------------------------------------
// 1-3. the binding itself: what a bind writes, what a repeat writes, what an unbind keeps
// ---------------------------------------------------------------------------

describe("002D binding - what is written, and what is not", () => {
  it("a bind creates exactly the rows the website's bind creates, and changes nothing else", async () => {
    const before = await novelRow(f.novelC);
    const firstKey = key("create");
    const answer = await ok(f.grantC, BIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: firstKey });
    expect(answer).toEqual({
      workspaceId: f.wsA,
      novelId: f.novelC,
      workspaceNovelId: expect.any(Number),
      status: "active",
      created: true,
      previousStatus: "none",
      replayed: false,
    });

    const rows = await pairRows(f.wsA, f.novelC);
    expect(rows.bindings).toEqual([{ id: answer.workspaceNovelId, status: "active", version: 1 }]);
    expect(rows.sources).toEqual([
      expect.objectContaining({
        workspaceNovelId: answer.workspaceNovelId,
        sourceKind: "synthetic",
        sourceKey: `publication-novel:${f.novelC}`,
        displayName: `Synthetic source for 002D novel C ${tag}`,
        role: "source",
        sequence: 1,
        status: "active",
      }),
    ]);
    // Five capabilities, owned by Sheets until a cutover, changed by the caller - the website's rows.
    expect(rows.registry.map(row => [row.capability, row.owner, row.cutoverEpoch, row.changedBy]).sort()).toEqual([
      ["ai_queue", "sheets", 0, f.authorC.id],
      ["checker", "sheets", 0, f.authorC.id],
      ["export", "sheets", 0, f.authorC.id],
      ["kanban", "sheets", 0, f.authorC.id],
      ["publish", "sheets", 0, f.authorC.id],
    ]);

    // The novel is not changed - binding is not publishing, and not an edit.
    expect(await novelRow(f.novelC)).toEqual(before);

    // From now on the tenant tools of that Workspace reach the novel.
    const listed = await ok(f.grantC, "novel.list", { workspaceId: f.wsA });
    expect(listed.novels).toEqual(expect.arrayContaining([expect.objectContaining({ workspaceId: f.wsA, novelId: f.novelC, workspaceNovelId: answer.workspaceNovelId })]));
    expect(await ok(f.grantViewer, "novel.get", { workspaceId: f.wsA, novelId: f.novelC })).toMatchObject({ novelId: f.novelC });
    // And no other Workspace does.
    expect(await callTool(f.grantAdminOutsider, "novel.get", { workspaceId: f.wsAdmin, novelId: f.novelC })).toMatchObject(NOT_FOUND);

    // The write is on the 002C ledger: one row, naming the tool and the novel.
    const ledger = await ledgerFor(f.authorC.id, firstKey);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      clientId: f.clientAll.clientId,
      capability: BIND,
      novelId: f.novelC,
      payloadSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it("a pair is bound at most once: a repeated bind writes nothing, and one idempotency key is one write", async () => {
    const createKey = key("create");
    const first = await ok(f.grantC, BIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: createKey });
    const rowsBefore = await pairRows(f.wsA, f.novelC);

    // Another key, the same pair: nothing to do, and nothing written.
    const again = await ok(f.grantC, BIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: key("again") });
    expect(again).toEqual({ ...first, created: false, previousStatus: "active", replayed: false });
    expect(await pairRows(f.wsA, f.novelC)).toEqual(rowsBefore);

    // The same key and the same arguments: the first answer again, marked as a replay.
    const replay = await ok(f.grantC, BIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: createKey });
    expect(replay).toEqual({ ...first, replayed: true });

    // The same key with other arguments is a conflict - and binds nothing. The
    // other arguments are ones this caller MAY use (their own Workspace and
    // novel): arguments they may not use are refused by the authorization
    // first, like any other call, and never reported as a conflict.
    const wsC = await insertWorkspace("own", f.authorC, []);
    const ownNovel = await insertNovel(f.authorC, "novel own");
    const conflict = await callTool(f.grantC, BIND, { workspaceId: wsC, novelId: ownNovel, idempotencyKey: createKey });
    expect(conflict).toMatchObject({ marker: "CONFLICT", errorCode: null, result: { code: "IDEMPOTENCY_CONFLICT" } });
    expect((await pairRows(wsC, ownNovel)).bindings).toEqual([]);
    // Arguments the caller may not use are the ordinary refusal, whatever key they carry.
    expect(await callTool(f.grantC, BIND, { workspaceId: f.wsA, novelId: f.novelA, idempotencyKey: createKey })).toMatchObject(NOT_FOUND);

    // Upper and lower case are the same key.
    const upper = await ok(f.grantC, BIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: createKey.toUpperCase() });
    expect(upper).toEqual({ ...first, replayed: true });

    // A key belongs to one tool: using it for the unbind is another write, not a conflict.
    const unbound = await ok(f.grantC, UNBIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: createKey });
    expect(unbound).toMatchObject({ status: "unlinked", replayed: false });
    await ok(f.grantC, BIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: key("reopen") });

    // And to one client: the same key from another client is a new write, never a replay.
    const otherClient = (await harness.consent(f.authorC, f.clientAllOther, ALL_SCOPES, "approve", "002D")).accessToken;
    const elsewhere = await ok(otherClient, BIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: createKey });
    expect(elsewhere).toMatchObject({ created: false, previousStatus: "active", replayed: false });
    // The ledger holds exactly what happened under this key and this account:
    // the bind, the unbind (another tool), and the other client's bind.
    const capabilities = (await ledgerFor(f.authorC.id, createKey)).map(row => row.capability).sort();
    expect(capabilities).toEqual([BIND, BIND, UNBIND]);
  });

  it("an unbind closes the link and deletes nothing; binding again opens the same binding, with its knowledge", async () => {
    await ok(f.grantC, "novel_memory.set", {
      workspaceId: f.wsA,
      novelId: f.novelC,
      upsert: [{ key: "synopsis", content: "kept across an unbind" }],
    });
    const bound = (await pairRows(f.wsA, f.novelC)).bindings[0]!;

    const unbound = await ok(f.grantC, UNBIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: key("unbind") });
    expect(unbound).toEqual({ workspaceId: f.wsA, novelId: f.novelC, workspaceNovelId: bound.id, status: "unlinked", replayed: false });

    // The row stays - unlinked, one version on - with its source and its ownership.
    const rows = await pairRows(f.wsA, f.novelC);
    expect(rows.bindings).toEqual([{ id: bound.id, status: "unlinked", version: bound.version + 1 }]);
    expect(rows.sources).toHaveLength(1);
    expect(rows.registry).toHaveLength(5);

    // The editorial tools no longer reach the novel in that Workspace.
    expect(await callTool(f.grantC, "novel.get", { workspaceId: f.wsA, novelId: f.novelC })).toMatchObject(NOT_FOUND);
    expect(await callTool(f.grantC, "novel_memory.get", { workspaceId: f.wsA, novelId: f.novelC })).toMatchObject(NOT_FOUND);
    const listed = await ok(f.grantViewer, "novel.list", { workspaceId: f.wsA });
    expect((listed.novels as Array<{ novelId: number }>).filter(novel => novel.novelId === f.novelC)).toEqual([]);

    // The novel itself is untouched in the catalog.
    expect(await ok(f.grantC, "catalog.novel.get", { novelId: f.novelC })).toMatchObject({ novelId: f.novelC });

    // There is nothing to unbind.
    expect(await callTool(f.grantC, UNBIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: key("unbind-again") })).toMatchObject({
      marker: "CONFLICT",
      errorCode: null,
      result: { code: "BINDING_NOT_ACTIVE" },
    });

    // Binding again reopens the same binding: same row, no second source, no second ownership.
    const reopened = await ok(f.grantC, BIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: key("rebind") });
    expect(reopened).toMatchObject({ workspaceNovelId: bound.id, created: false, previousStatus: "unlinked", status: "active" });
    const after = await pairRows(f.wsA, f.novelC);
    expect(after.bindings).toHaveLength(1);
    expect(after.sources).toHaveLength(1);
    expect(after.registry).toHaveLength(5);

    // And the knowledge written before the unbind is still there.
    expect(await ok(f.grantC, "novel_memory.get", { workspaceId: f.wsA, novelId: f.novelC })).toMatchObject({
      entries: [{ key: "synopsis", content: "kept across an unbind" }],
    });
  });
});

// ---------------------------------------------------------------------------
// 4. the status read
// ---------------------------------------------------------------------------

describe("002D workspace.binding.get", () => {
  it("answers none for a pair that was never bound - without summarizing a novel that is not the Workspace's to show", async () => {
    const never = await ok(f.grantC, GET, { workspaceId: f.wsA, novelId: f.novelB });
    expect(never).toEqual({ workspaceId: f.wsA, novelId: f.novelB, workspaceNovelId: null, status: "none", version: null, novel: null });
  });

  it("answers the binding with its status, its row and the novel the way novel.get summarizes it", async () => {
    const bound = (await pairRows(f.wsA, f.novelC)).bindings[0]!;
    const answer = await ok(f.grantViewer, GET, { workspaceId: f.wsA, novelId: f.novelC });
    expect(answer).toEqual({
      workspaceId: f.wsA,
      novelId: f.novelC,
      workspaceNovelId: bound.id,
      status: bound.status,
      version: bound.version,
      novel: {
        workspaceId: f.wsA,
        novelId: f.novelC,
        title: `002D novel C ${tag}`,
        slug: expect.any(String),
        publicationStatus: "archived",
        storyStatus: "ongoing",
      },
    });
  });

  it("tells an unlinked binding from a pair that was never bound - and, since IPE-PLUGIN-002D-R1, no longer describes the novel", async () => {
    await ok(f.grantC, UNBIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: key("get-unlinked") });
    const read = await callTool(f.grantC, GET, { workspaceId: f.wsA, novelId: f.novelC });
    expect(read.result).toEqual({ workspaceId: f.wsA, novelId: f.novelC, workspaceNovelId: expect.any(Number), status: "unlinked", version: expect.any(Number), novel: null });
    for (const undisclosed of [`002D novel C ${tag}`, (await novelRow(f.novelC))!.slug]) expect(read.wire).not.toContain(undisclosed);
    await ok(f.grantC, BIND, { workspaceId: f.wsA, novelId: f.novelC, idempotencyKey: key("get-rebind") });
  });

  it("a Workspace the caller cannot see is the ordinary NOT_FOUND", async () => {
    // The owner of wsA is not a member of the back-office Workspace.
    expect(await callTool(f.grantA, GET, { workspaceId: f.wsAdmin, novelId: f.novelA })).toMatchObject(NOT_FOUND);
    expect(await callTool(f.grantA, GET, { workspaceId: await missingWorkspaceId(), novelId: f.novelA })).toMatchObject(NOT_FOUND);
  });
});

// ---------------------------------------------------------------------------
// 5. authorization: the two proofs
// ---------------------------------------------------------------------------

describe("002D authorization - a binding never crosses accounts", () => {
  type Answer = "WORKSPACE_FORBIDDEN" | "CATALOG_FORBIDDEN" | "NOT_FOUND";
  type Refusal = { name: string; token: string; novelId: number; answer: Answer };

  /** Who cannot bind into wsA, and how each one is refused - the Workspace is decided first, so a low-grade member learns nothing about novels. */
  const refusals = (): Refusal[] => [
    { name: "a reviewer of the Workspace", token: f.grantReviewer, novelId: f.novelR, answer: "WORKSPACE_FORBIDDEN" },
    { name: "a reviewer of the Workspace naming another author's novel", token: f.grantReviewer, novelId: f.novelB, answer: "WORKSPACE_FORBIDDEN" },
    { name: "a viewer of the Workspace", token: f.grantViewer, novelId: f.novelV, answer: "WORKSPACE_FORBIDDEN" },
    { name: "an editor whose account has no catalog access", token: f.grantPlain, novelId: f.novelLegacy, answer: "CATALOG_FORBIDDEN" },
    { name: "an author who is not a member of the Workspace", token: f.grantB, novelId: f.novelB, answer: "NOT_FOUND" },
    { name: "an author naming another author's novel", token: f.grantC, novelId: f.novelB, answer: "NOT_FOUND" },
    { name: "an author naming a novel that has no author", token: f.grantC, novelId: f.novelLegacy, answer: "NOT_FOUND" },
    { name: "an administrator who is not a member of the Workspace", token: f.grantAdminOutsider, novelId: f.novelB, answer: "NOT_FOUND" },
  ];

  it.each([BIND, UNBIND])("%s refuses whoever cannot decide both the Workspace and the novel - writes nothing, and records why", async tool => {
    for (const refusal of refusals()) {
      const auditBefore = await auditCount();
      const read = await callTool(refusal.token, tool, { workspaceId: f.wsA, novelId: refusal.novelId, idempotencyKey: key(`refuse-${tool}`) });
      if (refusal.answer === "NOT_FOUND") {
        expect(read, refusal.name).toMatchObject(NOT_FOUND);
      } else {
        expect(read, refusal.name).toMatchObject({ marker: null, result: null, errorCode: refusal.answer });
      }
      expect((await pairRows(f.wsA, refusal.novelId)).bindings, refusal.name).toEqual([]);
      // Every refusal leaves one record: the tool and one fixed reason - never an id, a key or a message.
      const expected: Answer | "TENANT_NOT_FOUND" = refusal.answer === "NOT_FOUND" ? "TENANT_NOT_FOUND" : refusal.answer;
      expect(await toolAuditSince(tool, auditBefore), refusal.name).toEqual([["mcp_tool_denied", expected]]);
    }
  });

  it("a novel that does not exist and a novel that is not the caller's are the same answer, byte for byte", async () => {
    const missing = await missingNovelId();
    for (const tool of [BIND, UNBIND]) {
      const args = { workspaceId: f.wsA, idempotencyKey: key("oracle") };
      const gone = await callTool(f.grantC, tool, { ...args, novelId: missing });
      const foreign = await callTool(f.grantC, tool, { ...args, novelId: f.novelB });
      expect(foreign.marker, tool).toBe("NOT_FOUND");
      expect(foreign.wire, tool).toBe(gone.wire);
    }
    // The status read has no catalog rule by design: in a Workspace the caller
    // can see, a novel that does not exist and one that is not the caller's
    // are both "none" - the same answer, and no novel data in either.
    for (const novelId of [missing, f.novelB]) {
      expect(await ok(f.grantC, GET, { workspaceId: f.wsA, novelId })).toEqual({ workspaceId: f.wsA, novelId, workspaceNovelId: null, status: "none", version: null, novel: null });
    }
    // The same for a Workspace: one that does not exist and one the caller is not in.
    for (const tool of [BIND, GET]) {
      const base = { novelId: f.novelC };
      const args = tool === BIND ? { ...base, idempotencyKey: key("oracle") } : base;
      const gone = await callTool(f.grantC, tool, { ...args, workspaceId: await missingWorkspaceId() });
      const foreign = await callTool(f.grantC, tool, { ...args, workspaceId: f.wsAdmin });
      expect(gone.marker, tool).toBe("NOT_FOUND");
      expect(foreign.marker, tool).toBe("NOT_FOUND");
      expect(foreign.wire, tool).toBe(gone.wire);
    }
  });

  it("an administrator who is an editor of the Workspace may bind another author's novel - and only an administrator may then unbind it", async () => {
    const answer = await ok(f.grantAdminMember, BIND, { workspaceId: f.wsA, novelId: f.novelB, idempotencyKey: key("admin-bind") });
    expect(answer).toMatchObject({ status: "active", created: true, previousStatus: "none" });
    // The novel's own author, who is not a member of the Workspace, sees nothing of it.
    expect(await callTool(f.grantB, GET, { workspaceId: f.wsA, novelId: f.novelB })).toMatchObject(NOT_FOUND);
    // Another author of the Workspace cannot take the binding out - it is not their novel.
    expect(await callTool(f.grantC, UNBIND, { workspaceId: f.wsA, novelId: f.novelB, idempotencyKey: key("author-unbind") })).toMatchObject(NOT_FOUND);
    expect((await pairRows(f.wsA, f.novelB)).bindings[0]).toMatchObject({ status: "active" });
    // The administrator can.
    expect(await ok(f.grantAdminMember, UNBIND, { workspaceId: f.wsA, novelId: f.novelB, idempotencyKey: key("admin-unbind") })).toMatchObject({ status: "unlinked" });
  });

  it("only an administrator may bind a novel that has no author", async () => {
    expect(await ok(f.grantAdminMember, BIND, { workspaceId: f.wsA, novelId: f.novelLegacy, idempotencyKey: key("legacy") })).toMatchObject({ created: true });
  });
});

describe("002D authorization - decided on the rows as they are at the call, never on the link", () => {
  const membershipOf = (workspaceId: number, userId: number) => and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId));

  it("a member who was demoted, suspended or removed after the link was issued is refused by the row as it is now", async () => {
    const novel = await insertNovel(f.authorC, "novel demoted");
    const db = getTestDb();
    const changes = [
      { role: "viewer" as const, status: "active" as const },
      { role: "editor" as const, status: "suspended" as const },
      { role: "editor" as const, status: "invited" as const },
      { role: "editor" as const, status: "removed" as const },
    ];
    for (const change of changes) {
      await db.update(workspaceMembers).set(change).where(membershipOf(f.wsA, f.authorC.id));
      const read = await callTool(f.grantC, BIND, { workspaceId: f.wsA, novelId: novel, idempotencyKey: key("demoted") });
      const label = JSON.stringify(change);
      expect(read, label).toMatchObject(change.status === "active" ? { marker: null, result: null, errorCode: "WORKSPACE_FORBIDDEN" } : NOT_FOUND);
      expect((await pairRows(f.wsA, novel)).bindings, label).toEqual([]);
    }
    await db.update(workspaceMembers).set({ role: "editor", status: "active" }).where(membershipOf(f.wsA, f.authorC.id));
    expect(await ok(f.grantC, BIND, { workspaceId: f.wsA, novelId: novel, idempotencyKey: key("restored") })).toMatchObject({ created: true });
  });

  it("a Workspace that was suspended is refused, and bound once it is back", async () => {
    const ws = await insertWorkspace("suspended", f.authorA, []);
    const novel = await insertNovel(f.authorA, "novel suspended");
    const db = getTestDb();
    await db.update(workspaceWorkspaces).set({ status: "suspended" }).where(eq(workspaceWorkspaces.id, ws));
    expect(await callTool(f.grantA, BIND, { workspaceId: ws, novelId: novel, idempotencyKey: key("suspended") })).toMatchObject(NOT_FOUND);
    await db.update(workspaceWorkspaces).set({ status: "active" }).where(eq(workspaceWorkspaces.id, ws));
    expect(await ok(f.grantA, BIND, { workspaceId: ws, novelId: novel, idempotencyKey: key("resumed") })).toMatchObject({ created: true });
  });

  it("an account whose catalog role was taken away after the link was issued decides no novel any more", async () => {
    const novel = await insertNovel(f.authorA, "novel demoted role");
    const db = getTestDb();
    await db.update(users).set({ role: "user" }).where(eq(users.id, f.authorA.id));
    try {
      expect(await callTool(f.grantA, BIND, { workspaceId: f.wsA, novelId: novel, idempotencyKey: key("role") })).toMatchObject({
        marker: null,
        result: null,
        errorCode: "CATALOG_FORBIDDEN",
      });
      expect((await pairRows(f.wsA, novel)).bindings).toEqual([]);
    } finally {
      await db.update(users).set({ role: "author" }).where(eq(users.id, f.authorA.id));
    }
  });
});

// ---------------------------------------------------------------------------
// 6. concurrent requests
// ---------------------------------------------------------------------------

describe("002D concurrent requests", () => {
  const RACERS = 8;

  it("many first binds of one pair at once make ONE binding - one row, one source, one ownership - and only one of them reports creating it", async () => {
    const novel = await insertNovel(f.authorA, "novel race");
    // Two accounts that may both bind this novel - its author (the owner of
    // the Workspace) and an administrator who is one of its editors - so the
    // only lock all of them share is the one on the pair.
    const tokens = [f.grantA, f.grantAdminMember];
    const reads = await Promise.all(
      Array.from({ length: RACERS }, (_, index) => callTool(tokens[index % tokens.length]!, BIND, { workspaceId: f.wsA, novelId: novel, idempotencyKey: key(`race-${index}`) }))
    );
    const answers: Array<Record<string, unknown>> = [];
    for (const read of reads) {
      expect(read, JSON.stringify(read)).toMatchObject({ marker: null, errorCode: null });
      answers.push(read.result!);
    }
    expect(answers.filter(answer => answer.created === true)).toHaveLength(1);
    expect(answers.filter(answer => answer.created === false && answer.previousStatus === "active")).toHaveLength(RACERS - 1);
    const bindingIds = new Set(answers.map(answer => answer.workspaceNovelId));
    expect(bindingIds.size).toBe(1);
    const rows = await pairRows(f.wsA, novel);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.sources).toHaveLength(1);
    expect(rows.registry).toHaveLength(5);
  });

  it("many retries of one key at once are ONE write: one ledger row, one first answer, the rest replays of it", async () => {
    const novel = await insertNovel(f.authorA, "novel replay");
    const sameKey = key("race-same");
    const reads = await Promise.all(
      Array.from({ length: RACERS }, () => callTool(f.grantA, BIND, { workspaceId: f.wsA, novelId: novel, idempotencyKey: sameKey }))
    );
    const answers = reads.map(read => {
      expect(read, JSON.stringify(read)).toMatchObject({ marker: null, errorCode: null });
      return read.result!;
    });
    expect(answers.filter(answer => answer.replayed === false)).toHaveLength(1);
    expect(answers.filter(answer => answer.replayed === true)).toHaveLength(RACERS - 1);
    expect(answers.every(answer => answer.workspaceNovelId === answers[0]!.workspaceNovelId)).toBe(true);
    expect(await ledgerFor(f.authorA.id, sameKey)).toHaveLength(1);
    expect((await pairRows(f.wsA, novel)).bindings).toHaveLength(1);
  });

  it("binds of different novels into one Workspace at once all succeed", async () => {
    const ids: number[] = [];
    for (let index = 0; index < 6; index += 1) ids.push(await insertNovel(f.authorA, `novel parallel ${index}`));
    const reads = await Promise.all(
      ids.map(novelId => callTool(f.grantA, BIND, { workspaceId: f.wsA, novelId, idempotencyKey: key("parallel") }))
    );
    for (const read of reads) {
      expect(read, JSON.stringify(read)).toMatchObject({ marker: null, errorCode: null, result: { created: true, previousStatus: "none", status: "active" } });
    }
    for (const novelId of ids) expect((await pairRows(f.wsA, novelId)).bindings).toHaveLength(1);
  });

  it("a bind the WEBSITE is committing at the same moment: the unique index refuses this one, it runs again, and answers created false", async () => {
    const ws = await insertWorkspace("race-site", f.adminOutsider, []);
    const novel = await insertNovel(f.authorA, "novel race site");
    await getTestDb().insert(workspaceMembers).values({ workspaceId: ws, userId: f.authorA.id, role: "editor", status: "active" });
    const siteKey = key("race-site");

    // The barrier runs inside the plugin's transaction after it has read
    // "no binding" for the pair: there the website - which takes no lock at
    // all - binds the same pair and commits.
    let entered = 0;
    workspaceBindingWriteBarrier.afterPairLock = async () => {
      entered += 1;
      await bindPublicationNovel({ actorUserId: f.adminOutsider.id, workspaceId: ws, novelId: novel });
    };
    let read: ToolRead | undefined;
    try {
      read = await callTool(f.grantA, BIND, { workspaceId: ws, novelId: novel, idempotencyKey: siteKey });
    } finally {
      workspaceBindingWriteBarrier.afterPairLock = undefined;
    }

    expect(entered).toBe(1);
    expect(read).toMatchObject({ marker: null, errorCode: null, result: { created: false, previousStatus: "active", replayed: false } });
    // Still exactly one binding - the website's - and this call's key is on the ledger once.
    const rows = await pairRows(ws, novel);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.sources).toHaveLength(1);
    expect(rows.registry).toHaveLength(5);
    expect(await ledgerFor(f.authorA.id, siteKey)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 7. OAuth scope enforcement
// ---------------------------------------------------------------------------

describe("002D OAuth scope enforcement", () => {
  it("a link holding the eighteen earlier scopes cannot bind or unbind: both answer the challenge of workspace:write, and nothing is written", async () => {
    const old = (await harness.consent(f.authorC, f.clientOld, OLD_SCOPES, "approve", "002D")).accessToken;
    const novel = await insertNovel(f.authorC, "novel old scopes");
    for (const tool of [BIND, UNBIND]) {
      const read = await callTool(old, tool, { workspaceId: f.wsA, novelId: novel, idempotencyKey: key(`old-${tool}`) });
      expect(read.errorCode, tool).toBe("INSUFFICIENT_SCOPE");
      const challenge = pluginTestChallenge(read);
      expect(pluginTestChallengeParam(challenge, "scope"), tool).toBe("workspace:write");
      expect(pluginTestChallengeParam(challenge, "error"), tool).toBe("insufficient_scope");
    }
    expect((await pairRows(f.wsA, novel)).bindings).toEqual([]);
    // The status read is a novel read: the earlier scopes reach it.
    expect(await ok(old, GET, { workspaceId: f.wsA, novelId: f.novelC })).toMatchObject({ workspaceId: f.wsA, novelId: f.novelC });
  });

  it("workspace:write alone is enough to bind and unbind - and reaches no status read, no tenant read and no catalog or knowledge write", async () => {
    const only = (await harness.consent(f.authorC, f.clientBindingOnly, "workspace:write", "approve", "002D")).accessToken;
    const novel = await insertNovel(f.authorC, "novel scope only");
    expect(await ok(only, BIND, { workspaceId: f.wsA, novelId: novel, idempotencyKey: key("only-bind") })).toMatchObject({ created: true });
    expect(await ok(only, UNBIND, { workspaceId: f.wsA, novelId: novel, idempotencyKey: key("only-unbind") })).toMatchObject({ status: "unlinked" });

    const refused: Array<[string, Record<string, unknown>, string]> = [
      [GET, { workspaceId: f.wsA, novelId: f.novelC }, "novel:read"],
      ["novel.list", { workspaceId: f.wsA }, "novel:read"],
      ["novel_memory.set", { workspaceId: f.wsA, novelId: f.novelC, upsert: [{ key: "k", content: "v" }] }, "story:write"],
      ["catalog.novel.create_draft", { title: "ไม่ถึงตรงนี้", idempotencyKey: key("only-catalog") }, "catalog:write"],
      ["catalog.episode.create_draft", { novelId: novel, episodeNumber: "1", title: "ตอนที่ 1", idempotencyKey: key("only-episode") }, "episode:write"],
    ];
    for (const [tool, args, scope] of refused) {
      const read = await callTool(only, tool, args);
      expect(read.errorCode, tool).toBe("INSUFFICIENT_SCOPE");
      expect(pluginTestChallengeParam(pluginTestChallenge(read), "scope"), tool).toBe(scope);
    }
    // Nothing of what was refused was written: no novel, no memory entry, no episode.
    expect(await getTestDb().select({ id: novels.id }).from(novels).where(eq(novels.title, "ไม่ถึงตรงนี้"))).toEqual([]);
    expect(await ok(f.grantC, "novel_memory.get", { workspaceId: f.wsA, novelId: f.novelC })).toMatchObject({
      entries: [{ key: "synopsis", content: "kept across an unbind" }],
    });
    expect((await pairRows(f.wsA, f.novelC)).bindings).toHaveLength(1);
  });

  it("a client registered before this release cannot be authorized for workspace:write: the authorize endpoint answers invalid_scope", async () => {
    const verifier = generatePluginOpaqueToken();
    const state = uniqueTestTag("state");
    const response = await fetch(
      `${harness.baseUrl}/api/plugin/oauth/authorize?${new URLSearchParams({
        client_id: f.clientOld.clientId,
        redirect_uri: PLUGIN_TEST_REDIRECT_URI,
        response_type: "code",
        response_mode: "query",
        scope: "identity:read workspace:write",
        state,
        code_challenge: computePkceS256Challenge(verifier),
        code_challenge_method: "S256",
      })}`,
      { headers: { cookie: await sessionCookie(f.authorC) }, redirect: "manual" }
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error?: string }).error).toBe("invalid_scope");
    // The same request without the new scope is the consent page, as before.
    const again = await fetch(
      `${harness.baseUrl}/api/plugin/oauth/authorize?${new URLSearchParams({
        client_id: f.clientOld.clientId,
        redirect_uri: PLUGIN_TEST_REDIRECT_URI,
        response_type: "code",
        response_mode: "query",
        scope: "identity:read novel:read",
        state: uniqueTestTag("state"),
        code_challenge: computePkceS256Challenge(generatePluginOpaqueToken()),
        code_challenge_method: "S256",
      })}`,
      { headers: { cookie: await sessionCookie(f.authorC) }, redirect: "manual" }
    );
    expect(again.status).toBe(200);
  });

  it("the discovery documents name nineteen scopes, and tools/list forty-one tools - the thirty-eight earlier ones under their earlier scopes", async () => {
    // The documents exist only while the deployment's public base URL is configured.
    const configured = ENV.pluginPublicBaseUrl;
    ENV.pluginPublicBaseUrl = PUBLIC_BASE_URL;
    try {
      const base = harness.baseUrl;
      const document = await fetch(`${base}/.well-known/oauth-protected-resource/api/plugin/mcp`);
      const resource = (await document.json()) as { scopes_supported: string[] };
      const metadata = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as { scopes_supported: string[] };
      expect(document.status).toBe(200);
      expect(sortedScopes(resource.scopes_supported.join(" "))).toEqual(sortedScopes(ALL_SCOPES));
      expect(sortedScopes(metadata.scopes_supported.join(" "))).toEqual(sortedScopes(ALL_SCOPES));
    } finally {
      ENV.pluginPublicBaseUrl = configured;
    }
    expect(PLUGIN_PERMISSION_SCOPES).toHaveLength(19);

    const tools = await harness.listTools(f.grantC);
    expect(tools).toHaveLength(41);
    expect(Object.keys(OLD_TOOLS)).toHaveLength(38);
    for (const tool of tools) {
      const name = String(tool.name);
      const expected = OLD_TOOLS[name] ?? (name === "workspace.binding.get" ? "novel:read" : "workspace:write");
      expect(tool.securitySchemes, name).toEqual([{ type: "oauth2", scopes: [expected] }]);
    }
    for (const name of Object.keys(OLD_TOOLS)) {
      expect(tools.some(tool => tool.name === name), name).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 8. the website and the plugin agree on one binding
// ---------------------------------------------------------------------------

describe("002D the website and the plugin agree on one binding", () => {
  it("a pair the plugin bound: the website's bind changes nothing, its unbind is what the plugin sees, and each side reopens what the other closed", async () => {
    const novel = await insertNovel(f.authorC, "novel site");
    const target = { workspaceId: f.wsA, novelId: novel };
    const pluginBound = await ok(f.grantC, BIND, { ...target, idempotencyKey: key("site-first") });
    const bindingId = pluginBound.workspaceNovelId as number;
    const rowsBefore = await pairRows(f.wsA, novel);

    // The website (a platform administrator) binds the same pair: its own answer says the binding existed.
    expect(await bindPublicationNovel({ actorUserId: f.adminOutsider.id, workspaceId: f.wsA, novelId: novel })).toEqual({
      workspaceNovelId: bindingId,
      created: false,
    });
    expect(await pairRows(f.wsA, novel)).toEqual(rowsBefore);

    // The website's Workspace page lists the binding the plugin made.
    const detail = await getWorkspaceDetail(f.adminOutsider.id, f.wsA);
    expect(detail.novels.map((row: { novel: { id: number } }) => row.novel.id)).toContain(novel);

    // The website unbinds it; the plugin's status read says so, and its tools no longer reach the novel.
    await unbindPublicationNovel({ actorUserId: f.adminOutsider.id, workspaceId: f.wsA, workspaceNovelId: bindingId });
    expect(await ok(f.grantC, GET, target)).toMatchObject({ status: "unlinked", workspaceNovelId: bindingId });
    expect(await callTool(f.grantC, "novel.get", target)).toMatchObject(NOT_FOUND);

    // The plugin reopens the binding the website closed - the same row.
    expect(await ok(f.grantC, BIND, { ...target, idempotencyKey: key("site-reopen") })).toMatchObject({
      workspaceNovelId: bindingId,
      created: false,
      previousStatus: "unlinked",
    });

    // And the website reopens one the plugin closed.
    await ok(f.grantC, UNBIND, { ...target, idempotencyKey: key("site-unbind") });
    expect(await bindPublicationNovel({ actorUserId: f.adminOutsider.id, workspaceId: f.wsA, novelId: novel })).toEqual({
      workspaceNovelId: bindingId,
      created: false,
    });
    expect(await ok(f.grantC, GET, target)).toMatchObject({ status: "active", workspaceNovelId: bindingId });
    // Through it all: one binding, one source, one ownership.
    const rows = await pairRows(f.wsA, novel);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.sources).toHaveLength(1);
    expect(rows.registry).toHaveLength(5);
  });

  it("a binding the website made first is what the plugin reports and reaches, and the plugin's bind on it writes nothing", async () => {
    const novel = await insertNovel(f.authorA, "novel site first");
    const target = { workspaceId: f.wsA, novelId: novel };
    const site = await bindPublicationNovel({ actorUserId: f.adminOutsider.id, workspaceId: f.wsA, novelId: novel });
    expect(site.created).toBe(true);

    expect(await ok(f.grantA, GET, target)).toMatchObject({ status: "active", workspaceNovelId: site.workspaceNovelId });
    expect(await ok(f.grantA, "novel.get", target)).toMatchObject({ novelId: novel });
    expect(await ok(f.grantA, BIND, { ...target, idempotencyKey: key("site-had-it") })).toMatchObject({
      workspaceNovelId: site.workspaceNovelId,
      created: false,
      previousStatus: "active",
    });
    expect((await pairRows(f.wsA, novel)).sources).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 9. the integrated editorial workflow
// ---------------------------------------------------------------------------

describe("002D integrated editorial workflow - a novel the plugin created, bound, read, reviewed and drafted through the plugin alone", () => {
  it("runs the six steps in order on one link, and never publishes or edits a published episode", async () => {
    const token = f.grantA;

    // 1. Find or create the novel - here a draft the plugin creates itself.
    const created = await ok(token, "catalog.novel.create_draft", { title: `002D workflow ${tag}`, idempotencyKey: key("wf-novel") });
    const novelId = created.novelId as number;
    createdNovelIds.push(novelId);
    const target = { workspaceId: f.wsA, novelId };
    // Before the binding the editorial tools cannot reach the novel.
    expect(await ok(token, GET, target)).toMatchObject({ status: "none", novel: null });
    expect(await callTool(token, "novel_memory.set", { ...target, upsert: [{ key: "k", content: "v" }] })).toMatchObject(NOT_FOUND);

    // 2. Bind it to the Workspace.
    expect(await ok(token, BIND, { ...target, idempotencyKey: key("wf-bind") })).toMatchObject({ status: "active", created: true, previousStatus: "none" });
    expect(await ok(token, "novel.get", target)).toMatchObject({ novelId });

    // 3. The manuscript and its chapter data.
    const batch = await ok(token, "catalog.episode.batch_create_drafts", {
      novelId,
      episodes: [1, 2, 3].map(number => ({ episodeNumber: String(number), title: `ตอนที่ ${number}`, content: `เนื้อหาตอนที่ ${number} จุดเริ่มต้นของเรื่อง` })),
      idempotencyKey: key("wf-episodes"),
    });
    const episodeIds = (batch.episodes as Array<{ episodeId: number }>).map(episode => episode.episodeId);
    createdEpisodeIds.push(...episodeIds);
    expect(episodeIds).toHaveLength(3);
    const list = await ok(token, "catalog.episode.list", { novelId });
    expect(list.episodes).toHaveLength(3);
    const first = await ok(token, "catalog.episode.get", { novelId, episodeId: episodeIds[0] });
    expect(first).toMatchObject({ novelId, episodeId: episodeIds[0], episodeNumber: "1", isPublished: false });
    const page = await ok(token, "catalog.episode.read", { novelId, episodeId: episodeIds[0] });
    expect(page).toMatchObject({ episodeId: episodeIds[0], hasMore: false, nextCursor: null });
    expect(String(page.content)).toContain("เนื้อหาตอนที่ 1");

    // 4. Continuity: the catalog's numbering over the drafts, and the editorial scan of the bound novel.
    expect(await ok(token, "catalog.episode.scan", { novelId })).toMatchObject({ novelId, coverage: expect.objectContaining({ status: "complete" }) });
    expect(await ok(token, "continuity.scan", target)).toMatchObject({ novelId });

    // 5. Novel Memory, story data, an issue and a review checkpoint - all on the binding.
    expect(
      await ok(token, "story_standards.set", {
        ...target,
        document: { language: "ภาษาไทย", pointOfView: "บุคคลที่สาม", tone: "เรียบง่าย", rules: [{ ruleId: "pov", category: "style", statement: "มุมมองบุคคลที่สาม", severity: "error" }] },
      })
    ).toMatchObject({ version: 1 });
    expect(await ok(token, "novel_memory.set", { ...target, upsert: [{ key: "synopsis", content: "จุดเริ่มต้นของเรื่อง" }] })).toMatchObject({ version: 1 });
    expect(
      await ok(token, "story_data.upsert", { ...target, entry: { kind: "character", entryKey: "hero", name: "วีรบุรุษ", summary: "ผู้กล้าของเรื่อง" } })
    ).toMatchObject({ created: true });
    expect(
      await ok(token, "issue.log", {
        ...target,
        idempotencyKey: key("wf-issue"),
        issue: { category: "continuity", severity: "warning", title: "ตัวละครเปลี่ยนสีตา", detail: "ตอนที่ 2 ตัวละครเอมีสีตาเขียว แต่ตอนที่ 1 บอกว่าสีน้ำตาล" },
      })
    ).toMatchObject({ replayed: false, duplicate: false });
    expect(await ok(token, "review_checkpoint.set", { ...target, cursor: { chapterNumber: "2" }, notes: "ตรวจถึงตอนที่ 2" })).toMatchObject({ version: 1 });
    expect(await ok(token, "story_standards.get", target)).toMatchObject({ version: 1 });
    expect(await ok(token, "novel_memory.get", target)).toMatchObject({ version: 1 });
    expect(await ok(token, "story_data.list", target)).toMatchObject({ total: 1 });
    expect(await ok(token, "issue.list", target)).toMatchObject({ total: 1 });
    expect(await ok(token, "review_checkpoint.get", target)).toMatchObject({ version: 1 });

    // 6. Draft episodes under the permission the link holds - against the revision that was read.
    const edited = await ok(token, "catalog.episode.update_draft", {
      episodeId: episodeIds[0]!,
      expectedRevision: first.editorRevision as string,
      title: "ตอนที่ 1 (แก้ไข)",
      idempotencyKey: key("wf-edit"),
    });
    expect(edited).toMatchObject({ episodeId: episodeIds[0], title: "ตอนที่ 1 (แก้ไข)" });
    expect(
      await callTool(token, "catalog.episode.update_draft", {
        episodeId: episodeIds[0]!,
        expectedRevision: first.editorRevision as string,
        title: "เรียงตาม",
        idempotencyKey: key("wf-stale"),
      })
    ).toMatchObject({ marker: "CONFLICT", result: { code: "REVISION_CONFLICT" } });

    // An episode that was published is final for the plugin, whatever revision is sent.
    const published = await createTestEpisode(novelId, { isPublished: true, title: "ตอนที่ 9" });
    createdEpisodeIds.push(published.id);
    expect(
      await callTool(token, "catalog.episode.update_draft", {
        episodeId: published.id,
        expectedRevision: "0".repeat(64),
        title: "แก้ตอนที่เผยแพร่แล้ว",
        idempotencyKey: key("wf-published"),
      })
    ).toMatchObject({ marker: "CONFLICT", result: { code: "EPISODE_NOT_DRAFT" } });

    // And no tool on the link publishes anything.
    const names = (await harness.listTools(token)).map(tool => String(tool.name));
    expect(names.filter(name => /publish/i.test(name))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 10. IPE-PLUGIN-002D-R1 access hardening: what a closed binding discloses, and
//     access decided on the rows as they are - after the token was issued
// ---------------------------------------------------------------------------

describe("002D-R1 a closed binding discloses no novel", () => {
  /** Every grade that can see wsA - each with the token that was issued to it in beforeAll. */
  const members = (): Array<[string, string]> => [
    ["the owner", f.grantA],
    ["an editor", f.grantC],
    ["a reviewer", f.grantReviewer],
    ["a viewer", f.grantViewer],
    ["an editor whose account has no catalog access", f.grantPlain],
    ["an administrator who is an editor", f.grantAdminMember],
  ];
  /** The editorial reads that address a novel through its binding. */
  const EDITORIAL_READS = ["novel.get", "novel_memory.get", "story_standards.get", "story_data.list", "issue.list", "review_checkpoint.get"];

  /** A status read that must be a plain answer; the raw response is returned with it. */
  const answered = async (token: string, target: { workspaceId: number; novelId: number }) => {
    const read = await callTool(token, GET, target);
    expect(read, JSON.stringify(read)).toMatchObject({ marker: null, errorCode: null });
    return read;
  };
  const membershipOf = (userId: number) => and(eq(workspaceMembers.workspaceId, f.wsA), eq(workspaceMembers.userId, userId));

  it("active: every member grade reads the novel - unlinked, and paused: every member grade reads the binding's metadata and novel null - bound again: the novel again", async () => {
    const novel = await insertNovel(f.authorA, "novel closed");
    const target = { workspaceId: f.wsA, novelId: novel };
    const row = (await novelRow(novel))!;
    const facts = [row.title, row.slug, row.publicationStatus, row.storyStatus];
    const summary = { ...target, title: row.title, slug: row.slug, publicationStatus: row.publicationStatus, storyStatus: row.storyStatus };
    const bound = await ok(f.grantA, BIND, { ...target, idempotencyKey: key("r1-bind") });

    // Active: the Workspace's to show, for every grade that can see the Workspace.
    for (const [name, token] of members()) {
      expect((await answered(token, target)).result, name).toEqual({ ...target, workspaceNovelId: bound.workspaceNovelId, status: "active", version: expect.any(Number), novel: summary });
    }

    // Unlinked: the binding's metadata alone. On the wire there is no title, no slug and no status of the novel.
    await ok(f.grantA, UNBIND, { ...target, idempotencyKey: key("r1-unbind") });
    const closed = {
      ...target,
      workspaceNovelId: bound.workspaceNovelId,
      status: "unlinked",
      version: (await pairRows(f.wsA, novel)).bindings[0]!.version,
      novel: null,
    };
    for (const [name, token] of members()) {
      const read = await answered(token, target);
      expect(read.result, name).toEqual(closed);
      for (const fact of facts) expect(read.wire, `${name}: ${fact}`).not.toContain(fact);
    }
    // The editorial reads are closed with it - for the owner as for anyone.
    for (const tool of EDITORIAL_READS) expect(await callTool(f.grantA, tool, target), tool).toMatchObject(NOT_FOUND);
    const listed = (await ok(f.grantViewer, "novel.list", { workspaceId: f.wsA })).novels as Array<{ novelId: number }>;
    expect(listed.filter(entry => entry.novelId === novel)).toEqual([]);

    // Paused: the same answer with the other status. Nothing in the repository pauses a binding today, so the row is set the way the website's own model would.
    const db = getTestDb();
    const bindingId = Number(bound.workspaceNovelId);
    await db.update(workspaceNovels).set({ status: "paused" }).where(eq(workspaceNovels.id, bindingId));
    for (const [name, token] of members()) {
      const read = await answered(token, target);
      expect(read.result, name).toEqual({ ...closed, status: "paused" });
      for (const fact of facts) expect(read.wire, `${name}: ${fact}`).not.toContain(fact);
    }
    expect(await callTool(f.grantA, "novel.get", target)).toMatchObject(NOT_FOUND);
    await db.update(workspaceNovels).set({ status: "unlinked" }).where(eq(workspaceNovels.id, bindingId));

    // Bound again: the same row is active, and the novel is the Workspace's to show again.
    expect(await ok(f.grantA, BIND, { ...target, idempotencyKey: key("r1-rebind") })).toMatchObject({
      workspaceNovelId: bound.workspaceNovelId,
      created: false,
      previousStatus: "unlinked",
      status: "active",
    });
    for (const [name, token] of members()) {
      expect((await answered(token, target)).result, name).toMatchObject({
        ...target,
        workspaceNovelId: bound.workspaceNovelId,
        status: "active",
        novel: { novelId: novel, title: row.title, slug: row.slug },
      });
    }
    expect(await ok(f.grantViewer, "novel.get", target)).toMatchObject({ novelId: novel });
  }, 60_000);

  it("a closed binding is nobody else's business: an account outside the Workspace learns nothing of it, and no title, slug or status of a novel that is not theirs reaches a member", async () => {
    // Author B's novel, bound into wsA by an administrator who is one of its editors.
    const novel = await insertNovel(f.authorB, "novel foreign");
    const target = { workspaceId: f.wsA, novelId: novel };
    const row = (await novelRow(novel))!;
    const facts = [row.title, row.slug, row.publicationStatus, row.storyStatus];
    const bound = await ok(f.grantAdminMember, BIND, { ...target, idempotencyKey: key("r1-foreign-bind") });

    // While the binding is ACTIVE the novel is in the Workspace's editorial scope, as novel.list and novel.get show it to every member. That is the Workspace's own model, and R1 does not change it.
    expect((await answered(f.grantA, target)).result).toMatchObject({ status: "active", novel: { novelId: novel, title: row.title } });
    expect(await ok(f.grantViewer, "novel.get", target)).toMatchObject({ novelId: novel });

    await ok(f.grantAdminMember, UNBIND, { ...target, idempotencyKey: key("r1-foreign-unbind") });

    // Closed: a member who has no catalog access to the novel learns only that a binding row exists - whoever they are in the Workspace.
    for (const [name, token] of members()) {
      const read = await answered(token, target);
      expect(read.result, name).toEqual({ ...target, workspaceNovelId: bound.workspaceNovelId, status: "unlinked", version: expect.any(Number), novel: null });
      for (const fact of facts) expect(read.wire, `${name}: ${fact}`).not.toContain(fact);
    }
    // The novel's own author, who is not a member of the Workspace, sees nothing - not even that the binding exists: the same bytes as for a Workspace that does not exist.
    const gone = await callTool(f.grantB, GET, { workspaceId: await missingWorkspaceId(), novelId: novel });
    const foreign = await callTool(f.grantB, GET, target);
    expect(foreign).toMatchObject(NOT_FOUND);
    expect(foreign.wire).toBe(gone.wire);
    // The catalog rule keeps the novel from the members there as well, and leaves it with its own author.
    expect(await callTool(f.grantC, "catalog.novel.get", { novelId: novel })).toMatchObject(NOT_FOUND);
    expect(await ok(f.grantB, "catalog.novel.get", { novelId: novel })).toMatchObject({ novelId: novel, title: row.title });
  });

  it("the token issued BEFORE a change of membership decides by the row as it is now: a viewer still reads, a suspended, invited or removed member reads nothing, and nobody below editor writes", async () => {
    const novel = await insertNovel(f.authorC, "novel demoted read");
    const target = { workspaceId: f.wsA, novelId: novel };
    const row = (await novelRow(novel))!;
    const facts = [row.title, row.slug];
    const bound = await ok(f.grantC, BIND, { ...target, idempotencyKey: key("r1-late-bind") });
    const db = getTestDb();
    const changes = [
      { name: "demoted to viewer", set: { role: "viewer" as const, status: "active" as const }, visible: true, write: { marker: null, result: null, errorCode: "WORKSPACE_FORBIDDEN" } },
      { name: "suspended", set: { role: "editor" as const, status: "suspended" as const }, visible: false, write: NOT_FOUND },
      { name: "left with the invitation open", set: { role: "editor" as const, status: "invited" as const }, visible: false, write: NOT_FOUND },
      { name: "removed", set: { role: "editor" as const, status: "removed" as const }, visible: false, write: NOT_FOUND },
    ];
    let index = 0;
    try {
      for (const change of changes) {
        await db.update(workspaceMembers).set(change.set).where(membershipOf(f.authorC.id));
        // While the binding is active.
        if (change.visible) {
          expect((await answered(f.grantC, target)).result, change.name).toMatchObject({ status: "active", novel: { novelId: novel, title: row.title } });
        } else {
          expect(await callTool(f.grantC, GET, target), change.name).toMatchObject(NOT_FOUND);
        }
        // An administrator who is an editor of the Workspace - the one account here that may decide both the Workspace and this novel - closes the binding; the same token reads what is left of it.
        await ok(f.grantAdminMember, UNBIND, { ...target, idempotencyKey: key(`r1-late-unbind-${index}`) });
        if (change.visible) {
          const read = await answered(f.grantC, target);
          expect(read.result, change.name).toEqual({ ...target, workspaceNovelId: bound.workspaceNovelId, status: "unlinked", version: expect.any(Number), novel: null });
          for (const fact of facts) expect(read.wire, `${change.name}: ${fact}`).not.toContain(fact);
        } else {
          expect(await callTool(f.grantC, GET, target), change.name).toMatchObject(NOT_FOUND);
        }
        // And writes nothing more, with either tool.
        for (const tool of WRITES) {
          expect(await callTool(f.grantC, tool, { ...target, idempotencyKey: key(`r1-late-${tool}-${index}`) }), `${change.name}: ${tool}`).toMatchObject(change.write);
        }
        // The same administrator opens it again for the next change.
        await ok(f.grantAdminMember, BIND, { ...target, idempotencyKey: key(`r1-late-rebind-${index}`) });
        index += 1;
      }
    } finally {
      await db.update(workspaceMembers).set({ role: "editor", status: "active" }).where(membershipOf(f.authorC.id));
    }
    // An editor again: the same token writes again.
    await ok(f.grantAdminMember, UNBIND, { ...target, idempotencyKey: key("r1-late-final-unbind") });
    expect(await ok(f.grantC, BIND, { ...target, idempotencyKey: key("r1-late-restored") })).toMatchObject({
      workspaceNovelId: bound.workspaceNovelId,
      created: false,
      previousStatus: "unlinked",
    });
  }, 60_000);

  it("the other way round: a viewer promoted to editor writes with the token issued while they were a viewer, and a suspended Workspace answers even its owner nothing until it is back", async () => {
    const novel = await insertNovel(f.viewerA, "novel promoted");
    const target = { workspaceId: f.wsA, novelId: novel };
    const db = getTestDb();
    // Issued while a viewer: no write.
    expect(await callTool(f.grantViewer, BIND, { ...target, idempotencyKey: key("r1-promoted-before") })).toMatchObject({ marker: null, result: null, errorCode: "WORKSPACE_FORBIDDEN" });
    await db.update(workspaceMembers).set({ role: "editor" }).where(membershipOf(f.viewerA.id));
    try {
      // Promoted: that same token binds, reads the novel, unbinds, and reads the metadata.
      expect(await ok(f.grantViewer, BIND, { ...target, idempotencyKey: key("r1-promoted-bind") })).toMatchObject({ created: true });
      expect((await answered(f.grantViewer, target)).result).toMatchObject({ status: "active", novel: { novelId: novel } });
      expect(await ok(f.grantViewer, UNBIND, { ...target, idempotencyKey: key("r1-promoted-unbind") })).toMatchObject({ status: "unlinked" });
      expect((await answered(f.grantViewer, target)).result).toMatchObject({ status: "unlinked", novel: null });
    } finally {
      await db.update(workspaceMembers).set({ role: "viewer" }).where(membershipOf(f.viewerA.id));
    }
    // A viewer again, that token still in hand: the write is refused and the read is a viewer's read.
    expect(await callTool(f.grantViewer, BIND, { ...target, idempotencyKey: key("r1-demoted-again") })).toMatchObject({ marker: null, result: null, errorCode: "WORKSPACE_FORBIDDEN" });
    expect((await answered(f.grantViewer, target)).result).toMatchObject({ status: "unlinked", novel: null });

    // A Workspace that was suspended answers even its owner nothing, until it is active again.
    const own = await insertWorkspace("late suspended", f.authorA, []);
    const ownTarget = { workspaceId: own, novelId: novel };
    await db.update(workspaceWorkspaces).set({ status: "suspended" }).where(eq(workspaceWorkspaces.id, own));
    expect(await callTool(f.grantA, GET, ownTarget)).toMatchObject(NOT_FOUND);
    await db.update(workspaceWorkspaces).set({ status: "active" }).where(eq(workspaceWorkspaces.id, own));
    expect(await ok(f.grantA, GET, ownTarget)).toMatchObject({ status: "none", novel: null });
  });

  it("a novel that changed hands after the token was issued: its former author decides the binding no more, and once the binding is closed learns nothing of the novel", async () => {
    const novel = await insertNovel(f.authorC, "novel handed over");
    const target = { workspaceId: f.wsA, novelId: novel };
    const row = (await novelRow(novel))!;
    const bound = await ok(f.grantC, BIND, { ...target, idempotencyKey: key("r1-hands-bind") });
    const db = getTestDb();
    // The novel becomes author A's.
    await db.update(novels).set({ authorUserId: f.authorA.id }).where(eq(novels.id, novel));
    try {
      // Still in the Workspace's editorial scope while active, as for any member (above).
      expect((await answered(f.grantC, target)).result).toMatchObject({ status: "active" });
      // But its former author - still an editor of the Workspace - cannot move the binding any more: for them the novel is now any other author's.
      for (const tool of WRITES) {
        expect(await callTool(f.grantC, tool, { ...target, idempotencyKey: key(`r1-hands-${tool}`) }), tool).toMatchObject(NOT_FOUND);
      }
      expect((await pairRows(f.wsA, novel)).bindings[0]).toMatchObject({ id: bound.workspaceNovelId, status: "active" });
      // The new author, who owns the Workspace, closes it.
      await ok(f.grantA, UNBIND, { ...target, idempotencyKey: key("r1-hands-unbind") });
      // And the former author's token reads the binding's metadata - never the novel, here or in the catalog.
      const read = await answered(f.grantC, target);
      expect(read.result).toEqual({ ...target, workspaceNovelId: bound.workspaceNovelId, status: "unlinked", version: expect.any(Number), novel: null });
      for (const fact of [row.title, row.slug]) expect(read.wire).not.toContain(fact);
      expect(await callTool(f.grantC, "catalog.novel.get", { novelId: novel })).toMatchObject(NOT_FOUND);
    } finally {
      await db.update(novels).set({ authorUserId: f.authorC.id }).where(eq(novels.id, novel));
    }
  });

  it("an idempotency key outlives the server: a retry after a restart is a replay of the first answer, not a second write", async () => {
    const novel = await insertNovel(f.authorA, "novel durable");
    const args = { workspaceId: f.wsA, novelId: novel, idempotencyKey: key("r1-durable") };
    const first = await ok(f.grantA, BIND, args);
    expect(await ok(f.grantA, BIND, args)).toEqual({ ...first, replayed: true });
    const ledgerBefore = await ledgerFor(f.authorA.id, args.idempotencyKey);
    expect(ledgerBefore).toHaveLength(1);

    // A new server on the same database: nothing a process held in memory survives.
    await harness.stop();
    await harness.start();
    expect(await ok(f.grantA, BIND, args)).toEqual({ ...first, replayed: true });
    expect((await pairRows(f.wsA, novel)).bindings).toHaveLength(1);
    expect(await ledgerFor(f.authorA.id, args.idempotencyKey)).toMatchObject(ledgerBefore.map(entry => ({ capability: entry.capability, novelId: entry.novelId, payloadSha256: entry.payloadSha256 })));

    // The same for the other write, across another restart.
    const unbindArgs = { ...args, idempotencyKey: key("r1-durable-unbind") };
    const unbound = await ok(f.grantA, UNBIND, unbindArgs);
    await harness.stop();
    await harness.start();
    expect(await ok(f.grantA, UNBIND, unbindArgs)).toEqual({ ...unbound, replayed: true });
    // And the key still means ONE set of arguments: with another novel it is the conflict it always was, and nothing is bound.
    const other = await insertNovel(f.authorA, "novel durable other");
    expect(await callTool(f.grantA, BIND, { ...args, novelId: other })).toMatchObject({ marker: "CONFLICT", errorCode: null, result: { code: "IDEMPOTENCY_CONFLICT" } });
    expect((await pairRows(f.wsA, other)).bindings).toEqual([]);
  }, 60_000);

  it("a retry of the key that bound a pair does not undo the unbind that followed: the replay is the first answer again, writes nothing, and names no novel", async () => {
    const novel = await insertNovel(f.authorA, "novel replay closed");
    const target = { workspaceId: f.wsA, novelId: novel };
    const row = (await novelRow(novel))!;
    const bindArgs = { ...target, idempotencyKey: key("r1-replay-bind") };
    const bound = await ok(f.grantA, BIND, bindArgs);
    await ok(f.grantA, UNBIND, { ...target, idempotencyKey: key("r1-replay-unbind") });
    const rowsBefore = await pairRows(f.wsA, novel);

    // The bind's key, retried after the unbind: the ledger's first answer again, marked as a replay - and the binding stays closed.
    const read = await callTool(f.grantA, BIND, bindArgs);
    expect(read.result).toEqual({ ...bound, replayed: true });
    expect(await pairRows(f.wsA, novel)).toEqual(rowsBefore);
    expect((await answered(f.grantA, target)).result).toMatchObject({ status: "unlinked", novel: null });
    // No answer of a binding write names the novel.
    for (const fact of [row.title, row.slug]) expect(read.wire).not.toContain(fact);
  });
});

// ---------------------------------------------------------------------------
// 11. the financial guard
// ---------------------------------------------------------------------------

describe("002D financial integrity", () => {
  it("nothing in this file touched an entitlement or financial table", async () => {
    expect(await entitlementFingerprint()).toBe(fingerprintBefore);
  });
});

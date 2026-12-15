import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Express } from "express";
import express from "express";
import { createServer, type Server } from "node:http";
import { and, eq, inArray } from "drizzle-orm";

// IPE-PLUGIN-001E integration + security suite - AI Editorial Intelligence
// through the plugin MCP surface against the REAL Workspace services and a
// real database: a per-chapter content read with cursor pagination, Story
// Standards + Novel Memory, story data, the Editorial Issue Log, review
// Checkpoints and the continuity scan.
//
// Fixtures are built through createWorkspace / bindPublicationNovel /
// createEditorialEpisodeWorkItem / importEditorialSource, so the drafts carry
// REAL paragraph keys, fingerprints and chapter numbers, and every call goes
// through the real OAuth flow (authorize -> consent -> token) and the real
// HTTP transport - the same path ChatGPT's MCP client uses.
//
//   1. tenant isolation - a foreign, paused, unlinked or unknown resource is
//      always the same in-band NOT_FOUND (no existence oracle), also for admins,
//   2. scope isolation - chapter/story/review reads and writes are separate
//      scopes; the read scope never grants a write,
//   3. role policy - owner/editor write, reviewer/viewer read only,
//   4. draft conflict - a page cursor is bound to one draft version,
//   5. optimistic concurrency + idempotency on every write,
//   6. the continuity scan changes nothing and reuses the existing engines.

const envSetup = vi.hoisted(() => {
  process.env.PLUGIN_FOUNDATION_ENABLED = "true";
  if (!process.env.JWT_SECRET) {
    process.env.JWT_SECRET = "plugin-001e-integration-secret-0123456789abcdef";
  }
  if (!process.env.VITE_APP_ID) {
    process.env.VITE_APP_ID = "ipenovel-plugin-001e-integration-app";
  }
});
void envSetup;

import { COOKIE_NAME } from "@shared/const";
import { sdk } from "../_core/sdk";
import {
  pluginAuditLogs,
  pluginOAuthAuthorizations,
  pluginOAuthClients,
  workspaceEditorialCheckerRuns,
  workspaceEditorialReviewCheckpoints,
  workspaceEditorialReviewIssues,
  workspaceEditorialWorkItems,
  workspaceKanbanCards,
  workspaceMembers,
  workspaceNovelStoryDocuments,
  workspaceNovelStoryEntries,
  workspaceNovels,
  workspaceWorkspaces,
} from "../../drizzle/schema";
import { getTestDb } from "../test-helpers/testDb";
import { createTestNovel, createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import {
  pluginChallengeParam,
  pluginScopeDenialChallenge,
  readPluginScopeDenial,
} from "../test-helpers/pluginScopeDenial";
import { PLUGIN_CAPABILITIES } from "./controlPlane";
import { registerPluginFoundationRoutes } from "./oauth/routes";
import { computePkceS256Challenge, generatePluginOpaqueToken, hashPluginSecret } from "./crypto";
import { bindPublicationNovel, createWorkspace } from "../workspace/service";
import { createEditorialEpisodeWorkItem } from "../workspace/editorialBoard.service";
import { importEditorialSource } from "../workspace/editorialDraft.service";
import type { EditorialSourcePayload } from "../workspace/editorialDraft.domain";

const REDIRECT_URI = "https://chatgpt.example/callback";
const READ_SCOPES = "identity:read workspace:read novel:read pack:read chapter:read story:read review:read";
const WRITE_SCOPES = "story:write review:write";
const EDITORIAL_SCOPES = "draft:read draft:write checker:read checker:run";
const ALL_SCOPES = `${READ_SCOPES} ${WRITE_SCOPES} ${EDITORIAL_SCOPES}`;

let server: Server | undefined;
let baseUrl = "";

const createdUserIds: number[] = [];
const createdClientIds: string[] = [];
const createdNovelIds: number[] = [];
const createdWorkspaceIds: number[] = [];
const createdBindingIds: number[] = [];

type TabSpec = { sourceTabId: string; title: string; paragraphs: string[] };

/** A chapter tab whose first paragraph is its heading, so the import derives the chapter number. */
function chapterTab(number: number, body: string[], sourceTabId = `ch-${number}`): TabSpec {
  return {
    sourceTabId,
    title: `บทที่ ${number}`,
    paragraphs: [`บทที่ ${number} การเดินทาง`, ...body],
  };
}

async function createTestPluginClient(allowedScopes: string) {
  const db = getTestDb();
  const clientId = `plg_${uniqueTestTag("cli")}`;
  const clientSecret = generatePluginOpaqueToken();
  await db.insert(pluginOAuthClients).values({
    clientId,
    clientSecretHash: hashPluginSecret(clientSecret),
    name: `Test client ${clientId}`,
    redirectUris: JSON.stringify([REDIRECT_URI]),
    allowedScopes,
  });
  createdClientIds.push(clientId);
  return { clientId, clientSecret };
}

async function sessionCookie(user: TestUserFixture): Promise<string> {
  const token = await sdk.signSession({
    openId: user.openId,
    appId: process.env.VITE_APP_ID ?? "",
    name: `001E ${user.id}`,
  });
  return `${COOKIE_NAME}=${token}`;
}

async function callTool(
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetch(`${baseUrl}/api/plugin/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  if (response.status !== 200) return { status: response.status, body: null };
  return { status: 200, body: (await response.json()) as Record<string, unknown> };
}

type ToolRead = {
  /** structuredContent of a successful call; { code } of an in-band conflict. */
  result: Record<string, unknown> | null;
  /** In-band failure marker: "NOT_FOUND" | "CONFLICT". */
  marker: string | null;
  /** Protocol-level failure reason: "INVALID_PARAMS" | "INSUFFICIENT_SCOPE" | "EDIT_FORBIDDEN" | ... */
  errorCode: string | null;
};

function readTool(response: { status: number; body: Record<string, unknown> | null }): ToolRead {
  const body = response.body;
  if (!body) return { result: null, marker: `HTTP_${response.status}`, errorCode: null };
  if (body.error) {
    const error = body.error as { code?: number; data?: { reason?: string } };
    return { result: null, marker: null, errorCode: error.data?.reason ?? (error.code === -32602 ? "INVALID_PARAMS" : null) };
  }
  const result = body.result as Record<string, unknown> | undefined;
  if (!result) return { result: null, marker: null, errorCode: null };
  const isError = result.isError === true;
  const text = ((result.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? null) as string | null;
  const structured = (result.structuredContent as Record<string, unknown> | null) ?? null;
  // R4A: a scope denial is in-band too - a failed tool result whose
  // structuredContent only names the missing scope. It is reported by
  // `errorCode`, like the protocol error it replaced, and carries no result.
  if (isError && structured?.code === "INSUFFICIENT_SCOPE") {
    return { result: null, marker: null, errorCode: "INSUFFICIENT_SCOPE" };
  }
  return { result: structured, marker: isError ? text : null, errorCode: isError ? text : null };
}

/** The error message of a protocol-level failure (invalid arguments carry the failing argument). */
function errorMessage(response: { body: Record<string, unknown> | null }): string {
  return String((response.body?.error as { message?: string } | undefined)?.message ?? "");
}

/** A successful call's structured result; fails the test on any other outcome. */
async function ok(token: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const response = await callTool(token, name, args);
  const read = readTool(response);
  if (read.result === null || read.marker !== null || read.errorCode !== null) {
    throw new Error(`${name} did not succeed: ${read.errorCode ?? read.marker ?? "no result"} ${errorMessage(response)}`);
  }
  return read.result;
}

async function runConsentAndExchange(
  user: TestUserFixture,
  client: { clientId: string; clientSecret: string },
  scope: string
): Promise<{ accessToken: string; scope: string }> {
  const cookie = await sessionCookie(user);
  const verifier = generatePluginOpaqueToken();
  const challenge = computePkceS256Challenge(verifier);
  const state = uniqueTestTag("state");
  const authorizeResponse = await fetch(
    `${baseUrl}/api/plugin/oauth/authorize?${new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      response_mode: "query",
      scope,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    })}`,
    { headers: { cookie }, redirect: "manual" }
  );
  expect(authorizeResponse.status).toBe(200);
  const html = await authorizeResponse.text();
  const csrfToken = /name="csrfToken" value="([^"]+)"/.exec(html)![1];
  const consentResponse = await fetch(`${baseUrl}/api/plugin/oauth/authorize/consent`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `${cookie}; plugin_oauth_consent_csrf=${csrfToken}`,
    },
    body: new URLSearchParams({ state, csrfToken, decision: "approve" }).toString(),
    redirect: "manual",
  });
  expect(consentResponse.status).toBe(302);
  const code = new URL(consentResponse.headers.get("location") ?? "").searchParams.get("code");
  expect(code).toBeTruthy();
  const tokenResponse = await fetch(`${baseUrl}/api/plugin/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`,
    },
    body: JSON.stringify({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT_URI }),
  });
  expect(tokenResponse.status).toBe(200);
  const body = (await tokenResponse.json()) as Record<string, unknown>;
  return { accessToken: String(body.access_token), scope: String(body.scope) };
}

async function listTools(accessToken: string): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(`${baseUrl}/api/plugin/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const body = (await response.json()) as { result?: { tools: Array<Record<string, unknown>> } };
  return body.result?.tools ?? [];
}

beforeAll(async () => {
  const app: Express = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false }));
  registerPluginFoundationRoutes(app);
  const started = createServer(app);
  server = started;
  await new Promise<void>(resolve => {
    started.listen(0, "127.0.0.1", () => resolve());
  });
  const address = started.address();
  if (typeof address !== "object" || address === null) throw new Error("no test server address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  const db = getTestDb();
  if (createdClientIds.length > 0) {
    await db.delete(pluginAuditLogs).where(inArray(pluginAuditLogs.clientId, createdClientIds));
    await db.delete(pluginOAuthAuthorizations).where(inArray(pluginOAuthAuthorizations.clientId, createdClientIds));
    await db.delete(pluginOAuthClients).where(inArray(pluginOAuthClients.clientId, createdClientIds));
  }
  // The 001E rows (they would cascade with the workspaces, but their actor
  // columns reference the fixture users, so remove them first, explicitly).
  if (createdBindingIds.length > 0) {
    await db.delete(workspaceNovelStoryDocuments).where(inArray(workspaceNovelStoryDocuments.workspaceNovelId, createdBindingIds));
    await db.delete(workspaceNovelStoryEntries).where(inArray(workspaceNovelStoryEntries.workspaceNovelId, createdBindingIds));
    await db.delete(workspaceEditorialReviewIssues).where(inArray(workspaceEditorialReviewIssues.workspaceNovelId, createdBindingIds));
    await db.delete(workspaceEditorialReviewCheckpoints).where(inArray(workspaceEditorialReviewCheckpoints.workspaceNovelId, createdBindingIds));
  }
  if (createdWorkspaceIds.length > 0) {
    const { workspaceKanbanBoards } = await import("../../drizzle/schema");
    const boardRows = await db
      .select({ boardId: workspaceKanbanBoards.id })
      .from(workspaceKanbanBoards)
      .where(inArray(workspaceKanbanBoards.workspaceId, createdWorkspaceIds));
    const boardIds = boardRows.map(row => row.boardId);
    if (boardIds.length > 0) {
      await db.delete(workspaceKanbanCards).where(inArray(workspaceKanbanCards.boardId, boardIds));
    }
    await db.delete(workspaceWorkspaces).where(inArray(workspaceWorkspaces.id, createdWorkspaceIds));
  }
  if (createdNovelIds.length > 0) {
    await deleteFixtures({ novelIds: [...createdNovelIds] });
  }
  if (createdUserIds.length > 0) {
    await deleteFixtures({ userIds: [...createdUserIds] });
  }
  await new Promise<void>((resolve, reject) =>
    server ? server.close(error => (error ? reject(error) : resolve())) : resolve()
  );
});

describe("plugin AI Editorial Intelligence (001E)", () => {
  let owner: TestUserFixture; // admin, owner of W1
  let editorUser: TestUserFixture; // non-admin, editor member of W1
  let reviewerUser: TestUserFixture; // non-admin, reviewer member of W1
  let viewerUser: TestUserFixture; // non-admin, viewer member of W1
  let outsiderAdmin: TestUserFixture; // admin, NOT a member of W1 (no tenant bypass)
  let tenantB: TestUserFixture; // admin, owner of W2 (another tenant)
  let w1: number;
  let w2: number;
  let novelA: number;
  let novelB: number;
  let bindingA: number;
  let bindingB: number;
  let packMain: number; // 001-003, healthy, chapter 1 is long
  let packGap: number; // 005: chapter 5 + an exact copy of chapter 3
  let packMissing: number; // 010-012 without chapter 11
  let packDuplicate: number; // 020-022 with chapter 20 twice
  let packSwapped: number; // 030-031 in the order 31, 30
  let packB: number;
  let grantOwner: string;
  let grantEditor: string;
  let grantReviewer: string;
  let grantViewer: string;
  let grantOutsider: string;
  let grantB: string;
  let grantReadOnly: string;
  let grantIdentityOnly: string;
  let fullClient: { clientId: string; clientSecret: string };

  const LONG_PARAGRAPH = "ประโยคยาวที่ต้องถูกตัดข้ามหน้าก่อนจบ ".repeat(140);
  const CHAPTER_1 = chapterTab(1, [
    "ประโยคเปิดของบทแรก",
    LONG_PARAGRAPH,
    ...Array.from({ length: 9 }, (_, index) => `ประโยคที่ ${index + 3} ของบทแรก`),
  ]);
  const CHAPTER_2 = chapterTab(2, ["เนื้อหาบทสองประโยคแรก", "เนื้อหาบทสองประโยคที่สอง", "เนื้อหาบทสองประโยคสุดท้าย"]);
  const CHAPTER_3 = chapterTab(3, ["เนื้อหาบทสามที่ถูกคัดลอกทั้งบท", "บทสามจบลงตรงนี้"]);

  async function createPack(input: {
    owner: TestUserFixture;
    workspaceId: number;
    bindingId: number;
    episodeNumber: string;
    tabs: TabSpec[];
  }): Promise<number> {
    const db = getTestDb();
    await createEditorialEpisodeWorkItem({
      actorUserId: input.owner.id,
      workspaceId: input.workspaceId,
      workspaceNovelId: input.bindingId,
      episodeNumber: input.episodeNumber,
      episodeTitle: `แพ็ก ${input.episodeNumber}`,
      price: "45.00",
      isFree: false,
    });
    // The pack just created is the newest work item of the binding.
    const rows = await db
      .select({ id: workspaceEditorialWorkItems.id })
      .from(workspaceEditorialWorkItems)
      .where(eq(workspaceEditorialWorkItems.workspaceNovelId, input.bindingId))
      .orderBy(workspaceEditorialWorkItems.id);
    const workItemId = rows[rows.length - 1]!.id;
    const revision = uniqueTestTag("rev");
    const payload: EditorialSourcePayload = {
      sourceKind: "uploaded_file",
      sourceKey: `uploaded-file:${revision}`,
      mimeType: "text/plain",
      title: "001e-fixture.txt",
      revisionKey: revision,
      tabs: input.tabs.map((tab, index) => ({
        sourceTabId: tab.sourceTabId,
        tabOrder: index,
        title: tab.title,
        paragraphs: tab.paragraphs,
      })),
    };
    const imported = await importEditorialSource({
      actorUserId: input.owner.id,
      workspaceId: input.workspaceId,
      workItemId,
      payload,
    });
    if (!imported.latestDraftId) throw new Error("import produced no draft");
    return workItemId;
  }

  async function createBinding(owner: TestUserFixture, workspaceId: number, title: string) {
    const db = getTestDb();
    const novel = await createTestNovel({ title });
    createdNovelIds.push(novel.id);
    await bindPublicationNovel({ actorUserId: owner.id, workspaceId, novelId: novel.id });
    const [binding] = await db
      .select({ id: workspaceNovels.id })
      .from(workspaceNovels)
      .where(and(eq(workspaceNovels.workspaceId, workspaceId), eq(workspaceNovels.novelId, novel.id)));
    createdBindingIds.push(binding!.id);
    return { novelId: novel.id, bindingId: binding!.id };
  }

  /** The chapters of a pack's latest draft, by the chapter number the import derived. */
  async function chaptersOf(token: string, packId: number, workspaceId = w1) {
    const result = await ok(token, "chapter.list", { workspaceId, packId });
    return (result.chapters as Array<{ chapterId: number; sourceTabId: string; chapterNumber: string | null }>) ?? [];
  }

  async function chapterIdByNumber(token: string, packId: number, chapterNumber: string, workspaceId = w1): Promise<number> {
    const chapter = (await chaptersOf(token, packId, workspaceId)).find(entry => entry.chapterNumber === chapterNumber);
    if (!chapter) throw new Error(`chapter ${chapterNumber} not found in pack ${packId}`);
    return chapter.chapterId;
  }

  /** The stored paragraphs of one chapter, read through the 001D draft.get (the reference for chapter.read). */
  async function storedParagraphs(token: string, packId: number, chapterNumber: string): Promise<string[]> {
    const draft = await ok(token, "draft.get", { workspaceId: w1, packId });
    const tab = (draft.tabs as Array<{ chapterNumber: string | null; paragraphs: Array<{ text: string }> }>).find(
      entry => entry.chapterNumber === chapterNumber
    );
    if (!tab) throw new Error(`tab ${chapterNumber} not found in draft of pack ${packId}`);
    return tab.paragraphs.map(paragraph => paragraph.text);
  }

  async function setBindingStatus(bindingId: number, status: "active" | "paused") {
    await getTestDb().update(workspaceNovels).set({ status }).where(eq(workspaceNovels.id, bindingId));
  }

  function findingsOf(result: Record<string, unknown>) {
    return (
      (result.findings as Array<{
        kind: string;
        severity: string;
        chapterNumbers: string[];
        chapterIds: number[];
        findingKey: string;
      }>) ?? []
    );
  }

  beforeAll(async () => {
    // Workspace services require platform-admin actors for the fixture setup.
    owner = await createTestUser({ role: "admin", name: "Owner A" });
    editorUser = await createTestUser({ name: "Editor" });
    reviewerUser = await createTestUser({ name: "Reviewer" });
    viewerUser = await createTestUser({ name: "Viewer" });
    outsiderAdmin = await createTestUser({ role: "admin", name: "Outsider admin" });
    tenantB = await createTestUser({ role: "admin", name: "Owner B" });
    createdUserIds.push(owner.id, editorUser.id, reviewerUser.id, viewerUser.id, outsiderAdmin.id, tenantB.id);

    const db = getTestDb();
    const created1 = await createWorkspace(owner.id, `W1-${uniqueTestTag("ws")}`);
    w1 = (created1 as unknown as { workspaceId: number }).workspaceId ?? (created1 as { id: number }).id;
    createdWorkspaceIds.push(w1);
    const created2 = await createWorkspace(tenantB.id, `W2-${uniqueTestTag("ws")}`);
    w2 = (created2 as unknown as { workspaceId: number }).workspaceId ?? (created2 as { id: number }).id;
    createdWorkspaceIds.push(w2);

    await db.insert(workspaceMembers).values([
      { workspaceId: w1, userId: editorUser.id, role: "editor", status: "active" },
      { workspaceId: w1, userId: reviewerUser.id, role: "reviewer", status: "active" },
      { workspaceId: w1, userId: viewerUser.id, role: "viewer", status: "active" },
    ]);

    const bindingForA = await createBinding(owner, w1, "นิยาย A");
    novelA = bindingForA.novelId;
    bindingA = bindingForA.bindingId;
    const bindingForB = await createBinding(tenantB, w2, "นิยาย B");
    novelB = bindingForB.novelId;
    bindingB = bindingForB.bindingId;

    packMain = await createPack({ owner, workspaceId: w1, bindingId: bindingA, episodeNumber: "001-003", tabs: [CHAPTER_1, CHAPTER_2, CHAPTER_3] });
    packGap = await createPack({
      owner, workspaceId: w1, bindingId: bindingA, episodeNumber: "005",
      tabs: [chapterTab(5, ["เนื้อหาบทห้า"], "ch-5"), { ...CHAPTER_3, sourceTabId: "ch-3-copy" }],
    });
    packMissing = await createPack({
      owner, workspaceId: w1, bindingId: bindingA, episodeNumber: "010-012",
      tabs: [chapterTab(10, ["เนื้อหาบทสิบ"]), chapterTab(12, ["เนื้อหาบทสิบสอง"])],
    });
    packDuplicate = await createPack({
      owner, workspaceId: w1, bindingId: bindingA, episodeNumber: "020-022",
      tabs: [chapterTab(20, ["เนื้อหาบทยี่สิบ"]), chapterTab(21, ["เนื้อหาบทยี่สิบเอ็ด"]), chapterTab(20, ["อีกบทที่ยี่สิบที่ไม่ใช่บทเดิม"], "ch-20-again")],
    });
    packSwapped = await createPack({
      owner, workspaceId: w1, bindingId: bindingA, episodeNumber: "030-031",
      tabs: [chapterTab(31, ["บทสิบเอ็ดมาก่อน"], "ch-31"), chapterTab(30, ["บทสามสิบมาทีหลัง"], "ch-30")],
    });
    packB = await createPack({
      owner: tenantB, workspaceId: w2, bindingId: bindingB, episodeNumber: "001-002",
      tabs: [chapterTab(1, ["บทของผู้เช่า B"], "b-1"), chapterTab(2, ["บทสองของผู้เช่า B"], "b-2")],
    });

    fullClient = await createTestPluginClient(ALL_SCOPES);
    grantOwner = (await runConsentAndExchange(owner, fullClient, ALL_SCOPES)).accessToken;
    grantEditor = (await runConsentAndExchange(editorUser, fullClient, ALL_SCOPES)).accessToken;
    grantReviewer = (await runConsentAndExchange(reviewerUser, fullClient, ALL_SCOPES)).accessToken;
    grantViewer = (await runConsentAndExchange(viewerUser, fullClient, ALL_SCOPES)).accessToken;
    grantOutsider = (await runConsentAndExchange(outsiderAdmin, fullClient, ALL_SCOPES)).accessToken;
    grantB = (await runConsentAndExchange(tenantB, fullClient, ALL_SCOPES)).accessToken;
    grantReadOnly = (await runConsentAndExchange(owner, fullClient, READ_SCOPES)).accessToken;
    grantIdentityOnly = (await runConsentAndExchange(owner, fullClient, "identity:read")).accessToken;
  });

  // ---------------------------------------------------------------------
  // real MCP tool calling
  // ---------------------------------------------------------------------

  it("a token consented for every scope carries all four new scopes", async () => {
    const whoami = await ok(grantOwner, "identity.whoami");
    expect([...String(whoami.scope).split(" ")].sort()).toEqual([...ALL_SCOPES.split(" ")].sort());
  });

  // IPE-PLUGIN-001E-R1: the consent page is the only place the account owner
  // sees what an application will be able to do.
  it("R1: the consent page shows read and change permissions as the requested scopes really are", async () => {
    const authorizePage = async (scope: string) => {
      const response = await fetch(
        `${baseUrl}/api/plugin/oauth/authorize?${new URLSearchParams({
          client_id: fullClient.clientId,
          redirect_uri: REDIRECT_URI,
          response_type: "code",
          response_mode: "query",
          scope,
          state: uniqueTestTag("state"),
          code_challenge: computePkceS256Challenge(generatePluginOpaqueToken()),
          code_challenge_method: "S256",
        })}`,
        { headers: { cookie: await sessionCookie(owner) }, redirect: "manual" }
      );
      expect(response.status).toBe(200);
      return await response.text();
    };

    const readOnly = await authorizePage(READ_SCOPES);
    expect(readOnly).toContain("<h2>อ่านข้อมูล</h2>");
    expect(readOnly).toContain("สิทธิ์เหล่านี้เป็นแบบอ่านอย่างเดียว");
    expect(readOnly).not.toContain("<h2>เปลี่ยนแปลงข้อมูล</h2>");
    for (const scope of READ_SCOPES.split(" ")) expect(readOnly).toContain(`<code>${scope}</code>`);

    const withWrites = await authorizePage(ALL_SCOPES);
    expect(withWrites).toContain("<h2>เปลี่ยนแปลงข้อมูล</h2>");
    expect(withWrites).toContain("ไม่ได้มีสิทธิ์แบบอ่านอย่างเดียว");
    // The read-only sentence must never be shown next to a scope that can change data.
    expect(withWrites).not.toContain("สิทธิ์เหล่านี้เป็นแบบอ่านอย่างเดียว");
    const changeSection = withWrites.slice(withWrites.indexOf("<h2>เปลี่ยนแปลงข้อมูล</h2>"));
    for (const scope of [...WRITE_SCOPES.split(" "), "draft:write", "checker:run"]) {
      expect(changeSection).toContain(`<code>${scope}</code>`);
    }
    expect(changeSection).not.toContain("<code>chapter:read</code>");
  });

  it("tools/list advertises 41 tools - the 13 original ones unchanged + the 13 intelligence tools + the 7 catalog tools + the 5 catalog draft writes + the 3 binding tools of 002D, as closed objects", async () => {
    const tools = await listTools(grantOwner);
    expect(tools).toHaveLength(41);
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
    for (const name of [
      "chapter.read", "continuity.scan", "story_standards.get", "story_standards.set", "novel_memory.get",
      "novel_memory.set", "story_data.list", "story_data.upsert", "issue.list", "issue.log", "issue.update",
      "review_checkpoint.get", "review_checkpoint.set",
      "catalog.novel.list", "catalog.novel.get", "catalog.category.list", "catalog.episode.list",
      "catalog.episode.get", "catalog.episode.read", "catalog.episode.scan",
      "workspace.binding.get", "workspace.binding.bind", "workspace.binding.unbind",
    ]) {
      expect(byName[name], name).toMatchObject({ inputSchema: { type: "object", additionalProperties: false } });
      expect(String(byName[name].description), name).not.toBe("undefined");
    }
    for (const name of ["workspace.list", "novel.get", "pack.list", "chapter.list", "chapter.get", "draft.get", "draft.edit", "checker.get", "checker.run", "identity.whoami", "workspace.get", "novel.list", "pack.get"]) {
      expect(byName[name], name).toBeDefined();
    }
    // The 001B-001D schemas were not touched by 001E.
    expect(byName["pack.list"].inputSchema).toEqual({
      type: "object",
      properties: { workspaceId: { type: "integer", minimum: 1 }, novelId: { type: "integer", minimum: 1 } },
      required: ["workspaceId"],
      additionalProperties: false,
    });
  });

  // ---------------------------------------------------------------------
  // chapter.read
  // ---------------------------------------------------------------------

  describe("chapter.read - one chapter, a page at a time", () => {
    it("returns the first page of ONE chapter with the identity an edit needs", async () => {
      const chapterId = await chapterIdByNumber(grantOwner, packMain, "2");
      const stored = await storedParagraphs(grantOwner, packMain, "2");
      const page = await ok(grantOwner, "chapter.read", { workspaceId: w1, chapterId });
      expect(page).toMatchObject({
        workspaceId: w1,
        packId: packMain,
        chapterId,
        chapter: { sourceTabId: "ch-2", chapterNumber: "2", paragraphCount: stored.length },
        page: { limit: 40, maxChars: 12_000, returned: stored.length, nextCursor: null, hasMore: false },
      });
      expect(page.draftId).toEqual(expect.any(Number));
      expect(String(page.draftSha256)).toHaveLength(64);
      expect((page.paragraphs as Array<{ text: string }>).map(paragraph => paragraph.text)).toEqual(stored);
      for (const paragraph of page.paragraphs as Array<{ truncated: boolean; paragraphKey: string; paragraphFingerprint: string }>) {
        expect(paragraph.truncated).toBe(false);
        expect(paragraph.paragraphKey).toHaveLength(64);
        expect(paragraph.paragraphFingerprint).toHaveLength(64);
      }
    });

    it("pages through a long chapter: every character exactly once, within the paragraph and character budgets", async () => {
      const chapterId = await chapterIdByNumber(grantOwner, packMain, "1");
      const expected = await storedParagraphs(grantOwner, packMain, "1");
      const collected: string[] = [];
      const truncated: boolean[] = [];
      const draftId = (await ok(grantOwner, "chapter.read", { workspaceId: w1, chapterId })).draftId;
      let cursor: string | undefined;
      let pages = 0;
      for (;;) {
        const page = await ok(grantOwner, "chapter.read", { workspaceId: w1, chapterId, limit: 4, maxChars: 1500, ...(cursor ? { cursor } : {}) });
        pages += 1;
        expect(pages).toBeLessThan(40);
        const paragraphs = page.paragraphs as Array<{ text: string; truncated: boolean; paragraphOrder: number }>;
        expect(paragraphs.length).toBeLessThanOrEqual(4);
        expect(paragraphs.reduce((total, paragraph) => total + paragraph.text.length, 0)).toBeLessThanOrEqual(1500);
        expect(page.page).toMatchObject({ limit: 4, maxChars: 1500, returned: paragraphs.length });
        collected.push(...paragraphs.map(paragraph => paragraph.text));
        truncated.push(...paragraphs.map(paragraph => paragraph.truncated));
        // The draft identity never changes under a walk.
        expect(page.draftId).toBe(draftId);
        const nextCursor = (page.page as { nextCursor: string | null }).nextCursor;
        if (nextCursor === null) break;
        cursor = nextCursor;
      }
      expect(collected.join("")).toBe(expected.join(""));
      // The long paragraph had to be split across pages.
      expect(truncated).toContain(true);
      expect(pages).toBeGreaterThan(2);
    });

    it("Draft Conflict: a cursor is bound to its draft version - after an edit the old cursor is DRAFT_CONFLICT", async () => {
      const chapterId = await chapterIdByNumber(grantOwner, packMain, "1");
      const first = await ok(grantOwner, "chapter.read", { workspaceId: w1, chapterId, limit: 2 });
      const cursor = (first.page as { nextCursor: string }).nextCursor;
      const oldDraftId = first.draftId;

      // An editor edits the last body paragraph of chapter 2 (the pipeline's
      // generated "จบตอน" marker stays) -> a new draft version; every chapter
      // id is re-minted.
      const draft = await ok(grantOwner, "draft.get", { workspaceId: w1, packId: packMain });
      const tab = (draft.tabs as Array<{ chapterNumber: string | null; paragraphs: Array<Record<string, unknown>> }>).find(entry => entry.chapterNumber === "2");
      const last = tab!.paragraphs[tab!.paragraphs.length - 2]!;
      const edit = readTool(await callTool(grantOwner, "draft.edit", {
        workspaceId: w1,
        packId: packMain,
        expectedDraftId: draft.draftId,
        expectedDraftVersion: draft.version,
        expectedDraftSha256: draft.draftSha256,
        command: { kind: "replace_paragraph", paragraphKey: last.paragraphKey, expectedParagraphFingerprint: last.paragraphFingerprint, expectedText: last.text, replacementText: "เนื้อหาบทสองประโยคสุดท้าย (ฉบับแก้แล้ว)" },
        idempotencyKey: uniqueTestTag("idem"),
      }));
      expect(edit.marker).toBeNull();

      // The old chapter id is gone with its draft version ...
      const staleChapter = readTool(await callTool(grantOwner, "chapter.read", { workspaceId: w1, chapterId, cursor }));
      expect(staleChapter).toMatchObject({ marker: "NOT_FOUND", result: null });
      // ... and on the NEW chapter id the old cursor is refused, never mixed into the new version.
      const newChapterId = await chapterIdByNumber(grantOwner, packMain, "1");
      expect(newChapterId).not.toBe(chapterId);
      const stale = readTool(await callTool(grantOwner, "chapter.read", { workspaceId: w1, chapterId: newChapterId, cursor }));
      expect(stale).toMatchObject({ marker: "CONFLICT", result: { code: "DRAFT_CONFLICT" } });
      // Reading from the start works and shows the new draft.
      const fresh = await ok(grantOwner, "chapter.read", { workspaceId: w1, chapterId: newChapterId });
      expect(fresh.draftId).not.toBe(oldDraftId);
    });

    it("a cursor this server did not issue is INVALID_PARAMS, and so is a forged split cursor", async () => {
      const chapterId = await chapterIdByNumber(grantOwner, packMain, "2");
      const garbage = await callTool(grantOwner, "chapter.read", { workspaceId: w1, chapterId, cursor: "bm90LWEtY3Vyc29y" });
      expect(readTool(garbage).errorCode).toBe("INVALID_PARAMS");
      expect(errorMessage(garbage)).toContain("The chapter cursor is not valid.");
      // A cursor naming another draft version is a draft conflict, never played back.
      const otherDraft = Buffer.from(JSON.stringify({ v: 1, d: 1, o: 1, c: 0 }), "utf8").toString("base64url");
      expect(readTool(await callTool(grantOwner, "chapter.read", { workspaceId: w1, chapterId, cursor: otherDraft }))).toMatchObject({ marker: "CONFLICT", result: { code: "DRAFT_CONFLICT" } });
      // Forged for the CURRENT draft, with an offset past the paragraph's end.
      const draftId = (await ok(grantOwner, "chapter.read", { workspaceId: w1, chapterId })).draftId as number;
      const forged = Buffer.from(JSON.stringify({ v: 1, d: draftId, o: 1, c: 999_999 }), "utf8").toString("base64url");
      expect(readTool(await callTool(grantOwner, "chapter.read", { workspaceId: w1, chapterId, cursor: forged })).errorCode).toBe("INVALID_PARAMS");
    });

    it("tenant isolation: a chapter of another workspace, a non-member, an unknown id and a paused binding are all the same NOT_FOUND", async () => {
      const chapterId = await chapterIdByNumber(grantOwner, packMain, "2");
      // Tenant B asking with ITS OWN workspace id for A's chapter.
      expect(readTool(await callTool(grantB, "chapter.read", { workspaceId: w2, chapterId }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      // Tenant B and an admin non-member asking with A's workspace id.
      expect(readTool(await callTool(grantB, "chapter.read", { workspaceId: w1, chapterId }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      expect(readTool(await callTool(grantOutsider, "chapter.read", { workspaceId: w1, chapterId }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      // Unknown chapter.
      expect(readTool(await callTool(grantOwner, "chapter.read", { workspaceId: w1, chapterId: 999_999 }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      // A paused binding hides its chapters - and comes back when it is active again.
      await setBindingStatus(bindingA, "paused");
      try {
        expect(readTool(await callTool(grantOwner, "chapter.read", { workspaceId: w1, chapterId }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      } finally {
        await setBindingStatus(bindingA, "active");
      }
      const back = await ok(grantOwner, "chapter.read", { workspaceId: w1, chapterId });
      expect(back.chapterId).toBe(chapterId);
    });

    it("every member role may read, with chapter:read alone (no draft:read needed)", async () => {
      const chapterId = await chapterIdByNumber(grantOwner, packMain, "2");
      const expected = (await storedParagraphs(grantOwner, packMain, "2")).length;
      for (const token of [grantEditor, grantReviewer, grantViewer]) {
        expect((await ok(token, "chapter.read", { workspaceId: w1, chapterId })).paragraphs).toHaveLength(expected);
      }
      const chapterOnly = (await runConsentAndExchange(owner, fullClient, "identity:read chapter:read")).accessToken;
      expect((await ok(chapterOnly, "chapter.read", { workspaceId: w1, chapterId })).paragraphs).toHaveLength(expected);
    });
  });

  // ---------------------------------------------------------------------
  // Story Standards
  // ---------------------------------------------------------------------

  describe("story_standards", () => {
    const standards = { language: "ไทย", pointOfView: "บุคคลที่สาม", tone: "จริงจัง", rules: [{ ruleId: "pov", category: "style", statement: "ห้ามใช้สรรพนามบุรุษที่หนึ่ง", severity: "error" }] };

    it("reads empty before the first write, then creates, replaces and reports unchanged under optimistic concurrency", async () => {
      const target = { workspaceId: w1, novelId: novelA };
      expect(await ok(grantOwner, "story_standards.get", target)).toMatchObject({ version: null, document: null, updatedAt: null });

      const created = await ok(grantOwner, "story_standards.set", { ...target, document: standards });
      expect(created).toMatchObject({ version: 1, unchanged: false });
      const read = await ok(grantOwner, "story_standards.get", target);
      expect(read).toMatchObject({ version: 1, document: { language: "ไทย", rules: [{ ruleId: "pov", severity: "error" }] } });
      expect(read.updatedAt).toEqual(expect.any(String));

      // Creating again is a conflict: the document exists.
      expect(readTool(await callTool(grantOwner, "story_standards.set", { ...target, document: standards }))).toMatchObject({ marker: "CONFLICT", result: { code: "STORY_DOCUMENT_CONFLICT" } });

      const replaced = await ok(grantOwner, "story_standards.set", { ...target, document: { ...standards, tone: "อบอุ่น" }, expectedVersion: 1 });
      expect(replaced).toEqual({ workspaceId: w1, novelId: novelA, version: 2, unchanged: false });
      // The same document at the current version is a no-op: the version does not move.
      expect(await ok(grantOwner, "story_standards.set", { ...target, document: { ...standards, tone: "อบอุ่น" }, expectedVersion: 2 })).toMatchObject({ version: 2, unchanged: true });
      // A stale version is refused.
      expect(readTool(await callTool(grantOwner, "story_standards.set", { ...target, document: standards, expectedVersion: 1 }))).toMatchObject({ marker: "CONFLICT", result: { code: "STORY_DOCUMENT_CONFLICT" } });
      expect(await ok(grantOwner, "story_standards.get", target)).toMatchObject({ version: 2, document: { tone: "อบอุ่น" } });
    });

    it("two writers racing on the same version: exactly one wins", async () => {
      const target = { workspaceId: w1, novelId: novelA };
      const before = await ok(grantOwner, "story_standards.get", target);
      const version = before.version as number;
      const [left, right] = await Promise.all([
        callTool(grantOwner, "story_standards.set", { ...target, document: { ...standards, tone: "ระทึกใจ" }, expectedVersion: version }),
        callTool(grantEditor, "story_standards.set", { ...target, document: { ...standards, tone: "เศร้า" }, expectedVersion: version }),
      ]);
      const outcomes = [readTool(left), readTool(right)];
      expect(outcomes.filter(outcome => outcome.marker === null)).toHaveLength(1);
      expect(outcomes.filter(outcome => outcome.marker === "CONFLICT")).toHaveLength(1);
      expect(await ok(grantOwner, "story_standards.get", target)).toMatchObject({ version: version + 1 });
    });

    it("an empty document is rejected with the reason; unknown fields and actor fields never reach the service", async () => {
      const target = { workspaceId: w1, novelId: novelA };
      const empty = await callTool(grantOwner, "story_standards.set", { ...target, document: {} });
      expect(readTool(empty).errorCode).toBe("INVALID_PARAMS");
      expect(errorMessage(empty)).toContain("Story Standards must contain at least one field.");
      const injected = await callTool(grantOwner, "story_standards.set", { ...target, document: standards, actorUserId: tenantB.id, accessPolicy: "workspace_route" });
      expect(readTool(injected).errorCode).toBe("INVALID_PARAMS");
      expect(await ok(grantOwner, "story_standards.get", target)).not.toHaveProperty("contentJson");
    });
  });

  // ---------------------------------------------------------------------
  // Novel Memory
  // ---------------------------------------------------------------------

  describe("novel_memory", () => {
    // Resolved when spread or passed: the ids exist only after beforeAll.
    const target = { get workspaceId() { return w1; }, get novelId() { return novelA; } };
    const SECRET_MEMORY = "ความลับของครอบครัวที่นางเอกซ่อนไว้ในบทที่เก้า";

    it("applies deltas by key, returns only the key index, and guards the document version", async () => {
      expect(await ok(grantOwner, "novel_memory.get", target)).toMatchObject({ version: null, entries: [], updatedAt: null });

      const first = await ok(grantOwner, "novel_memory.set", { ...target, upsert: [{ key: "synopsis", content: "เรื่องย่อถึงบท 3" }, { key: "facts.hero", content: SECRET_MEMORY }] });
      expect(first).toEqual({
        workspaceId: w1, novelId: novelA, version: 1, unchanged: false,
        entries: [{ key: "synopsis", characters: "เรื่องย่อถึงบท 3".length }, { key: "facts.hero", characters: SECRET_MEMORY.length }],
      });
      expect(JSON.stringify(first)).not.toContain(SECRET_MEMORY);

      expect(await ok(grantOwner, "novel_memory.get", target)).toMatchObject({
        version: 1,
        entries: [{ key: "synopsis", content: "เรื่องย่อถึงบท 3" }, { key: "facts.hero", content: SECRET_MEMORY }],
      });

      // The first write needs no version; a second one without it is a conflict.
      expect(readTool(await callTool(grantOwner, "novel_memory.set", { ...target, upsert: [{ key: "x", content: "y" }] }))).toMatchObject({ marker: "CONFLICT", result: { code: "STORY_DOCUMENT_CONFLICT" } });

      const second = await ok(grantOwner, "novel_memory.set", { ...target, upsert: [{ key: "threads", content: "ปมที่ค้าง: กุญแจหาย" }], removeKeys: ["facts.hero"], expectedVersion: 1 });
      expect(second).toMatchObject({ version: 2, unchanged: false, entries: [{ key: "synopsis" }, { key: "threads" }] });
      // Replaying the same delta with the old version is refused.
      expect(readTool(await callTool(grantOwner, "novel_memory.set", { ...target, upsert: [{ key: "threads", content: "ปมที่ค้าง: กุญแจหาย" }], removeKeys: ["facts.hero"], expectedVersion: 1 }))).toMatchObject({ marker: "CONFLICT", result: { code: "STORY_DOCUMENT_CONFLICT" } });
      // An identical delta at the current version changes nothing.
      expect(await ok(grantOwner, "novel_memory.set", { ...target, upsert: [{ key: "threads", content: "ปมที่ค้าง: กุญแจหาย" }], expectedVersion: 2 })).toMatchObject({ version: 2, unchanged: true });
      expect(await ok(grantOwner, "novel_memory.get", target)).toMatchObject({ version: 2, entries: [{ key: "synopsis", content: "เรื่องย่อถึงบท 3" }, { key: "threads", content: "ปมที่ค้าง: กุญแจหาย" }] });
    });

    it("an empty delta is rejected; a result above the entry limit is refused and nothing is persisted", async () => {
      expect(readTool(await callTool(grantOwner, "novel_memory.set", { ...target, upsert: [], removeKeys: [] })).errorCode).toBe("INVALID_PARAMS");
      // Fill the memory up to exactly the 200-entry limit (50 keys per delta at most).
      let version = 2;
      for (const [batch, count] of [[0, 50], [50, 50], [100, 50], [150, 48]] as const) {
        const applied = await ok(grantOwner, "novel_memory.set", {
          ...target,
          expectedVersion: version,
          upsert: Array.from({ length: count }, (_, index) => ({ key: `bulk.${batch + index}`, content: "x" })),
        });
        version = applied.version as number;
      }
      expect(version).toBe(6);
      expect(((await ok(grantOwner, "novel_memory.get", target)).entries as unknown[]).length).toBe(200);

      const over = await callTool(grantOwner, "novel_memory.set", { ...target, expectedVersion: 6, upsert: [{ key: "overflow", content: "x" }] });
      expect(readTool(over).errorCode).toBe("INVALID_PARAMS");
      expect(errorMessage(over)).toContain("rejected by the editorial service");
      // Nothing moved. Removing one and adding another in the same delta is fine.
      expect(await ok(grantOwner, "novel_memory.get", target)).toMatchObject({ version: 6 });
      expect(await ok(grantOwner, "novel_memory.set", { ...target, expectedVersion: 6, upsert: [{ key: "overflow", content: "x" }], removeKeys: ["bulk.0"] })).toMatchObject({ version: 7 });

      const db = getTestDb();
      const [row] = await db.select().from(workspaceNovelStoryDocuments).where(and(eq(workspaceNovelStoryDocuments.workspaceNovelId, bindingA), eq(workspaceNovelStoryDocuments.docKind, "memory")));
      expect(row!.workspaceNovelId).toBe(bindingA);
      expect(row!.updatedByUserId).toBe(owner.id);
      expect(row!.version).toBe(7);
    });
  });

  describe("story_data - characters, locations, power levels, timeline", () => {
    // Resolved when spread or passed: the ids exist only after beforeAll.
    const target = { get workspaceId() { return w1; }, get novelId() { return novelA; } };

    it("creates, replaces and retires entries under PUT-style optimistic concurrency", async () => {
      const hero = await ok(grantOwner, "story_data.upsert", {
        ...target,
        entry: { kind: "character", entryKey: "hero", name: "วีรบุรุษ", summary: "ผู้พิทักษ์เมือง", sourceChapterNumber: "1", attributes: { aliases: ["ฮีโร่"], role: "protagonist" } },
      });
      expect(hero).toMatchObject({ created: true, entry: { kind: "character", entryKey: "hero", name: "วีรบุรุษ", version: 1, status: "active", attributes: { aliases: ["ฮีโร่"], role: "protagonist" } } });
      const heroId = (hero.entry as { entryId: number }).entryId;

      await ok(grantOwner, "story_data.upsert", { ...target, entry: { kind: "location", entryKey: "city", name: "เมืองหลวง", attributes: { region: "เหนือ" } } });
      await ok(grantOwner, "story_data.upsert", { ...target, entry: { kind: "power_level", entryKey: "rank.s", name: "ระดับ S", sortOrder: 9 } });
      await ok(grantOwner, "story_data.upsert", { ...target, entry: { kind: "timeline_event", entryKey: "fall", name: "เมืองล่มสลาย", sortOrder: 2, attributes: { chapterNumber: "3", characterKeys: ["hero"], locationKey: "city" } } });

      // Creating the same (kind, key) again is a conflict.
      expect(readTool(await callTool(grantOwner, "story_data.upsert", { ...target, entry: { kind: "character", entryKey: "hero", name: "วีรบุรุษอีกคน" } }))).toMatchObject({ marker: "CONFLICT", result: { code: "STORY_ENTRY_CONFLICT" } });
      // The same key under ANOTHER kind is another entry.
      expect(await ok(grantOwner, "story_data.upsert", { ...target, entry: { kind: "location", entryKey: "hero", name: "หมู่บ้านฮีโร่" } })).toMatchObject({ created: true });

      // Replacing needs the current version.
      const replaced = await ok(grantOwner, "story_data.upsert", {
        ...target,
        entry: { kind: "character", entryKey: "hero", name: "วีรบุรุษ", summary: "ผู้พิทักษ์เมือง (บาดเจ็บ)", expectedVersion: 1, attributes: { aliases: ["ฮีโร่"], role: "protagonist", status: "บาดเจ็บ" } },
      });
      expect(replaced).toMatchObject({ created: false, entry: { entryId: heroId, version: 2, summary: "ผู้พิทักษ์เมือง (บาดเจ็บ)" } });
      expect(readTool(await callTool(grantOwner, "story_data.upsert", { ...target, entry: { kind: "character", entryKey: "hero", name: "วีรบุรุษ", expectedVersion: 1 } }))).toMatchObject({ marker: "CONFLICT", result: { code: "STORY_ENTRY_CONFLICT" } });

      // Retiring is a status; retired entries leave the default list but stay readable.
      await ok(grantOwner, "story_data.upsert", { ...target, entry: { kind: "location", entryKey: "city", name: "เมืองหลวง", expectedVersion: 1, status: "retired" } });
      const active = await ok(grantOwner, "story_data.list", target);
      expect(active).toMatchObject({ kind: null, status: "active", total: 4 });
      expect((active.entries as Array<{ entryKey: string }>).map(entry => entry.entryKey).sort()).toEqual(["fall", "hero", "hero", "rank.s"]);
      const all = await ok(grantOwner, "story_data.list", { ...target, status: "all" });
      expect(all).toMatchObject({ total: 5 });
      const locations = await ok(grantOwner, "story_data.list", { ...target, kind: "location", status: "all" });
      expect((locations.entries as Array<{ entryKey: string; status: string }>)).toEqual([
        expect.objectContaining({ entryKey: "city", status: "retired" }),
        expect.objectContaining({ entryKey: "hero", status: "active" }),
      ]);
    });

    it("pages the list with a cursor", async () => {
      const first = await ok(grantOwner, "story_data.list", { ...target, status: "all", limit: 2 });
      expect(first).toMatchObject({ total: 5, page: { limit: 2, returned: 2 } });
      const seen = (first.entries as Array<{ entryId: number }>).map(entry => entry.entryId);
      let cursor = (first.page as { nextCursor: string | null }).nextCursor;
      expect(cursor).not.toBeNull();
      while (cursor) {
        const page = await ok(grantOwner, "story_data.list", { ...target, status: "all", limit: 2, cursor });
        seen.push(...(page.entries as Array<{ entryId: number }>).map(entry => entry.entryId));
        cursor = (page.page as { nextCursor: string | null }).nextCursor;
      }
      expect(seen).toHaveLength(5);
      expect(new Set(seen).size).toBe(5);
      // A cursor from another day is refused, not silently ignored.
      expect(readTool(await callTool(grantOwner, "story_data.list", { ...target, cursor: "bm90LWEtY3Vyc29y" })).errorCode).toBe("INVALID_PARAMS");
    });

    it("attributes of another kind are rejected and the error names the argument", async () => {
      const wrong = await callTool(grantOwner, "story_data.upsert", { ...target, entry: { kind: "location", entryKey: "harbor", name: "ท่าเรือ", attributes: { role: "x" } } });
      expect(readTool(wrong).errorCode).toBe("INVALID_PARAMS");
      expect(errorMessage(wrong)).toContain("Tool arguments failed validation.");
    });
  });

  // ---------------------------------------------------------------------
  // Editorial Issue Log
  // ---------------------------------------------------------------------

  describe("issue log - idempotency, dedupe, status under optimistic concurrency", () => {
    // Resolved when spread or passed: the ids exist only after beforeAll.
    const target = { get workspaceId() { return w1; }, get novelId() { return novelA; } };
    const issue = () => ({
      category: "continuity", severity: "error", title: "แผลบนแก้มสลับข้าง", detail: "บทที่ 12 ระบุแผลซ้าย แต่บทที่ 14 เป็นขวา",
      evidence: "แผลบนแก้มขวา", anchor: { packId: packMain, sourceTabId: "ch-2", chapterNumber: "2" },
    });

    it("logs an issue, replays the same call, and refuses the same key with another payload", async () => {
      const key = uniqueTestTag("review");
      const logged = await ok(grantOwner, "issue.log", { ...target, idempotencyKey: key, issue: issue() });
      expect(logged).toMatchObject({ replayed: false, duplicate: false, issue: { issueId: expect.any(Number), status: "open", version: 1, category: "continuity", anchor: { packId: packMain, sourceTabId: "ch-2", chapterNumber: "2" } } });
      const issueId = (logged.issue as { issueId: number }).issueId;
      expect(JSON.stringify(logged)).not.toContain(key);

      const replay = await ok(grantOwner, "issue.log", { ...target, idempotencyKey: key, issue: issue() });
      expect(replay).toMatchObject({ replayed: true, duplicate: false, issue: { issueId } });

      expect(readTool(await callTool(grantOwner, "issue.log", { ...target, idempotencyKey: key, issue: { ...issue(), title: "หัวข้ออื่น" } }))).toMatchObject({ marker: "CONFLICT", result: { code: "ISSUE_CONFLICT" } });

      const list = await ok(grantOwner, "issue.list", target);
      expect(list).toMatchObject({ status: "outstanding", packId: null, total: 1 });
      expect((list.issues as Array<{ issueId: number }>).map(entry => entry.issueId)).toEqual([issueId]);
    });

    it("a dedupeKey stops a re-run of the same review from logging the same open problem twice", async () => {
      const dedupe = { ...issue(), title: "ปมที่ยังไม่ปิด", dedupeKey: "continuity:ch12-14:scar" };
      const first = await ok(grantOwner, "issue.log", { ...target, idempotencyKey: uniqueTestTag("review"), issue: dedupe });
      expect(first).toMatchObject({ duplicate: false });
      // Another review run, another idempotency key, the same problem.
      const again = await ok(grantOwner, "issue.log", { ...target, idempotencyKey: uniqueTestTag("review"), issue: dedupe });
      expect(again).toMatchObject({ replayed: false, duplicate: true, issue: { issueId: (first.issue as { issueId: number }).issueId } });
      expect(await ok(grantOwner, "issue.list", target)).toMatchObject({ total: 2 });

      // Once the issue is fixed the same problem may be raised again (a regression is a new issue).
      const firstId = (first.issue as { issueId: number }).issueId;
      const fixed = await ok(grantOwner, "issue.update", { ...target, issueId: firstId, expectedVersion: 1, status: "fixed", note: "แก้ในบท 12 แล้ว" });
      expect(fixed).toMatchObject({ issue: { issueId: firstId, status: "fixed", statusNote: "แก้ในบท 12 แล้ว", version: 2 } });
      const regression = await ok(grantOwner, "issue.log", { ...target, idempotencyKey: uniqueTestTag("review"), issue: dedupe });
      expect(regression).toMatchObject({ duplicate: false, issue: { status: "open" } });

      // The fixed one left the outstanding list but is still there.
      expect(await ok(grantOwner, "issue.list", target)).toMatchObject({ total: 2 });
      expect(await ok(grantOwner, "issue.list", { ...target, status: "all" })).toMatchObject({ total: 3 });
      expect(await ok(grantOwner, "issue.list", { ...target, status: "fixed" })).toMatchObject({ total: 1 });
      // The pack filter only shows the issues anchored to that pack.
      expect(await ok(grantOwner, "issue.list", { ...target, status: "all", packId: packMissing })).toMatchObject({ total: 0 });
    });

    it("issue.update needs the current version; another novel's issue id is NOT_FOUND", async () => {
      const list = await ok(grantOwner, "issue.list", { ...target, status: "all" });
      const open = (list.issues as Array<{ issueId: number; status: string; version: number }>).find(entry => entry.status === "open" && entry.version === 1)!;
      const stale = await callTool(grantOwner, "issue.update", { ...target, issueId: open.issueId, expectedVersion: 99, status: "accepted" });
      expect(readTool(stale)).toMatchObject({ marker: "CONFLICT", result: { code: "ISSUE_CONFLICT" } });
      const accepted = await ok(grantOwner, "issue.update", { ...target, issueId: open.issueId, expectedVersion: open.version, status: "accepted" });
      expect(accepted).toMatchObject({ issue: { issueId: open.issueId, status: "accepted", version: open.version + 1 } });
      // Clearing the note is a change too.
      const cleared = await ok(grantOwner, "issue.update", { ...target, issueId: open.issueId, expectedVersion: open.version + 1, note: null });
      expect(cleared).toMatchObject({ issue: { statusNote: null, version: open.version + 2 } });

      // Tenant B logs an issue on its own novel; A cannot touch it through A's novel.
      const foreign = await ok(grantB, "issue.log", { workspaceId: w2, novelId: novelB, idempotencyKey: uniqueTestTag("review"), issue: { category: "plot", severity: "info", title: "ของ B", detail: "ปัญหาของนิยาย B" } });
      const foreignId = (foreign.issue as { issueId: number }).issueId;
      expect(readTool(await callTool(grantOwner, "issue.update", { ...target, issueId: foreignId, expectedVersion: 1, status: "fixed" }))).toMatchObject({ marker: "NOT_FOUND", result: null });
    });

    it("an issue may not be anchored to a pack of another novel", async () => {
      const response = await callTool(grantOwner, "issue.log", {
        ...target, idempotencyKey: uniqueTestTag("review"),
        issue: { category: "structure", severity: "warning", title: "แปะผิดแพ็ก", detail: "แพ็กนี้ไม่ได้อยู่ในนิยายนี้", anchor: { packId: packB } },
      });
      expect(readTool(response).errorCode).toBe("INVALID_PARAMS");
      expect(errorMessage(response)).toContain("rejected by the editorial service");
    });

    it("two review runs logging at the same moment: one issue, one replay - never two rows", async () => {
      const before = (await ok(grantOwner, "issue.list", { ...target, status: "all" })).total as number;
      // The same call retried in parallel (same key, payload and actor).
      const key = uniqueTestTag("review");
      const payload = { ...issue(), title: "ปัญหาที่ถูกบันทึกซ้ำในเวลาเดียวกัน" };
      const retried = [readTool(await callTool(grantOwner, "issue.log", { ...target, idempotencyKey: key, issue: payload }))];
      const parallel = await Promise.all([
        callTool(grantOwner, "issue.log", { ...target, idempotencyKey: key, issue: payload }),
        callTool(grantOwner, "issue.log", { ...target, idempotencyKey: key, issue: payload }),
        callTool(grantOwner, "issue.log", { ...target, idempotencyKey: key, issue: payload }),
      ]);
      const calls = [...retried, ...parallel.map(readTool)];
      expect(calls.every(read => read.marker === null)).toBe(true);
      const ids = calls.map(read => (read.result!.issue as { issueId: number }).issueId);
      expect(new Set(ids).size).toBe(1);
      expect(calls.map(read => read.result!.replayed)).toEqual([false, true, true, true]);

      // Two runs finding the same problem, each with its own key and one dedupeKey.
      const twin = { ...issue(), title: "ปัญหาเดียวกันจากสองงาน", dedupeKey: uniqueTestTag("dedupe") };
      const twins = (
        await Promise.all([
          callTool(grantOwner, "issue.log", { ...target, idempotencyKey: uniqueTestTag("review"), issue: twin }),
          callTool(grantOwner, "issue.log", { ...target, idempotencyKey: uniqueTestTag("review"), issue: twin }),
        ])
      ).map(readTool);
      expect(twins.map(read => read.result!.duplicate).sort()).toEqual([false, true]);
      expect(new Set(twins.map(read => (read.result!.issue as { issueId: number }).issueId)).size).toBe(1);

      expect(await ok(grantOwner, "issue.list", { ...target, status: "all" })).toMatchObject({ total: before + 2 });
    });
  });

  // ---------------------------------------------------------------------
  // Review Checkpoint
  // ---------------------------------------------------------------------

  describe("review checkpoint - save where a review stopped, resume later", () => {
    // Resolved when spread or passed: the ids exist only after beforeAll.
    const target = { get workspaceId() { return w1; }, get novelId() { return novelA; } };

    it("reads empty, creates, resumes with a later session, and guards its version", async () => {
      expect(await ok(grantOwner, "review_checkpoint.get", target)).toEqual({ workspaceId: w1, novelId: novelA, checkpointKey: "default", version: null, cursor: null, notes: null, updatedAt: null });

      const cursor = { packId: packMain, chapterNumber: "3", paragraphOrder: 2, reviewed: { packIds: [packMain], chapterNumbers: ["1", "2"] } };
      const saved = await ok(grantOwner, "review_checkpoint.set", { ...target, cursor, notes: "อ่านถึงบท 3 ยังไม่พบปัญหาการไล่ระดับพลัง" });
      expect(saved).toEqual({ workspaceId: w1, novelId: novelA, checkpointKey: "default", version: 1, unchanged: false });

      // A later session resumes from the saved cursor.
      const resumed = await ok(grantViewer, "review_checkpoint.get", target);
      expect(resumed).toMatchObject({ version: 1, cursor, notes: "อ่านถึงบท 3 ยังไม่พบปัญหาการไล่ระดับพลัง" });

      // Creating again is a conflict; the right version replaces.
      expect(readTool(await callTool(grantOwner, "review_checkpoint.set", { ...target, cursor }))).toMatchObject({ marker: "CONFLICT", result: { code: "CHECKPOINT_CONFLICT" } });
      const moved = await ok(grantOwner, "review_checkpoint.set", { ...target, cursor: { ...cursor, chapterNumber: "3", paragraphOrder: 4 }, expectedVersion: 1 });
      expect(moved).toMatchObject({ version: 2, unchanged: false });
      // The same checkpoint at the current version is a no-op; a stale version is refused.
      expect(await ok(grantOwner, "review_checkpoint.set", { ...target, cursor: { ...cursor, paragraphOrder: 4 }, expectedVersion: 2 })).toMatchObject({ version: 2, unchanged: true });
      expect(readTool(await callTool(grantOwner, "review_checkpoint.set", { ...target, cursor, expectedVersion: 1 }))).toMatchObject({ marker: "CONFLICT", result: { code: "CHECKPOINT_CONFLICT" } });
    });

    it("a named checkpoint is independent of the shared one", async () => {
      const second = await ok(grantOwner, "review_checkpoint.set", { ...target, checkpointKey: "pass-2", cursor: { chapterNumber: "1" }, notes: "รอบที่สอง: ตรวจการเรียกชื่อ" });
      expect(second).toMatchObject({ checkpointKey: "pass-2", version: 1 });
      expect(await ok(grantOwner, "review_checkpoint.get", { ...target, checkpointKey: "pass-2" })).toMatchObject({ version: 1, notes: "รอบที่สอง: ตรวจการเรียกชื่อ" });
      expect(await ok(grantOwner, "review_checkpoint.get", target)).toMatchObject({ version: 2, notes: "อ่านถึงบท 3 ยังไม่พบปัญหาการไล่ระดับพลัง" });
    });
  });

  // ---------------------------------------------------------------------
  // Continuity scan
  // ---------------------------------------------------------------------

  describe("continuity.scan - duplicate, missing and out-of-order chapters", () => {
    it("pack scope on a healthy pack: no findings, chapter boundaries for judging the flow", async () => {
      const scan = await ok(grantOwner, "continuity.scan", { workspaceId: w1, packId: packMain });
      expect(scan).toMatchObject({
        scope: "pack", analysis: "engine", coverage: { status: "complete", scope: { kind: "pack", tabCount: 3 }, nextCursor: null },
        workspaceId: w1, novelId: novelA, packId: packMain,
        boundariesTruncated: false, chapterCount: 3, packCount: 1, findingsTruncated: false, chaptersTruncated: false,
      });
      expect(findingsOf(scan)).toEqual([]);
      // A pack scan lists its chapters in reading order.
      expect((scan.chapters as Array<{ chapterNumber: string | null }>).map(chapter => chapter.chapterNumber)).toEqual(["1", "2", "3"]);
      const boundaries = scan.boundaries as Array<{ tail: string; head: string }>;
      expect(boundaries).toHaveLength(2);
      // The end of one chapter and the first body line of the next (its heading is skipped).
      expect(boundaries[0]!.tail).toContain("ประโยคที่ 11 ของบทแรก");
      expect(boundaries[0]!.head).toBe("เนื้อหาบทสองประโยคแรก");
      expect(boundaries[1]!.tail).toContain("เนื้อหาบทสองประโยคสุดท้าย (ฉบับแก้แล้ว)");
      expect(boundaries[1]!.head).toBe("เนื้อหาบทสามที่ถูกคัดลอกทั้งบท");
    });

    it("pack scope finds the missing, the duplicated and the swapped chapters with the text engines", async () => {
      const missing = await ok(grantOwner, "continuity.scan", { workspaceId: w1, packId: packMissing });
      expect(missing).toMatchObject({ analysis: "engine" });
      expect(findingsOf(missing).filter(finding => finding.kind === "missing_chapter").map(finding => finding.chapterNumbers)).toEqual([["11"]]);

      const duplicate = await ok(grantOwner, "continuity.scan", { workspaceId: w1, packId: packDuplicate });
      expect(findingsOf(duplicate).filter(finding => finding.kind === "duplicate_chapter_number").map(finding => finding.chapterNumbers)).toEqual([["20"]]);

      const swapped = await ok(grantOwner, "continuity.scan", { workspaceId: w1, packId: packSwapped });
      expect(findingsOf(swapped).filter(finding => finding.kind === "out_of_order_chapter").map(finding => finding.chapterNumbers)).toEqual([["31", "30"]]);
    });

    it("novel scope finds what only shows across packs: a gap, a chapter shipped twice, a step back in the order", async () => {
      const scan = await ok(grantOwner, "continuity.scan", { workspaceId: w1, novelId: novelA });
      expect(scan).toMatchObject({
        scope: "novel", analysis: "metadata", coverage: { status: "complete", scope: { kind: "novel", packCount: 5 }, nextCursor: null },
        packId: null, boundaries: [],
        packCount: 5, findingsTruncated: false, packsTruncated: false,
      });
      expect((scan.packs as unknown[]).length).toBe(5);
      expect(scan.chapterCount).toBe(12);
      const findings = findingsOf(scan);
      const kinds = findings.map(finding => finding.kind);
      // Only the chapters a finding refers to come back - the whole index is what chapter.list is for.
      const referenced = new Set(findings.flatMap(finding => finding.chapterIds));
      expect(referenced.size).toBeGreaterThan(0);
      expect(((scan.chapters as Array<{ chapterId: number }>).map(chapter => chapter.chapterId)).sort()).toEqual(Array.from(referenced).sort());
      expect(kinds).toContain("pack_range_gap");
      expect(kinds).toContain("duplicate_chapter_number");
      expect(kinds).toContain("duplicate_content");
      expect(kinds).toContain("out_of_order_chapter");
      expect(kinds).toContain("missing_chapter");
      expect(findings.find(finding => finding.kind === "pack_range_gap")?.chapterNumbers).toEqual(["4"]);
      // Chapter 3 exists in the first and in the second pack: same number, same text.
      expect(findings.find(finding => finding.kind === "duplicate_content")?.chapterNumbers).toEqual(["3", "3"]);
      expect((scan.summary as { findingCount: number }).findingCount).toBe(findings.length);
    });

    it("finding keys are stable across scans and work as an issue dedupeKey", async () => {
      const first = findingsOf(await ok(grantOwner, "continuity.scan", { workspaceId: w1, packId: packMissing }));
      const again = findingsOf(await ok(grantOwner, "continuity.scan", { workspaceId: w1, packId: packMissing }));
      expect(again.map(finding => finding.findingKey)).toEqual(first.map(finding => finding.findingKey));
      const missing = first.find(finding => finding.kind === "missing_chapter")!;
      const base = { workspaceId: w1, novelId: novelA, issue: { category: "structure", severity: "error", title: "ไม่พบบทที่ 11", detail: "แพ็ก 010-012 ไม่มีบท 11", dedupeKey: missing.findingKey } };
      const logged = await ok(grantOwner, "issue.log", { ...base, idempotencyKey: uniqueTestTag("review") });
      expect(logged).toMatchObject({ duplicate: false });
      const relogged = await ok(grantOwner, "issue.log", { ...base, idempotencyKey: uniqueTestTag("review") });
      expect(relogged).toMatchObject({ duplicate: true, issue: { issueId: (logged.issue as { issueId: number }).issueId } });
    });

    it("changes nothing: no checker run, no card movement; a foreign or paused pack is NOT_FOUND", async () => {
      const db = getTestDb();
      const runsBefore = await db.select({ id: workspaceEditorialCheckerRuns.id }).from(workspaceEditorialCheckerRuns).where(eq(workspaceEditorialCheckerRuns.workItemId, packMain));
      const stageBefore = await ok(grantOwner, "pack.get", { workspaceId: w1, packId: packMain });
      await ok(grantOwner, "continuity.scan", { workspaceId: w1, packId: packMain });
      await ok(grantOwner, "continuity.scan", { workspaceId: w1, novelId: novelA });
      expect(await db.select({ id: workspaceEditorialCheckerRuns.id }).from(workspaceEditorialCheckerRuns).where(eq(workspaceEditorialCheckerRuns.workItemId, packMain))).toEqual(runsBefore);
      expect(await ok(grantOwner, "pack.get", { workspaceId: w1, packId: packMain })).toEqual(stageBefore);

      // Another tenant's pack, an unknown pack and a paused binding are all the same answer.
      expect(readTool(await callTool(grantB, "continuity.scan", { workspaceId: w2, packId: packMain }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1, packId: packB }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1, packId: 999_999 }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      await setBindingStatus(bindingA, "paused");
      try {
        expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1, packId: packMain }))).toMatchObject({ marker: "NOT_FOUND", result: null });
        expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1, novelId: novelA }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      } finally {
        await setBindingStatus(bindingA, "active");
      }
    });

    it("takes exactly one of novelId or packId", async () => {
      expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1 })).errorCode).toBe("INVALID_PARAMS");
      expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1, novelId: novelA, packId: packMain })).errorCode).toBe("INVALID_PARAMS");
    });

    // IPE-PLUGIN-001E-R1: chapter numbers, pack ranges and pack sizes come
    // from the manuscript and the board - the scan must stay bounded on them.
    it("R1: hostile numbers cannot stall the scan and a flood of findings is capped", async () => {
      const other = await createBinding(owner, w1, "นิยาย C");
      const packWide = await createPack({
        owner, workspaceId: w1, bindingId: other.bindingId, episodeNumber: "040",
        tabs: [chapterTab(40, ["เนื้อหาบทสี่สิบ"]), chapterTab(999999999, ["เนื้อหาบทที่เลขบทพิมพ์เกิน"], "ch-wide")],
      });
      const started = Date.now();
      const wide = await ok(grantOwner, "continuity.scan", { workspaceId: w1, packId: packWide });
      // Billions of "missing" numbers: ONE range finding, never one per number.
      expect(findingsOf(wide).filter(finding => finding.kind === "missing_chapter").map(finding => finding.chapterNumbers)).toEqual([["41", "999999998"]]);
      expect(Date.now() - started).toBeLessThan(10_000);

      // 130 unnumbered tabs make 130 info findings; the answer carries at most 100.
      await createPack({
        owner, workspaceId: w1, bindingId: other.bindingId, episodeNumber: "050",
        tabs: Array.from({ length: 130 }, (_, index) => ({
          sourceTabId: `unnumbered-${index}`,
          title: `บทใหม่ ${index}`,
          paragraphs: [`บทใหม่ ${index}`, `เนื้อเรื่องของบทที่ ${index} ซึ่งไม่มีเลขบท`],
        })),
      });
      const novel = await ok(grantOwner, "continuity.scan", { workspaceId: w1, novelId: other.novelId });
      const summary = novel.summary as { counts: { unnumbered_chapter: number }; errorCount: number };
      expect(summary.counts.unnumbered_chapter).toBe(130);
      expect(novel).toMatchObject({ findingsTruncated: true, packCount: 2, packsTruncated: false });
      expect(findingsOf(novel)).toHaveLength(100);
      // Every error survives the cap; only the infos are cut.
      expect(findingsOf(novel).filter(finding => finding.severity === "error")).toHaveLength(summary.errorCount);
      expect(Date.now() - started).toBeLessThan(10_000);
    }, 60_000);

    // IPE-PLUGIN-001E-R1: a pack above the engines' budget is compared one
    // window per call. Every answer must say which window of how many it is
    // and how to continue - and the chain must compare every pair once,
    // without ever losing a finding in silence.
    it("R1: a pack too big for one call is continued with a cursor until every chapter was compared - and says so at every step", async () => {
      const other = await createBinding(owner, w1, "นิยาย D");
      const words = ["ทะเลสาบ", "ภูเขาไฟ", "สายฝน", "แสงไฟ", "ซอยเล็ก", "ป่าลึก", "นกเค้า", "แม่น้ำ", "เรือใบ", "ดวงจันทร์", "ไพ่ทุ่ง", "ถ้ำลึก", "เมืองเก่า", "วัดร้าง", "ตลาด", "คลื่นลม"];
      // Every paragraph carries a marker of its own chapter and position, so
      // two different chapters share almost no five-character run.
      const body = (number: number, twisted = -1) =>
        Array.from({ length: 60 }, (_, index) =>
          Array.from(
            { length: 16 },
            (_, word) => `${number}_${index}${words[(number * 7 + index * 3 + word + (index === twisted ? 8 : 0)) % words.length]}`
          ).join(" ")
        );
      const longChapter = (number: number, paragraphs = body(number)) => chapterTab(number, paragraphs);
      // 80 chapter tabs of ~11,400 characters - past what one call compares.
      //
      // Planted, by tabOrder (0-based):
      //   60 = 61 (tabs 0, 1)      identical text - a whole-pack finding
      //   64 ~ 65 (tabs 4, 5)      near-identical, neighbours
      //   62 ~ 130 (tabs 2, 70)    near-identical, 68 chapters apart
      //   135 ~ 136 (tabs 75, 76)  near-identical, neighbours at the end
      //   139 (tab 79)             a heading and nothing else - a whole-pack finding
      const tabs = Array.from({ length: 80 }, (_, index) => longChapter(60 + index));
      tabs[1] = longChapter(61, body(60));
      tabs[5] = longChapter(65, body(64, 59));
      tabs[70] = longChapter(130, body(62, 59));
      tabs[76] = longChapter(136, body(135, 59));
      tabs[79] = { sourceTabId: "ch-139", title: "บทที่ 139", paragraphs: ["บทที่ 139 การเดินทาง", "จบตอน"] };
      const packHuge = await createPack({
        owner, workspaceId: w1, bindingId: other.bindingId, episodeNumber: "060-139", tabs,
      });

      type Scan = Record<string, unknown> & {
        coverage: {
          status: string;
          scope: {
            kind: string;
            index?: number;
            count?: number;
            tabCount?: number;
            packTabCount?: number;
            chapters?: { fromTabOrder: number; toTabOrder: number };
          };
          checks: Array<{ name: string; status: string; reason: string | null }>;
          nextCursor: string | null;
        };
      };
      const checksOf = (scan: Scan) => Object.fromEntries(scan.coverage.checks.map(check => [check.name, check.status]));
      const duplicateReason = (scan: Scan) => scan.coverage.checks.find(check => check.name === "duplicate_content")!.reason ?? "";
      const nearPairsOf = (scan: Scan) =>
        findingsOf(scan)
          .filter(finding => finding.kind === "near_duplicate_content")
          .map(finding => finding.chapterNumbers.slice().sort().join("|"))
          .sort();
      const wholePackKeysOf = (scan: Scan) =>
        findingsOf(scan)
          .filter(finding => finding.kind !== "near_duplicate_content")
          .map(finding => `${finding.kind}:${finding.chapterNumbers.slice().sort().join("|")}`)
          .sort();
      /** Bytes of each answer as the agent receives it: the cost of a chain adds up. */
      const sizes: number[] = [];
      /** One bounded call: the time is checked on every answer of the chain. */
      const timedScan = async (args: Record<string, unknown>) => {
        const before = Date.now();
        const scan = (await ok(grantOwner, "continuity.scan", { workspaceId: w1, packId: packHuge, ...args })) as Scan;
        sizes.push(Buffer.byteLength(JSON.stringify(scan), "utf8"));
        expect(Date.now() - before, JSON.stringify(args)).toBeLessThan(15_000);
        return scan;
      };

      const started = Date.now();
      // The first call is already the first window of the chain.
      const first = await timedScan({});
      expect(first).toMatchObject({ scope: "pack", analysis: "engine", chapterCount: 80, findingsTruncated: false });
      expect(first.coverage).toMatchObject({ status: "partial", scope: { kind: "window", index: 0, packTabCount: 80 } });
      expect(first.coverage.scope.count).toBeGreaterThanOrEqual(2);
      const count = first.coverage.scope.count!;
      expect(checksOf(first)).toEqual({
        chapter_tab_shape: "ran", pack_structure: "ran", heading_sequence: "ran", duplicate_content: "partial", metadata_sequence: "ran",
      });
      expect(duplicateReason(first)).toContain(`window 1 of ${count}`);
      // Everything but the near-identical comparison already ran over the whole pack.
      expect(wholePackKeysOf(first)).toEqual(["duplicate_content:60|61", "heading_only_tab:139", "short_chapter:139"]);
      // The reading aid runs between the chapters this window compared with the ones after them, and the chapter that follows.
      const opening = first.coverage.scope.chapters!;
      expect(first.boundaries as unknown[]).toHaveLength(Math.min(opening.toTabOrder - opening.fromTabOrder + 1, 20));

      // Then one call per cursor until coverage.nextCursor is null.
      const answers: Scan[] = [];
      let cursor = first.coverage.nextCursor;
      while (cursor !== null) {
        answers.push(await timedScan({ cursor }));
        cursor = answers[answers.length - 1]!.coverage.nextCursor;
        expect(answers.length).toBeLessThan(8);
      }
      // What the whole chain costs the agent: one page of at most 256 KB per
      // window - a pack grows with its number of windows, never by a whole
      // pack's findings again in every answer.
      const chainBytes = sizes.slice(0, count);
      expect(chainBytes).toHaveLength(count);
      for (const bytes of chainBytes) expect(bytes).toBeLessThan(256 * 1024);
      expect(chainBytes.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(256 * 1024 * count);
      // Every window once, in order. The first answer holds the whole pack's
      // findings; the ones that follow a cursor carry only their window's.
      expect(answers.map(answer => answer.coverage.scope.index)).toEqual(Array.from({ length: count - 1 }, (_, index) => index + 1));
      for (const [position, answer] of [first, ...answers].map((answer, position) => [position, answer] as const)) {
        expect(answer.coverage.status).toBe("partial");
        expect(duplicateReason(answer)).toContain(`window ${position + 1} of ${count}`);
        if (position === 0) {
          expect(wholePackKeysOf(answer)).toEqual(["duplicate_content:60|61", "heading_only_tab:139", "short_chapter:139"]);
        } else {
          expect(wholePackKeysOf(answer)).toEqual([]);
          expect(duplicateReason(answer)).toContain("this answer carries only what its window adds");
        }
        // The reading aid runs between the chapters the window compared with the ones after them, and the chapter that follows.
        const { fromTabOrder, toTabOrder } = answer.coverage.scope.chapters!;
        expect(answer.boundaries as unknown[]).toHaveLength(Math.min(toTabOrder - fromTabOrder + 1, 20));
      }
      // Across the chain the reading aid covers the transitions between
      // neighbouring chapters in order - each once, never one that does not
      // exist (a window with more than 20 chapters shows its first 20).
      const inReadingOrder = (first.chapters as Array<{ chapterId: number }>).map(chapter => chapter.chapterId);
      const transitions = new Set(
        [first, ...answers].flatMap(answer =>
          (answer.boundaries as Array<{ fromChapterId: number; toChapterId: number }>).map(pair => `${pair.fromChapterId}>${pair.toChapterId}`)
        )
      );
      const everyTransition = inReadingOrder.slice(0, -1).map((chapterId, index) => `${chapterId}>${inReadingOrder[index + 1]}`);
      // What each answer shows: the transitions that start at its own chapters, at most 20.
      const shownByEach = [first, ...answers].flatMap(answer => {
        const { fromTabOrder, toTabOrder } = answer.coverage.scope.chapters!;
        return everyTransition.slice(fromTabOrder, fromTabOrder + Math.min(toTabOrder - fromTabOrder + 1, 20));
      });
      expect(transitions.size).toBe(shownByEach.length);
      expect(Array.from(transitions).sort()).toEqual(shownByEach.slice().sort());
      expect(answers[answers.length - 1]!.coverage.nextCursor).toBeNull();
      expect(duplicateReason(answers[answers.length - 1]!)).toContain("This is the last window");
      // Following the chain is a chapter:read like the scan itself: a read-only
      // grant and a viewer role can do it, and a window is the same for both.
      const continuing = { workspaceId: w1, packId: packHuge, cursor: first.coverage.nextCursor };
      const readOnly = (await ok(grantReadOnly, "continuity.scan", continuing)) as Scan;
      const viewer = (await ok(grantViewer, "continuity.scan", continuing)) as Scan;
      expect(readOnly.coverage).toMatchObject({ status: "partial", scope: { kind: "window", index: 1 } });
      expect(viewer.coverage).toMatchObject({ status: "partial", scope: { kind: "window", index: 1 } });
      expect(findingsOf(viewer)).toEqual(findingsOf(readOnly));
      // The windows together found every planted near-identical pair exactly
      // once - also 62 ~ 130, 68 chapters apart.
      const seen = [first, ...answers].flatMap(nearPairsOf);
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.slice().sort()).toEqual(["130|62", "135|136", "64|65"]);

      // A cursor is only a request. A connection that drops is retried with
      // the same cursor, two of the same request in flight are one request,
      // and a chain is resumed from any of its cursors long after: each gets
      // the answer that cursor was cut for - and so does the call that starts
      // the chain.
      const resumed = await Promise.all([
        timedScan({ cursor: first.coverage.nextCursor }),
        timedScan({ cursor: first.coverage.nextCursor }),
        timedScan({ cursor: first.coverage.nextCursor }),
      ]);
      for (const answer of resumed) expect(answer).toEqual(answers[0]);
      // The same further along the chain.
      expect(await timedScan({ cursor: answers[1]!.coverage.nextCursor })).toEqual(answers[2]);
      expect(await timedScan({})).toEqual(first);

      // The cursor belongs to one scan of one pack: on another pack's scan it
      // is a conflict, never a window of that pack.
      const packDraftId = (first.packs as Array<{ draftId: number }>)[0]!.draftId;
      const cursorOf = (value: Record<string, unknown>) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const packCursor = cursorOf({ v: 1, d: packDraftId, w: 1 });
      expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1, packId: packMain, cursor: packCursor }))).toMatchObject({
        marker: "CONFLICT",
        result: { code: "WINDOW_CONFLICT" },
      });
      // A cursor this server did not issue, a window the pack does not have,
      // and a cursor on a novel scan are invalid arguments.
      expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1, packId: packHuge, cursor: "not-a-cursor" })).errorCode).toBe("INVALID_PARAMS");
      const forged = cursorOf({ v: 1, d: packDraftId, w: count + 5 });
      expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1, packId: packHuge, cursor: forged })).errorCode).toBe("INVALID_PARAMS");
      expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1, novelId: other.novelId, cursor: packCursor })).errorCode).toBe("INVALID_PARAMS");
      // A page of findings is served only for the list its cursor was cut
      // from: one that names no list is not a cursor this server issues, and
      // one cut for another list is a conflict.
      const pageWithoutList = cursorOf({ v: 1, d: packDraftId, w: 1, o: 100 });
      expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1, packId: packHuge, cursor: pageWithoutList })).errorCode).toBe("INVALID_PARAMS");
      const pageOfAnotherList = cursorOf({ v: 1, d: packDraftId, w: 1, o: 100, t: "0000000000000000" });
      expect(readTool(await callTool(grantOwner, "continuity.scan", { workspaceId: w1, packId: packHuge, cursor: pageOfAnotherList }))).toMatchObject({
        marker: "CONFLICT",
        result: { code: "WINDOW_CONFLICT" },
      });
      expect(Date.now() - started).toBeLessThan(120_000);
    }, 180_000);
  });

  // ---------------------------------------------------------------------
  // scope + role + tenant policy
  // ---------------------------------------------------------------------

  describe("scope, role and tenant policy", () => {
    // Resolved when spread or passed: the ids exist only after beforeAll.
    const target = { get workspaceId() { return w1; }, get novelId() { return novelA; } };
    const writes = (): Array<[string, Record<string, unknown>]> => [
      ["story_standards.set", { document: { language: "ไทย" }, expectedVersion: 99 }],
      ["novel_memory.set", { upsert: [{ key: "x", content: "y" }], expectedVersion: 99 }],
      ["story_data.upsert", { entry: { kind: "location", entryKey: "scope-probe", name: "probe" } }],
      ["issue.log", { idempotencyKey: "scope-probe-0001", issue: { category: "plot", severity: "info", title: "probe", detail: "probe" } }],
      ["issue.update", { issueId: 1, expectedVersion: 1, status: "fixed" }],
      ["review_checkpoint.set", { cursor: { chapterNumber: "1" } }],
    ];
    /** Reads behind story:read / review:read. */
    const reads = (): Array<[string, Record<string, unknown>]> => [
      ["story_standards.get", {}],
      ["novel_memory.get", {}],
      ["story_data.list", {}],
      ["issue.list", {}],
      ["review_checkpoint.get", {}],
    ];
    /** The scan is a chapter:read tool, addressed either way. */
    const scans = (): Array<[string, Record<string, unknown>]> => [
      ["continuity.scan", { novelId: novelA }],
      ["continuity.scan", { packId: packMain }],
    ];
    /** A read's arguments in a workspace: (workspaceId, novelId), or whatever the scan is addressed by. */
    const readArgs = (extra: Record<string, unknown>, workspaceId = w1) => ({
      workspaceId,
      ...(extra.novelId === undefined && extra.packId === undefined ? { novelId: novelA } : {}),
      ...extra,
    });

    it("a read-only grant reaches every read and not one write (INSUFFICIENT_SCOPE, service untouched)", async () => {
      for (const [name, extra] of [...reads(), ...scans()]) {
        expect((await ok(grantReadOnly, name, readArgs(extra))).workspaceId, name).toBe(w1);
      }
      for (const [name, extra] of writes()) {
        const response = await callTool(grantReadOnly, name, { ...target, ...extra });
        expect(readTool(response).errorCode, name).toBe("INSUFFICIENT_SCOPE");
        // R4A: the denial is in-band - a failed tool result carrying the
        // challenge of this tool's own write scope, and no JSON-RPC error.
        const denial = readPluginScopeDenial(response.body);
        expect(denial, name).toMatchObject({
          code: "INSUFFICIENT_SCOPE",
          requiredScope: PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].requiredScope,
        });
        expect(pluginChallengeParam(pluginScopeDenialChallenge(denial!), "error"), name).toBe("insufficient_scope");
      }
    });

    it("identity:read alone reaches nothing of 001E; chapter:read reaches the scan but no story/review tool", async () => {
      for (const [name, extra] of [...reads(), ...scans(), ...writes()]) {
        expect(readTool(await callTool(grantIdentityOnly, name, readArgs(extra))).errorCode, name).toBe("INSUFFICIENT_SCOPE");
      }
      const chapterOnly = (await runConsentAndExchange(owner, fullClient, "identity:read chapter:read")).accessToken;
      for (const [name, extra] of [...reads(), ...writes()]) {
        expect(readTool(await callTool(chapterOnly, name, { ...target, ...extra })).errorCode, name).toBe("INSUFFICIENT_SCOPE");
      }
      for (const [name, extra] of scans()) {
        expect((await ok(chapterOnly, name, readArgs(extra))).workspaceId, name).toBe(w1);
      }
    });

    it("a client allowed read scopes only can never obtain a write scope", async () => {
      const limited = await createTestPluginClient(READ_SCOPES);
      const grant = await runConsentAndExchange(owner, limited, READ_SCOPES);
      expect([...grant.scope.split(" ")].sort()).toEqual([...READ_SCOPES.split(" ")].sort());
      expect(readTool(await callTool(grant.accessToken, "novel_memory.set", { ...target, upsert: [{ key: "x", content: "y" }], expectedVersion: 99 })).errorCode).toBe("INSUFFICIENT_SCOPE");
      // Asking for a write scope with this client is refused at the consent step.
      const cookie = await sessionCookie(owner);
      const response = await fetch(`${baseUrl}/api/plugin/oauth/authorize?${new URLSearchParams({
        client_id: limited.clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "story:write",
        state: uniqueTestTag("state"), code_challenge: computePkceS256Challenge(generatePluginOpaqueToken()), code_challenge_method: "S256",
      })}`, { headers: { cookie }, redirect: "manual" });
      expect(response.status).toBe(400);
    });

    it("owner and editor write; reviewer and viewer read but are DENIED on every write (EDIT_FORBIDDEN)", async () => {
      for (const token of [grantReviewer, grantViewer]) {
        for (const [name, extra] of [...reads(), ...scans()]) {
          expect((await ok(token, name, readArgs(extra))).workspaceId, name).toBe(w1);
        }
        for (const [name, extra] of writes()) {
          const response = await callTool(token, name, { ...target, ...extra });
          expect(readTool(response).errorCode, name).toBe("EDIT_FORBIDDEN");
          expect(response.body!.error).toMatchObject({ code: -32000, data: { reason: "EDIT_FORBIDDEN" } });
        }
      }
      // An editor writes: a story data entry of its own.
      expect(await ok(grantEditor, "story_data.upsert", { ...target, entry: { kind: "timeline_event", entryKey: "editor-note", name: "บันทึกของบรรณาธิการ" } })).toMatchObject({ created: true });
      expect(await ok(grantEditor, "issue.log", { ...target, idempotencyKey: uniqueTestTag("review"), issue: { category: "pacing", severity: "info", title: "จังหวะช้า", detail: "สามบทติดกันไม่มีเหตุการณ์" } })).toMatchObject({ duplicate: false });
    });

    it("tenant isolation: every novel-addressed tool answers the same NOT_FOUND outside the tenant - also for an admin non-member", async () => {
      for (const token of [grantB, grantOutsider]) {
        const workspaceId = token === grantB ? w2 : w1;
        for (const [name, extra] of [...reads(), ...scans(), ...writes()]) {
          const response = await callTool(token, name, readArgs(extra, workspaceId));
          expect(readTool(response), name).toMatchObject({ marker: "NOT_FOUND", result: null });
          expect(response.body!.error, name).toBeUndefined();
        }
      }
      // A novel that is not bound to the workspace at all.
      const unbound = await createTestNovel({ title: "นิยายที่ไม่ได้ผูก" });
      createdNovelIds.push(unbound.id);
      expect(readTool(await callTool(grantOwner, "story_standards.get", { workspaceId: w1, novelId: unbound.id }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      // B's own novel is a different, empty world.
      expect(await ok(grantB, "story_standards.get", { workspaceId: w2, novelId: novelB })).toMatchObject({ version: null, document: null });
      expect(await ok(grantB, "novel_memory.get", { workspaceId: w2, novelId: novelB })).toMatchObject({ version: null, entries: [] });
      expect(await ok(grantB, "issue.list", { workspaceId: w2, novelId: novelB })).toMatchObject({ total: 1 });
    });

    it("a paused binding hides its story data too", async () => {
      await setBindingStatus(bindingA, "paused");
      try {
        for (const [name, extra] of [...reads(), ...scans()]) {
          expect(readTool(await callTool(grantOwner, name, readArgs(extra))), name).toMatchObject({ marker: "NOT_FOUND", result: null });
        }
        expect(readTool(await callTool(grantOwner, "novel_memory.set", { ...target, upsert: [{ key: "paused", content: "x" }], expectedVersion: 99 }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      } finally {
        await setBindingStatus(bindingA, "active");
      }
    });

    it("membership removal takes effect on the very next call", async () => {
      const db = getTestDb();
      expect((await ok(grantEditor, "story_data.list", target)).workspaceId).toBe(w1);
      await db.update(workspaceMembers).set({ status: "removed" }).where(and(eq(workspaceMembers.workspaceId, w1), eq(workspaceMembers.userId, editorUser.id)));
      expect(readTool(await callTool(grantEditor, "story_data.list", target))).toMatchObject({ marker: "NOT_FOUND", result: null });
      expect(readTool(await callTool(grantEditor, "story_data.upsert", { ...target, entry: { kind: "location", entryKey: "after-removal", name: "ไม่ควรถูกบันทึก" } }))).toMatchObject({ marker: "NOT_FOUND", result: null });
      await db.update(workspaceMembers).set({ status: "active" }).where(and(eq(workspaceMembers.workspaceId, w1), eq(workspaceMembers.userId, editorUser.id)));
    });

    it("a membership downgrade editor -> viewer takes effect on the next write", async () => {
      const db = getTestDb();
      await db.update(workspaceMembers).set({ role: "viewer" }).where(and(eq(workspaceMembers.workspaceId, w1), eq(workspaceMembers.userId, editorUser.id)));
      try {
        expect((await ok(grantEditor, "story_data.list", target)).workspaceId).toBe(w1);
        expect(readTool(await callTool(grantEditor, "issue.log", { ...target, idempotencyKey: uniqueTestTag("review"), issue: { category: "plot", severity: "info", title: "probe", detail: "probe" } }))).toMatchObject({ errorCode: "EDIT_FORBIDDEN" });
      } finally {
        await db.update(workspaceMembers).set({ role: "editor" }).where(and(eq(workspaceMembers.workspaceId, w1), eq(workspaceMembers.userId, editorUser.id)));
      }
    });
  });

  // ---------------------------------------------------------------------
  // audit
  // ---------------------------------------------------------------------

  it("plugin audit rows carry only the capability and the decision - never memory text, notes or issue detail", async () => {
    const db = getTestDb();
    const rows = await db
      .select({ eventType: pluginAuditLogs.eventType, safeMetadata: pluginAuditLogs.safeMetadata, actorUserId: pluginAuditLogs.actorUserId })
      .from(pluginAuditLogs)
      .where(inArray(pluginAuditLogs.clientId, createdClientIds));
    const allowed = rows.filter(row => row.eventType === "mcp_tool_allowed");
    const capabilities = allowed.map(row => (JSON.parse(row.safeMetadata) as { capability: string }).capability);
    for (const name of ["novel_memory.set", "issue.log", "story_standards.set", "review_checkpoint.set", "story_data.upsert", "chapter.read", "continuity.scan"]) {
      expect(capabilities, name).toContain(name);
    }
    const serialized = JSON.stringify(rows);
    for (const secret of ["ความลับของครอบครัวที่นางเอกซ่อนไว้ในบทที่เก้า", "บทที่ 12 ระบุแผลซ้าย", "อ่านถึงบท 3 ยังไม่พบปัญหา", "เรื่องย่อถึงบท 3"]) {
      expect(serialized).not.toContain(secret);
    }
    // The actor on an allowed mutation is the token's user.
    expect(allowed.every(row => typeof row.actorUserId === "number")).toBe(true);
  });
});

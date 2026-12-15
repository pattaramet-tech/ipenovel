import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Express } from "express";
import express from "express";
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";

// IPE-PLUGIN-002B integration + security suite - the Website Catalog & Episode
// Read tools through the real plugin MCP surface against a real database:
//
//   1. discovery and consent - 33 tools, three new read-only scopes, and no
//      client or grant that was issued before gets them by itself,
//   2. authorization by CURRENT database role and author ownership - an admin
//      sees every novel, an author only their own, any other account is
//      denied, and a novel outside that scope is the same NOT_FOUND as an
//      unknown one,
//   3. scope isolation - catalog, episode metadata and episode text are three
//      scopes that do not imply each other,
//   4. visibility - archived novels and draft episodes are readable by the
//      roles that own them, and no list or metadata answer carries text,
//   5. pagination - complete and ordered lists, and episode text that
//      re-joins exactly across pages of Thai text and emoji,
//   6. the numbering scan against real rows, with the intended package
//      mapping left alone,
//   7. read-only - nothing in the entitlement or financial tables, and no
//      episode row, changes while the catalog tools are only read,
//   8. changes between calls - a stale cursor, a role change, a scan that
//      pages and refuses a cursor after a change,
//   9. (R1) the package mapping is read per pair, the sale mode is one rule
//      for the list, the detail and the scan, and a cut-short inventory is
//      never reported as complete,
//   10. (R4A) the scope upgrade - a link granted the thirteen scopes of
//      001B-001E is refused a catalog tool with the challenge of the missing
//      scope, reaches it again only through a new consent, and the token of
//      the old link is never widened.
//
// Every call goes through the real OAuth flow (authorize -> consent -> token)
// and the real HTTP transport. Only synthetic rows are used; the describes
// that change a row run AFTER the read-only proof, and everything this file
// created is removed at the end.

const envSetup = vi.hoisted(() => {
  process.env.PLUGIN_FOUNDATION_ENABLED = "true";
  if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "plugin-002b-integration-secret-0123456789abcdef";
  if (!process.env.VITE_APP_ID) process.env.VITE_APP_ID = "ipenovel-plugin-002b-integration-app";
});
void envSetup;

import { COOKIE_NAME } from "@shared/const";
import { ENV } from "../_core/env";
import { sdk } from "../_core/sdk";
import {
  categories,
  episodePurchases,
  episodes,
  novelCategories,
  novels,
  packageChapterMappings,
  pluginAccessGrants,
  pluginAuditLogs,
  pluginOAuthAuthorizations,
  pluginOAuthClients,
  pluginRefreshGrants,
  users,
} from "../../drizzle/schema";
import { getCategoriesPage, listEpisodeNumberingRows, listPackageChapterMappingPairs } from "../db";
import { getTestDb } from "../test-helpers/testDb";
import { createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import {
  pluginChallengeParam,
  pluginScopeDenialChallenge,
  readPluginScopeDenial,
} from "../test-helpers/pluginScopeDenial";
import { episodeEditorRevision } from "../services/episodeEditorRevision";
import { PLUGIN_CAPABILITIES, PLUGIN_PERMISSION_SCOPES, type PluginCapability } from "./controlPlane";
import { registerPluginFoundationRoutes } from "./oauth/routes";
import { computePkceS256Challenge, generatePluginOpaqueToken, hashPluginSecret } from "./crypto";

const REDIRECT_URI = "https://chatgpt.example/callback";
const OLD_SCOPES =
  "identity:read workspace:read novel:read pack:read chapter:read draft:read draft:write checker:read checker:run story:read story:write review:read review:write";
const CATALOG_SCOPES = "catalog:read episode:read episode_content:read";
const ALL_SCOPES = `${OLD_SCOPES} ${CATALOG_SCOPES}`;
const CATALOG_TOOLS = [
  "catalog.novel.list",
  "catalog.novel.get",
  "catalog.category.list",
  "catalog.episode.list",
  "catalog.episode.get",
  "catalog.episode.read",
  "catalog.episode.scan",
];
const TOOLS_BEFORE_002B = [
  "checker.get", "checker.run", "chapter.get", "chapter.list", "chapter.read", "continuity.scan", "draft.edit",
  "draft.get", "identity.whoami", "issue.list", "issue.log", "issue.update", "novel.get", "novel.list",
  "novel_memory.get", "novel_memory.set", "pack.get", "pack.list", "review_checkpoint.get",
  "review_checkpoint.set", "story_data.list", "story_data.upsert", "story_standards.get", "story_standards.set",
  "workspace.get", "workspace.list",
];
/** The five IPE-PLUGIN-002C catalog draft writes, listed by tools/list after the catalog reads (their own suite covers them). */
const CATALOG_DRAFT_TOOLS = [
  "catalog.novel.create_draft",
  "catalog.novel.update_draft",
  "catalog.episode.create_draft",
  "catalog.episode.update_draft",
  "catalog.episode.batch_create_drafts",
];
/** The three IPE-PLUGIN-002D binding tools, listed by tools/list after the catalog drafts (their own suite covers them). */
const BINDING_TOOLS = ["workspace.binding.get", "workspace.binding.bind", "workspace.binding.unbind"];

const TEXT_SENTINEL = "เนื้อหาลับ-SECRET-TEXT-SENTINEL";
const FILE_SENTINEL = "https://r2.example/private/episode.pdf?X-Amz-Signature=SECRET-FILE-SENTINEL";
const CURSOR_INVALID =
  "The episode cursor is not valid for this episode and this connection. Read the episode again without a cursor.";
const UNKNOWN_NOVEL = 2_000_000_000;
const UNKNOWN_EPISODE = 2_000_000_000;

/** Valid arguments for each catalog tool against novel A (filled in once the fixtures exist). */
function argumentsFor(name: string): Record<string, unknown> {
  switch (name) {
    case "catalog.novel.list":
    case "catalog.category.list":
      return {};
    case "catalog.novel.get":
    case "catalog.episode.list":
    case "catalog.episode.scan":
      return { novelId: f.novelA };
    case "catalog.episode.read":
      return { novelId: f.novelA, episodeId: f.eA1, maxChars: 1_000 };
    default:
      return { novelId: f.novelA, episodeId: f.eA1 };
  }
}

let server: Server | undefined;
let baseUrl = "";
const tag = uniqueTestTag("c002b");
/** The tag without its "_" (a LIKE wildcard), for the search filters of the catalog queries. */
const hex = tag.slice(tag.indexOf("_") + 1);

function insertId(result: unknown): number {
  const header = Array.isArray(result) ? (result[0] as { insertId?: number }) : (result as { insertId?: number });
  return Number(header?.insertId);
}

const clientIds: string[] = [];

async function createTestPluginClient(allowedScopes: string) {
  const clientId = `plg_${uniqueTestTag("cli002b")}`;
  const clientSecret = generatePluginOpaqueToken();
  await getTestDb().insert(pluginOAuthClients).values({
    clientId,
    clientSecretHash: hashPluginSecret(clientSecret),
    name: `Test client ${clientId}`,
    redirectUris: JSON.stringify([REDIRECT_URI]),
    allowedScopes,
  });
  clientIds.push(clientId);
  return { clientId, clientSecret };
}

async function sessionCookie(user: TestUserFixture): Promise<string> {
  const token = await sdk.signSession({
    openId: user.openId,
    appId: process.env.VITE_APP_ID ?? "",
    name: `002B ${user.id}`,
  });
  return `${COOKIE_NAME}=${token}`;
}

type McpBody = Record<string, unknown> & {
  result?: {
    content?: Array<{ text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
    tools?: Array<Record<string, unknown>>;
    _meta?: Record<string, unknown>;
  };
  error?: { code?: number; message?: string; data?: { reason?: string } };
};

async function mcp(accessToken: string, method: string, params?: Record<string, unknown>): Promise<{ status: number; body: McpBody | null }> {
  const response = await fetch(`${baseUrl}/api/plugin/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
  return { status: response.status, body: (await response.json()) as McpBody };
}

type ToolRead = {
  /** structuredContent of a successful call; { code } of an in-band conflict. */
  result: Record<string, unknown> | null;
  /** In-band failure marker: "NOT_FOUND" | "CONFLICT", or HTTP_<status>. */
  marker: string | null;
  /**
   * Protocol-level failure reason: "INVALID_PARAMS" | "CATALOG_FORBIDDEN" | ...
   * - and "INSUFFICIENT_SCOPE", which since R4A arrives in-band (see readTool).
   */
  errorCode: string | null;
  /** The whole JSON-RPC body, for what an answer must not contain. */
  wire: string;
};

function readTool(response: { status: number; body: McpBody | null }): ToolRead {
  const body = response.body;
  if (!body) return { result: null, marker: `HTTP_${response.status}`, errorCode: null, wire: "" };
  const wire = JSON.stringify(body);
  if (body.error) {
    const error = body.error as { code?: number; data?: { reason?: string } };
    return {
      result: null,
      marker: null,
      errorCode: error.data?.reason ?? (error.code === -32602 ? "INVALID_PARAMS" : null),
      wire,
    };
  }
  const result = body.result as ToolRead["result"] & { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  if (!result) return { result: null, marker: null, errorCode: null, wire };
  const isError = result.isError === true;
  const text = (result.content?.[0]?.text ?? null) as string | null;
  const structured = (result.structuredContent as Record<string, unknown> | null) ?? null;
  // R4A: a scope denial is in-band too - a failed tool result whose
  // structuredContent only names the missing scope. It is reported by
  // `errorCode`, like the protocol error it replaced, and carries no result.
  if (isError && structured?.code === "INSUFFICIENT_SCOPE") {
    return { result: null, marker: null, errorCode: "INSUFFICIENT_SCOPE", wire };
  }
  // An in-band failure is reported by `marker` only; `errorCode` stays for
  // protocol-level failures.
  return { result: structured, marker: isError ? text : null, errorCode: null, wire };
}

async function callTool(accessToken: string, name: string, args: Record<string, unknown> = {}): Promise<ToolRead> {
  return readTool(await mcp(accessToken, "tools/call", { name, arguments: args }));
}

/** The error message of a protocol-level failure. */
function errorMessage(read: ToolRead): string {
  return String((JSON.parse(read.wire || "{}").error as { message?: string } | undefined)?.message ?? "");
}

/** A successful call's structured result; fails the test on any other outcome. */
async function ok(accessToken: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const read = await callTool(accessToken, name, args);
  if (read.result === null || read.marker !== null || read.errorCode !== null) {
    throw new Error(`${name} did not succeed: ${read.errorCode ?? read.marker ?? "no result"} ${errorMessage(read)}`);
  }
  return read.result;
}

/** GET /api/plugin/oauth/authorize as the signed-in user: the consent page, or the JSON error the endpoint answers with. */
async function beginAuthorize(user: TestUserFixture, client: { clientId: string; clientSecret: string }, scope: string, state: string) {
  const verifier = generatePluginOpaqueToken();
  const challenge = computePkceS256Challenge(verifier);
  const response = await fetch(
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
    { headers: { cookie: await sessionCookie(user) }, redirect: "manual" }
  );
  const html = response.status === 200 ? await response.text() : "";
  const error = response.status === 200 ? null : ((await response.json().catch(() => ({}))) as { error?: string }).error ?? null;
  return { response, verifier, html, error };
}

/**
 * One real authorize -> consent -> token flow. A declined consent stops at the
 * redirect (no code to exchange) and returns that redirect's location.
 */
async function consent(
  user: TestUserFixture,
  client: { clientId: string; clientSecret: string },
  scope: string,
  decision: "approve" | "deny" = "approve"
): Promise<{ accessToken: string; refreshToken: string; scope: string; consentHtml: string; redirect: string }> {
  const state = uniqueTestTag("state");
  const { response, verifier, html } = await beginAuthorize(user, client, scope, state);
  if (response.status !== 200) throw new Error(`authorize answered ${response.status}: ${response.headers.get("location") ?? ""}`);
  const csrfToken = /name="csrfToken" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const consentResponse = await fetch(`${baseUrl}/api/plugin/oauth/authorize/consent`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `${await sessionCookie(user)}; plugin_oauth_consent_csrf=${csrfToken}`,
    },
    body: new URLSearchParams({ state, csrfToken, decision }).toString(),
    redirect: "manual",
  });
  expect(consentResponse.status).toBe(302);
  const redirect = consentResponse.headers.get("location") ?? "";
  const code = new URL(redirect).searchParams.get("code");
  if (decision === "deny") {
    expect(code).toBeNull();
    return { accessToken: "", refreshToken: "", scope: "", consentHtml: html, redirect };
  }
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
  return {
    accessToken: String(body.access_token),
    refreshToken: String(body.refresh_token),
    scope: String(body.scope),
    consentHtml: html,
    redirect,
  };
}

/** The token endpoint's refresh grant for one client. */
async function refresh(
  client: { clientId: string; clientSecret: string },
  refreshToken: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}/api/plugin/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`,
    },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function listTools(accessToken: string): Promise<Array<Record<string, unknown>>> {
  const response = await mcp(accessToken, "tools/list");
  return response.body?.result?.tools ?? [];
}

async function insertEpisode(input: {
  novelId: number;
  episodeNumber: string;
  title?: string;
  saleMode?: "chapter" | "package";
  isPublished?: boolean;
  price?: string;
  isFree?: boolean;
  content?: string | null;
  fileUrl?: string | null;
}): Promise<number> {
  const result = await getTestDb().insert(episodes).values({
    novelId: input.novelId,
    episodeNumber: input.episodeNumber,
    title: input.title ?? `ตอน ${input.episodeNumber} ${tag}`,
    saleMode: input.saleMode ?? "chapter",
    isPublished: input.isPublished ?? true,
    price: input.price ?? "0.00",
    isFree: input.isFree ?? true,
    content: input.content ?? null,
    fileUrl: input.fileUrl ?? null,
  });
  return insertId(result);
}

/** No lone half of a surrogate pair anywhere in the text. */
function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const COMBINING_MARK_HEAD = new RegExp("^\\p{M}", "u");

/**
 * The read-only proof: a digest over every entitlement and financial table
 * (whole tables, by the engine's own row checksum) and over the fixture rows
 * the catalog tools read - id, number, title, price, flags, the stored text's
 * digest and the update time. Equal before and after = nothing was written.
 */
async function readOnlyFingerprint(): Promise<string> {
  const db = getTestDb();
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
    const res: unknown = await db.execute(sql.raw(`CHECKSUM TABLE \`${table}\``));
    const rows = (Array.isArray(res) ? res[0] : res) as Array<Record<string, unknown>>;
    parts.push(`${table}:${rows.map(row => `${row.Checksum}`).join(",")}`);
  }
  const fixture = await db
    .select({
      id: episodes.id,
      novelId: episodes.novelId,
      episodeNumber: episodes.episodeNumber,
      title: episodes.title,
      price: episodes.price,
      isFree: episodes.isFree,
      isPublished: episodes.isPublished,
      saleMode: episodes.saleMode,
      updatedAt: episodes.updatedAt,
      contentSha: sql<string>`COALESCE(SHA2(${episodes.content}, 256), '-')`,
    })
    .from(episodes)
    .where(inArray(episodes.novelId, fixtureNovelIds))
    .orderBy(episodes.id);
  for (const row of fixture) {
    parts.push(
      [row.id, row.novelId, row.episodeNumber, row.title, row.price, row.isFree, row.isPublished, row.saleMode, row.updatedAt, row.contentSha].join("|")
    );
  }
  return createHash("sha256").update(parts.join("\n"), "utf8").digest("hex");
}

const fixtureNovelIds: number[] = [];
const createdUserIds: number[] = [];

type Fixture = {
  admin: TestUserFixture;
  authorA: TestUserFixture;
  authorB: TestUserFixture;
  plain: TestUserFixture;
  categoryIds: number[];
  novelA: number;
  novelB: number;
  novelC: number;
  eA1: number;
  eA4: number;
  eB1: number;
  purchaseId: number;
  longContent: string;
  oldClient: { clientId: string; clientSecret: string };
  grantAdmin: string;
  grantAuthorA: string;
  grantAuthorB: string;
  grantPlain: string;
  grantCatalogOnly: string;
  grantEpisodeOnly: string;
  grantContentOnly: string;
  grantOldOnly: string;
};

let f: Fixture;
let fingerprintBefore = "";

beforeAll(async () => {
  const app: Express = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false }));
  registerPluginFoundationRoutes(app);
  const started = createServer(app);
  server = started;
  await new Promise<void>((resolve) => {
    started.listen(0, "127.0.0.1", () => resolve());
  });
  const address = started.address();
  if (typeof address !== "object" || address === null) throw new Error("no test server address");
  baseUrl = `http://127.0.0.1:${address.port}`;

  const db = getTestDb();

  const admin = await createTestUser({ role: "admin", name: `002B admin ${tag}` });
  const authorA = await createTestUser({ role: "author", name: `002B author A ${tag}` });
  const authorB = await createTestUser({ role: "author", name: `002B author B ${tag}` });
  const plain = await createTestUser({ role: "user", name: `002B plain ${tag}` });
  createdUserIds.push(admin.id, authorA.id, authorB.id, plain.id);

  const categoryIds: number[] = [];
  for (const category of [
    { name: `โรแมนซี ${tag}`, slug: `romance-${tag}` },
    { name: `แฟนตาซี ${tag}`, slug: `fantasy-${tag}` },
  ]) {
    categoryIds.push(insertId(await db.insert(categories).values(category)));
  }

  // Three catalog novels: A belongs to author A, B to author B (archived), C
  // to nobody (a legacy novel without an owner, archived).
  const base = new Date("2026-01-01T00:00:00.000Z");
  const novelIds: number[] = [];
  const novelSpecs = [
    { title: `นิยาย A ${tag}`, authorUserId: authorA.id, publicationStatus: "published" as const },
    { title: `นิยาย B ${tag}`, authorUserId: authorB.id, publicationStatus: "archived" as const },
    { title: `นิยาย C ${tag}`, authorUserId: null, publicationStatus: "archived" as const },
  ];
  for (let index = 0; index < novelSpecs.length; index += 1) {
    const spec = novelSpecs[index];
    novelIds.push(
      insertId(
        await db.insert(novels).values({
          title: spec.title,
          slug: `c002b-${index}-${tag}`,
          author: `ผู้แต่ง ${index}`,
          authorUserId: spec.authorUserId,
          description: `เรื่องย่อ ${index} ${tag}`,
          publicationStatus: spec.publicationStatus,
          storyStatus: "ongoing",
          createdAt: new Date(base.getTime() + index * 1000),
        })
      )
    );
  }
  const novelA = novelIds[0];
  const novelB = novelIds[1];
  const novelC = novelIds[2];
  await db.insert(novelCategories).values([
    { novelId: novelA, categoryId: categoryIds[0] },
    { novelId: novelA, categoryId: categoryIds[1] },
  ]);
  fixtureNovelIds.push(novelA, novelB, novelC);

  // Novel A, built so the scan has something to say:
  //   1, 2, 3     published chapters (1 is paid and long)
  //   04, 4       one chapter number written twice (04 is a draft; 4 is paid)
  //   7           published - chapters 5 and 6 are missing
  //   8 - 10      a package, with its split chapters 8, 9, 10 (drafts) mapped to it
  //   11          a legacy file package without a parsable range
  const longContent = [
    "นายพรานหนุ่มเดินนำทางพวกเขาข้ามสะพานไม้เก่า ที่มีแผ่นไม้แตกอยู่หลายแผ่น 👍🏽👨‍🦰 ",
    "เธอเล่าว่าเมื่อคืนมีเสียงประหลาดดังมาจากซอยเขาที่ไม่มีใครกล้าเข้าใกล้ ก็ข็ค็😢 ",
    "ไฟโป๊ะในมือของเด็กชายส่องแสงริบหรี่ไปถึงกำแพงหินที่ปกคลุมด้วยมอสสีเขียวขี้ม้า 😀🎉 ",
  ]
    .map(sentence => sentence.repeat(120))
    .join(` ${TEXT_SENTINEL} `);
  const text = (chapter: number) => `บทที่ ${chapter} ${TEXT_SENTINEL} ${tag}`;
  const eA1 = await insertEpisode({ novelId: novelA, episodeNumber: "1", isFree: false, price: "45.00", content: longContent });
  await insertEpisode({ novelId: novelA, episodeNumber: "2", content: text(2) });
  await insertEpisode({ novelId: novelA, episodeNumber: "3", content: text(3) });
  await insertEpisode({ novelId: novelA, episodeNumber: "04", isPublished: false, content: text(4) });
  const eA4 = await insertEpisode({ novelId: novelA, episodeNumber: "4", isFree: false, price: "30.00", content: text(4) });
  await insertEpisode({ novelId: novelA, episodeNumber: "7", content: text(7) });
  const pack = await insertEpisode({
    novelId: novelA,
    episodeNumber: "8 - 10",
    title: `แพ็ก 8 - 10 ${tag}`,
    saleMode: "package",
    isFree: false,
    price: "99.00",
  });
  const mappings: Array<{ novelId: number; packageEpisodeId: number; chapterEpisodeId: number; derivation: string }> = [];
  for (const number of ["8", "9", "10"]) {
    const chapterEpisodeId = await insertEpisode({ novelId: novelA, episodeNumber: number, isPublished: false, content: `บทที่ ${number} ${TEXT_SENTINEL}` });
    mappings.push({ novelId: novelA, packageEpisodeId: pack, chapterEpisodeId, derivation: "content_heading_split" });
  }
  await db.insert(packageChapterMappings).values(mappings);
  await insertEpisode({
    novelId: novelA,
    episodeNumber: "11",
    title: `แพ็กไฟล์เก่า ${tag}`,
    saleMode: "package",
    isFree: false,
    price: "120.00",
    fileUrl: FILE_SENTINEL,
  });

  // Novel B (author B, archived): one paid chapter.
  const eB1 = await insertEpisode({ novelId: novelB, episodeNumber: "1", isFree: false, price: "25.00", content: `ของ B ${TEXT_SENTINEL}` });

  // The plain account owns a real entitlement on novel A's paid chapter 1: a
  // purchase makes a reader, not a catalog user.
  const purchaseId = insertId(
    await db.insert(episodePurchases).values({ userId: plain.id, novelId: novelA, episodeId: eA1, pricePaid: "45.00" })
  );

  // One client per grant of the admin: a second consent of the same user and
  // client widens the existing grant, and the scope-isolation grants must stay
  // exactly as narrow as they were asked for.
  const fullClient = await createTestPluginClient(ALL_SCOPES);
  const oldClient = await createTestPluginClient(OLD_SCOPES);
  const grantAdmin = (await consent(admin, fullClient, ALL_SCOPES)).accessToken;
  const grantAuthorA = (await consent(authorA, fullClient, ALL_SCOPES)).accessToken;
  const grantAuthorB = (await consent(authorB, fullClient, ALL_SCOPES)).accessToken;
  const grantPlain = (await consent(plain, fullClient, ALL_SCOPES)).accessToken;
  const narrow = async (scope: string) => (await consent(admin, await createTestPluginClient(scope), scope)).accessToken;
  const grantCatalogOnly = await narrow("identity:read catalog:read");
  const grantEpisodeOnly = await narrow("identity:read episode:read");
  const grantContentOnly = await narrow("identity:read episode_content:read");
  const grantOldOnly = await narrow(OLD_SCOPES);

  f = {
    admin,
    authorA,
    authorB,
    plain,
    categoryIds,
    novelA,
    novelB,
    novelC,
    eA1,
    eA4,
    eB1,
    purchaseId,
    longContent,
    oldClient,
    grantAdmin,
    grantAuthorA,
    grantAuthorB,
    grantPlain,
    grantCatalogOnly,
    grantEpisodeOnly,
    grantContentOnly,
    grantOldOnly,
  };
  fingerprintBefore = await readOnlyFingerprint();
});

afterAll(async () => {
  const db = getTestDb();
  await db.delete(pluginAuditLogs).where(inArray(pluginAuditLogs.clientId, clientIds));
  await db.delete(pluginOAuthAuthorizations).where(inArray(pluginOAuthAuthorizations.clientId, clientIds));
  await db.delete(pluginOAuthClients).where(inArray(pluginOAuthClients.clientId, clientIds));
  await db.delete(episodePurchases).where(eq(episodePurchases.id, f.purchaseId));
  // Only what this file created is removed: its novels' episodes, mappings and
  // category links, then the novels, categories and users.
  await db.delete(packageChapterMappings).where(inArray(packageChapterMappings.novelId, fixtureNovelIds));
  await db.delete(novelCategories).where(inArray(novelCategories.novelId, fixtureNovelIds));
  const ownEpisodes = await db.select({ id: episodes.id }).from(episodes).where(inArray(episodes.novelId, fixtureNovelIds));
  await deleteFixtures({
    episodeIds: ownEpisodes.map(row => row.id),
    novelIds: [...fixtureNovelIds],
    userIds: [...createdUserIds],
  });
  await db.delete(categories).where(inArray(categories.id, f.categoryIds));
  await new Promise<void>((resolve, reject) =>
    server ? server.close(error => (error ? reject(error) : resolve())) : resolve()
  );
});

// ---------------------------------------------------------------------------
// 1. discovery, consent and scopes
// ---------------------------------------------------------------------------

describe("002B discovery, consent and scopes", () => {
  it("tools/list advertises 41 tools: the 26 of 001B-001E unchanged + the 7 catalog tools + the 5 catalog draft writes of 002C + the 3 binding tools of 002D, as closed objects", async () => {
    const tools = await listTools(f.grantAdmin);
    expect(tools.map(tool => tool.name).sort()).toEqual([...TOOLS_BEFORE_002B, ...CATALOG_TOOLS, ...CATALOG_DRAFT_TOOLS, ...BINDING_TOOLS].sort());
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
    for (const name of CATALOG_TOOLS) {
      expect(byName[name]?.inputSchema, name).toMatchObject({ type: "object", additionalProperties: false });
      expect(String(byName[name]?.description), name).not.toBe("undefined");
      expect(JSON.stringify(byName[name]?.inputSchema), name).not.toContain("actorUserId");
    }
    for (const name of BINDING_TOOLS) {
      expect(byName[name]?.inputSchema, name).toMatchObject({ type: "object", additionalProperties: false });
      expect(String(byName[name]?.description), name).not.toBe("undefined");
      expect(JSON.stringify(byName[name]?.inputSchema), name).not.toContain("actorUserId");
    }
  });

  it("a grant without any catalog scope still lists every tool (listing is not the gate)", async () => {
    expect((await listTools(f.grantOldOnly)).map(tool => tool.name)).toHaveLength(41);
  });

  it("the consent page shows the three catalog scopes as read-only, and the token carries exactly what was asked", async () => {
    const scope = `identity:read ${CATALOG_SCOPES}`;
    const grant = await consent(f.admin, await createTestPluginClient(scope), scope);
    expect(grant.consentHtml).toContain("<h2>อ่านข้อมูล</h2>");
    expect(grant.consentHtml).not.toContain("<h2>เปลี่ยนแปลงข้อมูล</h2>");
    expect(grant.consentHtml).toContain("สิทธิ์เหล่านี้เป็นแบบอ่านอย่างเดียว");
    for (const catalogScope of ["catalog:read", "episode:read", "episode_content:read"]) {
      expect(grant.consentHtml).toContain(`<code>${catalogScope}</code>`);
    }
    // The copy says what the text scope reads, paid episodes included.
    expect(grant.consentHtml).toContain("อ่านเนื้อความของตอนและแพ็กตอนบนเว็บ");
    expect(grant.scope.split(" ").sort()).toEqual(["catalog:read", "episode:read", "episode_content:read", "identity:read"]);
  });

  it("a client registered before 002B does not get the catalog scopes by itself", async () => {
    const refused = await beginAuthorize(f.admin, f.oldClient, `identity:read catalog:read`, uniqueTestTag("state"));
    expect(refused.response.status).toBe(400);
    expect(refused.error).toBe("invalid_scope");
    expect(refused.html).toBe("");
    // Its original scopes still work.
    const again = await beginAuthorize(f.admin, f.oldClient, "identity:read", uniqueTestTag("state"));
    expect(again.response.status).toBe(200);
    expect(again.html).toContain("<code>identity:read</code>");
  });

  it("a grant that never asked for the catalog scopes cannot call one - and the catalog scopes reach no older tool", async () => {
    for (const name of CATALOG_TOOLS) {
      const read = await callTool(f.grantOldOnly, name, argumentsFor(name));
      expect(read.errorCode, name).toBe("INSUFFICIENT_SCOPE");
      expect(read.result, name).toBeNull();
    }
    const catalogOnly = await consent(f.admin, await createTestPluginClient(CATALOG_SCOPES), CATALOG_SCOPES);
    for (const name of ["identity.whoami", "workspace.list", "novel.list", "chapter.read", "story_standards.get", "draft.edit"]) {
      expect((await callTool(catalogOnly.accessToken, name, {})).errorCode, name).toBe("INSUFFICIENT_SCOPE");
    }
  });

  it("each catalog tool needs exactly its own scope - the three do not imply each other", async () => {
    const needs: Record<string, string> = {
      "catalog.novel.list": "catalog:read",
      "catalog.novel.get": "catalog:read",
      "catalog.category.list": "catalog:read",
      "catalog.episode.list": "episode:read",
      "catalog.episode.get": "episode:read",
      "catalog.episode.scan": "episode:read",
      "catalog.episode.read": "episode_content:read",
    };
    for (const name of CATALOG_TOOLS) {
      for (const [grant, held] of [
        [f.grantCatalogOnly, "catalog:read"],
        [f.grantEpisodeOnly, "episode:read"],
        [f.grantContentOnly, "episode_content:read"],
      ] as const) {
        const read = await callTool(grant, name, argumentsFor(name));
        if (held === needs[name]) {
          expect(read.errorCode, `${name} with ${held}`).toBeNull();
          expect(read.marker, `${name} with ${held}`).toBeNull();
        } else {
          expect(read.errorCode, `${name} with ${held}`).toBe("INSUFFICIENT_SCOPE");
          expect(read.wire, `${name} with ${held}`).not.toContain(TEXT_SENTINEL);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 1b. (R4A) scope upgrade - a link granted the thirteen scopes of 001B-001E
//     reaches the catalog tools only through a NEW consent.
//
//     Three things could change on an upgrade and only one may: the GRANT of
//     (user, client) widens when the user consents again; a token keeps the
//     scope of its own row for as long as it lives, and so does every token
//     refreshed from it; the client's allowedScopes is never touched (a
//     client registered with thirteen scopes is refused the three by the
//     authorize endpoint - see the discovery describe above).
// ---------------------------------------------------------------------------

/** A scope string in canonical form, so two grants of the same scopes compare equal. */
function sortedScopes(scope: string): string[] {
  return scope.split(/\s+/).filter(Boolean).sort();
}

async function accessTokenScope(token: string): Promise<string | null> {
  const rows = await getTestDb()
    .select({ scope: pluginAccessGrants.scope })
    .from(pluginAccessGrants)
    .where(eq(pluginAccessGrants.tokenHash, hashPluginSecret(token)));
  return rows[0]?.scope ?? null;
}

async function refreshTokenScope(token: string): Promise<string | null> {
  const rows = await getTestDb()
    .select({ scope: pluginRefreshGrants.scope })
    .from(pluginRefreshGrants)
    .where(eq(pluginRefreshGrants.tokenHash, hashPluginSecret(token)));
  return rows[0]?.scope ?? null;
}

async function grantScopeOf(userId: number, clientId: string): Promise<string | null> {
  const rows = await getTestDb()
    .select({ scope: pluginOAuthAuthorizations.scope })
    .from(pluginOAuthAuthorizations)
    .where(and(eq(pluginOAuthAuthorizations.userId, userId), eq(pluginOAuthAuthorizations.clientId, clientId)));
  expect(rows).toHaveLength(1);
  return rows[0]?.scope ?? null;
}

async function accessTokenCount(clientId: string): Promise<number> {
  const rows = await getTestDb()
    .select({ count: sql<number>`count(*)` })
    .from(pluginAccessGrants)
    .where(eq(pluginAccessGrants.clientId, clientId));
  return Number(rows[0]?.count ?? 0);
}

describe("R4A scope upgrade - thirteen scopes to sixteen, through a new consent only", () => {
  const PUBLIC_BASE_URL = "https://ipenovel.example";
  const METADATA_URL = `${PUBLIC_BASE_URL}/.well-known/oauth-protected-resource/api/plugin/mcp`;
  let configuredBaseUrl = "";

  beforeAll(() => {
    // The challenges point at the protected-resource document, which exists
    // only while the deployment's public base URL is configured.
    configuredBaseUrl = ENV.pluginPublicBaseUrl;
    ENV.pluginPublicBaseUrl = PUBLIC_BASE_URL;
  });

  afterAll(() => {
    ENV.pluginPublicBaseUrl = configuredBaseUrl;
  });

  const callNovelList = (accessToken: string) => mcp(accessToken, "tools/call", { name: "catalog.novel.list", arguments: {} });
  const refusedCatalogRead = (body: McpBody | null) => readPluginScopeDenial(body);

  it("a link granted before 002B is refused a catalog tool by a failed tool result that challenges exactly the missing scope", async () => {
    const client = await createTestPluginClient(ALL_SCOPES);
    const old = await consent(f.admin, client, OLD_SCOPES);
    expect(sortedScopes(old.scope)).toEqual(sortedScopes(OLD_SCOPES));

    const response = await callNovelList(old.accessToken);
    expect(response.status).toBe(200);
    const denial = refusedCatalogRead(response.body);
    expect(denial).toMatchObject({ code: "INSUFFICIENT_SCOPE", requiredScope: "catalog:read" });
    const challenge = pluginScopeDenialChallenge(denial!);
    expect(challenge.startsWith("Bearer ")).toBe(true);
    expect(pluginChallengeParam(challenge, "error")).toBe("insufficient_scope");
    expect(pluginChallengeParam(challenge, "scope")).toBe("catalog:read");
    expect(pluginChallengeParam(challenge, "resource_metadata")).toBe(METADATA_URL);
    expect(pluginChallengeParam(challenge, "error_description")).not.toBeNull();
    // The tool did not run: no JSON-RPC error, no catalog data on the wire.
    expect(response.body!.error).toBeUndefined();
    expect(response.body!.result!.structuredContent).toEqual({ code: "INSUFFICIENT_SCOPE", requiredScope: "catalog:read" });
    expect(JSON.stringify(response.body)).not.toContain(tag);
  });

  it("the challenged scope and metadata URL are ones this deployment really publishes", async () => {
    const document = (await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource/api/plugin/mcp`)).json()) as Record<string, unknown>;
    expect(document.resource).toBe(`${PUBLIC_BASE_URL}/api/plugin/mcp`);
    expect(document.authorization_servers).toEqual([PUBLIC_BASE_URL]);
    // The documents publish every scope the registry declares (19 since 002D),
    // not the sixteen this describe's own links are granted.
    expect([...(document.scopes_supported as string[])].sort()).toEqual([...PLUGIN_PERMISSION_SCOPES].sort());
    // The listed server is this deployment, and it offers the scope the challenge asked for.
    const metadata = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(PUBLIC_BASE_URL);
    expect([...(metadata.scopes_supported as string[])].sort()).toEqual([...PLUGIN_PERMISSION_SCOPES].sort());
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    // ... and the unauthenticated 401 of the same transport names that document.
    const anonymous = await fetch(`${baseUrl}/api/plugin/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe(
      `Bearer realm="ipenovel-plugin", resource_metadata="${METADATA_URL}", scope="identity:read"`
    );
  });

  it("the upgrade is a new consent: the user approves the three scopes, a NEW token carries sixteen and calls the tool that was refused", async () => {
    const client = await createTestPluginClient(ALL_SCOPES);
    const old = await consent(f.admin, client, OLD_SCOPES);
    expect(refusedCatalogRead((await callNovelList(old.accessToken)).body)).not.toBeNull();

    const upgraded = await consent(f.admin, client, ALL_SCOPES);
    expect(sortedScopes(upgraded.scope)).toEqual(sortedScopes(ALL_SCOPES));
    expect(upgraded.scope.split(" ")).toHaveLength(16);
    // The consent page put the three new scopes in front of the user.
    expect(upgraded.consentHtml).toContain("<h2>อ่านข้อมูล</h2>");
    for (const scope of ["catalog:read", "episode:read", "episode_content:read"]) {
      expect(upgraded.consentHtml).toContain(`<code>${scope}</code>`);
    }
    // A different token pair from the old link's ...
    expect(upgraded.accessToken).not.toBe(old.accessToken);
    expect(upgraded.refreshToken).not.toBe(old.refreshToken);
    // ... that now passes the gate the old one is still refused by ...
    const result = await ok(upgraded.accessToken, "catalog.novel.list", { search: hex });
    expect(result.visibleScope).toBe("all");
    expect(result.total).toBe(3);
    // ... and lost nothing the link already had.
    expect((await ok(upgraded.accessToken, "identity.whoami")).userId).toBe(f.admin.id);
  });

  it("the old token is never widened: its row still says thirteen while the grant says sixteen, and it is still refused", async () => {
    const client = await createTestPluginClient(ALL_SCOPES);
    const old = await consent(f.admin, client, OLD_SCOPES);
    await consent(f.admin, client, ALL_SCOPES);

    // The grant of (user, client) holds sixteen ...
    expect(sortedScopes((await grantScopeOf(f.admin.id, client.clientId)) ?? "")).toEqual(sortedScopes(ALL_SCOPES));
    // ... the token issued before the upgrade holds what it was issued with.
    expect(sortedScopes((await accessTokenScope(old.accessToken)) ?? "")).toEqual(sortedScopes(OLD_SCOPES));
    expect(sortedScopes((await refreshTokenScope(old.refreshToken)) ?? "")).toEqual(sortedScopes(OLD_SCOPES));
    // Still refused the catalog tool, by the same challenge as before the upgrade ...
    expect(refusedCatalogRead((await callNovelList(old.accessToken)).body)).toMatchObject({
      code: "INSUFFICIENT_SCOPE",
      requiredScope: "catalog:read",
    });
    // ... and still good for what it was issued for.
    expect((await ok(old.accessToken, "identity.whoami")).userId).toBe(f.admin.id);
  });

  it("a refresh of the old link inherits that link's thirteen scopes verbatim - never the sixteen of the widened grant", async () => {
    const client = await createTestPluginClient(ALL_SCOPES);
    const old = await consent(f.admin, client, OLD_SCOPES);
    await consent(f.admin, client, ALL_SCOPES);
    expect(sortedScopes((await grantScopeOf(f.admin.id, client.clientId)) ?? "")).toEqual(sortedScopes(ALL_SCOPES));

    const refreshed = await refresh(client, old.refreshToken);
    expect(refreshed.status).toBe(200);
    expect(sortedScopes(String(refreshed.body.scope))).toEqual(sortedScopes(OLD_SCOPES));
    const token = String(refreshed.body.access_token);
    expect(token).not.toBe(old.accessToken);
    expect(sortedScopes((await accessTokenScope(token)) ?? "")).toEqual(sortedScopes(OLD_SCOPES));
    expect(refusedCatalogRead((await callNovelList(token)).body)).toMatchObject({
      code: "INSUFFICIENT_SCOPE",
      requiredScope: "catalog:read",
    });
    expect((await ok(token, "identity.whoami")).userId).toBe(f.admin.id);
  });

  it("a declined upgrade grants nothing: no code, the grant keeps its thirteen scopes, and no token row appears", async () => {
    const client = await createTestPluginClient(ALL_SCOPES);
    const old = await consent(f.admin, client, OLD_SCOPES);
    const tokensBefore = await accessTokenCount(client.clientId);

    const declined = await consent(f.admin, client, ALL_SCOPES, "deny");
    const location = new URL(declined.redirect);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("code")).toBeNull();

    expect(sortedScopes((await grantScopeOf(f.admin.id, client.clientId)) ?? "")).toEqual(sortedScopes(OLD_SCOPES));
    expect(await accessTokenCount(client.clientId)).toBe(tokensBefore);
    expect(refusedCatalogRead((await callNovelList(old.accessToken)).body)).toMatchObject({
      code: "INSUFFICIENT_SCOPE",
      requiredScope: "catalog:read",
    });
  });

  it("one account's upgrade never widens another account's link to the same client, and the upgraded token stays its owner's", async () => {
    const client = await createTestPluginClient(ALL_SCOPES);
    const adminLink = await consent(f.admin, client, OLD_SCOPES);
    const authorLink = await consent(f.authorB, client, OLD_SCOPES);

    // Author B upgrades; the admin's link to the same client is what it was.
    const upgraded = await consent(f.authorB, client, ALL_SCOPES);
    expect(sortedScopes((await grantScopeOf(f.authorB.id, client.clientId)) ?? "")).toEqual(sortedScopes(ALL_SCOPES));
    expect(sortedScopes((await grantScopeOf(f.admin.id, client.clientId)) ?? "")).toEqual(sortedScopes(OLD_SCOPES));
    expect(sortedScopes((await accessTokenScope(adminLink.accessToken)) ?? "")).toEqual(sortedScopes(OLD_SCOPES));
    expect(refusedCatalogRead((await callNovelList(adminLink.accessToken)).body)).toMatchObject({
      code: "INSUFFICIENT_SCOPE",
      requiredScope: "catalog:read",
    });

    // The widened token is author B's and answers for author B only: it
    // lists B's novel, not another author's or the admin's whole catalog.
    expect((await ok(upgraded.accessToken, "identity.whoami")).userId).toBe(f.authorB.id);
    const listed = await ok(upgraded.accessToken, "catalog.novel.list", {});
    expect(listed.visibleScope).toBe("owned");
    expect((listed.novels as Array<{ novelId: number }>).map(novel => novel.novelId)).toEqual([f.novelB]);
    expect((await callTool(upgraded.accessToken, "catalog.novel.get", { novelId: f.novelA })).marker).toBe("NOT_FOUND");
    // Author B's older token is untouched too.
    expect((await ok(authorLink.accessToken, "identity.whoami")).userId).toBe(f.authorB.id);
    expect(refusedCatalogRead((await callNovelList(authorLink.accessToken)).body)).not.toBeNull();
  });

  it("the challenge is for a missing scope only - a role denial and a tenant miss carry none", async () => {
    const forbidden = await callTool(f.grantPlain, "catalog.novel.list", {});
    expect(forbidden.errorCode).toBe("CATALOG_FORBIDDEN");
    expect(forbidden.wire).not.toContain("mcp/www_authenticate");
    const miss = await callTool(f.grantAuthorB, "catalog.novel.get", { novelId: f.novelA });
    expect(miss.marker).toBe("NOT_FOUND");
    expect(miss.wire).not.toContain("mcp/www_authenticate");
  });

  it("tools/list declares the auth policy of all forty-one tools, each holding exactly its registry scope", async () => {
    const tools = await listTools(f.grantAdmin);
    expect(tools).toHaveLength(41);
    const declared = new Set<string>();
    for (const tool of tools) {
      const requiredScope = PLUGIN_CAPABILITIES[tool.name as PluginCapability].requiredScope;
      const policy = [{ type: "oauth2", scopes: [requiredScope] }];
      expect(tool.securitySchemes, String(tool.name)).toEqual(policy);
      expect(tool._meta, String(tool.name)).toEqual({ securitySchemes: policy });
      declared.add(requiredScope);
    }
    // Together the tools need every scope of the registry - none is left out, none is invented.
    expect(Array.from(declared).sort()).toEqual([...PLUGIN_PERMISSION_SCOPES].sort());
  });

  it("the authorize and token endpoints accept the resource parameter the OpenAI host appends to both requests", async () => {
    const client = await createTestPluginClient(ALL_SCOPES);
    const verifier = generatePluginOpaqueToken();
    const state = uniqueTestTag("state");
    // The identifier the protected-resource document publishes - sent back verbatim.
    const resource = `${PUBLIC_BASE_URL}/api/plugin/mcp`;
    const authorize = await fetch(`${baseUrl}/api/plugin/oauth/authorize?${new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      response_mode: "query",
      scope: ALL_SCOPES,
      state,
      code_challenge: computePkceS256Challenge(verifier),
      code_challenge_method: "S256",
      resource,
    })}`, { headers: { cookie: await sessionCookie(f.admin) }, redirect: "manual" });
    expect(authorize.status).toBe(200);
    const csrfToken = /name="csrfToken" value="([^"]+)"/.exec(await authorize.text())?.[1] ?? "";
    const decision = await fetch(`${baseUrl}/api/plugin/oauth/authorize/consent`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: `${await sessionCookie(f.admin)}; plugin_oauth_consent_csrf=${csrfToken}`,
      },
      body: new URLSearchParams({ state, csrfToken, decision: "approve" }).toString(),
      redirect: "manual",
    });
    const code = new URL(decision.headers.get("location") ?? "").searchParams.get("code");
    expect(code).toBeTruthy();
    const token = await fetch(`${baseUrl}/api/plugin/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`,
      },
      body: JSON.stringify({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT_URI, resource }),
    });
    expect(token.status).toBe(200);
    const grant = (await token.json()) as { scope: string; access_token: string };
    expect(sortedScopes(grant.scope)).toEqual(sortedScopes(ALL_SCOPES));
    expect((await ok(grant.access_token, "identity.whoami")).userId).toBe(f.admin.id);
  });

  it("every catalog tool challenges the thirteen-scope link for its own scope", async () => {
    const needs: Record<string, string> = {
      "catalog.novel.list": "catalog:read",
      "catalog.novel.get": "catalog:read",
      "catalog.category.list": "catalog:read",
      "catalog.episode.list": "episode:read",
      "catalog.episode.get": "episode:read",
      "catalog.episode.scan": "episode:read",
      "catalog.episode.read": "episode_content:read",
    };
    for (const name of CATALOG_TOOLS) {
      const response = await mcp(f.grantOldOnly, "tools/call", { name, arguments: argumentsFor(name) });
      const denial = readPluginScopeDenial(response.body);
      expect(denial, name).toMatchObject({ code: "INSUFFICIENT_SCOPE", requiredScope: needs[name] });
      expect(pluginChallengeParam(pluginScopeDenialChallenge(denial!), "scope"), name).toBe(needs[name]);
      expect(pluginChallengeParam(pluginScopeDenialChallenge(denial!), "error"), name).toBe("insufficient_scope");
      expect(JSON.stringify(response.body), name).not.toContain(TEXT_SENTINEL);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. authorization - current database role and author ownership
// ---------------------------------------------------------------------------

describe("002B authorization - current database role and author ownership", () => {
  it("an admin lists every novel, archived ones included", async () => {
    const result = await ok(f.grantAdmin, "catalog.novel.list", { search: hex });
    expect(result.visibleScope).toBe("all");
    expect((result.novels as Array<{ title: string; publicationStatus: string }>).map(novel => [novel.title, novel.publicationStatus])).toEqual([
      [`นิยาย C ${tag}`, "archived"],
      [`นิยาย B ${tag}`, "archived"],
      [`นิยาย A ${tag}`, "published"],
    ]);
    expect(result.total).toBe(3);
  });

  it("an author lists only the novels they own - not another author's, not one without an owner", async () => {
    const own = await ok(f.grantAuthorA, "catalog.novel.list", {});
    expect(own.visibleScope).toBe("owned");
    expect((own.novels as Array<{ novelId: number }>).map(novel => novel.novelId)).toEqual([f.novelA]);
    const other = await ok(f.grantAuthorB, "catalog.novel.list", {});
    expect((other.novels as Array<{ novelId: number }>).map(novel => novel.novelId)).toEqual([f.novelB]);
    // No argument changes that: the list has no owner selector to begin with.
    const forged = await callTool(f.grantAuthorA, "catalog.novel.list", { ownerUserId: f.authorB.id });
    expect(forged.errorCode).toBe("INVALID_PARAMS");
  });

  it("any other account is denied on every catalog tool - a purchase makes a reader, not a catalog user", async () => {
    for (const name of CATALOG_TOOLS) {
      const read = await callTool(f.grantPlain, name, argumentsFor(name));
      expect(read.errorCode, name).toBe("CATALOG_FORBIDDEN");
      expect(read.marker, name).toBeNull();
      expect(read.wire, name).not.toContain(TEXT_SENTINEL);
      expect(read.wire, name).not.toContain("บทที่");
    }
    // The reader's own purchase is still there, untouched.
    const rows = await getTestDb().select().from(episodePurchases).where(eq(episodePurchases.id, f.purchaseId));
    expect(rows).toHaveLength(1);
  });

  it("a novel outside the caller's scope is NOT_FOUND on every tool that addresses one - the same answer as for an unknown novel", async () => {
    const asks: Array<[string, Record<string, unknown>]> = [
      ["catalog.novel.get", { novelId: f.novelA }],
      ["catalog.episode.list", { novelId: f.novelA }],
      ["catalog.episode.get", { novelId: f.novelA, episodeId: f.eA4 }],
      ["catalog.episode.read", { novelId: f.novelA, episodeId: f.eA4 }],
      ["catalog.episode.scan", { novelId: f.novelA }],
    ];
    for (const [name, args] of asks) {
      // Author B does not own novel A; author A does not own the owner-less novel C.
      const foreign = await callTool(f.grantAuthorB, name, args);
      const foreignOwnerless = await callTool(f.grantAuthorA, name, { ...args, novelId: f.novelC });
      const unknown = await callTool(f.grantAuthorB, name, {
        ...args,
        novelId: UNKNOWN_NOVEL,
        ...(args.episodeId !== undefined ? { episodeId: UNKNOWN_EPISODE } : {}),
      });
      for (const read of [foreign, foreignOwnerless, unknown]) {
        expect(read, name).toMatchObject({ result: null });
        expect(read.marker, name).toBe("NOT_FOUND");
        expect(read.errorCode, name).toBeNull();
        expect(read.wire, name).not.toContain(TEXT_SENTINEL);
      }
      // The body is byte for byte the same for a foreign novel and an unknown one.
      expect(foreign.wire, name).toBe(unknown.wire);
    }
  });

  it("an episode id of another novel is NOT_FOUND for catalog.episode.get and catalog.episode.read, even for an admin", async () => {
    for (const name of ["catalog.episode.get", "catalog.episode.read"]) {
      const cross = await callTool(f.grantAdmin, name, { novelId: f.novelA, episodeId: f.eB1 });
      expect(cross.marker, name).toBe("NOT_FOUND");
      expect(cross.wire, name).not.toContain("ของ B");
      // ... and in the novel it does belong to, the same admin reads it.
      expect((await callTool(f.grantAdmin, name, { novelId: f.novelB, episodeId: f.eB1 })).marker, name).toBeNull();
      expect((await callTool(f.grantAdmin, name, { novelId: f.novelA, episodeId: UNKNOWN_EPISODE })).marker, name).toBe("NOT_FOUND");
    }
  });
});

// ---------------------------------------------------------------------------
// 3. visibility and projections
// ---------------------------------------------------------------------------

describe("002B visibility and projections", () => {
  it("archived novels are readable by the admin and by their author, with their publication status", async () => {
    const asAdmin = await ok(f.grantAdmin, "catalog.novel.get", { novelId: f.novelB });
    expect(asAdmin).toMatchObject({
      novelId: f.novelB,
      title: `นิยาย B ${tag}`,
      publicationStatus: "archived",
      description: `เรื่องย่อ 1 ${tag}`,
      categories: [],
      stats: { episodeCount: 1, packageCount: 0, chapterCount: 1, publishedCount: 1, draftCount: 0 },
    });
    const asAuthor = await ok(f.grantAuthorB, "catalog.novel.get", { novelId: f.novelB });
    expect(asAuthor.publicationStatus).toBe("archived");
    // A novel without an owner is the admin's to see only.
    expect((await ok(f.grantAdmin, "catalog.novel.get", { novelId: f.novelC })).publicationStatus).toBe("archived");
    expect((await callTool(f.grantAuthorA, "catalog.novel.get", { novelId: f.novelC })).marker).toBe("NOT_FOUND");
  });

  it("catalog.novel.get returns the novel's categories and its episode statistics, and nothing it should not", async () => {
    const result = await ok(f.grantAdmin, "catalog.novel.get", { novelId: f.novelA });
    const categoryNames = (result.categories as Array<{ name: string; slug: string }>).map(category => category.name).sort();
    expect(categoryNames).toEqual([`โรแมนซี ${tag}`, `แฟนตาซี ${tag}`].sort());
    expect(result.stats).toEqual({ episodeCount: 11, packageCount: 2, chapterCount: 9, publishedCount: 7, draftCount: 4 });
    expect(result).not.toHaveProperty("authorUserId");
    const wire = JSON.stringify(result);
    for (const forbidden of [TEXT_SENTINEL, FILE_SENTINEL, "fileUrl", "coverImageUrl", "authorUserId"]) {
      expect(wire, forbidden).not.toContain(forbidden);
    }
  });

  it("catalog.category.list pages the category reference list", async () => {
    const first = await ok(f.grantAdmin, "catalog.category.list", { pageSize: 1 });
    expect(first.pageSize).toBe(1);
    expect(first.total).toBeGreaterThan(1);
    expect((first.categories as unknown[]).length).toBe(1);
    const second = await ok(f.grantAdmin, "catalog.category.list", { pageSize: 1, page: 2 });
    expect(second.page).toBe(2);
    expect((second.categories as Array<{ categoryId: number }>)[0]?.categoryId).not.toBe(
      (first.categories as Array<{ categoryId: number }>)[0]?.categoryId
    );
    // Every category is reachable by following the pages, once each.
    const seen: number[] = [];
    for (let page = 1; page <= Number(first.total); page += 1) {
      const result = await ok(f.grantAdmin, "catalog.category.list", { pageSize: 1, page });
      seen.push(...(result.categories as Array<{ categoryId: number }>).map(category => category.categoryId));
    }
    expect(Array.from(new Set(seen)).length).toBe(Number(first.total));
    for (const categoryId of f.categoryIds) expect(seen).toContain(categoryId);
  });

  it("draft episodes are listed next to the published ones, with their flags", async () => {
    const drafts = await ok(f.grantAdmin, "catalog.episode.list", { novelId: f.novelA, isPublished: false });
    expect((drafts.episodes as Array<{ episodeNumber: string; isPublished: boolean }>).map(episode => episode.episodeNumber).sort()).toEqual(
      ["04", "8", "9", "10"].sort()
    );
    for (const episode of drafts.episodes as Array<{ isPublished: boolean }>) expect(episode.isPublished).toBe(false);
    expect(drafts.total).toBe(4);
  });

  it("no list answer carries text, a file reference or a blurb - only the content flags", async () => {
    const episodesRead = await callTool(f.grantAdmin, "catalog.episode.list", { novelId: f.novelA, pageSize: 100 });
    const novelsRead = await callTool(f.grantAdmin, "catalog.novel.list", { search: hex });
    expect(episodesRead.marker).toBeNull();
    expect(novelsRead.marker).toBeNull();
    for (const read of [episodesRead, novelsRead]) {
      for (const forbidden of [TEXT_SENTINEL, FILE_SENTINEL, "fileUrl", "description", "X-Amz-Signature", "r2.example"]) {
        expect(read.wire, forbidden).not.toContain(forbidden);
      }
    }
    const rows = episodesRead.result?.episodes as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(11);
    for (const row of rows) {
      // The exact shape of a list row: nothing else is in it.
      expect(Object.keys(row).sort()).toEqual(
        ["content", "createdAt", "episodeId", "episodeNumber", "isFree", "isPublished", "novelId", "price", "publishedAt", "saleMode", "sortOrder", "title", "updatedAt", "wordCount"].sort()
      );
      expect(Object.keys(row.content as object).sort()).toEqual(["contentBytes", "hasContent", "hasLegacyFile"]);
    }
    const byNumber = Object.fromEntries(rows.map(row => [row.episodeNumber, row])) as Record<string, { content: Record<string, unknown>; price: string; isFree: boolean; saleMode: string }>;
    // The long chapter: has text, no legacy file. The legacy package: a file, no text.
    expect(byNumber["1"]?.content).toMatchObject({ hasContent: true, hasLegacyFile: false });
    expect(Number(byNumber["1"]?.content.contentBytes)).toBeGreaterThan(40_000);
    expect(byNumber["11"]?.content).toMatchObject({ hasContent: false, hasLegacyFile: true });
    expect(byNumber["8 - 10"]).toMatchObject({ saleMode: "package", price: "99.00", isFree: false });
    expect(byNumber["1"]).toMatchObject({ saleMode: "chapter", price: "45.00", isFree: false });
  });

  it("catalog.episode.get returns safe metadata, flags measured on the row and the editorRevision of the stored row - and no text", async () => {
    const result = await ok(f.grantAdmin, "catalog.episode.get", { novelId: f.novelA, episodeId: f.eA4 });
    const [stored] = await getTestDb().select().from(episodes).where(eq(episodes.id, f.eA4));
    expect(result).toMatchObject({
      episodeId: f.eA4,
      novelId: f.novelA,
      episodeNumber: "4",
      saleMode: "chapter",
      isPublished: true,
      isFree: false,
      price: "30.00",
      contentFormat: "plain_text",
      content: { hasContent: true, contentChars: String(stored.content).length, hasLegacyFile: false },
      editorRevision: episodeEditorRevision(stored as unknown as Record<string, unknown>),
    });
    // The exact shape of a detail row: the text and the file reference are not in it.
    expect(Object.keys(result).sort()).toEqual(
      ["content", "contentFormat", "createdAt", "description", "editorRevision", "episodeId", "episodeNumber", "isFree", "isPublished", "novelId", "price", "publishedAt", "saleMode", "sortOrder", "title", "updatedAt", "wordCount"].sort()
    );
    for (const forbidden of [TEXT_SENTINEL, FILE_SENTINEL, "fileUrl", "fileSize", "fileMimeType"]) {
      expect(JSON.stringify(result), forbidden).not.toContain(forbidden);
    }
  });

  it("catalog.episode.read returns the text of a paid chapter to the admin and to its author, and repeats the revision", async () => {
    const [stored] = await getTestDb().select().from(episodes).where(eq(episodes.id, f.eA4));
    for (const token of [f.grantAdmin, f.grantAuthorA]) {
      const result = await ok(token, "catalog.episode.read", { novelId: f.novelA, episodeId: f.eA4 });
      expect(result).toMatchObject({
        novelId: f.novelA,
        episodeId: f.eA4,
        contentFormat: "plain_text",
        content: stored.content,
        offset: 0,
        returned: String(stored.content).length,
        totalChars: String(stored.content).length,
        maxChars: 12_000,
        hasMore: false,
        nextCursor: null,
        editorRevision: episodeEditorRevision(stored as unknown as Record<string, unknown>),
      });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. pagination
// ---------------------------------------------------------------------------

describe("002B pagination", () => {
  it("lists every episode of a novel once, across pages, in chapter-number order", async () => {
    const seen: string[] = [];
    let page = 1;
    for (; page <= 10; page += 1) {
      const result = await ok(f.grantAdmin, "catalog.episode.list", { novelId: f.novelA, pageSize: 5, page });
      expect(result.page).toBe(page);
      expect(result.pageSize).toBe(5);
      expect(result.total).toBe(11);
      expect(result.totalPages).toBe(3);
      seen.push(...(result.episodes as Array<{ episodeNumber: string }>).map(episode => episode.episodeNumber));
      if (page === 3) break;
    }
    expect(page).toBe(3);
    // Numeric order: 04 and 4 are the same number (04 sorts first), 10 after 9;
    // a package range is not a number and sorts last.
    expect(seen).toEqual(["1", "2", "3", "04", "4", "7", "8", "9", "10", "11", "8 - 10"]);
    expect(Array.from(new Set(seen)).length).toBe(11);
    // A page past the end is empty, not an error.
    const beyond = await ok(f.grantAdmin, "catalog.episode.list", { novelId: f.novelA, pageSize: 5, page: 4 });
    expect(beyond.episodes).toEqual([]);
  });

  it("filters episodes by publication state, sale mode and search", async () => {
    const packages = await ok(f.grantAdmin, "catalog.episode.list", { novelId: f.novelA, saleMode: "package" });
    expect((packages.episodes as Array<{ episodeNumber: string }>).map(episode => episode.episodeNumber)).toEqual(["11", "8 - 10"]);
    const searched = await ok(f.grantAdmin, "catalog.episode.list", { novelId: f.novelA, search: "แพ็ก" });
    expect((searched.episodes as Array<{ episodeNumber: string }>).map(episode => episode.episodeNumber).sort()).toEqual(["11", "8 - 10"].sort());
    const none = await ok(f.grantAdmin, "catalog.episode.list", { novelId: f.novelA, search: "ไม่มีอย่างนี้แน่นอน" });
    expect(none).toMatchObject({ episodes: [], total: 0 });
  });

  it("lists novels by search and publication status, across pages, without repeats", async () => {
    const archived = await ok(f.grantAdmin, "catalog.novel.list", { search: hex, publicationStatus: "archived" });
    expect((archived.novels as Array<{ title: string }>).map(novel => novel.title)).toEqual([`นิยาย C ${tag}`, `นิยาย B ${tag}`]);
    const published = await ok(f.grantAdmin, "catalog.novel.list", { search: hex, publicationStatus: "published" });
    expect((published.novels as Array<{ title: string }>).map(novel => novel.title)).toEqual([`นิยาย A ${tag}`]);
    const seen: string[] = [];
    for (const page of [1, 2]) {
      const result = await ok(f.grantAdmin, "catalog.novel.list", { search: hex, pageSize: 2, page });
      expect(result).toMatchObject({ total: 3, totalPages: 2, page });
      seen.push(...(result.novels as Array<{ title: string }>).map(novel => novel.title));
    }
    expect(seen).toEqual([`นิยาย C ${tag}`, `นิยาย B ${tag}`, `นิยาย A ${tag}`]);
  });

  it("reads a long Thai chapter across pages that re-join into the stored text exactly", async () => {
    expect(f.longContent.length).toBeGreaterThan(24_000);
    let cursor: string | null = null;
    let joined = "";
    let expectedOffset = 0;
    let pages = 0;
    for (; pages < 200; pages += 1) {
      const result = await ok(f.grantAuthorA, "catalog.episode.read", {
        novelId: f.novelA,
        episodeId: f.eA1,
        maxChars: 1_000,
        ...(cursor ? { cursor } : {}),
      });
      const content = String(result.content);
      // Every page is whole characters, and starts on a base character.
      expect(hasLoneSurrogate(content), `page ${pages}`).toBe(false);
      expect(COMBINING_MARK_HEAD.test(content), `page ${pages} starts on a combining mark`).toBe(false);
      expect(result.offset, `page ${pages}`).toBe(expectedOffset);
      expect(result.editorRevision).toHaveLength(64);
      expect(result.maxChars).toBe(1_000);
      joined += content;
      expectedOffset += content.length;
      if (result.hasMore === true) {
        // A page is about 1,000 code units: it gives back a few to avoid
        // cutting a character, and it always moves on.
        expect(content.length, `page ${pages}`).toBeGreaterThan(900);
        expect(content.length, `page ${pages}`).toBeLessThanOrEqual(1_016);
        cursor = result.nextCursor as string | null;
      } else {
        expect(result.nextCursor).toBeNull();
        cursor = null;
      }
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(pages).toBeGreaterThan(20);
    expect(joined).toBe(f.longContent);
    expect(expectedOffset).toBe(f.longContent.length);
  });

  it("the page size is what was asked for: default 12,000, at most 40,000, and a larger request names the argument", async () => {
    const byDefault = await ok(f.grantAdmin, "catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1 });
    // At most 12,000 code units; a few less where a character would be cut.
    expect(byDefault.maxChars).toBe(12_000);
    expect(Number(byDefault.returned)).toBeGreaterThan(11_900);
    expect(Number(byDefault.returned)).toBeLessThanOrEqual(12_000);
    expect(byDefault.hasMore).toBe(true);
    const largest = await ok(f.grantAdmin, "catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1, maxChars: 40_000 });
    expect(largest).toMatchObject({ returned: f.longContent.length, maxChars: 40_000, hasMore: false, nextCursor: null });
    const refused = await callTool(f.grantAdmin, "catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1, maxChars: 40_001 });
    expect(refused.errorCode).toBe("INVALID_PARAMS");
    expect(errorMessage(refused)).toContain("maxChars");
    for (const [name, args] of [
      ["catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1, maxChars: 999 }],
      ["catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1, offset: 0 }],
      ["catalog.episode.list", { novelId: f.novelA, pageSize: 101 }],
      ["catalog.episode.list", { novelId: -1 }],
      ["catalog.novel.list", { page: 0 }],
      ["catalog.novel.get", { novelId: f.novelA, includeContent: true }],
    ] as const) {
      const read = await callTool(f.grantAdmin, name, args);
      expect(read.errorCode, JSON.stringify(args)).toBe("INVALID_PARAMS");
      expect(read.marker, JSON.stringify(args)).toBeNull();
    }
  });

  it("the cursor queries the handlers reuse stay bounded and never select the text", async () => {
    const rows = await listEpisodeNumberingRows(f.novelA, 5);
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(["episodeNumber", "hasLegacyFile", "id", "isPublished", "saleMode"]);
    expect(await listEpisodeNumberingRows(f.novelA, 1_000)).toHaveLength(11);
    const mappings = await listPackageChapterMappingPairs(f.novelA, 1_000);
    expect(mappings).toHaveLength(3);
    expect(Array.from(new Set(mappings.map(mapping => mapping.chapterEpisodeId))).length).toBe(3);
    const page = await getCategoriesPage({ pageSize: 2, page: 1 });
    expect(page.categories.length).toBe(2);
    for (const category of page.categories) expect(Object.keys(category).sort()).toEqual(["id", "name", "slug"]);
  });
});

// ---------------------------------------------------------------------------
// 5. the episode cursor is bound to the caller (the revision is proven after
//    the read-only proof, where an episode may be changed)
// ---------------------------------------------------------------------------

describe("002B episode cursor", () => {
  it("is bound to the caller: another account's token cannot continue it", async () => {
    const first = await ok(f.grantAuthorA, "catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1, maxChars: 1_000 });
    const cursor = String(first.nextCursor);
    expect(cursor).not.toBe("");
    // The admin may read the same episode - just not with the author's cursor.
    const asAdmin = await callTool(f.grantAdmin, "catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1, maxChars: 1_000, cursor });
    expect(asAdmin.errorCode).toBe("INVALID_PARAMS");
    expect(errorMessage(asAdmin)).toBe(CURSOR_INVALID);
    expect(asAdmin.wire).not.toContain("นายพราน");
    // Its own caller continues it.
    expect((await ok(f.grantAuthorA, "catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1, maxChars: 1_000, cursor })).offset).toBe(1_000);
  });
});

// ---------------------------------------------------------------------------
// 6. the numbering scan
// ---------------------------------------------------------------------------

describe("002B numbering scan", () => {
  it("reports the duplicated number and the missing range, and leaves the intended package mapping alone", async () => {
    const result = await ok(f.grantAdmin, "catalog.episode.scan", { novelId: f.novelA });
    expect(result.findingCounts).toEqual({
      duplicate_number: 1,
      package_overlap: 0,
      missing_range: 1,
      chapter_in_package_unmapped: 0,
      package_without_range: 1,
      non_numeric_number: 0,
    });
    expect(result.counts).toEqual({ episodes: 11, published: 7, drafts: 4, packages: 2, chapters: 9, mappedChapters: 3 });
    expect(result.coverage).toMatchObject({ status: "complete", nextCursor: null, scannedEpisodes: 11 });
    expect(result.findings).toMatchObject([
      { kind: "duplicate_number", severity: "error", episodeNumbers: ["04", "4"], range: { start: 4, end: 4 } },
      { kind: "missing_range", severity: "warning", range: { start: 5, end: 6 } },
      { kind: "package_without_range", severity: "info", episodeNumbers: ["11"] },
    ]);
    expect(result.findingsFrom).toBe(0);
    expect(result.findingsTruncated).toBe(false);
    // The scan reads metadata: no text and no file reference in its answer.
    expect(JSON.stringify(result)).not.toContain(TEXT_SENTINEL);
    expect(JSON.stringify(result)).not.toContain("X-Amz");
    // The same for the author who owns the novel; another author gets NOT_FOUND.
    expect((await ok(f.grantAuthorA, "catalog.episode.scan", { novelId: f.novelA })).coverage).toMatchObject({ status: "complete" });
    expect((await callTool(f.grantAuthorB, "catalog.episode.scan", { novelId: f.novelA })).marker).toBe("NOT_FOUND");
    // A novel without any problem is complete with nothing to report.
    const clean = await ok(f.grantAdmin, "catalog.episode.scan", { novelId: f.novelB });
    expect(clean).toMatchObject({ findings: [], coverage: { status: "complete", nextCursor: null } });
  });
});

// ---------------------------------------------------------------------------
// 7. read-only regression - everything above only read
// ---------------------------------------------------------------------------

describe("002B read-only regression", () => {
  it("nothing in the entitlement or financial tables, and no episode row, changed while the catalog tools were only read", async () => {
    expect(fingerprintBefore).toMatch(/^[0-9a-f]{64}$/);
    expect(await readOnlyFingerprint()).toBe(fingerprintBefore);
  });

  it("the tools of 001B-001E still answer under a grant that also holds the catalog scopes", async () => {
    const whoami = await ok(f.grantAdmin, "identity.whoami");
    expect(whoami).toMatchObject({ userId: f.admin.id, clientId: expect.any(String), role: "admin" });
    expect(String(whoami.scope).split(" ")).toContain("catalog:read");
    expect(String(whoami.scope).split(" ")).toContain("chapter:read");
    expect(await ok(f.grantAdmin, "workspace.list")).toHaveProperty("workspaces");
    // The tenant boundary of the older tools is unchanged: unknown ids are NOT_FOUND.
    for (const [name, args] of [
      ["novel.get", { workspaceId: UNKNOWN_NOVEL, novelId: UNKNOWN_NOVEL }],
      ["chapter.read", { workspaceId: UNKNOWN_NOVEL, chapterId: UNKNOWN_EPISODE }],
      ["story_standards.get", { workspaceId: UNKNOWN_NOVEL, novelId: UNKNOWN_NOVEL }],
      ["issue.list", { workspaceId: UNKNOWN_NOVEL, novelId: UNKNOWN_NOVEL }],
    ] as const) {
      expect((await callTool(f.grantAdmin, name, args)).marker, name).toBe("NOT_FOUND");
    }
  });
});

// ---------------------------------------------------------------------------
// 8. changes between calls (these write: only after the read-only proof)
// ---------------------------------------------------------------------------

describe("002B changes between calls", () => {
  it("an episode edited between two pages makes the cursor a CONFLICT", async () => {
    const first = await ok(f.grantAuthorA, "catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1, maxChars: 1_000 });
    const cursor = String(first.nextCursor);
    await getTestDb().update(episodes).set({ content: `แก้ไขแล้ว ${f.longContent}` }).where(eq(episodes.id, f.eA1));
    const stale = await callTool(f.grantAuthorA, "catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1, maxChars: 1_000, cursor });
    expect(stale.marker).toBe("CONFLICT");
    expect(stale.result).toEqual({ code: "EPISODE_CONFLICT" });
    expect(stale.wire).not.toContain("แก้ไขแล้ว");
    // Reading again from the first page works, on the new revision.
    const fresh = await ok(f.grantAuthorA, "catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1, maxChars: 1_000 });
    expect(String(fresh.content).startsWith("แก้ไขแล้ว")).toBe(true);
    expect(fresh.editorRevision).not.toBe(first.editorRevision);
  });

  it("a role change applies to the very next call of the same token - the role is read from the database, never cached", async () => {
    const db = getTestDb();
    const setRole = (role: "admin" | "author" | "user") => db.update(users).set({ role }).where(eq(users.id, f.admin.id));
    await setRole("author");
    try {
      // An author who owns nothing: no novel in the list, and no novel to read.
      const listed = await ok(f.grantAdmin, "catalog.novel.list", { search: hex });
      expect(listed).toMatchObject({ visibleScope: "owned", novels: [], total: 0 });
      expect((await callTool(f.grantAdmin, "catalog.novel.get", { novelId: f.novelA })).marker).toBe("NOT_FOUND");
      expect((await callTool(f.grantAdmin, "catalog.episode.read", { novelId: f.novelA, episodeId: f.eA1 })).marker).toBe("NOT_FOUND");
      // The admin-only novel is out of reach too.
      expect((await callTool(f.grantAdmin, "catalog.novel.get", { novelId: f.novelC })).marker).toBe("NOT_FOUND");
    } finally {
      await setRole("user");
    }
    try {
      for (const name of CATALOG_TOOLS) {
        expect((await callTool(f.grantAdmin, name, argumentsFor(name))).errorCode, name).toBe("CATALOG_FORBIDDEN");
      }
    } finally {
      await setRole("admin");
    }
    // Restored: the same token is an admin's again.
    expect(await ok(f.grantAdmin, "catalog.novel.get", { novelId: f.novelC })).toHaveProperty("publicationStatus", "archived");
  });

  it("the scan reports an overlapping package and an unmapped chapter, pages its findings, and refuses a cursor after a change", async () => {
    const db = getTestDb();
    const novelId = f.novelA;
    // A package that shares chapters 9 and 10 with "8 - 10".
    await insertEpisode({ novelId, episodeNumber: "9 - 12", title: `แพ็ก 9 - 12 ${tag}`, saleMode: "package", isFree: false, price: "80.00" });
    // A package whose chapters 20 and 21 are not mapped to it.
    await insertEpisode({ novelId, episodeNumber: "20 - 22", title: `แพ็ก 20 - 22 ${tag}`, saleMode: "package", isFree: false, price: "60.00" });
    await insertEpisode({ novelId, episodeNumber: "20", content: `บทที่ 20 ${TEXT_SENTINEL}` });
    await insertEpisode({ novelId, episodeNumber: "21", content: `บทที่ 21 ${TEXT_SENTINEL}` });

    const result = await ok(f.grantAdmin, "catalog.episode.scan", { novelId });
    expect(result.findingCounts).toMatchObject({ duplicate_number: 1, package_overlap: 1, chapter_in_package_unmapped: 2 });
    const overlaps = (result.findings as Array<Record<string, unknown>>).filter(finding => finding.kind === "package_overlap");
    expect(overlaps).toMatchObject([{ severity: "error", episodeNumbers: ["8 - 10", "9 - 12"], range: { start: 9, end: 10 } }]);
    // Chapters 9 and 10 lie inside "9 - 12" too, but are opened by "8 - 10"
    // only: "9 - 12" does not open them. Chapters 20 and 21 are opened by nobody.
    const unmapped = (result.findings as Array<Record<string, unknown>>).filter(finding => finding.kind === "chapter_in_package_unmapped");
    expect(unmapped).toMatchObject([
      {
        severity: "warning",
        episodeNumbers: ["9 - 12", "9", "10"],
        range: { start: 9, end: 12 },
        message: '2 chapters lie inside package "9 - 12" (9 - 12) but the package does not open them: 9 (mapped to package "8 - 10"), 10 (mapped to package "8 - 10").',
      },
      {
        severity: "warning",
        episodeNumbers: ["20 - 22", "20", "21"],
        range: { start: 20, end: 22 },
        message:
          '2 chapters lie inside package "20 - 22" (20 - 22) but the package does not open them: 20 (not mapped to a package), 21 (not mapped to a package).',
      },
    ]);
    // 5 - 6 and 13 - 19 are the missing ranges now.
    const missing = (result.findings as Array<{ kind: string; range: { start: number; end: number } }>)
      .filter(finding => finding.kind === "missing_range")
      .map(finding => [finding.range.start, finding.range.end]);
    expect(missing).toEqual([[5, 6], [13, 19]]);
    expect(result.coverage).toMatchObject({ status: "complete", nextCursor: null });

    // 120 more duplicated numbers: more findings than one answer holds.
    const duplicates = Array.from({ length: 240 }, (_, index) => ({
      novelId,
      episodeNumber: index % 2 === 0 ? String(3000 + Math.floor(index / 2)) : `${3000 + Math.floor(index / 2)}.0`,
      title: `บทที่ซ้ำ ${index} ${tag}`,
      saleMode: "chapter" as const,
      isPublished: true,
      isFree: true,
      price: "0.00",
      content: `บทที่ ${index} ${TEXT_SENTINEL}`,
    }));
    await db.insert(episodes).values(duplicates);

    const first = await ok(f.grantAdmin, "catalog.episode.scan", { novelId });
    expect(first.findingCounts).toMatchObject({ duplicate_number: 121 });
    expect(first).toMatchObject({ findingsFrom: 0, findingsTruncated: true, coverage: { status: "partial" } });
    expect((first.findings as unknown[]).length).toBe(100);
    const cursor = String((first.coverage as { nextCursor: string }).nextCursor);
    const second = await ok(f.grantAdmin, "catalog.episode.scan", { novelId, cursor });
    expect(second).toMatchObject({ findingsFrom: 100, findingsTruncated: false, coverage: { status: "complete", nextCursor: null } });
    const all = (first.findings as unknown[]).concat(second.findings as unknown[]);
    // 121 duplicates + 1 overlap + 3 missing ranges (5 - 6, 13 - 19, 23 - 2999) + 2 packages that do not open their chapters + 1 package without a range.
    expect(all.length).toBe(121 + 7);
    // No finding twice: every duplicated number is named once.
    const duplicateNumbers = (all as Array<Record<string, unknown>>)
      .filter(finding => finding.kind === "duplicate_number")
      .map(finding => (finding.range as { start: number }).start);
    expect(Array.from(new Set(duplicateNumbers)).length).toBe(121);

    // The novel's episodes change: a cursor that was issued before is stale.
    await db
      .update(episodes)
      .set({ episodeNumber: "3119.5" })
      .where(and(eq(episodes.novelId, novelId), eq(episodes.episodeNumber, "3119.0")));
    const stale = await callTool(f.grantAdmin, "catalog.episode.scan", { novelId, cursor });
    expect(stale.marker).toBe("CONFLICT");
    expect(stale.result).toEqual({ code: "SCAN_CONFLICT" });
    // Starting again without a cursor answers on the new list: one duplicate fewer.
    expect((await ok(f.grantAdmin, "catalog.episode.scan", { novelId })).findingCounts).toMatchObject({ duplicate_number: 120 });
    // A cursor that names another novel, or a position the list does not have, is invalid.
    const forged = await callTool(f.grantAdmin, "catalog.episode.scan", { novelId: f.novelB, cursor });
    expect(forged.errorCode).toBe("INVALID_PARAMS");
  });
});

// ---------------------------------------------------------------------------
// 9. (R1) the package mapping is read per pair, the sale mode is one rule, and
//    a cut-short inventory is never "complete" (these write: only after the
//    read-only proof)
// ---------------------------------------------------------------------------

describe("002B-R1 package mapping per pair, one sale-mode rule, cut-short inventory", () => {
  /** A fresh published novel of author A; removed with the other fixtures. */
  async function freshNovel(): Promise<number> {
    const index = fixtureNovelIds.length;
    const novelId = insertId(
      await getTestDb().insert(novels).values({
        title: `นิยาย R1 ${index} ${tag}`,
        slug: `c002b-r1-${index}-${tag}`,
        author: `ผู้แต่ง R1 ${index}`,
        authorUserId: f.authorA.id,
        description: `เรื่องย่อ R1 ${index} ${tag}`,
        publicationStatus: "published",
        storyStatus: "ongoing",
      })
    );
    fixtureNovelIds.push(novelId);
    return novelId;
  }

  const mappingOf = (novelId: number) => (packageEpisodeId: number, chapterEpisodeId: number) => ({
    novelId,
    packageEpisodeId,
    chapterEpisodeId,
    derivation: "episode_number_range",
  });

  it("a chapter has to be mapped to the package itself: overlapping packages, and a mapping to another package", async () => {
    const db = getTestDb();
    const novelId = await freshNovel();
    const chapterIds: number[] = [];
    for (let number = 1; number <= 12; number += 1) {
      chapterIds.push(await insertEpisode({ novelId, episodeNumber: String(number), content: `บทที่ ${number} ${TEXT_SENTINEL}` }));
    }
    const narrow = await insertEpisode({ novelId, episodeNumber: "8 - 10", saleMode: "package", isFree: false, price: "99.00" });
    const overlap = await insertEpisode({ novelId, episodeNumber: "9 - 12", saleMode: "package", isFree: false, price: "89.00" });
    const wide = await insertEpisode({ novelId, episodeNumber: "1 - 5", saleMode: "package", isFree: false, price: "79.00" });
    const mapping = mappingOf(novelId);
    await db.insert(packageChapterMappings).values([
      // 8, 9 and 10 are opened by "8 - 10"; 11 and 12 by "9 - 12".
      mapping(narrow, chapterIds[7]),
      mapping(narrow, chapterIds[8]),
      mapping(narrow, chapterIds[9]),
      mapping(overlap, chapterIds[10]),
      mapping(overlap, chapterIds[11]),
      // Chapter 4 is mapped to "8 - 10" - a package whose range does not even hold it.
      mapping(narrow, chapterIds[3]),
    ]);

    const scan = await ok(f.grantAdmin, "catalog.episode.scan", { novelId });
    expect(scan.findingCounts).toEqual({
      duplicate_number: 0,
      package_overlap: 1,
      missing_range: 0,
      chapter_in_package_unmapped: 2,
      package_without_range: 0,
      non_numeric_number: 0,
    });
    expect(scan.counts).toEqual({ episodes: 15, published: 15, drafts: 0, packages: 3, chapters: 12, mappedChapters: 6 });
    // "9 - 12" shares 9 and 10 with "8 - 10" but opens neither; "1 - 5" opens
    // nothing, and chapter 4 is mapped to another package only.
    expect((scan.findings as Array<Record<string, unknown>>).filter(finding => finding.kind === "chapter_in_package_unmapped")).toMatchObject([
      {
        severity: "warning",
        episodeNumbers: ["1 - 5", "1", "2", "3", "4", "5"],
        range: { start: 1, end: 5 },
        message:
          '5 chapters lie inside package "1 - 5" (1 - 5) but the package does not open them: 1 (not mapped to a package), 2 (not mapped to a package), ' +
          '3 (not mapped to a package), 4 (mapped to package "8 - 10"), 5 (not mapped to a package).',
      },
      {
        severity: "warning",
        episodeNumbers: ["9 - 12", "9", "10"],
        range: { start: 9, end: 12 },
        message:
          '2 chapters lie inside package "9 - 12" (9 - 12) but the package does not open them: 9 (mapped to package "8 - 10"), 10 (mapped to package "8 - 10").',
      },
    ]);
    // The same through the author's own token.
    expect((await ok(f.grantAuthorA, "catalog.episode.scan", { novelId })).findingCounts).toMatchObject({ chapter_in_package_unmapped: 2 });

    // The missing pairs are mapped: no package is missing a chapter any more
    // (the overlap itself stays an error).
    await db.insert(packageChapterMappings).values([
      mapping(overlap, chapterIds[8]),
      mapping(overlap, chapterIds[9]),
      mapping(wide, chapterIds[0]),
      mapping(wide, chapterIds[1]),
      mapping(wide, chapterIds[2]),
      mapping(wide, chapterIds[3]),
      mapping(wide, chapterIds[4]),
    ]);
    const completed = await ok(f.grantAdmin, "catalog.episode.scan", { novelId });
    expect(completed.findingCounts).toMatchObject({ chapter_in_package_unmapped: 0, package_overlap: 1 });
    expect(completed.counts).toMatchObject({ mappedChapters: 10 });
    expect(completed.coverage).toMatchObject({ status: "complete", nextCursor: null });
  }, 60_000);

  it("catalog.episode.list, catalog.episode.get and the scan agree on every stored row's sale mode, and a mapping row needs a real chapter and a real package", async () => {
    const db = getTestDb();
    const novelId = await freshNovel();
    // A chapter that carries a legacy file is still a chapter when it is stored
    // as one; a stored package is a package with or without a parsable range.
    const withFile = await insertEpisode({ novelId, episodeNumber: "6", content: `บทที่ 6 ${TEXT_SENTINEL}`, fileUrl: FILE_SENTINEL });
    const plainChapter = await insertEpisode({ novelId, episodeNumber: "7", content: `บทที่ 7 ${TEXT_SENTINEL}` });
    const ranged = await insertEpisode({ novelId, episodeNumber: "1 - 3", saleMode: "package", isFree: false, price: "50.00" });
    const filed = await insertEpisode({
      novelId,
      episodeNumber: "แพ็กไฟล์",
      saleMode: "package",
      isFree: false,
      price: "20.00",
      fileUrl: FILE_SENTINEL,
    });
    // Mapping rows without a lineage the reader could use: a chapter mapped to
    // a chapter, and a chapter mapped to itself. Neither opens anything.
    await db.insert(packageChapterMappings).values([
      { novelId, packageEpisodeId: plainChapter, chapterEpisodeId: withFile, derivation: "content_heading_split" },
      { novelId, packageEpisodeId: plainChapter, chapterEpisodeId: plainChapter, derivation: "content_heading_split" },
    ]);

    const list = await ok(f.grantAdmin, "catalog.episode.list", { novelId });
    const labels = (list.episodes as Array<{ episodeId: number; saleMode: string }>)
      .map(episode => [episode.episodeId, episode.saleMode] as [number, string])
      .sort((left, right) => left[0] - right[0]);
    expect(labels).toEqual([
      [withFile, "chapter"],
      [plainChapter, "chapter"],
      [ranged, "package"],
      [filed, "package"],
    ]);
    const detail = await ok(f.grantAdmin, "catalog.episode.get", { novelId, episodeId: withFile });
    expect(detail).toMatchObject({ saleMode: "chapter", content: { hasContent: true, hasLegacyFile: true } });
    expect(JSON.stringify(detail)).not.toContain("X-Amz");

    // The scan sorts the same four rows the same way: two chapters, two packages.
    const scan = await ok(f.grantAdmin, "catalog.episode.scan", { novelId });
    expect(scan.counts).toMatchObject({ episodes: 4, packages: 2, chapters: 2, mappedChapters: 0 });
    expect(scan.findingCounts).toMatchObject({ chapter_in_package_unmapped: 0, package_without_range: 1 });
    expect(scan.coverage).toMatchObject({ status: "complete" });
  }, 60_000);

  it("a cut-short inventory is never reported as complete: more mappings, or more episodes, than one scan reads", async () => {
    const db = getTestDb();

    // More mapping rows than one scan reads: the pairs that look missing may
    // be among the rows that were not read, so none is reported.
    const mappedNovel = await freshNovel();
    const pkg = await insertEpisode({ novelId: mappedNovel, episodeNumber: "1 - 3", saleMode: "package", isFree: false, price: "30.00" });
    await insertEpisode({ novelId: mappedNovel, episodeNumber: "1", content: `บทที่ 1 ${TEXT_SENTINEL}` });
    await insertEpisode({ novelId: mappedNovel, episodeNumber: "2", content: `บทที่ 2 ${TEXT_SENTINEL}` });
    try {
      const filler: Array<{ novelId: number; packageEpisodeId: number; chapterEpisodeId: number; derivation: string }> = [];
      for (let index = 0; index < 20_001; index += 1) {
        filler.push({ novelId: mappedNovel, packageEpisodeId: pkg, chapterEpisodeId: 100_000_000 + index, derivation: "episode_number_range" });
      }
      for (let start = 0; start < filler.length; start += 1_000) {
        await db.insert(packageChapterMappings).values(filler.slice(start, start + 1_000));
      }
      const limited = await ok(f.grantAdmin, "catalog.episode.scan", { novelId: mappedNovel });
      expect(limited.findingCounts).toMatchObject({ chapter_in_package_unmapped: 0 });
      expect(limited.coverage).toMatchObject({
        status: "incomplete",
        nextCursor: null,
        checks: expect.arrayContaining([
          { name: "package_mapping", status: "partial", reason: expect.stringContaining("more package mappings than one scan reads (20000)") },
        ]),
      });
    } finally {
      await db.delete(packageChapterMappings).where(eq(packageChapterMappings.novelId, mappedNovel));
    }

    // More episodes than one scan reads: nothing is complete.
    const bigNovel = await freshNovel();
    try {
      for (let start = 0; start < 10_001; start += 1_000) {
        const rows = Array.from({ length: Math.min(1_000, 10_001 - start) }, (_, index) => ({
          novelId: bigNovel,
          episodeNumber: String(start + index + 1),
          title: `บทที่ ${start + index + 1} ${tag}`,
          saleMode: "chapter" as const,
          isPublished: true,
          isFree: true,
          price: "0.00",
          content: null,
        }));
        await db.insert(episodes).values(rows);
      }
      const limited = await ok(f.grantAdmin, "catalog.episode.scan", { novelId: bigNovel });
      expect(limited.coverage).toMatchObject({ status: "incomplete", scannedEpisodes: 10_000, nextCursor: null });
      const checks = (limited.coverage as { checks: Array<{ name: string; status: string; reason: string }> }).checks;
      expect(checks.map(check => [check.name, check.status])).toEqual([
        ["episode_numbers", "partial"],
        ["package_ranges", "partial"],
        ["published_coverage", "partial"],
        ["package_mapping", "partial"],
      ]);
      for (const check of checks) expect(check.reason).toContain("more episodes than one scan reads (10000)");
      expect(limited.findings).toEqual([]);
    } finally {
      await db.delete(episodes).where(eq(episodes.novelId, bigNovel));
    }
  }, 180_000);
});

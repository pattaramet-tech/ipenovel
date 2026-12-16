import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";

// IPE-PLUGIN-002C integration + security suite - the Catalog Draft Management
// write tools through the real plugin MCP surface against a real database:
//
//   1. the OAuth scope challenge - catalog:write and episode:write are two
//      write scopes that no read scope implies, asked for by the challenge of
//      the tool that was refused and reached only through a NEW consent,
//   2. authorization - the catalog rule (admin: any novel; author: own novels;
//      anyone else refused) decided on LOCKED rows at the write, never on the
//      role or the ownership a token was issued under,
//   3. the five writes themselves - what they create and change, and the
//      refusals that keep them drafts: revision, never-published, free number,
//   4. nothing here publishes, unpublishes, deletes, or touches an
//      entitlement or financial row.
//
// Durable idempotency, batch atomicity and concurrent duplicates have their
// own suite (catalogDraftIdempotency.integration.test.ts); the publish marker
// has its own (catalogDraftMarker.integration.test.ts).
//
// Every call goes through the real OAuth flow and the real HTTP transport.
// Only synthetic rows are used, and everything this file created is removed.

const envSetup = vi.hoisted(() => {
  process.env.PLUGIN_FOUNDATION_ENABLED = "true";
  if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "plugin-002c-integration-secret-0123456789abcdef";
  if (!process.env.VITE_APP_ID) process.env.VITE_APP_ID = "ipenovel-plugin-002c-integration-app";
});
void envSetup;

import { ENV } from "../_core/env";
import {
  episodes,
  novels,
  pluginAuditLogs,
  pluginCatalogWriteRequests,
  pluginOAuthAuthorizations,
  pluginOAuthClients,
  users,
} from "../../drizzle/schema";
import { getTestDb } from "../test-helpers/testDb";
// The website's own episode write path, to publish a row the way the admin routes do.
import * as db from "../db";
import { createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import {
  createPluginMcpHarness,
  pluginTestChallenge,
  pluginTestChallengeParam,
  pluginTestErrorMessage,
  sortedScopes,
  type PluginTestClient,
  type ToolRead,
} from "../test-helpers/pluginMcpHarness";

const OLD_SCOPES =
  "identity:read workspace:read novel:read pack:read chapter:read draft:read draft:write checker:read checker:run story:read story:write review:read review:write";
const CATALOG_READ_SCOPES = "catalog:read episode:read episode_content:read";
const DRAFT_SCOPES = "catalog:write episode:write";
/** The sixteen scopes a link could hold before 002C. */
const SIXTEEN_SCOPES = `${OLD_SCOPES} ${CATALOG_READ_SCOPES}`;
const BINDING_SCOPE = "workspace:write";
const ALL_SCOPES = `${SIXTEEN_SCOPES} ${DRAFT_SCOPES} ${BINDING_SCOPE}`;

const PUBLIC_BASE_URL = "https://ipenovel.example";
const METADATA_URL = `${PUBLIC_BASE_URL}/.well-known/oauth-protected-resource/api/plugin/mcp`;

const DRAFT_TOOLS: Record<string, "catalog:write" | "episode:write"> = {
  "catalog.novel.create_draft": "catalog:write",
  "catalog.novel.update_draft": "catalog:write",
  "catalog.episode.create_draft": "episode:write",
  "catalog.episode.update_draft": "episode:write",
  "catalog.episode.batch_create_drafts": "episode:write",
};

const TEXT_SENTINEL = "เนื้อหาลับ-SECRET-TEXT-SENTINEL";
const UNKNOWN_NOVEL = 2_000_000_000;
const UNKNOWN_EPISODE = 2_000_000_000;

type NovelDraft = { novelId: number; title: string; slug: string; publicationStatus: string; storyStatus: string; revision: string; replayed: boolean };
type EpisodeDraft = { novelId: number; episodeId: number; episodeNumber: string; title: string; revision: string; replayed: boolean };

const tag = uniqueTestTag("c002c");
const harness = createPluginMcpHarness();
const { callTool, consent, ok } = harness;

const createdUserIds: number[] = [];
const createdNovelIds: number[] = [];
let keyCounter = 0;
/** A fresh idempotency key; the prefix keeps keys of one purpose readable in the ledger. */
const key = (purpose: string) => `002c-${purpose}-${tag}-${(keyCounter += 1)}`;

function insertId(result: unknown): number {
  const header = Array.isArray(result) ? (result[0] as { insertId?: number }) : (result as { insertId?: number });
  return Number(header?.insertId);
}

type Fixture = {
  admin: TestUserFixture;
  authorA: TestUserFixture;
  authorB: TestUserFixture;
  plain: TestUserFixture;
  draftAdmin: number;
  publishedAdmin: number;
  draftA: number;
  publishedA: number;
  draftB: number;
  /** An admin link with all nineteen scopes, one per account below. */
  grantAdmin: string;
  grantAuthorA: string;
  grantAuthorB: string;
  grantPlain: string;
  grantReadsOnly: string;
  grantCatalogWriteOnly: string;
  grantEpisodeWriteOnly: string;
  upgradeClient: PluginTestClient;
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

async function insertNovel(owner: TestUserFixture, publicationStatus: "published" | "archived", label: string): Promise<number> {
  const id = insertId(
    await getTestDb().insert(novels).values({
      title: `นิยาย ${label} ${tag}`,
      slug: `c002c-${label}-${tag}`,
      author: `ผู้แต่ง ${label}`,
      authorUserId: owner.id,
      description: `เรื่องย่อ ${label} ${tag}`,
      publicationStatus,
      storyStatus: "ongoing",
    })
  );
  createdNovelIds.push(id);
  return id;
}

async function insertEpisode(novelId: number, episodeNumber: string, isPublished: boolean): Promise<number> {
  return insertId(
    await getTestDb().insert(episodes).values({
      novelId,
      episodeNumber,
      title: `ตอน ${episodeNumber} ${tag}`,
      saleMode: "chapter",
      isPublished,
      // A published row carries its first-publication marker, as every publish path leaves it.
      firstPublishedAt: isPublished ? new Date() : null,
      publishedAt: isPublished ? new Date() : null,
      price: "0.00",
      isFree: true,
      content: isPublished ? `เนื้อหาเว็บ ${TEXT_SENTINEL}` : null,
    })
  );
}

async function episodeRow(episodeId: number) {
  const rows = await getTestDb().select().from(episodes).where(eq(episodes.id, episodeId)).limit(1);
  if (!rows[0]) throw new Error(`episode ${episodeId} is missing`);
  return rows[0];
}

async function novelRow(novelId: number) {
  const rows = await getTestDb().select().from(novels).where(eq(novels.id, novelId)).limit(1);
  if (!rows[0]) throw new Error(`novel ${novelId} is missing`);
  return rows[0];
}

async function episodeCount(novelId: number): Promise<number> {
  const rows = await getTestDb().select({ id: episodes.id }).from(episodes).where(eq(episodes.novelId, novelId));
  return rows.length;
}

async function ledgerRows(actorUserId: number) {
  return getTestDb().select().from(pluginCatalogWriteRequests).where(eq(pluginCatalogWriteRequests.actorUserId, actorUserId));
}

/** The structured answer of a failed tool result that carries a scope denial. */
function scopeDenialOf(read: ToolRead): { code: string; requiredScope: string } {
  return (JSON.parse(read.wire).result as { structuredContent: { code: string; requiredScope: string } }).structuredContent;
}

const novelOf = (result: Record<string, unknown>) => result as unknown as NovelDraft;
const episodeOf = (result: Record<string, unknown>) => result as unknown as EpisodeDraft;

/** The revision catalog.episode.get reports for one episode. */
async function episodeRevision(accessToken: string, novelId: number, episodeId: number): Promise<string> {
  const detail = await ok(accessToken, "catalog.episode.get", { novelId, episodeId });
  return String(detail.editorRevision);
}

/** The revision catalog.novel.get reports for one novel. */
async function novelRevision(accessToken: string, novelId: number): Promise<string> {
  const detail = await ok(accessToken, "catalog.novel.get", { novelId });
  return String(detail.revision);
}

beforeAll(async () => {
  await harness.start();

  const admin = await createTestUser({ role: "admin", name: `002C admin ${tag}` });
  const authorA = await createTestUser({ role: "author", name: `002C author A ${tag}` });
  const authorB = await createTestUser({ role: "author", name: `002C author B ${tag}` });
  const plain = await createTestUser({ role: "user", name: `002C plain ${tag}` });
  createdUserIds.push(admin.id, authorA.id, authorB.id, plain.id);

  const grantOf = async (user: TestUserFixture, scope: string) => (await consent(user, await harness.createTestPluginClient(scope), scope, "approve", "002C")).accessToken;
  const upgradeClient = await harness.createTestPluginClient(ALL_SCOPES);

  f = {
    admin,
    authorA,
    authorB,
    plain,
    draftAdmin: await insertNovel(admin, "archived", "draft-admin"),
    publishedAdmin: await insertNovel(admin, "published", "published-admin"),
    draftA: await insertNovel(authorA, "archived", "draft-a"),
    publishedA: await insertNovel(authorA, "published", "published-a"),
    draftB: await insertNovel(authorB, "archived", "draft-b"),
    grantAdmin: await grantOf(admin, ALL_SCOPES),
    grantAuthorA: await grantOf(authorA, ALL_SCOPES),
    grantAuthorB: await grantOf(authorB, ALL_SCOPES),
    grantPlain: await grantOf(plain, ALL_SCOPES),
    grantReadsOnly: await grantOf(admin, `identity:read ${CATALOG_READ_SCOPES}`),
    grantCatalogWriteOnly: await grantOf(admin, "identity:read catalog:write"),
    grantEpisodeWriteOnly: await grantOf(admin, "identity:read episode:write"),
    upgradeClient,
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
    const ownEpisodes = await db.select({ id: episodes.id }).from(episodes).where(inArray(episodes.novelId, [...createdNovelIds, UNKNOWN_NOVEL]));
    await deleteFixtures({ episodeIds: ownEpisodes.map(row => row.id), novelIds: createdNovelIds, userIds: createdUserIds });
  }
  await harness.stop();
});

// ---------------------------------------------------------------------------
// 1. the OAuth scope challenge for catalog:write and episode:write
// ---------------------------------------------------------------------------

let configuredBaseUrl = "";

describe("002C scope challenge - catalog:write and episode:write", () => {
  beforeAll(() => {
    // The challenges point at the protected-resource document, which exists
    // only while the deployment's public base URL is configured.
    configuredBaseUrl = ENV.pluginPublicBaseUrl;
    ENV.pluginPublicBaseUrl = PUBLIC_BASE_URL;
  });

  afterAll(() => {
    ENV.pluginPublicBaseUrl = configuredBaseUrl;
  });

  /** Valid arguments for each write against the admin's draft novel. */
  const argumentsFor = (name: string, episodeId = UNKNOWN_EPISODE, revision = "a".repeat(64)): Record<string, unknown> => {
    switch (name) {
      case "catalog.novel.create_draft":
        return { title: `นิยายใหม่ ${tag}`, idempotencyKey: key("scope") };
      case "catalog.novel.update_draft":
        return { novelId: f.draftAdmin, expectedRevision: revision, title: `เปลี่ยนชื่อ ${tag}`, idempotencyKey: key("scope") };
      case "catalog.episode.create_draft":
        return { novelId: f.draftAdmin, episodeNumber: `s-${keyCounter}`, title: "ตอนใหม่", idempotencyKey: key("scope") };
      case "catalog.episode.update_draft":
        return { episodeId, expectedRevision: revision, title: "เปลี่ยนชื่อ", idempotencyKey: key("scope") };
      default:
        return { novelId: f.draftAdmin, episodes: [{ episodeNumber: `s-${keyCounter}`, title: "ตอนใหม่" }], idempotencyKey: key("scope") };
    }
  };

  it("tools/list declares each write as an oauth2 tool holding exactly its write scope, in both places, with a closed input schema", async () => {
    const tools = await harness.listTools(f.grantAdmin);
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
    for (const [name, scope] of Object.entries(DRAFT_TOOLS)) {
      const policy = [{ type: "oauth2", scopes: [scope] }];
      expect(byName[name]?.securitySchemes, name).toEqual(policy);
      expect(byName[name]?._meta, name).toEqual({ securitySchemes: policy });
      expect(byName[name]?.inputSchema, name).toMatchObject({ type: "object", additionalProperties: false });
      expect(String(byName[name]?.description), name).toContain("idempotencyKey");
    }
  });

  it("a link with every READ scope is refused each write by a failed tool result that challenges exactly its own write scope - and nothing is written", async () => {
    const novelsBefore = createdNovelIds.length;
    for (const [name, scope] of Object.entries(DRAFT_TOOLS)) {
      const read = await callTool(f.grantReadsOnly, name, argumentsFor(name));
      expect(read.errorCode, name).toBe("INSUFFICIENT_SCOPE");
      expect(scopeDenialOf(read), name).toEqual({ code: "INSUFFICIENT_SCOPE", requiredScope: scope });
      const challenge = pluginTestChallenge(read);
      expect(challenge.startsWith("Bearer "), name).toBe(true);
      expect(pluginTestChallengeParam(challenge, "error"), name).toBe("insufficient_scope");
      expect(pluginTestChallengeParam(challenge, "scope"), name).toBe(scope);
      expect(pluginTestChallengeParam(challenge, "resource_metadata"), name).toBe(METADATA_URL);
      expect(pluginTestChallengeParam(challenge, "error_description"), name).not.toBeNull();
      // The write did not run: no JSON-RPC error and no result data on the wire.
      expect((JSON.parse(read.wire).error as unknown) ?? null, name).toBeNull();
      expect(read.wire, name).not.toContain(tag);
    }
    expect(createdNovelIds.length).toBe(novelsBefore);
    expect(await episodeCount(f.draftAdmin)).toBe(0);
    expect(await ledgerRows(f.admin.id)).toEqual([]);
  });

  it("the challenged scopes are ones this deployment really publishes", async () => {
    const document = (await (await fetch(`${harness.baseUrl}/.well-known/oauth-protected-resource/api/plugin/mcp`)).json()) as { scopes_supported: string[] };
    expect(sortedScopes(document.scopes_supported.join(" "))).toEqual(sortedScopes(ALL_SCOPES));
    const metadata = (await (await fetch(`${harness.baseUrl}/.well-known/oauth-authorization-server`)).json()) as { scopes_supported: string[] };
    expect(sortedScopes(metadata.scopes_supported.join(" "))).toEqual(sortedScopes(ALL_SCOPES));
  });

  it("the two write scopes do not stand in for each other", async () => {
    for (const [name, scope] of Object.entries(DRAFT_TOOLS)) {
      const grant = scope === "catalog:write" ? f.grantEpisodeWriteOnly : f.grantCatalogWriteOnly;
      const read = await callTool(grant, name, argumentsFor(name));
      expect(scopeDenialOf(read), name).toEqual({ code: "INSUFFICIENT_SCOPE", requiredScope: scope });
    }
    expect(await episodeCount(f.draftAdmin)).toBe(0);
  });

  it("the consent page shows the two write scopes as scopes that CHANGE data, with their own words, and the token carries exactly what was asked", async () => {
    const scope = `identity:read ${DRAFT_SCOPES}`;
    const grant = await consent(f.admin, await harness.createTestPluginClient(scope), scope, "approve", "002C");
    expect(grant.consentHtml).toContain("<h2>เปลี่ยนแปลงข้อมูล</h2>");
    expect(grant.consentHtml).not.toContain("สิทธิ์เหล่านี้เป็นแบบอ่านอย่างเดียว");
    expect(grant.consentHtml).toContain("<code>catalog:write</code>");
    expect(grant.consentHtml).toContain("<code>episode:write</code>");
    // The page says what each one does - and that neither publishes.
    expect(grant.consentHtml).toContain("ไม่สามารถเผยแพร่หรือเลิกเผยแพร่ได้");
    expect(sortedScopes(grant.scope)).toEqual(sortedScopes(scope));
  });

  it("a link granted before 002C reaches the writes only through a NEW consent, and its old token is never widened", async () => {
    const old = await consent(f.admin, f.upgradeClient, SIXTEEN_SCOPES, "approve", "002C");
    expect(sortedScopes(old.scope)).toEqual(sortedScopes(SIXTEEN_SCOPES));
    const refused = await callTool(old.accessToken, "catalog.episode.create_draft", argumentsFor("catalog.episode.create_draft"));
    expect(scopeDenialOf(refused)).toEqual({ code: "INSUFFICIENT_SCOPE", requiredScope: "episode:write" });

    const upgraded = await consent(f.admin, f.upgradeClient, ALL_SCOPES, "approve", "002C");
    expect(sortedScopes(upgraded.scope)).toEqual(sortedScopes(ALL_SCOPES));
    expect(upgraded.accessToken).not.toBe(old.accessToken);
    const result = episodeOf(await ok(upgraded.accessToken, "catalog.episode.create_draft", {
      novelId: f.draftAdmin,
      episodeNumber: `up-${tag}`,
      title: "ตอนหลังอัปเกรด",
      idempotencyKey: key("upgrade"),
    }));
    expect(result.replayed).toBe(false);

    // The old token is still refused, and a token refreshed from the old link inherits its sixteen scopes.
    expect(scopeDenialOf(await callTool(old.accessToken, "catalog.episode.create_draft", argumentsFor("catalog.episode.create_draft")))).toEqual({
      code: "INSUFFICIENT_SCOPE",
      requiredScope: "episode:write",
    });
    const refreshed = await harness.refresh(f.upgradeClient, old.refreshToken);
    expect(refreshed.status).toBe(200);
    expect(sortedScopes(String(refreshed.body.scope))).toEqual(sortedScopes(SIXTEEN_SCOPES));
    expect(
      scopeDenialOf(await callTool(String(refreshed.body.access_token), "catalog.episode.create_draft", argumentsFor("catalog.episode.create_draft")))
    ).toEqual({ code: "INSUFFICIENT_SCOPE", requiredScope: "episode:write" });
  });
});

// ---------------------------------------------------------------------------
// 2. authorization - the catalog rule decided on locked rows
// ---------------------------------------------------------------------------

describe("002C authorization - the catalog rule, decided on locked rows", () => {
  it("an author writes their own draft novel; another author gets NOT_FOUND for every write against it, and nothing changes", async () => {
    const own = novelOf(await ok(f.grantAuthorA, "catalog.novel.update_draft", {
      novelId: f.draftA,
      expectedRevision: await novelRevision(f.grantAuthorA, f.draftA),
      description: "เรื่องย่อที่ A แก้เอง",
      idempotencyKey: key("own"),
    }));
    expect(own.replayed).toBe(false);

    const revision = await novelRevision(f.grantAuthorA, f.draftA);
    const before = await novelRow(f.draftA);
    const other = [
      await callTool(f.grantAuthorB, "catalog.novel.update_draft", { novelId: f.draftA, expectedRevision: revision, title: "ของ B", idempotencyKey: key("x") }),
      await callTool(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftA, episodeNumber: `b-${tag}`, title: "ของ B", idempotencyKey: key("x") }),
      await callTool(f.grantAuthorB, "catalog.episode.batch_create_drafts", { novelId: f.draftA, episodes: [{ episodeNumber: `bb-${tag}`, title: "ของ B" }], idempotencyKey: key("x") }),
    ];
    for (const read of other) {
      expect(read.marker).toBe("NOT_FOUND");
      expect(read.wire).not.toContain("FORBIDDEN");
    }
    expect(await novelRow(f.draftA)).toEqual(before);
    expect(await episodeCount(f.draftA)).toBe(0);
    // The foreign account holds no ledger row either: the refusal came first.
    expect(await ledgerRows(f.authorB.id)).toEqual([]);
  });

  it("an author cannot edit another author's episode, even with its current revision", async () => {
    const created = episodeOf(
      await ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.draftA, episodeNumber: `a-${tag}`, title: "ของ A", idempotencyKey: key("a1") })
    );
    const revision = await episodeRevision(f.grantAuthorA, created.novelId, created.episodeId);
    const read = await callTool(f.grantAuthorB, "catalog.episode.update_draft", {
      episodeId: created.episodeId,
      expectedRevision: revision,
      title: "ของ B",
      idempotencyKey: key("x"),
    });
    expect(read.marker).toBe("NOT_FOUND");
    expect((await episodeRow(created.episodeId)).title).toBe("ของ A");
  });

  it("an account that is neither admin nor author is refused every write at the protocol level - it holds all nineteen scopes", async () => {
    const writes: Array<[string, Record<string, unknown>]> = [
      ["catalog.novel.create_draft", { title: "ของ user", idempotencyKey: key("u") }],
      ["catalog.novel.update_draft", { novelId: f.draftA, expectedRevision: "a".repeat(64), title: "ของ user", idempotencyKey: key("u") }],
      ["catalog.episode.create_draft", { novelId: f.draftA, episodeNumber: `u-${tag}`, title: "ของ user", idempotencyKey: key("u") }],
      ["catalog.episode.update_draft", { episodeId: UNKNOWN_EPISODE, expectedRevision: "a".repeat(64), title: "ของ user", idempotencyKey: key("u") }],
      ["catalog.episode.batch_create_drafts", { novelId: f.draftA, episodes: [{ episodeNumber: `uu-${tag}`, title: "ของ user" }], idempotencyKey: key("u") }],
    ];
    for (const [name, args] of writes) {
      const read = await callTool(f.grantPlain, name, args);
      expect(read.errorCode, name).toBe("CATALOG_FORBIDDEN");
      expect(read.result, name).toBeNull();
      // A role denial carries no scope challenge: the scope is held.
      expect(read.wire, name).not.toContain("mcp/www_authenticate");
    }
    expect(await ledgerRows(f.plain.id)).toEqual([]);
    expect(await episodeCount(f.draftA)).toBe(1);
  });

  it("an admin may write any draft novel - another author's included - but not a published one", async () => {
    const episode = episodeOf(
      await ok(f.grantAdmin, "catalog.episode.create_draft", { novelId: f.draftA, episodeNumber: `adm-${tag}`, title: "ที่ admin สร้าง", idempotencyKey: key("adm") })
    );
    expect(episode.novelId).toBe(f.draftA);
    const novel = novelOf(
      await ok(f.grantAdmin, "catalog.novel.update_draft", {
        novelId: f.draftA,
        expectedRevision: await novelRevision(f.grantAdmin, f.draftA),
        storyStatus: "finished",
        idempotencyKey: key("adm-novel"),
      })
    );
    expect(novel.storyStatus).toBe("finished");

    const published = await callTool(f.grantAdmin, "catalog.novel.update_draft", {
      novelId: f.publishedA,
      expectedRevision: await novelRevision(f.grantAdmin, f.publishedA),
      title: "แก้นิยายที่เผยแพร่แล้ว",
      idempotencyKey: key("adm"),
    });
    expect(published.marker).toBe("CONFLICT");
    expect(published.result).toEqual({ code: "NOVEL_NOT_DRAFT" });
  });

  it("an unknown novel or episode is NOT_FOUND, the same as one outside the caller's scope", async () => {
    const admin = await callTool(f.grantAdmin, "catalog.episode.create_draft", { novelId: UNKNOWN_NOVEL, episodeNumber: `n-${tag}`, title: "ไม่มีนิยาย", idempotencyKey: key("n") });
    expect(admin.marker).toBe("NOT_FOUND");
    // episodes.novelId has no foreign key: a write into a novel that does not exist must not leave an orphan row.
    expect(await getTestDb().select({ id: episodes.id }).from(episodes).where(eq(episodes.novelId, UNKNOWN_NOVEL))).toEqual([]);
    const adminBatch = await callTool(f.grantAdmin, "catalog.episode.batch_create_drafts", {
      novelId: UNKNOWN_NOVEL,
      episodes: [{ episodeNumber: `nn-${tag}`, title: "ไม่มีนิยาย" }],
      idempotencyKey: key("n"),
    });
    expect(adminBatch.marker).toBe("NOT_FOUND");
    expect(await getTestDb().select({ id: episodes.id }).from(episodes).where(eq(episodes.novelId, UNKNOWN_NOVEL))).toEqual([]);
    const update = await callTool(f.grantAdmin, "catalog.episode.update_draft", { episodeId: UNKNOWN_EPISODE, expectedRevision: "a".repeat(64), title: "ไม่มีตอน", idempotencyKey: key("n") });
    expect(update.marker).toBe("NOT_FOUND");
    const foreign = await callTool(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.draftB, episodeNumber: `n-${tag}`, title: "นิยายคนอื่น", idempotencyKey: key("n") });
    expect(foreign.marker).toBe("NOT_FOUND");
    // The two answers are the same result, byte for byte: nothing tells them apart.
    expect(JSON.parse(update.wire).result).toEqual(JSON.parse(foreign.wire).result);
    expect(update.wire).not.toContain("published-admin");
    expect(foreign.wire).not.toContain(tag);
  });

  it("the role is read from the database at the write: a token issued to an author stops writing the moment the account is demoted", async () => {
    await getTestDb().update(users).set({ role: "user" }).where(eq(users.id, f.authorA.id));
    try {
      const demoted = await callTool(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.draftA, episodeNumber: `dem-${tag}`, title: "หลังถูกปลด", idempotencyKey: key("dem") });
      expect(demoted.errorCode).toBe("CATALOG_FORBIDDEN");
    } finally {
      await getTestDb().update(users).set({ role: "author" }).where(eq(users.id, f.authorA.id));
    }
    const again = episodeOf(
      await ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.draftA, episodeNumber: `dem-${tag}`, title: "หลังได้สิทธิ์คืน", idempotencyKey: key("dem") })
    );
    expect(again.replayed).toBe(false);
  });

  it("ownership is read from the database at the write: a novel that changed hands is no longer writable by its former author", async () => {
    const created = episodeOf(
      await ok(f.grantAuthorA, "catalog.episode.create_draft", { novelId: f.draftA, episodeNumber: `hand-${tag}`, title: "ก่อนย้ายเจ้าของ", idempotencyKey: key("hand") })
    );
    const revision = await episodeRevision(f.grantAuthorA, created.novelId, created.episodeId);
    await getTestDb().update(novels).set({ authorUserId: f.authorB.id }).where(eq(novels.id, f.draftA));
    try {
      const former = await callTool(f.grantAuthorA, "catalog.episode.update_draft", { episodeId: created.episodeId, expectedRevision: revision, title: "อดีตเจ้าของ", idempotencyKey: key("hand") });
      expect(former.marker).toBe("NOT_FOUND");
      expect((await episodeRow(created.episodeId)).title).toBe("ก่อนย้ายเจ้าของ");
    } finally {
      await getTestDb().update(novels).set({ authorUserId: f.authorA.id }).where(eq(novels.id, f.draftA));
    }
  });
});

// ---------------------------------------------------------------------------
// 3a. catalog.novel.create_draft
// ---------------------------------------------------------------------------

describe("catalog.novel.create_draft", () => {
  it("creates an UNPUBLISHED novel owned by the caller, under the account's own author name, and answers with its identity and revision", async () => {
    const args = { title: `  นิยายร่างของ A ${tag}  `, description: "เรื่องย่อร่าง", storyStatus: "ongoing", idempotencyKey: key("nc") };
    const result = novelOf(await ok(f.grantAuthorA, "catalog.novel.create_draft", args));
    createdNovelIds.push(result.novelId);
    expect(result).toMatchObject({ title: `นิยายร่างของ A ${tag}`, publicationStatus: "archived", storyStatus: "ongoing", replayed: false });
    expect(result.slug.length).toBeGreaterThan(0);
    expect(result.revision).toMatch(/^[0-9a-f]{64}$/);

    const row = await novelRow(result.novelId);
    expect(row).toMatchObject({
      id: result.novelId,
      title: result.title,
      slug: result.slug,
      authorUserId: f.authorA.id,
      // The byline is the account's, never something the caller sent.
      author: `002C author A ${tag}`,
      publicationStatus: "archived",
      storyStatus: "ongoing",
      description: "เรื่องย่อร่าง",
    });
    // The revision the write returned is the one the read tool reports.
    expect(await novelRevision(f.grantAuthorA, result.novelId)).toBe(result.revision);
  });

  it("honours storyStatus, and an admin creating a novel becomes its author too", async () => {
    const result = novelOf(await ok(f.grantAdmin, "catalog.novel.create_draft", { title: `นิยายของ admin ${tag}`, storyStatus: "finished", idempotencyKey: key("nc") }));
    createdNovelIds.push(result.novelId);
    expect(result.storyStatus).toBe("finished");
    expect((await novelRow(result.novelId)).authorUserId).toBe(f.admin.id);
  });

  it("records the write on the ledger: one row, keyed by account + client + tool + key, holding a hash and the answer - never the arguments", async () => {
    const args = { title: `นิยายที่บันทึก ${tag}`, description: `คำโปรย์ ${TEXT_SENTINEL}`, idempotencyKey: key("ledger") };
    const result = novelOf(await ok(f.grantAuthorA, "catalog.novel.create_draft", args));
    createdNovelIds.push(result.novelId);
    const rows = await ledgerRows(f.authorA.id);
    const mine = rows.find(row => row.capability === "catalog.novel.create_draft" && row.idempotencyKey === args.idempotencyKey);
    expect(mine).toBeDefined();
    expect(mine!.actorUserId).toBe(f.authorA.id);
    expect(mine!.clientId.length).toBeGreaterThan(0);
    expect(mine!.novelId).toBe(result.novelId);
    expect(mine!.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    // The stored answer is what the first call returned, without the replay flag: identity, byline,
    // categories and revision - nothing that was sent as prose (the description is not on it either).
    expect(Object.keys(JSON.parse(mine!.responseJson) as Record<string, unknown>).sort()).toEqual(
      ["authorName", "categoryIds", "novelId", "publicationStatus", "revision", "slug", "storyStatus", "title"].sort()
    );
    expect(JSON.parse(mine!.responseJson)).toEqual({ ...result, replayed: undefined });
    // The arguments as such are never stored: the blurb is not on the ledger.
    expect(JSON.stringify(mine)).not.toContain(TEXT_SENTINEL);
  });

  it("is refused with a fixed sentence for an account that has no usable author name, and writes nothing", async () => {
    // users.name is NOT NULL and unique: a name made of spaces only is "no author name".
    const nameless = await createTestUser({ role: "author", name: `002C nameless ${tag}` });
    createdUserIds.push(nameless.id);
    const named = [" ", "  ", "   ", "    ", "     ", "      "];
    let stripped = false;
    for (const candidate of named) {
      try {
        await getTestDb().update(users).set({ name: candidate, authorName: null }).where(eq(users.id, nameless.id));
        stripped = true;
        break;
      } catch {
        // That whitespace-only name is taken by a row of another run; try the next.
      }
    }
    expect(stripped).toBe(true);
    const token = (await consent(nameless, await harness.createTestPluginClient(`identity:read catalog:write`), `identity:read catalog:write`, "approve", "002C")).accessToken;
    const read = await callTool(token, "catalog.novel.create_draft", { title: `นิยายที่ไม่มีชื่อ ${tag}`, idempotencyKey: key("nameless") });
    expect(read.errorCode).toBe("INVALID_PARAMS");
    expect(pluginTestErrorMessage(read)).toBe(
      "The account has no author name yet. Set the author name in the website's author profile before creating a novel through the plugin."
    );
    expect(await ledgerRows(nameless.id)).toEqual([]);
    const found = await getTestDb().select({ id: novels.id }).from(novels).where(eq(novels.title, `นิยายที่ไม่มีชื่อ ${tag}`));
    expect(found).toEqual([]);
  });

  it("takes no argument the website keeps for itself: publication status, ownership, the byline or a cover", async () => {
    for (const extra of [{ publicationStatus: "published" }, { authorUserId: f.authorB.id }, { author: "คนอื่น" }, { coverImageUrl: "https://x/c.jpg" }, { slug: "chosen-slug" }]) {
      const read = await callTool(f.grantAuthorA, "catalog.novel.create_draft", { title: `ไม่รับฟิลด์นี้ ${tag}`, idempotencyKey: key("strict"), ...extra });
      expect(read.errorCode, JSON.stringify(extra)).toBe("INVALID_PARAMS");
    }
    const found = await getTestDb().select({ id: novels.id }).from(novels).where(eq(novels.title, `ไม่รับฟิลด์นี้ ${tag}`));
    expect(found).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3b. catalog.novel.update_draft
// ---------------------------------------------------------------------------

describe("catalog.novel.update_draft", () => {
  let draft = 0;
  let firstRevision = "";

  beforeAll(async () => {
    const result = novelOf(await ok(f.grantAuthorB, "catalog.novel.create_draft", { title: `นิยายที่จะแก้ ${tag}`, description: "เดิม", idempotencyKey: key("nu") }));
    draft = result.novelId;
    createdNovelIds.push(draft);
    firstRevision = result.revision;
  });

  it("changes the named fields, follows a new title with a new slug, and answers with the revision to use next", async () => {
    const oldSlug = (await novelRow(draft)).slug;
    const result = novelOf(
      await ok(f.grantAuthorB, "catalog.novel.update_draft", { novelId: draft, expectedRevision: firstRevision, title: `นิยายที่แก้แล้ว ${tag}`, description: "ใหม่", idempotencyKey: key("nu") })
    );
    expect(result.replayed).toBe(false);
    expect(result.revision).not.toBe(firstRevision);
    expect(result.title).toBe(`นิยายที่แก้แล้ว ${tag}`);
    expect(result.slug).not.toBe(oldSlug);
    const row = await novelRow(draft);
    expect(row).toMatchObject({ title: `นิยายที่แก้แล้ว ${tag}`, slug: result.slug, description: "ใหม่", storyStatus: "ongoing", publicationStatus: "archived" });
    expect(await novelRevision(f.grantAuthorB, draft)).toBe(result.revision);

    const status = novelOf(await ok(f.grantAuthorB, "catalog.novel.update_draft", { novelId: draft, expectedRevision: result.revision, storyStatus: "finished", idempotencyKey: key("nu") }));
    expect(status.storyStatus).toBe("finished");
    // Only the named field moved.
    expect((await novelRow(draft)).description).toBe("ใหม่");
  });

  it("refuses a revision the row no longer has, and changes nothing", async () => {
    const current = await novelRevision(f.grantAuthorB, draft);
    const before = await novelRow(draft);
    const stale = await callTool(f.grantAuthorB, "catalog.novel.update_draft", { novelId: draft, expectedRevision: firstRevision, title: "ด้วยรีวิชันเก่า", idempotencyKey: key("stale") });
    expect(stale.marker).toBe("CONFLICT");
    expect(stale.result).toEqual({ code: "REVISION_CONFLICT" });
    expect(await novelRow(draft)).toEqual(before);
    // A made-up revision is the same refusal.
    const forged = await callTool(f.grantAuthorB, "catalog.novel.update_draft", { novelId: draft, expectedRevision: "0".repeat(64), title: "รีวิชันปลอม", idempotencyKey: key("stale") });
    expect(forged.result).toEqual({ code: "REVISION_CONFLICT" });
    expect(await novelRow(draft)).toEqual(before);
    expect(current.length).toBe(64);
  });

  it("refuses a published novel, whoever the caller is", async () => {
    const owner = await callTool(f.grantAuthorA, "catalog.novel.update_draft", {
      novelId: f.publishedA,
      expectedRevision: await novelRevision(f.grantAuthorA, f.publishedA),
      title: "แก้นิยายที่เผยแพร่",
      idempotencyKey: key("pub"),
    });
    expect(owner.marker).toBe("CONFLICT");
    expect(owner.result).toEqual({ code: "NOVEL_NOT_DRAFT" });
    expect(owner.wire).not.toContain("NOVEL_PUBLISH");
    const admin = await callTool(f.grantAdmin, "catalog.novel.update_draft", {
      novelId: f.publishedAdmin,
      expectedRevision: await novelRevision(f.grantAdmin, f.publishedAdmin),
      description: "admin ก็ไม่ได้",
      idempotencyKey: key("pub"),
    });
    expect(admin.result).toEqual({ code: "NOVEL_NOT_DRAFT" });
    expect((await novelRow(f.publishedAdmin)).description).toBe(`เรื่องย่อ published-admin ${tag}`);
  });

  it("takes no field it does not have, and no empty change", async () => {
    const revision = await novelRevision(f.grantAuthorB, draft);
    const publication = await callTool(f.grantAuthorB, "catalog.novel.update_draft", { novelId: draft, expectedRevision: revision, publicationStatus: "published", idempotencyKey: key("nu") });
    expect(publication.errorCode).toBe("INVALID_PARAMS");
    expect(pluginTestErrorMessage(publication)).toContain("publicationStatus");
    const nothing = await callTool(f.grantAuthorB, "catalog.novel.update_draft", { novelId: draft, expectedRevision: revision, idempotencyKey: key("nu") });
    expect(nothing.errorCode).toBe("INVALID_PARAMS");
    expect(pluginTestErrorMessage(nothing)).toBe("Name at least one field to change.");
    expect((await novelRow(draft)).publicationStatus).toBe("archived");
  });
});

// ---------------------------------------------------------------------------
// 3c. catalog.episode.create_draft
// ---------------------------------------------------------------------------

describe("catalog.episode.create_draft", () => {
  const create = (args: Record<string, unknown>) => ok(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftB, ...args });

  it("creates an UNPUBLISHED chapter draft with the given text, free by default, and answers with the revision the read tools report", async () => {
    const result = episodeOf(await create({ episodeNumber: `c1-${tag}`, title: "ตอนแรกของร่าง", description: "คำโปรย์", content: `เนื้อหา ${TEXT_SENTINEL} 👍🏽`, idempotencyKey: key("ec") }));
    expect(result).toMatchObject({ novelId: f.draftB, episodeNumber: `c1-${tag}`, title: "ตอนแรกของร่าง", replayed: false });
    const row = await episodeRow(result.episodeId);
    expect(row).toMatchObject({
      novelId: f.draftB,
      isPublished: false,
      publishedAt: null,
      firstPublishedAt: null,
      saleMode: "chapter",
      isFree: true,
      price: "0.00",
      contentFormat: "plain_text",
      description: "คำโปรย์",
      content: `เนื้อหา ${TEXT_SENTINEL} 👍🏽`,
    });
    expect(row.wordCount).toBeGreaterThan(0);
    expect(await episodeRevision(f.grantAuthorB, f.draftB, result.episodeId)).toBe(result.revision);
    // The text comes back whole through the read tool, which is its own scope.
    const page = await ok(f.grantAuthorB, "catalog.episode.read", { novelId: f.draftB, episodeId: result.episodeId });
    expect(String(page.content)).toBe(`เนื้อหา ${TEXT_SENTINEL} 👍🏽`);
    expect(page.editorRevision).toBe(result.revision);
  });

  it("stores a priced draft, a format, a sort order and an omitted text as given", async () => {
    const priced = episodeOf(
      await create({ episodeNumber: `c2-${tag}`, title: "ตอนที่มีราคา", isFree: false, price: "45.50", contentFormat: "markdown", sortOrder: 7, idempotencyKey: key("ec") })
    );
    expect(await episodeRow(priced.episodeId)).toMatchObject({ isFree: false, price: "45.50", contentFormat: "markdown", sortOrder: 7, content: null, isPublished: false });
  });

  it("keeps free and price one meaning: a free episode has no price, and one that is not free needs a price above 0", async () => {
    const byTheWrite = "The episode fields were rejected by the catalog rules";
    const byTheSchema = "Tool arguments failed validation.";
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ episodeNumber: `c3-${tag}`, title: "ฟรีแต่มีราคา", isFree: true, price: "20.00" }, "A free episode carries no price: drop price, or set isFree to false."],
      [{ episodeNumber: `c4-${tag}`, title: "ไม่ฟรีแต่ไม่มีราคา", isFree: false }, byTheWrite],
      [{ episodeNumber: `c5-${tag}`, title: "ไม่ฟรีราคาศูนย์", isFree: false, price: "0.00" }, byTheWrite],
      // A blank number or title never gets past the argument schema.
      [{ episodeNumber: "   ", title: "ไม่มีเลขตอน" }, `${byTheSchema} episodeNumber`],
      [{ episodeNumber: `c6-${tag}`, title: "   " }, `${byTheSchema} title`],
    ];
    const before = await episodeCount(f.draftB);
    for (const [args, sentence] of refused) {
      const read = await callTool(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftB, ...args, idempotencyKey: key("bad") });
      expect(read.errorCode, String(args.title)).toBe("INVALID_PARAMS");
      expect(pluginTestErrorMessage(read), String(args.title)).toContain(sentence);
    }
    expect(await episodeCount(f.draftB)).toBe(before);
  });

  it("refuses a number the novel already holds - exactly, as an alias, or on a published episode - and writes nothing", async () => {
    const first = episodeOf(await create({ episodeNumber: `c7-${tag}`, title: "เลขที่ใช้แล้ว", idempotencyKey: key("ec") }));
    // A published episode of the same novel (the website's own row).
    const publishedNumber = `c8-${tag}`;
    await insertEpisode(f.draftB, publishedNumber, true);
    const before = await episodeCount(f.draftB);
    for (const number of [`c7-${tag}`]) {
      const same = await callTool(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftB, episodeNumber: number, title: "เลขซ้ำ", idempotencyKey: key("dup") });
      expect(same.marker).toBe("CONFLICT");
      expect(same.result).toEqual({ code: "EPISODE_NUMBER_CONFLICT" });
    }
    const onPublished = await callTool(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftB, episodeNumber: publishedNumber, title: "ทับตอนที่เผยแพร่", idempotencyKey: key("dup") });
    expect(onPublished.result).toEqual({ code: "EPISODE_NUMBER_CONFLICT" });
    // Aliases: 009 and 9 are one number.
    await insertEpisode(f.draftB, "9", false);
    const alias = await callTool(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftB, episodeNumber: "009", title: "เลขแฝง", idempotencyKey: key("dup") });
    expect(alias.result).toEqual({ code: "EPISODE_NUMBER_CONFLICT" });
    expect(await episodeCount(f.draftB)).toBe(before + 1);
    expect((await episodeRow(first.episodeId)).title).toBe("เลขที่ใช้แล้ว");
  });

  it("R2: refuses a number written as a legacy package range, and writes nothing", async () => {
    const before = await episodeCount(f.draftB);
    const ledgerBefore = (await ledgerRows(f.authorB.id)).length;
    for (const number of ["436 - 508", "581-619", " 3 - 4 ", "1.2 - 1.5", "436 -", "1--2"]) {
      const read = await callTool(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftB, episodeNumber: number, title: "ตอนที่เลขเป็นช่วง", idempotencyKey: key("range") });
      expect(read.errorCode, number).toBe("INVALID_PARAMS");
      expect(pluginTestErrorMessage(read), number).toBe(
        "The episode number must be a single number, not a range: a range such as \"436 - 508\" is how a legacy package is numbered, and these tools write single chapters only."
      );
    }
    expect(await episodeCount(f.draftB)).toBe(before);
    expect((await ledgerRows(f.authorB.id)).length).toBe(ledgerBefore);
    // A hyphen that is no range is a number of its own, as on the website.
    const label = episodeOf(await create({ episodeNumber: `SP-${tag}`, title: "ตอนพิเศษ", idempotencyKey: key("ec") }));
    expect(label.episodeNumber).toBe(`SP-${tag}`);
    expect(await episodeRow(label.episodeId)).toMatchObject({ draftProvenance: "tracked", saleMode: "chapter" });
  });

  it("R2: a batch that carries a range among its numbers is refused whole - not one episode of it is written", async () => {
    const before = await episodeCount(f.draftB);
    const ledgerBefore = (await ledgerRows(f.authorB.id)).length;
    const items = [
      { episodeNumber: `b-ok-${tag}`, title: "ตอนที่ใช้ได้" },
      { episodeNumber: "436 - 508", title: "ตอนที่เลขเป็นช่วง" },
      { episodeNumber: `b-ok2-${tag}`, title: "อีกตอนที่ใช้ได้" },
    ];
    const read = await callTool(f.grantAuthorB, "catalog.episode.batch_create_drafts", { novelId: f.draftB, episodes: items, idempotencyKey: key("range-batch") });
    expect(read.errorCode).toBe("INVALID_PARAMS");
    expect(pluginTestErrorMessage(read)).toContain("must be a single number, not a range");
    expect(await episodeCount(f.draftB)).toBe(before);
    expect((await ledgerRows(f.authorB.id)).length).toBe(ledgerBefore);
    expect(await getTestDb().select({ id: episodes.id }).from(episodes).where(eq(episodes.title, "ตอนที่ใช้ได้"))).toEqual([]);
    // The range last, so the two before it would have been written one by one had the batch not been one write.
    const rangeLast = await callTool(f.grantAuthorB, "catalog.episode.batch_create_drafts", {
      novelId: f.draftB,
      episodes: [items[0]!, items[2]!, { episodeNumber: "581-619", title: "ช่วงท้ายสุด" }],
      idempotencyKey: key("range-batch"),
    });
    expect(rangeLast.errorCode).toBe("INVALID_PARAMS");
    expect(await episodeCount(f.draftB)).toBe(before);
    expect(await getTestDb().select({ id: episodes.id }).from(episodes).where(eq(episodes.title, "ตอนที่ใช้ได้"))).toEqual([]);
    // With the numbers fixed, the same key is a first write.
    const fixed = await ok(f.grantAuthorB, "catalog.episode.batch_create_drafts", {
      novelId: f.draftB,
      episodes: [items[0]!, { episodeNumber: "437", title: "ตอนที่เลขถูกแล้ว" }, items[2]!],
      idempotencyKey: key("range-batch"),
    });
    expect(fixed).toMatchObject({ replayed: false });
    expect(await episodeCount(f.draftB)).toBe(before + 3);
  }, 60_000);

  it("takes no publication field: nothing a caller sends can publish the draft or stamp a date on it", async () => {
    for (const extra of [
      { isPublished: true },
      { publishedAt: "2026-01-01T00:00:00.000Z" },
      { firstPublishedAt: null },
      { saleMode: "package" },
      { wordCount: 5 },
      { id: 99 },
      // R2: the proof itself is not an argument either.
      { draftProvenance: "tracked" },
    ]) {
      const read = await callTool(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftB, episodeNumber: `c9-${tag}`, title: "ไม่รับฟิลด์นี้", idempotencyKey: key("strict"), ...extra });
      expect(read.errorCode, JSON.stringify(extra)).toBe("INVALID_PARAMS");
    }
    const tooLong = await callTool(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftB, episodeNumber: `c10-${tag}`, title: "ยาวเกิน", content: "x".repeat(100_001), idempotencyKey: key("strict") });
    expect(tooLong.errorCode).toBe("INVALID_PARAMS");
    expect(pluginTestErrorMessage(tooLong)).toContain("content");
    expect(await getTestDb().select({ id: episodes.id }).from(episodes).where(eq(episodes.title, "ไม่รับฟิลด์นี้"))).toEqual([]);
    expect(await getTestDb().select({ id: episodes.id }).from(episodes).where(eq(episodes.title, "ยาวเกิน"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3d. catalog.episode.update_draft
// ---------------------------------------------------------------------------

describe("catalog.episode.update_draft", () => {
  const update = (episodeId: number, expectedRevision: string, patch: Record<string, unknown>, idempotencyKey: string) =>
    callTool(f.grantAuthorB, "catalog.episode.update_draft", { episodeId, expectedRevision, ...patch, idempotencyKey });
  let draft = 0;
  let draftRevision = "";

  beforeAll(async () => {
    const created = episodeOf(
      await ok(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftB, episodeNumber: `u1-${tag}`, title: "ตอนที่จะแก้", description: "คำโปรย์เดิม", content: "เนื้อหาเดิม", idempotencyKey: key("eu") })
    );
    draft = created.episodeId;
    draftRevision = created.revision;
  });

  it("changes only the named fields and answers with the revision to use next", async () => {
    const result = episodeOf(
      await ok(f.grantAuthorB, "catalog.episode.update_draft", { episodeId: draft, expectedRevision: draftRevision, title: "ตอนที่แก้แล้ว", content: "เนื้อหาใหม่", contentFormat: "markdown", idempotencyKey: key("eu") })
    );
    expect(result.replayed).toBe(false);
    expect(result.revision).not.toBe(draftRevision);
    expect(result.episodeId).toBe(draft);
    const row = await episodeRow(draft);
    expect(row).toMatchObject({ title: "ตอนที่แก้แล้ว", content: "เนื้อหาใหม่", contentFormat: "markdown", description: "คำโปรย์เดิม", isPublished: false, firstPublishedAt: null });
    expect(await episodeRevision(f.grantAuthorB, f.draftB, draft)).toBe(result.revision);
    draftRevision = result.revision;
  });

  it("refuses a revision the row no longer has, and changes nothing", async () => {
    const before = await episodeRow(draft);
    const stale = await update(draft, "b".repeat(64), { title: "รีวิชันเก่า" }, key("stale"));
    expect(stale.marker).toBe("CONFLICT");
    expect(stale.result).toEqual({ code: "REVISION_CONFLICT" });
    expect(await episodeRow(draft)).toEqual(before);
  });

  it("refuses a published episode with EPISODE_NOT_DRAFT - before the revision, so a current revision does not help", async () => {
    const published = await insertEpisode(f.draftB, `u2-${tag}`, true);
    const revision = await episodeRevision(f.grantAuthorB, f.draftB, published);
    const before = await episodeRow(published);
    for (const expectedRevision of [revision, "c".repeat(64)]) {
      const read = await update(published, expectedRevision, { title: "แก้ตอนที่เผยแพร่" }, key("guard"));
      expect(read.marker, expectedRevision).toBe("CONFLICT");
      expect(read.result, expectedRevision).toEqual({ code: "EPISODE_NOT_DRAFT" });
    }
    expect(await episodeRow(published)).toEqual(before);
  });

  it("keeps refusing an episode that was published and then set back to draft - the case the marker exists for", async () => {
    const created = episodeOf(await ok(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftB, episodeNumber: `u3-${tag}`, title: "ก่อนเผยแพร่", idempotencyKey: key("eu") }));
    // The website publishes it and takes it back to draft the way its own
    // write path does (db.updateEpisode - what the admin episode routes use).
    await db.updateEpisode(created.episodeId, { isPublished: true });
    await db.updateEpisode(created.episodeId, { isPublished: false });
    const row = await episodeRow(created.episodeId);
    expect(row.isPublished).toBe(false);
    // Back to draft, but the marker remembers.
    expect(row.firstPublishedAt).not.toBeNull();

    const read = await update(created.episodeId, await episodeRevision(f.grantAuthorB, f.draftB, created.episodeId), { title: "แก้หลังกลับมาเป็นร่าง" }, key("guard"));
    expect(read.marker).toBe("CONFLICT");
    expect(read.result).toEqual({ code: "EPISODE_NOT_DRAFT" });
    expect(await episodeRow(created.episodeId)).toEqual(row);
  });

  it("002E: old writer flag-only publish/unpublish cannot erase tracked publication history", async () => {
    const created = episodeOf(await ok(f.grantAuthorB, "catalog.episode.create_draft", {
      novelId: f.draftB, episodeNumber: `rollback-cycle-${tag}`, title: "Rollback cycle", idempotencyKey: key("rollback-create"),
    }));
    const target = eq(episodes.id, created.episodeId);
    expect(await episodeRow(created.episodeId)).toMatchObject({ draftProvenance: "tracked", isPublished: false, firstPublishedAt: null, publishedAt: null });
    // Exact legacy update shape: the pre-0084 db.updateEpisode sends only the flag.
    // Do NOT call the current helper, since it would mask the missing trigger.
    await getTestDb().update(episodes).set({ isPublished: true }).where(target);
    const marked = (await episodeRow(created.episodeId)).firstPublishedAt;
    expect(marked).not.toBeNull();
    await getTestDb().update(episodes).set({ isPublished: false }).where(target);
    expect((await episodeRow(created.episodeId)).firstPublishedAt).toEqual(marked);
    await getTestDb().update(episodes).set({ firstPublishedAt: null }).where(target);
    const before = await episodeRow(created.episodeId);
    expect(before).toMatchObject({ draftProvenance: "tracked", isPublished: false, publishedAt: null, firstPublishedAt: marked });
    const ledgerBefore = await ledgerRows(f.authorB.id);
    const read = await update(created.episodeId, await episodeRevision(f.grantAuthorB, f.draftB, created.episodeId),
      { title: "Must not change" }, key("rollback-refuse"));
    expect(read.result).toEqual({ code: "EPISODE_NOT_DRAFT" });
    expect(await episodeRow(created.episodeId)).toEqual(before);
    expect(await ledgerRows(f.authorB.id)).toEqual(ledgerBefore);
  }, 30_000);

  it("002E: a legacy timestamp-only write also leaves irreversible publication evidence", async () => {
    const created = episodeOf(await ok(f.grantAuthorB, "catalog.episode.create_draft", {
      novelId: f.draftB, episodeNumber: `rollback-date-${tag}`, title: "Rollback date", idempotencyKey: key("rollback-create"),
    }));
    const target = eq(episodes.id, created.episodeId);
    await getTestDb().update(episodes).set({ publishedAt: new Date("2025-01-01T00:00:00Z") }).where(target);
    const marked = (await episodeRow(created.episodeId)).firstPublishedAt;
    expect(marked).not.toBeNull();
    await getTestDb().update(episodes).set({ publishedAt: null, firstPublishedAt: null }).where(target);
    expect(await episodeRow(created.episodeId)).toMatchObject({ isPublished: false, publishedAt: null, firstPublishedAt: marked });
    const read = await update(created.episodeId, await episodeRevision(f.grantAuthorB, f.draftB, created.episodeId),
      { title: "Must not change" }, key("rollback-refuse"));
    expect(read.result).toEqual({ code: "EPISODE_NOT_DRAFT" });
  }, 30_000);

  it("002E: a failed publication transaction does not taint a genuine draft", async () => {
    const created = episodeOf(await ok(f.grantAuthorB, "catalog.episode.create_draft", {
      novelId: f.draftB, episodeNumber: `rollback-tx-${tag}`, title: "Rollback transaction", idempotencyKey: key("rollback-create"),
    }));
    const before = await episodeRow(created.episodeId);
    await expect(getTestDb().transaction(async tx => {
      await tx.update(episodes).set({ isPublished: true }).where(eq(episodes.id, created.episodeId));
      throw new Error("synthetic rollback");
    })).rejects.toThrow("synthetic rollback");
    expect(await episodeRow(created.episodeId)).toEqual(before);
    const applied = await ok(f.grantAuthorB, "catalog.episode.update_draft", {
      episodeId: created.episodeId, expectedRevision: created.revision, title: "Still editable", idempotencyKey: key("rollback-edit"),
    });
    expect(applied).toMatchObject({ episodeId: created.episodeId, title: "Still editable", replayed: false });
  }, 30_000);

  it("renumbers to a free number, and refuses one the novel holds - exactly or as an alias", async () => {
    await insertEpisode(f.draftB, "900", false);
    const moved = episodeOf(
      await ok(f.grantAuthorB, "catalog.episode.update_draft", { episodeId: draft, expectedRevision: draftRevision, episodeNumber: `  u1-moved-${tag}  `, idempotencyKey: key("eu") })
    );
    expect(moved.episodeNumber).toBe(`u1-moved-${tag}`);
    draftRevision = moved.revision;

    const before = await episodeRow(draft);
    const same = await update(draft, draftRevision, { episodeNumber: "900" }, key("dup"));
    expect(same.result).toEqual({ code: "EPISODE_NUMBER_CONFLICT" });
    const alias = await update(draft, draftRevision, { episodeNumber: "0900" }, key("dup"));
    expect(alias.result).toEqual({ code: "EPISODE_NUMBER_CONFLICT" });
    expect(await episodeRow(draft)).toEqual(before);
  });

  it("R2: refuses to renumber an editable draft to a legacy package range - the row does not move, whoever the caller is", async () => {
    const created = episodeOf(
      await ok(f.grantAuthorB, "catalog.episode.create_draft", { novelId: f.draftB, episodeNumber: `u4-${tag}`, title: "ก่อนเปลี่ยนเลข", content: "เนื้อหาเดิม", idempotencyKey: key("eu") })
    );
    const before = await episodeRow(created.episodeId);
    const revision = await episodeRevision(f.grantAuthorB, f.draftB, created.episodeId);
    for (const number of ["436 - 508", "581-619", " 3 - 4 ", "1.2 - 1.5", "436 -"]) {
      const read = await update(created.episodeId, revision, { episodeNumber: number }, key("range"));
      expect([read.errorCode, read.marker, read.result], number).toEqual(["INVALID_PARAMS", null, null]);
      expect(pluginTestErrorMessage(read), number).toContain("must be a single number, not a range");
    }
    // A change that carries a range among its fields is refused whole: the title and the text are not written either.
    const withText = await update(created.episodeId, revision, { episodeNumber: "1 - 2", title: "ชื่อที่ต้องไม่ถูกเขียน", content: "เนื้อหาที่ต้องไม่ถูกเขียน" }, key("range"));
    expect(withText.errorCode).toBe("INVALID_PARAMS");
    // It is a rule about the argument: an administrator is refused the same way.
    const byAdmin = await callTool(f.grantAdmin, "catalog.episode.update_draft", { episodeId: created.episodeId, expectedRevision: revision, episodeNumber: "1 - 2", idempotencyKey: key("range") });
    expect(byAdmin.errorCode).toBe("INVALID_PARAMS");
    expect(await episodeRow(created.episodeId)).toEqual(before);
    // A number with a hyphen that is no range still renumbers.
    const labelled = await update(created.episodeId, revision, { episodeNumber: `u4-sp-${tag}` }, key("eu"));
    expect(labelled.errorCode).toBeNull();
    expect(await episodeRow(created.episodeId)).toMatchObject({ episodeNumber: `u4-sp-${tag}`, title: "ก่อนเปลี่ยนเลข", content: "เนื้อหาเดิม" });
  });

  it("keeps free and price one meaning on a change too", async () => {
    const priced = episodeOf(
      await ok(f.grantAuthorB, "catalog.episode.update_draft", { episodeId: draft, expectedRevision: draftRevision, isFree: false, price: "30.00", idempotencyKey: key("eu") })
    );
    expect((await episodeRow(draft)).price).toBe("30.00");
    const free = episodeOf(await ok(f.grantAuthorB, "catalog.episode.update_draft", { episodeId: draft, expectedRevision: priced.revision, isFree: true, idempotencyKey: key("eu") }));
    expect(await episodeRow(draft)).toMatchObject({ isFree: true, price: "0.00" });
    const noPrice = await update(draft, free.revision, { isFree: false }, key("bad"));
    expect(noPrice.errorCode).toBe("INVALID_PARAMS");
    expect(await episodeRow(draft)).toMatchObject({ isFree: true, price: "0.00" });
    const freeWithPrice = await update(draft, free.revision, { isFree: true, price: "5.00" }, key("bad"));
    expect(pluginTestErrorMessage(freeWithPrice)).toBe("A free episode carries no price: drop price, or set isFree to false.");
  });

  it("takes no field it does not have, and no empty change", async () => {
    const revision = await episodeRevision(f.grantAuthorB, f.draftB, draft);
    for (const extra of [
      { isPublished: true },
      { publishedAt: "2026-01-01T00:00:00.000Z" },
      { saleMode: "package" },
      { novelId: f.draftA },
      { fileUrl: "https://x/f.pdf" },
      // R2: the proof itself is not an argument either.
      { draftProvenance: "tracked" },
    ]) {
      const read = await callTool(f.grantAuthorB, "catalog.episode.update_draft", { episodeId: draft, expectedRevision: revision, idempotencyKey: key("strict"), ...extra });
      expect(read.errorCode, JSON.stringify(extra)).toBe("INVALID_PARAMS");
    }
    const nothing = await callTool(f.grantAuthorB, "catalog.episode.update_draft", { episodeId: draft, expectedRevision: revision, idempotencyKey: key("strict") });
    expect(nothing.errorCode).toBe("INVALID_PARAMS");
    expect(pluginTestErrorMessage(nothing)).toBe("Name at least one field to change.");
    expect(await episodeRow(draft)).toMatchObject({ isPublished: false, saleMode: "chapter", firstPublishedAt: null });
  });
});

// ---------------------------------------------------------------------------
// 4. what the plugin did not do
// ---------------------------------------------------------------------------

describe("002C drafts stay drafts, and nothing else was touched", () => {
  it("every episode the plugin wrote is an unpublished chapter with no publish marker", async () => {
    const own = await getTestDb().select().from(episodes).where(inArray(episodes.novelId, createdNovelIds));
    expect(own.length).toBeGreaterThan(10);
    // The rows this FILE created or published by hand, through the website's own paths.
    const byTheWebsite = [`rollback-cycle-${tag}`, `rollback-date-${tag}`, `c8-${tag}`, `u2-${tag}`, `u3-${tag}`, "9", "900"];
    for (const row of own) {
      if (byTheWebsite.includes(row.episodeNumber)) continue;
      expect(row.isPublished, row.episodeNumber).toBe(false);
      expect(row.firstPublishedAt, row.episodeNumber).toBeNull();
      expect(row.publishedAt, row.episodeNumber).toBeNull();
      expect(row.saleMode, row.episodeNumber).toBe("chapter");
      // R2: born through the plugin, so tracked since birth - the plugin's own rows are the ones it can edit later.
      expect(row.draftProvenance, row.episodeNumber).toBe("tracked");
    }
    // Exactly two published rows exist among them - the two inserted that way.
    expect(own.filter(row => row.isPublished).map(row => row.episodeNumber).sort()).toEqual([`c8-${tag}`, `u2-${tag}`].sort());
  });

  it("no entitlement or financial table changed while the writes ran", async () => {
    expect(await entitlementFingerprint()).toBe(fingerprintBefore);
  });

  it("a call that is refused never reaches the ledger", async () => {
    const rows = await ledgerRows(f.plain.id);
    expect(rows).toEqual([]);
    for (const row of await getTestDb().select().from(pluginCatalogWriteRequests).where(eq(pluginCatalogWriteRequests.actorUserId, f.authorB.id))) {
      expect(JSON.stringify(row)).not.toContain(TEXT_SENTINEL);
    }
  });

  it("the novel the writes never named is unchanged", async () => {
    const row = await novelRow(f.publishedA);
    expect(row).toMatchObject({ authorUserId: f.authorA.id, publicationStatus: "published", description: `เรื่องย่อ published-a ${tag}` });
  });
});

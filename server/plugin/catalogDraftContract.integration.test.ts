import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";

// IPE-PLUGIN-002C-R1 - the tool contract of the catalog draft writes, through
// the real plugin MCP surface against a real database (MySQL 8.0, MySQL 8.4
// and MariaDB 11.4):
//
//   1. the names are the Approved Specification's five;
//   2. a draft novel takes categories - the whole set at a time, each id
//      proven to exist, at most eight - through both novel writes;
//   3. the author name follows the website's business logic: an author's
//      novels carry the author name of the account, and only an
//      administrator may set one;
//   4. the plugin never changes who owns a novel: ownership is not an
//      argument, and no write of this file moved it.
//
// Every row is synthetic and is removed.

const envSetup = vi.hoisted(() => {
  process.env.PLUGIN_FOUNDATION_ENABLED = "true";
  if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "plugin-002c-r1-contract-integration-secret-0123456789abcdef";
  if (!process.env.VITE_APP_ID) process.env.VITE_APP_ID = "ipenovel-plugin-002c-r1-contract-integration-app";
});
void envSetup;

import { categories, novels, novelCategories, pluginAuditLogs, pluginCatalogWriteRequests, pluginOAuthAuthorizations, pluginOAuthClients, users } from "../../drizzle/schema";
import { getTestDb } from "../test-helpers/testDb";
import { createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import { createPluginMcpHarness } from "../test-helpers/pluginMcpHarness";

const ALL_SCOPES =
  "identity:read workspace:read novel:read pack:read chapter:read draft:read draft:write checker:read checker:run story:read story:write review:read review:write " +
  "catalog:read episode:read episode_content:read " +
  "catalog:write episode:write workspace:write";

const CREATE = "catalog.novel.create_draft";
const UPDATE = "catalog.novel.update_draft";
/** The five names of the Approved Specification, and the names they replace. */
const SPEC_NAMES = ["catalog.novel.create_draft", "catalog.novel.update_draft", "catalog.episode.create_draft", "catalog.episode.update_draft", "catalog.episode.batch_create_drafts"];
const RETIRED_NAMES = ["catalog.novel.create", "catalog.novel.update", "catalog.episode.create", "catalog.episode.update", "catalog.episode.batchCreate"];
/** Seven catalog read tools and the five writes. */
const CATALOG_TOOL_COUNT = 12;
const CATEGORY_SENTENCE = "A category id does not exist.";
const BYLINE_SENTENCE = "Only an administrator may set the author name of a novel.";
/** No fixture creates it: a category id that does not exist. */
const UNKNOWN_CATEGORY = 2_000_000_000;

const tag = uniqueTestTag("c002cc");
const harness = createPluginMcpHarness();
const { callTool, consent, ok } = harness;

const createdUserIds: number[] = [];
const createdNovelIds: number[] = [];
const createdCategoryIds: number[] = [];
let keyCounter = 0;
const key = (purpose: string) => `002cc-${purpose}-${tag}-${(keyCounter += 1)}`;

function insertId(result: unknown): number {
  const header = Array.isArray(result) ? (result[0] as { insertId?: number }) : (result as { insertId?: number });
  return Number(header?.insertId);
}

type NovelAnswer = {
  novelId: number;
  title: string;
  slug: string;
  publicationStatus: string;
  storyStatus: string;
  authorName: string;
  categoryIds: number[];
  revision: string;
  replayed: boolean;
};

type Fixture = {
  admin: TestUserFixture;
  authorA: TestUserFixture;
  authorB: TestUserFixture;
  grantAdmin: string;
  grantAuthorA: string;
  grantAuthorB: string;
  /** The author's own draft novel, written the way the website leaves one. */
  draftA: number;
  /** Nine real categories, ascending. */
  categoryIds: number[];
};

let f: Fixture;

async function insertNovel(owner: TestUserFixture, label: string): Promise<number> {
  const id = insertId(
    await getTestDb().insert(novels).values({
      title: `นิยาย ${label} ${tag}`,
      slug: `c002cc-${label}-${tag}`,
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

async function insertCategory(index: number): Promise<number> {
  const id = insertId(
    await getTestDb().insert(categories).values({ name: `หมวดหมู่ ${index} ${tag}`, slug: `c002cc-${index}-${tag}`, description: `IPE-PLUGIN-002C-R1 fixture ${tag}` })
  );
  createdCategoryIds.push(id);
  return id;
}

async function novelRow(novelId: number) {
  const rows = await getTestDb().select().from(novels).where(eq(novels.id, novelId)).limit(1);
  if (!rows[0]) throw new Error(`novel ${novelId} is missing`);
  return rows[0];
}

/** The category ids joined to a novel, ascending - straight from the table. */
async function joinedCategoryIds(novelId: number): Promise<number[]> {
  const rows = await getTestDb().select({ categoryId: novelCategories.categoryId }).from(novelCategories).where(eq(novelCategories.novelId, novelId));
  return rows.map(row => row.categoryId).sort((a, b) => a - b);
}

/** The categories catalog.novel.get reports for a novel. */
async function readCategoryIds(accessToken: string, novelId: number): Promise<number[]> {
  const detail = await ok(accessToken, "catalog.novel.get", { novelId });
  return (detail.categories as Array<{ categoryId: number }>).map(category => category.categoryId);
}

async function revisionOf(accessToken: string, novelId: number): Promise<string> {
  const detail = await ok(accessToken, "catalog.novel.get", { novelId });
  return String(detail.revision);
}

async function ledgerRowsOf(actorUserId: number, idempotencyKey: string) {
  return getTestDb()
    .select({ id: pluginCatalogWriteRequests.id })
    .from(pluginCatalogWriteRequests)
    .where(and(eq(pluginCatalogWriteRequests.actorUserId, actorUserId), eq(pluginCatalogWriteRequests.idempotencyKey, idempotencyKey)));
}

async function novelsTitled(title: string): Promise<number> {
  return (await getTestDb().select({ id: novels.id }).from(novels).where(eq(novels.title, title))).length;
}

/** The error message of a protocol-level refusal. */
function messageOf(read: { wire: string }): string {
  return String((JSON.parse(read.wire).error as { message?: string } | undefined)?.message ?? "");
}

/** The account behind each access token of this file. */
const accountOf = new Map<string, number>();
/** The account each novel this file created through the tool belongs to. */
const ownerOf = new Map<number, number>();

/** Creates a draft novel through the tool and remembers it - and whose it is - for the end of the file. */
async function createNovel(accessToken: string, args: Record<string, unknown>): Promise<NovelAnswer> {
  const answer = (await ok(accessToken, CREATE, args)) as unknown as NovelAnswer;
  createdNovelIds.push(answer.novelId);
  ownerOf.set(answer.novelId, accountOf.get(accessToken)!);
  return answer;
}

async function updateNovel(accessToken: string, novelId: number, changes: Record<string, unknown>): Promise<NovelAnswer> {
  return (await ok(accessToken, UPDATE, { novelId, expectedRevision: await revisionOf(accessToken, novelId), ...changes, idempotencyKey: key("update") })) as unknown as NovelAnswer;
}

beforeAll(async () => {
  await harness.start();

  const admin = await createTestUser({ role: "admin", name: `002C-R1 contract admin ${tag}` });
  const authorA = await createTestUser({ role: "author", name: `002C-R1 contract author A ${tag}` });
  const authorB = await createTestUser({ role: "author", name: `002C-R1 contract author B ${tag}` });
  createdUserIds.push(admin.id, authorA.id, authorB.id);

  const grantOf = async (user: TestUserFixture) => {
    const token = (await consent(user, await harness.createTestPluginClient(ALL_SCOPES), ALL_SCOPES, "approve", "002C")).accessToken;
    accountOf.set(token, user.id);
    return token;
  };

  f = {
    admin,
    authorA,
    authorB,
    grantAdmin: await grantOf(admin),
    grantAuthorA: await grantOf(authorA),
    grantAuthorB: await grantOf(authorB),
    draftA: await insertNovel(authorA, "draft-a"),
    categoryIds: [],
  };
  ownerOf.set(f.draftA, authorA.id);
  for (let index = 1; index <= 9; index += 1) f.categoryIds.push(await insertCategory(index));
}, 60_000);

afterAll(async () => {
  const database = getTestDb();
  if (f) {
    await database.delete(pluginAuditLogs).where(inArray(pluginAuditLogs.clientId, harness.clientIds));
    await database.delete(pluginCatalogWriteRequests).where(inArray(pluginCatalogWriteRequests.actorUserId, createdUserIds));
    await database.delete(pluginOAuthAuthorizations).where(inArray(pluginOAuthAuthorizations.clientId, harness.clientIds));
    await database.delete(pluginOAuthClients).where(inArray(pluginOAuthClients.clientId, harness.clientIds));
    await database.delete(novelCategories).where(inArray(novelCategories.categoryId, createdCategoryIds));
    await deleteFixtures({ novelIds: createdNovelIds, userIds: createdUserIds });
    await database.delete(categories).where(inArray(categories.id, createdCategoryIds));
  }
  await harness.stop();
});

describe("R1 tool contract: the five names", () => {
  it("tools/list offers exactly the Approved Specification's names, and none of the names they replace", async () => {
    const names = (await harness.listTools(f.grantAuthorA)).map(tool => String(tool.name));
    expect(names).toHaveLength(41);
    for (const name of SPEC_NAMES) expect(names).toContain(name);
    for (const name of RETIRED_NAMES) expect(names).not.toContain(name);
    expect(names.filter(name => name.startsWith("catalog."))).toHaveLength(CATALOG_TOOL_COUNT);
  }, 30_000);

  it("a retired name is not a tool: the call is denied as an unknown capability and runs nothing", async () => {
    for (const name of RETIRED_NAMES) {
      const read = await callTool(f.grantAdmin, name, { novelId: f.draftA, title: "ต้องไม่ถูกเขียน", idempotencyKey: key("retired") });
      expect([read.errorCode, read.marker, read.result], name).toEqual(["UNKNOWN_CAPABILITY", null, null]);
    }
    expect((await novelRow(f.draftA)).title).toBe(`นิยาย draft-a ${tag}`);
  }, 30_000);
});

describe("R1 categories on a draft novel", () => {
  it("a novel is created with its categories: duplicates dropped, order ascending, the same through the read tool", async () => {
    const [first, second] = f.categoryIds;
    const answer = await createNovel(f.grantAuthorA, { title: `นิยายหมวด ${tag}`, categoryIds: [second!, first!, second!], idempotencyKey: key("categories") });
    expect(answer.categoryIds).toEqual([first, second]);
    expect(answer.replayed).toBe(false);
    expect(await joinedCategoryIds(answer.novelId)).toEqual([first, second]);
    expect(await readCategoryIds(f.grantAuthorA, answer.novelId)).toEqual([first, second]);
  }, 30_000);

  it("a novel is created without categories when none are named, and with none when the empty set is named", async () => {
    const silent = await createNovel(f.grantAuthorA, { title: `นิยายไม่มีหมวด ${tag}`, idempotencyKey: key("no-categories") });
    expect(silent.categoryIds).toEqual([]);
    expect(await joinedCategoryIds(silent.novelId)).toEqual([]);
    const empty = await createNovel(f.grantAuthorA, { title: `นิยายหมวดว่าง ${tag}`, categoryIds: [], idempotencyKey: key("empty-categories") });
    expect(empty.categoryIds).toEqual([]);
    expect(await joinedCategoryIds(empty.novelId)).toEqual([]);
  }, 30_000);

  it("the order and the duplicates of a retry do not make it another request: it replays the first answer", async () => {
    const [first, second] = f.categoryIds;
    const idempotencyKey = key("replay");
    const title = `นิยาย replay ${tag}`;
    const firstAnswer = await createNovel(f.grantAuthorA, { title, categoryIds: [second!, first!, first!], idempotencyKey });
    const replay = (await ok(f.grantAuthorA, CREATE, { title, categoryIds: [first!, second!], idempotencyKey })) as unknown as NovelAnswer;
    expect(replay).toEqual({ ...firstAnswer, replayed: true });
    expect(await novelsTitled(title)).toBe(1);
  }, 30_000);

  it("a category id that does not exist refuses the whole write with a fixed sentence - no novel, no ledger row - and the key is unused", async () => {
    const title = `นิยายหมวดผิด ${tag}`;
    const idempotencyKey = key("unknown");
    const [first] = f.categoryIds;
    const read = await callTool(f.grantAuthorA, CREATE, { title, categoryIds: [first!, UNKNOWN_CATEGORY], idempotencyKey });
    expect(read.errorCode).toBe("INVALID_PARAMS");
    expect(messageOf(read)).toContain(CATEGORY_SENTENCE);
    expect(await novelsTitled(title)).toBe(0);
    expect(await ledgerRowsOf(f.authorA.id, idempotencyKey)).toHaveLength(0);
    // The same key is a first write once the request is corrected.
    const corrected = await createNovel(f.grantAuthorA, { title, categoryIds: [first!], idempotencyKey });
    expect(corrected.categoryIds).toEqual([first]);
  }, 30_000);

  it("an unknown category on an update changes nothing either - the novel keeps its categories", async () => {
    const novelId = f.draftA;
    const [first] = f.categoryIds;
    await updateNovel(f.grantAuthorA, novelId, { categoryIds: [first!] });
    const before = await novelRow(novelId);
    const idempotencyKey = key("unknown-update");
    const read = await callTool(f.grantAuthorA, UPDATE, { novelId, expectedRevision: await revisionOf(f.grantAuthorA, novelId), categoryIds: [UNKNOWN_CATEGORY], idempotencyKey });
    expect(read.errorCode).toBe("INVALID_PARAMS");
    expect(messageOf(read)).toContain(CATEGORY_SENTENCE);
    expect(await novelRow(novelId)).toEqual(before);
    expect(await ledgerRowsOf(f.authorA.id, idempotencyKey)).toHaveLength(0);
  }, 30_000);

  it("eight categories are the bound: eight are written, nine are refused by validation", async () => {
    const title = `นิยายเก้าหมวด ${tag}`;
    const read = await callTool(f.grantAuthorA, CREATE, { title, categoryIds: f.categoryIds, idempotencyKey: key("nine") });
    expect(read.errorCode).toBe("INVALID_PARAMS");
    expect(messageOf(read)).not.toContain(CATEGORY_SENTENCE);
    expect(await novelsTitled(title)).toBe(0);
    const answer = await createNovel(f.grantAuthorA, { title, categoryIds: f.categoryIds.slice(0, 8), idempotencyKey: key("eight") });
    expect(answer.categoryIds).toEqual(f.categoryIds.slice(0, 8));
  }, 30_000);

  it("an update replaces the whole set - added, removed, emptied - and a call that omits them leaves them alone", async () => {
    const [first, second, third] = f.categoryIds;
    const novelId = f.draftA;

    // Added third, removed first.
    expect((await updateNovel(f.grantAuthorA, novelId, { categoryIds: [second!, third!] })).categoryIds).toEqual([second, third]);
    expect(await readCategoryIds(f.grantAuthorA, novelId)).toEqual([second, third]);
    // Removed second.
    expect((await updateNovel(f.grantAuthorA, novelId, { categoryIds: [third!] })).categoryIds).toEqual([third]);
    expect(await joinedCategoryIds(novelId)).toEqual([third]);
    // A description alone: the categories are not an argument, so they stay.
    expect((await updateNovel(f.grantAuthorA, novelId, { description: `เรื่องย่อใหม่ ${tag}` })).categoryIds).toEqual([third]);
    expect(await joinedCategoryIds(novelId)).toEqual([third]);
    // Emptied.
    expect((await updateNovel(f.grantAuthorA, novelId, { categoryIds: [] })).categoryIds).toEqual([]);
    expect(await joinedCategoryIds(novelId)).toEqual([]);
  }, 30_000);

  it("a change of categories alone moves the revision, so two writers of the categories cannot both apply", async () => {
    const novelId = f.draftA;
    const [first, second] = f.categoryIds;
    const before = await revisionOf(f.grantAuthorA, novelId);
    const applied = await updateNovel(f.grantAuthorA, novelId, { categoryIds: [first!] });
    expect(applied.categoryIds).toEqual([first]);
    const after = await revisionOf(f.grantAuthorA, novelId);
    expect(after).not.toBe(before);
    expect(applied.revision).toBe(after);

    // The revision from before that change is now stale, for a categories-only write too.
    const stale = await callTool(f.grantAuthorA, UPDATE, { novelId, expectedRevision: before, categoryIds: [second!], idempotencyKey: key("stale-categories") });
    expect([stale.marker, stale.result]).toEqual(["CONFLICT", { code: "REVISION_CONFLICT" }]);
    expect(await joinedCategoryIds(novelId)).toEqual([first]);

    // Naming the set that is already there changes nothing: the revision holds.
    expect((await updateNovel(f.grantAuthorA, novelId, { categoryIds: [first!] })).revision).toBe(after);
  }, 30_000);

  it("two writers racing on one revision with different categories: exactly one applies, the other is a revision conflict", async () => {
    const novelId = f.draftA;
    const [first, second] = f.categoryIds;
    await updateNovel(f.grantAuthorA, novelId, { categoryIds: [] });
    const revision = await revisionOf(f.grantAuthorA, novelId);
    const reads = await Promise.all(
      [first!, second!].map(categoryId =>
        callTool(f.grantAuthorA, UPDATE, { novelId, expectedRevision: revision, categoryIds: [categoryId], idempotencyKey: key("race") })
      )
    );
    const applied = reads.filter(read => read.marker === null);
    expect(applied).toHaveLength(1);
    expect(reads.filter(read => read.marker === "CONFLICT").map(read => read.result)).toEqual([{ code: "REVISION_CONFLICT" }]);
    expect(await joinedCategoryIds(novelId)).toEqual((applied[0]!.result as unknown as NovelAnswer).categoryIds);
    // Whichever won, the revision the loser held is spent.
    expect(await revisionOf(f.grantAuthorA, novelId)).not.toBe(revision);
  }, 30_000);
});

describe("R1 author name: the website's business logic, kept", () => {
  const BYLINE = `นามปากกาผ่านปลั๊กอิน ${tag}`;
  const REFUSED_TITLE = "ต้องไม่ถูกเขียน";

  it("an author's novel carries the author name of the account - the pen name when the account has one", async () => {
    const byAccount = await createNovel(f.grantAuthorA, { title: `นิยายชื่อบัญชี ${tag}`, idempotencyKey: key("byline-account") });
    expect(byAccount.authorName).toBe(`002C-R1 contract author A ${tag}`);
    expect((await novelRow(byAccount.novelId)).authorUserId).toBe(f.authorA.id);

    await getTestDb().update(users).set({ authorName: `นามปากกา B ${tag}` }).where(eq(users.id, f.authorB.id));
    try {
      const byPenName = await createNovel(f.grantAuthorB, { title: `นิยายนามปากกา ${tag}`, idempotencyKey: key("byline-pen") });
      expect(byPenName.authorName).toBe(`นามปากกา B ${tag}`);
    } finally {
      await getTestDb().update(users).set({ authorName: null }).where(eq(users.id, f.authorB.id));
    }
  }, 30_000);

  it("an administrator may create a novel under a named author - it is still the administrator's novel", async () => {
    const answer = await createNovel(f.grantAdmin, { title: `นิยายของผู้ดูแล ${tag}`, authorName: BYLINE, idempotencyKey: key("admin-byline") });
    expect(answer.authorName).toBe(BYLINE);
    const row = await novelRow(answer.novelId);
    expect(row.author).toBe(BYLINE);
    expect(row.authorUserId).toBe(f.admin.id);
  }, 30_000);

  it("an author who names an author is refused with a fixed sentence - no novel, no ledger row - and the key is unused", async () => {
    const title = `นิยายที่ไม่ควรเกิด ${tag}`;
    const idempotencyKey = key("author-byline");
    for (const token of [f.grantAuthorA, f.grantAuthorB]) {
      const read = await callTool(token, CREATE, { title, authorName: BYLINE, idempotencyKey });
      expect(read.errorCode).toBe("INVALID_PARAMS");
      expect(messageOf(read)).toContain(BYLINE_SENTENCE);
      expect(await ledgerRowsOf(accountOf.get(token)!, idempotencyKey)).toHaveLength(0);
    }
    expect(await novelsTitled(title)).toBe(0);
    const without = await createNovel(f.grantAuthorA, { title, idempotencyKey });
    expect(without.authorName).toBe(`002C-R1 contract author A ${tag}`);
  }, 30_000);

  it("an administrator may set the author name of an author's novel from the plugin; the owner does not change", async () => {
    const novelId = f.draftA;
    const before = await novelRow(novelId);
    expect(before.authorUserId).toBe(f.authorA.id);
    const answer = await updateNovel(f.grantAdmin, novelId, { authorName: BYLINE });
    expect(answer.authorName).toBe(BYLINE);
    const after = await novelRow(novelId);
    expect(after.author).toBe(BYLINE);
    expect(after.authorUserId).toBe(f.authorA.id);
    expect(after.publicationStatus).toBe(before.publicationStatus);
  }, 30_000);

  it("an author who names an author when updating a novel is refused, and the byline stays", async () => {
    const novelId = f.draftA;
    const before = await novelRow(novelId);
    const idempotencyKey = key("author-set-byline");
    const read = await callTool(f.grantAuthorA, UPDATE, { novelId, expectedRevision: await revisionOf(f.grantAuthorA, novelId), title: REFUSED_TITLE, authorName: `ชื่ออื่น ${tag}`, idempotencyKey });
    expect(read.errorCode).toBe("INVALID_PARAMS");
    expect(messageOf(read)).toContain(BYLINE_SENTENCE);
    expect(await novelRow(novelId)).toEqual(before);
    expect(await ledgerRowsOf(f.authorA.id, idempotencyKey)).toHaveLength(0);
  }, 30_000);
});

describe("R1 ownership is not an argument", () => {
  /** Arguments no draft write takes, each with a value of the type the column has - so only the NAME can be what refuses it. */
  const FORBIDDEN_ARGUMENTS: Record<string, unknown> = {
    authorUserId: 0,
    ownerId: 0,
    userId: 0,
    actorUserId: 0,
    publicationStatus: "published",
    isPublished: true,
    publishedAt: "2026-12-12T00:00:00.000Z",
    firstPublishedAt: "2026-12-12T00:00:00.000Z",
    slug: "a-slug-the-caller-chose",
  };

  it("create_draft and update_draft refuse every argument that would name an owner or a publication state, and write nothing", async () => {
    const novelId = f.draftA;
    const before = await novelRow(novelId);
    const title = `นิยายต้องห้าม ${tag}`;
    for (const argument of Object.keys(FORBIDDEN_ARGUMENTS)) {
      const value = argument.endsWith("Id") ? f.authorB.id : FORBIDDEN_ARGUMENTS[argument];
      const create = await callTool(f.grantAdmin, CREATE, { title, [argument]: value, idempotencyKey: key("closed-create") });
      expect(create.errorCode, argument).toBe("INVALID_PARAMS");
      const update = await callTool(f.grantAdmin, UPDATE, { novelId, expectedRevision: "0".repeat(64), title: "ต้องไม่ถูกเขียน", [argument]: value, idempotencyKey: key("closed-update") });
      expect(update.errorCode, argument).toBe("INVALID_PARAMS");
    }
    expect(await novelsTitled(title)).toBe(0);
    expect(await novelRow(novelId)).toEqual(before);
  }, 30_000);

  it("no novel of this file changed hands: after every write above, each is still owned by the account it belonged to", async () => {
    const rows = await getTestDb().select({ id: novels.id, authorUserId: novels.authorUserId }).from(novels).where(inArray(novels.id, createdNovelIds));
    expect(rows).toHaveLength(ownerOf.size);
    for (const row of rows) expect(row.authorUserId, `novel ${row.id}`).toBe(ownerOf.get(row.id));
  }, 30_000);
});

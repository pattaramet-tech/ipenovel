import { describe, expect, it, vi, type Mock } from "vitest";
import { InMemoryPluginAuditSink, PLUGIN_CAPABILITIES } from "../controlPlane";
import type { EditorialToolStatus } from "./handlers";
import { dispatchPluginMcpRequest, type McpDispatchDependencies, type McpDispatchOutcome } from "./protocol";
import {
  handleChapterRead,
  handleContinuityScan,
  handleIssueList,
  handleIssueLog,
  handleIssueUpdate,
  handleNovelMemoryGet,
  handleNovelMemorySet,
  handleReviewCheckpointGet,
  handleReviewCheckpointSet,
  handleStoryDataList,
  handleStoryDataUpsert,
  handleStoryStandardsGet,
  handleStoryStandardsSet,
  proveNovelLineage,
  type IntelligenceToolDeps,
} from "./intelligenceHandlers";
import type {
  PluginChapterHeader,
  PluginChapterParagraph,
  StoryDataUpsertArgs,
  StoryStandardsSetArgs,
} from "./intelligence";

// Unit coverage of the 001E handlers as pure orchestrators: every loader is a
// spy, so these tests pin the ORDER of the guarantees - tenant lineage before
// any service call, actorUserId from the principal only, typed statuses by
// error code only - without a database. The same guarantees are proven end to
// end over HTTP + OAuth in intelligenceTools.integration.test.ts.

const PRINCIPAL = { userId: 42 };
const TARGET = { workspaceId: 5, novelId: 9 };
const SHA = "c".repeat(64);

// Parsed-argument shapes (what the handlers receive from the dispatch table:
// schema defaults are already filled in).
const STANDARDS: StoryStandardsSetArgs["document"] = { language: "ไทย", terminology: [], rules: [] };
const CHARACTER: StoryDataUpsertArgs["entry"] = {
  kind: "character",
  entryKey: "hero",
  name: "วีรบุรุษ",
  status: "active",
  attributes: { aliases: [], attributes: {} },
};

const HEADER: PluginChapterHeader = {
  packId: 7,
  chapterId: 41,
  draftId: 900,
  version: 3,
  draftSha256: "a".repeat(64),
  sourceTabId: "tab-1",
  tabOrder: 1,
  title: "บทที่ 1",
  chapterNumber: "1",
  chapterTitle: "บทที่ 1",
  structuralSha256: "b".repeat(64),
  paragraphCount: 2,
  characterCount: 7,
};

function paragraph(paragraphOrder: number, text: string): PluginChapterParagraph {
  return { paragraphKey: `key-${paragraphOrder}`, paragraphFingerprint: `fp-${paragraphOrder}`, paragraphOrder, text };
}

function cursorFor(value: { d: number; o: number; c: number }): string {
  return Buffer.from(JSON.stringify({ v: 1, ...value }), "utf8").toString("base64url");
}

/** Every dependency is a spy with a successful default; `overrides` replace single ones. */
function fakeDeps(overrides: Partial<IntelligenceToolDeps> = {}): IntelligenceToolDeps {
  const issue = {
    issueId: 31,
    category: "continuity",
    severity: "error",
    title: "แผลสลับข้าง",
    detail: "บทที่ 12 ซ้าย บทที่ 14 ขวา",
    evidence: "แผลบนแก้มขวา",
    standardRuleId: null,
    checkerFindingKey: null,
    dedupeKey: "continuity:ch12:scar",
    status: "open",
    statusNote: null,
    anchor: { packId: 7, sourceTabId: "tab-1", chapterNumber: "12", paragraphKey: null, paragraphFingerprint: null },
    version: 1,
    createdByUserId: 42,
    updatedByUserId: 42,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
  const entry = {
    entryId: 11,
    kind: "character",
    entryKey: "hero",
    name: "วีรบุรุษ",
    summary: "ผู้วิเศษ",
    sortOrder: null,
    status: "active",
    sourceChapterNumber: "1",
    attributes: { aliases: ["ฮีโร่"], attributes: {} },
    version: 1,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
  return {
    findVisibleWorkspace: vi.fn(async () => ({
      workspaceId: 5,
      name: "WS",
      ownerUserId: 42,
      viewerRole: "owner" as const,
    })),
    findWorkspaceNovel: vi.fn(async () => ({ id: 9, title: "นิยาย" })),
    findWorkspacePack: vi.fn(async () => ({
      packId: 7,
      workspaceNovelId: 9,
      novelId: 9,
      itemKey: "pack-1",
      episodeNumber: "001-030",
      episodeTitle: null,
      price: null,
      isFree: null,
      stage: null,
    })),
    findChapterHeader: vi.fn(async () => HEADER),
    listChapterParagraphRows: vi.fn(async () => [paragraph(1, "สวัสดี"), paragraph(2, "ลาก่อน")]),
    getStoryStandards: vi.fn(async () => ({
      version: 2,
      document: { language: "ไทย", pointOfView: "บุคคลที่สาม" },
      updatedAt: "2026-12-09T00:00:00.000Z",
      contentJson: "{\"language\":\"ไทย\"}",
      workspaceNovelId: 9,
    })),
    setStoryStandards: vi.fn(async () => ({ version: 3, unchanged: false })),
    getNovelMemory: vi.fn(async () => ({
      version: 4,
      document: { entries: [{ key: "synopsis", content: "เรื่องย่อ" }] },
      updatedAt: "2026-12-09T00:00:00.000Z",
    })),
    updateNovelMemory: vi.fn(async () => ({
      version: 5,
      unchanged: false,
      entries: [{ key: "synopsis", characters: 6 }],
      document: { entries: [{ key: "synopsis", content: "เรื่องย่อใหม่" }] },
    })),
    listStoryEntries: vi.fn(async () => ({
      workspaceId: 5,
      novelId: 9,
      kind: "character",
      status: "active",
      total: 1,
      entries: [entry],
      page: { limit: 50, returned: 1, nextCursor: null },
    })),
    upsertStoryEntry: vi.fn(async () => ({ created: true, entry })),
    listReviewIssues: vi.fn(async () => ({
      workspaceId: 5,
      novelId: 9,
      status: "outstanding",
      packId: null,
      total: 1,
      issues: [{ ...issue, payloadSha256: SHA, idempotencyKey: "review-00000001", workspaceNovelId: 9 }],
      page: { limit: 50, returned: 1, nextCursor: null },
    })),
    logReviewIssue: vi.fn(async () => ({
      replayed: false,
      duplicate: false,
      issue: { ...issue, payloadSha256: SHA, idempotencyKey: "review-00000001" },
    })),
    updateReviewIssue: vi.fn(async () => ({ issue: { ...issue, status: "fixed", version: 2 } })),
    getReviewCheckpoint: vi.fn(async () => ({
      workspaceId: 5,
      novelId: 9,
      checkpointKey: "default",
      version: 1,
      cursor: { packId: 7, chapterNumber: "12" },
      notes: "อ่านถึงบท 12",
      updatedAt: "2026-12-09T00:00:00.000Z",
      updatedByUserId: 42,
    })),
    setReviewCheckpoint: vi.fn(async () => ({ checkpointKey: "default", version: 2, unchanged: false })),
    scanContinuity: vi.fn(async () => ({ scope: "novel", findings: [], summary: { findingCount: 0 } })),
    ...overrides,
  };
}

const SERVICE_NAMES = [
  "getStoryStandards",
  "setStoryStandards",
  "getNovelMemory",
  "updateNovelMemory",
  "listStoryEntries",
  "upsertStoryEntry",
  "listReviewIssues",
  "logReviewIssue",
  "updateReviewIssue",
  "getReviewCheckpoint",
  "setReviewCheckpoint",
  "scanContinuity",
] as const satisfies readonly (keyof IntelligenceToolDeps)[];

/** One call per novel-addressed tool, with valid arguments. */
const NOVEL_CALLS: Array<[string, (deps: IntelligenceToolDeps) => Promise<EditorialToolStatus<unknown>>]> = [
  ["story_standards.get", deps => handleStoryStandardsGet(PRINCIPAL, TARGET, deps)],
  ["story_standards.set", deps => handleStoryStandardsSet(PRINCIPAL, { ...TARGET, document: STANDARDS, expectedVersion: 2 }, deps)],
  ["novel_memory.get", deps => handleNovelMemoryGet(PRINCIPAL, TARGET, deps)],
  [
    "novel_memory.set",
    deps => handleNovelMemorySet(PRINCIPAL, { ...TARGET, upsert: [{ key: "synopsis", content: "เรื่องย่อ" }] }, deps),
  ],
  ["story_data.list", deps => handleStoryDataList(PRINCIPAL, TARGET, deps)],
  ["story_data.upsert", deps => handleStoryDataUpsert(PRINCIPAL, { ...TARGET, entry: CHARACTER }, deps)],
  ["issue.list", deps => handleIssueList(PRINCIPAL, TARGET, deps)],
  [
    "issue.log",
    deps =>
      handleIssueLog(PRINCIPAL, { ...TARGET, idempotencyKey: "review-00000001", issue: {
        category: "continuity", severity: "error", title: "แผลสลับข้าง", detail: "ซ้ายกลายเป็นขวา",
      } }, deps),
  ],
  [
    "issue.update",
    deps => handleIssueUpdate(PRINCIPAL, { ...TARGET, issueId: 31, expectedVersion: 1, status: "fixed" }, deps),
  ],
  ["review_checkpoint.get", deps => handleReviewCheckpointGet(PRINCIPAL, TARGET, deps)],
  [
    "review_checkpoint.set",
    deps => handleReviewCheckpointSet(PRINCIPAL, { ...TARGET, cursor: { chapterNumber: "12" } }, deps),
  ],
  ["continuity.scan (novelId)", deps => handleContinuityScan(PRINCIPAL, { workspaceId: 5, novelId: 9 }, deps)],
  ["continuity.scan (packId)", deps => handleContinuityScan(PRINCIPAL, { workspaceId: 5, packId: 7 }, deps)],
];

function mockOf(deps: IntelligenceToolDeps, name: keyof IntelligenceToolDeps): Mock {
  return deps[name] as unknown as Mock;
}

function serviceCalls(deps: IntelligenceToolDeps, names: readonly (keyof IntelligenceToolDeps)[] = SERVICE_NAMES): number {
  return names.reduce((total, name) => total + mockOf(deps, name).mock.calls.length, 0);
}

describe("001E handlers - tenant lineage first (the 001C boundary)", () => {
  it("proves the lineage of a visible workspace and its bound novel", async () => {
    const deps = fakeDeps();
    await expect(proveNovelLineage(PRINCIPAL, TARGET, deps)).resolves.toBe(true);
    expect(deps.findVisibleWorkspace).toHaveBeenCalledWith(5, 42);
    expect(deps.findWorkspaceNovel).toHaveBeenCalledWith(5, 9, 42);
  });

  it("answers NOT_FOUND for an invisible workspace and touches no loader behind it", async () => {
    for (const [name, call] of NOVEL_CALLS) {
      const deps = fakeDeps({ findVisibleWorkspace: vi.fn(async () => null) });
      const before = vi.mocked(deps.findVisibleWorkspace).mock.calls.length;
      expect(await call(deps), name).toEqual({ status: "not_found" });
      // The workspace miss stops the chain: not even the novel lookup runs.
      expect(vi.mocked(deps.findVisibleWorkspace).mock.calls.length, name).toBe(before + 1);
      expect(vi.mocked(deps.findWorkspaceNovel), name).not.toHaveBeenCalled();
      expect(serviceCalls(deps), name).toBe(0);
    }
  });

  it("answers NOT_FOUND for a novel that is not bound to that workspace (foreign, paused, unknown)", async () => {
    for (const [name, call] of NOVEL_CALLS) {
      const deps = fakeDeps({ findWorkspaceNovel: vi.fn(async () => null) });
      expect(await call(deps), name).toEqual({ status: "not_found" });
      expect(serviceCalls(deps), name).toBe(0);
    }
  });

  it("answers NOT_FOUND for a pack that is not in the visible workspace, without scanning", async () => {
    const deps = fakeDeps({ findWorkspacePack: vi.fn(async () => null) });
    expect(await handleContinuityScan(PRINCIPAL, { workspaceId: 5, packId: 7 }, deps)).toEqual({ status: "not_found" });
    expect(deps.findWorkspacePack).toHaveBeenCalledWith(5, 7, 42);
    expect(serviceCalls(deps)).toBe(0);
  });

  it("resolves a pack-scoped scan to the pack's OWN novel (never a client-supplied novelId)", async () => {
    const deps = fakeDeps();
    await handleContinuityScan(PRINCIPAL, { workspaceId: 5, packId: 7 }, deps);
    expect(deps.scanContinuity).toHaveBeenCalledWith({ workspaceId: 5, novelId: 9, actorUserId: 42, packId: 7 });
  });
});

describe("001E handlers - the actor is the principal", () => {
  it("every service call carries actorUserId = principal.userId and no client-chosen access policy", async () => {
    for (const [name, call] of NOVEL_CALLS) {
      const deps = fakeDeps();
      expect((await call(deps)).status, name).toBe("ok");
      for (const service of SERVICE_NAMES) {
        for (const callArgs of mockOf(deps, service).mock.calls) {
          expect(callArgs[0], `${name} -> ${service}`).toMatchObject({ actorUserId: 42, workspaceId: 5, novelId: 9 });
          expect(callArgs[0], `${name} -> ${service}`).not.toHaveProperty("accessPolicy");
        }
      }
    }
  });
});

describe("chapter.read", () => {
  const args = { workspaceId: 5, chapterId: 41 };

  it("reads the chapter header as the tenant proof and pins the page to its draft", async () => {
    const deps = fakeDeps();
    const result = await handleChapterRead(PRINCIPAL, { ...args, limit: 10, maxChars: 5000 }, deps);
    expect(deps.findChapterHeader).toHaveBeenCalledWith(5, 41, 42);
    // One extra row tells the assembler whether another page exists.
    expect(deps.listChapterParagraphRows).toHaveBeenCalledWith({
      workspaceId: 5,
      chapterId: 41,
      userId: 42,
      draftId: 900,
      afterParagraphOrder: 0,
      limit: 11,
    });
    expect(result).toMatchObject({
      status: "ok",
      value: { chapterId: 41, draftId: 900, version: 3, page: { limit: 10, maxChars: 5000, hasMore: false } },
    });
  });

  it("a foreign or unknown chapter is NOT_FOUND and no paragraph is read", async () => {
    const deps = fakeDeps({ findChapterHeader: vi.fn(async () => null) });
    expect(await handleChapterRead(PRINCIPAL, args, deps)).toEqual({ status: "not_found" });
    expect(deps.listChapterParagraphRows).not.toHaveBeenCalled();
  });

  it("a cursor this server did not issue is invalid, and no paragraph is read", async () => {
    const deps = fakeDeps();
    expect(await handleChapterRead(PRINCIPAL, { ...args, cursor: "bm90LWEtY3Vyc29y" }, deps)).toMatchObject({
      status: "invalid",
    });
    expect(deps.listChapterParagraphRows).not.toHaveBeenCalled();
  });

  it("Draft Conflict: a cursor issued for another draft version is DRAFT_CONFLICT (never mixes versions)", async () => {
    const deps = fakeDeps();
    expect(await handleChapterRead(PRINCIPAL, { ...args, cursor: cursorFor({ d: 899, o: 2, c: 0 }) }, deps)).toEqual({
      status: "conflict",
      code: "DRAFT_CONFLICT",
    });
    expect(deps.listChapterParagraphRows).not.toHaveBeenCalled();
  });

  it("Draft Conflict: a pack re-drafted between the header lookup and the page read is DRAFT_CONFLICT, not an empty chapter", async () => {
    // The page query only serves the LATEST draft, so it returns nothing for the
    // draft the header named a moment ago.
    let lookups = 0;
    const deps = fakeDeps({
      findChapterHeader: vi.fn(async () => (++lookups === 1 ? HEADER : { ...HEADER, draftId: 901, version: 4 })),
      listChapterParagraphRows: vi.fn(async () => []),
    });
    expect(await handleChapterRead(PRINCIPAL, args, deps)).toEqual({ status: "conflict", code: "DRAFT_CONFLICT" });
  });

  it("a chapter that disappears between the two reads is NOT_FOUND", async () => {
    let lookups = 0;
    const deps = fakeDeps({
      findChapterHeader: vi.fn(async () => (++lookups === 1 ? HEADER : null)),
      listChapterParagraphRows: vi.fn(async () => []),
    });
    expect(await handleChapterRead(PRINCIPAL, args, deps)).toEqual({ status: "not_found" });
  });

  it("a cursor past the last paragraph is an empty last page (same draft re-proved)", async () => {
    const deps = fakeDeps({ listChapterParagraphRows: vi.fn(async () => []) });
    const result = await handleChapterRead(PRINCIPAL, { ...args, cursor: cursorFor({ d: 900, o: 99, c: 0 }) }, deps);
    expect(result).toMatchObject({ status: "ok", value: { paragraphs: [], page: { hasMore: false, nextCursor: null } } });
  });

  it("a forged split cursor (offset past the paragraph's end) is invalid - never shown as empty text", async () => {
    const deps = fakeDeps({ listChapterParagraphRows: vi.fn(async () => [paragraph(1, "สวัสดี")]) });
    const result = await handleChapterRead(PRINCIPAL, { ...args, cursor: cursorFor({ d: 900, o: 1, c: 500 }) }, deps);
    expect(result).toMatchObject({ status: "invalid" });
  });
});

describe("001E handlers - service failures map by error CODE only", () => {
  const CASES: Array<[string, unknown, EditorialToolStatus<never>]> = [
    ["a compare-and-swap miss", { code: "STORY_DOCUMENT_CONFLICT" }, { status: "conflict", code: "STORY_DOCUMENT_CONFLICT" }],
    ["an entry version miss", { code: "STORY_ENTRY_CONFLICT" }, { status: "conflict", code: "STORY_ENTRY_CONFLICT" }],
    ["an idempotency key reuse", { code: "ISSUE_CONFLICT" }, { status: "conflict", code: "ISSUE_CONFLICT" }],
    ["a checkpoint version miss", { code: "CHECKPOINT_CONFLICT" }, { status: "conflict", code: "CHECKPOINT_CONFLICT" }],
    ["another novel's issue", { code: "ISSUE_NOT_FOUND" }, { status: "not_found" }],
    ["a pack of another novel", { code: "PACK_NOT_FOUND" }, { status: "not_found" }],
    ["an over-limit memory", { code: "STORY_MEMORY_LIMIT" }, { status: "invalid", message: "The edit payload was rejected by the editorial service." }],
    ["an over-limit story data set", { code: "STORY_ENTRY_LIMIT" }, { status: "invalid", message: "The edit payload was rejected by the editorial service." }],
    ["a member below the tool policy", { code: "EDIT_FORBIDDEN" }, { status: "denied", reason: "EDIT_FORBIDDEN" }],
    ["an unexpected failure", new Error("ER_BAD_FIELD_ERROR: select secret from users"), { status: "server_error" }],
  ];

  it("a failing read maps to the typed status and never carries the service message", async () => {
    for (const [name, error, expected] of CASES) {
      const deps = fakeDeps({ getStoryStandards: vi.fn(async () => Promise.reject(error)) });
      const status = await handleStoryStandardsGet(PRINCIPAL, TARGET, deps);
      expect(status, name).toEqual(expected);
      expect(JSON.stringify(status), name).not.toContain("secret");
    }
  });

  it("a failing write maps the same way", async () => {
    for (const [name, error, expected] of CASES) {
      const deps = fakeDeps({ logReviewIssue: vi.fn(async () => Promise.reject(error)) });
      expect(
        await handleIssueLog(PRINCIPAL, {
          ...TARGET,
          idempotencyKey: "review-00000001",
          issue: { category: "plot", severity: "warning", title: "จังหวะช้า", detail: "สามบทติด" },
        }, deps),
        name
      ).toEqual(expected);
    }
  });

  it("a failing chapter page read is sanitized too", async () => {
    const deps = fakeDeps({ listChapterParagraphRows: vi.fn(async () => { throw new Error("socket hang up"); }) });
    expect(await handleChapterRead(PRINCIPAL, { workspaceId: 5, chapterId: 41 }, deps)).toEqual({ status: "server_error" });
  });
});

describe("001E handlers - results are an explicit projection", () => {
  it("novel_memory.set returns the key index only - never the memory text", async () => {
    const deps = fakeDeps();
    const status = await handleNovelMemorySet(PRINCIPAL, { ...TARGET, upsert: [{ key: "synopsis", content: "เรื่องย่อ" }] }, deps);
    expect(status).toEqual({
      status: "ok",
      value: { workspaceId: 5, novelId: 9, version: 5, unchanged: false, entries: [{ key: "synopsis", characters: 6 }] },
    });
  });

  it("issues never carry storage fields (payload hash, idempotency key, binding id)", async () => {
    const deps = fakeDeps();
    const listed = await handleIssueList(PRINCIPAL, TARGET, deps);
    const logged = await handleIssueLog(PRINCIPAL, {
      ...TARGET,
      idempotencyKey: "review-00000001",
      issue: { category: "plot", severity: "warning", title: "จังหวะช้า", detail: "สามบทติด" },
    }, deps);
    const serialized = JSON.stringify([listed, logged]);
    expect(serialized).not.toContain(SHA);
    expect(serialized).not.toContain("review-00000001");
    expect(serialized).not.toContain("payloadSha256");
    expect(serialized).not.toContain("idempotencyKey");
    expect(serialized).not.toContain("workspaceNovelId");
    expect(listed).toMatchObject({ status: "ok", value: { issues: [{ issueId: 31, anchor: { packId: 7, sourceTabId: "tab-1", chapterNumber: "12" } }] } });
    expect(logged).toMatchObject({
      status: "ok",
      value: { replayed: false, duplicate: false, issue: { issueId: 31, status: "open", version: 1 } },
    });
  });

  it("story standards come back without the stored JSON column", async () => {
    const deps = fakeDeps();
    const status = await handleStoryStandardsGet(PRINCIPAL, TARGET, deps);
    expect(status).toEqual({
      status: "ok",
      value: {
        workspaceId: 5,
        novelId: 9,
        version: 2,
        document: { language: "ไทย", pointOfView: "บุคคลที่สาม" },
        updatedAt: "2026-12-09T00:00:00.000Z",
      },
    });
  });

  it("novel_memory.get returns the entries, story data returns the typed entry", async () => {
    const deps = fakeDeps();
    expect(await handleNovelMemoryGet(PRINCIPAL, TARGET, deps)).toMatchObject({
      status: "ok",
      value: { version: 4, entries: [{ key: "synopsis", content: "เรื่องย่อ" }] },
    });
    expect(await handleStoryDataUpsert(PRINCIPAL, { ...TARGET, entry: CHARACTER }, deps)).toMatchObject({
      status: "ok",
      value: { created: true, entry: { entryId: 11, kind: "character", entryKey: "hero", name: "วีรบุรุษ", version: 1 } },
    });
  });

  it("a checkpoint that was never saved reads as version null with an empty cursor", async () => {
    const deps = fakeDeps({
      getReviewCheckpoint: vi.fn(async () => ({ checkpointKey: "default", version: null, cursor: null, notes: null, updatedAt: null })),
    });
    expect(await handleReviewCheckpointGet(PRINCIPAL, TARGET, deps)).toEqual({
      status: "ok",
      value: { workspaceId: 5, novelId: 9, checkpointKey: "default", version: null, cursor: null, notes: null, updatedAt: null },
    });
  });
});

// ---------------------------------------------------------------------------
// protocol dispatch with every dependency faked
// ---------------------------------------------------------------------------

function dispatchDeps(intelligence: IntelligenceToolDeps, audit = new InMemoryPluginAuditSink()): McpDispatchDependencies {
  const unused = vi.fn(async () => {
    throw new Error("a 001B-001D tool must not be reachable from these tests");
  });
  return {
    auditSink: audit,
    now: () => new Date("2026-12-09T00:00:00.000Z"),
    loadUserDisplay: unused,
    workspaceTools: new Proxy({}, { get: () => unused }) as never,
    editorialTools: new Proxy({}, { get: () => unused }) as never,
    intelligenceTools: intelligence,
    catalogTools: new Proxy({}, { get: () => unused }) as never,
    catalogDraftTools: new Proxy({}, { get: () => unused }) as never,
    workspaceBindingTools: new Proxy({}, { get: () => unused }) as never,
  };
}

const principal = (scopes: string[]) => ({
  userId: 42,
  clientId: "client-1",
  authorizationId: 1,
  scopes,
  tokenId: "d".repeat(64),
  authenticated: true as const,
});

async function call(name: string, args: unknown, scopes: string[], intelligence: IntelligenceToolDeps, audit = new InMemoryPluginAuditSink()) {
  return await dispatchPluginMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    principal(scopes),
    scopes as never,
    dispatchDeps(intelligence, audit)
  );
}

function resultOf(outcome: McpDispatchOutcome) {
  if (outcome.kind !== "response") throw new Error("expected a JSON-RPC response");
  const body = outcome.body as {
    result?: { structuredContent: unknown; isError: boolean; _meta?: Record<string, unknown> };
    error?: { code: number; message: string; data?: unknown };
  };
  return { result: body.result, error: body.error };
}

describe("001E tools over the MCP protocol (deps faked)", () => {
  it("tools/list advertises 41 tools - the 13 original ones keep their names, the 13 intelligence tools, the 7 catalog reads, the 5 catalog draft writes and the 3 workspace binding tools follow", async () => {
    const outcome = await dispatchPluginMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      principal(["identity:read"]),
      ["identity:read"] as never,
      dispatchDeps(fakeDeps())
    );
    const tools = (resultOf(outcome).result as unknown as { tools: Array<{ name: string }> }).tools;
    expect(tools).toHaveLength(41);
    for (const name of ["workspace.list", "chapter.get", "draft.edit", "checker.run", "identity.whoami"]) {
      expect(tools.map(tool => tool.name), name).toContain(name);
    }
  });

  it("a 001E call with its own scope succeeds, is audited as allowed, and the audit never holds the arguments", async () => {
    const audit = new InMemoryPluginAuditSink();
    const outcome = await call("story_standards.get", { workspaceId: 5, novelId: 9 }, ["identity:read", "story:read"], fakeDeps(), audit);
    expect(resultOf(outcome)).toMatchObject({ result: { isError: false, structuredContent: { novelId: 9, version: 2 } } });
    expect(audit.records.map(record => [record.eventType, record.actorUserId])).toEqual([["mcp_tool_allowed", 42]]);
    for (const record of audit.records) expect(record.safeMetadata).not.toContain("pointOfView");
  });

  it("a 001E write held with only its read scope is denied before the service runs, naming its own registry scope", async () => {
    for (const [name, args] of [
      ["story_standards.set", { workspaceId: 5, novelId: 9, document: { language: "ไทย" } }],
      ["novel_memory.set", { workspaceId: 5, novelId: 9, upsert: [{ key: "a", content: "b" }] }],
      ["story_data.upsert", { workspaceId: 5, novelId: 9, entry: { kind: "location", entryKey: "city", name: "เมือง" } }],
      ["issue.log", { workspaceId: 5, novelId: 9, idempotencyKey: "review-00000001", issue: { category: "plot", severity: "info", title: "t", detail: "d" } }],
      ["issue.update", { workspaceId: 5, novelId: 9, issueId: 31, expectedVersion: 1, status: "fixed" }],
      ["review_checkpoint.set", { workspaceId: 5, novelId: 9, cursor: {} }],
    ] as const) {
      const deps = fakeDeps();
      const outcome = await call(name, args, ["identity:read", "story:read", "review:read"], deps);
      // R4A: in-band, as a failed tool result whose challenge names exactly
      // the scope the registry puts behind this tool.
      const requiredScope = PLUGIN_CAPABILITIES[name].requiredScope;
      expect(resultOf(outcome).result, name).toMatchObject({
        isError: true,
        structuredContent: { code: "INSUFFICIENT_SCOPE", requiredScope },
        _meta: {
          "mcp/www_authenticate": [
            `'Bearer error="insufficient_scope", scope="${requiredScope}", error_description="Additional scope ${requiredScope} is required to use this tool"'`,
          ],
        },
      });
      expect(resultOf(outcome).error, name).toBeUndefined();
      expect(serviceCalls(deps), name).toBe(0);
    }
  });

  it("identity:read alone reaches none of the 001E tools", async () => {
    const deps = fakeDeps();
    const outcome = await call("issue.list", { workspaceId: 5, novelId: 9 }, ["identity:read"], deps);
    expect(resultOf(outcome).result).toMatchObject({
      isError: true,
      structuredContent: { code: "INSUFFICIENT_SCOPE", requiredScope: PLUGIN_CAPABILITIES["issue.list"].requiredScope },
    });
    expect(resultOf(outcome).error).toBeUndefined();
    expect(serviceCalls(deps)).toBe(0);
    expect(deps.findVisibleWorkspace).not.toHaveBeenCalled();
  });

  it("an out-of-tenant call answers the fixed in-band NOT_FOUND and is audited as a tenant miss", async () => {
    const audit = new InMemoryPluginAuditSink();
    const deps = fakeDeps({ findVisibleWorkspace: vi.fn(async () => null) });
    const outcome = await call("novel_memory.get", { workspaceId: 5, novelId: 9 }, ["identity:read", "story:read"], deps, audit);
    expect(resultOf(outcome)).toEqual({ result: { content: [{ type: "text", text: "NOT_FOUND" }], structuredContent: null, isError: true } });
    expect(audit.records.map(record => [record.eventType, record.safeMetadata])).toEqual([
      ["mcp_tool_denied", JSON.stringify({ capability: "novel_memory.get", reason: "TENANT_NOT_FOUND" })],
    ]);
  });

  it("a conflict is in-band with its code; a server failure is a sanitized protocol error", async () => {
    const conflict = await call(
      "story_standards.set",
      { workspaceId: 5, novelId: 9, document: { language: "ไทย" }, expectedVersion: 1 },
      ["identity:read", "story:write"],
      fakeDeps({ setStoryStandards: vi.fn(async () => Promise.reject({ code: "STORY_DOCUMENT_CONFLICT" })) })
    );
    expect(resultOf(conflict)).toEqual({
      result: { content: [{ type: "text", text: "CONFLICT" }], structuredContent: { code: "STORY_DOCUMENT_CONFLICT" }, isError: true },
    });

    const broken = await call(
      "story_standards.get",
      { workspaceId: 5, novelId: 9 },
      ["identity:read", "story:read"],
      fakeDeps({ getStoryStandards: vi.fn(async () => Promise.reject(new Error("ER_NO_SUCH_TABLE secret"))) })
    );
    expect(resultOf(broken)).toEqual({ error: { code: -32001, message: "The tool call failed server-side." } });
  });

  it("invalid 001E arguments name the failing argument (so an agent can correct the call) - and stop before any loader", async () => {
    const deps = fakeDeps();
    const outcome = await call(
      "issue.update",
      { workspaceId: 5, novelId: 9, issueId: 31, expectedVersion: 1 },
      ["identity:read", "review:write"],
      deps
    );
    const { error } = resultOf(outcome);
    expect(error).toMatchObject({ code: -32602 });
    expect(error!.message).toContain("Tool arguments failed validation.");
    expect(error!.message).toContain("Change the status or the note.");
    expect(deps.findVisibleWorkspace).not.toHaveBeenCalled();
  });

  it("an argument naming an actor is rejected as unknown - actorUserId is never taken from the call", async () => {
    const deps = fakeDeps();
    const outcome = await call(
      "novel_memory.get",
      { workspaceId: 5, novelId: 9, actorUserId: 7, userId: 7, accessPolicy: "workspace_route" },
      ["identity:read", "story:read"],
      deps
    );
    expect(resultOf(outcome)).toMatchObject({ error: { code: -32602 } });
    expect(deps.findVisibleWorkspace).not.toHaveBeenCalled();
  });

  it("the 001B-001D tools keep their fixed validation text", async () => {
    const outcome = await call("chapter.get", { workspaceId: 5 }, ["identity:read", "chapter:read"], fakeDeps());
    expect(resultOf(outcome)).toEqual({ error: { code: -32602, message: "Tool arguments failed validation.", data: undefined } });
  });
});

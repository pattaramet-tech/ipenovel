import path from "node:path";
import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { InMemoryPluginAuditSink } from "../controlPlane";
import { CatalogDraftWriteError } from "../catalogDraftWrite";
import { dispatchPluginMcpRequest, type McpDispatchDependencies } from "./protocol";
import { handleCatalogNovelUpdate, mapCatalogDraftWriteError, type CatalogDraftToolDeps } from "./catalogDraftHandlers";
import { PLUGIN_CATALOG_DRAFT_CONTENT_MAX_CHARS } from "./catalogDraft";

// Unit coverage of the 002C handlers and their dispatch, with every write
// faked. These pin the ORDER of the guarantees around a write - the scope
// gate, then argument validation, then exactly one write with the caller's
// own identity - and that a refusal reaches the model as a code or a fixed
// sentence, never as a database message. What the writes do inside their
// transaction is proven against a real database by
// catalogDraftTools.integration.test.ts.

const unused = vi.fn(async () => {
  throw new Error("a non-002C tool must not be reachable from these tests");
});

function fakeDeps(overrides: Partial<CatalogDraftToolDeps> = {}): CatalogDraftToolDeps {
  const refuse = vi.fn(async () => {
    throw new Error("a write that was not asked for must not run");
  });
  return {
    createDraftNovel: refuse,
    updateDraftNovel: refuse,
    createDraftEpisode: refuse,
    updateDraftEpisode: refuse,
    batchCreateDraftEpisodes: refuse,
    ...overrides,
  };
}

function dispatchDeps(draft: CatalogDraftToolDeps, audit: InMemoryPluginAuditSink): McpDispatchDependencies {
  return {
    auditSink: audit,
    now: () => new Date("2026-12-12T00:00:00.000Z"),
    loadUserDisplay: unused,
    workspaceTools: new Proxy({}, { get: () => unused }) as never,
    editorialTools: new Proxy({}, { get: () => unused }) as never,
    intelligenceTools: new Proxy({}, { get: () => unused }) as never,
    catalogTools: new Proxy({}, { get: () => unused }) as never,
    catalogDraftTools: draft,
    workspaceBindingTools: new Proxy({}, { get: () => unused }) as never,
  };
}

const CALLER = { userId: 42, clientId: "plg_client" };

async function call(name: string, args: unknown, scopes: string[], draft: CatalogDraftToolDeps, audit = new InMemoryPluginAuditSink()) {
  const outcome = await dispatchPluginMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    { ...CALLER, authorizationId: 1, scopes, tokenId: "d".repeat(64), authenticated: true },
    scopes as never,
    dispatchDeps(draft, audit)
  );
  if (outcome.kind !== "response") throw new Error("expected a JSON-RPC response");
  return { body: outcome.body as Record<string, unknown>, audit };
}

type Wire = {
  result?: { content?: Array<{ text?: string }>; structuredContent: unknown; isError: boolean; _meta?: Record<string, unknown> };
  error?: { code?: number; message: string; data?: { reason?: string } };
};

/** How many times a faked write was reached. */
function callsOf(write: unknown): number {
  return (write as unknown as { mock: { calls: unknown[][] } }).mock.calls.length;
}

const KEY = "draft-key-0001";
const REVISION = "a".repeat(64);
const READS = ["identity:read", "catalog:read", "episode:read", "episode_content:read"];

/** Valid arguments and the write each tool must reach. */
const TOOLS: Array<[string, Record<string, unknown>, keyof CatalogDraftToolDeps, "catalog:write" | "episode:write"]> = [
  ["catalog.novel.create_draft", { title: "นิยายใหม่", idempotencyKey: KEY }, "createDraftNovel", "catalog:write"],
  ["catalog.novel.update_draft", { novelId: 9, expectedRevision: REVISION, title: "นิยายใหม่", idempotencyKey: KEY }, "updateDraftNovel", "catalog:write"],
  ["catalog.episode.create_draft", { novelId: 9, episodeNumber: "1", title: "ตอนที่ 1", idempotencyKey: KEY }, "createDraftEpisode", "episode:write"],
  ["catalog.episode.update_draft", { episodeId: 41, expectedRevision: REVISION, title: "ตอนที่ 1", idempotencyKey: KEY }, "updateDraftEpisode", "episode:write"],
  ["catalog.episode.batch_create_drafts", { novelId: 9, episodes: [{ episodeNumber: "1", title: "ตอนที่ 1" }], idempotencyKey: KEY }, "batchCreateDraftEpisodes", "episode:write"],
];

const WRITE_OF = Object.fromEntries(TOOLS.map(([name, , write]) => [name, write])) as Record<string, keyof CatalogDraftToolDeps>;
const SCOPE_OF = Object.fromEntries(TOOLS.map(([name, , , scope]) => [name, scope])) as Record<string, string>;

describe("002C tools over the MCP protocol (writes faked)", () => {
  it("a link holding every READ scope is refused each write with the challenge of its own write scope, and no write runs", async () => {
    for (const [name, args] of TOOLS) {
      const deps = fakeDeps();
      const { body, audit } = await call(name, args, READS, deps);
      const wire = body as Wire;
      expect(wire.error, name).toBeUndefined();
      expect(wire.result?.isError, name).toBe(true);
      expect(wire.result?.structuredContent, name).toEqual({ code: "INSUFFICIENT_SCOPE", requiredScope: SCOPE_OF[name] });
      const challenge = String((wire.result?._meta?.["mcp/www_authenticate"] as unknown[] | undefined)?.[0] ?? "");
      expect(challenge, name).toContain(`scope="${SCOPE_OF[name]}"`);
      expect(challenge, name).toContain('error="insufficient_scope"');
      expect(callsOf(deps[WRITE_OF[name]]), name).toBe(0);
      expect(audit.records.map(record => record.eventType), name).toEqual(["mcp_tool_denied"]);
      expect(audit.records[0].safeMetadata, name).toBe(JSON.stringify({ capability: name, reason: "INSUFFICIENT_SCOPE" }));
    }
  });

  it("the two write scopes do not stand in for each other", async () => {
    for (const [name, args, , scope] of TOOLS) {
      const other = scope === "catalog:write" ? "episode:write" : "catalog:write";
      const deps = fakeDeps();
      const { body } = await call(name, args, ["identity:read", other], deps);
      expect((body as Wire).result?.structuredContent, name).toEqual({ code: "INSUFFICIENT_SCOPE", requiredScope: scope });
      expect(callsOf(deps[WRITE_OF[name]]), name).toBe(0);
    }
  });

  it("a valid call reaches exactly its own write, with the parsed arguments and the caller's own identity, and answers with what it returned", async () => {
    for (const [name, args, write, scope] of TOOLS) {
      const answer = { novelId: 9, revision: REVISION, replayed: false };
      const deps = fakeDeps({ [write]: vi.fn(async () => answer) });
      const { body, audit } = await call(name, args, ["identity:read", scope], deps);
      const wire = body as Wire;
      expect(wire.error, name).toBeUndefined();
      expect(wire.result?.isError, name).toBe(false);
      expect(wire.result?.structuredContent, name).toEqual(answer);
      expect(deps[write], name).toHaveBeenCalledTimes(1);
      // The identity comes from the token, never from the arguments.
      expect(deps[write], name).toHaveBeenCalledWith(CALLER, expect.objectContaining({ idempotencyKey: KEY }));
      for (const other of Object.keys(deps)) {
        if (other !== write) expect(deps[other as keyof CatalogDraftToolDeps], `${name}: ${other}`).not.toHaveBeenCalled();
      }
      expect(audit.records.map(record => [record.eventType, record.actorUserId, record.clientId]), name).toEqual([
        ["mcp_tool_allowed", 42, "plg_client"],
      ]);
      // The audit says which tool was allowed - never what was written.
      expect(audit.records[0].safeMetadata, name).toBe(JSON.stringify({ capability: name, reason: "ALLOW" }));
    }
  });

  it("arguments are validated before any write is reached: publication state, an actor, a malformed revision or oversized text never reach the write", async () => {
    const refused: Array<[string, unknown, string]> = [
      ["catalog.episode.create_draft", { novelId: 9, episodeNumber: "1", title: "a", isPublished: true, idempotencyKey: KEY }, "isPublished"],
      ["catalog.episode.update_draft", { episodeId: 41, expectedRevision: REVISION, authorUserId: 7, idempotencyKey: KEY }, "authorUserId"],
      ["catalog.novel.update_draft", { novelId: 9, expectedRevision: "not-a-revision", title: "a", idempotencyKey: KEY }, "expectedRevision"],
      ["catalog.novel.create_draft", { title: "a", idempotencyKey: "short" }, "idempotencyKey"],
      ["catalog.episode.create_draft", { novelId: 9, episodeNumber: "1", title: "a", content: "x".repeat(PLUGIN_CATALOG_DRAFT_CONTENT_MAX_CHARS + 1), idempotencyKey: KEY }, "content"],
      ["catalog.episode.batch_create_drafts", { novelId: 9, episodes: [], idempotencyKey: KEY }, "episodes"],
    ];
    for (const [name, args, path] of refused) {
      const deps = fakeDeps();
      const { body, audit } = await call(name, args, ["identity:read", "catalog:write", "episode:write"], deps);
      const wire = body as Wire;
      expect(wire.result, name).toBeUndefined();
      expect(wire.error?.code, name).toBe(-32602);
      expect(wire.error?.message, name).toContain(path);
      for (const write of Object.keys(deps)) expect(deps[write as keyof CatalogDraftToolDeps], `${name}: ${write}`).not.toHaveBeenCalled();
      // A malformed call is neither an allowed nor a denied write.
      expect(audit.records, name).toEqual([]);
    }
  });

  it("a title that is only whitespace is not a title", async () => {
    const deps = fakeDeps();
    const { body } = await call("catalog.novel.create_draft", { title: "   ", idempotencyKey: KEY }, ["identity:read", "catalog:write"], deps);
    expect((body as Wire).error?.code).toBe(-32602);
    expect(deps.createDraftNovel).not.toHaveBeenCalled();
  });
});

describe("002C refusals reach the model by code only", () => {
  const update = { novelId: 9, expectedRevision: REVISION, title: "a", idempotencyKey: KEY };
  const SCOPES = ["identity:read", "catalog:write"];

  it("every conflict is an in-band failure carrying its code - recoverable by reading the row again, never a leaked message", async () => {
    for (const code of [
      "REVISION_CONFLICT",
      "NOVEL_NOT_DRAFT",
      "EPISODE_NOT_DRAFT",
      "IDEMPOTENCY_CONFLICT",
      "EPISODE_NUMBER_CONFLICT",
      "EPISODE_PURCHASED",
      "EPISODE_ENTITLED",
      "EPISODE_PACKAGE",
      "EPISODE_LEGACY_FILE",
      "EPISODE_IN_EDITORIAL_FLOW",
    ]) {
      const deps = fakeDeps({
        updateDraftNovel: vi.fn(async () => {
          throw new CatalogDraftWriteError(code as never, "private detail that must not travel");
        }),
      });
      const { body, audit } = await call("catalog.novel.update_draft", update, SCOPES, deps);
      const wire = body as Wire;
      expect(wire.error, code).toBeUndefined();
      expect(wire.result?.isError, code).toBe(true);
      expect(wire.result?.structuredContent, code).toEqual({ code });
      expect(wire.result?.content?.[0]?.text, code).toBe("CONFLICT");
      expect(JSON.stringify(body), code).not.toContain("private detail");
      // R1: a refused write is recorded as a deny that names the tool and the code - nothing else.
      expect(audit.records.map(record => [record.eventType, record.actorUserId, record.clientId, record.safeMetadata]), code).toEqual([
        ["mcp_tool_denied", 42, "plg_client", JSON.stringify({ capability: "catalog.novel.update_draft", reason: code })],
      ]);
    }
  });

  it("every draft write records its refusals the same way", async () => {
    for (const [name, args, write] of TOOLS) {
      for (const [error, reason] of [
        [new CatalogDraftWriteError("NOVEL_NOT_DRAFT", "private"), "NOVEL_NOT_DRAFT"],
        [new CatalogDraftWriteError("CATALOG_FORBIDDEN"), "CATALOG_FORBIDDEN"],
        [new Error("ER_LOCK_DEADLOCK: private driver text"), "SERVER_ERROR"],
      ] as const) {
        const deps = fakeDeps({ [write]: vi.fn(async () => Promise.reject(error)) });
        const { audit } = await call(name, args, ["identity:read", SCOPE_OF[name]!], deps);
        expect(audit.records.map(record => JSON.parse(record.safeMetadata)), name).toEqual([{ capability: name, reason }]);
        expect(audit.records[0]?.eventType).toBe("mcp_tool_denied");
        expect(audit.records[0]?.correlationId.startsWith("plg-")).toBe(true);
        expect(JSON.stringify(audit.records), name).not.toContain("private");
      }
    }
  });

  it("a code that is not one of the fixed tokens never reaches the audit trail as itself", async () => {
    const deps = fakeDeps({
      updateDraftNovel: vi.fn(async () => {
        throw new CatalogDraftWriteError("private detail 42" as never, "private detail 42");
      }),
    });
    const { audit } = await call("catalog.novel.update_draft", update, SCOPES, deps);
    expect(audit.records.map(record => record.safeMetadata)).toEqual([
      JSON.stringify({ capability: "catalog.novel.update_draft", reason: "UNCLASSIFIED" }),
    ]);
  });

  it("an invalid write names its fixed sentence, as an invalid-params error, and is not audited", async () => {
    const deps = fakeDeps({
      updateDraftNovel: vi.fn(async () => {
        throw new CatalogDraftWriteError("INVALID", "Name at least one field to change.");
      }),
    });
    const { body, audit } = await call("catalog.novel.update_draft", update, SCOPES, deps);
    const wire = body as Wire;
    expect(wire.error?.code).toBe(-32602);
    expect(wire.error?.message).toBe("Name at least one field to change.");
    expect(wire.result).toBeUndefined();
    // Refused before any transaction: a client error, not a decision about stored content.
    expect(audit.records).toEqual([]);
  });

  it("no access to the novel is a protocol denial, with or without the write module's own error type", async () => {
    for (const error of [new CatalogDraftWriteError("CATALOG_FORBIDDEN"), { code: "FORBIDDEN", message: "Catalog access is no longer valid" }]) {
      const deps = fakeDeps({
        updateDraftNovel: vi.fn(async () => {
          throw error;
        }),
      });
      const { body, audit } = await call("catalog.novel.update_draft", update, SCOPES, deps);
      const wire = body as Wire;
      expect(wire.error?.code).toBe(-32000);
      expect(wire.error?.data).toEqual({ reason: "CATALOG_FORBIDDEN" });
      expect(JSON.stringify(body)).not.toContain("Catalog access is no longer valid");
      expect(audit.records.map(record => [record.eventType, record.safeMetadata])).toEqual([
        ["mcp_tool_denied", JSON.stringify({ capability: "catalog.novel.update_draft", reason: "CATALOG_FORBIDDEN" })],
      ]);
    }
  });

  it("a missing or foreign target is the same in-band NOT_FOUND - no existence oracle", async () => {
    for (const error of [new CatalogDraftWriteError("NOT_FOUND"), { code: "NOT_FOUND", message: "Novel not found" }]) {
      const deps = fakeDeps({
        updateDraftNovel: vi.fn(async () => {
          throw error;
        }),
      });
      const { body, audit } = await call("catalog.novel.update_draft", update, SCOPES, deps);
      const wire = body as Wire;
      expect(wire.error).toBeUndefined();
      expect(wire.result?.isError).toBe(true);
      expect(wire.result?.content?.[0]?.text).toBe("NOT_FOUND");
      expect(JSON.stringify(body)).not.toContain("Novel not found");
      expect(audit.records.map(record => record.eventType)).toEqual(["mcp_tool_denied"]);
    }
  });

  it("anything else is a sanitized server error - never the driver's text", async () => {
    const deps = fakeDeps({
      updateDraftNovel: vi.fn(async () => {
        throw Object.assign(new Error("ER_LOCK_DEADLOCK: Lock wait timeout exceeded; restart transaction"), { errno: 1213 });
      }),
    });
    const { body, audit } = await call("catalog.novel.update_draft", update, SCOPES, deps);
    const wire = body as Wire;
    expect(wire.error?.code).toBe(-32001);
    expect(wire.error?.message).toBe("The tool call failed server-side.");
    expect(JSON.stringify(body)).not.toContain("ER_LOCK_DEADLOCK");
    // R1: a write that failed is no longer invisible - and the record is still only the fixed token.
    expect(audit.records.map(record => [record.eventType, record.safeMetadata])).toEqual([
      ["mcp_tool_denied", JSON.stringify({ capability: "catalog.novel.update_draft", reason: "SERVER_ERROR" })],
    ]);
  });

  it("mapCatalogDraftWriteError maps every code of the write module to one status", () => {
    const expected: Record<string, unknown> = {
      NOT_FOUND: { status: "not_found" },
      CATALOG_FORBIDDEN: { status: "denied", reason: "CATALOG_FORBIDDEN" },
      INVALID: { status: "invalid", message: "Name at least one field to change." },
      REVISION_CONFLICT: { status: "conflict", code: "REVISION_CONFLICT" },
      EPISODE_NOT_DRAFT: { status: "conflict", code: "EPISODE_NOT_DRAFT" },
      NOVEL_NOT_DRAFT: { status: "conflict", code: "NOVEL_NOT_DRAFT" },
      IDEMPOTENCY_CONFLICT: { status: "conflict", code: "IDEMPOTENCY_CONFLICT" },
      EPISODE_NUMBER_CONFLICT: { status: "conflict", code: "EPISODE_NUMBER_CONFLICT" },
      EPISODE_PURCHASED: { status: "conflict", code: "EPISODE_PURCHASED" },
      EPISODE_ENTITLED: { status: "conflict", code: "EPISODE_ENTITLED" },
      EPISODE_PACKAGE: { status: "conflict", code: "EPISODE_PACKAGE" },
      EPISODE_LEGACY_FILE: { status: "conflict", code: "EPISODE_LEGACY_FILE" },
      EPISODE_IN_EDITORIAL_FLOW: { status: "conflict", code: "EPISODE_IN_EDITORIAL_FLOW" },
    };
    // Every code the write module can raise is mapped (the guard codes included).
    const declared: string[] = [];
    const source = fs.readFileSync(path.resolve(import.meta.dirname, "../catalogDraftWrite.ts"), "utf8");
    const union = source.slice(source.indexOf("export type CatalogDraftWriteCode ="), source.indexOf("const GUARD_CODE_IS_A_CONFLICT_CODE"));
    for (const match of Array.from(union.matchAll(/"([A-Z_]+)"/g))) declared.push(match[1]!);
    expect(Object.keys(expected).sort()).toEqual(declared.sort());
    for (const [code, status] of Object.entries(expected)) {
      expect(mapCatalogDraftWriteError(new CatalogDraftWriteError(code as never, "Name at least one field to change.")), code).toEqual(status);
    }
    expect(mapCatalogDraftWriteError(undefined)).toEqual({ status: "server_error" });
    expect(mapCatalogDraftWriteError("ER_NO_SUCH_TABLE")).toEqual({ status: "server_error" });
  });

  it("a handler returns whatever its write returns, unchanged", async () => {
    const value = { novelId: 9, title: "a", slug: "a", publicationStatus: "archived" as const, storyStatus: "ongoing" as const, authorName: "a", categoryIds: [], revision: REVISION, replayed: true };
    const outcome = await handleCatalogNovelUpdate(CALLER, { ...update, expectedRevision: REVISION }, fakeDeps({ updateDraftNovel: vi.fn(async () => value) }));
    expect(outcome).toEqual({ status: "ok", value });
  });
});

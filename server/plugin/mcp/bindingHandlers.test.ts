import { describe, expect, it, vi } from "vitest";
import { InMemoryPluginAuditSink } from "../controlPlane";
import { PLUGIN_CAPABILITIES } from "../controlPlane";
import { dispatchPluginMcpRequest, buildPluginToolsList, type McpDispatchDependencies } from "./protocol";
import { handleWorkspaceBindingGet, mapWorkspaceBindingWriteError, type WorkspaceBindingToolDeps } from "./bindingHandlers";
import { WorkspaceBindingWriteError } from "./bindingWrite";

// Unit coverage of the 002D handlers and their dispatch, with every database
// access faked. These pin the ORDER of the guarantees around a binding write -
// the scope gate, then argument validation, then exactly one write with the
// caller's own identity - and that a refusal reaches the model as a code,
// never as a database message. What the writes do inside their transaction
// (the two proofs, the locks, the idempotency ledger, the concurrency) is
// proven against a real database by workspaceBinding.integration.test.ts.

const unused = vi.fn(async () => {
  throw new Error("a non-002D tool must not be reachable from these tests");
});

const WORKSPACE = { workspaceId: 5, ownerUserId: 42, name: "Studio", viewerRole: "owner" as const };

/** The binding row's metadata - all that the binding read returns (IPE-PLUGIN-002D-R1). */
const BINDING = {
  workspaceNovelId: 77,
  novelId: 9,
  status: "active" as const,
  version: 1,
};

/** The novel of an ACTIVE binding, as the read model of novel.get returns it. */
const NOVEL = {
  workspaceNovelId: 77,
  novelId: 9,
  title: "นิยายตัวอย่าง",
  slug: "novel-9",
  publicationStatus: "archived" as const,
  storyStatus: "ongoing" as const,
};

/** Every value of the novel that a closed binding must not disclose. */
const NOVEL_FACTS = ["นิยายตัวอย่าง", "novel-9", "archived", "ongoing"];

function fakeDeps(overrides: Partial<WorkspaceBindingToolDeps> = {}): WorkspaceBindingToolDeps {
  const refuse = vi.fn(async () => {
    throw new Error("a write that was not asked for must not run");
  });
  const nothing = vi.fn(async () => null);
  return {
    findVisibleWorkspace: nothing,
    findWorkspaceBinding: nothing,
    findWorkspaceNovel: nothing,
    bindWorkspaceNovel: refuse,
    unbindWorkspaceNovel: refuse,
    ...overrides,
  };
}

function dispatchDeps(binding: WorkspaceBindingToolDeps, audit: InMemoryPluginAuditSink): McpDispatchDependencies {
  return {
    auditSink: audit,
    now: () => new Date("2026-12-16T00:00:00.000Z"),
    loadUserDisplay: unused,
    workspaceTools: new Proxy({}, { get: () => unused }) as never,
    editorialTools: new Proxy({}, { get: () => unused }) as never,
    intelligenceTools: new Proxy({}, { get: () => unused }) as never,
    catalogTools: new Proxy({}, { get: () => unused }) as never,
    catalogDraftTools: new Proxy({}, { get: () => unused }) as never,
    workspaceBindingTools: binding,
  };
}

const CALLER = { userId: 42, clientId: "plg_client" };
const KEY = "binding-key-0001";
/** Every scope there is but the two a 002D tool needs. */
const OTHER_SCOPES = [
  "identity:read",
  "workspace:read",
  "pack:read",
  "chapter:read",
  "draft:read",
  "draft:write",
  "checker:read",
  "checker:run",
  "story:read",
  "story:write",
  "review:read",
  "review:write",
  "catalog:read",
  "episode:read",
  "episode_content:read",
  "catalog:write",
  "episode:write",
];

async function call(name: string, args: unknown, scopes: string[], binding: WorkspaceBindingToolDeps, audit = new InMemoryPluginAuditSink()) {
  const outcome = await dispatchPluginMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    { ...CALLER, authorizationId: 1, scopes, tokenId: "d".repeat(64), authenticated: true },
    scopes as never,
    dispatchDeps(binding, audit)
  );
  if (outcome.kind !== "response") throw new Error("expected a JSON-RPC response");
  return { body: outcome.body as Record<string, unknown>, wire: JSON.stringify(outcome.body), audit };
}

type Wire = {
  result?: { content?: Array<{ text?: string }>; structuredContent: unknown; isError: boolean; _meta?: Record<string, unknown> };
  error?: { code?: number; message: string; data?: { reason?: string } };
};

const WRITES: Array<[string, keyof WorkspaceBindingToolDeps]> = [
  ["workspace.binding.bind", "bindWorkspaceNovel"],
  ["workspace.binding.unbind", "unbindWorkspaceNovel"],
];
const BIND_ARGS = { workspaceId: 5, novelId: 9, idempotencyKey: KEY };

describe("002D tools/list", () => {
  const tools = buildPluginToolsList();
  const toolOf = (name: string) => tools.find(tool => tool.name === name) as (typeof tools)[number];

  it("advertises the three binding tools with closed integer arguments and their registry scopes", () => {
    for (const [name, required] of [
      ["workspace.binding.get", ["workspaceId", "novelId"]],
      ["workspace.binding.bind", ["workspaceId", "novelId", "idempotencyKey"]],
      ["workspace.binding.unbind", ["workspaceId", "novelId", "idempotencyKey"]],
    ] as const) {
      const tool = toolOf(name);
      expect(tool, name).toBeDefined();
      expect(tool.description, name).toBe(PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].description);
      const schema = tool.inputSchema as { type: string; properties: Record<string, Record<string, unknown>>; required: string[]; additionalProperties: boolean };
      expect(schema.type, name).toBe("object");
      expect(Object.keys(schema.properties).sort(), name).toEqual([...required].sort());
      expect(schema.required, name).toEqual(required);
      expect(schema.additionalProperties, name).toBe(false);
      for (const field of ["workspaceId", "novelId"]) {
        expect(schema.properties[field]?.type, `${name}.${field}`).toBe("integer");
        expect(schema.properties[field]?.minimum, `${name}.${field}`).toBe(1);
      }
      // No argument names an actor, a role or a status: who the caller is comes from the token.
      expect(JSON.stringify(schema), name).not.toMatch(/actorUserId|role|status/i);
    }
  });

  it("tells the model what a closed binding discloses: only an active binding carries the novel, and unbinding closes it (IPE-PLUGIN-002D-R1)", () => {
    const read = toolOf("workspace.binding.get").description;
    expect(read).toContain("comes with an ACTIVE binding only");
    expect(read).toContain("For 'unlinked' and 'paused' novel is null");
    expect(read).toContain("no title, slug or current status of that novel is disclosed");
    // And where the model may still look for a novel that is its own to read.
    expect(read).toContain("catalog.novel.get");
    expect(toolOf("workspace.binding.unbind").description).toContain("workspace.binding.get no longer describes the novel");
  });
});

describe("workspace.binding.get over the MCP protocol (deps faked)", () => {
  it("needs novel:read: every other scope together is refused with the challenge of that scope, and nothing is read", async () => {
    const deps = fakeDeps();
    const { body } = await call("workspace.binding.get", { workspaceId: 5, novelId: 9 }, OTHER_SCOPES, deps);
    const wire = body as Wire;
    expect(wire.result?.structuredContent).toEqual({ code: "INSUFFICIENT_SCOPE", requiredScope: "novel:read" });
    expect(String(wire.result?._meta?.["mcp/www_authenticate"])).toContain('scope="novel:read"');
    expect(deps.findVisibleWorkspace).not.toHaveBeenCalled();
    expect(deps.findWorkspaceBinding).not.toHaveBeenCalled();
    expect(deps.findWorkspaceNovel).not.toHaveBeenCalled();
  });

  it("answers the binding with its status, the binding row and the novel summarized as novel.get summarizes it", async () => {
    const deps = fakeDeps({
      findVisibleWorkspace: vi.fn(async () => WORKSPACE),
      findWorkspaceBinding: vi.fn(async () => BINDING),
      findWorkspaceNovel: vi.fn(async () => NOVEL),
    });
    const { body, audit } = await call("workspace.binding.get", { workspaceId: 5, novelId: 9 }, ["novel:read"], deps);
    const wire = body as Wire;
    expect(wire.result?.isError).toBe(false);
    expect(wire.result?.structuredContent).toEqual({
      workspaceId: 5,
      novelId: 9,
      workspaceNovelId: 77,
      status: "active",
      version: 1,
      novel: {
        workspaceId: 5,
        novelId: 9,
        title: "นิยายตัวอย่าง",
        slug: "novel-9",
        publicationStatus: "archived",
        storyStatus: "ongoing",
      },
    });
    // The ids come from the validated arguments; the caller comes from the token.
    expect(deps.findVisibleWorkspace).toHaveBeenCalledWith(5, 42);
    expect(deps.findWorkspaceBinding).toHaveBeenCalledWith(5, 9, 42);
    // An ACTIVE binding's novel is read through novel.get's own read model - the same visibility rule twice.
    expect(deps.findWorkspaceNovel).toHaveBeenCalledTimes(1);
    expect(deps.findWorkspaceNovel).toHaveBeenCalledWith(5, 9, 42);
    expect(audit.records.map(record => [record.eventType, record.safeMetadata])).toEqual([
      ["mcp_tool_allowed", JSON.stringify({ capability: "workspace.binding.get", reason: "ALLOW" })],
    ]);
  });

  it.each(["unlinked", "paused"] as const)(
    "a %s binding answers the binding's metadata and novel null - the novel is never looked up, so nothing of it reaches the wire (IPE-PLUGIN-002D-R1)",
    async status => {
      const deps = fakeDeps({
        findVisibleWorkspace: vi.fn(async () => WORKSPACE),
        findWorkspaceBinding: vi.fn(async () => ({ ...BINDING, status, version: 3 })),
        findWorkspaceNovel: vi.fn(async () => NOVEL),
      });
      const { body, wire } = await call("workspace.binding.get", { workspaceId: 5, novelId: 9 }, ["novel:read"], deps);
      expect((body as Wire).result?.isError).toBe(false);
      expect((body as Wire).result?.structuredContent).toEqual({ workspaceId: 5, novelId: 9, workspaceNovelId: 77, status, version: 3, novel: null });
      expect(deps.findWorkspaceNovel).not.toHaveBeenCalled();
      for (const fact of NOVEL_FACTS) expect(wire, fact).not.toContain(fact);
    }
  );

  it("an active binding whose novel the read model does not return - closed or hidden between the two reads - answers novel null, never a summary from elsewhere", async () => {
    const deps = fakeDeps({
      findVisibleWorkspace: vi.fn(async () => WORKSPACE),
      findWorkspaceBinding: vi.fn(async () => BINDING),
      findWorkspaceNovel: vi.fn(async () => null),
    });
    const { body, wire } = await call("workspace.binding.get", { workspaceId: 5, novelId: 9 }, ["novel:read"], deps);
    expect((body as Wire).result?.structuredContent).toEqual({ workspaceId: 5, novelId: 9, workspaceNovelId: 77, status: "active", version: 1, novel: null });
    for (const fact of NOVEL_FACTS) expect(wire, fact).not.toContain(fact);
  });

  it("tells a binding that was never bound by 'none' - with nulls, and without summarizing the novel", async () => {
    const never = fakeDeps({ findVisibleWorkspace: vi.fn(async () => WORKSPACE), findWorkspaceNovel: vi.fn(async () => NOVEL) });
    const { body, wire } = await call("workspace.binding.get", { workspaceId: 5, novelId: 9 }, ["novel:read"], never);
    expect((body as Wire).result?.structuredContent).toEqual({ workspaceId: 5, novelId: 9, workspaceNovelId: null, status: "none", version: null, novel: null });
    expect(never.findWorkspaceNovel).not.toHaveBeenCalled();
    for (const fact of NOVEL_FACTS) expect(wire, fact).not.toContain(fact);
  });

  it("a Workspace the caller cannot see is the ordinary NOT_FOUND, audited as a tenant miss, and its binding row is never looked up", async () => {
    const deps = fakeDeps({ findVisibleWorkspace: vi.fn(async () => null), findWorkspaceBinding: vi.fn(async () => BINDING) });
    const { body, audit } = await call("workspace.binding.get", { workspaceId: 5, novelId: 9 }, ["novel:read"], deps);
    const wire = body as Wire;
    expect(wire.result?.isError).toBe(true);
    expect(wire.result?.content?.[0]?.text).toBe("NOT_FOUND");
    expect(wire.result?.structuredContent).toBeNull();
    expect(deps.findWorkspaceBinding).not.toHaveBeenCalled();
    expect(audit.records.map(record => [record.eventType, record.safeMetadata])).toEqual([
      ["mcp_tool_denied", JSON.stringify({ capability: "workspace.binding.get", reason: "TENANT_NOT_FOUND" })],
    ]);
  });

  it("a failed read is the fixed server error - no database text reaches the wire", async () => {
    const deps = fakeDeps({
      findVisibleWorkspace: vi.fn(async () => WORKSPACE),
      findWorkspaceBinding: vi.fn(async () => {
        throw Object.assign(new Error("Unknown column 'workspaceNovels.status' in 'field list'"), { code: "ER_BAD_FIELD_ERROR" });
      }),
    });
    const { body, wire } = await call("workspace.binding.get", { workspaceId: 5, novelId: 9 }, ["novel:read"], deps);
    expect((body as Wire).error?.code).toBe(-32001);
    expect((body as Wire).error?.message).toBe("The tool call failed server-side.");
    expect(wire).not.toContain("ER_BAD_FIELD_ERROR");
    expect(wire).not.toContain("field list");
  });
});

describe("002D binding writes over the MCP protocol (writes faked)", () => {
  it("need workspace:write: every other scope together - the catalog and episode writes included - is refused with the challenge of that scope, and no write runs", async () => {
    for (const [name, write] of WRITES) {
      const deps = fakeDeps();
      const { body, audit } = await call(name, BIND_ARGS, OTHER_SCOPES, deps);
      const wire = body as Wire;
      expect(wire.error, name).toBeUndefined();
      expect(wire.result?.isError, name).toBe(true);
      expect(wire.result?.structuredContent, name).toEqual({ code: "INSUFFICIENT_SCOPE", requiredScope: "workspace:write" });
      expect(String(wire.result?._meta?.["mcp/www_authenticate"]), name).toContain('scope="workspace:write"');
      expect(deps[write], name).not.toHaveBeenCalled();
      expect(audit.records.map(record => [record.eventType, record.safeMetadata]), name).toEqual([
        ["mcp_tool_denied", JSON.stringify({ capability: name, reason: "INSUFFICIENT_SCOPE" })],
      ]);
    }
  });

  it("a valid call reaches exactly its own write, with the parsed arguments and the caller's own identity, and answers with what it returned", async () => {
    for (const [name, write] of WRITES) {
      const answer = { workspaceId: 5, novelId: 9, workspaceNovelId: 77, status: "active", created: true, previousStatus: "none", replayed: false };
      const deps = fakeDeps({ [write]: vi.fn(async () => answer) });
      const { body, audit } = await call(name, BIND_ARGS, ["identity:read", "workspace:write"], deps);
      const wire = body as Wire;
      expect(wire.error, name).toBeUndefined();
      expect(wire.result?.isError, name).toBe(false);
      expect(wire.result?.structuredContent, name).toEqual(answer);
      expect(deps[write], name).toHaveBeenCalledTimes(1);
      expect(deps[write], name).toHaveBeenCalledWith(CALLER, { workspaceId: 5, novelId: 9, idempotencyKey: KEY });
      for (const other of Object.keys(deps)) {
        if (other !== write) expect(deps[other as keyof WorkspaceBindingToolDeps], `${name}: ${other}`).not.toHaveBeenCalled();
      }
      expect(audit.records.map(record => [record.eventType, record.actorUserId, record.clientId, record.safeMetadata]), name).toEqual([
        ["mcp_tool_allowed", 42, "plg_client", JSON.stringify({ capability: name, reason: "ALLOW" })],
      ]);
    }
  });

  it("arguments are validated before any write is reached: an actor, a role, a publication state, a short key or a non-id never reach the write", async () => {
    const refused: Array<[string, unknown, string]> = [
      ["workspace.binding.bind", { workspaceId: 5, novelId: 9, idempotencyKey: "short" }, "idempotencyKey"],
      ["workspace.binding.bind", { workspaceId: 5, novelId: 9, idempotencyKey: `${KEY}!` }, "idempotencyKey"],
      ["workspace.binding.bind", { workspaceId: 5, novelId: 9, actorUserId: 7, idempotencyKey: KEY }, "actorUserId"],
      ["workspace.binding.bind", { workspaceId: 5, novelId: 9, role: "admin", idempotencyKey: KEY }, "role"],
      ["workspace.binding.bind", { workspaceId: 5, novelId: 9, publicationStatus: "published", idempotencyKey: KEY }, "publicationStatus"],
      ["workspace.binding.bind", { workspaceId: 5, idempotencyKey: KEY }, "novelId"],
      ["workspace.binding.unbind", { workspaceId: 0, novelId: 9, idempotencyKey: KEY }, "workspaceId"],
      ["workspace.binding.unbind", { workspaceId: 5, novelId: 2.5, idempotencyKey: KEY }, "novelId"],
      ["workspace.binding.unbind", { workspaceId: 5, novelId: "9", idempotencyKey: KEY }, "novelId"],
      ["workspace.binding.get", { workspaceId: 5 }, "novelId"],
    ];
    for (const [name, args, path] of refused) {
      const deps = fakeDeps();
      const scopes = ["identity:read", "novel:read", "workspace:write"];
      const { body, audit } = await call(name, args, scopes, deps);
      const wire = body as Wire;
      expect(wire.result, name).toBeUndefined();
      expect(wire.error?.code, `${name} ${path}`).toBe(-32602);
      expect(wire.error?.message, `${name} ${path}`).toContain(path);
      for (const dep of Object.keys(deps)) expect(deps[dep as keyof WorkspaceBindingToolDeps], `${name}: ${dep}`).not.toHaveBeenCalled();
      // A malformed call is neither an allowed nor a denied write.
      expect(audit.records, name).toEqual([]);
    }
  });
});

describe("002D refusals reach the model by code only", () => {
  const SCOPES = ["identity:read", "workspace:write"];

  it("an invisible Workspace, or a novel that is not the caller's, is the ordinary NOT_FOUND - audited as a tenant miss, never with the ids", async () => {
    for (const [name, write] of WRITES) {
      const deps = fakeDeps({ [write]: vi.fn(async () => { throw new WorkspaceBindingWriteError("NOT_FOUND"); }) });
      const { body, wire, audit } = await call(name, BIND_ARGS, SCOPES, deps);
      const result = (body as Wire).result;
      expect(result?.isError, name).toBe(true);
      expect(result?.content?.[0]?.text, name).toBe("NOT_FOUND");
      expect(result?.structuredContent, name).toBeNull();
      expect(audit.records.map(record => [record.eventType, record.safeMetadata]), name).toEqual([
        ["mcp_tool_denied", JSON.stringify({ capability: name, reason: "TENANT_NOT_FOUND" })],
      ]);
      // No id, no argument, no stored data on the wire or in the audit.
      expect(wire, name).not.toContain('"novelId"');
      expect(wire, name).not.toContain(KEY);
    }
  });

  it("a member below the grade and an account without catalog access are protocol denials that name their reason and nothing else", async () => {
    for (const code of ["WORKSPACE_FORBIDDEN", "CATALOG_FORBIDDEN"] as const) {
      for (const [name, write] of WRITES) {
        const deps = fakeDeps({ [write]: vi.fn(async () => { throw new WorkspaceBindingWriteError(code); }) });
        const { body, audit } = await call(name, BIND_ARGS, SCOPES, deps);
        const error = (body as Wire).error;
        expect(error?.code, `${name} ${code}`).toBe(-32000);
        expect(error?.message, `${name} ${code}`).toBe("Tool call denied.");
        expect(error?.data, `${name} ${code}`).toEqual({ reason: code });
        expect(audit.records.map(record => [record.eventType, record.safeMetadata]), `${name} ${code}`).toEqual([
          ["mcp_tool_denied", JSON.stringify({ capability: name, reason: code })],
        ]);
      }
    }
  });

  it("a used key with other arguments, and an unbind of a pair that is not bound, are in-band conflicts carrying their code", async () => {
    for (const code of ["IDEMPOTENCY_CONFLICT", "BINDING_NOT_ACTIVE"] as const) {
      for (const [name, write] of WRITES) {
        const deps = fakeDeps({ [write]: vi.fn(async () => { throw new WorkspaceBindingWriteError(code); }) });
        const { body, audit } = await call(name, BIND_ARGS, SCOPES, deps);
        const result = (body as Wire).result;
        expect(result?.isError, `${name} ${code}`).toBe(true);
        expect(result?.content?.[0]?.text, `${name} ${code}`).toBe("CONFLICT");
        expect(result?.structuredContent, `${name} ${code}`).toEqual({ code });
        expect(audit.records.map(record => [record.eventType, record.safeMetadata]), `${name} ${code}`).toEqual([
          ["mcp_tool_denied", JSON.stringify({ capability: name, reason: code })],
        ]);
      }
    }
  });

  it("an unexpected failure of a write is the fixed server error, audited as SERVER_ERROR - the message never reaches the wire or the audit", async () => {
    for (const [name, write] of WRITES) {
      const deps = fakeDeps({ [write]: vi.fn(async () => { throw new Error("INSERT INTO workspaceNovels ... Duplicate entry"); }) });
      const { body, wire, audit } = await call(name, BIND_ARGS, SCOPES, deps);
      expect((body as Wire).error?.code, name).toBe(-32001);
      expect((body as Wire).error?.message, name).toBe("The tool call failed server-side.");
      expect(wire, name).not.toContain("Duplicate entry");
      expect(audit.records.map(record => [record.eventType, record.safeMetadata]), name).toEqual([
        ["mcp_tool_denied", JSON.stringify({ capability: name, reason: "SERVER_ERROR" })],
      ]);
    }
  });

  it("the mapper maps every write code, and leaves what it does not know to the editorial mapper", () => {
    const expected: Record<string, unknown> = {
      NOT_FOUND: { status: "not_found" },
      WORKSPACE_FORBIDDEN: { status: "denied", reason: "WORKSPACE_FORBIDDEN" },
      CATALOG_FORBIDDEN: { status: "denied", reason: "CATALOG_FORBIDDEN" },
      IDEMPOTENCY_CONFLICT: { status: "conflict", code: "IDEMPOTENCY_CONFLICT" },
      BINDING_NOT_ACTIVE: { status: "conflict", code: "BINDING_NOT_ACTIVE" },
    };
    for (const [code, status] of Object.entries(expected)) {
      expect(mapWorkspaceBindingWriteError(new WorkspaceBindingWriteError(code as never)), code).toEqual(status);
    }
    expect(mapWorkspaceBindingWriteError(new Error("x"))).toEqual({ status: "server_error" });
    expect(mapWorkspaceBindingWriteError(Object.assign(new Error("x"), { code: "ER_LOCK_DEADLOCK" }))).toEqual({ status: "server_error" });
  });

  it("the read handler maps what it does not know the same way", async () => {
    const down = vi.fn(async () => {
      throw new Error("database down");
    });
    expect(await handleWorkspaceBindingGet({ userId: 42 }, { workspaceId: 5, novelId: 9 }, fakeDeps({ findVisibleWorkspace: down }))).toEqual({ status: "server_error" });
  });
});

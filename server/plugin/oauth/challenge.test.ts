import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  InMemoryPluginAuditSink,
  PLUGIN_CAPABILITIES,
  PLUGIN_PERMISSION_SCOPES,
  PLUGIN_V1_ENABLED_CAPABILITIES,
} from "../controlPlane";
import { dispatchPluginMcpRequest, buildPluginToolsList, type McpDispatchDependencies } from "../mcp/protocol";
import {
  PLUGIN_INSUFFICIENT_SCOPE_CODE,
  PLUGIN_PROTECTED_RESOURCE_MCP_PATH,
  buildPluginInsufficientScopeChallenge,
  buildPluginInsufficientScopeToolResult,
  buildPluginProtectedResourceMetadata,
  buildPluginUnauthorizedChallenge,
  pluginMcpResourceUrl,
  pluginProtectedResourceMetadataUrl,
} from "./challenge";

// IPE-PLUGIN-002B-R4A - the OAuth challenge surface of the MCP endpoint, the
// way the OpenAI Apps SDK authentication documentation and the MCP
// authorization specification define it:
//
//   1. the Protected Resource Metadata document (RFC 9728),
//   2. the `WWW-Authenticate` challenge of the unauthenticated 401,
//   3. the auth policy of every tool in tools/list (`securitySchemes`),
//   4. the in-band challenge of a tool call whose token lacks the scope
//      (`_meta["mcp/www_authenticate"]` inside a failed tool result).
//
// What these tests must rule out: a challenge that names a scope other than
// the one the capability registry puts behind the tool, a challenge on a tool
// that does not exist, a tool without a declared policy, and any way for this
// surface to reach the tables that hold grants and tokens.

const BASE_URL = "https://ipenovel.example";
const METADATA_URL = `${BASE_URL}${PLUGIN_PROTECTED_RESOURCE_MCP_PATH}`;

/**
 * The value of one auth-param of a Bearer challenge (a deliberately naive
 * parser of the test's own): a param starts after the scheme or a comma.
 */
function authParam(challenge: string, name: string): string | null {
  const match = new RegExp(`(?:^|[ ,])${name}="([^"]*)"`).exec(challenge);
  return match ? match[1] : null;
}

/** The one challenge of a failed tool result, without the single quotes the wire shape wraps it in. */
function challengeOf(result: { _meta?: Record<string, unknown> }): string {
  const challenges = result._meta?.["mcp/www_authenticate"];
  if (!Array.isArray(challenges)) throw new Error("no mcp/www_authenticate on the result");
  expect(challenges).toHaveLength(1);
  const challenge = String(challenges[0]);
  expect(challenge.startsWith("'") && challenge.endsWith("'"), challenge).toBe(true);
  return challenge.slice(1, -1);
}

type ScopeResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent: { code: string; requiredScope: string };
  isError: boolean;
  _meta: Record<string, unknown>;
};

function resultOf(body: unknown): ScopeResult {
  const parsed = body as { result?: ScopeResult; error?: unknown };
  expect(parsed.error, "a scope denial is never a JSON-RPC error").toBeUndefined();
  if (!parsed.result) throw new Error("no result on the body");
  return parsed.result;
}

describe("R4A protected-resource document (RFC 9728)", () => {
  it("names the MCP endpoint as the resource, this deployment as its only authorization server, and all eighteen scopes", () => {
    const document = buildPluginProtectedResourceMetadata(BASE_URL) as Record<string, unknown>;
    expect(Object.keys(document).sort()).toEqual([
      "authorization_servers",
      "bearer_methods_supported",
      "resource",
      "scopes_supported",
    ]);
    expect(document.resource).toBe("https://ipenovel.example/api/plugin/mcp");
    expect(document.authorization_servers).toEqual([BASE_URL]);
    expect(document.bearer_methods_supported).toEqual(["header"]);
    expect(document.scopes_supported).toEqual([...PLUGIN_PERMISSION_SCOPES]);
    expect(PLUGIN_PERMISSION_SCOPES).toHaveLength(18);
  });

  it("serves the document under the well-known prefix plus the endpoint's own path (RFC 9728 section 3.1)", () => {
    const resource = new URL(pluginMcpResourceUrl(BASE_URL));
    const metadata = new URL(pluginProtectedResourceMetadataUrl(BASE_URL));
    expect(metadata.origin).toBe(resource.origin);
    expect(metadata.pathname).toBe(`/.well-known/oauth-protected-resource${resource.pathname}`);
    expect(pluginProtectedResourceMetadataUrl(BASE_URL)).toBe(METADATA_URL);
  });

  it("builds its URLs from a base that carries a trailing slash without doubling the separator", () => {
    expect(pluginMcpResourceUrl("https://ipenovel.example/")).toBe("https://ipenovel.example/api/plugin/mcp");
    expect(pluginProtectedResourceMetadataUrl("https://ipenovel.example/")).toBe(METADATA_URL);
    expect((buildPluginProtectedResourceMetadata("https://ipenovel.example/") as { resource: string }).resource).toBe(
      "https://ipenovel.example/api/plugin/mcp"
    );
  });
});

describe("R4A unauthenticated challenge", () => {
  it("points the client at the document and at the first scope", () => {
    expect(buildPluginUnauthorizedChallenge(METADATA_URL)).toBe(
      `Bearer realm="ipenovel-plugin", resource_metadata="${METADATA_URL}", scope="identity:read"`
    );
  });

  it("names the scope only when there is no document to point at - never a relative or guessed URL", () => {
    expect(buildPluginUnauthorizedChallenge(undefined)).toBe('Bearer realm="ipenovel-plugin", scope="identity:read"');
    expect(buildPluginUnauthorizedChallenge(undefined)).not.toContain("resource_metadata");
  });
});

describe("R4A insufficient-scope challenge", () => {
  const requiredScope = "catalog:read";

  it("carries error, the one scope this call needs, the document URL and a description", () => {
    const challenge = buildPluginInsufficientScopeChallenge({ requiredScope, resourceMetadataUrl: METADATA_URL });
    expect(challenge.startsWith("Bearer ")).toBe(true);
    expect(authParam(challenge, "error")).toBe("insufficient_scope");
    expect(authParam(challenge, "scope")).toBe("catalog:read");
    expect(authParam(challenge, "resource_metadata")).toBe(METADATA_URL);
    expect(authParam(challenge, "error_description")).toBe(
      "Additional scope catalog:read is required to use this tool"
    );
  });

  it("keeps error and error_description without a document URL", () => {
    const challenge = buildPluginInsufficientScopeChallenge({ requiredScope });
    expect(authParam(challenge, "error")).toBe("insufficient_scope");
    expect(authParam(challenge, "scope")).toBe("catalog:read");
    expect(authParam(challenge, "error_description")).not.toBeNull();
    expect(challenge).not.toContain("resource_metadata");
  });

  it("is a failed tool result whose mcp/www_authenticate is an array of one single-quoted challenge", () => {
    const result = buildPluginInsufficientScopeToolResult({ requiredScope, resourceMetadataUrl: METADATA_URL });
    expect(Object.keys(result).sort()).toEqual(["_meta", "content", "isError", "structuredContent"]);
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain("catalog:read");
    expect(result.structuredContent).toEqual({ code: PLUGIN_INSUFFICIENT_SCOPE_CODE, requiredScope });
    const challenge = challengeOf(result);
    expect(authParam(challenge, "error")).toBe("insufficient_scope");
    expect(authParam(challenge, "scope")).toBe("catalog:read");
    expect(authParam(challenge, "resource_metadata")).toBe(METADATA_URL);
    expect(authParam(challenge, "error_description")).not.toBeNull();
    // The whole value survives the wire unchanged.
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("never describes a scope it was not given: the text, the structured content and the challenge agree", () => {
    for (const scope of PLUGIN_PERMISSION_SCOPES) {
      const result = buildPluginInsufficientScopeToolResult({ requiredScope: scope, resourceMetadataUrl: METADATA_URL });
      const others = PLUGIN_PERMISSION_SCOPES.filter(candidate => candidate !== scope);
      const text = JSON.stringify(result);
      for (const other of others) {
        expect(text, `${scope} must not name ${other}`).not.toContain(other);
      }
      expect(result.structuredContent.requiredScope).toBe(scope);
      expect(authParam(challengeOf(result), "scope")).toBe(scope);
    }
  });

  it("hands out a fresh value every time - two results share nothing", () => {
    const first = buildPluginInsufficientScopeToolResult({ requiredScope, resourceMetadataUrl: METADATA_URL });
    const second = buildPluginInsufficientScopeToolResult({ requiredScope, resourceMetadataUrl: METADATA_URL });
    expect(first).toEqual(second);
    expect(first._meta["mcp/www_authenticate"]).not.toBe(second._meta["mcp/www_authenticate"]);
    expect(first.content).not.toBe(second.content);
  });
});

describe("R4A tools/list declares the auth policy of every tool from the capability registry", () => {
  const tools = buildPluginToolsList();

  it("lists the thirty-eight enabled tools", () => {
    expect(tools.map(tool => tool.name)).toEqual([...PLUGIN_V1_ENABLED_CAPABILITIES]);
    expect(tools).toHaveLength(38);
  });

  it("declares each tool as an oauth2 tool holding exactly its registry scope, on the tool and under its _meta", () => {
    for (const tool of tools) {
      const expected = [{ type: "oauth2", scopes: [PLUGIN_CAPABILITIES[tool.name as keyof typeof PLUGIN_CAPABILITIES].requiredScope] }];
      expect(tool.securitySchemes, tool.name).toEqual(expected);
      expect(tool._meta.securitySchemes, tool.name).toEqual(expected);
      expect(tool._meta, tool.name).toEqual({ securitySchemes: expected });
    }
  });

  it("declares no tool as callable without authentication, and every scope the server can ask for", () => {
    const declared = new Set<string>();
    for (const tool of tools) {
      for (const scheme of [...tool.securitySchemes, ...tool._meta.securitySchemes]) {
        expect(scheme.type, tool.name).toBe("oauth2");
        expect(scheme.scopes, tool.name).toHaveLength(1);
        for (const scope of scheme.scopes) {
          expect(PLUGIN_PERMISSION_SCOPES, `${tool.name} declares an unknown scope`).toContain(scope);
          declared.add(scope);
        }
      }
    }
    expect(Array.from(declared).sort()).toEqual([...PLUGIN_PERMISSION_SCOPES].sort());
  });

  it("shares no array between the two places of a tool or between tools", () => {
    for (const tool of tools) {
      expect(tool.securitySchemes).not.toBe(tool._meta.securitySchemes);
    }
    const [first, second] = tools;
    if (!first || !second) throw new Error("expected at least two tools");
    expect(first.securitySchemes).not.toBe(second.securitySchemes);
    expect(first._meta.securitySchemes).not.toBe(second._meta.securitySchemes);
  });

  it("reaches a client through the JSON-RPC tools/list with both places intact", async () => {
    const outcome = await dispatchPluginMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { userId: 42, clientId: "plg_client", authorizationId: 1, scopes: ["identity:read"], tokenId: "d".repeat(64), authenticated: true },
      ["identity:read"],
      // tools/list reads the registry only - no dependency is touched.
      { auditSink: new InMemoryPluginAuditSink(), now: () => new Date() } as unknown as McpDispatchDependencies
    );
    if (outcome.kind !== "response") throw new Error("expected a JSON-RPC response");
    const body = JSON.parse(JSON.stringify(outcome.body)) as {
      result: { tools: Array<{ name: string; securitySchemes: unknown; _meta: { securitySchemes: unknown } }> };
    };
    expect(body.result.tools).toHaveLength(38);
    for (const tool of body.result.tools) {
      const requiredScope = PLUGIN_CAPABILITIES[tool.name as keyof typeof PLUGIN_CAPABILITIES].requiredScope;
      expect(tool.securitySchemes, tool.name).toEqual([{ type: "oauth2", scopes: [requiredScope] }]);
      expect(tool._meta.securitySchemes, tool.name).toEqual([{ type: "oauth2", scopes: [requiredScope] }]);
    }
  });
});

describe("R4A scope denial over the dispatcher (no dependency is reached)", () => {
  /** No tool dependency at all: a scope denial must return before any of them is looked at. */
  const noDeps = { auditSink: new InMemoryPluginAuditSink(), now: () => new Date() } as unknown as McpDispatchDependencies;
  const principal = (scopes: string[]) => ({
    userId: 42,
    clientId: "plg_client",
    authorizationId: 1,
    scopes,
    tokenId: "d".repeat(64),
    authenticated: true as const,
  });
  async function call(name: string, scopes: string[], resourceMetadataUrl?: string) {
    const outcome = await dispatchPluginMcpRequest(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: {} } },
      principal(scopes),
      scopes as never,
      { ...noDeps, resourceMetadataUrl }
    );
    if (outcome.kind !== "response") throw new Error("expected a JSON-RPC response");
    return { status: outcome.status, body: outcome.body as { result?: ScopeResult; error?: unknown } };
  }

  it("answers each of the thirty-eight tools called with no scope with the challenge of its own registry scope", async () => {
    for (const capability of PLUGIN_V1_ENABLED_CAPABILITIES) {
      const { status, body } = await call(capability, [], METADATA_URL);
      expect(status, capability).toBe(200);
      const result = resultOf(body);
      expect(result.isError, capability).toBe(true);
      expect(result.structuredContent, capability).toEqual({
        code: PLUGIN_INSUFFICIENT_SCOPE_CODE,
        requiredScope: PLUGIN_CAPABILITIES[capability].requiredScope,
      });
      expect(authParam(challengeOf(result), "scope"), capability).toBe(PLUGIN_CAPABILITIES[capability].requiredScope);
    }
  });

  it("names the one missing scope when every other scope is held - no scope implies another", async () => {
    for (const capability of PLUGIN_V1_ENABLED_CAPABILITIES) {
      const own = PLUGIN_CAPABILITIES[capability].requiredScope;
      const held = PLUGIN_PERMISSION_SCOPES.filter(scope => scope !== own);
      const { body } = await call(capability, held, METADATA_URL);
      const result = resultOf(body);
      expect(result.isError, capability).toBe(true);
      expect(result.structuredContent.requiredScope, capability).toBe(own);
      expect(authParam(challengeOf(result), "scope"), capability).toBe(own);
    }
  });

  it("carries the document URL of the deployment and the user-facing text of the scope", async () => {
    const { body } = await call("catalog.episode.read", ["catalog:read", "episode:read"], METADATA_URL);
    const result = resultOf(body);
    const challenge = challengeOf(result);
    expect(challenge.startsWith("Bearer ")).toBe(true);
    expect(authParam(challenge, "error")).toBe("insufficient_scope");
    expect(authParam(challenge, "scope")).toBe("episode_content:read");
    expect(authParam(challenge, "resource_metadata")).toBe(METADATA_URL);
    expect(authParam(challenge, "error_description")).toBe(
      "Additional scope episode_content:read is required to use this tool"
    );
    expect(result.content[0]?.text).toBe(
      "This tool needs an additional authorization scope (episode_content:read) that this connection has not been granted. " +
        "Ask the user to re-authorize the application with that scope approved, then call the tool again."
    );
  });

  it("names the scope but no document URL when none was configured", async () => {
    const { body } = await call("draft.edit", ["draft:read"], undefined);
    const result = resultOf(body);
    expect(result.structuredContent).toEqual({ code: PLUGIN_INSUFFICIENT_SCOPE_CODE, requiredScope: "draft:write" });
    const challenge = challengeOf(result);
    expect(authParam(challenge, "error")).toBe("insufficient_scope");
    expect(authParam(challenge, "scope")).toBe("draft:write");
    expect(authParam(challenge, "error_description")).not.toBeNull();
    expect(challenge).not.toContain("resource_metadata");
  });

  it("is still audited as a denial with its fixed reason - never the arguments", async () => {
    const audit = new InMemoryPluginAuditSink();
    const outcome = await dispatchPluginMcpRequest(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "draft.edit", arguments: { secret: "ARGUMENT-SENTINEL" } } },
      principal(["draft:read"]),
      ["draft:read"] as never,
      { auditSink: audit, now: () => new Date(), resourceMetadataUrl: METADATA_URL } as unknown as McpDispatchDependencies
    );
    if (outcome.kind !== "response") throw new Error("expected a JSON-RPC response");
    resultOf(outcome.body);
    expect(audit.records.map(record => record.eventType)).toEqual(["mcp_tool_denied"]);
    expect(audit.records[0]?.safeMetadata).toBe(JSON.stringify({ capability: "draft.edit", reason: "INSUFFICIENT_SCOPE" }));
    expect(JSON.stringify(audit.records)).not.toContain("ARGUMENT-SENTINEL");
  });

  it("puts no challenge on a tool that does not exist - an unknown name advertises no scope", async () => {
    for (const name of ["catalog.novel.delete", "identity.whoami ", "draft.edit.extra", "no_such_tool"]) {
      const { status, body } = await call(name, ["identity:read"], METADATA_URL);
      expect(status, JSON.stringify(name)).toBe(200);
      expect(body.result, JSON.stringify(name)).toBeUndefined();
      expect(body.error, JSON.stringify(name)).toMatchObject({
        code: -32000,
        message: "Tool call denied.",
        data: { reason: "UNKNOWN_CAPABILITY" },
      });
      // No scope, no document URL, no user-facing text about re-authorizing.
      expect(JSON.stringify(body), JSON.stringify(name)).not.toContain("mcp/www_authenticate");
      expect(JSON.stringify(body), JSON.stringify(name)).not.toContain("insufficient_scope");
      expect(JSON.stringify(body), JSON.stringify(name)).not.toContain(METADATA_URL);
    }
  });

  it("puts no challenge on a JSON-RPC error that is not about a scope", async () => {
    const outcome = await dispatchPluginMcpRequest(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: 5 } },
      principal(["identity:read"]),
      ["identity:read"] as never,
      noDeps
    );
    if (outcome.kind !== "response") throw new Error("expected a JSON-RPC response");
    expect(outcome.body).toMatchObject({ error: { code: -32602 } });
    expect(JSON.stringify(outcome.body)).not.toContain("mcp/www_authenticate");
  });
});

describe("R4A the challenge surface cannot reach a grant or a token", () => {
  it("challenge.ts imports the capability registry and nothing else - no store, no database, no token table", () => {
    const source = fs.readFileSync(path.join(process.cwd(), "server/plugin/oauth/challenge.ts"), "utf8");
    const imports = Array.from(source.matchAll(/^import[\s\S]*?from\s+"([^"]+)";/gm), match => match[1]);
    expect(imports).toEqual(["../controlPlane"]);
    // The code only - the comments name the token table to say why it is never written.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const forbidden of [
      "pluginAccessGrants",
      "pluginRefreshGrants",
      "pluginOAuthAuthorizations",
      "upsertPluginAuthorizationScope",
      "requirePluginDb",
      "getTestDb",
    ]) {
      expect(code, forbidden).not.toContain(forbidden);
    }
  });
});

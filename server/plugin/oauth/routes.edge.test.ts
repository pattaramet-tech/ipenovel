import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Express } from "express";
import express from "express";
import { createServer, type Server } from "node:http";

// Flag-ON edge behavior that never needs a database: RFC 8414 metadata
// shape, the RFC 9728 protected-resource document (R4A), the
// unauthenticated 401+WWW-Authenticate at the MCP edge, and the
// unauthenticated invalid_client at the token endpoint (client credentials
// are checked before any DB round trip). These tests intentionally run with
// no DATABASE_URL - any accidental DB touch fails loudly.
const envSetup = vi.hoisted(() => {
  process.env.PLUGIN_FOUNDATION_ENABLED = "true";
  process.env.JWT_SECRET ??= "plugin-edge-test-secret-0123456789abcdef";
  process.env.VITE_APP_ID ??= "ipenovel-plugin-edge-app";
  process.env.PLUGIN_PUBLIC_BASE_URL = "https://ipenovel.example";
});
void envSetup;

import { ENV } from "../../_core/env";
import { PLUGIN_PERMISSION_SCOPES } from "../controlPlane";
import { registerPluginFoundationRoutes } from "./routes";

let server: Server | undefined;
let baseUrl = "";

beforeAll(async () => {
  const app: Express = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false }));
  registerPluginFoundationRoutes(app);
  await new Promise<void>(resolve => {
    server = createServer(app);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no test server address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server ? server.close(error => (error ? reject(error) : resolve())) : resolve()
  );
});

describe("plugin edge behavior (flag on, no DB)", () => {
  it("serves RFC 8414 metadata derived from PLUGIN_PUBLIC_BASE_URL", async () => {
    const response = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe("https://ipenovel.example");
    expect(metadata.authorization_endpoint).toBe("https://ipenovel.example/api/plugin/oauth/authorize");
    expect(metadata.token_endpoint).toBe("https://ipenovel.example/api/plugin/oauth/token");
    expect(metadata.revocation_endpoint).toBe("https://ipenovel.example/api/plugin/oauth/revoke");
    expect(metadata.response_types_supported).toEqual(["code"]);
    expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    // IPE-PLUGIN-002B/002C/002D: the thirteen scopes of 001B-001E, the three catalog read scopes, the two catalog write scopes and the binding scope.
    expect([...(metadata.scopes_supported as string[])].sort()).toEqual([
      "catalog:read",
      "catalog:write",
      "chapter:read",
      "checker:read",
      "checker:run",
      "draft:read",
      "draft:write",
      "episode:read",
      "episode:write",
      "episode_content:read",
      "identity:read",
      "novel:read",
      "pack:read",
      "review:read",
      "review:write",
      "story:read",
      "story:write",
      "workspace:read",
      "workspace:write",
    ]);
  });

  it("rejects MCP calls without a bearer token with 401 + WWW-Authenticate (no DB access)", async () => {
    const response = await fetch(`${baseUrl}/api/plugin/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
    expect(response.headers.get("www-authenticate")).toContain('scope="identity:read"');
  });

  // R4A: the MCP endpoint is an OAuth resource server (RFC 9728). Its
  // document is served at the path-aware URL of the endpoint and at the root.
  it.each([
    "/.well-known/oauth-protected-resource/api/plugin/mcp",
    "/.well-known/oauth-protected-resource",
  ])("serves the RFC 9728 protected-resource document at %s", async route => {
    const response = await fetch(`${baseUrl}${route}`);
    expect(response.status).toBe(200);
    const document = (await response.json()) as Record<string, unknown>;
    // The identifier the client echoes back as `resource`, the authorization
    // server, and every scope the endpoint can ask for.
    expect(document.resource).toBe("https://ipenovel.example/api/plugin/mcp");
    expect(document.authorization_servers).toEqual(["https://ipenovel.example"]);
    expect(document.bearer_methods_supported).toEqual(["header"]);
    expect([...(document.scopes_supported as string[])].sort()).toEqual([...PLUGIN_PERMISSION_SCOPES].sort());
    expect(PLUGIN_PERMISSION_SCOPES).toHaveLength(19);
    // The listed authorization server is exactly the issuer its own metadata
    // publishes - a client accepts the list only on that match.
    const asMetadata = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as {
      issuer: string;
      scopes_supported: string[];
    };
    expect(document.authorization_servers).toEqual([asMetadata.issuer]);
    expect(document.scopes_supported).toEqual(asMetadata.scopes_supported);
  });

  it("the 401 challenge names the protected-resource document and the first scope", async () => {
    const response = await fetch(`${baseUrl}/api/plugin/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer realm="ipenovel-plugin", resource_metadata="https://ipenovel.example/.well-known/oauth-protected-resource/api/plugin/mcp", scope="identity:read"'
    );
    // ... and that URL is one the server actually serves.
    expect((await fetch(`${baseUrl}/.well-known/oauth-protected-resource/api/plugin/mcp`)).status).toBe(200);
  });

  it("without PLUGIN_PUBLIC_BASE_URL there is no document to point at: both well-known URLs 404 and the challenge names no metadata URL", async () => {
    const configured = ENV.pluginPublicBaseUrl;
    ENV.pluginPublicBaseUrl = "";
    try {
      for (const route of [
        "/.well-known/oauth-protected-resource/api/plugin/mcp",
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-authorization-server",
      ]) {
        expect((await fetch(`${baseUrl}${route}`)).status, route).toBe(404);
      }
      const response = await fetch(`${baseUrl}/api/plugin/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(response.status).toBe(401);
      const challenge = response.headers.get("www-authenticate") ?? "";
      expect(challenge).not.toContain("resource_metadata");
      // The scope hint stays, and the challenge is never a bare or malformed value.
      expect(challenge).toBe('Bearer realm="ipenovel-plugin", scope="identity:read"');
    } finally {
      ENV.pluginPublicBaseUrl = configured;
    }
  });

  it("rejects a bearer-less token request with invalid_client before any DB access", async () => {
    const response = await fetch(`${baseUrl}/api/plugin/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code", code: "x", code_verifier: "y", redirect_uri: "https://x.example/cb" }),
    });
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: string; error_description: string };
    expect(body.error).toBe("invalid_client");
    // Deterministic sanitized description - never request-derived text.
    expect(body.error_description).toBe("Client authentication failed.");
  });

  it("answers a token request for an unsupported grant type with a fixed error", async () => {
    const basic = Buffer.from("plg_x:secret").toString("base64");
    const response = await fetch(`${baseUrl}/api/plugin/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Basic ${basic}` },
      body: JSON.stringify({ grant_type: "password", username: "a", password: "b" }),
    });
    // This reaches the DB path only in an integration run; without a
    // DATABASE_URL the failure is a sanitized server_error, never a leak.
    const body = (await response.json()) as { error: string };
    expect(["unsupported_grant_type", "invalid_client", "server_error"]).toContain(body.error);
  });
});

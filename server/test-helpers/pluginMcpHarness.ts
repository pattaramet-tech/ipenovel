import express, { type Express } from "express";
import { createServer, type Server } from "node:http";
import { COOKIE_NAME } from "@shared/const";
import { pluginOAuthClients } from "../../drizzle/schema";
import { sdk } from "../_core/sdk";
import { registerPluginFoundationRoutes } from "../plugin/oauth/routes";
import { computePkceS256Challenge, generatePluginOpaqueToken, hashPluginSecret } from "../plugin/crypto";
import { getTestDb } from "./testDb";
import { uniqueTestTag, type TestUserFixture } from "./fixtures";

/**
 * The real plugin surface for an integration suite, on a throwaway port: the
 * OAuth routes (authorize -> consent -> token) and the MCP endpoint, exactly
 * as the server mounts them, against the test database. One harness is one
 * server; a suite that needs a second server (a "restart") creates another.
 *
 * The test file must switch the plugin foundation on BEFORE this module is
 * imported - the same hoisted env setup the other plugin suites use:
 *
 *   const envSetup = vi.hoisted(() => { process.env.PLUGIN_FOUNDATION_ENABLED = "true"; ... });
 */

export const PLUGIN_TEST_REDIRECT_URI = "https://chatgpt.example/callback";

export type PluginTestClient = { clientId: string; clientSecret: string };

export type McpBody = Record<string, unknown> & {
  result?: {
    content?: Array<{ text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
    tools?: Array<Record<string, unknown>>;
    _meta?: Record<string, unknown>;
  };
  error?: { code?: number; message?: string; data?: { reason?: string } };
};

export type ToolRead = {
  /** structuredContent of a successful call; { code } of an in-band conflict. */
  result: Record<string, unknown> | null;
  /** In-band failure marker: "NOT_FOUND" | "CONFLICT", or HTTP_<status>. */
  marker: string | null;
  /** Protocol-level failure reason: "INVALID_PARAMS" | "CATALOG_FORBIDDEN" | ... and "INSUFFICIENT_SCOPE" (in-band since R4A). */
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
  if (isError && structured?.code === "INSUFFICIENT_SCOPE") {
    return { result: null, marker: null, errorCode: "INSUFFICIENT_SCOPE", wire };
  }
  return { result: structured, marker: isError ? text : null, errorCode: null, wire };
}

/** The error message of a protocol-level failure. */
export function pluginTestErrorMessage(read: ToolRead): string {
  return String((JSON.parse(read.wire || "{}").error as { message?: string } | undefined)?.message ?? "");
}

/** The one Bearer challenge a scope denial carries, without its quotes. */
export function pluginTestChallenge(read: ToolRead): string {
  const body = JSON.parse(read.wire || "{}") as { result?: { _meta?: Record<string, unknown> } };
  const challenges = body.result?._meta?.["mcp/www_authenticate"];
  return String((Array.isArray(challenges) ? challenges[0] : challenges) ?? "").replace(/^'|'$/g, "");
}

/** The value of one parameter of a Bearer challenge. */
export function pluginTestChallengeParam(challenge: string, name: string): string | null {
  const match = new RegExp(`(?:^|[ , ])${name}="([^"]*)"`).exec(challenge);
  return match ? match[1] : null;
}

export function createPluginMcpHarness() {
  let server: Server | undefined;
  let baseUrl = "";
  const clientIds: string[] = [];

  async function start(): Promise<string> {
    const app: Express = express();
    app.use(express.json({ limit: "4mb" }));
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
    return baseUrl;
  }

  async function stop(): Promise<void> {
    await new Promise<void>((resolve, reject) =>
      server ? server.close(error => (error ? reject(error) : resolve())) : resolve()
    );
    server = undefined;
  }

  async function createTestPluginClient(allowedScopes: string, prefix = "cli"): Promise<PluginTestClient> {
    const clientId = `plg_${uniqueTestTag(prefix)}`;
    const clientSecret = generatePluginOpaqueToken();
    await getTestDb().insert(pluginOAuthClients).values({
      clientId,
      clientSecretHash: hashPluginSecret(clientSecret),
      name: `Test client ${clientId}`,
      redirectUris: JSON.stringify([PLUGIN_TEST_REDIRECT_URI]),
      allowedScopes,
    });
    clientIds.push(clientId);
    return { clientId, clientSecret };
  }

  async function sessionCookie(user: TestUserFixture, label: string): Promise<string> {
    const token = await sdk.signSession({
      openId: user.openId,
      appId: process.env.VITE_APP_ID ?? "",
      name: `${label} ${user.id}`,
    });
    return `${COOKIE_NAME}=${token}`;
  }

  async function mcp(accessToken: string, method: string, params?: Record<string, unknown>): Promise<{ status: number; body: McpBody | null }> {
    const response = await fetch(`${baseUrl}/api/plugin/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });
    return { status: response.status, body: (await response.json()) as McpBody };
  }

  async function callTool(accessToken: string, name: string, args: Record<string, unknown> = {}): Promise<ToolRead> {
    return readTool(await mcp(accessToken, "tools/call", { name, arguments: args }));
  }

  /** A successful call's structured result; fails the test on any other outcome. */
  async function ok(accessToken: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const read = await callTool(accessToken, name, args);
    if (read.result === null || read.marker !== null || read.errorCode !== null) {
      throw new Error(`${name} did not succeed: ${read.errorCode ?? read.marker ?? "no result"} ${pluginTestErrorMessage(read)}`);
    }
    return read.result;
  }

  async function listTools(accessToken: string): Promise<Array<Record<string, unknown>>> {
    const response = await mcp(accessToken, "tools/list");
    return response.body?.result?.tools ?? [];
  }

  /** GET /api/plugin/oauth/authorize as the signed-in user: the consent page, or the JSON error the endpoint answers with. */
  async function beginAuthorize(
    user: TestUserFixture,
    client: PluginTestClient,
    scope: string,
    state: string,
    label = "plugin"
  ) {
    const verifier = generatePluginOpaqueToken();
    const challenge = computePkceS256Challenge(verifier);
    const response = await fetch(
      `${baseUrl}/api/plugin/oauth/authorize?${new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: PLUGIN_TEST_REDIRECT_URI,
        response_type: "code",
        response_mode: "query",
        scope,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
      })}`,
      { headers: { cookie: await sessionCookie(user, label) }, redirect: "manual" }
    );
    const html = response.status === 200 ? await response.text() : "";
    const error = response.status === 200 ? null : ((await response.json().catch(() => ({}))) as { error?: string }).error ?? null;
    return { response, verifier, html, error };
  }

  /**
   * One real authorize -> consent -> token flow. A declined consent stops at
   * the redirect (no code to exchange) and returns that redirect's location.
   */
  async function consent(
    user: TestUserFixture,
    client: PluginTestClient,
    scope: string,
    decision: "approve" | "deny" = "approve",
    label = "plugin"
  ): Promise<{ accessToken: string; refreshToken: string; scope: string; consentHtml: string; redirect: string }> {
    const state = uniqueTestTag("state");
    const { response, verifier, html } = await beginAuthorize(user, client, scope, state, label);
    if (response.status !== 200) throw new Error(`authorize answered ${response.status}: ${response.headers.get("location") ?? ""}`);
    const csrfToken = /name="csrfToken" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const consentResponse = await fetch(`${baseUrl}/api/plugin/oauth/authorize/consent`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: `${await sessionCookie(user, label)}; plugin_oauth_consent_csrf=${csrfToken}`,
      },
      body: new URLSearchParams({ state, csrfToken, decision }).toString(),
      redirect: "manual",
    });
    const redirect = consentResponse.headers.get("location") ?? "";
    const code = new URL(redirect).searchParams.get("code");
    if (decision === "deny") {
      return { accessToken: "", refreshToken: "", scope: "", consentHtml: html, redirect };
    }
    if (!code) throw new Error(`consent produced no code (status ${consentResponse.status})`);
    const tokenResponse = await fetch(`${baseUrl}/api/plugin/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`,
      },
      body: JSON.stringify({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: PLUGIN_TEST_REDIRECT_URI }),
    });
    if (tokenResponse.status !== 200) throw new Error(`token answered ${tokenResponse.status}: ${await tokenResponse.text()}`);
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
  async function refresh(client: PluginTestClient, refreshToken: string): Promise<{ status: number; body: Record<string, unknown> }> {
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

  return {
    start,
    stop,
    get baseUrl() {
      return baseUrl;
    },
    clientIds,
    createTestPluginClient,
    consent,
    refresh,
    mcp,
    callTool,
    ok,
    listTools,
  };
}

export type PluginMcpHarness = ReturnType<typeof createPluginMcpHarness>;

/** A scope string in canonical form, so two grants of the same scopes compare equal. */
export function sortedScopes(scope: string): string[] {
  return scope.split(/\s+/).filter(Boolean).sort();
}

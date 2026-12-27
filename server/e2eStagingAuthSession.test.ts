/**
 * IPE-STAGING-AUTH-01 — session verification behind the E2E auth gates.
 *
 * Covers the four session classes the work order names (valid, expired,
 * anonymous, wrong role) for both consumers of a storage state:
 *   - scripts/lib/storageStateSession.mjs (capture script + staging gate)
 *   - e2e/support/session.ts (Playwright smoke assertions), pinned here to
 *     the .mjs implementation so the two cannot drift.
 * and, for IPE-SESSION-01, the reader-slot check that follows a valid
 * auth.me: the same cookies ask auth.sessions.list for the one current row,
 * which must be active.
 *
 * IPE-SESSION-01-R1A: the local session matrix (scripts/e2e-local-session-
 * matrix.mjs) opts its server child alone into READER_SESSION_CONTROLS, the
 * switch under which the SDK adopts a v1 fixture cookie into a registry row;
 * without it every valid fixture state was refused with session_slot_missing.
 *
 * The network cases run against a real local node:http server, so the exact
 * Cookie header the verification sends is asserted, not mocked. No browser,
 * no real session and no database is needed; the browser-side behaviour of
 * the assertions is exercised by e2e/staging-auth-session.local-fixture.spec.ts.
 */
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME } from "../shared/const";
import type { StorageKind } from "../scripts/lib/storageStateSession.mjs";
import {
  ALLOWED_ROLES,
  AUTH_ME_PATH,
  defaultStatePathFor,
  githubSecretNameFor,
  isRepoSlug,
  parseSessionUser,
  publishStorageStateSecret,
  requiredRolesLabel,
  resolveCaptureTarget,
  roleAllowedFor,
  SESSION_COOKIE_NAME,
  sessionStatus,
  SESSIONS_LIST_PATH,
  stagingCaptureCommand,
  STORAGE_KINDS,
  verifyCaptureEnvironment,
  verifyStorageStateSession,
} from "../scripts/lib/storageStateSession.mjs";
import * as specSession from "../e2e/support/session";

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0); // 2026-11-29T12:00:00Z
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_MS = 60_000;
const STAGING_URL = "https://production-staging.ipenovel.com";
const SECRET = "s3cr3t-token-value-xyz";

type Cookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
};

function stateWithCookie(overrides: Partial<Cookie> = {}, host = "127.0.0.1") {
  const secure = host !== "127.0.0.1";
  const cookie: Cookie = {
    name: "app_session_id",
    value: SECRET,
    domain: host,
    path: "/",
    expires: NOW / 1000 + 30 * DAY_MS / 1000,
    httpOnly: true,
    secure,
    sameSite: "Lax",
    ...overrides,
  };
  return { cookies: [cookie], origins: [] };
}

/** A state as captured on the staging host. */
const stagingState = (overrides: Partial<Cookie> = {}) =>
  stateWithCookie(overrides, "production-staging.ipenovel.com");

function signedIn(role: string, id = 7) {
  return { result: { data: { json: { id, role, name: "Staging Tester" } } } };
}

const ANONYMOUS = { result: { data: { json: null } } };

/** One registry row as auth.sessions.list returns it (sessionRegistry.listUserSessions). */
function sessionRow(overrides: object = {}) {
  return {
    id: 11,
    status: "active",
    loginAt: "2026-11-29T10:00:00.000Z",
    lastSeenAt: "2026-11-29T11:59:00.000Z",
    clientLabel: "Chrome - macOS",
    createdVia: "google",
    current: true,
    ...overrides,
  };
}

/** The auth.sessions.list envelope, as the server answers it. */
const sessionsList = (sessions: unknown[], readerSessionControls = true) => ({
  result: { data: { json: { readerSessionControls, sessions } } },
});

/** The caller's own session, holding an active slot. */
const activeList = () => sessionsList([sessionRow()]);

// --- real local HTTP servers -------------------------------------------------

async function listen(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
) {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>(resolve => server.close(() => resolve())),
  };
}

type Reply = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> };

/**
 * Answers one tRPC procedure. Sees the request (so a test can echo it back)
 * and the response (so it can take the response over). Returns null when it
 * has already handled the response itself.
 */
type Responder = (
  req: http.IncomingMessage,
  res: http.ServerResponse
) => Reply | null | Promise<Reply | null>;

type Seen = { method: string; url: string; cookie: string | undefined };

/**
 * tRPC stand-in: records every request and routes by procedure path, so
 * auth.me and auth.sessions.list can each answer their own way. Any other
 * path - a redirect target, for instance - is a 404 that lands in `seen`.
 */
async function startTrpcServer(routes: { me: Responder; list: Responder }) {
  const seen: Seen[] = [];
  const server = await listen(async (req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", cookie: req.headers.cookie });
    const responder =
      req.url === AUTH_ME_PATH ? routes.me : req.url === SESSIONS_LIST_PATH ? routes.list : null;
    if (!responder) {
      res.writeHead(404);
      res.end();
      return;
    }
    const reply = await responder(req, res);
    if (reply === null) return;
    res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
    res.end(reply.raw ?? JSON.stringify(reply.body));
  });
  return { ...server, seen };
}

const urls = (server: { seen: Seen[] }) => server.seen.map(request => request.url);

/** What a passing verification asks for, in order. */
const ME_THEN_LIST = [AUTH_ME_PATH, SESSIONS_LIST_PATH];

/** auth.me stand-in with a healthy sessions.list behind it, for cases that end at auth.me. */
const startAuthServer = (me: Responder) =>
  startTrpcServer({ me, list: () => ({ body: activeList() }) });

const servers: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const close of servers) await close();
});

// --- fetch stand-in for the /readyz policy checks ---------------------------

function fakeFetch(impl: (input: URL) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fetchImpl = (async (input: URL | string) => {
    calls.push(String(input));
    return impl(new URL(String(input)));
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const readyz = (environment: string, status = 200) =>
  fakeFetch(() => new Response(JSON.stringify({ status: "ready", environment }), { status }));

const failing = (status: number) => () =>
  fakeFetch(() => new Response("no available server", { status }));

// -----------------------------------------------------------------------------

describe("session helpers agree with the application constants", () => {
  it("uses the application's session cookie name", () => {
    expect(SESSION_COOKIE_NAME).toBe(COOKIE_NAME);
  });

  it("exposes both storage state kinds with disjoint role sets", () => {
    expect([...STORAGE_KINDS]).toEqual(["user", "admin"]);
    expect([...ALLOWED_ROLES.user]).toEqual(["user", "author"]);
    expect([...ALLOWED_ROLES.admin]).toEqual(["admin"]);
    expect(roleAllowedFor("user", "admin")).toBe(false);
    expect(roleAllowedFor("user", "author")).toBe(true);
    expect(roleAllowedFor("admin", "user")).toBe(false);
    expect(roleAllowedFor("admin", "author")).toBe(false);
    expect(roleAllowedFor("admin", "admin")).toBe(true);
    expect(() => roleAllowedFor("editor" as unknown as StorageKind, "admin")).toThrow(
      /Unknown storage state kind/
    );
  });
});

describe("parseSessionUser (.mjs) and the Playwright helper stay identical", () => {
  const cases: Array<[string, unknown]> = [
    ["authenticated", signedIn("user")],
    ["admin", signedIn("admin", 1)],
    ["anonymous", ANONYMOUS],
    ["tRPC error", { error: { message: "boom", code: "INTERNAL_SERVER_ERROR" } }],
    ["null body", null],
    ["html body", "<html>502 Bad Gateway</html>"],
    ["empty object", {}],
    ["missing json key", { result: { data: { text: "x" } } }],
    ["user without role", { result: { data: { json: { id: 1 } } } }],
    ["user with string id", { result: { data: { json: { id: "1", role: "user" } } } }],
    ["user with empty role", { result: { data: { json: { id: 1, role: "" } } } }],
  ];

  const settle = (fn: () => unknown) => {
    try {
      return { value: fn() };
    } catch (error) {
      return { error: (error as Error).message };
    }
  };

  for (const [label, body] of cases) {
    it(`agrees on: ${label}`, () => {
      expect(settle(() => specSession.parseSessionUser(body))).toEqual(
        settle(() => parseSessionUser(body))
      );
    });
  }

  it("returns { id, role } for a signed-in caller and null for anonymous", () => {
    expect(parseSessionUser(signedIn("author", 42))).toEqual({ id: 42, role: "author" });
    expect(parseSessionUser(ANONYMOUS)).toBeNull();
  });

  it("refuses to read a broken auth endpoint as signed out", () => {
    expect(() => parseSessionUser({ error: {} })).toThrow(/tRPC error/);
    expect(() => parseSessionUser("<html>")).toThrow(/unexpected body/);
    expect(() => parseSessionUser({ result: { data: { json: { id: 1 } } } })).toThrow(
      /unexpected user shape/
    );
  });

  it("keeps role policy and wording in sync", () => {
    expect({ ...specSession.ALLOWED_SESSION_ROLES }).toEqual({
      user: [...ALLOWED_ROLES.user],
      admin: [...ALLOWED_ROLES.admin],
    });
    for (const kind of ["user", "admin"] as const) {
      expect(specSession.requiredRolesLabel(kind)).toBe(requiredRolesLabel(kind));
      expect(specSession.stagingCaptureCommand(kind)).toBe(stagingCaptureCommand(kind));
    }
  });

  it("names the staging capture as a plain node command in both implementations", () => {
    expect(stagingCaptureCommand("user")).toBe(
      "node scripts/e2e-capture-auth.mjs --role=user --base-url=https://production-staging.ipenovel.com"
    );
    expect(stagingCaptureCommand("admin")).toBe(
      "node scripts/e2e-capture-auth.mjs --role=admin --base-url=https://production-staging.ipenovel.com"
    );
    // The script must accept exactly what the command passes, in either argument form.
    for (const kind of ["user", "admin"] as const) {
      const [runner, script, ...args] = stagingCaptureCommand(kind).split(" ");
      expect(runner).toBe("node");
      expect(script).toBe("scripts/e2e-capture-auth.mjs");
      expect(args).toEqual([`--role=${kind}`, "--base-url=https://production-staging.ipenovel.com"]);
    }
  });
});

describe("sessionStatus reads expiry from the state file alone", () => {
  const staging = new URL(STAGING_URL);

  it("expired: the cookie's expiry is in the past", () => {
    const state = stagingState({ expires: NOW / 1000 - 5 * DAY_MS / 1000 });
    const status = sessionStatus(state, staging, NOW);
    expect(status.status).toBe("expired");
    expect(status.expiresAtMs).toBe(NOW - 5 * DAY_MS);
    expect(status.remainingMs).toBe(-5 * DAY_MS);
  });

  it("expiring: still valid, but less life than the caller needs", () => {
    const state = stagingState({ expires: NOW / 1000 + 10 * MIN_MS / 1000 });
    expect(sessionStatus(state, staging, NOW).status).toBe("ok");
    expect(sessionStatus(state, staging, NOW, { minRemainingMs: 30 * MIN_MS }).status).toBe(
      "expiring"
    );
  });

  it("ok: enough life for the caller", () => {
    const state = stagingState({ expires: NOW / 1000 + 29 * DAY_MS / 1000 });
    const status = sessionStatus(state, staging, NOW, { minRemainingMs: 30 * MIN_MS });
    expect(status).toMatchObject({ status: "ok", remainingMs: 29 * DAY_MS });
  });

  it("ok with unknown expiry for a browser-session cookie (expires -1)", () => {
    const status = sessionStatus(stagingState({ expires: -1 }), staging, NOW);
    expect(status).toMatchObject({ status: "ok", expiresAtMs: null, remainingMs: null });
  });

  it("missing: no session cookie for this URL", () => {
    expect(sessionStatus({ cookies: [], origins: [] }, staging, NOW).status).toBe("missing");
    for (const empty of [null, undefined]) {
      expect(sessionStatus(empty, staging, NOW).status).toBe("missing");
    }
    expect(sessionStatus(stagingState({ name: "other_session" }), staging, NOW).status).toBe(
      "missing"
    );
    expect(
      sessionStatus(stagingState({ domain: "r2-preview.ipenovel.com" }), staging, NOW).status
    ).toBe("missing");
  });

  it("reports the earliest expiry among several live session cookies", () => {
    const first = stagingState().cookies[0];
    const later = { ...first, expires: NOW / 1000 + 20 * DAY_MS / 1000 };
    expect(
      sessionStatus({ cookies: [later, first], origins: [] }, staging, NOW).expiresAtMs
    ).toBe(NOW + 20 * DAY_MS);
  });

  it("applies cookie domain, path and secure rules", () => {
    const statusFor = (overrides: Partial<Cookie>, url: URL) =>
      sessionStatus(stagingState(overrides), url, NOW).status;

    expect(statusFor({ domain: ".ipenovel.com" }, staging)).toBe("ok");
    expect(statusFor({ domain: "ipenovel.com" }, staging)).toBe("ok");
    expect(statusFor({ domain: "www.ipenovel.com" }, staging)).toBe("missing");
    expect(statusFor({ path: "/api" }, new URL(`${STAGING_URL}/api/trpc/auth.me`))).toBe("ok");
    expect(statusFor({ path: "/api" }, new URL(`${STAGING_URL}/cart`))).toBe("missing");
    expect(statusFor({ path: "/cart" }, new URL(`${STAGING_URL}/cart/checkout`))).toBe("ok");
    // A Secure cookie is never sent over plain http.
    expect(statusFor({}, new URL("http://production-staging.ipenovel.com/cart"))).toBe("missing");
  });
});

describe("verifyStorageStateSession against a real local auth.me", () => {
  const verify = (server: { baseURL: string }, kind: "user" | "admin", extra: object = {}) =>
    verifyStorageStateSession({
      storageState: stateWithCookie(),
      baseURL: server.baseURL,
      kind,
      now: NOW,
      ...extra,
    });
  const failure = (verdict: Awaited<ReturnType<typeof verify>>) =>
    verdict.ok ? "" : verdict.message;

  it("valid: sends exactly the session cookie to auth.me and the list, returns the user", async () => {
    const server = await startAuthServer(() => ({ body: signedIn("user", 7) }));
    servers.push(server.close);

    expect(await verify(server, "user")).toEqual({
      ok: true,
      user: { id: 7, role: "user" },
      expiresAtMs: NOW + 30 * DAY_MS,
    });
    const sent = { method: "GET", cookie: `app_session_id=${SECRET}` };
    expect(server.seen).toEqual([
      { ...sent, url: AUTH_ME_PATH },
      { ...sent, url: SESSIONS_LIST_PATH },
    ]);
  });

  it("valid admin: an admin session satisfies the admin state", async () => {
    const server = await startAuthServer(() => ({ body: signedIn("admin", 1) }));
    servers.push(server.close);

    expect(await verify(server, "admin")).toEqual({
      ok: true,
      user: { id: 1, role: "admin" },
      expiresAtMs: NOW + 30 * DAY_MS,
    });
    expect(urls(server)).toEqual(ME_THEN_LIST);
  });

  it("valid reader: an author session satisfies the user state", async () => {
    const server = await startAuthServer(() => ({ body: signedIn("author", 3) }));
    servers.push(server.close);

    expect(await verify(server, "user")).toMatchObject({ ok: true, user: { role: "author" } });
  });

  it("anonymous: the server answers null for an expired or revoked session", async () => {
    const server = await startAuthServer(() => ({ body: ANONYMOUS }));
    servers.push(server.close);

    const verdict = await verify(server, "user", { label: "E2E_STAGING_USER_STORAGE_STATE_B64" });
    expect(verdict).toMatchObject({ ok: false, code: "anonymous" });
    expect(failure(verdict)).toContain("E2E_STAGING_USER_STORAGE_STATE_B64");
    // The JWT inside the cookie can be past its exp while the cookie itself
    // is not: the request must be made, only the server knows.
    expect(server.seen).toHaveLength(1);
  });

  it("wrong role: a reader session cannot stand in for the admin state", async () => {
    const server = await startAuthServer(() => ({ body: signedIn("user", 7) }));
    servers.push(server.close);

    const verdict = await verify(server, "admin");
    expect(verdict).toMatchObject({ ok: false, code: "wrong_role" });
    expect(failure(verdict)).toContain("signed in as 'user'");
    expect(failure(verdict)).toContain("an admin account");
  });

  it("wrong role: an author session cannot stand in for the admin state", async () => {
    const server = await startAuthServer(() => ({ body: signedIn("author", 7) }));
    servers.push(server.close);

    expect(await verify(server, "admin")).toMatchObject({ ok: false, code: "wrong_role" });
  });

  it("wrong role: an admin session cannot stand in for the user state", async () => {
    const server = await startAuthServer(() => ({ body: signedIn("admin", 1) }));
    servers.push(server.close);

    expect(await verify(server, "user")).toMatchObject({ ok: false, code: "wrong_role" });
  });

  it("expired: refused from the file alone, without contacting the server", async () => {
    const server = await startAuthServer(() => ({ body: signedIn("user", 7) }));
    servers.push(server.close);

    const verdict = await verifyStorageStateSession({
      storageState: stateWithCookie({ expires: NOW / 1000 - 5 * DAY_MS / 1000 }),
      baseURL: server.baseURL,
      kind: "user",
      now: NOW,
    });
    expect(verdict).toMatchObject({ ok: false, code: "session_expired" });
    expect(failure(verdict)).toContain("2026-11-24T12:00:00.000Z");
    expect(server.seen).toHaveLength(0);
  });

  it("expiring: refused when the state cannot outlive the run", async () => {
    const server = await startAuthServer(() => ({ body: signedIn("user", 7) }));
    servers.push(server.close);

    const verdict = await verifyStorageStateSession({
      storageState: stateWithCookie({ expires: NOW / 1000 + 10 * MIN_MS / 1000 }),
      baseURL: server.baseURL,
      kind: "user",
      now: NOW,
      minRemainingMs: 30 * MIN_MS,
    });
    expect(verdict).toMatchObject({ ok: false, code: "session_expiring" });
    expect(failure(verdict)).toContain("10 min");
    expect(server.seen).toHaveLength(0);
  });

  it("missing: no session cookie in the state", async () => {
    const server = await startAuthServer(() => ({ body: signedIn("user", 7) }));
    servers.push(server.close);

    const verdict = await verifyStorageStateSession({
      storageState: { cookies: [], origins: [] },
      baseURL: server.baseURL,
      kind: "user",
      now: NOW,
    });
    expect(verdict).toMatchObject({ ok: false, code: "session_missing" });
    expect(server.seen).toHaveLength(0);
  });

  it("unreachable: a closed port is never read as anonymous", async () => {
    const server = await startAuthServer(() => ({ body: signedIn("user", 7) }));
    const { baseURL } = server;
    await server.close();

    const verdict = await verify({ baseURL }, "user");
    expect(verdict).toMatchObject({ ok: false, code: "auth_me_unreachable" });
  });

  it("unreachable: HTTP 500 and a tRPC error are never read as anonymous", async () => {
    const error = { error: { message: "db down", code: "INTERNAL_SERVER_ERROR" } };
    const failingServer = await startAuthServer(() => ({ status: 500, body: error }));
    servers.push(failingServer.close);
    expect(await verify(failingServer, "user")).toMatchObject({
      ok: false,
      code: "auth_me_unreachable",
    });

    const errored = await startAuthServer(() => ({ body: error }));
    servers.push(errored.close);
    expect(await verify(errored, "user")).toMatchObject({
      ok: false,
      code: "auth_me_unreachable",
    });
  });

  it("never exposes the cookie value in a verdict", async () => {
    const replies: Reply[] = [
      { body: ANONYMOUS },
      { body: signedIn("admin", 1) },
      { status: 500 },
      { raw: "<html>" },
    ];
    for (const reply of replies) {
      const server = await startAuthServer(() => reply);
      servers.push(server.close);
      const verdict = await verify(server, "user");
      expect(JSON.stringify(verdict)).not.toContain(SECRET);
    }
  });
});

describe("verifyStorageStateSession confirms the reader slot with auth.sessions.list", () => {
  /** A signed-in reader (auth.me OK) in front of whatever the list answers. */
  const server = async (list: Responder, me: Responder = () => ({ body: signedIn("user", 7) })) => {
    const started = await startTrpcServer({ me, list });
    servers.push(started.close);
    return started;
  };
  const verify = (target: { baseURL: string }, kind: "user" | "admin" = "user") =>
    verifyStorageStateSession({
      storageState: stateWithCookie(),
      baseURL: target.baseURL,
      kind,
      now: NOW,
    });
  /** Verifies a reader state against a server whose list answers with `list`. */
  const checked = async (list: Responder) => {
    const target = await server(list);
    const result = await verify(target);
    return { result, target, message: result.ok ? "" : result.message };
  };
  /**
   * The row auth.sessions.list returns for an ADOPTED v1 cookie: what the
   * local matrix server (READER_SESSION_CONTROLS=true) holds for each of its
   * fixture sessions once their first authenticated request has run
   * adoptLegacySession (createdVia "adoption"). The list request itself
   * takes the active-row path, so lastSeenAt is already set.
   */
  const adoptedFixtureRow = (overrides: object = {}) =>
    sessionRow({ clientLabel: "Chrome · Linux", createdVia: "adoption", ...overrides });

  it("valid: the current row is active, beside the account's other active sessions", async () => {
    const target = await server(() => ({
      body: sessionsList([
        sessionRow({ id: 12, loginAt: "2026-11-29T11:30:00.000Z", current: false }),
        sessionRow(),
        sessionRow({ id: 9, lastSeenAt: null, current: false }),
      ]),
    }));

    // The return shape is unchanged: the other sessions are not reported.
    expect(await verify(target)).toEqual({
      ok: true,
      user: { id: 7, role: "user" },
      expiresAtMs: NOW + 30 * DAY_MS,
    });
    expect(urls(target)).toEqual(ME_THEN_LIST);
  });

  it("valid: another device's pending session does not touch the current active row", async () => {
    const { result } = await checked(() => ({
      body: sessionsList([sessionRow({ id: 12, status: "pending_choice", current: false }), sessionRow()]),
    }));
    expect(result).toMatchObject({ ok: true, user: { id: 7, role: "user" } });
  });

  it("valid: a current active row passes whether or not session controls are on", async () => {
    const { result } = await checked(() => ({ body: sessionsList([sessionRow()], false) }));
    expect(result).toMatchObject({ ok: true, user: { id: 7, role: "user" } });
  });

  it("valid admin: the admin state passes with a current active row", async () => {
    const admin = await server(() => ({ body: activeList() }), () => ({ body: signedIn("admin", 1) }));
    expect(await verify(admin, "admin")).toEqual({
      ok: true,
      user: { id: 1, role: "admin" },
      expiresAtMs: NOW + 30 * DAY_MS,
    });
    expect(urls(admin)).toEqual(ME_THEN_LIST);
  });

  it.each([
    ["reader", "user", { id: 7, role: "user" }],
    ["admin", "admin", { id: 1, role: "admin" }],
  ] as const)(
    "local fixture: the row adopted for a v1 cookie is the current active row of the %s state",
    async (_label, kind, user) => {
      const target = await server(
        () => ({ body: sessionsList([adoptedFixtureRow()]) }),
        () => ({ body: signedIn(user.role, user.id) })
      );
      expect(await verify(target, kind)).toEqual({
        ok: true,
        user,
        expiresAtMs: NOW + 30 * DAY_MS,
      });
      expect(urls(target)).toEqual(ME_THEN_LIST);
    }
  );

  it("both requests carry the same scoped cookies, and nothing else", async () => {
    const target = await server(() => ({ body: activeList() }));
    const session = stateWithCookie().cookies[0];
    await verifyStorageStateSession({
      storageState: {
        cookies: [
          // Another cookie that applies to the target: sent with the session cookie.
          { ...session, name: "theme", value: "dark" },
          session,
          // Another host, another path, and already expired: never sent.
          { ...session, name: "other_host", value: "leak", domain: "example.com" },
          { ...session, name: "other_path", value: "leak", path: "/cart" },
          { ...session, name: "expired", value: "leak", expires: NOW / 1000 - 1 },
        ],
        origins: [],
      },
      baseURL: target.baseURL,
      kind: "user",
      now: NOW,
    });
    const header = `theme=dark; app_session_id=${SECRET}`;
    expect(target.seen.map(request => request.cookie)).toEqual([header, header]);
  });

  it("consults the list only after auth.me signed in with the right role", async () => {
    const anonymous = await server(() => ({ body: activeList() }), () => ({ body: ANONYMOUS }));
    expect(await verify(anonymous)).toMatchObject({ ok: false, code: "anonymous" });
    expect(urls(anonymous)).toEqual([AUTH_ME_PATH]);

    const wrongRole = await server(() => ({ body: activeList() }), () => ({ body: signedIn("admin", 1) }));
    expect(await verify(wrongRole)).toMatchObject({ ok: false, code: "wrong_role" });
    expect(urls(wrongRole)).toEqual([AUTH_ME_PATH]);
  });

  it("pending: the current row is pending_choice, so the state cannot run", async () => {
    const { result, message } = await checked(() => ({
      body: sessionsList([sessionRow({ id: 12, current: false }), sessionRow({ status: "pending_choice" })]),
    }));
    expect(result).toMatchObject({ ok: false, code: "session_slot_pending" });
    expect(message).toContain("pending_choice");
  });

  it("unslotted: the current row is unslotted_legacy, so the state cannot read", async () => {
    const { result, message } = await checked(() => ({
      body: sessionsList([sessionRow({ status: "unslotted_legacy" })]),
    }));
    expect(result).toMatchObject({ ok: false, code: "session_legacy_unslotted" });
    expect(message).toContain("unslotted_legacy");
  });

  it.each([
    ["an empty list", sessionsList([])],
    ["an empty list from a server with session controls off", sessionsList([], false)],
    ["only other sessions of the account", sessionsList([sessionRow({ id: 12, current: false })])],
    [
      "other active and pending sessions, none of them current",
      sessionsList([
        sessionRow({ id: 12, current: false }),
        sessionRow({ id: 13, status: "pending_choice", current: false }),
      ]),
    ],
  ] as const)("no current: refused with %s", async (_case, body) => {
    const { result } = await checked(() => ({ body }));
    expect(result).toMatchObject({ ok: false, code: "session_slot_missing" });
  });

  it.each([
    ["a missing row", sessionsList([], false), "session_slot_missing"],
    ["a pending row", sessionsList([adoptedFixtureRow({ status: "pending_choice" })]), "session_slot_pending"],
  ] as const)("admin state too: refused for %s", async (_case, body, code) => {
    // A global admin is never allocated a pending row (IPE-SESSION-01), but
    // that exemption is the registry's: the checker stays role-blind, so an
    // admin state whose current row is missing or pending is refused exactly
    // like a reader's.
    const target = await server(() => ({ body }), () => ({ body: signedIn("admin", 1) }));
    expect(await verify(target, "admin")).toMatchObject({ ok: false, code });
    expect(urls(target)).toEqual(ME_THEN_LIST);
  });

  it.each([
    ["HTTP 500", () => ({ status: 500, body: { error: { json: { message: "db down" } } } }), "HTTP 500"],
    [
      "a tRPC error under HTTP 200",
      () => ({ body: { error: { json: { message: "db down", code: "INTERNAL_SERVER_ERROR" } } } }),
      "tRPC error",
    ],
    [
      "UNAUTHORIZED right after a valid auth.me",
      () => ({
        status: 401,
        body: { error: { json: { message: "Please login (10001)", code: "UNAUTHORIZED" } } },
      }),
      "HTTP 401",
    ],
  ] as const)("error: %s from the list is never read as a valid slot", async (_case, list, reason) => {
    const { result, message } = await checked(list);
    expect(result).toMatchObject({ ok: false, code: "sessions_list_unreachable" });
    expect(message).toContain(reason);
  });

  it("redirect: refused and never followed, so the cookie stays on the target", async () => {
    const { result, message, target } = await checked(() => ({
      status: 302,
      headers: { location: "/login" },
    }));
    expect(result).toMatchObject({ ok: false, code: "sessions_list_unreachable" });
    expect(message).toContain("redirect");
    // A follow would have requested /login with the cookie.
    expect(urls(target)).toEqual(ME_THEN_LIST);
  });

  it("unreachable: the list connection dropping is never read as a valid slot", async () => {
    const { result, message } = await checked((_req, res) => {
      res.socket.destroy();
      return null;
    });
    expect(result).toMatchObject({ ok: false, code: "sessions_list_unreachable" });
    // fetch's own text about the dropped connection is not what gets quoted.
    expect(message).toContain("(the request failed)");
  });

  it("times out like auth.me when the list never answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let arrived!: () => void;
      const requested = new Promise<void>(resolve => {
        arrived = resolve;
      });
      const target = await server(() => {
        arrived();
        return new Promise<Reply>(() => {}); // never answers
      });
      const pending = verify(target);
      await requested;
      await vi.advanceTimersByTimeAsync(15_000);
      const result = await pending;
      expect(result).toMatchObject({ ok: false, code: "sessions_list_unreachable" });
      expect(result.ok ? "" : result.message).toContain("timed out");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["an HTML page", () => ({ raw: "<html>502 Bad Gateway</html>" })],
    ["an empty object", () => ({ body: {} })],
    [
      "a list without sessions",
      () => ({ body: { result: { data: { json: { readerSessionControls: true } } } } }),
    ],
    ["sessions that are not an array", () => ({ body: { result: { data: { json: { sessions: {} } } } } })],
    ["a row that is not an object", () => ({ body: { result: { data: { json: { sessions: [null] } } } } })],
    [
      "a row whose current flag is not a boolean",
      () => ({ body: { result: { data: { json: { sessions: [{ id: 11, status: "active", current: "true" }] } } } } }),
    ],
    [
      "two current rows",
      () => ({ body: { result: { data: { json: { sessions: [sessionRow(), sessionRow({ id: 12 })] } } } } }),
    ],
    ["a current row whose id is not a number", () => ({ body: sessionsList([sessionRow({ id: "11" })]) })],
    ["a current row without a status", () => ({ body: sessionsList([sessionRow({ status: undefined })]) })],
    ["a current row with a status the checker cannot name", () => ({ body: sessionsList([sessionRow({ status: "zombie" })]) })],
  ] as const)("malformed: refused with %s", async (_case, list) => {
    const { result } = await checked(list);
    expect(result).toMatchObject({ ok: false, code: "sessions_list_malformed" });
  });

  it("never exposes the cookie value, a response body or a fetch failure in a list verdict", async () => {
    // Any secret a response, or a fetch error, might carry.
    const TOKEN = "sk-test-fetch-token-987";
    const echo = (req: http.IncomingMessage) => String(req.headers.cookie);
    const replies: Responder[] = [
      // An error envelope that quotes the request's cookie.
      req => ({ status: 500, body: { error: { json: { message: `cookie ${echo(req)} token ${TOKEN}` } } } }),
      // A malformed answer that quotes both.
      req => ({ raw: `<html>${echo(req)} ${TOKEN}</html>` }),
      req => ({ body: { result: { data: { json: { readerSessionControls: TOKEN, sessions: [] } } } } }),
      req => ({
        body: {
          result: { data: { json: { sessions: [{ id: 1, status: `${echo(req)} ${TOKEN}`, current: true }] } } },
        },
      }),
      // A dropped connection: fetch's own text is replaced by a fixed phrase.
      (_req, res) => {
        res.socket.destroy();
        return null;
      },
    ];
    for (const list of replies) {
      const { result, message } = await checked(list);
      expect(result.ok).toBe(false);
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain(TOKEN);
      expect(message).not.toContain("app_session_id=");
    }
  });
});

describe("resolveCaptureTarget is default-deny", () => {
  const stagingPolicy = {
    allowed: true,
    target: "staging",
    requireEnvironment: "production-staging",
  };
  const previewPolicy = { allowed: true, target: "preview", requireEnvironment: null };
  const localPolicy = { allowed: true, target: "local", requireEnvironment: null };

  it.each([
    ["https://production-staging.ipenovel.com", stagingPolicy],
    ["https://r2-preview.ipenovel.com", previewPolicy],
    ["http://localhost:3000", localPolicy],
    ["http://127.0.0.1:5173", localPolicy],
    ["https://localhost", localPolicy],
  ])("allows %s", (baseURL, policy) => {
    expect(resolveCaptureTarget(baseURL)).toEqual(policy);
  });

  it.each([
    "https://ipenovel.com",
    "https://www.ipenovel.com",
    "http://ipenovel.com",
    "https://ipenovel.com/",
  ])("always refuses the Production domain %s", baseURL => {
    const policy = resolveCaptureTarget(baseURL);
    expect(policy.allowed).toBe(false);
    expect(policy.allowed ? "" : policy.reason).toMatch(/Production/);
  });

  it.each([
    ["http://production-staging.ipenovel.com", /HTTPS/],
    ["https://production-staging.ipenovel.com:8443", /default HTTPS port/],
    ["http://r2-preview.ipenovel.com", /HTTPS/],
    ["https://evil.example.com", /not an allowed/],
    ["https://production-staging.ipenovel.com.evil.example.com", /not an allowed/],
    ["ftp://localhost", /http or https/],
    ["https://user:pass@production-staging.ipenovel.com", /credentials/],
    ["https://production-staging.ipenovel.com/login", /origin/],
    ["https://production-staging.ipenovel.com?x=1", /origin/],
    ["not a url", /not a valid URL/],
    ["", /not a valid URL/],
  ])("refuses %s", (baseURL, reason) => {
    const policy = resolveCaptureTarget(baseURL);
    expect(policy.allowed).toBe(false);
    expect(policy.allowed ? "" : policy.reason).toMatch(reason);
  });
});

describe("verifyCaptureEnvironment checks /readyz before anything is captured", () => {
  const staging = resolveCaptureTarget("https://production-staging.ipenovel.com");
  const preview = resolveCaptureTarget("https://r2-preview.ipenovel.com");
  const local = resolveCaptureTarget("http://localhost:3000");
  const reason = (result: Awaited<ReturnType<typeof verifyCaptureEnvironment>>) =>
    result.ok ? "" : result.reason;

  it("staging: accepts environment production-staging", async () => {
    const probe = readyz("production-staging");
    expect(
      await verifyCaptureEnvironment(staging, "https://production-staging.ipenovel.com", probe.fetchImpl)
    ).toEqual({ ok: true, environment: "production-staging", warning: "" });
    expect(probe.calls).toEqual(["https://production-staging.ipenovel.com/readyz"]);
  });

  it.each([
    ["production", /environment 'production'/],
    ["preview", /instead of 'production-staging'/],
    ["", /instead of 'production-staging'/],
  ])("staging: refuses environment '%s'", async (environment, expected) => {
    const result = await verifyCaptureEnvironment(
      staging,
      "https://production-staging.ipenovel.com",
      readyz(environment).fetchImpl
    );
    expect(result.ok).toBe(false);
    expect(reason(result)).toMatch(expected);
  });

  it("staging: refuses when /readyz is failing or unreachable", async () => {
    const down = await verifyCaptureEnvironment(
      staging,
      "https://production-staging.ipenovel.com",
      failing(503)().fetchImpl
    );
    expect(down).toMatchObject({ ok: false, reason: expect.stringContaining("HTTP 503") });

    const refused = await verifyCaptureEnvironment(
      staging,
      "https://production-staging.ipenovel.com",
      fakeFetch(() => {
        throw new Error("ECONNREFUSED");
      }).fetchImpl
    );
    expect(refused).toMatchObject({ ok: false, reason: expect.stringContaining("ECONNREFUSED") });
  });

  it("preview: refuses Production, tolerates being scaled to zero", async () => {
    const production = await verifyCaptureEnvironment(
      preview,
      "https://r2-preview.ipenovel.com",
      readyz("production").fetchImpl
    );
    expect(production).toMatchObject({ ok: false, reason: expect.stringContaining("'production'") });

    const down = await verifyCaptureEnvironment(
      preview,
      "https://r2-preview.ipenovel.com",
      failing(503)().fetchImpl
    );
    expect(down).toMatchObject({ ok: true, warning: expect.stringContaining("HTTP 503") });

    const up = await verifyCaptureEnvironment(
      preview,
      "https://r2-preview.ipenovel.com",
      readyz("preview").fetchImpl
    );
    expect(up).toEqual({ ok: true, environment: "preview", warning: "" });
  });

  it("local: no probe at all", async () => {
    const probe = fakeFetch(() => new Response("{}"));
    expect(await verifyCaptureEnvironment(local, "http://localhost:3000", probe.fetchImpl)).toEqual({
      ok: true,
      environment: null,
      warning: "",
    });
    expect(probe.calls).toEqual([]);
  });

  it("works against a real /readyz over HTTP", async () => {
    const server = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ready", environment: "production-staging" }));
    });
    servers.push(server.close);

    expect(await verifyCaptureEnvironment(staging, server.baseURL)).toEqual({
      ok: true,
      environment: "production-staging",
      warning: "",
    });
  });
});

describe("secret and file naming for each capture target", () => {
  it("maps kinds to the GitHub secrets the gates read", () => {
    expect(githubSecretNameFor("staging", "user")).toBe("E2E_PRODUCTION_STAGING_USER_STORAGE_STATE_B64");
    expect(githubSecretNameFor("staging", "admin")).toBe("E2E_PRODUCTION_STAGING_ADMIN_STORAGE_STATE_B64");
    expect(githubSecretNameFor("preview", "user")).toBe("E2E_PREVIEW_USER_STORAGE_STATE_B64");
    expect(githubSecretNameFor("preview", "admin")).toBe("E2E_PREVIEW_ADMIN_STORAGE_STATE_B64");
    expect(githubSecretNameFor("local", "user")).toBeNull();
  });

  it("writes states where the gates and Playwright projects read them", () => {
    expect(defaultStatePathFor("staging", "user")).toBe(".playwright/.auth/staging-user.json");
    expect(defaultStatePathFor("staging", "admin")).toBe(".playwright/.auth/staging-admin.json");
    expect(defaultStatePathFor("preview", "user")).toBe(".playwright/.auth/user.json");
    expect(defaultStatePathFor("preview", "admin")).toBe(".playwright/.auth/admin.json");
  });
});

describe("publishStorageStateSecret hands the state to gh over stdin only", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa01-secret-"));
  afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  type Call = { command: string; args: string[]; cwd?: string };

  /** A recording stand-in for `gh`: captures stdin and exits once stdin is closed. */
  function fakeGh(options: { exitCode?: number; stderr?: string; failToStart?: boolean } = {}) {
    const calls: Call[] = [];
    let received = "";
    const child = new EventEmitter() as EventEmitter & {
      stdin: Writable;
      stderr: PassThrough;
    };
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        received += chunk.toString();
        callback();
      },
    });
    child.stderr = new PassThrough();
    child.stdin.on("finish", () => {
      if (options.failToStart) return;
      setImmediate(() => {
        if (options.stderr) child.stderr.write(options.stderr);
        child.emit("close", options.exitCode ?? 0);
      });
    });
    const spawnImpl = ((command: string, args: string[], spawnOptions: { cwd?: string }) => {
      calls.push({ command, args, cwd: spawnOptions.cwd });
      if (options.failToStart) {
        setImmediate(() => child.emit("error", new Error("spawn gh ENOENT")));
      }
      return child;
    }) as unknown as typeof import("node:child_process").spawn;
    return { spawnImpl, calls, received: () => received };
  }

  function writeState(name: string) {
    const statePath = path.join(tmpDir, name);
    fs.writeFileSync(statePath, `${JSON.stringify(stateWithCookie(), null, 2)}\n`);
    return statePath;
  }

  it("accepts only owner/repo slugs", () => {
    expect(isRepoSlug("pattaramet-tech/ipenovel")).toBe(true);
    expect(isRepoSlug("")).toBe(false);
    expect(isRepoSlug("owner/repo --org evil")).toBe(false);
    expect(isRepoSlug("https://github.com/owner/repo")).toBe(false);
    expect(isRepoSlug(undefined)).toBe(false);
  });

  it("refuses to run gh without a repository slug", async () => {
    const gh = fakeGh();
    const error = await publishStorageStateSecret({
      statePath: writeState("slug.json"),
      secretName: "E2E_PRODUCTION_STAGING_USER_STORAGE_STATE_B64",
      repo: "",
      cwd: tmpDir,
      spawnImpl: gh.spawnImpl,
    });
    expect(error).toMatch(/no repository/);
    expect(gh.calls).toEqual([]);
  });

  it("pipes exactly the base64 of the state file to gh secret set, never the raw value", async () => {
    const statePath = writeState("valid.json");
    const gh = fakeGh();
    const error = await publishStorageStateSecret({
      statePath,
      secretName: "E2E_PRODUCTION_STAGING_ADMIN_STORAGE_STATE_B64",
      repo: "pattaramet-tech/ipenovel",
      cwd: tmpDir,
      spawnImpl: gh.spawnImpl,
    });
    expect(error).toBeNull();
    expect(gh.calls).toEqual([
      {
        command: "gh",
        args: [
          "secret",
          "set",
          "E2E_PRODUCTION_STAGING_ADMIN_STORAGE_STATE_B64",
          "--repo",
          "pattaramet-tech/ipenovel",
        ],
        cwd: tmpDir,
      },
    ]);
    // The secret name and repo travel as arguments; the value only as stdin.
    expect(gh.calls[0].args.join(" ")).not.toContain(SECRET);
    expect(gh.received()).toBe(Buffer.from(fs.readFileSync(statePath)).toString("base64"));
    expect(gh.received()).not.toContain(SECRET);
  });

  it("reports a failing gh with its exit code and stderr tail", async () => {
    const gh = fakeGh({ exitCode: 1, stderr: "HTTP 403: Resource not accessible\n" });
    const error = await publishStorageStateSecret({
      statePath: writeState("denied.json"),
      secretName: "E2E_PRODUCTION_STAGING_USER_STORAGE_STATE_B64",
      repo: "pattaramet-tech/ipenovel",
      cwd: tmpDir,
      spawnImpl: gh.spawnImpl,
    });
    expect(error).toContain("`gh secret set E2E_PRODUCTION_STAGING_USER_STORAGE_STATE_B64` exited 1");
    expect(error).toContain("HTTP 403: Resource not accessible");
  });

  it("reports gh that cannot be started", async () => {
    const gh = fakeGh({ failToStart: true });
    const error = await publishStorageStateSecret({
      statePath: writeState("start.json"),
      secretName: "E2E_PRODUCTION_STAGING_USER_STORAGE_STATE_B64",
      repo: "pattaramet-tech/ipenovel",
      cwd: tmpDir,
      spawnImpl: gh.spawnImpl,
    });
    expect(error).toBe("could not start `gh`: spawn gh ENOENT");
  });

  it("reports a state file that cannot be read", async () => {
    const error = await publishStorageStateSecret({
      statePath: path.join(tmpDir, "missing.json"),
      secretName: "E2E_PRODUCTION_STAGING_USER_STORAGE_STATE_B64",
      repo: "pattaramet-tech/ipenovel",
      cwd: tmpDir,
      spawnImpl: fakeGh().spawnImpl,
    });
    expect(error).toMatch(/could not read .*missing\.json/);
  });
});

describe("gate, capture script and smoke specs are wired to the session checks", () => {
  const repoRoot = path.resolve(__dirname, "..");
  const read = (relative: string) =>
    fs.readFileSync(path.join(repoRoot, relative), "utf8").replace(/\r\n/g, "\n");

  it("staging gate: expiry precheck before waiting, live auth check before any browser test", () => {
    const gate = read("scripts/e2e-production-staging-gate.mjs");
    const staticUser = gate.indexOf('    "user",\n    userState\n  );');
    const staticAdmin = gate.indexOf('    "admin",\n    adminState\n  );');
    const stable = gate.indexOf("await waitForStableStaging();");
    const liveAdmin = gate.lastIndexOf("await precheckLiveSession(");
    const firstProject = gate.indexOf('runProject("public")');

    expect(staticUser).toBeGreaterThan(-1);
    expect(staticAdmin).toBeGreaterThan(staticUser);
    expect(stable).toBeGreaterThan(staticAdmin);
    expect(liveAdmin).toBeGreaterThan(stable);
    expect(firstProject).toBeGreaterThan(liveAdmin);

    expect(gate).toContain("function precheckSessionExpiry(");
    expect(gate).toContain("await verifyStorageStateSession({");
    // The remedy names the GitHub secret the Owner has to refresh, for both kinds.
    expect(gate).toContain('"E2E_PRODUCTION_STAGING_USER_STORAGE_STATE_B64"');
    expect(gate).toContain('"E2E_PRODUCTION_STAGING_ADMIN_STORAGE_STATE_B64"');
    expect(gate).toContain("\\`${stagingCaptureCommand(kind)}\\`");
  });

  it("capture script: default-deny target, environment check, verified step before any write", () => {
    const capture = read("scripts/e2e-capture-auth.mjs");
    const refuse = capture.indexOf("resolveCaptureTarget(baseURL)");
    const environment = capture.indexOf("verifyCaptureEnvironment(policy, baseURL)");
    // Last occurrence = main()'s guard (runPreflight, defined above main, has its own).
    const ignored = capture.lastIndexOf("statePathIsIgnored(statePath)");
    const captureStep = capture.indexOf("await captureVerifiedStorageState({");
    expect(refuse).toBeGreaterThan(-1);
    expect(environment).toBeGreaterThan(refuse);
    expect(ignored).toBeGreaterThan(environment);
    expect(captureStep).toBeGreaterThan(ignored);

    // The script itself never writes a state: the verified step does, and
    // only after the server and the page both agree.
    expect(capture).not.toMatch(/writeFile\(/);
    expect(capture).toContain("--role=user|admin");
    expect(capture).toContain("--preflight");
    expect(capture).toContain("Nothing was saved.");
    expect(capture).not.toContain("headless: true");
    // The capture script's own defaults never name the Production site.
    expect(capture).not.toMatch(/https:\/\/(www\.)?ipenovel\.com/);
  });

  it("the verified capture step checks the session, then the page, and only then writes", () => {
    const lib = read("scripts/lib/storageStateSession.mjs");
    const start = lib.indexOf("export async function captureVerifiedStorageState(");
    const body = lib.slice(start);
    const session = body.indexOf("await verifyStorageStateSession({");
    const page = body.indexOf("await assertSignedInUi(page, baseURL, kind)");
    const write = body.indexOf("await fs.writeFile(statePath");
    expect(start).toBeGreaterThan(-1);
    expect(session).toBeGreaterThan(-1);
    expect(page).toBeGreaterThan(session);
    expect(write).toBeGreaterThan(page);
    expect(body).toContain("mode: 0o600");
    // A refusal at either stage returns before the write.
    expect(body).toContain('stage: "session"');
    expect(body).toContain('stage: "page"');
  });

  it("smoke specs assert the server-confirmed session on every route", () => {
    const auth = read("e2e/authenticated-smoke.spec.ts");
    const admin = read("e2e/admin-smoke.spec.ts");
    expect(auth).toContain('expectSignedInAs(page, "user", "auth smoke /cart")');
    expect(auth).toContain('expectSignedInAs(page, "user", `auth smoke ${route}`)');
    expect(auth).toContain("expectNavbarSignedIn(");
    expect(admin).toContain('expectSignedInAs(page, "admin", `admin smoke ${route}`)');
    expect(admin).toContain("expectAdminLayoutAllowed(");
    expect(admin).toContain("expectNavbarSignedIn(");
    // The weaker assertions stay in place; the session checks are additive.
    expect(auth).toContain('expect(page.locator("h1")).toBeVisible()');
    expect(admin).toContain('expect(page.locator("body")).toBeVisible()');
  });

  it("leaves package.json alone and documents the staging capture commands", () => {
    // package.json is frozen whole-file by the dependency-freeze policy
    // (scripts/ci/dependency-freeze-policy.sh), so the staging capture is a
    // plain node command; only the pre-existing Preview script remains.
    const scripts = JSON.parse(read("package.json")).scripts as Record<string, string>;
    expect(scripts["test:e2e:auth:capture"]).toBe("node scripts/e2e-capture-auth.mjs");
    expect(Object.keys(scripts).filter(name => name.includes("staging:auth"))).toEqual([]);

    const docs = read("docs/M12D.9A_MAIN_BOUND_RELEASE_CANDIDATE_STAGING.md");
    for (const kind of ["user", "admin"] as const) {
      expect(docs).toContain(stagingCaptureCommand(kind));
      expect(docs).toContain(`${stagingCaptureCommand(kind)} --verify-only`);
      expect(docs).toContain(
        `gh secret set ${githubSecretNameFor("staging", kind)} --repo pattaramet-tech/ipenovel`
      );
    }
  });
});

describe("the local session matrix opts its server child alone into the reader session controls", () => {
  const repoRoot = path.resolve(__dirname, "..");
  /** Comments are stripped, so a sentence naming the flag never counts as code. */
  const code = (relative: string) =>
    fs
      .readFileSync(path.join(repoRoot, relative), "utf8")
      .replace(/\r\n/g, "\n")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");

  // The matrix server runs from dist/ against the disposable database with
  // v1 fixture cookies that have no registry row. The SDK adopts those only
  // while the controls are on (server/_core/sdk.ts resolveRegistryRow); with
  // them off, auth.sessions.list has no current row and every VALID fixture
  // state is refused with session_slot_missing.

  it("starts the server with READER_SESSION_CONTROLS=true once every guard has passed", () => {
    const matrix = code("scripts/e2e-local-session-matrix.mjs");
    const lastGuard = matrix.indexOf("port ${port} is busy");
    const serverEnv = matrix.indexOf("const serverEnv = {");
    const flag = matrix.indexOf('READER_SESSION_CONTROLS: "true"');
    expect(lastGuard).toBeGreaterThan(-1);
    expect(serverEnv).toBeGreaterThan(lastGuard);
    expect(flag).toBeGreaterThan(serverEnv);
    expect(flag).toBeLessThan(matrix.indexOf("};", serverEnv));
    expect(matrix.indexOf("startServer(port, serverEnv)")).toBeGreaterThan(flag);
  });

  it("overrides an inherited value for that child only, and never mutates process.env", () => {
    const matrix = code("scripts/e2e-local-session-matrix.mjs");
    // The child's env is spread over the inherited one, so the flag wins.
    expect(matrix).toContain(
      'env: { ...process.env, ...env, NODE_ENV: "production", PORT: String(port) }'
    );
    // Written exactly once, in that env: the fixture, Playwright and capture
    // children inherit whatever the runner had, and process.env is never
    // assigned (a mutation would be a second occurrence).
    expect(matrix.match(/READER_SESSION_CONTROLS/g)).toHaveLength(1);
  });
});

describe("the staging gate process refuses a stale state before any network access", () => {
  const repoRoot = path.resolve(__dirname, "..");
  // The child cannot reach any host: if the gate ever tried to wait for
  // staging before checking the state, it would time out and the test fails
  // on the message instead of quietly hitting the real host.
  const networkBlocked = `--import=data:text/javascript,${encodeURIComponent(
    "globalThis.fetch = () => Promise.reject(new Error('network blocked by test'));"
  )}`;

  function stagingStateBase64(expiresAtSeconds: number): string {
    const state = {
      cookies: [
        {
          name: "app_session_id",
          value: "fake-value-for-the-gate-regression-test",
          domain: "production-staging.ipenovel.com",
          path: "/",
          expires: expiresAtSeconds,
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
      ],
      origins: [],
    };
    return Buffer.from(JSON.stringify(state)).toString("base64");
  }

  function runGate(
    userExpiresAtSeconds: number,
    adminExpiresAtSeconds: number,
    extraEnv: Record<string, string> = {}
  ) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa01-gate-"));
    try {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const result = spawnSync(
        process.execPath,
        [path.join(repoRoot, "scripts", "e2e-production-staging-gate.mjs")],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: 30_000,
          env: {
            ...process.env,
            NODE_OPTIONS: networkBlocked,
            E2E_STAGING_USER_STORAGE_STATE_B64: stagingStateBase64(userExpiresAtSeconds),
            E2E_STAGING_ADMIN_STORAGE_STATE_B64: stagingStateBase64(adminExpiresAtSeconds),
            E2E_STORAGE_STATE: path.join(tmpDir, "staging-user.json"),
            E2E_ADMIN_STORAGE_STATE: path.join(tmpDir, "staging-admin.json"),
            E2E_EXPECTED_REVISION: "0".repeat(40),
            E2E_GATE_READY_TIMEOUT_MS: "1500",
            ...extraEnv,
          },
        }
      );
      return { result, tmpDir };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it("refuses a malformed E2E_GATE_SESSION_MIN_REMAINING_MINUTES instead of skipping the floor", () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const { result } = runGate(nowSeconds + 29 * 86400, nowSeconds + 29 * 86400, {
      E2E_GATE_SESSION_MIN_REMAINING_MINUTES: "soon",
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "E2E_GATE_SESSION_MIN_REMAINING_MINUTES must be a non-negative number of minutes."
    );
    expect(result.stdout).not.toMatch(/readiness|waiting|Playwright project/);
  });

  it("exits 1 with the expiry and the re-capture remedy when the user state is expired", () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const { result } = runGate(nowSeconds - 5 * 86400, nowSeconds + 29 * 86400);
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "[production-staging-gate] FAIL: E2E_STAGING_USER_STORAGE_STATE_B64: the user session cookie expired at"
    );
    expect(result.stderr).toContain("E2E_PRODUCTION_STAGING_USER_STORAGE_STATE_B64");
    expect(result.stderr).toContain(stagingCaptureCommand("user"));
    expect(result.stdout).not.toMatch(/readiness|waiting|Playwright project/);
  });

  it("reports the admin state the same way when only that one is expired", () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const { result } = runGate(nowSeconds + 29 * 86400, nowSeconds - 5 * 86400);
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "E2E_STAGING_ADMIN_STORAGE_STATE_B64: the admin session cookie expired at"
    );
    expect(result.stderr).toContain(stagingCaptureCommand("admin"));
    expect(result.stdout).not.toMatch(/readiness|waiting|Playwright project/);
  });

  it("does not accept a state that will not outlive the run", () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const { result } = runGate(nowSeconds + 10 * 60, nowSeconds + 29 * 86400);
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("E2E_STAGING_USER_STORAGE_STATE_B64: the user session cookie expires at");
    expect(result.stdout).not.toMatch(/readiness|waiting|Playwright project/);
  });

  it("never prints the cookie value", () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const { result } = runGate(nowSeconds - 5 * 86400, nowSeconds - 5 * 86400);
    expect(`${result.stdout}${result.stderr}`).not.toContain("fake-value-for-the-gate-regression-test");
  });
});

/**
 * IPE-STAGING-AUTH-01 — session helpers shared by the staging auth capture
 * script (e2e-capture-auth.mjs) and the Production staging gate
 * (e2e-production-staging-gate.mjs).
 *
 * Why this exists: a Playwright storageState is just a file. Once its
 * session cookie expires nothing in the file says so - the browser simply
 * stops sending it, every "authenticated" page renders its anonymous state,
 * and a smoke test that only checks `body` is visible keeps passing. The
 * staging gate did exactly that: its admin smoke stayed green for a month
 * with an admin state that had already expired (run 40331944507), and the
 * user state failed 35 days after capture with an unrelated-looking
 * "h1 not found" (run 46255732813). These helpers make the session itself
 * the thing that is checked, before any browser test runs.
 *
 * Contract: a storage state is treated as DATA. Nothing here logs, returns
 * or throws a cookie value. Pure functions take `now`; the network function
 * takes `fetchImpl` and the secret publisher takes `spawnImpl` - all of it
 * is unit-testable without a browser or GitHub (server/e2eStagingAuthSession.test.ts).
 */
import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

/** Must equal COOKIE_NAME in shared/const.ts (pinned by a unit test). */
export const SESSION_COOKIE_NAME = "app_session_id";

/** tRPC single query: answers {"result":{"data":{"json":<user|null>}}}. */
export const AUTH_ME_PATH = "/api/trpc/auth.me";

const REPO_SLUG_PATTERN = /^[\w.-]+\/[\w.-]+$/;

export const STAGING_HOST = "production-staging.ipenovel.com";
export const STAGING_ENVIRONMENT = "production-staging";
export const PRODUCTION_ENVIRONMENT = "production";
export const PREVIEW_HOST = "r2-preview.ipenovel.com";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
const PRODUCTION_HOSTS = new Set(["ipenovel.com", "www.ipenovel.com"]);

export const STORAGE_KINDS = Object.freeze(["user", "admin"]);

/**
 * Roles each kind of storage state may carry. "user" is any signed-in
 * non-admin reader: an admin session would mask reader authorization in the
 * auth smoke and change the purchase flows of the mutation project.
 */
export const ALLOWED_ROLES = Object.freeze({
  user: Object.freeze(["user", "author"]),
  admin: Object.freeze(["admin"]),
});

function assertKind(kind) {
  if (!STORAGE_KINDS.includes(kind)) {
    throw new Error(`Unknown storage state kind '${kind}' (expected user or admin).`);
  }
}

export function roleAllowedFor(kind, role) {
  assertKind(kind);
  return typeof role === "string" && ALLOWED_ROLES[kind].includes(role);
}

/** Human-readable requirement used in failure messages. */
export function requiredRolesLabel(kind) {
  assertKind(kind);
  return kind === "admin" ? "an admin account" : "a signed-in non-admin account (user or author)";
}

/**
 * Parses the `auth.me` single-query envelope into `{ id, role }`, or `null`
 * when the caller is anonymous. Throws when the body is not an auth.me
 * answer at all (a tRPC error, an HTML error page, ...): an unreachable or
 * broken auth endpoint must never be mistaken for "signed out".
 */
export function parseSessionUser(body) {
  if (body && typeof body === "object" && "error" in body) {
    throw new Error("auth.me answered with a tRPC error.");
  }
  const data = body?.result?.data;
  if (!data || typeof data !== "object" || !("json" in data)) {
    throw new Error("auth.me answered with an unexpected body.");
  }
  const user = data.json;
  if (user === null || user === undefined) return null;
  if (
    typeof user !== "object" ||
    typeof user.id !== "number" ||
    typeof user.role !== "string" ||
    user.role === ""
  ) {
    throw new Error("auth.me answered with an unexpected user shape.");
  }
  return { id: user.id, role: user.role };
}

function cookieExpiresAtMs(cookie) {
  // Playwright writes -1 for a session cookie (no explicit expiry).
  return typeof cookie.expires === "number" && cookie.expires > 0
    ? cookie.expires * 1000
    : null;
}

/** RFC 6265 domain/path/secure matching for one cookie against one URL. */
export function cookieAppliesTo(cookie, url) {
  if (!cookie || typeof cookie !== "object") return false;
  let domain = typeof cookie.domain === "string" ? cookie.domain : "";
  if (domain.startsWith(".")) domain = domain.slice(1);
  const host = url.hostname.toLowerCase();
  if (domain && !(host === domain.toLowerCase() || host.endsWith(`.${domain.toLowerCase()}`))) {
    return false;
  }
  const cookiePath = typeof cookie.path === "string" && cookie.path.startsWith("/")
    ? cookie.path
    : "/";
  const pathname = url.pathname || "/";
  const matchesPath =
    cookiePath === "/" ||
    pathname === cookiePath ||
    pathname.startsWith(cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`);
  if (!matchesPath) return false;
  if (cookie.secure && url.protocol !== "https:") return false;
  return true;
}

/** Cookies of the state that this URL would receive and that are not expired at `now`. */
export function applicableCookies(storageState, url, now = Date.now()) {
  if (!storageState || !Array.isArray(storageState.cookies)) return [];
  return storageState.cookies.filter(cookie => {
    if (!cookieAppliesTo(cookie, url)) return false;
    const expiresAt = cookieExpiresAtMs(cookie);
    return expiresAt === null || expiresAt > now;
  });
}

/** `Cookie` request header for the applicable cookies. Never log the result. */
export function cookieHeaderFor(storageState, url, now = Date.now()) {
  return applicableCookies(storageState, url, now)
    .map(cookie => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

/**
 * Expiry verdict of the SESSION cookie in a storage state, from the file
 * alone (no network). `minRemainingMs` is how much life the caller needs.
 *
 * Returns one of:
 *   ok        - a usable session cookie with at least `minRemainingMs` left
 *   expiring  - usable now, but too little life left for the caller
 *   expired   - the session cookie's expiry is in the past
 *   missing   - no session cookie for this URL at all
 * `expiresAtMs` is null when the cookie is a browser-session cookie.
 */
export function sessionStatus(storageState, url, now = Date.now(), { minRemainingMs = 0 } = {}) {
  const verdict = status => ({ status, expiresAtMs: null, remainingMs: null, cookieName: SESSION_COOKIE_NAME });
  if (!storageState || !Array.isArray(storageState.cookies)) return verdict("missing");
  const sessionCookies = storageState.cookies.filter(
    cookie => cookie && cookie.name === SESSION_COOKIE_NAME && cookieAppliesTo(cookie, url)
  );
  if (sessionCookies.length === 0) return verdict("missing");
  const expiryTimes = sessionCookies.map(cookieExpiresAtMs).filter(value => value !== null);
  const live = sessionCookies.filter(cookie => {
    const expiresAt = cookieExpiresAtMs(cookie);
    return expiresAt === null || expiresAt > now;
  });
  if (live.length === 0) {
    const expiresAtMs = expiryTimes.length > 0 ? Math.max(...expiryTimes) : null;
    return { ...verdict("expired"), expiresAtMs, remainingMs: expiresAtMs === null ? null : expiresAtMs - now };
  }
  // A browser-session cookie has no recorded expiry: report the earliest
  // known one so the caller still learns when the state dies.
  const liveExpiryTimes = live.map(cookieExpiresAtMs).filter(value => value !== null);
  const expiresAtMs = liveExpiryTimes.length > 0 ? Math.min(...liveExpiryTimes) : null;
  const remainingMs = expiresAtMs === null ? null : expiresAtMs - now;
  const status =
    remainingMs !== null && minRemainingMs > 0 && remainingMs < minRemainingMs ? "expiring" : "ok";
  return { status, expiresAtMs, remainingMs, cookieName: SESSION_COOKIE_NAME };
}

function iso(ms) {
  return ms === null ? "unknown" : new Date(ms).toISOString();
}

function minutes(ms) {
  return Math.max(0, Math.round(ms / 60_000));
}

/** Calls auth.me with the state's cookies. Returns `{ id, role }` or `null` (anonymous). */
export async function fetchSessionUser(url, cookieHeader, fetchImpl = globalThis.fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetchImpl(new URL(AUTH_ME_PATH, url), {
      signal: controller.signal,
      headers: { cookie: cookieHeader, "cache-control": "no-cache" },
    });
    if (response.status !== 200) {
      throw new Error(`auth.me answered HTTP ${response.status}.`);
    }
    return parseSessionUser(await response.json());
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Full verdict for one storage state against one target: is the session
 * present, not expired, known to the server, and signed in with a role this
 * kind of state is allowed to carry? Used by the capture script before it
 * writes a state, and by the staging gate before it runs any browser test.
 *
 * @returns {Promise<
 *   { ok: true, user: { id: number, role: string }, expiresAtMs: number | null }
 *   | { ok: false, code: string, message: string }
 * >}
 */
export async function verifyStorageStateSession({
  storageState,
  baseURL,
  kind,
  label = "storage state",
  now = Date.now(),
  fetchImpl = globalThis.fetch,
  minRemainingMs = 0,
}) {
  assertKind(kind);
  const url = new URL(baseURL);
  const status = sessionStatus(storageState, url, now, { minRemainingMs });
  if (status.status === "missing") {
    return {
      ok: false,
      code: "session_missing",
      message: `${label}: no ${SESSION_COOKIE_NAME} cookie applies to ${url.origin} (captured for another host, or no session in the state).`,
    };
  }
  if (status.status === "expired") {
    return {
      ok: false,
      code: "session_expired",
      message: `${label}: the session cookie expired at ${iso(status.expiresAtMs)}.`,
    };
  }
  if (status.status === "expiring") {
    return {
      ok: false,
      code: "session_expiring",
      message: `${label}: the session cookie expires at ${iso(status.expiresAtMs)}, in ${minutes(status.remainingMs)} min - less than the ${minutes(minRemainingMs)} min this run needs.`,
    };
  }
  let user;
  try {
    user = await fetchSessionUser(url, cookieHeaderFor(storageState, url, now), fetchImpl);
  } catch (error) {
    return {
      ok: false,
      code: "auth_me_unreachable",
      message: `${label}: could not verify the session against ${url.origin} (${error?.message || String(error)}).`,
    };
  }
  if (user === null) {
    return {
      ok: false,
      code: "anonymous",
      message: `${label}: the server treats this session as signed out (auth.me returned null) - the session expired or was revoked, or the state belongs to another environment.`,
    };
  }
  if (!roleAllowedFor(kind, user.role)) {
    return {
      ok: false,
      code: "wrong_role",
      message: `${label}: signed in as '${user.role}', but the ${kind} storage state requires ${requiredRolesLabel(kind)}.`,
    };
  }
  return { ok: true, user, expiresAtMs: status.expiresAtMs };
}

/**
 * Decides whether an auth capture may run against `baseURL`. Default-deny.
 *
 *   production-staging.ipenovel.com  HTTPS only, default port; /readyz must
 *                                    report environment "production-staging"
 *   r2-preview.ipenovel.com          HTTPS only, default port; must not
 *                                    report environment "production"
 *   localhost / 127.0.0.1            http or https (local dev server)
 *   anything else (incl. ipenovel.com)  refused
 */
export function resolveCaptureTarget(baseURL) {
  const deny = reason => ({ allowed: false, reason });
  let url;
  try {
    url = new URL(baseURL);
  } catch {
    return deny(`'${baseURL}' is not a valid URL.`);
  }
  if (url.username || url.password) return deny("a URL with credentials is not allowed.");
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    return deny("the target must be an origin, without a path, query or hash.");
  }
  const host = url.hostname.toLowerCase();
  // The Production refusal comes first so that it is what the Owner reads,
  // whatever else is wrong with the URL (scheme, port, ...).
  if (PRODUCTION_HOSTS.has(host)) {
    return deny(`${host} is the Production domain - a Production session must never be captured.`);
  }
  const isLocal = LOCAL_HOSTS.has(host);
  if (!isLocal && url.protocol !== "https:") return deny("HTTPS is required.");
  if (isLocal && url.protocol !== "http:" && url.protocol !== "https:") return deny("http or https is required.");
  if (!isLocal && url.port !== "") return deny("only the default HTTPS port is allowed.");
  if (host === STAGING_HOST) {
    return { allowed: true, target: "staging", requireEnvironment: STAGING_ENVIRONMENT };
  }
  if (host === PREVIEW_HOST) {
    return { allowed: true, target: "preview", requireEnvironment: null };
  }
  if (isLocal) return { allowed: true, target: "local", requireEnvironment: null };
  return deny(`${host} is not an allowed auth capture target.`);
}

/**
 * Checks the target's live /readyz against the capture policy. For the
 * staging host this is the "correct environment" guard: if the staging
 * hostname ever serves a build that reports another environment, nothing is
 * captured there. Preview only has to prove it is not Production (it may be
 * scaled to zero between requests, so an unreachable /readyz is a warning,
 * not a refusal). Local targets are not probed (no server may be up yet).
 */
export async function verifyCaptureEnvironment(policy, baseURL, fetchImpl = globalThis.fetch) {
  if (!policy.allowed || policy.target === "local") {
    return { ok: true, environment: null, warning: "" };
  }
  const strict = policy.requireEnvironment !== null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  let ready;
  try {
    const response = await fetchImpl(new URL("/readyz", baseURL), {
      signal: controller.signal,
      headers: { "cache-control": "no-cache" },
    });
    if (response.status !== 200) {
      if (strict) {
        return { ok: false, environment: null, warning: "", reason: `/readyz answered HTTP ${response.status}.` };
      }
      return {
        ok: true,
        environment: null,
        warning: `/readyz answered HTTP ${response.status}; the environment could not be read.`,
      };
    }
    ready = await response.json();
  } catch (error) {
    const detail = error?.message || String(error);
    if (strict) {
      return { ok: false, environment: null, warning: "", reason: `/readyz is not reachable (${detail}).` };
    }
    return {
      ok: true,
      environment: null,
      warning: `/readyz is not reachable (${detail}); the environment could not be read.`,
    };
  } finally {
    clearTimeout(timer);
  }
  const environment = typeof ready?.environment === "string" ? ready.environment : "";
  if (environment === PRODUCTION_ENVIRONMENT) {
    return { ok: false, environment, warning: "", reason: "it reports environment 'production'." };
  }
  if (policy.requireEnvironment !== null && environment !== policy.requireEnvironment) {
    return {
      ok: false,
      environment,
      warning: "",
      reason: `it reports environment '${environment || "missing"}' instead of '${policy.requireEnvironment}'.`,
    };
  }
  return { ok: true, environment, warning: "" };
}

/** GitHub secret that stores this kind of state for a target (null = local). */
export function githubSecretNameFor(target, kind) {
  assertKind(kind);
  if (target === "staging") {
    return kind === "admin"
      ? "E2E_PRODUCTION_STAGING_ADMIN_STORAGE_STATE_B64"
      : "E2E_PRODUCTION_STAGING_USER_STORAGE_STATE_B64";
  }
  if (target === "preview") {
    return kind === "admin" ? "E2E_PREVIEW_ADMIN_STORAGE_STATE_B64" : "E2E_PREVIEW_USER_STORAGE_STATE_B64";
  }
  return null;
}

/** Where a captured state is written by default (same paths the gate and the Playwright projects read). */
export function defaultStatePathFor(target, kind) {
  assertKind(kind);
  const file = target === "staging" ? `staging-${kind}.json` : `${kind}.json`;
  return `.playwright/.auth/${file}`;
}

/** owner/repo, as `gh --repo` accepts it. Anything else (URLs, tokens, spaces) is refused. */
export function isRepoSlug(repo) {
  return typeof repo === "string" && REPO_SLUG_PATTERN.test(repo);
}

/**
 * The command that re-captures a staging session. package.json is under the
 * repository's dependency-freeze policy (any edit needs its own approval),
 * so this is a plain node command and every failure message names it.
 */
export function stagingCaptureCommand(kind) {
  assertKind(kind);
  return `node scripts/e2e-capture-auth.mjs --role=${kind} --base-url=https://${STAGING_HOST}`;
}

/**
 * Page-level confirmation that the browser is really signed in as `kind`:
 * the authenticated cart for a reader, the admin layout for an admin. The
 * server verdict alone says who the cookie belongs to; this says the page
 * the Owner is looking at agrees.
 */
export async function assertSignedInUi(page, baseURL, kind) {
  assertKind(kind);
  if (kind === "admin") {
    await page.goto(new URL("/admin", baseURL).toString(), { waitUntil: "domcontentloaded" });
    await page
      .locator('nav[aria-label="Admin navigation"]')
      .first()
      .waitFor({ state: "visible", timeout: 15_000 })
      .catch(() => {
        throw new Error(
          "Authentication verification failed: /admin did not render the admin layout."
        );
      });
    return;
  }
  await page.goto(new URL("/cart", baseURL).toString(), { waitUntil: "domcontentloaded" });
  await page
    .locator("h1")
    .first()
    .waitFor({ state: "visible", timeout: 15_000 })
    .catch(() => {
      throw new Error(
        "Authentication verification failed: /cart did not render its authenticated heading."
      );
    });
}

/**
 * The step that follows a sign-in: verify the context's session against the
 * target, confirm it on the page, and only then write the storage state
 * (mode 0600). Nothing is written unless both agree.
 *
 *   ok: true   - { user, expiresAtMs, storageState, statePath }
 *   ok: false  - { stage: "session" | "page", message, storageState }
 */
export async function captureVerifiedStorageState({
  context,
  page,
  baseURL,
  kind,
  statePath,
  label = "storage state",
  minRemainingMs = 0,
  now = Date.now(),
  fetchImpl = globalThis.fetch,
}) {
  assertKind(kind);
  const storageState = await context.storageState();
  const verdict = await verifyStorageStateSession({
    storageState,
    baseURL,
    kind,
    label,
    minRemainingMs,
    now,
    fetchImpl,
  });
  if (!verdict.ok) return { ok: false, stage: "session", message: verdict.message, storageState };
  try {
    await assertSignedInUi(page, baseURL, kind);
  } catch (error) {
    return { ok: false, stage: "page", message: error?.message || String(error), storageState };
  }
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, `${JSON.stringify(storageState, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(statePath, 0o600).catch(() => {});
  return {
    ok: true,
    user: verdict.user,
    expiresAtMs: verdict.expiresAtMs,
    storageState,
    statePath,
  };
}

/**
 * Pipes the base64 of a state file to `gh secret set <name> --repo <repo>`
 * over stdin, so the value is neither printed nor placed on a command line.
 * Resolves null on success, otherwise an error message. `spawnImpl` exists
 * for the unit tests (a recording stand-in); real runs use node's spawn.
 */
export async function publishStorageStateSecret({
  statePath,
  secretName,
  repo,
  cwd,
  spawnImpl = nodeSpawn,
}) {
  if (!isRepoSlug(repo)) {
    return "no repository for `gh secret set` (pass --repo=<owner/repo> or set GITHUB_REPOSITORY).";
  }
  return new Promise(resolve => {
    let settled = false;
    const settle = message => {
      if (!settled) {
        settled = true;
        resolve(message);
      }
    };
    let child;
    try {
      child = spawnImpl("gh", ["secret", "set", secretName, "--repo", repo], {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      settle(`could not start \`gh\`: ${error?.message || String(error)}`);
      return;
    }
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
      stderr += chunk;
    });
    child.on("error", error => settle(`could not start \`gh\`: ${error?.message || String(error)}`));
    child.on("close", code => {
      if (code === 0) return settle(null);
      settle(
        `\`gh secret set ${secretName}\` exited ${code}.${stderr.trim() ? ` ${stderr.trim()}` : ""}`
      );
    });
    // EPIPE after gh has already exited is already covered by "close".
    child.stdin.on("error", () => {});
    fs.readFile(statePath).then(
      buffer => child.stdin.end(buffer.toString("base64")),
      error => settle(`could not read ${statePath}: ${error?.message || String(error)}`)
    );
  });
}

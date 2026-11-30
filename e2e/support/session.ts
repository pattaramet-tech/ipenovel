import { expect, type Page } from "@playwright/test";

/**
 * IPE-STAGING-AUTH-01 — answers "is this browser session really signed in,
 * and as what?" from the SERVER (auth.me), not from the page chrome.
 *
 * Why: an expired storageState makes every "authenticated" page render its
 * anonymous state, and a smoke test that only checks `body` is visible keeps
 * passing. The Production staging admin smoke was green for a month with an
 * admin state that had already expired (run 40331944507). These helpers are
 * deliberately self-contained (no import from scripts/lib/*.mjs, which no
 * spec imports); server/e2eStagingAuthSession.test.ts pins them to
 * scripts/lib/storageStateSession.mjs so the two cannot drift.
 */

export type SessionKind = "user" | "admin";
export type SessionUser = { id: number; role: string };

/**
 * Roles each kind of storage state may carry. "user" is any signed-in
 * non-admin reader: an admin session would mask reader authorization in the
 * auth smoke and change the purchase flows of the mutation project.
 */
export const ALLOWED_SESSION_ROLES: Readonly<Record<SessionKind, readonly string[]>> = {
  user: ["user", "author"],
  admin: ["admin"],
};

export function requiredRolesLabel(kind: SessionKind): string {
  return kind === "admin"
    ? "an admin account"
    : "a signed-in non-admin account (user or author)";
}

/**
 * Mirrors stagingCaptureCommand in scripts/lib/storageStateSession.mjs.
 * package.json is under the repository's dependency-freeze policy, so the
 * staging capture is a plain node command.
 */
export function stagingCaptureCommand(kind: SessionKind): string {
  return `node scripts/e2e-capture-auth.mjs --role=${kind} --base-url=https://production-staging.ipenovel.com`;
}

/**
 * Parses the auth.me single-query envelope into `{ id, role }`, or `null`
 * when the caller is anonymous. Throws when the body is not an auth.me
 * answer at all (a tRPC error, an HTML error page): a broken auth endpoint
 * must never be mistaken for "signed out".
 */
export function parseSessionUser(body: unknown): SessionUser | null {
  if (body !== null && typeof body === "object" && "error" in body) {
    throw new Error("auth.me answered with a tRPC error.");
  }
  const envelope = body as { result?: { data?: unknown } } | null | undefined;
  const data = envelope?.result?.data;
  if (data === null || typeof data !== "object" || !("json" in data)) {
    throw new Error("auth.me answered with an unexpected body.");
  }
  const user = (data as { json: unknown }).json;
  if (user === null || user === undefined) return null;
  const candidate = user as { id?: unknown; role?: unknown };
  if (
    typeof candidate !== "object" ||
    typeof candidate.id !== "number" ||
    typeof candidate.role !== "string" ||
    candidate.role === ""
  ) {
    throw new Error("auth.me answered with an unexpected user shape.");
  }
  return { id: candidate.id, role: candidate.role };
}

/** Calls auth.me from inside the page, so the browser sends the session cookie itself. */
export async function readSessionUser(page: Page): Promise<SessionUser | null> {
  const response = await page.evaluate(async () => {
    const result = await fetch("/api/trpc/auth.me", {
      credentials: "include",
      cache: "no-store",
    });
    return {
      status: result.status,
      body: await result.json().catch(() => null),
    };
  });
  if (response.status !== 200) {
    throw new Error(`auth.me answered HTTP ${response.status}.`);
  }
  return parseSessionUser(response.body);
}

/**
 * Asserts that the current browser context is signed in with a role this
 * kind of storage state is allowed to carry. Fails with a message that
 * names the cause (anonymous = expired/revoked/foreign state; wrong role)
 * instead of a downstream page assertion.
 */
export async function expectSignedInAs(
  page: Page,
  kind: SessionKind,
  context: string
): Promise<SessionUser> {
  const user = await readSessionUser(page);
  if (user === null) {
    expect(
      user,
      `${context}: auth.me says this browser is signed out. The ${kind} storage state is ` +
        `expired or revoked, or was captured on another environment - re-capture it ` +
        `(${stagingCaptureCommand(kind)}).`
    ).not.toBeNull();
    throw new Error("unreachable");
  }
  expect(
    ALLOWED_SESSION_ROLES[kind],
    `${context}: signed in as '${user.role}', but the ${kind} smoke requires ` +
      `${requiredRolesLabel(kind)}. Re-capture the ${kind} storage state with the ` +
      `dedicated ${kind} test account.`
  ).toContain(user.role);
  return user;
}

/**
 * Pages that render the public navbar must show the signed-in account
 * toggle and must not offer "sign in" (the anonymous state).
 */
export async function expectNavbarSignedIn(page: Page, context: string): Promise<void> {
  const navbar = page.locator('nav[aria-label="Public navigation"]');
  await expect(navbar, `${context}: the public navbar did not render.`).toBeVisible();
  await expect(
    navbar.locator('[data-ipe-nav-toggle][aria-controls="ipe-account-menu"]'),
    `${context}: the navbar has no signed-in account toggle - the page rendered its anonymous state.`
  ).toBeVisible();
  await expect(
    page.locator(".ipe-nav-cta"),
    `${context}: the navbar offers "sign in" - the page rendered its anonymous state.`
  ).toHaveCount(0);
}

/**
 * The admin layout renders its navigation only in the "allowed" state; the
 * unauthenticated state redirects to /login and the forbidden state shows
 * "Access Denied" instead.
 */
export async function expectAdminLayoutAllowed(
  page: Page,
  pathname: string,
  context: string
): Promise<void> {
  await expect(
    page,
    `${context}: redirected away from the admin area - the admin storage state is signed out.`
  ).toHaveURL(new RegExp(`${escapeRegExp(pathname)}(?:\\?|$)`));
  await expect(
    page.locator('nav[aria-label="Admin navigation"]'),
    `${context}: the admin layout did not render its navigation - the page is not showing admin content.`
  ).toBeVisible();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

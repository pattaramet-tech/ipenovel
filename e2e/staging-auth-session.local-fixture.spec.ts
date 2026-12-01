import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { e2eBaseUrl } from "./support/env";
import { gotoOk } from "./support/runtime";
import {
  expectAdminLayoutAllowed,
  expectNavbarSignedIn,
  expectSignedInAs,
  readSessionUser,
} from "./support/session";

/**
 * IPE-STAGING-AUTH-01 — qualifies the session assertions of the auth/admin
 * smoke specs on a LOCAL server with disposable fixture sessions, for the
 * four session classes the work order names: valid, expired, anonymous,
 * wrong role.
 *
 * Local-only: every test is skipped unless the target is a strict local HTTP
 * origin, the operator attested the test database (E2E_LOCAL_DB_ATTESTED)
 * and pointed E2E_SESSION_COOKIES_FILE at a fixture file outside the
 * repository (scripts/e2e-local-session-fixtures.ts writes it). Never runs
 * against a remote host and never uses a real account.
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cookiesFile = process.env.E2E_SESSION_COOKIES_FILE?.trim() || "";

type Fixture = {
  cookieName: string;
  userToken: string;
  adminToken: string;
  expiredUserToken: string;
};
let fixture: Fixture | null = null;

function isStrictLocalUrl(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === ""
  );
}

// Local-only guard: runs before any fixture secret is read.
test.beforeEach(async ({ baseURL }) => {
  const target = new URL(baseURL ?? e2eBaseUrl);
  test.skip(
    !isStrictLocalUrl(target) || !isStrictLocalUrl(new URL(e2eBaseUrl)),
    "Fixture-session tests may run only on an explicit local HTTP target"
  );
  test.skip(
    !cookiesFile || !path.isAbsolute(cookiesFile) || !existsSync(cookiesFile),
    "Local fixture session file is not configured; set E2E_SESSION_COOKIES_FILE"
  );
  if (process.env.E2E_LOCAL_DB_ATTESTED !== "ipenovel_test") {
    throw new Error(
      "Refusing local session fixture without explicit ipenovel_test isolation attestation"
    );
  }
  if (path.resolve(cookiesFile).startsWith(repoRoot + path.sep)) {
    throw new Error("Fixture session file must live outside the repository");
  }
  const parsed = JSON.parse(readFileSync(cookiesFile, "utf8")) as Record<string, unknown>;
  const { cookieName, userToken, adminToken, expiredUserToken } = parsed;
  if (
    typeof cookieName !== "string" ||
    typeof userToken !== "string" ||
    typeof adminToken !== "string" ||
    typeof expiredUserToken !== "string" ||
    !cookieName ||
    !userToken ||
    !adminToken ||
    !expiredUserToken
  ) {
    throw new Error("Local fixture-session file is missing required fields");
  }
  fixture = { cookieName, userToken, adminToken, expiredUserToken };
});

/** A fresh browser context carrying (by default) no session at all. */
async function sessionPage(
  browser: Browser,
  token?: string,
  expiresAt?: number
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  if (fixture && token) {
    // Verified again at the point the cookie is attached.
    const target = new URL(e2eBaseUrl);
    if (!isStrictLocalUrl(target)) {
      throw new Error("Refusing fixture session on a non-local target");
    }
    await context.addCookies([
      { name: fixture.cookieName, value: token, url: target.origin, ...(expiresAt === undefined ? {} : { expiresAt }) },
    ]);
  }
  return { context, page: await context.newPage() };
}

const readerRoutes = ["/cart", "/profile", "/my-library", "/my-novels"];
const adminRoutes = ["/admin", "/admin/novels", "/admin/orders", "/workspace"];

test.describe("@local-fixture IPE-STAGING-AUTH-01 session assertions (local fixtures)", () => {
  test("valid user session passes the auth smoke assertions on every reader route", async ({
    browser,
  }) => {
    const { context, page } = await sessionPage(browser, fixture!.userToken);
    for (const route of readerRoutes) {
      await gotoOk(page, route);
      const user = await expectSignedInAs(page, "user", `local user ${route}`);
      expect(user.role).toBe("user");
      await expectNavbarSignedIn(page, `local user ${route}`);
    }
    await context.close();
  });

  test("valid admin session passes the admin smoke assertions on every admin route", async ({
    browser,
  }) => {
    const { context, page } = await sessionPage(browser, fixture!.adminToken);
    for (const route of adminRoutes) {
      await gotoOk(page, route);
      const user = await expectSignedInAs(page, "admin", `local admin ${route}`);
      expect(user.role).toBe("admin");
      if (route.startsWith("/admin")) {
        await expectAdminLayoutAllowed(page, route, `local admin ${route}`);
      } else {
        await expectNavbarSignedIn(page, `local admin ${route}`);
      }
    }
    await context.close();
  });

  test("anonymous session is reported as signed out, never as a pass", async ({
    browser,
  }) => {
    const { context, page } = await sessionPage(browser);
    await gotoOk(page, "/cart");
    expect(await readSessionUser(page)).toBeNull();
    await expect(expectSignedInAs(page, "user", "local anonymous")).rejects.toThrow(
      /auth\.me says this browser is signed out/
    );
    await expect(expectNavbarSignedIn(page, "local anonymous")).rejects.toThrow(
      /anonymous state/
    );

    // /admin redirects an anonymous visitor to the login page.
    await gotoOk(page, "/admin");
    await expect(page).toHaveURL(/\/login(?:\?|$)/);
    await expect(expectSignedInAs(page, "admin", "local anonymous")).rejects.toThrow(
      /signed out/
    );
    await context.close();
  });

  test("expired session: a state whose cookie and JWT are past expiry is anonymous", async ({
    browser,
  }) => {
    // The class of failure the staging gate hit on 2026-11-29: the state file
    // still holds the cookie, the server no longer accepts it. (The browser
    // itself keeps an expired cookie as a session cookie, so what separates
    // "expired" from "revoked" is the file-level expiry the gate prechecks -
    // it cannot be observed from inside the page.)
    const { context, page } = await sessionPage(
      browser,
      fixture!.expiredUserToken,
      Math.floor(Date.now() / 1000) - 3600
    );
    // Names only: never let a cookie value reach a failure message.
    expect((await context.cookies()).map(cookie => cookie.name)).toEqual([fixture!.cookieName]);
    await gotoOk(page, "/cart");
    expect(await readSessionUser(page)).toBeNull();
    await expect(expectSignedInAs(page, "user", "local expired")).rejects.toThrow(
      /signed out/
    );
    await context.close();
  });

  test("expired session: a JWT past its exp with a still-valid cookie is rejected by the server", async ({
    browser,
  }) => {
    const { context, page } = await sessionPage(browser, fixture!.expiredUserToken);
    // The cookie itself is still sent; only the server can reject it.
    expect((await context.cookies()).map(cookie => cookie.name)).toEqual([fixture!.cookieName]);
    await gotoOk(page, "/cart");
    expect(await readSessionUser(page)).toBeNull();
    await expect(expectSignedInAs(page, "user", "local expired jwt")).rejects.toThrow(
      /signed out/
    );
    await context.close();
  });

  test("wrong role: an admin session fails the reader assertions", async ({ browser }) => {
    const { context, page } = await sessionPage(browser, fixture!.adminToken);
    await gotoOk(page, "/cart");
    expect(await readSessionUser(page)).toMatchObject({ role: "admin" });
    await expect(expectSignedInAs(page, "user", "local wrong role")).rejects.toThrow(
      /signed in as 'admin', but the user smoke requires/
    );
    await context.close();
  });

  test("wrong role: a reader session fails the admin assertions", async ({ browser }) => {
    const { context, page } = await sessionPage(browser, fixture!.userToken);
    await gotoOk(page, "/admin");
    // AdminLayout renders "Access Denied" for a signed-in non-admin; its
    // navigation only exists in the allowed state.
    await expect(page.getByRole("heading", { name: "Access Denied" })).toBeVisible();
    await expect(
      expectAdminLayoutAllowed(page, "/admin", "local wrong role")
    ).rejects.toThrow(/did not render its navigation/);
    await expect(expectSignedInAs(page, "admin", "local wrong role")).rejects.toThrow(
      /signed in as 'user', but the admin smoke requires/
    );
    // /workspace answers a reader on its own URL (no redirect to catch), so
    // only the server-confirmed role can tell this state apart from an admin's.
    await gotoOk(page, "/workspace");
    await expect(page).toHaveURL(/\/workspace(?:\?|$)/);
    await expect(expectSignedInAs(page, "admin", "local wrong role /workspace")).rejects.toThrow(
      /signed in as 'user', but the admin smoke requires/
    );
    await context.close();
  });
});

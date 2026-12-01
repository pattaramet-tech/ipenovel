import { expect, test } from "@playwright/test";
import { adminAuthStatePath, hasAdminAuthState } from "./support/env";
import {
  expectAdminLayoutAllowed,
  expectNavbarSignedIn,
  expectSignedInAs,
} from "./support/session";
import { escapeRegExp, gotoOk, watchRuntimeFailures } from "./support/runtime";

const adminRoutes = [
  "/admin",
  "/admin/novels",
  "/admin/episodes",
  "/admin/orders",
  "/admin/payments",
  "/admin/wallet-topups",
  "/admin/entitlements",
  "/admin/gift-wallet-adjustment",
  "/admin/settings",
  "/admin/analytics",
  "/workspace",
];

function routeUrlPattern(route: string): RegExp {
  return new RegExp(`${escapeRegExp(route)}(?:\\?|$)`);
}

test.describe("@admin read-only admin/workspace smoke", () => {
  test.beforeEach(() => {
    test.skip(
      !hasAdminAuthState,
      `Admin storage state not found at ${adminAuthStatePath}. Capture an admin Preview session first.`
    );
  });
  test("critical admin and workspace routes render without same-origin 5xx", async ({
    page,
  }) => {
    const runtime = watchRuntimeFailures(page);

    for (const route of adminRoutes) {
      await gotoOk(page, route);
      // IPE-STAGING-AUTH-01: every route must be served to a real admin
      // session. With an expired admin state /admin/* redirects to /login
      // and /workspace falls back to the home page - both still answer
      // HTTP 200 with a visible body.
      await expectSignedInAs(page, "admin", `admin smoke ${route}`);
      if (route.startsWith("/admin")) {
        // The public navbar is hidden on /admin/*; AdminLayout is the marker.
        await expectAdminLayoutAllowed(page, route, `admin smoke ${route}`);
      } else {
        await expect(
          page,
          `${route}: redirected away from the page.`
        ).toHaveURL(routeUrlPattern(route));
        await expectNavbarSignedIn(page, `admin smoke ${route}`);
      }
      await expect(page.locator("body")).toBeVisible();
    }

    runtime.assertClean();
  });
});

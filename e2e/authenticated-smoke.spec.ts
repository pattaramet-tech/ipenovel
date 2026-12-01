import { expect, test } from "@playwright/test";
import { authStatePath, hasAuthState } from "./support/env";
import {
  expectNavbarSignedIn,
  expectSignedInAs,
} from "./support/session";
import { escapeRegExp, gotoOk, watchRuntimeFailures } from "./support/runtime";

function routeUrlPattern(route: string): RegExp {
  return new RegExp(`${escapeRegExp(route)}(?:\\?|$)`);
}

test.describe("@auth authenticated Preview smoke", () => {
  test.beforeEach(() => {
    test.skip(
      !hasAuthState,
      `Authenticated state not found at ${authStatePath}. Run test:e2e:auth:capture first.`
    );
  });

  test("cart resolves as an authenticated page", async ({ page }) => {
    const runtime = watchRuntimeFailures(page);
    await gotoOk(page, "/cart");

    // IPE-STAGING-AUTH-01: the session itself must be valid. An expired
    // storage state renders this page anonymously, and a test that only
    // looks at the page cannot tell that from a broken page.
    await expectSignedInAs(page, "user", "auth smoke /cart");
    await expectNavbarSignedIn(page, "auth smoke /cart");
    await expect(page.locator("h1")).toBeVisible();
    await expect(page).toHaveURL(/\/cart(?:\?|$)/);
    runtime.assertClean();
  });
  test("account and library routes render without same-origin 5xx", async ({
    page,
  }) => {
    const runtime = watchRuntimeFailures(page);

    for (const route of ["/profile", "/my-library", "/my-novels"]) {
      await gotoOk(page, route);
      // These pages keep their URL when signed out and merely swap in a
      // "sign in" prompt, so each one is checked against auth.me as well.
      await expect(
        page,
        `${route}: redirected away from the page.`
      ).toHaveURL(routeUrlPattern(route));
      await expectSignedInAs(page, "user", `auth smoke ${route}`);
      await expectNavbarSignedIn(page, `auth smoke ${route}`);
      await expect(page.locator("body")).toBeVisible();
    }

    runtime.assertClean();
  });
});

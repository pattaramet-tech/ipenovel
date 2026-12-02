/**
 * Whether the global storefront Navbar must be hidden for a given wouter
 * `location`. Pure and DOM-free so it can be unit-tested directly (this
 * repo has no component/DOM test harness).
 *
 * Two sections own their own top-level navigation and must never render
 * alongside the storefront Navbar:
 *   - /admin and every /admin/* route - AdminLayout already renders the
 *     Admin top bar/sidebar (there is no more separate /admin/login page;
 *     an unauthenticated visitor there is sent to the normal /login route
 *     instead - see unauthorizedRedirect.ts). Stacking the storefront
 *     Navbar on top of it visually covers the Admin top bar and its
 *     "Admin Menu" trigger on narrow viewports (storefront Navbar is
 *     sticky top-0 z-50; the Admin mobile top bar is fixed top-0 z-40
 *     lg:hidden).
 *   - /read/* - ReaderPage renders its own sticky header (back button,
 *     episode title, font/theme/TOC controls); see Navbar.tsx's prior
 *     inline comment for the stacking-sticky-headers issue this avoided.
 */
function normalizeStorefrontPath(location: string): string {
  const bare = location.split(/[?#]/)[0] ?? "";
  const lower = bare.toLowerCase();
  if (lower.length > 1 && lower.endsWith("/")) return lower.slice(0, -1);
  return lower;
}

export function shouldHideGlobalNavbar(location: string): boolean {
  const path = normalizeStorefrontPath(location);
  if (path.startsWith("/read/")) return true;
  if (path === "/admin" || path.startsWith("/admin/")) return true;
  return false;
}

/** The single route the Navbar's "กู้คืนบัญชีเดิม" (Account Recovery) item
 *  links to - kept as one exported constant so Navbar.tsx and this file's
 *  own test never risk drifting into two different literal path strings. */
export const ACCOUNT_RECOVERY_NAV_HREF = "/account/recovery";

/**
 * Whether the Navbar's "กู้คืนบัญชีเดิม" (Account Recovery) menu item
 * should render - signed-in users only (anonymous visitors have no account
 * to recover, and the server itself would reject a request from an
 * unauthenticated caller anyway - this is a discoverability affordance,
 * never the security boundary). Pure and DOM-free for the same reason as
 * shouldHideGlobalNavbar above - this repo has no component/DOM test
 * harness, so Navbar.tsx wires its conditional render to this function
 * rather than an inline `isAuthenticated` check that couldn't be
 * unit-tested on its own.
 *
 * Intentionally does NOT depend on the user's role - the storefront
 * Navbar itself never renders on any /admin/* route (see
 * shouldHideGlobalNavbar above), so "not shown in the Admin menu" is
 * already true by construction; an admin who is simply browsing the
 * storefront while signed in sees the same authenticated-user items
 * (profile/logout) as anyone else, and this item is no different.
 */
export function shouldShowAccountRecoveryNavItem(isAuthenticated: boolean): boolean {
  return isAuthenticated;
}

export function isPublicStorefrontPath(location: string): boolean {
  const path = normalizeStorefrontPath(location);
  if (path === "/" || path === "/novels") return true;
  const match = /^\/novels\/([^/]+)$/.exec(path);
  return match !== null && match[1].length > 0;
}

export function shouldThemePublicNavbar(location: string): boolean {
  const path = normalizeStorefrontPath(location);
  if (shouldHideGlobalNavbar(path)) return false;
  if (path === "/workspace" || path.startsWith("/workspace/")) return false;
  if (
    path === "/login" ||
    path === "/account/upgrade-login" ||
    path === "/account/recovery"
  ) {
    return false;
  }
  return true;
}

export function publicToasterTheme(location: string, resolved: "light" | "dark"): "light" | "dark" {
  return isPublicStorefrontPath(location) ? resolved : "light";
}

/** Portaled notification dialogs remain interactive while the mobile nav
 * owns their bell. Only their marked modal content is exempt from Navbar
 * outside-dismiss handling; overlay/background pointer presses are not. */
export function isNotificationLayerEventTarget(target: EventTarget | null): boolean {
  return typeof Element !== "undefined" &&
    target instanceof Element &&
    target.closest("[data-ipe-notification-layer]") !== null;
}

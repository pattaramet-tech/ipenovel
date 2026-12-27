export const SESSIONS_PAGE_PATH = "/profile/sessions";
export const SESSIONS_RETURN_PARAM = "returnTo";
export const DEFAULT_SESSIONS_RETURN_PATH = "/";

const base = "https://sessions-return.invalid";
const blocked = [SESSIONS_PAGE_PATH, "/login", "/auth", "/api", "/oauth"];
const sensitive =
  /(?:^|[?&#])(code|state|access_token|id_token|refresh_token|token|session_token)=/i;

export function isSessionsRoute(pathname: string): boolean {
  return pathname.toLowerCase().replace(/\/+$/, "") === SESSIONS_PAGE_PATH;
}

// Validate both before sending the user to the chooser and when consuming its editable query.
export function safeInternalReturnPath(raw: unknown): string | null {
  if (
    typeof raw !== "string" ||
    raw.length > 1024 ||
    !/^\/(?!\/)/.test(raw) ||
    /\s/.test(raw)
  )
    return null;
  try {
    const url = new URL(raw, base);
    const decoded = decodeURIComponent(raw);
    if (
      url.origin !== base ||
      /[\\\x00-\x1f\x7f-\x9f]/.test(decoded) ||
      sensitive.test(decoded)
    )
      return null;
    // Check after normalization too. Dot segments and encoded separators can hide a blocked route.
    const path = decodeURIComponent(url.pathname).toLowerCase();
    if (path.startsWith("//") || /%(?:2e|2f|5c)/i.test(path)) return null;
    const normalized = new URL(path, base);
    if (normalized.origin !== base || normalized.pathname.startsWith("//"))
      return null;
    if (
      blocked.some(
        prefix =>
          normalized.pathname === prefix ||
          normalized.pathname.startsWith(prefix + "/")
      )
    )
      return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}

export function buildSessionsChooserPath(fromLocation: string): string {
  const back = safeInternalReturnPath(fromLocation);
  return back
    ? `${SESSIONS_PAGE_PATH}?${SESSIONS_RETURN_PARAM}=${encodeURIComponent(back)}`
    : SESSIONS_PAGE_PATH;
}

export function readSessionsReturnPath(location: string): string {
  const queryIndex = location.indexOf("?");
  if (queryIndex < 0) return DEFAULT_SESSIONS_RETURN_PATH;
  const params = new URLSearchParams(
    location.slice(queryIndex + 1).split("#", 1)[0]
  );
  return (
    safeInternalReturnPath(params.get(SESSIONS_RETURN_PARAM)) ??
    DEFAULT_SESSIONS_RETURN_PATH
  );
}

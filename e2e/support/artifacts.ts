import { PRODUCTION_STAGING_HOST } from "./env";

/**
 * IPE-140-R02 - decides whether a Playwright run may record traces and
 * videos.
 *
 * A trace of a context that carries a session cookie is a credential
 * artifact (it records the network exchange and the browser context), and a
 * video shows the signed-in account. On the Production staging target, and
 * whenever E2E_SAFE_ARTIFACTS is set, nothing of that kind is recorded at
 * all: the evidence that remains is the failure screenshot and Playwright's
 * own ARIA snapshot (error-context.md), which cannot hold an HttpOnly cookie.
 *
 * The staging rule cannot be switched off from the environment: it follows
 * from the target alone.
 */
export function wantsSafeArtifacts(flag: string | undefined): boolean {
  return /^(1|true|yes)$/i.test((flag ?? "").trim());
}

export function sessionArtifactsMustBeSafe(
  baseURL: string,
  flag: string | undefined
): boolean {
  if (wantsSafeArtifacts(flag)) return true;
  let host = "";
  try {
    host = new URL(baseURL).hostname;
  } catch {
    return false;
  }
  return host === PRODUCTION_STAGING_HOST;
}

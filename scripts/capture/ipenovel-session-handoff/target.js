// IPE-140-R04: pinned on purpose. The extension reads exactly this site's
// session cookie, by this name, whatever a receiver on loopback claims it is
// capturing. A receiver's word is only ever compared against these values,
// never followed. Only the copy a test makes (scripts/lib/extensionHandoff.mjs)
// carries another origin.
export const TARGET = Object.freeze({
  tool: "e2e-capture-auth",
  origin: "https://production-staging.ipenovel.com",
  cookieName: "app_session_id",
});

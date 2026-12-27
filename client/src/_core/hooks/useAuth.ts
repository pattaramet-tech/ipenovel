import { getLoginUrl } from "@/const";
import { trpc } from "@/lib/trpc";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useLocation } from "wouter";
import { clearLegacyAuthLocalStorageFromWindow } from "./authClientStorage";
import { classifyLogoutFailure } from "./logoutOutcome";
import { buildSessionsChooserPath, isSessionsRoute } from "./sessionsReturnPath";
import { resolveUnauthorizedRedirectTarget } from "./unauthorizedRedirect";

type UseAuthOptions = {
  redirectOnUnauthenticated?: boolean;
};

export function useAuth(options?: UseAuthOptions) {
  const { redirectOnUnauthenticated = false } = options ?? {};
  const utils = trpc.useUtils();
  const [, setLocation] = useLocation();

  const meQuery = trpc.auth.me.useQuery(undefined, {
    // auth.me is a read-only identity probe. Expected anonymous/expired
    // credentials resolve to null server-side, so a thrown query error here
    // represents an infrastructure/transport failure rather than "not
    // logged in". Retry a small, bounded number of times so a cold DB,
    // deployment handoff, or brief network hiccup does not strand /admin on
    // the session-error screen after a single failed request.
    retry: 2,
    retryDelay: attemptIndex => Math.min(500 * 2 ** attemptIndex, 2_000),
    // If a terminal transient failure does occur, returning to the tab or
    // regaining connectivity revalidates automatically; visiting Home first
    // is no longer required to kick auth.me back into life.
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retryOnMount: true,
  });

  const logoutMutation = trpc.auth.logout.useMutation({
    onSuccess: () => {
      utils.auth.me.setData(undefined, null);
    },
  });

  const logout = useCallback(async () => {
    try {
      await logoutMutation.mutateAsync();
    } catch (error: unknown) {
      if (classifyLogoutFailure(error) === "unexpected_error") {
        // A network failure, a 5xx, a timeout - NOT proof the session is
        // invalid. Deliberately does NOT touch the auth.me cache here: a
        // transient logout failure must never make an otherwise-valid
        // session look logged out. Rethrow so the caller (e.g. AdminLayout)
        // knows the logout did not actually happen and can show an error
        // without navigating away.
        throw error;
      }
      // classifyLogoutFailure returned "already_logged_out" (UNAUTHORIZED) -
      // falls through to the same cache-clear as a genuine success below,
      // since "no session" is exactly the end state logout was trying to
      // reach.
    }

    utils.auth.me.setData(undefined, null);
    await utils.auth.me.invalidate();
  }, [logoutMutation, utils]);

  // Source of truth for the signed-in user is the HttpOnly session cookie +
  // this auth.me query (and React Query's own cache) - the full user object
  // is never persisted to localStorage. Runs once on mount (not tied to
  // meQuery.data) purely to clean up a legacy key a browser may still have
  // from before this change; see authClientStorage.ts. Deliberately passes
  // `window` itself, not its localStorage property - reading that property
  // can itself throw in some browsers, and that access must happen inside
  // clearLegacyAuthLocalStorageFromWindow's own try/catch, not here.
  useEffect(() => {
    clearLegacyAuthLocalStorageFromWindow(typeof window === "undefined" ? null : window);
  }, []);

  // R2 Reader Session Controls: (a) session cache handling — a signed-in
  // identity CHANGE (login as a different account on the same browser) clears
  // the whole query cache so no previous account's reader/library data can be
  // served from cache; (b) a pending_choice session (third login) routes to
  // the chooser automatically.
  const queryClient = useQueryClient();
  const userId = meQuery.data?.id ?? null;
  // Track the last NON-NULL identity: meQuery's own pending state (null)
  // must not look like an identity change — clearing on it would evict the
  // auth.me cache mid-load and loop forever.
  const lastIdentityRef = useRef<number | null | undefined>(undefined);
  useEffect(() => {
    if (userId != null) {
      if (lastIdentityRef.current != null && lastIdentityRef.current !== userId) {
        queryClient.clear();
      }
      lastIdentityRef.current = userId;
    }
  }, [userId, queryClient]);

  const sessionsQuery = trpc.auth.sessions.list.useQuery(undefined, {
    enabled: Boolean(meQuery.data),
    retry: false,
    refetchOnWindowFocus: true,
    // The registry is shared with the user's other devices: a revoke or
    // chooser resolution made there must show up here as soon as the tab
    // is active again, not on the next full page load.
    refetchOnReconnect: true,
  });
  // R2: only the PENDING session itself is routed to the chooser. Other
  // (active) sessions of the same account must keep reading undisturbed —
  // a pending login elsewhere never displaces an active reader (policy).
  const pendingSessionChoice = Boolean(
    sessionsQuery.data?.readerSessionControls &&
      (sessionsQuery.data?.sessions ?? []).some(
        s => s.status === "pending_choice" && s.current === true
      )
  );

  // IPE-SESSION-01 (01C): the gated page the browser was on rides along as
  // ?returnTo= so the chooser can send the user back after resolving, but
  // only through buildSessionsChooserPath — the path is validated to a
  // same-origin app path there (no external, protocol-relative, backslash
  // or chooser/login/oauth URL can ever be written into the parameter).
  useEffect(() => {
    if (!pendingSessionChoice) return;
    if (typeof window === "undefined") return;
    // Already on the chooser (loaded directly, or another useAuth instance
    // on the same screen has already moved the browser): navigating again
    // would only stack a duplicate history entry, and re-deriving returnTo
    // from the chooser URL would be a self-loop.
    if (isSessionsRoute(window.location.pathname)) return;
    // replace, not push: the gated page was never usable, so it must not
    // stay in history where Back would land on it and bounce forward again.
    setLocation(
      buildSessionsChooserPath(
        window.location.pathname + window.location.search + window.location.hash
      ),
      { replace: true }
    );
  }, [pendingSessionChoice, setLocation]);

  const state = useMemo(() => {
    return {
      user: meQuery.data ?? null,
      loading: meQuery.isLoading || logoutMutation.isPending,
      error: meQuery.error ?? logoutMutation.error ?? null,
      // Specifically auth.me's own error, never the logout mutation's -
      // see resolveAdminAccessState's authMeError param docstring for why
      // that distinction matters (a failed Logout click must never look
      // like "the whole session is broken").
      authMeError: meQuery.error ?? null,
      isAuthenticated: Boolean(meQuery.data),
      // Distinct from `loading` (which also covers the initial auth.me
      // fetch) so a caller that only cares about "is a logout in flight
      // right now" - e.g. to disable a Logout button and prevent a
      // double-click double-submit - doesn't have to reason about whether
      // `loading` is true for that reason or because auth.me just hasn't
      // resolved yet.
      isLoggingOut: logoutMutation.isPending,
    };
  }, [
    meQuery.data,
    meQuery.error,
    meQuery.isLoading,
    logoutMutation.error,
    logoutMutation.isPending,
  ]);

  // Narrow, path-aware redirect - see resolveUnauthorizedRedirectTarget's
  // docstring: /admin and /admin/* go back to the literal /login page
  // (there is no separate local admin login anymore - an admin signs in
  // through the exact same Manus/Google/transition flow as everyone else),
  // every other route keeps going to the OAuth login flow, and /login
  // itself is never redirected (would otherwise strand the login form in a
  // loop). getLoginUrl() is only ever called for the "oauth" target - never
  // unconditionally, so an admin route never depends on OAuth config being
  // present just to decide "no redirect needed here."
  //
  // Only reacts to a CONFIRMED "no session" (meQuery settled, no error, and
  // state.user is null). Never redirects while auth.me is still loading,
  // and - just as importantly - never redirects when auth.me itself failed
  // with an infrastructure error (meQuery.error): that failure means we
  // don't actually know whether there's a session or not, so treating it
  // as "definitely logged out" would be wrong and could redirect an
  // otherwise-valid admin away from the page they were on. Never reacts to
  // FORBIDDEN either (a real, signed-in user whose role just isn't admin) -
  // a fundamentally different state this effect must never touch.
  useEffect(() => {
    if (!redirectOnUnauthenticated) return;
    if (meQuery.isLoading || logoutMutation.isPending) return;
    if (meQuery.error) return;
    if (state.user) return;
    if (typeof window === "undefined") return;

    const target = resolveUnauthorizedRedirectTarget(window.location.pathname);
    if (target === "none") return;
    window.location.href = target === "admin_login" ? "/login" : getLoginUrl();
  }, [
    redirectOnUnauthenticated,
    logoutMutation.isPending,
    meQuery.isLoading,
    meQuery.error,
    state.user,
  ]);

  return {
    ...state,
    refresh: () => meQuery.refetch(),
    logout,
    // R2: true when this browser's session still needs its third-login
    // chooser resolution (exposed for pages that want an inline banner).
    pendingSessionChoice,
    currentLogins: sessionsQuery.data ?? null,
  };
}

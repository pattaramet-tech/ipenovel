import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import {
  createBulkOperationKeyManager,
  makeBulkOperationKey,
} from "./bulkOperationKeys";
import {
  NotificationCenter,
  type NotificationFilter,
  type NotificationItem,
} from "./NotificationCenter";
import {
  NotificationPreferences,
  effectivePreference,
} from "./NotificationPreferences";
import type { NotificationKind } from "@shared/notificationKindCatalog";
import { purchaseActionHref, type PurchaseAction } from "@shared/purchaseHistory";
import { useLocation } from "wouter";

/**
 * R40R58 LOCAL UI INTEGRATION GATE. The notification UI ships wired but
 * DEFAULT-OFF: it only renders in an environment that explicitly opts in at
 * build time (VITE_NOTIFICATIONS_UI_ENABLED=true). This is a UX gate only -
 * the server's protectedProcedure + notification gate remain the only
 * security boundary, and a hidden bell never means hidden API access.
 */
const UI_GATE = import.meta.env.VITE_NOTIFICATIONS_UI_ENABLED === "true";

const PAGE_SIZE = 20;

export interface NotificationAccountScope {
  readonly userId: number;
  readonly sessionEpoch: number;
}

export type NotificationSurface = "bell" | "preferences";

export interface NotificationTransportClient {
  notifications: {
    unreadCount: {
      query: (input?: undefined, opts?: { signal?: AbortSignal }) => Promise<{ count: number }>;
    };
    list: {
      query: (
        input: { category: NotificationFilter; limit: number; cursor?: string },
        opts?: { signal?: AbortSignal },
      ) => Promise<{
        items: Array<{
          id: string;
          category: "finance" | "novel" | "engagement";
          title: string;
          summary: string;
          createdAt: Date | string;
          readAt: Date | string | null;
          purchaseAction?: PurchaseAction;
          novelId?: number;
        }>;
        nextCursor: string | null;
      }>;
    };
    markRead: {
      mutate: (input: { id: string }) => Promise<{ success: true }>;
    };
    markAllRead: {
      mutate: (input: { operationKey: string }) => Promise<unknown>;
    };
    deleteAll: {
      mutate: (input: { operationKey: string }) => Promise<unknown>;
    };
    preferences: {
      query: (
        input?: undefined,
        opts?: { signal?: AbortSignal },
      ) => Promise<Partial<Record<NotificationKind, boolean>>>;
    };
    setPreference: {
      mutate: (input: { kind: NotificationKind; enabled: boolean }) => Promise<{ success: true }>;
    };
  };
}

interface ClientScopeTracker {
  userId: number | null;
  epoch: number;
  activeMounts: number;
  surfaceMounts: Map<string, number>;
}

const clientScopeTrackers = new WeakMap<QueryClient, ClientScopeTracker>();

function getOrCreateTracker(queryClient: QueryClient): ClientScopeTracker {
  let tracker = clientScopeTrackers.get(queryClient);
  if (!tracker) {
    tracker = { userId: null, epoch: 0, activeMounts: 0, surfaceMounts: new Map() };
    clientScopeTrackers.set(queryClient, tracker);
  }
  return tracker;
}

function surfaceMountKey(scope: NotificationAccountScope, surface: NotificationSurface): string {
  return `${scope.userId}:${scope.sessionEpoch}:${surface}`;
}

export function resolveAuthenticatedUserId(
  isAuthenticated: boolean,
  user: { id?: unknown } | null | undefined,
): number | null {
  if (!isAuthenticated) return null;
  const id = user?.id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Resolves the synchronous `(userId, sessionEpoch)` scope for this QueryClient
 * DURING render (never deferred to useEffect). Any identity change (A -> B,
 * A -> null, or null -> A after logout) immediately advances `sessionEpoch`,
 * causing the session subtree to remount with brand-new user+epoch query keys
 * so Render 1 can never read another account's (or pre-logout) cached rows.
 */
export function resolveNotificationAccountScope(
  queryClient: QueryClient,
  isAuthenticated: boolean,
  user: { id?: unknown } | null | undefined,
): NotificationAccountScope | null {
  const userId = resolveAuthenticatedUserId(isAuthenticated, user);
  const tracker = getOrCreateTracker(queryClient);
  if (userId === null) {
    if (tracker.userId !== null) {
      tracker.userId = null;
      tracker.epoch += 1;
    }
    return null;
  }
  if (tracker.userId !== userId) {
    tracker.userId = userId;
    tracker.epoch += 1;
  }
  return { userId: tracker.userId, sessionEpoch: tracker.epoch };
}

export function notificationScopeKey(scope: NotificationAccountScope): string {
  return `u${scope.userId}:e${scope.sessionEpoch}`;
}

export function notificationSurfacePrefix(
  scope: NotificationAccountScope,
  surface: NotificationSurface,
) {
  return ["notifications", scope.userId, scope.sessionEpoch, surface] as const;
}

export function notificationUnreadQueryKey(scope: NotificationAccountScope) {
  return ["notifications", scope.userId, scope.sessionEpoch, "bell", "unreadCount"] as const;
}

export function notificationListQueryKey(
  scope: NotificationAccountScope,
  category: NotificationFilter,
  limit: number,
) {
  return ["notifications", scope.userId, scope.sessionEpoch, "bell", "list", category, limit] as const;
}

export function notificationPreferencesQueryKey(scope: NotificationAccountScope) {
  return ["notifications", scope.userId, scope.sessionEpoch, "preferences"] as const;
}

/**
 * Matches both identity-scoped notification query keys (`["notifications", userId, epoch, ...]`)
 * and tRPC v11 nested query keys (`[["notifications", "list"], ...]`) so identity changes
 * (login, logout, account switch) genuinely cancel and purge every cached notification query.
 */
export function isNotificationQueryKey(queryKey: readonly unknown[]): boolean {
  if (queryKey.length === 0) return false;
  const first = queryKey[0];
  if (first === "notifications") return true;
  return Array.isArray(first) && first[0] === "notifications";
}

export function isNotificationQueryForScope(
  queryKey: readonly unknown[],
  scope: NotificationAccountScope,
): boolean {
  return (
    queryKey.length >= 3 &&
    queryKey[0] === "notifications" &&
    queryKey[1] === scope.userId &&
    queryKey[2] === scope.sessionEpoch
  );
}

/**
 * Cancels in-flight fetches (triggering their AbortSignals) and evicts cached
 * notification queries belonging to any identity/epoch other than `exceptScope`
 * (or all notification queries when `exceptScope` is null).
 */
export function purgeStaleNotificationQueries(
  queryClient: QueryClient,
  exceptScope: NotificationAccountScope | null,
): void {
  const predicate = (query: { queryKey: readonly unknown[] }) => {
    if (!isNotificationQueryKey(query.queryKey)) return false;
    if (exceptScope !== null && isNotificationQueryForScope(query.queryKey, exceptScope)) {
      return false;
    }
    return true;
  };
  void queryClient.cancelQueries({ predicate });
  queryClient.removeQueries({ predicate });
}

export function purgeNotificationSurfaceQueries(
  queryClient: QueryClient,
  scope: NotificationAccountScope,
  surface: NotificationSurface,
): void {
  const queryKey = notificationSurfacePrefix(scope, surface);
  void queryClient.cancelQueries({ queryKey });
  queryClient.removeQueries({ queryKey });
}

function useNotificationSessionLifecycle(
  queryClient: QueryClient,
  scope: NotificationAccountScope,
  surface: NotificationSurface,
): React.MutableRefObject<boolean> {
  const activeRef = useRef(true);
  // Keep activeRef synchronously aligned with whether this mounted session
  // still owns the QueryClient's active (userId, sessionEpoch) scope.
  activeRef.current = true;

  useEffect(() => {
    activeRef.current = true;
    const tracker = getOrCreateTracker(queryClient);
    const mountKey = surfaceMountKey(scope, surface);
    tracker.activeMounts += 1;
    tracker.surfaceMounts.set(mountKey, (tracker.surfaceMounts.get(mountKey) ?? 0) + 1);

    // Cancel and evict any lingering queries from previous accounts/epochs.
    purgeStaleNotificationQueries(queryClient, scope);

    return () => {
      activeRef.current = false;
      const current = getOrCreateTracker(queryClient);
      const remainingForSurface = Math.max(0, (current.surfaceMounts.get(mountKey) ?? 1) - 1);
      if (remainingForSurface === 0) {
        current.surfaceMounts.delete(mountKey);
        purgeNotificationSurfaceQueries(queryClient, scope, surface);
      } else {
        current.surfaceMounts.set(mountKey, remainingForSurface);
      }
      current.activeMounts = Math.max(0, current.activeMounts - 1);
      // When every notification session for this account has unmounted (e.g.
      // Navbar conditionally unmounting the bell on logout), advance the epoch
      // and clear the active identity so a subsequent re-login of the same
      // account starts in a fresh epoch and cannot be polluted by late responses.
      if (
        current.activeMounts === 0 &&
        current.userId === scope.userId &&
        current.epoch === scope.sessionEpoch
      ) {
        current.userId = null;
        current.epoch += 1;
        purgeStaleNotificationQueries(queryClient, null);
      }
    };
  }, [queryClient, scope.userId, scope.sessionEpoch, surface]);

  return activeRef;
}

function isScopeStillCurrent(
  queryClient: QueryClient,
  scope: NotificationAccountScope,
  activeRef: React.MutableRefObject<boolean>,
): boolean {
  if (!activeRef.current) return false;
  const tracker = clientScopeTrackers.get(queryClient);
  if (!tracker) return false;
  return tracker.userId === scope.userId && tracker.epoch === scope.sessionEpoch;
}

export interface NotificationSessionProps {
  scope: NotificationAccountScope;
  client?: NotificationTransportClient;
}

function useNotificationClient(override?: NotificationTransportClient): NotificationTransportClient {
  if (override) return override;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const utils = trpc.useUtils();
  return utils.client as unknown as NotificationTransportClient;
}

/**
 * Identity-isolated Notification Bell session subtree.
 * Mounted with `key={notificationScopeKey(scope)}` so switching accounts or
 * logging out destroys every local state variable, bulk operation key,
 * TanStack Query observer, and mutation callback boundary synchronously on
 * Render 1.
 */
export function NotificationBellSession({ scope, client: clientOverride }: NotificationSessionProps) {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const client = useNotificationClient(clientOverride);
  const activeRef = useNotificationSessionLifecycle(queryClient, scope, "bell");

  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<NotificationFilter>("all");
  const keyManager = useMemo(
    () => createBulkOperationKeyManager(kind => makeBulkOperationKey(kind, scope.userId)),
    [scope.userId, scope.sessionEpoch],
  );

  const unreadQueryKey = notificationUnreadQueryKey(scope);
  const listQueryKey = notificationListQueryKey(scope, filter, PAGE_SIZE);

  const unread = useQuery({
    queryKey: unreadQueryKey,
    queryFn: async ({ signal }) => client.notifications.unreadCount.query(undefined, { signal }),
    refetchOnWindowFocus: false,
    retry: 1,
  });

  const list = useInfiniteQuery({
    queryKey: listQueryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      client.notifications.list.query(
        { category: filter, limit: PAGE_SIZE, cursor: pageParam },
        { signal },
      ),
    getNextPageParam: lastPage => lastPage.nextCursor ?? undefined,
    refetchOnWindowFocus: false,
    retry: 1,
  });

  const items: readonly NotificationItem[] = useMemo(
    () =>
      (list.data ? list.data.pages.flatMap(page => page.items) : []).map(item => ({
        ...item,
        // over HTTP these arrive as JSON strings; the inferred server type is
        // Date - normalize both so the presentation contract holds
        createdAt:
          item.createdAt instanceof Date ? item.createdAt.toISOString() : String(item.createdAt),
        readAt:
          item.readAt === null || item.readAt === undefined
            ? null
            : item.readAt instanceof Date
              ? item.readAt.toISOString()
              : String(item.readAt),
      })),
    [list.data],
  );
  const loadError = unread.isError || list.isError ? "โหลดการแจ้งเตือนไม่สำเร็จ กรุณาลองอีกครั้ง" : null;

  const invalidateOwnBell = () => {
    if (!isScopeStillCurrent(queryClient, scope, activeRef)) return;
    void queryClient.invalidateQueries({ queryKey: notificationSurfacePrefix(scope, "bell") });
  };

  const markRead = useMutation({
    mutationKey: ["notifications", scope.userId, scope.sessionEpoch, "bell", "markRead"],
    mutationFn: (input: { id: string }) => client.notifications.markRead.mutate(input),
    onSuccess: () => {
      invalidateOwnBell();
    },
  });

  const bulkMutation = useMutation({
    mutationKey: ["notifications", scope.userId, scope.sessionEpoch, "bell", "markAllRead"],
    mutationFn: (input: { operationKey: string }) => client.notifications.markAllRead.mutate(input),
    onSuccess: () => {
      if (!isScopeStillCurrent(queryClient, scope, activeRef)) return;
      keyManager.confirmSuccess("mark_all_read");
      invalidateOwnBell();
    },
  });

  const deleteAllMutation = useMutation({
    mutationKey: ["notifications", scope.userId, scope.sessionEpoch, "bell", "deleteAll"],
    mutationFn: (input: { operationKey: string }) => client.notifications.deleteAll.mutate(input),
    onSuccess: () => {
      if (!isScopeStillCurrent(queryClient, scope, activeRef)) return;
      keyManager.confirmSuccess("delete_all");
      invalidateOwnBell();
    },
  });

  return (
    <NotificationCenter
      open={open}
      onOpenChange={next => {
        setOpen(next);
      }}
      items={items}
      activeFilter={filter}
      onFilterChange={next => {
        setFilter(next);
      }}
      hasMore={list.hasNextPage}
      loadingMore={list.isFetchingNextPage}
      onLoadMore={async () => {
        await list.fetchNextPage();
      }}
      unreadCount={unread.data ? unread.data.count : null}
      loading={unread.isLoading || list.isLoading}
      loadError={loadError}
      onRefresh={async () => {
        await Promise.all([unread.refetch(), list.refetch()]);
      }}
      onMarkRead={async id => {
        await markRead.mutateAsync({ id });
      }}
      onMarkAllRead={async () => {
        await bulkMutation.mutateAsync({ operationKey: keyManager.begin("mark_all_read") });
      }}
      onDeleteAll={async () => {
        await deleteAllMutation.mutateAsync({ operationKey: keyManager.begin("delete_all") });
      }}
      onOpenItem={async id => {
        if (!isScopeStillCurrent(queryClient, scope, activeRef)) return;
        const item = items.find(row => row.id === id);
        const href = item?.category === "novel" && item.novelId && Number.isSafeInteger(item.novelId) && item.novelId > 0
          ? "/novels/" + item.novelId : purchaseActionHref(item?.purchaseAction);
        await markRead.mutateAsync({ id });
        // A delayed response from a prior account must never navigate the new session.
        if (href && isScopeStillCurrent(queryClient, scope, activeRef)) {
          setOpen(false);
          navigate(href);
        }
      }}
    />
  );
}

/**
 * Identity-isolated Notification Preferences session subtree.
 * Mounted with `key={notificationScopeKey(scope)}` so switching accounts or
 * logging out destroys every preference observer and mutation callback
 * boundary synchronously on Render 1.
 */
export function NotificationPreferencesSession({
  scope,
  client: clientOverride,
}: NotificationSessionProps) {
  const queryClient = useQueryClient();
  const client = useNotificationClient(clientOverride);
  const activeRef = useNotificationSessionLifecycle(queryClient, scope, "preferences");

  const preferencesQueryKey = notificationPreferencesQueryKey(scope);

  const preferences = useQuery({
    queryKey: preferencesQueryKey,
    queryFn: async ({ signal }) => client.notifications.preferences.query(undefined, { signal }),
    refetchOnWindowFocus: false,
    retry: 1,
  });

  const setPreference = useMutation({
    mutationKey: ["notifications", scope.userId, scope.sessionEpoch, "preferences", "set"],
    mutationFn: (input: { kind: NotificationKind; enabled: boolean }) =>
      client.notifications.setPreference.mutate(input),
    onSuccess: () => {
      if (!isScopeStillCurrent(queryClient, scope, activeRef)) return;
      void queryClient.invalidateQueries({ queryKey: preferencesQueryKey });
    },
  });

  return (
    <NotificationPreferences
      values={preferences.data ?? null}
      isLoading={preferences.isLoading}
      error={preferences.isError ? "โหลดการตั้งค่าไม่สำเร็จ" : null}
      onUpdate={async (kind: NotificationKind, next: boolean) => {
        await setPreference.mutateAsync({ kind, enabled: next });
      }}
      onReload={async () => {
        await preferences.refetch();
      }}
    />
  );
}

export interface NotificationContainerTestProps {
  /** Test-only override for the build-time UI gate (production callers omit this). */
  uiGateOverride?: boolean;
  /** Test-only transport override (production callers use trpc.useUtils().client). */
  clientOverride?: NotificationTransportClient;
}

/**
 * Authenticated container wiring the existing controlled NotificationCenter
 * presentation to the real server API. Server authority is absolute:
 *   - data comes only from trpc.notifications.* (never fabricated client
 *     data, never a locally computed unread count),
 *   - pagination is the server's signed cursor,
 *   - no optimistic mutation is ever shown as success before the server
 *     commits,
 *   - every query, observer, AbortSignal, bulk key, and mutation callback is
 *     strictly scoped to `(userId, sessionEpoch)` and remounted via React `key`
 *     so Render 1 after an account switch never reads another account's cache
 *     and late responses/mutations from a prior account cannot leak across.
 */
export function NotificationBellContainer(props?: NotificationContainerTestProps) {
  const { user, isAuthenticated } = useAuth();
  const queryClient = useQueryClient();
  const gateEnabled = props?.uiGateOverride ?? UI_GATE;
  const scope = resolveNotificationAccountScope(queryClient, isAuthenticated, user);

  useEffect(() => {
    if (!gateEnabled || scope === null) {
      purgeStaleNotificationQueries(queryClient, null);
    }
  }, [gateEnabled, scope?.userId, scope?.sessionEpoch, queryClient]);

  if (!gateEnabled || scope === null) return null;

  return (
    <NotificationBellSession
      key={notificationScopeKey(scope)}
      scope={scope}
      client={props?.clientOverride}
    />
  );
}

/**
 * Authenticated container for the existing NotificationPreferences
 * presentation, bound to the real server preference API with the same
 * `(userId, sessionEpoch)` isolation rules as the bell. Render null when the
 * UI gate is off or the viewer is not signed in.
 */
export function NotificationPreferencesContainer(props?: NotificationContainerTestProps) {
  const { user, isAuthenticated } = useAuth();
  const queryClient = useQueryClient();
  const gateEnabled = props?.uiGateOverride ?? UI_GATE;
  const scope = resolveNotificationAccountScope(queryClient, isAuthenticated, user);

  useEffect(() => {
    if (!gateEnabled || scope === null) {
      purgeStaleNotificationQueries(queryClient, null);
    }
  }, [gateEnabled, scope?.userId, scope?.sessionEpoch, queryClient]);

  if (!gateEnabled || scope === null) return null;

  return (
    <NotificationPreferencesSession
      key={notificationScopeKey(scope)}
      scope={scope}
      client={props?.clientOverride}
    />
  );
}

/** Exposed for the acceptance tests: the build-time UI gate state. */
export function notificationUiGateEnabled(): boolean {
  return UI_GATE;
}

// Re-exported so the acceptance harness can assert effective defaults
// without reaching into the presentation component's internals.
export { effectivePreference };

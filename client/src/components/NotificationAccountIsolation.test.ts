// @vitest-environment jsdom
import React, { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { isNotificationLayerEventTarget } from "./navbarVisibility";
import type { NotificationKind } from "@shared/notificationKindCatalog";
import {
  NotificationBellContainer,
  NotificationPreferencesContainer,
  isNotificationQueryKey,
  type NotificationTransportClient,
} from "./NotificationBellContainer";

type MockAuthState = {
  user: { id: number; name?: string } | null;
  isAuthenticated: boolean;
  loading: boolean;
  error: null;
  authMeError: null;
  isLoggingOut: boolean;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
};

let mockAuthState: MockAuthState = {
  user: null,
  isAuthenticated: false,
  loading: false,
  error: null,
  authMeError: null,
  isLoggingOut: false,
  logout: async () => {},
  refresh: async () => {},
};

vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => mockAuthState,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setAuthUser(user: { id: number; name?: string } | null) {
  mockAuthState = {
    ...mockAuthState,
    user,
    isAuthenticated: user !== null,
  };
}

function makeItem(id: string, title: string, category: "finance" | "novel" | "engagement" = "finance") {
  return {
    id,
    category,
    title,
    summary: `summary-${id}`,
    createdAt: "2026-12-01T10:00:00.000Z",
    readAt: null,
  };
}

beforeEach(() => {
  setAuthUser(null);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("IPE-NOTIFICATION-R01R1 (F01) — Account Isolation Closure", () => {
  it("prevents Render-1 flash of Account A unread badge and inbox rows on A -> B switch", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pendingBUnread = deferred<{ count: number }>();
    const pendingBList = deferred<{ items: ReturnType<typeof makeItem>[]; nextCursor: string | null }>();
    let currentOwner: "A" | "B" = "A";

    const client: NotificationTransportClient = {
      notifications: {
        unreadCount: {
          query: vi.fn(async () => (currentOwner === "A" ? { count: 7 } : pendingBUnread.promise)),
        },
        list: {
          query: vi.fn(async () =>
            currentOwner === "A"
              ? { items: [makeItem("101", "เติมเงินสำเร็จ")], nextCursor: null }
              : pendingBList.promise
          ),
        },
        markRead: { mutate: vi.fn(async () => ({ success: true as const })) },
        markAllRead: { mutate: vi.fn(async () => ({ affected: 1 })) },
        deleteAll: { mutate: vi.fn(async () => ({ affected: 1 })) },
        preferences: { query: vi.fn(async () => ({})) },
        setPreference: { mutate: vi.fn(async () => ({ success: true as const })) },
      },
    };

    setAuthUser({ id: 101, name: "Account A" });
    const view = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
      ),
    );

    // Account A loads and opens inbox
    const bellA = await screen.findByRole("button", { name: /มี 7 รายการยังไม่อ่าน/ });
    expect(bellA.textContent).toContain("7");
    fireEvent.click(bellA);
    expect(await screen.findByText("เติมเงินสำเร็จ")).toBeTruthy();

    // Switch synchronously to Account B while Account B's queries stay PENDING.
    currentOwner = "B";
    setAuthUser({ id: 202, name: "Account B" });
    view.rerender(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
      ),
    );

    // RENDER 1 assertion (before Account B promises resolve):
    // Account A's badge (7) and inbox row ("เติมเงินสำเร็จ") MUST NOT appear even momentarily.
    const bellB = screen.getByRole("button", { name: /^เปิดการแจ้งเตือน/ });
    expect(bellB.getAttribute("aria-label")).toBe("เปิดการแจ้งเตือน");
    expect(bellB.textContent).not.toContain("7");
    expect(screen.queryByText("เติมเงินสำเร็จ")).toBeNull();

    // Verify QueryClient only holds Account B's scoped keys (Account A purged)
    const remainingKeys = queryClient
      .getQueryCache()
      .getAll()
      .map(q => q.queryKey)
      .filter(k => isNotificationQueryKey(k));
    expect(remainingKeys.length).toBeGreaterThan(0);
    for (const key of remainingKeys) {
      expect(key[1]).toBe(202);
    }

    // Resolve Account B and confirm Account B's own data renders cleanly
    await act(async () => {
      pendingBUnread.resolve({ count: 2 });
      pendingBList.resolve({ items: [makeItem("202", "ซื้อตอนสำเร็จ")], nextCursor: null });
    });

    const bellBLoaded = await screen.findByRole("button", { name: /มี 2 รายการยังไม่อ่าน/ });
    expect(bellBLoaded.textContent).toContain("2");
    fireEvent.click(bellBLoaded);
    expect(await screen.findByText("ซื้อตอนสำเร็จ")).toBeTruthy();
    expect(screen.queryByText("เติมเงินสำเร็จ")).toBeNull();
  });

  it("prevents Render-1 flash of Account A preferences on A -> B switch", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pendingBPrefs = deferred<Partial<Record<NotificationKind, boolean>>>();
    let currentOwner: "A" | "B" = "A";

    const client: NotificationTransportClient = {
      notifications: {
        unreadCount: { query: vi.fn(async () => ({ count: 0 })) },
        list: { query: vi.fn(async () => ({ items: [], nextCursor: null })) },
        markRead: { mutate: vi.fn(async () => ({ success: true as const })) },
        markAllRead: { mutate: vi.fn(async () => ({ affected: 0 })) },
        deleteAll: { mutate: vi.fn(async () => ({ affected: 0 })) },
        preferences: {
          query: vi.fn(async () =>
            currentOwner === "A"
              ? { wallet_topup_approved: false, novel_published: true }
              : pendingBPrefs.promise
          ),
        },
        setPreference: { mutate: vi.fn(async () => ({ success: true as const })) },
      },
    };

    setAuthUser({ id: 101, name: "Account A" });
    const view = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(NotificationPreferencesContainer, { uiGateOverride: true, clientOverride: client }),
      ),
    );

    // Wait until Account A's preferences finish loading (checkboxes enabled)
    await waitFor(() => {
      const box = view.container.querySelector('input[name="novel_published"]') as HTMLInputElement | null;
      expect(box && !box.disabled && box.checked).toBe(true);
    });
    const financeBoxA = view.container.querySelector('input[name="wallet_topup_approved"]') as HTMLInputElement;
    const novelBoxA = view.container.querySelector('input[name="novel_published"]') as HTMLInputElement;
    expect(financeBoxA.checked).toBe(false); // wallet_topup_approved = false for A
    expect(novelBoxA.checked).toBe(true); // novel_published = true for A

    // Switch synchronously to Account B while Account B's preferences stay PENDING.
    currentOwner = "B";
    setAuthUser({ id: 202, name: "Account B" });
    view.rerender(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(NotificationPreferencesContainer, { uiGateOverride: true, clientOverride: client }),
      ),
    );

    // RENDER 1 assertion: loading state is active, all checkboxes are disabled (values === null),
    // and Account A's `novel_published = true` NEVER flashes onto Account B.
    expect(screen.getByText("กำลังโหลดการตั้งค่า…")).toBeTruthy();
    const novelBoxBRender1 = view.container.querySelector('input[name="novel_published"]') as HTMLInputElement;
    expect(novelBoxBRender1.disabled).toBe(true);
    expect(novelBoxBRender1.checked).toBe(false);

    await act(async () => {
      pendingBPrefs.resolve({ wallet_topup_approved: true, novel_published: false });
    });

    await waitFor(() => {
      const box = view.container.querySelector('input[name="wallet_topup_approved"]') as HTMLInputElement | null;
      expect(box && !box.disabled && box.checked).toBe(true);
    });
    const financeBoxB = view.container.querySelector('input[name="wallet_topup_approved"]') as HTMLInputElement;
    const novelBoxB = view.container.querySelector('input[name="novel_published"]') as HTMLInputElement;
    expect(financeBoxB.checked).toBe(true);
    expect(novelBoxB.checked).toBe(false);
  });

  it("blocks late responses from Account A from overwriting Account B inbox, unread count, or preferences", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const slowAUnread = deferred<{ count: number }>();
    const slowAList = deferred<{ items: ReturnType<typeof makeItem>[]; nextCursor: string | null }>();
    const slowAPrefs = deferred<Partial<Record<NotificationKind, boolean>>>();
    const signalsA: AbortSignal[] = [];
    let currentOwner: "A" | "B" = "A";

    const client: NotificationTransportClient = {
      notifications: {
        unreadCount: {
          query: vi.fn(async (_input, opts) => {
            if (currentOwner === "A") {
              if (opts?.signal) signalsA.push(opts.signal);
              return slowAUnread.promise;
            }
            return { count: 1 };
          }),
        },
        list: {
          query: vi.fn(async (_input, opts) => {
            if (currentOwner === "A") {
              if (opts?.signal) signalsA.push(opts.signal);
              return slowAList.promise;
            }
            return { items: [makeItem("202", "ซื้อตอนสำเร็จ")], nextCursor: null };
          }),
        },
        markRead: { mutate: vi.fn(async () => ({ success: true as const })) },
        markAllRead: { mutate: vi.fn(async () => ({ affected: 0 })) },
        deleteAll: { mutate: vi.fn(async () => ({ affected: 0 })) },
        preferences: {
          query: vi.fn(async (_input, opts) => {
            if (currentOwner === "A") {
              if (opts?.signal) signalsA.push(opts.signal);
              return slowAPrefs.promise;
            }
            return { wallet_topup_approved: true, novel_published: false };
          }),
        },
        setPreference: { mutate: vi.fn(async () => ({ success: true as const })) },
      },
    };

    setAuthUser({ id: 101, name: "Account A" });
    const view = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          React.Fragment,
          null,
          createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
          createElement(NotificationPreferencesContainer, { uiGateOverride: true, clientOverride: client }),
        ),
      ),
    );

    await waitFor(() => {
      expect(signalsA.length).toBe(3);
    });

    // Switch to Account B while Account A's 3 requests are still in flight.
    currentOwner = "B";
    setAuthUser({ id: 202, name: "Account B" });
    view.rerender(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          React.Fragment,
          null,
          createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
          createElement(NotificationPreferencesContainer, { uiGateOverride: true, clientOverride: client }),
        ),
      ),
    );

    // Account A's AbortSignals must be aborted on unmount/switch.
    await waitFor(() => {
      expect(signalsA.every(s => s.aborted)).toBe(true);
    });

    // Account B loads its own data.
    const bellB = await screen.findByRole("button", { name: /มี 1 รายการยังไม่อ่าน/ });
    await waitFor(() => {
      expect(view.container.querySelector('input[name="wallet_topup_approved"]')).toBeTruthy();
    });
    expect((view.container.querySelector('input[name="wallet_topup_approved"]') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(bellB);
    expect(await screen.findByText("ซื้อตอนสำเร็จ")).toBeTruthy();

    // Now resolve Account A's STALE promises (simulating a transport that ignores abort).
    await act(async () => {
      slowAUnread.resolve({ count: 88 });
      slowAList.resolve({ items: [makeItem("101", "เติมเงินสำเร็จ")], nextCursor: null });
      slowAPrefs.resolve({ wallet_topup_approved: false, novel_published: true });
    });

    // Account B's UI MUST remain 100% Account B's data.
    expect(view.container.querySelector('button[aria-label="เปิดการแจ้งเตือน มี 1 รายการยังไม่อ่าน"]')?.textContent).toContain("1");
    expect(screen.getByText("ซื้อตอนสำเร็จ")).toBeTruthy();
    expect(screen.queryByText("เติมเงินสำเร็จ")).toBeNull();
    expect((view.container.querySelector('input[name="wallet_topup_approved"]') as HTMLInputElement).checked).toBe(true);
    expect((view.container.querySelector('input[name="novel_published"]') as HTMLInputElement).checked).toBe(false);
  });

  it("ignores late mutation callbacks from Account A after switching to Account B", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pendingAMarkRead = deferred<{ success: true }>();
    const pendingAMarkAll = deferred<{ affected: number }>();
    const pendingASetPref = deferred<{ success: true }>();
    let currentOwner: "A" | "B" = "A";
    let bUnreadCalls = 0;
    let bListCalls = 0;
    let bPrefsCalls = 0;

    const client: NotificationTransportClient = {
      notifications: {
        unreadCount: {
          query: vi.fn(async () => {
            if (currentOwner === "B") bUnreadCalls += 1;
            return { count: currentOwner === "A" ? 4 : 3 };
          }),
        },
        list: {
          query: vi.fn(async () => {
            if (currentOwner === "B") bListCalls += 1;
            return {
              items: [makeItem(currentOwner === "A" ? "101" : "202", currentOwner === "A" ? "เติมเงินสำเร็จ" : "ซื้อตอนสำเร็จ")],
              nextCursor: null,
            };
          }),
        },
        markRead: {
          mutate: vi.fn(async () => (currentOwner === "A" ? pendingAMarkRead.promise : { success: true as const })),
        },
        markAllRead: {
          mutate: vi.fn(async () => (currentOwner === "A" ? pendingAMarkAll.promise : { affected: 3 })),
        },
        deleteAll: { mutate: vi.fn(async () => ({ affected: 0 })) },
        preferences: {
          query: vi.fn(async () => {
            if (currentOwner === "B") bPrefsCalls += 1;
            return { wallet_topup_approved: true };
          }),
        },
        setPreference: {
          mutate: vi.fn(async () => (currentOwner === "A" ? pendingASetPref.promise : { success: true as const })),
        },
      },
    };

    setAuthUser({ id: 101, name: "Account A" });
    const view = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          React.Fragment,
          null,
          createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
          createElement(NotificationPreferencesContainer, { uiGateOverride: true, clientOverride: client }),
        ),
      ),
    );

    // Account A triggers setPreference, markRead, and markAllRead (all remain in flight)
    await waitFor(() => {
      const box = view.container.querySelector('input[name="wallet_topup_approved"]') as HTMLInputElement | null;
      expect(box && !box.disabled).toBe(true);
    });
    const checkboxA = view.container.querySelector('input[name="wallet_topup_approved"]') as HTMLInputElement;
    fireEvent.click(checkboxA);
    const bellA = await screen.findByRole("button", { name: /มี 4 รายการยังไม่อ่าน/ });
    fireEvent.click(bellA);
    const markReadBtn = await screen.findByRole("button", { name: /ทำเครื่องหมายอ่านแล้ว/ });
    fireEvent.click(markReadBtn);

    await waitFor(() => {
      expect(client.notifications.markRead.mutate).toHaveBeenCalledTimes(1);
      expect(client.notifications.setPreference.mutate).toHaveBeenCalledTimes(1);
    });

    // Switch to Account B before Account A's mutations settle
    currentOwner = "B";
    setAuthUser({ id: 202, name: "Account B" });
    view.rerender(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          React.Fragment,
          null,
          createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
          createElement(NotificationPreferencesContainer, { uiGateOverride: true, clientOverride: client }),
        ),
      ),
    );

    await screen.findByRole("button", { name: /มี 3 รายการยังไม่อ่าน/ });
    await screen.findAllByRole("checkbox");
    const callsBeforeStaleSettle = { bUnreadCalls, bListCalls, bPrefsCalls };

    // Resolve Account A's stale mutations
    await act(async () => {
      pendingAMarkRead.resolve({ success: true });
      pendingAMarkAll.resolve({ affected: 4 }); // markAllRead was never fired; resolve defensively
      pendingASetPref.resolve({ success: true });
    });

    // Account A's late mutation onSuccess must NOT invalidate or refetch Account B's queries
    expect({ bUnreadCalls, bListCalls, bPrefsCalls }).toEqual(callsBeforeStaleSettle);
    expect(screen.getByRole("button", { name: /มี 3 รายการยังไม่อ่าน/ }).textContent).toContain("3");
  });

  it("ignores late markAllRead bulk mutation callbacks and never corrupts Account B bulk operation keys", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pendingAMarkAll = deferred<{ affected: number }>();
    let currentOwner: "A" | "B" = "A";
    let bUnreadCalls = 0;
    const observedKeys: string[] = [];

    const client: NotificationTransportClient = {
      notifications: {
        unreadCount: {
          query: vi.fn(async () => {
            if (currentOwner === "B") bUnreadCalls += 1;
            return { count: currentOwner === "A" ? 4 : 2 };
          }),
        },
        list: {
          query: vi.fn(async () => ({
            items: [makeItem(currentOwner === "A" ? "101" : "202", currentOwner === "A" ? "เติมเงินสำเร็จ" : "ซื้อตอนสำเร็จ")],
            nextCursor: null,
          })),
        },
        markRead: { mutate: vi.fn(async () => ({ success: true as const })) },
        markAllRead: {
          mutate: vi.fn(async input => {
            observedKeys.push(input.operationKey);
            return currentOwner === "A" ? pendingAMarkAll.promise : { affected: 2 };
          }),
        },
        deleteAll: { mutate: vi.fn(async () => ({ affected: 0 })) },
        preferences: { query: vi.fn(async () => ({})) },
        setPreference: { mutate: vi.fn(async () => ({ success: true as const })) },
      },
    };

    setAuthUser({ id: 101, name: "Account A" });
    const view = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
      ),
    );

    const bellA = await screen.findByRole("button", { name: /มี 4 รายการยังไม่อ่าน/ });
    fireEvent.click(bellA);
    fireEvent.click(await screen.findByRole("button", { name: "อ่านทั้งหมด" }));
    await waitFor(() => {
      expect(client.notifications.markAllRead.mutate).toHaveBeenCalledTimes(1);
    });

    // Switch to Account B while Account A's markAllRead is still pending
    currentOwner = "B";
    setAuthUser({ id: 202, name: "Account B" });
    view.rerender(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
      ),
    );

    await screen.findByRole("button", { name: /มี 2 รายการยังไม่อ่าน/ });
    const bCallsBeforeStaleSettle = bUnreadCalls;

    // Account A's stale markAllRead settles late -> must NOT refetch Account B
    await act(async () => {
      pendingAMarkAll.resolve({ affected: 4 });
    });
    expect(bUnreadCalls).toBe(bCallsBeforeStaleSettle);

    // Account B now runs its own markAllRead -> must mint a fresh key for user 202 (distinct from A's key)
    fireEvent.click(screen.getByRole("button", { name: /มี 2 รายการยังไม่อ่าน/ }));
    fireEvent.click(await screen.findByRole("button", { name: "อ่านทั้งหมด" }));
    await waitFor(() => {
      expect(observedKeys).toHaveLength(2);
    });
    expect(observedKeys[0]).not.toBe(observedKeys[1]);
  });

  it("isolates Logout -> Re-login (A -> null -> A) with a fresh epoch so pre-logout late responses cannot leak", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const preLogoutSlow = deferred<{ count: number }>();
    let callIndex = 0;

    const client: NotificationTransportClient = {
      notifications: {
        unreadCount: {
          query: vi.fn(async () => {
            callIndex += 1;
            if (callIndex === 1) return preLogoutSlow.promise;
            return { count: 1 };
          }),
        },
        list: { query: vi.fn(async () => ({ items: [], nextCursor: null })) },
        markRead: { mutate: vi.fn(async () => ({ success: true as const })) },
        markAllRead: { mutate: vi.fn(async () => ({ affected: 0 })) },
        deleteAll: { mutate: vi.fn(async () => ({ affected: 0 })) },
        preferences: { query: vi.fn(async () => ({})) },
        setPreference: { mutate: vi.fn(async () => ({ success: true as const })) },
      },
    };

    setAuthUser({ id: 101, name: "Account A" });
    const view = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
      ),
    );

    await waitFor(() => {
      expect(callIndex).toBe(1);
    });

    // Logout: bell disappears and cache is cleared
    setAuthUser(null);
    view.rerender(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
      ),
    );
    expect(screen.queryByRole("button", { name: /^เปิดการแจ้งเตือน/ })).toBeNull();
    expect(
      queryClient
        .getQueryCache()
        .getAll()
        .filter(q => isNotificationQueryKey(q.queryKey)),
    ).toHaveLength(0);

    // Re-login as the SAME Account A (gets a new sessionEpoch)
    setAuthUser({ id: 101, name: "Account A" });
    view.rerender(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
      ),
    );

    await screen.findByRole("button", { name: /มี 1 รายการยังไม่อ่าน/ });

    // Pre-logout stale response resolves late with 77 — must NOT overwrite fresh session's 1
    await act(async () => {
      preLogoutSlow.resolve({ count: 77 });
    });

    expect(screen.getByRole("button", { name: /มี 1 รายการยังไม่อ่าน/ }).textContent).toContain("1");
  });

  it("keeps desktop bell cache alive when sibling mobile bell unmounts for the same user", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client: NotificationTransportClient = {
      notifications: {
        unreadCount: { query: vi.fn(async () => ({ count: 5 })) },
        list: { query: vi.fn(async () => ({ items: [makeItem("1", "เติมเงินสำเร็จ")], nextCursor: null })) },
        markRead: { mutate: vi.fn(async () => ({ success: true as const })) },
        markAllRead: { mutate: vi.fn(async () => ({ affected: 0 })) },
        deleteAll: { mutate: vi.fn(async () => ({ affected: 0 })) },
        preferences: { query: vi.fn(async () => ({})) },
        setPreference: { mutate: vi.fn(async () => ({ success: true as const })) },
      },
    };

    setAuthUser({ id: 101, name: "Account A" });
    const view = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          React.Fragment,
          null,
          createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
          createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
        ),
      ),
    );

    const bells = await screen.findAllByRole("button", { name: /มี 5 รายการยังไม่อ่าน/ });
    expect(bells).toHaveLength(2);

    // Close mobile menu -> second bell unmounts while desktop bell remains mounted
    view.rerender(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(NotificationBellContainer, { uiGateOverride: true, clientOverride: client }),
      ),
    );

    const remainingBell = screen.getByRole("button", { name: /มี 5 รายการยังไม่อ่าน/ });
    expect(remainingBell.textContent).toContain("5");
  });
});

describe.each(["receipt", "wishlist"])("%s inbox navigation", kind => {
  for (const switchAccount of [false, true]) {
    it(switchAccount ? "does not navigate after the original session changes" : "opens the related page from the inbox", async () => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const location = memoryLocation({ path: "/", record: true });
      const pendingRead = deferred<{success: true}>();
      const client: NotificationTransportClient = {
        notifications: {
          unreadCount: { query: vi.fn(async () => ({count: 1})) },
          list: { query: vi.fn(async () => ({
            items: [kind === "wishlist"
              ? {...makeItem("1","Wishlist มีตอนใหม่"),category:"novel" as const,novelId:42}
              : {...makeItem("1","ซื้อตอนสำเร็จ"),purchaseAction:{kind:"chapter" as const,id:123}}],
            nextCursor: null,
          })) },
          markRead: { mutate: vi.fn(async () => pendingRead.promise) },
          markAllRead: { mutate: vi.fn(async () => ({})) },
          deleteAll: { mutate: vi.fn(async () => ({})) },
          preferences: { query: vi.fn(async () => ({})) },
          setPreference: { mutate: vi.fn(async () => ({success:true as const})) },
        },
      };
      const element = () => createElement(QueryClientProvider,{client:queryClient},
        createElement(Router,{hook:location.hook},
          createElement(NotificationBellContainer,{uiGateOverride:true,clientOverride:client})));
      setAuthUser({id:101});
      const view = render(element());
      fireEvent.click(await screen.findByRole("button",{name:/มี 1 รายการยังไม่อ่าน/}));
      fireEvent.click(await screen.findByRole("button",{name:kind === "wishlist" ? /เปิดหน้านิยาย/ : /ดูรายการซื้อ/}));
      await waitFor(() => expect(client.notifications.markRead.mutate).toHaveBeenCalledWith({id:"1"}));
      if (switchAccount) { setAuthUser({id:202}); view.rerender(element()); }
      await act(async () => { pendingRead.resolve({success:true}); });
      if (switchAccount) expect(location.history).toEqual(["/"]);
      else await waitFor(() => expect(location.history?.at(-1)).toBe(kind === "wishlist" ? "/novels/42" : "/orders/chapters/123"));
    });
  }
});

describe("mobile navbar notification portal", () => {
  it("preserves a portaled receipt click before navigating and still dismisses on an ordinary outside press", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const location = memoryLocation({ path: "/profile", record: true });
    const pending = deferred<{success:true}>();
    const client: NotificationTransportClient = {
      notifications: {
        unreadCount: { query: vi.fn(async () => ({count:1})) },
        list: { query: vi.fn(async () => ({
          items:[{...makeItem("12","ซื้อตอนสำเร็จ"),purchaseAction:{kind:"chapter" as const,id:123}}],
          nextCursor:null,
        })) },
        markRead:{mutate:vi.fn(async()=>pending.promise)},
        markAllRead:{mutate:vi.fn(async()=>({}))},
        deleteAll:{mutate:vi.fn(async()=>({}))},
        preferences:{query:vi.fn(async()=>({}))},
        setPreference:{mutate:vi.fn(async()=>({success:true as const}))},
      },
    };
    function MobilePanel() {
      const [open,setOpen] = React.useState(true);
      const panel = React.useRef<HTMLDivElement>(null);
      React.useEffect(()=>{
        if(!open)return;
        const outside=(event:PointerEvent)=>{
          const target=event.target instanceof Element?event.target:null;
          if(!target||isNotificationLayerEventTarget(target))return;
          if(!panel.current?.contains(target))setOpen(false);
        };
        document.addEventListener("pointerdown",outside,true);
        return ()=>document.removeEventListener("pointerdown",outside,true);
      },[open]);
      return createElement(React.Fragment,null,
        createElement("button",{onClick:()=>setOpen(true)},"Open panel"),
        createElement("div",{"data-testid":"outside"},"Outside"),
        open?createElement("div",{ref:panel,"data-testid":"mobile-panel"},
          createElement(NotificationBellContainer,{uiGateOverride:true,clientOverride:client})):null);
    }
    setAuthUser({id:101});
    render(createElement(QueryClientProvider,{client:qc},
      createElement(Router,{hook:location.hook},createElement(MobilePanel))));
    fireEvent.click(await screen.findByRole("button",{name:/มี 1 รายการยังไม่อ่าน/}));
    const receipt=await screen.findByRole("button",{name:/ดูรายการซื้อ/});
    const modal=screen.getByRole("dialog");
    expect(modal.hasAttribute("data-ipe-notification-layer")).toBe(true);
    expect(screen.getByTestId("mobile-panel").contains(receipt)).toBe(false);
    expect(isNotificationLayerEventTarget(receipt)).toBe(true);
    fireEvent.pointerDown(receipt);
    expect(screen.getByTestId("mobile-panel")).toBeTruthy();
    fireEvent.click(receipt);
    await waitFor(()=>expect(client.notifications.markRead.mutate).toHaveBeenCalledWith({id:"12"}));
    await act(async()=>pending.resolve({success:true}));
    await waitFor(()=>expect(location.history?.at(-1)).toBe("/orders/chapters/123"));
    const outside=screen.getByTestId("outside");
    expect(isNotificationLayerEventTarget(outside)).toBe(false);
    fireEvent.pointerDown(outside);
    expect(screen.queryByTestId("mobile-panel")).toBeNull();
  });
  it("only exempts marked modal content and its descendants, not ordinary layers or document",()=>{
    const confirm=document.createElement("div");
    confirm.setAttribute("data-ipe-notification-layer","");
    const confirmButton=document.createElement("button");
    confirm.append(confirmButton);
    expect(isNotificationLayerEventTarget(confirm)).toBe(true);
    expect(isNotificationLayerEventTarget(confirmButton)).toBe(true);
    expect(isNotificationLayerEventTarget(document.body)).toBe(false);
    expect(isNotificationLayerEventTarget(document)).toBe(false);
    expect(isNotificationLayerEventTarget(null)).toBe(false);
  });
});

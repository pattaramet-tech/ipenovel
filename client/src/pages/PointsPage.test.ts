// @vitest-environment jsdom
import React, { createElement } from "react";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { LanguageProvider, translations } from "@/contexts/LanguageContext";

const state = vi.hoisted(() => ({ signedIn: true, loading: false, navigate: vi.fn() }));
vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => ({ isAuthenticated: state.signedIn, user: state.signedIn ? { id: 42 } : null }),
}));
vi.mock("wouter", () => ({
  useLocation: () => ["/", state.navigate], useParams: () => ({ orderId: "37" }),
}));
vi.mock("@/hooks/useDocumentHead", () => ({ useDocumentHead: vi.fn() }));
vi.mock("@/const", () => ({ getLoginUrl: () => "/qa/login" }));

function show(lang = "th") {
  localStorage.setItem("language", lang);
  render(createElement(LanguageProvider, null, createElement(Page)));
}
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.clearAllMocks();
  state.signedIn = true;
  state.loading = false;
});
afterEach(() => {
  cleanup();
  localStorage.removeItem("language");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
import Page from "./PointsPage";

const api = vi.hoisted(() => ({ balance: vi.fn(), history: vi.fn() }));
vi.mock("@/lib/trpc", () => ({ trpc: { points: {
  balance: { useQuery: api.balance }, history: { useQuery: api.history },
} } }));
beforeEach(() => {
  api.balance.mockImplementation(() => ({ isLoading: state.loading, data: { balance: "47.00" } }));
  api.history.mockImplementation(() => ({ isLoading: state.loading, data: [
    { type: "earn", amount: 8, balanceAfter: "50", createdAt: 100, referenceType: "order", referenceId: 123 },
    { type: "redeem", amount: 3, balanceAfter: "47", createdAt: 200, referenceType: "order", referenceId: 456 },
  ] }));
});

describe("PointsPage", () => {
  it("should render the Points page component", () => {
    show(); expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("พอยท์ของฉัน");
  });

  it("should have Points route in App.tsx", () => {
    expect(readFileSync("client/src/App.tsx", "utf8")).toContain('<Route path={"/points"} component={PointsPage}');
  });

  it("should have Points link in Navbar", () => {
    expect(readFileSync("client/src/components/Navbar.tsx", "utf8")).toMatch(/t\("nav.points"\), href: "\/points", auth: true/);
  });

  it("should have Points translations in LanguageContext", () => {
    for (const language of [translations.th, translations.en]) {
      for (const key of ["points.title", "points.history", "points.currentBalance", "points.earnRate", "points.redeemRate"]) {
        expect(language[key].trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("should display current points balance", () => {
    show(); expect(screen.getByText("47.00")).toBeTruthy();
  });

  it("should display points earning rules", () => {
    show(); expect(screen.getByText("100 THB = 1 " + translations.th["points.point"])).toBeTruthy();
  });

  it("should display points redemption rules", () => {
    show(); expect(screen.getByText("1 " + translations.th["points.point"] + " = 1 THB")).toBeTruthy();
  });

  it("should display points transaction history", () => {
    show(); expect(screen.getAllByRole("row")).toHaveLength(3);
    expect(screen.getByText("Order #123")).toBeTruthy(); expect(screen.getByText("Order #456")).toBeTruthy();
  });

  it("should show empty state when no history", () => {
    api.history.mockReturnValueOnce({ data: [] }); show();
    expect(screen.getByText(translations.th["points.noHistory"])).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("should handle different transaction types", () => {
    show(); expect(screen.getByText("+8")).toBeTruthy(); expect(screen.getByText("-3")).toBeTruthy();
    expect(screen.getByText(translations.th["points.earned"])).toBeTruthy();
    expect(screen.getByText(translations.th["points.redeemed"])).toBeTruthy();
  });

  it("should navigate to novels page", () => {
    show(); fireEvent.click(screen.getByText(translations.th["points.browseLinkText"]));
    expect(state.navigate).toHaveBeenCalledWith("/novels");
  });

  it("should navigate to cart page", () => {
    show(); fireEvent.click(screen.getByText(translations.th["points.checkoutLinkText"]));
    expect(state.navigate).toHaveBeenCalledWith("/cart");
  });

  it("should support Thai language", () => {
    show("th"); expect(screen.getByText("พอยท์ของฉัน")).toBeTruthy();
  });

  it("should support English language", () => {
    show("en"); expect(screen.getByText("My Points")).toBeTruthy();
  });

  it("should require authentication", () => {
    state.signedIn = false; show();
    expect(state.navigate).toHaveBeenCalledWith("/");
    expect(api.history.mock.calls[0][1].enabled).toBe(false);
    expect(api.balance.mock.calls[0][1].enabled).toBe(false);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("should show loading state while fetching data", () => {
    state.loading = true; show(); expect(screen.getByText("...")).toBeTruthy();
    expect(screen.getByText(translations.th["common.loading"])).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

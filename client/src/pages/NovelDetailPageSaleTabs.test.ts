// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * IPE-EXPORT-02 — sale tabs on the public novel detail page.
 *
 * The former "ทั้งหมด / ขายแพ็ก" tabs (and the mixed list under "ทั้งหมด")
 * are replaced by แพ็ก (first and default) and รายบท (the fallback for a
 * chapter-only novel). Each tab lists ONLY its own rows. Search/sort, free
 * and paid reading, entitlement badges, the cart flow and the package
 * upgrade must keep working no matter which tab is open - these are the same
 * behaviors NovelDetailPageChapterSales.test.ts and
 * NovelDetailPageUpgradeDialog.test.ts pin in depth; what is pinned HERE is
 * that the tab split neither hides nor mixes them.
 */

const state = vi.hoisted(() => {
  const purchaseCalls: Array<{ episodeId: number }> = [];
  const cartAddCalls: Array<{ episodeId: number }> = [];
  const cartRemoveCalls: Array<{ cartItemId: number }> = [];
  const setLocationCalls: string[] = [];

  const chapter = (id: number, n: number, extra: Record<string, unknown>) => ({
    id,
    novelId: 11,
    episodeNumber: String(n),
    title: `บทที่ ${n}`,
    saleMode: "chapter",
    price: "5.00",
    isFree: false,
    isPublished: true,
    isPurchased: false,
    hasPurchased: false,
    hasPaidPurchase: false,
    coveredByOwnedPackage: false,
    hasContent: true,
    hasLegacyFile: false,
    fileUrl: null,
    progressPercent: 0,
    ...extra,
  });

  const pkg = (id: number, range: string) => ({
    id,
    novelId: 11,
    episodeNumber: range,
    title: `แพ็ก ${range}`,
    saleMode: "package",
    price: "30.00",
    isFree: false,
    isPublished: true,
    isPurchased: false,
    hasPurchased: false,
    hasContent: true,
    hasLegacyFile: false,
    fileUrl: null,
    progressPercent: 0,
  });

  return {
    purchaseCalls,
    cartAddCalls,
    cartRemoveCalls,
    setLocationCalls,
    cartItems: [] as Array<{ id: number; episodeId: number }>,
    novelPayload: {
      novel: { id: 11, title: "นิยายผสม", author: "ผู้เขียน", description: "x", slug: "s", coverImageUrl: null, publicationStatus: "published", storyStatus: "ongoing" },
      packageUpgradeEnabled: true,
    },
    episodesPayload: [] as Array<Record<string, unknown>>,
    chapter,
    pkg,
  };
});

vi.mock("@/lib/trpc", () => {
  const noop = () => {};
  return {
    trpc: {
      useUtils: () => ({
        novels: { episodes: { invalidate: noop } },
        cart: { get: { invalidate: noop } },
        wallet: { getSummary: { invalidate: noop } },
        myNovels: { list: { invalidate: noop } },
      }),
      novels: {
        detail: { useQuery: () => ({ data: state.novelPayload, isLoading: false, error: null }) },
        episodes: { useQuery: () => ({ data: state.episodesPayload, isLoading: false, error: null }) },
      },
      cart: {
        get: { useQuery: () => ({ data: { items: state.cartItems } }) },
        add: { useMutation: () => ({ mutate: (input: { episodeId: number }) => state.cartAddCalls.push(input), isPending: false, mutateAsync: noop }) },
        remove: { useMutation: () => ({ mutate: (input: { cartItemId: number }) => state.cartRemoveCalls.push(input), isPending: false, mutateAsync: noop }) },
      },
      reader: {
        packageUpgradeQuote: { useMutation: () => ({ mutate: noop, isPending: false, mutateAsync: noop }) },
        packageUpgradeExecute: { useMutation: () => ({ mutate: noop, isPending: false, mutateAsync: noop }) },
        purchaseEpisode: { useMutation: () => ({ mutate: (input: { episodeId: number }) => state.purchaseCalls.push(input), isPending: false, mutateAsync: noop }) },
      },
    },
  };
});

vi.mock("wouter", () => ({
  useParams: () => ({ identifier: "11" }),
  useLocation: () => ["/novel/11", (next: string) => state.setLocationCalls.push(next)],
}));
vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: 9, email: "u9@ipe.local", role: "user" } }),
}));
vi.mock("@/contexts/LanguageContext", () => ({ useLanguage: () => ({ t: (k: string) => k, language: "th" }) }));
vi.mock("@/contexts/PublicThemeContext", () => ({ usePublicStorefrontPageThemeProps: () => ({}) }));
vi.mock("@/hooks/useDocumentHead", () => ({ useDocumentHead: () => {} }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

import NovelDetailPage from "./NovelDetailPage";

// NovelDetailPage.tsx uses the classic JSX runtime without importing React.
(globalThis as unknown as { React: unknown }).React = React;

const PACKAGE_A = state.pkg(900, "1 - 10");
const PACKAGE_B = state.pkg(901, "11 - 20");
const FREE_CHAPTER = state.chapter(601, 1, { isFree: true, price: "0.00" });
const PAID_CHAPTER = state.chapter(602, 2, {});
const MIXED_NOVEL = [PACKAGE_A, FREE_CHAPTER, PAID_CHAPTER];

const tab = (name: string) => screen.getByRole("tab", { name });
const tabNames = () => screen.getAllByRole("tab").map((element) => element.textContent);
const rowTitles = () => screen.getAllByText(/^#\d/, { selector: "p" }).map((element) => element.textContent);
const buttonNamed = (name: string) => screen.getAllByRole("button", { name });

function cardOf(label: string): HTMLElement {
  const title = screen.getByText(label, { selector: "p" });
  return title.closest("[data-slot='card']") as HTMLElement ?? (title.parentElement!.parentElement!.parentElement as HTMLElement);
}

function renderPage() {
  render(React.createElement(NovelDetailPage));
}

afterEach(() => {
  cleanup();
  state.purchaseCalls.length = 0;
  state.cartAddCalls.length = 0;
  state.cartRemoveCalls.length = 0;
  state.setLocationCalls.length = 0;
  state.cartItems = [];
});

describe("IPE-EXPORT-02 novel detail sale tabs", () => {
  it("a mixed novel opens on แพ็ก; the tabs are แพ็ก then รายบท with counts, and the list is never mixed", async () => {
    state.episodesPayload = [...MIXED_NOVEL];
    renderPage();

    const packageTab = await screen.findByRole("tab", { name: "แพ็ก (1)" });
    const chapterTab = screen.getByRole("tab", { name: "รายบท (2)" });
    expect(packageTab.getAttribute("aria-selected")).toBe("true");
    expect(chapterTab.getAttribute("aria-selected")).toBe("false");
    expect(packageTab.compareDocumentPosition(chapterTab) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The mixed "ทั้งหมด" tab is gone.
    expect(tabNames()).toEqual(["แพ็ก (1)", "รายบท (2)"]);

    // Only the package row is listed - no chapter cards ride along.
    expect(rowTitles()).toEqual(["#1 - 10 แพ็ก 1 - 10"]);
    expect(screen.queryByText("ซื้อบทนี้")).toBeNull();
    expect(screen.queryByText("อ่านเดี๋ยวนี้")).toBeNull();
    expect(screen.queryByText("ปลดล็อกผ่านแพ็ก")).toBeNull();
  });

  it("activates the focused tab using the keyboard and wraps from the first to the last", () => {
    state.episodesPayload = [...MIXED_NOVEL];
    renderPage();
    const pack = tab("แพ็ก (1)");
    const chapter = tab("รายบท (2)");
    fireEvent.keyDown(pack, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(chapter);
    expect(chapter.tabIndex).toBe(0);
    expect(pack.tabIndex).toBe(-1);
    expect(rowTitles()).toEqual(["#1 บทที่ 1", "#2 บทที่ 2"]);
    fireEvent.keyDown(chapter, { key: "ArrowRight" });
    expect(document.activeElement).toBe(pack);
    expect(pack.getAttribute("aria-selected")).toBe("true");
  });

  it("switching to รายบท lists the chapters only - no package row rides along", async () => {
    state.episodesPayload = [...MIXED_NOVEL];
    renderPage();
    await screen.findByRole("tab", { name: "แพ็ก (1)" });

    fireEvent.click(tab("รายบท (2)"));

    expect(tab("รายบท (2)").getAttribute("aria-selected")).toBe("true");
    expect(tab("แพ็ก (1)").getAttribute("aria-selected")).toBe("false");
    expect(rowTitles()).toEqual(["#1 บทที่ 1", "#2 บทที่ 2"]);
    expect(screen.queryByText("#1 - 10 แพ็ก 1 - 10", { selector: "p" })).toBeNull();
    expect(screen.queryByRole("button", { name: "เพิ่มลงตะกร้า" })).toBeNull();

    // And back again: each tab shows exactly its own rows.
    fireEvent.click(tab("แพ็ก (1)"));
    expect(rowTitles()).toEqual(["#1 - 10 แพ็ก 1 - 10"]);
    expect(screen.queryByText("#1 บทที่ 1", { selector: "p" })).toBeNull();
  });

  it("free and paid chapter reading keep working while the แพ็ก tab is inactive", async () => {
    state.episodesPayload = [...MIXED_NOVEL];
    renderPage();
    await screen.findByRole("tab", { name: "แพ็ก (1)" });
    fireEvent.click(tab("รายบท (2)"));

    const freeCard = cardOf("#1 บทที่ 1");
    expect(freeCard.textContent).toContain("ฟรี");
    fireEvent.click(Array.from(freeCard.querySelectorAll("button")).find((b) => b.textContent?.includes("อ่านเดี๋ยวนี้"))!);
    expect(state.setLocationCalls).toEqual(["/read/601"]);

    const paidCard = cardOf("#2 บทที่ 2");
    expect(paidCard.textContent).toContain("฿5.00");
    fireEvent.click(Array.from(paidCard.querySelectorAll("button")).find((b) => b.textContent?.includes("ซื้อบทนี้"))!);
    expect(state.purchaseCalls).toEqual([{ episodeId: 602 }]);
  });

  it("the package upgrade entry point is offered on แพ็ก while รายบท is inactive", async () => {
    state.episodesPayload = [PACKAGE_A, state.chapter(602, 2, { isPurchased: true, hasPurchased: true, hasPaidPurchase: true })];
    renderPage();

    await screen.findByRole("tab", { name: "แพ็ก (1)" });
    expect(tab("รายบท (1)").getAttribute("aria-selected")).toBe("false");
    // The CTA depends on the user's PAID chapters, which live on the inactive tab.
    expect(buttonNamed("อัปเกรดจากบทที่ซื้อแล้ว")).toHaveLength(1);
  });

  it("lets an owner open a retired pack without offering it for purchase", async () => {
    state.episodesPayload = [{...PACKAGE_A, retiredFromSale: true, isPurchased: true, hasPurchased: true,
      hasContent: true, price: "9999.00"}, FREE_CHAPTER];
    renderPage();
    expect(await screen.findByText("แพ็กเดิมของคุณ")).toBeTruthy();
    expect(screen.getByRole("button", { name: "อ่านแพ็กนี้" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "เพิ่มลงตะกร้า" })).toBeNull();
    expect(state.cartAddCalls).toEqual([]);
  });

  it("cart state survives switching tabs", async () => {
    state.episodesPayload = [PACKAGE_A, ...MIXED_NOVEL.slice(1)];
    renderPage();
    await screen.findByRole("tab", { name: "แพ็ก (1)" });

    fireEvent.click(buttonNamed("เพิ่มลงตะกร้า")[0]);
    expect(state.cartAddCalls).toEqual([{ episodeId: 900 }]);
    expect(buttonNamed("อยู่ในตะกร้า")).toHaveLength(1);

    fireEvent.click(tab("รายบท (2)"));
    expect(screen.queryByRole("button", { name: "อยู่ในตะกร้า" })).toBeNull();

    fireEvent.click(tab("แพ็ก (1)"));
    expect(buttonNamed("อยู่ในตะกร้า")).toHaveLength(1);
  });

  it("search applies to the open tab only - it never removes a tab or leaks into the other one", async () => {
    state.episodesPayload = [PACKAGE_A, PACKAGE_B, ...MIXED_NOVEL.slice(1)];
    renderPage();
    await screen.findByRole("tab", { name: "แพ็ก (2)" });
    fireEvent.click(tab("รายบท (2)"));

    // A term that matches only the package titles.
    const search = screen.getByPlaceholderText("novel.searchPlaceholder") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "แพ็ก" } });

    expect(screen.getByText("ไม่มีตอนที่ตรงกับการค้นหา")).toBeTruthy();
    // The open tab empties; the other tab keeps its full count and stays offered.
    expect(tabNames()).toEqual(["แพ็ก (2)", "รายบท (0)"]);

    // The search belongs to รายบท: แพ็ก opens unfiltered with both rows.
    fireEvent.click(tab("แพ็ก (2)"));
    expect(search.value).toBe("");
    expect(rowTitles()).toEqual(["#1 - 10 แพ็ก 1 - 10", "#11 - 20 แพ็ก 11 - 20"]);

    // And it is still there when รายบท is reopened.
    // Inactive tabs show their full count. Reopening restores the saved search.
    fireEvent.click(tab("รายบท (2)"));
    expect(tab("รายบท (0)").getAttribute("aria-selected")).toBe("true");
    expect(search.value).toBe("แพ็ก");
    expect(screen.getByText("ไม่มีตอนที่ตรงกับการค้นหา")).toBeTruthy();
  });

  it("keeps search and ordering per tab and preserves upgrades when filtering packages", () => {
    state.episodesPayload = [
      PACKAGE_A, FREE_CHAPTER,
      state.chapter(602, 2, { hasPurchased: true, isPurchased: true, hasPaidPurchase: true }),
    ];
    renderPage();
    const search = () => screen.getByPlaceholderText("novel.searchPlaceholder") as HTMLInputElement;
    fireEvent.change(search(), { target: { value: "แพ็ก" } });
    expect(buttonNamed("อัปเกรดจากบทที่ซื้อแล้ว")).toHaveLength(1);
    fireEvent.click(tab("รายบท (2)"));
    expect(search().value).toBe("");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "episodeDesc" } });
    expect(rowTitles()).toEqual(["#2 บทที่ 2", "#1 บทที่ 1"]);
    fireEvent.click(tab("แพ็ก (1)"));
    expect(search().value).toBe("แพ็ก");
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("episodeAsc");
  });

  it("sort orders the open แพ็ก tab", async () => {
    state.episodesPayload = [PACKAGE_A, PACKAGE_B];
    renderPage();
    await screen.findByRole("tab", { name: "แพ็ก (2)" });
    expect(rowTitles()).toEqual(["#1 - 10 แพ็ก 1 - 10", "#11 - 20 แพ็ก 11 - 20"]);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "episodeDesc" } });
    expect(rowTitles()).toEqual(["#11 - 20 แพ็ก 11 - 20", "#1 - 10 แพ็ก 1 - 10"]);
  });

  it("sort orders the รายบท tab as well - descending numbers and dates", async () => {
    state.episodesPayload = [
      state.chapter(601, 1, { createdAt: "2024-01-01T00:00:00.000Z" }),
      state.chapter(602, 2, { createdAt: "2024-03-01T00:00:00.000Z" }),
      state.chapter(603, 3, { createdAt: "2024-02-01T00:00:00.000Z" }),
    ];
    renderPage();
    await screen.findByRole("tab", { name: "รายบท (3)" });
    expect(rowTitles()).toEqual(["#1 บทที่ 1", "#2 บทที่ 2", "#3 บทที่ 3"]);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "episodeDesc" } });
    expect(rowTitles()).toEqual(["#3 บทที่ 3", "#2 บทที่ 2", "#1 บทที่ 1"]);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "newest" } });
    expect(rowTitles()).toEqual(["#2 บทที่ 2", "#3 บทที่ 3", "#1 บทที่ 1"]);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "oldest" } });
    expect(rowTitles()).toEqual(["#1 บทที่ 1", "#3 บทที่ 3", "#2 บทที่ 2"]);
  });

  it("a chapter-only novel falls back to รายบท - no แพ็ก tab is offered", async () => {
    state.episodesPayload = [FREE_CHAPTER, PAID_CHAPTER];
    renderPage();

    const chapterTab = await screen.findByRole("tab", { name: "รายบท (2)" });
    expect(chapterTab.getAttribute("aria-selected")).toBe("true");
    expect(tabNames()).toEqual(["รายบท (2)"]);
    expect(rowTitles()).toEqual(["#1 บทที่ 1", "#2 บทที่ 2"]);
  });

  it("a package-only novel has just the แพ็ก tab", async () => {
    state.episodesPayload = [PACKAGE_A, PACKAGE_B];
    renderPage();

    const packageTab = await screen.findByRole("tab", { name: "แพ็ก (2)" });
    expect(packageTab.getAttribute("aria-selected")).toBe("true");
    expect(tabNames()).toEqual(["แพ็ก (2)"]);
    expect(rowTitles()).toEqual(["#1 - 10 แพ็ก 1 - 10", "#11 - 20 แพ็ก 11 - 20"]);
  });

  it("the header stats still count the whole novel, whichever tab is open", async () => {
    state.episodesPayload = [PACKAGE_A, FREE_CHAPTER, PAID_CHAPTER];
    renderPage();
    await screen.findByRole("tab", { name: "แพ็ก (1)" });

    const stat = (label: string) => screen.getByText(label).parentElement!.querySelector("p.text-2xl")!.textContent;
    // 1 package + 2 chapters = 3 total; 1 free; 2 paid.
    expect([
      stat("status.totalEpisodes"),
      stat("status.freeEpisodes"),
      stat("status.paidEpisodes"),
    ]).toEqual(["3", "1", "2"]);
  });

  it("counts the same 11 active and 4 owned retired packs it renders, including after search", () => {
    const active = Array.from({ length: 11 }, (_, i) => state.pkg(100 + i, `${i * 50 + 1}-${i * 50 + 50}`));
    const retired = active.map((pack, i) => ({
      ...pack, id: 200 + i, title: `Old ${i}`, retiredFromSale: true,
      isPurchased: i < 2, hasPurchased: i >= 2 && i < 4,
      canRead: true, adminCanPreview: true, isFree: i === 4,
    }));
    state.episodesPayload = [...active, ...retired, FREE_CHAPTER];
    renderPage();
    expect(tabNames()).toEqual(["แพ็ก (15)", "รายบท (1)"]);
    expect(rowTitles()).toHaveLength(15);
    expect(screen.getAllByText("แพ็กเดิมของคุณ")).toHaveLength(4);
    const search = screen.getByPlaceholderText("novel.searchPlaceholder");
    fireEvent.change(search, { target: { value: "Old" } });
    expect(tabNames()).toEqual(["แพ็ก (4)", "รายบท (1)"]);
    expect(rowTitles()).toHaveLength(4);
    fireEvent.change(search, { target: { value: "Old 5" } });
    expect(tabNames()).toEqual(["แพ็ก (0)", "รายบท (1)"]);
    expect(screen.getByText("ไม่มีตอนที่ตรงกับการค้นหา")).toBeTruthy();
  });

  it("falls back to chapters when the only package was retired and is not owned", () => {
    state.episodesPayload = [{ ...PACKAGE_A, retiredFromSale: true, canRead: true }, FREE_CHAPTER];
    renderPage();
    expect(tabNames()).toEqual(["รายบท (1)"]);
    expect(rowTitles()).toEqual(["#1 บทที่ 1"]);
  });

});

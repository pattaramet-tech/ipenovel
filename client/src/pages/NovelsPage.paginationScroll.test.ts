// @vitest-environment jsdom
import React, { createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Route, Switch } from "wouter";

/**
 * Component-level regression suite for IPE-NOVELS-01 - the /novels list's
 * Previous/Next scroll-to-top on mobile.
 *
 * Pins down:
 *  1. A pagination click scrolls the window to the top EXACTLY ONCE, with an
 *    instant scrollTo, and only AFTER the target page has committed to the
 *    URL/DOM - never from the click handler, before the page has changed.
 *  2. Nothing else ever scrolls: mounting at a deep page (refresh, shared
 *    link, back from novel detail), browser back/forward, search/filter/sort
 *    resets to page 1, the new page's data arriving, background refetches,
 *    and the manual "retry" after a failed load.
 *
 * The real NovelsPage runs on wouter's real browser location hook (real
 * history.pushState / popstate inside jsdom) so the commit order under test
 * is the production one. jsdom has no layout, so window.scrollTo is replaced
 * by a spy that also models the scroll offset and records the page indicator
 * as it was in the DOM at the moment of each call.
 */

// Pin the plain browse path - smart search is a build-time flag.
vi.hoisted(() => {
  vi.stubEnv("VITE_NOVEL_SMART_SEARCH", "false");
});

const { state, pageData } = vi.hoisted(() => {
  const PAGE_SIZE = 20;
  const TOTAL_PAGES = 4;
  return {
    state: {
      /** Pages whose response has already "arrived" from the server. */
      loaded: new Set<number>(),
      /** Last page whose data was rendered. While the next page is in
       *  flight this is the page still on screen (keepPreviousData). */
      shownPage: null as number | null,
      /** Background refetch: the current page is re-requested, data stays. */
      refetching: false,
      /** Responses fail (network error state) instead of returning data. */
      failing: false,
      refetch: vi.fn(),
      /** Modelled window scroll offset - jsdom has no real scrolling. */
      scrollY: 0,
      /** Page indicator text in the DOM at the moment of each scrollTo. */
      pageLabelAtScroll: [] as (string | null)[],
    },
    /** Four pages of novels: three full, a shorter last one. Ids are stable. */
    pageData: (page: number) => ({
      items: Array.from(
        { length: page === TOTAL_PAGES ? 7 : PAGE_SIZE },
        (_, i) => {
          const id = (page - 1) * PAGE_SIZE + i + 1;
          return {
            id,
            title: `Novel #${id}`,
            coverImageUrl: `/covers/${id}.jpg`,
            storyStatus: "ongoing",
            freeEpisodeCount: 0,
            displayUpdatedAt: null,
          };
        }
      ),
      hasNextPage: page < TOTAL_PAGES,
    }),
  };
});

vi.mock("@/lib/trpc", () => {
  const idle = {
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  };
  return {
    trpc: {
      useUtils: () => ({ wishlists: { ids: { invalidate: vi.fn() } } }),
      novels: {
        browse: {
          useQuery: (input: { page: number }) => {
            const page = input.page;
            if (state.failing) {
              return { ...idle, isError: true, error: { message: "network" }, refetch: state.refetch };
            }
            if (!state.loaded.has(page)) {
              // keepPreviousData: whatever is on screen stays there (now
              // labelled "loading") until this page's response lands.
              const shown = state.shownPage;
              return {
                ...idle,
                data: shown === null ? undefined : pageData(shown),
                isLoading: shown === null,
                isFetching: true,
                refetch: state.refetch,
              };
            }
            state.shownPage = page;
            return { ...idle, data: pageData(page), isFetching: state.refetching, refetch: state.refetch };
          },
        },
        search: { useQuery: () => idle },
        suggest: { useQuery: () => ({ ...idle, data: [] }) },
      },
      categories: { list: { useQuery: () => ({ ...idle, data: [] }) } },
      wishlists: {
        ids: { useQuery: () => ({ ...idle, data: [] }) },
        add: { useMutation: () => ({ mutate: vi.fn() }) },
        remove: { useMutation: () => ({ mutate: vi.fn() }) },
      },
    },
  };
});

vi.mock("@/_core/hooks/useAuth", () => ({ useAuth: () => ({ user: null }) }));
// English labels keep the button names ("Next", "Previous", "Page N") short.
vi.mock("@/contexts/LanguageContext", () => ({ useLanguage: () => ({ language: "en" }) }));
vi.mock("@/contexts/PublicThemeContext", () => ({
  usePublicStorefrontPageThemeProps: () => ({}),
}));
vi.mock("@/hooks/useDocumentHead", () => ({ useDocumentHead: () => {} }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

import NovelsPage from "./NovelsPage";

/** Stands in for /novels/:identifier - the page a novel card navigates to. */
function NovelDetailStub() {
  return createElement("h1", null, "NOVEL DETAIL");
}

/**
 * jsdom has no layout: stand in for the window scroll with a spy that also
 * models the offset and records the committed page indicator at call time.
 */
const scrollTo = vi.fn((_x?: number | ScrollToOptions, _y?: number) => {
  state.pageLabelAtScroll.push(pageLabelText());
  state.scrollY = 0;
});

let view: ReturnType<typeof render>;

function mountElement() {
  // Same shape as App.tsx's router: the list and the novel detail route.
  return createElement(
    Switch,
    null,
    createElement(Route, { path: "/novels", component: NovelsPage }),
    createElement(Route, { path: "/novels/:identifier", component: NovelDetailStub }),
  );
}

function mountNovels(path = "/novels") {
  window.history.replaceState(null, "", path);
  view = render(mountElement());
}

/** The server answers: `page` is loaded and any in-flight fetch settles. */
function arrive(page: number) {
  state.loaded.add(page);
  rerender();
}

/** Any other re-render of the list (data landing, refetch, error state). */
function rerender() {
  view.rerender(mountElement());
}

function pageLabelText(): string | null {
  return document.querySelector('[aria-current="page"]')?.textContent ?? null;
}

function urlParams(): URLSearchParams {
  return new URLSearchParams(window.location.search);
}

function urlPage(): number {
  return Number(urlParams().get("page") ?? 1);
}

function clickPagination(name: "Next" | "Previous") {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** Real history traversal: jsdom fires popstate asynchronously, so wait for it inside act. */
async function traverseHistory(delta: number) {
  await act(async () => {
    const popped = new Promise<void>((resolve) => {
      window.addEventListener("popstate", () => resolve(), { once: true });
    });
    window.history.go(delta);
    await popped;
  });
}

beforeAll(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("scrollTo", scrollTo);
});

beforeEach(() => {
  scrollTo.mockClear();
  state.pageLabelAtScroll.length = 0;
  state.loaded = new Set([1]);
  state.shownPage = null;
  state.refetching = false;
  state.failing = false;
  state.refetch.mockClear();
  state.scrollY = 0;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("NovelsPage pagination scroll (IPE-NOVELS-01, component-level)", () => {
  it("does not scroll on mount at a deep page, nor when that page's data lands", () => {
    state.loaded = new Set(); // cold cache: page 3 still has to be fetched
    mountNovels("/novels?page=3");
    expect(pageLabelText()).toBeNull(); // true first load: skeleton only

    arrive(3);
    expect(pageLabelText()).toBe("Page 3");
    expect(screen.getByText("Novel #41")).toBeTruthy();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("Next scrolls the window to the top exactly once, instantly, after the target page commits", () => {
    mountNovels();
    expect(pageLabelText()).toBe("Page 1");
    state.scrollY = 1800;

    clickPagination("Next");

    expect(window.location.search).toBe("?page=2");
    expect(pageLabelText()).toBe("Page 2");
    expect(scrollTo.mock.calls).toEqual([[{ top: 0, behavior: "instant" }]]);
    expect(state.scrollY).toBe(0);
    // Taken AFTER the commit: the DOM already said "Page 2" when the scroll
    // happened, not the stale "Page 1" of a click-time scroll.
    expect(state.pageLabelAtScroll).toEqual(["Page 2"]);
    // Page 1's cards are still on screen (keepPreviousData) while page 2 is
    // in flight, and Next is locked until it lands.
    expect(screen.getByText("กำลังโหลด...")).toBeTruthy();
    expect(screen.getByText("Novel #1")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next" })).toHaveProperty("disabled", true);
  });

  it("does not scroll again when the new page's data lands, on refetch, or on a manual retry", () => {
    mountNovels();
    clickPagination("Next");
    expect(scrollTo).toHaveBeenCalledTimes(1);

    arrive(2); // the response replaces the list
    expect(screen.getByText("Novel #21")).toBeTruthy();
    expect(screen.queryByText("Novel #1")).toBeNull();
    expect(screen.queryByText("กำลังโหลด...")).toBeNull();
    expect(scrollTo).toHaveBeenCalledTimes(1);

    // The user scrolls into page 2; a background refetch re-renders the list.
    state.scrollY = 1200;
    state.refetching = true;
    rerender();
    expect(screen.getByText("กำลังโหลด...")).toBeTruthy();
    state.refetching = false;
    rerender();
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(state.scrollY).toBe(1200);

    // A failed load plus its "retry" button is a refetch too, not pagination.
    state.failing = true;
    rerender();
    fireEvent.click(screen.getByRole("button", { name: "ลองใหม่อีกครั้ง" }));
    expect(state.refetch).toHaveBeenCalledTimes(1);
    state.failing = false;
    rerender();
    expect(pageLabelText()).toBe("Page 2");
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(state.scrollY).toBe(1200);
  });

  it("walks Next through all four pages and Previous back down to page 1 - one scroll per click", () => {
    mountNovels();

    for (const page of [2, 3, 4]) {
      clickPagination("Next");
      expect(urlPage()).toBe(page);
      expect(pageLabelText()).toBe(`Page ${page}`);
      expect(scrollTo).toHaveBeenCalledTimes(page - 1);
      arrive(page);
    }
    // The last page has no next page: Next is inert.
    expect(screen.getByRole("button", { name: "Next" })).toHaveProperty("disabled", true);

    for (const page of [3, 2, 1]) {
      clickPagination("Previous");
      expect(urlPage()).toBe(page);
      expect(scrollTo).toHaveBeenCalledTimes(7 - page);
    }
    // Page 1 is the default: the URL drops ?page and Previous is inert.
    expect(window.location.search).toBe("");
    expect(screen.getByText("Novel #1")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Previous" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(urlPage()).toBe(1);
    // 3 x Next + 3 x Previous: six user paginations, six identical scrolls.
    expect(scrollTo.mock.calls).toEqual(Array.from({ length: 6 }, () => [{ top: 0, behavior: "instant" }]));
  });

  it("does not scroll on browser back/forward", async () => {
    mountNovels();
    clickPagination("Next");
    arrive(2);
    clickPagination("Next");
    arrive(3);
    expect(scrollTo).toHaveBeenCalledTimes(2);

    await traverseHistory(-1); // back -> page 2
    expect(window.location.search).toBe("?page=2");
    expect(pageLabelText()).toBe("Page 2");
    expect(scrollTo).toHaveBeenCalledTimes(2);

    await traverseHistory(-1); // back -> page 1
    expect(window.location.search).toBe("");
    expect(pageLabelText()).toBe("Page 1");
    expect(scrollTo).toHaveBeenCalledTimes(2);

    await traverseHistory(1); // forward -> page 2
    expect(window.location.search).toBe("?page=2");
    expect(pageLabelText()).toBe("Page 2");
    expect(scrollTo).toHaveBeenCalledTimes(2);
  });

  it("returns from a novel to the same page without scrolling (browser back)", async () => {
    mountNovels();
    clickPagination("Next");
    arrive(2);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    state.scrollY = 1500; // the user scrolls into page 2...

    fireEvent.click(screen.getByRole("link", { name: /Novel #21/ })); // ...opens a novel
    expect(window.location.pathname).toBe("/novels/21");
    expect(screen.getByText("NOVEL DETAIL")).toBeTruthy();
    expect(pageLabelText()).toBeNull();

    await traverseHistory(-1); // ...and comes back with browser back

    expect(window.location.search).toBe("?page=2");
    expect(pageLabelText()).toBe("Page 2");
    expect(screen.getByText("Novel #21")).toBeTruthy();
    // Fresh mount: the browser restores the list offset itself - the page
    // must not scroll out from under it.
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(state.scrollY).toBe(1500);
  });

  it("does not scroll when sort, filter, or search reset the list to page 1", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mountNovels();
    clickPagination("Next");
    arrive(2);
    clickPagination("Next");
    arrive(3);
    expect(scrollTo).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "Popular" }));
    expect(urlPage()).toBe(1);
    expect(urlParams().get("sort")).toBe("popular");
    expect(scrollTo).toHaveBeenCalledTimes(2);

    clickPagination("Next"); // still user pagination
    arrive(2);
    expect(scrollTo).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByRole("button", { name: "Free Only" }));
    expect(urlPage()).toBe(1);
    expect(urlParams().get("filter")).toBe("free");
    expect(scrollTo).toHaveBeenCalledTimes(3);

    clickPagination("Next");
    arrive(2);
    expect(scrollTo).toHaveBeenCalledTimes(4);

    fireEvent.click(screen.getByRole("button", { name: "Finished" }));
    expect(urlPage()).toBe(1);
    expect(urlParams().get("storyStatus")).toBe("finished");
    expect(scrollTo).toHaveBeenCalledTimes(4);

    clickPagination("Next");
    arrive(2);
    expect(scrollTo).toHaveBeenCalledTimes(5);

    fireEvent.change(screen.getByPlaceholderText("Search novels..."), { target: { value: "dragon" } });
    expect(scrollTo).toHaveBeenCalledTimes(5); // typing alone does nothing yet
    act(() => {
      vi.advanceTimersByTime(500); // the debounce writes ?search= and drops the page
    });
    expect(urlPage()).toBe(1);
    expect(urlParams().get("search")).toBe("dragon");
    expect(pageLabelText()).toBe("Page 1");
    expect(scrollTo).toHaveBeenCalledTimes(5);
  });
});

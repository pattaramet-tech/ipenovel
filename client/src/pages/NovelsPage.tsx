"use client";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { trpc } from "@/lib/trpc";
import { Link, useSearchParams } from "wouter";
import { Search, Loader2 } from "lucide-react";
import { useState, useEffect, useCallback, useMemo, useRef, useLayoutEffect } from "react";
import { toast } from "sonner";
import { useAuth } from "@/_core/hooks/useAuth";
import { useLanguage } from "@/contexts/LanguageContext";
import { keepPreviousData } from "@tanstack/react-query";
import NovelCard, { type NovelCardBadge } from "@/components/NovelCard";
import { useDocumentHead } from "@/hooks/useDocumentHead";
import { buildCanonicalUrl } from "@/lib/seo";
import { usePublicStorefrontPageThemeProps } from "@/contexts/PublicThemeContext";

const NOVELS_LIST_TITLE = "รายการนิยาย | IpeNovel";
// Canonical intentionally omits sort/filter/page query params - they're
// view variants of the same listing, not distinct pages, so every variant
// should point crawlers at the one canonical /novels URL rather than
// fragmenting index weight across ?sort=popular, ?filter=free, etc.
const NOVELS_LIST_CANONICAL = buildCanonicalUrl("/novels");

const DEBOUNCE_DELAY = 500; // ms
const PAGE_SIZE = 20;
const SMART_SEARCH = import.meta.env.VITE_NOVEL_SMART_SEARCH === "true";

// Mobile-first responsive grid - 2 columns on phones (matches a typical
// novel-reading site layout), scaling up to 5 on wide desktop screens.
const CARD_GRID_CLASSES = "grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3 sm:gap-4";

type StoryStatusFilter = "all" | "ongoing" | "finished";
type ContentFilter = "all" | "free";
type SortParam = "new" | "popular" | "relevance";

export default function NovelsPage() {
  // wouter's useLocation() only ever returns the pathname, never the query
  // string - reading window.location.search once via useMemo([]) (the old
  // approach) meant sort/filter/storyStatus were captured on first mount and
  // never updated again, so the UI silently drifted out of sync with the URL
  // on every subsequent navigate() call. useSearchParams() is wouter's own
  // hook for this: it's reactive to pushState/replaceState/popstate, and
  // setSearchParams navigates for us - single source of truth for both
  // reading and writing the query string.
  const [searchParams, setSearchParams] = useSearchParams();
  const { language } = useLanguage();
  const isThai = language === "th";
  const { user } = useAuth();
  const utils = trpc.useUtils();
  // Seeded from the URL on first render only (StrictMode/rerenders must not
  // clobber what the user is actively typing) - kept in sync with the URL by
  // the effect below whenever `search` changes from OUTSIDE this input (e.g.
  // browser back/forward), and pushed back to the URL after debouncing.
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get("search") || "");
  const [debouncedSearch, setDebouncedSearch] = useState(() => searchParams.get("search") || "");

  const [composing, setComposing] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const searchActive = SMART_SEARCH && Boolean(debouncedSearch.trim());
  const sortUrl = searchParams.get("sort");
  const sortParam: SortParam = sortUrl === "popular" || sortUrl === "new" ? sortUrl : searchActive ? "relevance" : "new";
  const useSmartSearch = searchActive && sortParam !== "popular";
  const rawCategory = searchParams.get("category");
  const parsedCategory = rawCategory && /^\d{1,10}$/.test(rawCategory) ? Number(rawCategory) : 0;
  const categoryIds = parsedCategory > 0 && parsedCategory <= 2147483647 ? [parsedCategory] : [];
  const filterParam: ContentFilter = searchParams.get("filter") === "free" ? "free" : "all";
  const storyUrl = searchParams.get("storyStatus");
  const storyStatusParam: StoryStatusFilter = storyUrl === "finished" || storyUrl === "ongoing" ? storyUrl : "all";
  const searchUrlParam = searchParams.get("search") || "";
  // Page lives entirely in the URL (never local React state) so a refresh or
  // a shared /novels?page=3 link reproduces the same page, and browser
  // back/forward moves between pages. Invalid/non-positive values (typed by
  // hand, e.g. ?page=abc or ?page=-1) fall back to page 1 instead of being
  // sent to the server.
  const rawPageParam = searchParams.get("page");
  const parsedPage = rawPageParam ? parseInt(rawPageParam, 10) : 1;
  const currentPage = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;

  const [pendingWishlistNovelId, setPendingWishlistNovelId] = useState<number | null>(null);

  // Browser back/forward (or any external change to ?search=) must resync
  // the visible input and skip the debounce - only local typing should debounce.
  useEffect(() => {
    setSearchTerm(searchUrlParam);
    setDebouncedSearch(searchUrlParam);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchUrlParam]);

  // Debounce search input, then reflect it into the URL (and reset to page
  // 1) in a single update - never accumulates duplicate query params since
  // URLSearchParams.set() replaces the existing value.
  useEffect(() => {
    if (composing) return;
    const timer = setTimeout(() => {
      if (searchTerm === debouncedSearch) return;
      setDebouncedSearch(searchTerm);
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        const trimmed = searchTerm.trim();
        if (trimmed) {
          next.set("search", trimmed);
        } else {
          next.delete("search");
          next.delete("category");
          if (next.get("sort") === "relevance") next.delete("sort");
        }
        next.delete("page"); // any search change resets to page 1
        return next;
      });
    }, DEBOUNCE_DELAY);

    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchTerm, composing]);

  // Only the pagination buttons request a reset. Leave history and filter changes alone.
  const scrollToTopPageRef = useRef<number | null>(null);

  const goToPage = useCallback(
    (page: number) => {
      scrollToTopPageRef.current = page;
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        if (page <= 1) {
          next.delete("page"); // page=1 is the default - keep the URL clean
        } else {
          next.set("page", String(page));
        }
        return next;
      });
    },
    [setSearchParams]
  );

  // Scroll once before paint, even on a cache hit. Data arrival must not
  // pull the reader back up if they have already started scrolling.
  useLayoutEffect(() => {
    const target = scrollToTopPageRef.current;
    scrollToTopPageRef.current = null;
    if (target === currentPage) window.scrollTo({ top: 0, behavior: "instant" });
  }, [currentPage]);

  // Memoize query input to prevent unnecessary refetches
  const queryInput = useMemo(
    () => ({
      sort: sortParam === "popular" ? "popular" as const : "new" as const,
      filter: filterParam,
      storyStatus: storyStatusParam === "all" ? undefined : storyStatusParam,
      search: debouncedSearch.trim() || undefined,
      page: currentPage,
      pageSize: PAGE_SIZE,
    }),
    [sortParam, filterParam, storyStatusParam, debouncedSearch, currentPage]
  );

  // Fetch novels using the lightweight browse endpoint. placeholderData:
  // keepPreviousData keeps the previous page's results on screen (instead of
  // clearing to an empty/skeleton state) while a new filter/sort/page is
  // fetching - isLoading then only ever means "no data at all yet" (true
  // first load), while isFetching covers every fetch including background
  // refetches, so the two can drive separate UI (full skeleton vs a small
  // inline indicator). react-query's `data` always reflects queryInput (the
  // query key), so it's never the wrong page's data shown as current - the
  // previous page's data is only ever shown labeled as "loading" via isFetching.
  const browse = trpc.novels.browse.useQuery(queryInput, {
    enabled: !useSmartSearch,
    staleTime: 5 * 60 * 1000, // 5 minutes
    refetchOnWindowFocus: false,
    gcTime: 10 * 60 * 1000, // Keep cached data for 10 minutes
    placeholderData: keepPreviousData,
  });
  const cleanSearch = debouncedSearch.trim().slice(0, 100);
  const smart = trpc.novels.search.useQuery({
    q: cleanSearch, page: Math.min(currentPage, 200), pageSize: PAGE_SIZE,
    filter: filterParam, storyStatus: queryInput.storyStatus, categoryIds,
    sort: sortParam === "new" ? "new" : "relevance",
  }, { enabled: useSmartSearch, staleTime: 0, retry: false });
  const suggestEnabled = SMART_SEARCH && suggestOpen && !composing && searchTerm.trim() === cleanSearch && cleanSearch.length >= 2;
  const suggestions = trpc.novels.suggest.useQuery({ q: cleanSearch }, {
    enabled: suggestEnabled, staleTime: 0, retry: false,
  });
  const { data: publicCategories } = trpc.categories.list.useQuery(undefined, { enabled: useSmartSearch });
  const { data, isLoading, isFetching, isError, error, refetch } = useSmartSearch ? smart : browse;
  const novels = data?.items;
  const hasNextPage = data?.hasNextPage ?? false;

  // Wishlist state for the heart button on each card - only fetched for
  // logged-in users, never called for anonymous visitors. Uses the
  // lightweight wishlists.ids (just {id, novelId} pairs) instead of
  // wishlists.list, which enriches every row with a full novel row - this
  // page only ever needs the id/novelId pair to drive the heart icon.
  const { data: wishlistIds } = trpc.wishlists.ids.useQuery(undefined, {
    enabled: !!user,
  });
  const wishlistMap = useMemo(
    () => new Map((wishlistIds ?? []).map((w: any) => [w.novelId, w.id])),
    [wishlistIds]
  );

  const addWishlistMutation = trpc.wishlists.add.useMutation();
  const removeWishlistMutation = trpc.wishlists.remove.useMutation();

  const handleWishlistToggle = useCallback(
    (novelId: number) => {
      if (!user) {
        toast.error("กรุณาเข้าสู่ระบบเพื่อบันทึกอยากอ่าน");
        return;
      }

      const existingWishlistId = wishlistMap.get(novelId);
      setPendingWishlistNovelId(novelId);

      if (existingWishlistId) {
        removeWishlistMutation.mutate(
          { wishlistId: existingWishlistId },
          {
            onSuccess: () => {
              toast.success("ลบออกจากรายการอยากอ่านแล้ว");
              utils.wishlists.ids.invalidate();
            },
            onError: (error: any) => {
              toast.error(error?.message || "ลบออกจากรายการอยากอ่านไม่สำเร็จ");
            },
            onSettled: () => setPendingWishlistNovelId(null),
          }
        );
      } else {
        addWishlistMutation.mutate(
          { novelId },
          {
            onSuccess: () => {
              toast.success("บันทึกอยากอ่านแล้ว");
              utils.wishlists.ids.invalidate();
            },
            onError: (error: any) => {
              // Already saved (e.g. stale map, double-click) - not a real
              // failure, just resync the list instead of an error toast.
              if (error?.data?.code === "CONFLICT") {
                toast.info("เรื่องนี้อยู่ในรายการอยากอ่านแล้ว");
                utils.wishlists.ids.invalidate();
                return;
              }
              toast.error(error?.message || "บันทึกอยากอ่านไม่สำเร็จ");
            },
            onSettled: () => setPendingWishlistNovelId(null),
          }
        );
      }
    },
    [user, wishlistMap, addWishlistMutation, removeWishlistMutation, utils]
  );

  useDocumentHead({
    title: NOVELS_LIST_TITLE,
    canonical: NOVELS_LIST_CANONICAL,
    ogType: "website",
  });
  const publicThemeProps = usePublicStorefrontPageThemeProps();

  // Get display title based on current sort/filter
  const getPageTitle = () => {
    if (isThai) {
      if (storyStatusParam === "finished") return "นิยายจบแล้ว";
      if (storyStatusParam === "ongoing") return "นิยายกำลังดำเนินเรื่อง";
      if (filterParam === "free") return sortParam === "popular" ? "นิยายฟรียอดนิยม" : "นิยายฟรีล่าสุด";
      return sortParam === "popular" ? "นิยายยอดนิยม" : "นิยายล่าสุด";
    }
    if (storyStatusParam === "finished") return "Finished Novels";
    if (storyStatusParam === "ongoing") return "Ongoing Novels";
    if (filterParam === "free") return sortParam === "popular" ? "Popular Free Novels" : "Latest Free Novels";
    return sortParam === "popular" ? "Popular Novels" : "Latest Novels";
  };

  const handleSortChange = useCallback(
    (newSort: SortParam) => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set("sort", newSort);
        if (newSort === "popular") next.delete("category");
        next.delete("page"); // changing sort resets to page 1
        return next;
      });
    },
    [setSearchParams]
  );

  const handleFilterChange = useCallback(
    (newFilter: ContentFilter) => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set("filter", newFilter);
        next.delete("page"); // changing filter resets to page 1
        return next;
      });
    },
    [setSearchParams]
  );

  const handleStoryStatusChange = useCallback(
    (newStatus: StoryStatusFilter) => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        if (newStatus === "all") {
          next.delete("storyStatus");
        } else {
          next.set("storyStatus", newStatus);
        }
        next.delete("page"); // changing story status resets to page 1
        return next;
      });
    },
    [setSearchParams]
  );

  return (
    <div className="ipe-public ipe-catalog min-h-screen" {...publicThemeProps}>
      {/* Header */}
      <div className="ipe-catalog-header border-b py-6 sm:py-9">
        <div className="ipe-page-container">
          <p className="ipe-hero-label mb-1">IPENOVEL / LIBRARY</p>
          <h1 className="ipe-section-title text-2xl sm:text-3xl md:text-4xl mb-4 sm:mb-5">{getPageTitle()}</h1>

          {/* Search */}
          <div className="ipe-catalog-controls relative w-full sm:max-w-xl mb-4">
            <Search className="absolute left-3 top-3 w-5 h-5 text-slate-400" />
            <Input
              aria-label={SMART_SEARCH ? (isThai ? "ค้นหานิยาย" : "Search novels") : undefined}
              placeholder={SMART_SEARCH
                ? (isThai ? "ค้นหานิยาย: ชื่อเรื่อง ผู้แต่ง แนว หรือตัวละคร" : "Search novels by title, author, genre or character")
                : (isThai ? "ค้นหานิยาย..." : "Search novels...")}
              value={searchTerm}
              onChange={(e) => { setSearchTerm(e.target.value); setSuggestOpen(true); }}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={(e) => { setSearchTerm(e.currentTarget.value); setComposing(false); }}
              onFocus={() => setSuggestOpen(true)}
              onKeyDown={(e) => { if (e.key === "Escape") setSuggestOpen(false); }}
              maxLength={SMART_SEARCH ? 100 : undefined}
              className={SMART_SEARCH ? "pl-10 pr-14" : "pl-10"}
            />
            {SMART_SEARCH && searchTerm && (
              <button type="button" className="absolute right-2 top-2 rounded px-2 py-1 text-sm"
                onClick={() => { setSearchTerm(""); setSuggestOpen(false); }}>
                {isThai ? "ล้าง" : "Clear"}
              </button>
            )}
            {suggestEnabled && !!suggestions.data?.length && (
              <ul aria-label={isThai ? "นิยายแนะนำ" : "Suggested novels"} className="relative mt-2 rounded border bg-background p-2">
                {suggestions.data.map(item => (
                  <li key={item.id}>
                    <Link href={`/novels/${item.id}`} className="block rounded px-3 py-2 hover:bg-muted focus-visible:outline">
                      {item.title}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Filter/Sort Controls */}
          <div className="ipe-catalog-controls flex flex-wrap gap-2 sm:gap-3">
            {useSmartSearch && !!publicCategories?.length && (
              <label className="flex items-center gap-2 text-sm">
                {isThai ? "หมวดหมู่" : "Category"}
                <select className="rounded border bg-background p-2" value={categoryIds[0] ?? ""}
                  onChange={(e) => {
                    const value = e.currentTarget.value;
                    setSearchParams(prev => {
                      const next = new URLSearchParams(prev);
                      if (value) next.set("category", value); else next.delete("category");
                      next.delete("page");
                      return next;
                    });
                  }}>
                  <option value="">{isThai ? "ทุกหมวด" : "All categories"}</option>
                  {publicCategories.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
            )}
            {/* Sort */}
            <div className="flex gap-1.5 sm:gap-2">
              {searchActive && <Button variant={sortParam === "relevance" ? "default" : "outline"}
                aria-pressed={sortParam === "relevance"} size="sm" onClick={() => handleSortChange("relevance")}>
                {isThai ? "ตรงที่สุด" : "Best match"}
              </Button>}
              <Button
                variant={sortParam === "new" ? "default" : "outline"}
                size="sm"
                onClick={() => handleSortChange("new")}
              >
                {isThai ? "ล่าสุด" : "Latest"}
              </Button>
              <Button
                variant={sortParam === "popular" ? "default" : "outline"}
                size="sm"
                onClick={() => handleSortChange("popular")}
              >
                {isThai ? "ยอดนิยม" : "Popular"}
              </Button>
            </div>

            {/* Content filter */}
            <div className="flex gap-1.5 sm:gap-2">
              <Button
                variant={filterParam === "all" ? "default" : "outline"}
                size="sm"
                onClick={() => handleFilterChange("all")}
              >
                {isThai ? "ทั้งหมด" : "All"}
              </Button>
              <Button
                variant={filterParam === "free" ? "default" : "outline"}
                size="sm"
                onClick={() => handleFilterChange("free")}
              >
                {isThai ? "ฟรีเท่านั้น" : "Free Only"}
              </Button>
            </div>

            {/* Story status filter */}
            <div className="flex gap-1.5 sm:gap-2">
              <Button
                variant={storyStatusParam === "all" ? "default" : "outline"}
                size="sm"
                onClick={() => handleStoryStatusChange("all")}
              >
                {isThai ? "ทุกสถานะ" : "All Status"}
              </Button>
              <Button
                variant={storyStatusParam === "ongoing" ? "default" : "outline"}
                size="sm"
                onClick={() => handleStoryStatusChange("ongoing")}
                className={storyStatusParam === "ongoing" ? "" : "border-blue-200 text-blue-700 hover:bg-blue-50"}
              >
                {isThai ? "กำลังดำเนินเรื่อง" : "Ongoing"}
              </Button>
              <Button
                variant={storyStatusParam === "finished" ? "default" : "outline"}
                size="sm"
                onClick={() => handleStoryStatusChange("finished")}
                className={
                  storyStatusParam === "finished"
                    ? "bg-purple-600 hover:bg-purple-700 text-white border-0"
                    : "border-purple-200 text-purple-700 hover:bg-purple-50"
                }
              >
                {isThai ? "จบแล้ว" : "Finished"}
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* Content */}
      <div className="ipe-page-container ipe-catalog-content pt-6 sm:pt-8 pb-[calc(3rem+env(safe-area-inset-bottom))]">
        {isLoading ? (
          // True first load only - no cached/placeholder data to show yet.
          <div className={CARD_GRID_CLASSES}>
            {[...Array(10)].map((_, i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="aspect-3/4 w-full rounded-2xl" />
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-4 w-1/2" />
              </div>
            ))}
          </div>
        ) : isError ? (
          <div className="text-center py-12">
            <p className="text-slate-600 text-lg mb-3">
              โหลดรายการนิยายไม่สำเร็จ{error?.message ? `: ${error.message}` : ""}
            </p>
            <Button variant="outline" onClick={() => refetch()}>
              ลองใหม่อีกครั้ง
            </Button>
          </div>
        ) : novels && novels.length === 0 ? (
          <div className="text-center py-12">
            <p className="text-slate-600 text-lg">{isThai ? "ไม่พบนิยายที่ตรงกับการค้นหา" : "No novels found"}</p>
          </div>
        ) : (
          <>
            {/* Small inline indicator while switching filter/sort/page -
                keepPreviousData means the grid below stays populated with
                the previous results instead of flashing empty/skeleton. */}
            {isFetching && (
              <div className="flex items-center gap-2 text-sm text-slate-500 mb-3">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                กำลังโหลด...
              </div>
            )}
            <div className={CARD_GRID_CLASSES}>
              {novels?.map((novel: any, idx: number) => {
                const badges: NovelCardBadge[] = [
                  {
                    label: novel.storyStatus === "finished" ? (isThai ? "จบแล้ว" : "Finished") : (isThai ? "กำลังดำเนินเรื่อง" : "Ongoing"),
                    className: novel.storyStatus === "finished" ? "bg-purple-600 text-white" : "bg-blue-600 text-white",
                  },
                ];
                if (novel.freeEpisodeCount > 0) {
                  badges.push({ label: isThai ? "ฟรี" : "Free", className: "bg-green-500 text-white" });
                }

                return (
                  <NovelCard
                    key={novel.id}
                    id={novel.id}
                    title={novel.title}
                    coverImageUrl={novel.coverImageUrl}
                    updatedAt={novel.displayUpdatedAt}
                    badges={badges}
                    showWishlist
                    isWishlisted={wishlistMap.has(novel.id)}
                    wishlistLoading={pendingWishlistNovelId === novel.id}
                    onWishlistToggle={handleWishlistToggle}
                    eager={idx < 4}
                  />
                );
              })}
            </div>

            {/* Pagination - Previous/Next only (no total page count) since
                the backend deliberately avoids a COUNT(*) query the UI
                doesn't need; hasNextPage comes from the server's limit+1
                fetch-ahead, not a client-side guess. */}
            <nav aria-label="Pagination" className="flex justify-center items-center gap-4 mt-8">
              {/* No aria-label override here - WCAG 2.5.3 (Label in Name)
                  requires the accessible name to contain the visible text,
                  and "Previous"/"Next" are already clear on their own; an
                  aria-label with different text would silently break
                  getByRole/voice-control lookups by "Next" too. */}
              <Button variant="outline" disabled={currentPage === 1} onClick={() => goToPage(currentPage - 1)}>
                {isThai ? "ก่อนหน้า" : "Previous"}
              </Button>

              <span className="text-sm text-slate-600" aria-current="page">
                {isThai ? "หน้า" : "Page"} {currentPage}
              </span>

              <Button variant="outline" disabled={!hasNextPage || isFetching} onClick={() => goToPage(currentPage + 1)}>
                {isThai ? "ถัดไป" : "Next"}
              </Button>
            </nav>
          </>
        )}
      </div>
    </div>
  );
}

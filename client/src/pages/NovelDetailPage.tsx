import { navigateSaleTabs } from "@/lib/navigateSaleTabs";
import { useParams, useLocation } from "wouter";
import { useAuth } from "@/_core/hooks/useAuth";
import { useLanguage } from "@/contexts/LanguageContext";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import { useState, useMemo, useEffect, useRef } from "react";
import { BookOpen, Search, ChevronDown, ChevronUp } from "lucide-react";
import {
  formatEpisodeLabel,
  compareEpisodes,
  compareEpisodesDesc,
  groupEpisodesByHundreds,
  type EpisodeGroup,
} from "@/utils/episodeUtils";
import { useDocumentHead } from "@/hooks/useDocumentHead";
import { buildCanonicalUrl, buildNovelMetaDescription, SITE_NAME } from "@/lib/seo";
import { formatContentTimestamp } from "@/lib/formatContentTimestamp";
import { usePublicStorefrontPageThemeProps } from "@/contexts/PublicThemeContext";

export default function NovelDetailPage() {
  const { identifier } = useParams<{ identifier: string }>();
  const [, setLocation] = useLocation();
  const publicThemeProps = usePublicStorefrontPageThemeProps();
  const { user } = useAuth();
  const { t, language } = useLanguage();
  const [selectedEpisodes, setSelectedEpisodes] = useState<number[]>([]);
  type SaleTab = "package" | "chapter";
  type SortOrder = "episodeAsc" | "episodeDesc" | "newest" | "oldest";
  type Filter = { searchTerm: string; sortBy: SortOrder };
  const [saleType, setSaleType] = useState<SaleTab>("package");
  const [tabFilters, setTabFilters] = useState<Partial<Record<SaleTab, Filter>>>({});
  const [purchasingEpisodeId, setPurchasingEpisodeId] = useState<number | null>(null);
  const [coverLoadFailed, setCoverLoadFailed] = useState(false);
  // Table-of-contents accordion state, keyed by "<chapter|file>:<group.key>" so
  // the chapter and file sections track expansion independently. Absent keys
  // fall back to isGroupExpanded()'s default (first group open, rest closed).
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  // P3: chapter-to-package upgrade dialog (quote shows package price /
  // chapter credit / payable BEFORE any confirmation - server-computed).
  const [upgradeDialogEpisode, setUpgradeDialogEpisode] = useState<any>(null);
  const [upgradeQuote, setUpgradeQuote] = useState<any>(null);
  const [upgradeIdempotencyKey, setUpgradeIdempotencyKey] = useState("");
  const [upgradeCoupon, setUpgradeCoupon] = useState("");
  const [upgradePoints, setUpgradePoints] = useState("");
  // R6-2: the coupon/points the CURRENT quote was priced with - pay stays
  // disabled until a re-quote covers any changed/removed input.
  const [upgradeQuotedWith, setUpgradeQuotedWith] = useState<{ coupon: string; points: string }>({ coupon: "", points: "" });
  // R7-01: quote-flight bookkeeping. Every quote request gets a monotonic
  // ticket; ONLY the newest ticket may write quote state, so a slow/stale
  // response can never overwrite the latest quote. The input the request
  // was ISSUED with is captured here too - the response is bound to that
  // input, never to whatever happens to be typed when it resolves.
  const upgradeQuoteSeqRef = useRef(0);
  const upgradeQuoteRequestedRef = useRef<{ coupon: string; points: string }>({ coupon: "", points: "" });
  const upgradeInputsDirty =
    upgradeQuote != null &&
    (upgradeQuotedWith.coupon !== upgradeCoupon || upgradeQuotedWith.points !== upgradePoints);
  // R6-1: the net total the customer will actually be charged (post
  // coupon/points) - sent to the server as the confirmation binding.
  const upgradeExpectedFinalTotal = upgradeQuote
    ? upgradeQuote.finalTotal ?? upgradeQuote.payableAmount
    : null;

  // Parse identifier as number (id) - guard against NaN
  const novelId = identifier ? parseInt(identifier, 10) : 0;
  const validNovelId = Number.isFinite(novelId) && novelId > 0 ? novelId : 0;

  const { data: novel, isLoading: novelLoading, error: novelError } = trpc.novels.detail.useQuery(
    { novelId: validNovelId },
    { enabled: !!validNovelId }
  );
  useEffect(() => {
    setCoverLoadFailed(false);
  }, [novel?.novel?.coverImageUrl]);

  // Always call episodes query (never conditionally) - gated by validNovelId only
  const { data: catalogEpisodes, error: episodesError, isLoading: episodesLoading } = trpc.novels.episodes.useQuery(
    { novelId: validNovelId },
    { enabled: !!validNovelId }
  );

  // Admin previews include retired packs. Only list the ones owned by the
  // reader, before choosing a tab or counting and searching its rows.
  const episodes = useMemo(() => Array.isArray(catalogEpisodes)
    ? catalogEpisodes.filter(ep => ep?.id && (ep.saleMode !== "package" ||
        !ep.retiredFromSale || ep.isPurchased === true || ep.hasPurchased === true))
    : [], [catalogEpisodes]);

  // Always call cart query (never conditionally) - gated by user only
  const { data: cartData } = trpc.cart.get.useQuery(undefined, {
    enabled: !!user,
  });
  const cartItems = cartData?.items || [];

  const utils = trpc.useUtils();

  const addToCartMutation = trpc.cart.add.useMutation({
    onSuccess: () => {
      // Invalidate cart query to update badge and cart state
      utils.cart.get.invalidate();
    },
    onError: (error: any) => {
      if (error.code === "UNAUTHORIZED") {
        toast.error("Please log in to add items to cart");
      } else {
        toast.error(error.message || "Failed to add to cart");
      }
    },
  });

  const removeFromCartMutation = trpc.cart.remove.useMutation({
    onSuccess: () => {
      // Invalidate cart query to update badge and cart state
      utils.cart.get.invalidate();
    },
    onError: (error: any) => {
      if (error.code === "UNAUTHORIZED") {
        toast.error("Please log in to manage cart");
      } else {
        toast.error(error.message || "Failed to remove from cart");
      }
    },
  });

  const purchaseEpisodeMutation = trpc.reader.purchaseEpisode.useMutation({
    onSuccess: () => {
      toast.success("ซื้อบทสำเร็จ");
      // Reader chapter purchases no longer go through the cart, so only
      // refresh episode/wallet/library state - cart is intentionally left alone.
      utils.novels.episodes.invalidate();
      utils.wallet.getSummary.invalidate();
      utils.myNovels.list.invalidate();
    },
    onError: (error: any) => {
      // Server passes structured codes through verbatim (see server/routers.ts
      // reader.purchaseEpisode) for these specific cases, so match exactly
      // instead of loosely substring-matching human text.
      const errorMsg = (error as any)?.message || "";

      if (errorMsg === "INSUFFICIENT_WALLET_BALANCE") {
        toast.error("ยอดเงินในกระเป๋าไม่พอ กรุณาเติมเงิน", {
          action: {
            label: "เติมเงิน",
            onClick: () => setLocation("/wallet"),
          },
        });
      } else if (errorMsg === "INSUFFICIENT_WALLET_BALANCE_ATOMIC") {
        // Distinct from a real insufficient-balance rejection: this means the
        // atomic debit step itself failed/couldn't be confirmed, not that the
        // user's balance was too low - don't tell them to top up.
        toast.error("ตัดเงินจากกระเป๋าไม่สำเร็จ กรุณาลองใหม่อีกครั้ง หากยังพบปัญหาให้ติดต่อแอดมิน");
      } else if (errorMsg === "ALREADY_OWNED_VIA_PACKAGE") {
        // Server-side pay guard: the chapter is inside a package this user
        // already owns - never charge twice; it is readable right away.
        toast.info("บทนี้อยู่ในแพ็กที่คุณเป็นเจ้าของแล้ว อ่านได้ทันทีโดยไม่ต้องซื้อซ้ำ");
        utils.novels.episodes.invalidate();
      } else if (errorMsg === "PACKAGE_MUST_USE_CART") {
        // Direct wallet purchase (reader.purchaseEpisode) is chapter-only;
        // this episode is actually a package, which must go through cart/checkout.
        toast.error("แพ็กนี้ต้องซื้อผ่านตะกร้า");
        utils.novels.episodes.invalidate();
      } else if (errorMsg === "Already purchased" || errorMsg.includes("ซื้อไปแล้ว") || errorMsg.includes("already")) {
        // Duplicate purchase - refetch episode state and show soft message
        toast.info("คุณซื้อบทนี้แล้ว");
        utils.novels.episodes.invalidate();
      } else if (errorMsg === "INVALID_EPISODE_PRICE") {
        toast.error("ราคาบทนี้ไม่ถูกต้อง กรุณาติดต่อแอดมิน");
      } else if (errorMsg === "INVALID_WALLET_BALANCE") {
        toast.error("ข้อมูลกระเป๋าเงินผิดปกติ กรุณาติดต่อแอดมิน");
      } else {
        toast.error(errorMsg || "Failed to purchase episode");
      }
    },
    onSettled: () => {
      setPurchasingEpisodeId(null);
    },
  });

  // P3: chapter-to-package upgrade. Price / chapter credit / payable all
  // come from ONE server-side quote (the same pricing family as cart
  // checkout); this dialog only displays them and confirms the method.
  const mapUpgradeError = (message?: string) => {
    switch (message) {
      case "ALREADY_OWNED_PACKAGE":
        return "คุณมีสิทธิ์อ่านแพ็กนี้อยู่แล้ว";
      case "QUOTE_EXPIRED":
      case "STALE_QUOTE":
        return "ราคาอัปเกรดเปลี่ยนแปลง กรุณาตรวจราคาใหม่อีกครั้ง";
      case "INSUFFICIENT_WALLET_BALANCE":
        return "ยอดเงินในกระเป๋าไม่พอ กรุณาเติมเงิน";
      case "PACKAGE_NOT_RANGE_MAPPED":
      case "PACKAGE_NOT_UPGRADABLE":
        return "แพ็กนี้ยังไม่รองรับการอัปเกรดจากบท";
      case "UPGRADE_ALREADY_PROCESSING":
        return "มีรายการอัปเกรดนี้อยู่ระหว่างดำเนินการ";
      case "PACKAGE_NOT_FOUND":
        return "ไม่พบแพ็กนี้";
      default:
        return message || "อัปเกรดไม่สำเร็จ กรุณาลองใหม่";
    }
  };
  // R7-01: quote settlement logic lives in the PER-CALL mutate options
  // (see openUpgradeDialog) - the shared useMutation config cannot tell
  // WHICH request a response belongs to, so it cannot guard staleness.
  const upgradeQuoteMutation = trpc.reader.packageUpgradeQuote.useMutation({});
  const upgradeExecuteMutation = trpc.reader.packageUpgradeExecute.useMutation({
    onSuccess: (data) => {
      if (data.method === "wallet") {
        toast.success(`อัปเกรดแพ็กสำเร็จ ชำระแล้ว ฿${(data as { amountPaid?: string }).amountPaid ?? data.payableAmount}`);
      } else {
        toast.success("สร้างคำสั่งซื้ออัปเกรดแล้ว กรุณาชำระเงินผ่านหน้าคำสั่งซื้อ");
      }
      setUpgradeDialogEpisode(null);
      setUpgradeQuote(null);
      utils.novels.episodes.invalidate();
      utils.cart.get.invalidate();
    },
    onError: (error) => toast.error(mapUpgradeError(error.message)),
  });
  const openUpgradeDialog = (episode: any, coupon?: string, points?: string) => {
    if (!user) {
      toast.error("กรุณาเข้าสู่ระบบก่อนใช้งาน");
      return;
    }
    setUpgradeIdempotencyKey(`upgrade-${user.id}-${episode.id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    setUpgradeQuote(null);
    setUpgradeDialogEpisode(episode);
    // R7-01: bind THIS request to the input it is issued with. The seq
    // captured in the per-call callbacks identifies the request that a
    // response belongs to - if a newer request has been issued since, this
    // response is STALE and must not touch quote state.
    upgradeQuoteSeqRef.current += 1;
    const requestSeq = upgradeQuoteSeqRef.current;
    upgradeQuoteRequestedRef.current = { coupon: coupon ?? "", points: points ?? "" };
    upgradeQuoteMutation.mutate(
      {
        packageEpisodeId: episode.id,
        ...(coupon ? { couponCode: coupon } : {}),
        ...(points ? { pointsToRedeem: points } : {}),
      },
      {
        onSuccess: (data) => {
          if (upgradeQuoteSeqRef.current !== requestSeq) return; // stale response
          // R2-03: quote hitting a LIVE pending upgrade order navigates to
          // it instead of offering a second payment path.
          const awaiting = (data as { awaitingPayment?: boolean }).awaitingPayment;
          const liveOrderId = (data as { orderId?: number }).orderId;
          if (awaiting && liveOrderId) {
            setUpgradeDialogEpisode(null);
            toast.info("มีคำสั่งซื้ออัปเกรดรอชำระอยู่แล้ว");
            setLocation(`/orders/${liveOrderId}`);
            return;
          }
          setUpgradeQuote(data);
          setUpgradeQuotedWith(upgradeQuoteRequestedRef.current);
        },
        onError: (error) => {
          // R7-01: a late error from a superseded request must not close
          // the dialog over a newer in-flight quote.
          if (upgradeQuoteSeqRef.current !== requestSeq) return;
          setUpgradeDialogEpisode(null);
          toast.error(mapUpgradeError(error.message));
        },
      }
    );
  };
  const confirmUpgradeWallet = () => {
    if (!upgradeQuote || upgradeInputsDirty) return;
    upgradeExecuteMutation.mutate({
      upgradeId: upgradeQuote.upgradeId,
      method: "wallet",
      idempotencyKey: upgradeIdempotencyKey,
      expectedFinalTotal: upgradeExpectedFinalTotal ?? undefined,
      ...(upgradeCoupon ? { couponCode: upgradeCoupon } : {}),
      ...(upgradePoints ? { pointsToRedeem: upgradePoints } : {}),
    });
  };
  const confirmUpgradeSlip = () => {
    if (!upgradeQuote || upgradeInputsDirty) return;
    upgradeExecuteMutation.mutate({
      upgradeId: upgradeQuote.upgradeId,
      method: "slip",
      idempotencyKey: upgradeIdempotencyKey,
      expectedFinalTotal: upgradeExpectedFinalTotal ?? undefined,
      ...(upgradeCoupon ? { couponCode: upgradeCoupon } : {}),
      ...(upgradePoints ? { pointsToRedeem: upgradePoints } : {}),
    });
  };

  const handleBuyNow = (episodeId: number) => {
    setPurchasingEpisodeId(episodeId);
    purchaseEpisodeMutation.mutate(
      { episodeId },
      {
        onSuccess: () => {
          setLocation(`/read/${episodeId}`);
        },
      }
    );
  };

  // IMPORTANT: useMemo MUST be called before any early returns to avoid React Hook Order Violation
  // Resolve the active tab before filtering. A search never hides the other tab.
  const hasPackageRows = Array.isArray(episodes) && episodes.some(ep => ep?.saleMode === "package");
  const hasReaderRows = Array.isArray(episodes) && episodes.some(ep => ep?.saleMode === "chapter");
  const activeSaleType: SaleTab = hasPackageRows && hasReaderRows
    ? saleType : hasReaderRows ? "chapter" : "package";
  // Each tab carries its own search/sort; the defaults apply until it has any.
  const tabFilter: Partial<Filter> = tabFilters[activeSaleType] ?? {};
  const searchTerm: string = tabFilter.searchTerm ?? "";
  const sortBy: SortOrder = tabFilter.sortBy ?? "episodeAsc";
  const setFilter = (change: Partial<Filter>) => setTabFilters(current => ({
    ...current, [activeSaleType]: { searchTerm, sortBy, ...change },
  }));
  useEffect(() => {
    setSaleType("package");
    setTabFilters({});
    setExpandedGroups({});
  }, [validNovelId]);

  // Filter and sort episodes
  const filteredAndSortedEpisodes = useMemo(() => {
    if (!episodes || !Array.isArray(episodes)) return { freeEpisodes: [], paidEpisodes: [], packageEpisodes: [], readerEpisodes: [] };

    // Search filter (case-insensitive)
    const searchLower = searchTerm.toLowerCase();
    const filtered = episodes.filter((ep: any) => {
      if (!ep) return false;
      if (ep.saleMode !== activeSaleType) return true;
      const titleMatch = ep.title?.toLowerCase().includes(searchLower) || false;
      const numberMatch = ep.episodeNumber?.toString().includes(searchTerm) || false;
      return titleMatch || numberMatch;
    });

    // Sort with defensive checks. Default (and "episodeAsc") is always numeric
    // episode order - never localeCompare(title), which previously sorted
    // "#10" before "#1"/"#2" and mixed in Thai chapter titles unpredictably.
    const sorted = [...filtered].sort((a: any, b: any) => {
      if (!a || !b) return 0;

      switch (sortBy) {
        case "episodeDesc":
          return compareEpisodesDesc(a, b);
        case "newest":
          try {
            const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return bTime - aTime;
          } catch {
            return 0;
          }
        case "oldest":
          try {
            const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return aTime - bTime;
          } catch {
            return 0;
          }
        case "episodeAsc":
        default:
          return compareEpisodes(a, b);
      }
    });

    // Split into free and paid with defensive checks
    const freeEpisodes = sorted.filter((ep: any) => ep && ep.isFree === true);
    const paidEpisodes = sorted.filter((ep: any) => ep && ep.isFree !== true);

    // Split by sale mode: package (multi-chapter bundle, sold via cart/
    // checkout, web-read only - no download) vs chapter (single episode,
    // direct wallet purchase). The backend now computes an explicit saleMode
    // for every episode (with legacy fileUrl/range-number fallback baked in),
    // so classification here is a direct field check - no more guessing from
    // hasContent/fileUrl presence.
    const packageEpisodes = sorted.filter((ep: any) => ep && ep.saleMode === "package");
    const readerEpisodes = sorted.filter((ep: any) => ep && ep.saleMode === "chapter");

    return { freeEpisodes, paidEpisodes, packageEpisodes, readerEpisodes };
  }, [episodes, searchTerm, sortBy, activeSaleType]);
  const { packageEpisodes } = filteredAndSortedEpisodes;

  // Chapter rows are sold individually again (package -> chapter split): every
  // published chapter row is listed, with its own price/buy button. Chapters
  // already unlocked through an owned package are shown as readable and never
  // offered for sale (the server refuses that purchase too).
  const visibleReaderEpisodes = filteredAndSortedEpisodes.readerEpisodes;
  // Chapters the user actually PAID for (server evidence: wallet/order
  // purchase). Free chapters, admin gifts and package coverage are never
  // upgrade credit, so they never show the P3 upgrade entry point; the
  // credit amount itself always comes from the server quote.
  const paidReaderEpisodes = useMemo(
    () => visibleReaderEpisodes.filter((ep: any) => ep?.hasPaidPurchase === true && ep?.isFree !== true),
    [visibleReaderEpisodes]
  );
  const readerEpisodeGroups = useMemo(
    () => {
      // Date ordering spans numeric buckets, so it uses the sorted list directly.
      if (sortBy === "newest" || sortBy === "oldest") return [];
      const groups = groupEpisodesByHundreds(visibleReaderEpisodes);
      if (sortBy === "episodeDesc") {
        groups.reverse();
        for (const group of groups) group.episodes.reverse();
      }
      return groups;
    },
    [visibleReaderEpisodes, sortBy]
  );

  // Storefront counts are commercial rows, matching the package list shown
  // below (not the number of chapter headings embedded inside packageToc).
  const totalReadableChapterCount = visibleReaderEpisodes.length + packageEpisodes.length;
  const freeReadableChapterCount =
    visibleReaderEpisodes.filter((ep: any) => ep.isFree === true).length +
    packageEpisodes.filter((ep: any) => ep.isFree === true).length;
  const paidReadableChapterCount = totalReadableChapterCount - freeReadableChapterCount;

  // SEO: only set page-specific tags once the novel has actually loaded -
  // while loading/on error, useDocumentHead simply isn't called with a
  // title/description/canonical/jsonLd, leaving index.html's static
  // defaults in place rather than showing a misleading "null | IpeNovel"
  // or a JSON-LD block with empty fields.
  const novelRow = novel?.novel;
  const novelCanonical = validNovelId ? buildCanonicalUrl(`/novels/${validNovelId}`) : undefined;
  const novelJsonLd = useMemo(() => {
    if (!novelRow?.title || !novelCanonical) return null;
    const data: Record<string, unknown> = {
      "@context": "https://schema.org",
      "@type": "Book",
      name: novelRow.title,
      url: novelCanonical,
      inLanguage: "th-TH",
    };
    const description = buildNovelMetaDescription(novelRow.description, novelRow.title);
    if (description) data.description = description;
    if (novelRow.coverImageUrl) data.image = novelRow.coverImageUrl;
    // Only include author when we actually have real data for it - never
    // fabricate a Person/Organization entry with a guessed name.
    if (novelRow.author?.trim()) {
      data.author = { "@type": "Person", name: novelRow.author.trim() };
    }
    return data;
  }, [novelRow?.title, novelRow?.description, novelRow?.coverImageUrl, novelRow?.author, novelCanonical]);

  useDocumentHead({
    title: novelRow?.title ? `${novelRow.title} | ${SITE_NAME}` : undefined,
    description: novelRow?.title ? buildNovelMetaDescription(novelRow.description, novelRow.title) : undefined,
    canonical: novelCanonical,
    ogType: "website",
    ogImage: novelRow?.coverImageUrl || undefined,
    jsonLd: novelJsonLd,
  });

  // A group is expanded if the user explicitly toggled it, or by default:
  // while searching every group already only contains matching episodes so
  // expand all of them; otherwise only the first (lowest-numbered) group.
  const isGroupExpanded = (compositeKey: string, index: number) => {
    if (searchTerm.trim().length > 0) return true;
    if (expandedGroups[compositeKey] !== undefined) return expandedGroups[compositeKey];
    return index === 0;
  };

  const toggleGroupExpanded = (compositeKey: string, defaultOpen: boolean) => {
    setExpandedGroups((prev) => {
      const current = prev[compositeKey] !== undefined ? prev[compositeKey] : defaultOpen;
      return { ...prev, [compositeKey]: !current };
    });
  };

  // Handle immediate add/remove on checkbox change
  const handleEpisodeToggle = async (episodeId: number, isAdding: boolean) => {
    if (!user) {
      toast.error("Please log in to add items to cart");
      return;
    }

    if (isAdding) {
      setSelectedEpisodes((prev) => [...prev, episodeId]);
      addToCartMutation.mutate(
        { episodeId },
        {
          onError: () => {
            setSelectedEpisodes((prev) => prev.filter((id) => id !== episodeId));
          },
        }
      );
    } else {
      const cartItem = cartItems.find((item: any) => item.episodeId === episodeId);
      if (cartItem) {
        setSelectedEpisodes((prev) => prev.filter((id) => id !== episodeId));
        removeFromCartMutation.mutate(
          { cartItemId: cartItem.id },
          {
            onError: () => {
              setSelectedEpisodes((prev) => [...prev, episodeId]);
            },
          }
        );
      }
    }
  };

  // Chapter (rayabot / "ขายรายบท") episode card - direct wallet purchase only.
  // Must never use cart/checkbox flow: unpurchased paid chapters are bought
  // via handleBuyNow() -> reader.purchaseEpisode, not cart.add.
  const renderChapterEpisodeCard = (episode: any) => {
    if (!episode || !episode.id) return null;
    // isPurchased must reflect a real purchase record only - never admin
    // access or canRead - so the "unlocked" badge/read button only appears
    // for episodes the user actually paid for.
    const isPurchased = episode.isPurchased === true || episode.hasPurchased === true;
    const isFree = episode.isFree === true;
    // Unlocked through a package the user owns: readable, never for sale.
    const isCoveredByPackage = !isPurchased && !isFree && episode.coveredByOwnedPackage === true;

    return (
      <Card
        key={episode.id}
        className={`p-4 transition-all border border-border ${purchasingEpisodeId === episode.id ? "opacity-60" : ""}`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex-1 min-w-0">
            <div className="flex items-start gap-3 mb-1">
              <p className="font-semibold text-sm leading-tight">
                {formatEpisodeLabel(episode.episodeNumber, episode.title || "ไม่มีชื่อ")}
              </p>
              {isFree && (
                <Badge className="shrink-0 text-xs bg-green-100 text-green-700 font-medium">
                  ฟรี
                </Badge>
              )}
              {isPurchased && (
                <Badge className="shrink-0 text-xs bg-blue-100 text-blue-700 font-medium">
                  ปลดล็อกแล้ว
                </Badge>
              )}
              {isCoveredByPackage && (
                <Badge className="shrink-0 text-xs bg-amber-100 text-amber-700 font-medium">
                  ปลดล็อกผ่านแพ็ก
                </Badge>
              )}
            </div>
            {formatContentTimestamp(episode.displayUpdatedAt) && (
              <p className="text-xs text-muted-foreground">อัปเดตล่าสุด: {formatContentTimestamp(episode.displayUpdatedAt)}</p>
            )}
            {isPurchased && episode.progressPercent > 0 && (
              <p className="text-xs text-blue-600">
                อ่านล่าสุด
                {episode.currentChapterTitle
                  ? ` ${episode.currentChapterTitle}`
                  : episode.currentChapterNumber
                    ? ` บทที่ ${episode.currentChapterNumber}`
                    : ""}
                {" "}• {episode.progressPercent}%
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            {isFree ? (
              <button
                onClick={() => setLocation(`/read/${episode.id}`)}
                className="inline-flex items-center justify-center px-3 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 transition active:bg-blue-800"
              >
                <BookOpen className="w-3.5 h-3.5 mr-1.5" />
                อ่านเดี๋ยวนี้
              </button>
            ) : isPurchased ? (
              <button
                onClick={() => setLocation(`/read/${episode.id}`)}
                className="inline-flex items-center justify-center px-3 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 transition"
              >
                <BookOpen className="w-3.5 h-3.5 mr-1.5" />
                {episode.progressPercent > 0 ? "อ่านต่อ" : "อ่าน"}
              </button>
            ) : isCoveredByPackage ? (
              <button
                onClick={() => setLocation(`/read/${episode.id}`)}
                className="inline-flex items-center justify-center px-3 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 transition"
              >
                <BookOpen className="w-3.5 h-3.5 mr-1.5" />
                อ่าน
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <span className="font-semibold text-sm text-foreground">฿{episode.price ?? "-"}</span>
                <button
                  onClick={() => {
                    if (!user) {
                      toast.error("กรุณาเข้าสู่ระบบก่อนซื้อ");
                      return;
                    }
                    handleBuyNow(episode.id);
                  }}
                  disabled={purchaseEpisodeMutation.isPending}
                  className="inline-flex items-center justify-center px-3 py-2 text-xs font-medium rounded-md bg-emerald-600 text-white hover:bg-emerald-700 transition disabled:opacity-60"
                >
                  ซื้อบทนี้
                </button>
              </div>
            )}
          </div>
        </div>
      </Card>
    );
  };

  // Package ("ขายแพ็ก") episode card - cart/checkout flow. Hybrid entitlement:
  // a package may have web content, a legacy Docs/PDF fileUrl, or both -
  // whichever exist and the user has purchased get their own button, so a
  // customer who bought a legacy file before it was migrated never loses
  // access, and one who bought after a plaintext sync gets both options.
  const renderPackageEpisodeCard = (episode: any) => {
    if (!episode || !episode.id) return null;
    const inCart = cartItems.some((item: any) => item.episodeId === episode.id);
    // isPurchased must reflect a real purchase record only - never admin
    // access or canRead - so the "unlocked" badge/read button only appears
    // for episodes the user actually paid for.
    const isPurchased = episode.isPurchased === true || episode.hasPurchased === true;
    const isFree = episode.isFree === true;
    const isLoading = addToCartMutation.isPending || removeFromCartMutation.isPending;
    const isSelected = inCart || selectedEpisodes.includes(episode.id);

    return (
      <Card
        key={episode.id}
        role={!isPurchased && !isFree ? "button" : undefined}
        tabIndex={!isPurchased && !isFree ? 0 : undefined}
        aria-pressed={!isPurchased && !isFree ? isSelected : undefined}
        aria-label={!isPurchased && !isFree ? `${isSelected ? "Remove" : "Select"} Episode ${episode.episodeNumber} - ${episode.title}` : undefined}
        onClick={() => {
          if (isFree || isPurchased || isLoading) return;
          handleEpisodeToggle(episode.id, !isSelected);
        }}
        onKeyDown={(e) => {
          if (isFree || isPurchased || isLoading) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleEpisodeToggle(episode.id, !isSelected);
          }
        }}
        className={`p-4 transition-all ${
          !isPurchased && !isFree
            ? "cursor-pointer"
            : "cursor-default"
        } ${
          isSelected && !isFree && !isPurchased
            ? "border-2 border-blue-500 bg-blue-50 dark:bg-blue-950"
            : "border border-border hover:border-slate-400"
        } ${isLoading ? "opacity-60" : ""}`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex-1 min-w-0">
            <div className="flex items-start gap-3 mb-1">
              <p className="font-semibold text-sm leading-tight">
                {formatEpisodeLabel(episode.episodeNumber, episode.title || "ไม่มีชื่อ")}
              </p>
              {isFree && (
                <Badge className="shrink-0 text-xs bg-green-100 text-green-700 font-medium">
                  ฟรี
                </Badge>
              )}
              {isPurchased && (
                <Badge className="shrink-0 text-xs bg-blue-100 text-blue-700 font-medium">
                  {episode.retiredFromSale ? "แพ็กเดิมของคุณ" : "ปลดล็อกแล้ว"}
                </Badge>
              )}
            </div>
            {formatContentTimestamp(episode.displayUpdatedAt) && (
              <p className="text-xs text-muted-foreground">อัปเดตล่าสุด: {formatContentTimestamp(episode.displayUpdatedAt)}</p>
            )}
            {!isFree && !isPurchased && (
              <p className="text-xs text-muted-foreground">
                {isSelected ? "อยู่ในตะกร้าแล้ว" : isLoading ? "กำลังอัปเดต..." : "ต้องการซื้อ?"}
              </p>
            )}
            {isPurchased && episode.progressPercent > 0 && (
              <p className="text-xs text-blue-600">
                อ่านล่าสุด
                {episode.currentChapterTitle
                  ? ` ${episode.currentChapterTitle}`
                  : episode.currentChapterNumber
                    ? ` บทที่ ${episode.currentChapterNumber}`
                    : ""}
                {" "}• {episode.progressPercent}%
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            {isFree || isPurchased ? (
              <div className="flex flex-wrap items-center justify-end gap-2">
                {/* Read-in-web is the primary button whenever there's content
                    to read. If there's no content but a legacy file exists,
                    suppress this button entirely - a web read button leading
                    to an empty Reader page would be confusing. */}
                {(episode.hasContent || !episode.hasLegacyFile) && (
                  <button
                    onClick={() => setLocation(`/read/${episode.id}`)}
                    className="inline-flex items-center justify-center px-3 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 transition"
                  >
                    <BookOpen className="w-3.5 h-3.5 mr-1.5" />
                    {isFree ? "อ่านเดี๋ยวนี้" : episode.progressPercent > 0 ? "อ่านต่อ" : "อ่านแพ็กนี้"}
                  </button>
                )}
                {/* Legacy Docs/PDF file - only shown when this package has no
                    web-reader content yet (not migrated). Once plain-text
                    content exists, reading via the web Reader is the primary
                    (and only) path - the old file link is hidden entirely,
                    even if fileUrl is still present, to avoid confusing
                    readers with a redundant/outdated way to read the same
                    package. */}
                {!episode.hasContent && episode.hasLegacyFile && episode.fileUrl && (
                  <a
                    href={episode.fileUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center px-3 py-2 text-xs font-medium rounded-md transition bg-blue-600 text-white hover:bg-blue-700"
                  >
                    เปิดไฟล์เดิม
                  </a>
                )}
              </div>
            ) : (
              // Unpurchased package - cart/checkout flow, never direct wallet purchase
              <div className="flex flex-col sm:flex-row items-start sm:items-center gap-2">
                <span className="font-semibold text-sm text-foreground">
                  ฿{episode.price ?? "ไม่ระบุ"}
                </span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    try {
                      handleEpisodeToggle(episode.id, !isSelected);
                    } catch (err) {
                      console.error("Error toggling episode:", err);
                      toast.error("Failed to update cart");
                    }
                  }}
                  disabled={isLoading}
                  className={`inline-flex items-center justify-center px-3 py-2 text-xs font-medium rounded-md transition ${
                    isSelected
                      ? "bg-blue-100 text-blue-700 hover:bg-blue-200"
                      : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                  } ${isLoading ? "opacity-60 cursor-wait" : "cursor-pointer"}`}
                  title={isSelected ? "Remove from cart" : "Add to cart"}
                >
                  {isSelected ? "อยู่ในตะกร้า" : "เพิ่มลงตะกร้า"}
                </button>
                {/* R8-3: the upgrade CTA needs the SERVER's readiness
                    signal, not just local entitlement data - a disabled
                    feature flag must never render the entry point. */}
                {paidReaderEpisodes.length > 0 && novel?.packageUpgradeEnabled === true && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      openUpgradeDialog(episode);
                    }}
                    className="inline-flex items-center justify-center px-3 py-2 text-xs font-medium rounded-md transition border border-amber-500 text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950"
                    title="ซื้อบทรายบทไว้แล้ว? อัปเกรดเป็นแพ็กโดยหักยอดที่ชำระแล้ว"
                  >
                    อัปเกรดจากบทที่ซื้อแล้ว
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </Card>
    );
  };

  // Table-of-contents accordion: renders each hundred-range group as a
  // collapsible section, with episodes inside always in numeric order.
  // `prefix` namespaces expandedGroups keys so chapter/file sections (and the
  // same section viewed via the "all" tab vs its dedicated tab) don't collide.
  const renderEpisodeGroupAccordion = (
    groups: EpisodeGroup[],
    prefix: string,
    renderCard: (episode: any) => any
  ) => (
    <div className="space-y-3">
      {groups.map((group, index) => {
        const compositeKey = `${prefix}:${group.key}`;
        const expanded = isGroupExpanded(compositeKey, index);

        return (
          <div key={compositeKey} className="border border-border rounded-lg overflow-hidden">
            <button
              onClick={() => toggleGroupExpanded(compositeKey, index === 0)}
              className="w-full flex items-center justify-between px-4 py-3 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 transition text-left"
            >
              <span className="font-semibold text-sm text-foreground">
                {group.label}{" "}
                <span className="text-xs font-normal text-muted-foreground">
                  ({group.episodes.length})
                </span>
              </span>
              {expanded ? (
                <ChevronUp className="w-4 h-4 text-muted-foreground shrink-0" />
              ) : (
                <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" />
              )}
            </button>
            {expanded && (
              <div className="p-3 space-y-3 bg-background border-t border-border">
                {group.episodes.map(renderCard)}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  // Early returns AFTER all hooks have been called
  if (!validNovelId) {
    return (
      <div className="ipe-public min-h-screen" {...publicThemeProps}>
        <div className="container py-8">
        <Card className="p-8 text-center">
          <h1 className="text-2xl font-bold mb-4">Novel Not Found</h1>
          <p className="text-muted-foreground mb-6">Invalid novel identifier.</p>
          <Button onClick={() => setLocation("/novels")}>{t("common.back")}</Button>
        </Card>
        </div>
      </div>
    );
  }

  if (novelLoading) {
    return (
      <div className="ipe-public min-h-screen" {...publicThemeProps}>
        <div className="container py-8">
        <Skeleton className="h-8 w-1/4 mb-6" />
        <div className="grid md:grid-cols-3 gap-8">
          <div className="md:col-span-1">
            <Skeleton className="w-full h-64 rounded-lg" />
          </div>
          <div className="md:col-span-2 space-y-4">
            <Skeleton className="h-8 w-3/4" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        </div>
        </div>
      </div>
    );
  }

  // Handle NOT_FOUND error (archived novels return NOT_FOUND from backend)
  const isNotFound = novelError && (novelError as any)?.code === "NOT_FOUND";
  
  if (isNotFound || novelError || !novel || !novel.novel) {
    return (
      <div className="ipe-public min-h-screen" {...publicThemeProps}>
        <div className="container py-8">
        <Card className="p-8 text-center">
          <h1 className="text-2xl font-bold mb-4">ไม่สามารถดูนิยายเรื่องนี้ได้</h1>
          <p className="text-muted-foreground mb-6">
            นิยายเรื่องนี้ถูกซ่อนหรือไม่พร้อมให้เข้าชมในขณะนี้
          </p>
          <Button onClick={() => setLocation("/novels")}>กลับไปยังรายการนิยาย</Button>
        </Card>
        </div>
      </div>
    );
  }

  return (
    <div className="ipe-public ipe-detail min-h-screen" {...publicThemeProps}>
      <div className="ipe-detail-container py-6 md:py-10">
        {/* Back Button */}
        <Button variant="ghost" onClick={() => setLocation("/novels")} className="mb-6 -ml-2 hover:bg-slate-100">
          ← {t("common.back")}
        </Button>

        {/* Novel Header Section */}
        <div className="ipe-detail-hero grid md:grid-cols-3 mb-8">
          {/* Novel Cover and Info */}
          <div className="md:col-span-1">
            {novel?.novel?.coverImageUrl && !coverLoadFailed && (
              <img
                src={novel.novel.coverImageUrl}
                alt={novel.novel?.title || "Novel"}
                // Above the fold and this page's LCP candidate - eager +
                // high priority, not lazy. width/height are a hint only
                // (the R2 optimizer's max cover footprint, 2:3) so the
                // browser can reserve roughly the right space before the
                // image loads and avoid a layout shift; the existing
                // w-full h-auto classes still size it responsively and
                // never crop/distort a cover with a different real ratio.
                width={1000}
                height={1500}
                loading="eager"
                decoding="async"
                fetchPriority="high"
                className="w-full max-w-[280px] mx-auto h-auto rounded-lg shadow-md mb-6"
                onError={(e) => {
                  setCoverLoadFailed(true);
                }}
              />
            )}
            {(!novel?.novel?.coverImageUrl || coverLoadFailed) && (
              <div className="ipe-detail-cover mb-6" role="img" aria-label={language === "th" ? `ไม่มีภาพปกสำหรับ ${novel.novel.title}` : `Cover unavailable for ${novel.novel.title}`}>
                <BookOpen className="w-12 h-12" aria-hidden="true" />
                <p className="text-base font-semibold line-clamp-4">{novel.novel.title}</p>
                <span className="text-xs tracking-[.18em]">IPENOVEL</span>
              </div>
            )}
            <div className="space-y-4">
              <div>
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">{t("novel.author")}</p>
                <p className="text-base font-medium">{novel?.novel?.author || t("novel.unknownAuthor")}</p>
              </div>
              {novel?.categories && Array.isArray(novel.categories) && novel.categories.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">{t("novel.categories")}</p>
                  <div className="flex flex-wrap gap-2">
                    {novel.categories.map((cat: any) => {
                      if (!cat) return null;
                      return (
                        <Badge key={cat} variant="secondary" className="text-xs">
                          {cat}
                        </Badge>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Novel Details */}
          <div className="md:col-span-2">
            <h1 className="ipe-detail-title text-3xl md:text-4xl font-bold mb-3">{novel?.novel?.title || "Untitled"}</h1>

            {/* Story status badge */}
            {novel?.novel?.storyStatus && (
              <div className="mb-4">
                <Badge className={`text-xs font-medium ${
                  novel.novel.storyStatus === "finished"
                    ? "bg-purple-100 text-purple-700"
                    : "bg-blue-100 text-blue-700"
                }`}>
                  {novel.novel.storyStatus === "finished" ? "จบแล้ว" : "กำลังดำเนินเรื่อง"}
                </Badge>
              </div>
            )}

            <p className="text-base text-muted-foreground mb-4 leading-relaxed">{novel?.novel?.description || t("novel.noDescription")}</p>
            {formatContentTimestamp(novel.novel.displayUpdatedAt) && (
              <p className="text-sm text-muted-foreground mb-6">อัปเดตล่าสุด: {formatContentTimestamp(novel.novel.displayUpdatedAt)}</p>
            )}

            {/* Episode Stats */}
            <div className="ipe-detail-meta grid grid-cols-3 gap-3 p-4 rounded-lg border">
              <div>
                <p className="text-xs font-semibold text-muted-foreground mb-1">{t("status.totalEpisodes")}</p>
                <p className="text-2xl font-bold">{episodesError ? "—" : episodesLoading ? "…" : totalReadableChapterCount}</p>
              </div>
              <div>
                <p className="text-xs font-semibold text-muted-foreground mb-1">{t("status.freeEpisodes")}</p>
                <p className="text-2xl font-bold text-green-600">{episodesError ? "—" : episodesLoading ? "…" : freeReadableChapterCount}</p>
              </div>
              <div>
                <p className="text-xs font-semibold text-muted-foreground mb-1">{t("status.paidEpisodes")}</p>
                <p className="text-2xl font-bold text-blue-600">{episodesError ? "—" : episodesLoading ? "…" : paidReadableChapterCount}</p>
              </div>
            </div>
          </div>
        </div>

        {/* Episodes Section */}
        <div className="ipe-detail-episode-section space-y-6">
          {/* Section Header */}
          <div>
            <h2 className="text-2xl font-bold mb-4 px-1">{t("status.episodes")}</h2>

            {/* Sale Type Tabs - IPE-EXPORT-02: แพ็ก first and by default, then
                รายบท. A tab is offered while the novel has rows of that kind
                (decided before the search filter, so a search only empties a
                tab, never removes it); a chapter-only novel falls back to
                รายบท. Search and sort belong to each tab alone: the open tab's
                count follows its own search while the other keeps its full
                count, like the stats above. */}
            {(hasPackageRows || hasReaderRows) && (
              <div className="flex gap-2 mb-6 border-b overflow-x-auto" role="tablist" onKeyDown={navigateSaleTabs} aria-label="ประเภทการขาย">
                {hasPackageRows && (
                  <button
                    type="button"
                    role="tab"
                    id="novel-detail-tab-package"
                    tabIndex={activeSaleType === "package" ? 0 : -1}
                    aria-selected={activeSaleType === "package"}
                    aria-controls="novel-detail-tab-panel"
                    data-testid="novel-detail-tab-package"
                    onClick={() => setSaleType("package")}
                    className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                      activeSaleType === "package"
                        ? "border-blue-600 text-blue-600"
                        : "border-transparent text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    แพ็ก <span className="ml-1 text-xs font-normal text-muted-foreground">({packageEpisodes.length})</span>
                  </button>
                )}
                {hasReaderRows && (
                  <button
                    type="button"
                    role="tab"
                    id="novel-detail-tab-chapter"
                    tabIndex={activeSaleType === "chapter" ? 0 : -1}
                    aria-selected={activeSaleType === "chapter"}
                    aria-controls="novel-detail-tab-panel"
                    data-testid="novel-detail-tab-chapter"
                    onClick={() => setSaleType("chapter")}
                    className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                      activeSaleType === "chapter"
                        ? "border-blue-600 text-blue-600"
                        : "border-transparent text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    รายบท <span className="ml-1 text-xs font-normal text-muted-foreground">({visibleReaderEpisodes.length})</span>
                  </button>
                )}
              </div>
            )}

            {/* Search and Sort Controls */}
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="flex-1 relative">
                <Search className="absolute left-3 top-3 w-4 h-4 text-muted-foreground pointer-events-none" />
                <Input
                  placeholder={t("novel.searchPlaceholder")}
                  value={searchTerm}
                  onChange={(e) => setFilter({ searchTerm: e.target.value })}
                  className="pl-10 h-10"
                />
              </div>
              <select
                value={sortBy}
                onChange={(e) => setFilter({ sortBy: e.target.value as SortOrder })}
                className="px-4 py-2 border border-input rounded-md bg-background text-foreground text-sm font-medium h-10 cursor-pointer"
              >
                <option value="episodeAsc">เลขตอนน้อยไปมาก</option>
                <option value="episodeDesc">เลขตอนมากไปน้อย</option>
                <option value="newest">ล่าสุดก่อน</option>
                <option value="oldest">เก่าสุดก่อน</option>
              </select>
            </div>
          </div>

          {/* Episodes List - IPE-EXPORT-02: the ACTIVE tab's rows only, never a
              mixed list. แพ็ก is a flat commercial list; รายบท is a table of
              contents grouped บทที่ 1-100, 101-200, ... of every published
              chapter row. Search and sort apply to whichever tab is open. */}
          <div
            className="space-y-6"
            role="tabpanel"
            id="novel-detail-tab-panel"
            aria-labelledby={hasPackageRows || hasReaderRows ? `novel-detail-tab-${activeSaleType}` : undefined}
          >
            {episodesError ? (
              <Card className="border-red-200 bg-red-50 p-8 text-center">
                <p className="font-medium text-red-700">โหลดรายการตอนที่เผยแพร่ไม่สำเร็จ</p>
                <p className="mt-2 text-sm text-red-600">กรุณาลองรีเฟรชอีกครั้ง หากยังพบปัญหาให้แจ้งผู้ดูแลระบบ</p>
              </Card>
            ) : episodesLoading ? (
              <Card className="p-8 text-center"><p className="text-muted-foreground">กำลังโหลดรายการตอน…</p></Card>
            ) : activeSaleType === "package" ? (
              // แพ็ก tab: package rows only, cart/checkout flow, web-read only,
              // flat list (no range grouping). packageToc stays backend/reader
              // metadata and is never expanded into storefront rows.
              // Public commerce is one row per Episode Pack.
              packageEpisodes.length > 0 ? (
                <div className="space-y-3">{packageEpisodes.map(renderPackageEpisodeCard)}</div>
              ) : (
                // The tab only exists while the novel HAS packages, so an empty
                // list here means the search matched none of them.
                <Card className="p-8 text-center">
                  <p className="text-muted-foreground">ไม่มีตอนที่ตรงกับการค้นหา</p>
                </Card>
              )
            ) : visibleReaderEpisodes.length > 0 ? (
              // รายบท tab: chapter rows only. Per-chapter sale is no longer the
              // primary storefront, but free and already-owned chapters (and
              // chapters unlocked through an owned package) stay listed and
              // readable here - each with its own price/buy button.
              sortBy === "newest" || sortBy === "oldest"
                ? visibleReaderEpisodes.map(renderChapterEpisodeCard)
                : renderEpisodeGroupAccordion(readerEpisodeGroups, "chapter", renderChapterEpisodeCard)
            ) : (
              <Card className="p-8 text-center">
                <p className="text-muted-foreground">ไม่มีตอนที่ตรงกับการค้นหา</p>
              </Card>
            )}
          </div>
        </div>
      </div>

      {/* P3: chapter-to-package upgrade confirmation - shows the
          server-computed package price / chapter credit / payable BEFORE
          any confirmation (spec: แสดงราคาแพ็ก ยอดหัก และยอดจ่ายจริง). */}
      {upgradeDialogEpisode && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setUpgradeDialogEpisode(null)}
        >
          <div
            className="w-full max-w-md rounded-lg bg-background border border-border p-5 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold mb-1">อัปเกรดเป็นแพ็ก</h3>
            <p className="text-sm text-muted-foreground mb-4">
              {upgradeDialogEpisode.title || upgradeDialogEpisode.episodeNumber}
            </p>
            {upgradeQuoteMutation.isPending || !upgradeQuote ? (
              <p className="text-sm text-muted-foreground py-4">กำลังคำนวณยอดอัปเกรด…</p>
            ) : (
              <div className="space-y-2 text-sm mb-4">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">ราคาแพ็ก</span>
                  <span className="font-medium">฿{upgradeQuote.packagePrice}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">
                    ยอดหักจากบทที่ซื้อแล้ว ({upgradeQuote.items.length} บท)
                  </span>
                  <span className="font-medium text-green-600">− ฿{upgradeQuote.creditAmount}</span>
                </div>
                <div className="flex justify-between border-t border-border pt-2">
                  <span className="font-semibold">ยอดที่ต้องชำระ</span>
                  <span className="font-bold">฿{upgradeQuote.payableAmount}</span>
                </div>
                <p className="text-xs text-muted-foreground pt-1">
                  ราคามีอายุ 15 นาที หากมีการเปลี่ยนแปลงระบบจะให้ตรวจราคาใหม่อีกครั้ง
                </p>
              </div>
            )}
            <div className="flex gap-2 mb-3">
              <Input
                placeholder="คูปอง (ถ้ามี)"
                value={upgradeCoupon}
                onChange={(e) => setUpgradeCoupon(e.target.value)}
                className="text-xs"
              />
              <Input
                placeholder="แต้มที่จะใช้"
                value={upgradePoints}
                onChange={(e) => setUpgradePoints(e.target.value)}
                className="text-xs w-28"
              />
              <Button
                variant="outline"
                size="sm"
                disabled={upgradeQuoteMutation.isPending || !upgradeDialogEpisode}
                onClick={() =>
                  upgradeDialogEpisode &&
                  openUpgradeDialog(upgradeDialogEpisode, upgradeCoupon || undefined, upgradePoints || undefined)
                }
              >
                ตรวจราคา
              </Button>
            </div>
            {upgradeQuote?.finalTotal && Number(upgradeQuote.finalTotal) !== Number(upgradeQuote.payableAmount) ? (
              <div className="flex justify-between text-sm mb-4">
                <span className="text-muted-foreground">ยอดจ่ายหลังคูปอง/แต้ม</span>
                <span className="font-bold">฿{upgradeQuote.finalTotal}</span>
              </div>
            ) : null}
            {upgradeQuote != null && upgradeInputsDirty ? (
              <p className="text-xs text-amber-600 mb-2">
                คูปอง/แต้มมีการเปลี่ยนแปลง กรุณากด "ตรวจราคา" ใหม่ก่อนยืนยัน
              </p>
            ) : null}
            <div className="flex flex-col gap-2">
              <Button
                disabled={
                  upgradeQuoteMutation.isPending ||
                  upgradeExecuteMutation.isPending ||
                  !upgradeQuote ||
                  upgradeInputsDirty
                }
                onClick={confirmUpgradeWallet}
              >
                {upgradeExecuteMutation.isPending
                  ? "กำลังดำเนินการ…"
                  : `ยืนยันชำระผ่าน Wallet${upgradeExpectedFinalTotal ? ` ฿${upgradeExpectedFinalTotal}` : ""}`}
              </Button>
              <Button
                variant="outline"
                disabled={
                  upgradeQuoteMutation.isPending ||
                  upgradeExecuteMutation.isPending ||
                  !upgradeQuote ||
                  upgradeInputsDirty ||
                  Number(upgradeExpectedFinalTotal) === 0
                }
                onClick={confirmUpgradeSlip}
                title="ชำระผ่าน QR/สลิป ที่หน้าคำสั่งซื้อ"
              >
                ชำระผ่าน QR / สลิป
              </Button>
              <Button variant="ghost" onClick={() => setUpgradeDialogEpisode(null)}>
                ยกเลิก
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

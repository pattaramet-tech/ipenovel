import { useAuth } from "@/_core/hooks/useAuth";
import { useLanguage } from "@/contexts/LanguageContext";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { NotificationPreferencesContainer } from "@/components/NotificationBellContainer";
import { useLocation } from "wouter";
import {
  Loader2,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Wallet,
  Clock,
  Mail,
  MonitorSmartphone,
  User,
  Link2,
  CheckCircle2,
  LifeBuoy,
  Heart,
  BookHeart,
  AlertTriangle,
  RefreshCw,
} from "lucide-react";
import { useEffect, useState, useMemo, useRef, useCallback } from "react";
import { toast } from "sonner";
import { formatEpisodeLabel, compareEpisodes } from "@/utils/episodeUtils";
import { useDocumentHead } from "@/hooks/useDocumentHead";
import DailyCheckinCard from "@/components/DailyCheckinCard";
import NovelCard from "@/components/NovelCard";
import {
  shouldShowGoogleConnectSection,
  parseGoogleConnectStatus,
  shouldShowAccountRecoveryCallout,
} from "./profileGoogleConnectStatus";
import { deriveProfileWishlistPresentation, buildWishlistIdByNovelId } from "./profileWishlistPresentation";

export default function ProfilePage() {
  useDocumentHead({ robots: "noindex,nofollow" });
  const { user } = useAuth();
  const { t } = useLanguage();
  const [, navigate] = useLocation();
  const [expandedNovel, setExpandedNovel] = useState<number | null>(null);

  // Fetch user data
  const { data: userData } = trpc.auth.me.useQuery(undefined, {
    enabled: !!user,
  });

  // Fetch wallet summary
  const { data: walletData, isLoading: walletLoading } = trpc.wallet.getSummary.useQuery(undefined, {
    enabled: !!user,
  });

  // Fetch points balance
  const { data: pointsData, isLoading: pointsLoading } = trpc.points.balance.useQuery(undefined, {
    enabled: !!user,
  });

  // Fetch library
  const { data: libraryData, isLoading: libraryLoading } = trpc.reader.myLibrary.useQuery(
    {},
    { enabled: !!user }
  );

  // ============ Wishlist ============
  const utils = trpc.useUtils();
  const wishlistQuery = trpc.wishlists.list.useQuery(undefined, { enabled: !!user });
  const removeWishlistMutation = trpc.wishlists.remove.useMutation();
  const [wishlistExpanded, setWishlistExpanded] = useState(false);
  const [pendingWishlistId, setPendingWishlistId] = useState<number | null>(null);
  const wishlistSectionRef = useRef<HTMLDivElement>(null);
  const wishlistHeadingRef = useRef<HTMLHeadingElement>(null);

  const wishlistPresentation = useMemo(
    () =>
      deriveProfileWishlistPresentation({
        isLoading: wishlistQuery.isLoading,
        isError: wishlistQuery.isError,
        items: wishlistQuery.data,
        expanded: wishlistExpanded,
      }),
    [wishlistQuery.isLoading, wishlistQuery.isError, wishlistQuery.data, wishlistExpanded]
  );

  // NovelCard's onWishlistToggle only ever gives back a novelId (it has no
  // idea a "wishlistId" exists) - this is the resolve step. Built through
  // the same defensive-filter helper the presentation view uses (see
  // profileWishlistPresentation.ts's getValidWishlistItems), so a
  // structurally broken row can never leave a wrong/dangling entry here.
  const wishlistIdByNovelId = useMemo(
    () => buildWishlistIdByNovelId(wishlistQuery.data),
    [wishlistQuery.data]
  );

  const scrollToWishlistSection = useCallback(() => {
    const prefersReducedMotion =
      typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    wishlistSectionRef.current?.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "start",
    });
  }, []);

  const handleCollapseWishlist = useCallback(() => {
    setWishlistExpanded(false);
    // Wait a frame for the collapsed grid to actually shrink before
    // measuring - only scroll if the heading itself would otherwise be off
    // screen, never unconditionally.
    requestAnimationFrame(() => {
      const el = wishlistSectionRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const outOfView = rect.top < 0 || rect.top > window.innerHeight;
      if (outOfView) scrollToWishlistSection();
    });
  }, [scrollToWishlistSection]);

  const handleRemoveWishlist = useCallback(
    (novelId: number) => {
      const wishlistId = wishlistIdByNovelId.get(novelId);
      if (wishlistId == null || pendingWishlistId !== null) return;

      // Figure out which adjacent card (if any) should receive focus once
      // this one unmounts - the next card in view order, else the previous
      // one, else the section heading if nothing is left. Computed BEFORE
      // the mutation fires, from the currently-rendered order.
      const visibleNovelIds = wishlistPresentation.visibleItems.map((item) => item.novel.id);
      const removedIndex = visibleNovelIds.indexOf(novelId);
      const nextFocusNovelId =
        removedIndex === -1
          ? null
          : visibleNovelIds[removedIndex + 1] ?? visibleNovelIds[removedIndex - 1] ?? null;

      setPendingWishlistId(wishlistId);
      removeWishlistMutation.mutate(
        { wishlistId },
        {
          onSuccess: async () => {
            toast.success("ลบออกจากรายการอยากอ่านแล้ว");
            await Promise.all([
              utils.wishlists.list.invalidate(),
              utils.wishlists.ids.invalidate(),
            ]);
            requestAnimationFrame(() => {
              const target =
                nextFocusNovelId != null
                  ? document.querySelector<HTMLElement>(`[data-wishlist-novel-id="${nextFocusNovelId}"]`)
                  : null;
              if (target) {
                target.focus();
              } else {
                wishlistHeadingRef.current?.focus();
              }
            });
          },
          onError: () => {
            toast.error("ลบออกจากรายการอยากอ่านไม่สำเร็จ");
          },
          onSettled: () => setPendingWishlistId(null),
        }
      );
    },
    [wishlistIdByNovelId, pendingWishlistId, wishlistPresentation.visibleItems, removeWishlistMutation, utils]
  );

  // Connected Accounts (Google) - only meaningful in google/transition mode;
  // manus mode never renders this section, so the query stays disabled there.
  const showGoogleConnectSection = shouldShowGoogleConnectSection(import.meta.env.VITE_AUTH_PROVIDER);
  const { data: googleConnectData, isLoading: googleConnectLoading } = trpc.auth.googleConnected.useQuery(
    undefined,
    { enabled: !!user && showGoogleConnectSection }
  );

  // One-shot toast for the ?googleConnect=success|error redirect coming back
  // from server/_core/googleOAuth.ts's connect-intent callback, then strip
  // the query param so a refresh doesn't re-show the toast.
  useEffect(() => {
    const status = parseGoogleConnectStatus(window.location.search);
    if (!status) return;
    if (status === "success") {
      toast.success("เชื่อมบัญชี Google สำเร็จ");
    } else {
      toast.error("ไม่สามารถเชื่อมบัญชี Google ได้");
    }
    navigate("/profile", { replace: true });
  }, [navigate]);

  // Group by novel
  const groupedByNovel = useMemo(() => {
    if (!libraryData) return {};
    const grouped: Record<number, any[]> = {};
    libraryData.forEach((item: any) => {
      if (!grouped[item.novel.id]) {
        grouped[item.novel.id] = [];
      }
      grouped[item.novel.id].push(item);
    });
    return grouped;
  }, [libraryData]);

  const novelList = Object.keys(groupedByNovel).length > 0
    ? libraryData?.map((item: any) => item.novel).filter((v: any, i: number, a: any) => a.findIndex((t: any) => t.id === v.id) === i) || []
    : [];

  if (!user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <Card className="p-8 text-center">
          <p className="text-lg text-muted-foreground">Please log in to view your profile</p>
          <Button onClick={() => navigate("/auth")} className="mt-4">
            Go to Login
          </Button>
        </Card>
      </div>
    );
  }

  const displayUser = userData || user;

  return (
    <div className="min-h-screen bg-slate-50">
      <div className="max-w-4xl mx-auto px-4 py-8">
        {/* Profile Header */}
        <div className="mb-8">
          <h1 className="text-4xl font-bold text-slate-900">โปรไฟล์ของฉัน</h1>
        </div>

        {/* Daily Check-in - moved here from Home (see
            docs/DAILY_CHECKIN_DEPLOYMENT_FIX.md PART C). Only reachable past
            the `if (!user) return ...` guard above, so its own
            dailyCheckin.getStatus query is never fired for a signed-out
            visitor. */}
        <DailyCheckinCard />

        {/* Notification preferences (R40R58) - gated container renders
            null unless the local UI gate is on and the viewer is signed in. */}
        <Card className="p-6 mb-8">
          <h2 className="text-2xl font-bold mb-6 text-slate-900">การตั้งค่าการแจ้งเตือน</h2>
          <NotificationPreferencesContainer />
        </Card>

        {/* Personal Info Section */}
        <Card className="p-6 mb-8">
          <h2 className="text-2xl font-bold mb-6 text-slate-900">ข้อมูลส่วนตัว</h2>

          <div className="space-y-4">
            {/* Name */}
            <div className="flex items-start gap-4">
              <User className="w-5 h-5 text-slate-400 mt-1" />
              <div className="flex-1">
                <p className="text-sm text-muted-foreground">ชื่อ</p>
                <p className="text-base font-medium text-slate-900">{displayUser?.name || "—"}</p>
              </div>
            </div>

            {/* Email */}
            <div className="flex items-start gap-4">
              <Mail className="w-5 h-5 text-slate-400 mt-1" />
              <div className="flex-1">
                <p className="text-sm text-muted-foreground">อีเมล</p>
                <p className="text-base font-medium text-slate-900">{displayUser?.email || "—"}</p>
              </div>
            </div>

            {/* Login Method */}
            <div className="flex items-start gap-4">
              <div className="w-5 h-5 text-slate-400 mt-1" />
              <div className="flex-1">
                <p className="text-sm text-muted-foreground">วิธีเข้าสู่ระบบ</p>
                <p className="text-base font-medium text-slate-900">
                  {displayUser?.loginMethod ? displayUser.loginMethod.charAt(0).toUpperCase() + displayUser.loginMethod.slice(1) : "—"}
                </p>
              </div>
            </div>

            {/* Role */}
            <div className="flex items-start gap-4">
              <div className="w-5 h-5 text-slate-400 mt-1" />
              <div className="flex-1">
                <p className="text-sm text-muted-foreground">สถานะ</p>
                <Badge className={displayUser?.role === "admin" ? "bg-purple-100 text-purple-700" : displayUser?.role === "author" ? "bg-amber-100 text-amber-800" : "bg-blue-100 text-blue-700"}>
                  {displayUser?.role === "admin" ? "Admin" : displayUser?.role === "author" ? "Author" : "User"}
                </Badge>
              </div>
            </div>

            {/* Joined Date */}
            <div className="flex items-start gap-4">
              <Clock className="w-5 h-5 text-slate-400 mt-1" />
              <div className="flex-1">
                <p className="text-sm text-muted-foreground">วันที่สมัครสมาชิก</p>
                <p className="text-base font-medium text-slate-900">
                  {displayUser?.createdAt
                    ? new Date(displayUser.createdAt).toLocaleDateString("th-TH", {
                        year: "numeric",
                        month: "long",
                        day: "numeric",
                      })
                    : "—"}
                </p>
              </div>
            </div>

            {/* Last Signed In */}
            {displayUser?.lastSignedIn && (
              <div className="flex items-start gap-4">
                <Clock className="w-5 h-5 text-slate-400 mt-1" />
                <div className="flex-1">
                  <p className="text-sm text-muted-foreground">เข้าสู่ระบบครั้งล่าสุด</p>
                  <p className="text-base font-medium text-slate-900">
                    {new Date(displayUser.lastSignedIn).toLocaleDateString("th-TH", {
                      year: "numeric",
                      month: "long",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </p>
                </div>
              </div>
            )}
          </div>
        </Card>

        {/* Connected Accounts (Google) - hidden entirely in manus mode */}
        {showGoogleConnectSection && (
          <Card className="p-6 mb-8">
            <h3 className="text-xl font-bold text-slate-900 mb-4">บัญชีที่เชื่อมต่อ</h3>
            {googleConnectLoading ? (
              <Skeleton className="h-12 w-full" />
            ) : googleConnectData?.googleConnected ? (
              <div className="flex items-center gap-3 text-emerald-700">
                <CheckCircle2 className="w-5 h-5" />
                <span className="text-base font-medium">เชื่อมบัญชี Google แล้ว</span>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-center gap-3 text-slate-600">
                  <Link2 className="w-5 h-5" />
                  <span className="text-base">ยังไม่ได้เชื่อมบัญชี Google</span>
                </div>
                <Button asChild>
                  <a href="/api/auth/google/connect/start">เชื่อมบัญชี Google</a>
                </Button>
              </div>
            )}

            {/* Account Recovery discoverability CTA - only once
                googleConnected is confirmed true (see
                shouldShowAccountRecoveryCallout's own docstring for why).
                Never renders any account-internal identifier (no Google
                subject/OpenID/user id) - static guidance copy plus a plain
                link to /account/recovery only. */}
            {shouldShowAccountRecoveryCallout(googleConnectData?.googleConnected) && (
              <div className="mt-4 pt-4 border-t border-slate-100 flex items-start gap-3">
                <LifeBuoy className="w-5 h-5 text-slate-400 mt-0.5 shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-slate-900">เข้าสู่ระบบแล้วพบว่าเป็นบัญชีใหม่?</p>
                  <p className="text-sm text-muted-foreground mt-1">
                    หากชั้นหนังสือ ยอดเงิน หรือประวัติการซื้อเดิมไม่แสดง คุณสามารถส่งคำขอให้ทีมงานตรวจสอบและย้ายข้อมูลจากบัญชีเดิม
                    เข้ามายังบัญชีปัจจุบัน โดยการเชื่อมต่อ Google จะคงอยู่กับบัญชีปัจจุบัน
                  </p>
                  <Button variant="outline" size="sm" className="mt-3" onClick={() => navigate("/account/recovery")}>
                    กู้คืนบัญชีเดิม
                  </Button>
                </div>
              </div>
            )}
          </Card>
        )}

        {/* Wallet & Points Section */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mb-8">
          {/* Wallet Card */}
          <Card className="p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-xl font-bold text-slate-900">กระเป๋า</h3>
              <Wallet className="w-5 h-5 text-slate-400" />
            </div>

            {walletLoading ? (
              <Skeleton className="h-8 w-24" />
            ) : (
              <>
                <p className="text-sm text-muted-foreground mb-2">ยอดเงิน</p>
                <p className="text-3xl font-bold text-blue-600 mb-4">
                  ฿{parseFloat(walletData?.balance || "0").toFixed(2)}
                </p>
                <Button
                  variant="outline"
                  onClick={() => navigate("/wallet")}
                  className="w-full"
                >
                  จัดการกระเป๋า
                </Button>
              </>
            )}
          </Card>

          {/* Points Card */}
          <Card className="p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-xl font-bold text-slate-900">คะแนน</h3>
              <div className="w-5 h-5 text-slate-400">⭐</div>
            </div>

            {pointsLoading ? (
              <Skeleton className="h-8 w-24" />
            ) : (
              <>
                <p className="text-sm text-muted-foreground mb-2">คะแนนทั้งหมด</p>
                <p className="text-3xl font-bold text-amber-600 mb-4">
                  {parseFloat(pointsData?.balance || "0").toFixed(0)}
                </p>
                <Button
                  variant="outline"
                  onClick={() => navigate("/points")}
                  className="w-full"
                >
                  ประวัติคะแนน
                </Button>
              </>
            )}
          </Card>
        </div>

        {/* Quick Links */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
          <Button
            variant="outline"
            onClick={() => navigate("/orders")}
            className="w-full h-auto py-3"
          >
            ดูคำสั่งซื้อ
          </Button>
          <Button
            variant="outline"
            onClick={() => navigate("/my-library")}
            className="w-full h-auto py-3"
          >
            ชั้นหนังสือ (เต็ม)
          </Button>
          <Button
            variant="outline"
            onClick={() => navigate("/my-novels")}
            className="w-full h-auto py-3"
          >
            นิยายของฉัน
          </Button>
          {/* Same-page scroll to the Wishlist section below - no /wishlist
              route in this PR (see profileWishlistPresentation.ts). */}
          <Button
            variant="outline"
            onClick={scrollToWishlistSection}
            className="w-full h-auto py-3"
          >
            <Heart className="w-4 h-4 mr-2" aria-hidden="true" />
            รายการอยากอ่าน
          </Button>
        </div>

        {/* Device Management (IPE-SESSION-01) - the only profile entry to
            /profile/sessions: every browser profile signed in to this
            account, sign-out for any of them, and the third-login chooser. */}
        <Card className="p-4 mb-8 sm:p-6" data-testid="profile-device-management">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3 min-w-0">
              <MonitorSmartphone className="w-5 h-5 text-slate-400 mt-0.5 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <h3 className="text-lg font-bold text-slate-900">อุปกรณ์ที่เข้าใช้งาน</h3>
                <p className="text-sm text-muted-foreground mt-1">
                  ดูและออกจากระบบอุปกรณ์ที่เข้าใช้บัญชีนี้ หรือยืนยันการเข้าสู่ระบบบนเครื่องใหม่
                </p>
              </div>
            </div>
            <Button
              variant="outline"
              onClick={() => navigate("/profile/sessions")}
              className="shrink-0 self-start sm:self-auto"
              data-testid="profile-device-management-link"
            >
              จัดการอุปกรณ์
            </Button>
          </div>
        </Card>

        {/* Wishlist Section */}
        <div ref={wishlistSectionRef} className="mb-8" aria-busy={wishlistPresentation.view === "loading"}>
          <div className="flex items-center gap-3 mb-1">
            <Heart className="w-6 h-6 text-rose-500 fill-rose-500" aria-hidden="true" />
            {/* tabIndex=-1: not part of the normal tab order, but a valid
                target for handleRemoveWishlist's programmatic .focus() once
                the last card in the list is removed (see its docstring). */}
            <h2 ref={wishlistHeadingRef} tabIndex={-1} className="text-2xl font-bold text-slate-900 outline-none">
              รายการอยากอ่าน{wishlistPresentation.totalCount > 0 ? ` (${wishlistPresentation.totalCount})` : ""}
            </h2>
          </div>
          <p className="text-sm text-muted-foreground mb-6">นิยายที่คุณบันทึกไว้สำหรับอ่านภายหลัง</p>

          {wishlistPresentation.view === "loading" && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
              {Array.from({ length: 4 }).map((_, index) => (
                <div key={index} className="space-y-3">
                  <Skeleton className="aspect-3/4 w-full rounded-2xl" />
                  <Skeleton className="h-4 w-4/5" />
                </div>
              ))}
            </div>
          )}

          {wishlistPresentation.view === "error" && (
            <Card className="p-12 text-center">
              <AlertTriangle className="w-12 h-12 text-amber-400 mx-auto mb-4" aria-hidden="true" />
              <p className="text-lg font-semibold text-slate-900">โหลดรายการอยากอ่านไม่สำเร็จ</p>
              <p className="text-sm text-muted-foreground mt-2">เกิดข้อผิดพลาดชั่วคราว กรุณาลองใหม่อีกครั้ง</p>
              <Button onClick={() => wishlistQuery.refetch()} className="mt-4">
                <RefreshCw className="w-4 h-4 mr-2" aria-hidden="true" />
                ลองใหม่
              </Button>
            </Card>
          )}

          {wishlistPresentation.view === "empty" && (
            <Card className="p-12 text-center">
              <BookHeart className="w-12 h-12 text-slate-300 mx-auto mb-4" aria-hidden="true" />
              <p className="text-lg text-muted-foreground">ยังไม่มีรายการอยากอ่าน</p>
              <p className="text-sm text-muted-foreground mt-2">
                กดไอคอนหัวใจบนเรื่องที่สนใจ เพื่อบันทึกไว้อ่านภายหลัง
              </p>
              <Button onClick={() => navigate("/novels")} className="mt-4">
                เลือกดูนิยาย
              </Button>
            </Card>
          )}

          {wishlistPresentation.view === "ready" && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
                {wishlistPresentation.visibleItems.map((item) => (
                  <NovelCard
                    key={item.wishlistId}
                    id={item.novel.id}
                    title={item.novel.title}
                    coverImageUrl={item.novel.coverImageUrl}
                    subtitle={item.novel.description}
                    href={`/novels/${item.novel.id}`}
                    showWishlist
                    isWishlisted
                    wishlistLoading={pendingWishlistId === item.wishlistId}
                    onWishlistToggle={handleRemoveWishlist}
                  />
                ))}
              </div>

              {wishlistPresentation.hasMore && (
                <div className="mt-4 flex justify-center">
                  {!wishlistExpanded ? (
                    <Button variant="outline" onClick={() => setWishlistExpanded(true)}>
                      ดูทั้งหมด
                    </Button>
                  ) : (
                    <Button variant="outline" onClick={handleCollapseWishlist}>
                      ย่อรายการ
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Bookshelf Section */}
        <div>
          <h2 className="text-2xl font-bold mb-6 text-slate-900">ชั้นหนังสือของฉัน</h2>

          {libraryLoading ? (
            <div className="space-y-4">
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          ) : novelList.length === 0 ? (
            <Card className="p-12 text-center">
              <BookOpen className="w-12 h-12 text-slate-300 mx-auto mb-4" />
              <p className="text-lg text-muted-foreground">ยังไม่มีนิยายในชั้นหนังสือ</p>
              <p className="text-sm text-muted-foreground mt-2">ไปเลือกซื้อนิยายเพื่อเริ่มอ่าน</p>
              <Button onClick={() => navigate("/novels")} className="mt-4">
                ดูนิยายทั้งหมด
              </Button>
            </Card>
          ) : (
            <div className="space-y-3">
              {novelList.map((novel: any) => {
                const episodes = groupedByNovel[novel.id] || [];
                const isExpanded = expandedNovel === novel.id;

                return (
                  <Card key={novel.id} className="overflow-hidden">
                    {/* Novel Header */}
                    <button
                      onClick={() => setExpandedNovel(isExpanded ? null : novel.id)}
                      className="w-full p-4 flex items-center gap-4 hover:bg-slate-50 transition text-left"
                    >
                      <div className="flex-1 min-w-0">
                        <h3 className="font-semibold text-slate-900 truncate">{novel.title}</h3>
                        <p className="text-sm text-muted-foreground">
                          {novel.author || "ผู้แต่งไม่ระบุ"}
                        </p>
                        <p className="text-xs text-muted-foreground mt-1">
                          {episodes.length} ตอนที่ซื้อแล้ว
                        </p>
                      </div>
                      <div className="text-slate-400">
                        {isExpanded ? <ChevronUp className="w-5 h-5" /> : <ChevronDown className="w-5 h-5" />}
                      </div>
                    </button>

                    {/* Episodes List */}
                    {isExpanded && (
                      <div className="border-t border-slate-200 bg-slate-50 divide-y divide-slate-200">
                        {episodes
                          .sort((a: any, b: any) => compareEpisodes(a.episode, b.episode))
                          .map((item: any) => (
                            <div key={item.episode.id} className="p-4 flex items-center justify-between gap-4 hover:bg-slate-100 transition">
                              <div className="flex-1 min-w-0">
                                <p className="font-medium text-slate-900">
                                  {formatEpisodeLabel(item.episode.episodeNumber, item.episode.title)}
                                </p>
                                <p className="text-xs text-muted-foreground mt-1">
                                  ซื้อเมื่อ {new Date(item.purchasedAt).toLocaleDateString("th-TH")}
                                </p>
                                {item.progressPercent > 0 && (
                                  <p className="text-xs text-blue-600 mt-1">
                                    อ่านล่าสุด{item.currentChapterTitle ? ` ${item.currentChapterTitle}` : item.currentChapterNumber ? ` บทที่ ${item.currentChapterNumber}` : ""} • {item.progressPercent}%
                                  </p>
                                )}
                              </div>
                              <div className="flex gap-2 shrink-0">
                                {/* Web-only reader: purchased episodes/packages are always
                                    read at /read/:episodeId - never downloaded as a file. */}
                                <Button
                                  size="sm"
                                  onClick={() => navigate(`/read/${item.episode.id}`)}
                                  className="px-4 py-2 text-xs"
                                >
                                  {item.progressPercent > 0 ? "อ่านต่อ" : "อ่านตอนนี้"}
                                </Button>
                              </div>
                            </div>
                          ))}
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

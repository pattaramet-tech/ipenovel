import { Link, useParams } from "wouter";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { getLoginUrl } from "@/const";
import { useDocumentHead } from "@/hooks/useDocumentHead";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { BookOpen, ReceiptText } from "lucide-react";
import { notificationScopeKey, resolveNotificationAccountScope, type NotificationAccountScope } from "@/components/NotificationBellContainer";
import { formatPurchaseMoney, formatPurchaseTime, isReceiptId } from "@shared/purchaseHistory";

export function PurchaseHistoryTabs({ chapter }: { chapter: boolean }) {
  return <nav aria-label="ประเภทประวัติการซื้อ" className="flex flex-wrap gap-2 mb-5">
    <Button variant={chapter ? "default" : "outline"} asChild><Link href="/orders/chapters" aria-current={chapter ? "page" : undefined}>ซื้อรายบท</Link></Button>
    <Button variant={chapter ? "outline" : "default"} asChild><Link href="/orders" aria-current={!chapter ? "page" : undefined}>คำสั่งซื้อแพ็ก</Link></Button>
  </nav>;
}

function ChapterHistorySession({ scope, purchaseId }: { scope: NotificationAccountScope; purchaseId?: number }) {
  const utils = trpc.useUtils();
  const query = useInfiniteQuery({
    queryKey: ["chapter-purchase-history", scope.userId, scope.sessionEpoch, purchaseId ?? null],
    queryFn: ({ pageParam, signal }) => utils.client.orders.chapterPurchases.query({
      expectedUserId: scope.userId, limit: 20,
      ...(purchaseId !== undefined ? { purchaseId } : pageParam !== undefined ? { beforeId: pageParam } : {}),
    }, { signal }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: page => page.nextCursor ?? undefined,
    retry: 1,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
  if (query.isError) return <Card><CardContent className="p-5" role="alert">
    <p>ไม่สามารถโหลดประวัติการซื้อได้</p>
    <Button variant="outline" className="mt-3" onClick={() => void query.refetch()}>ลองใหม่</Button>
  </CardContent></Card>;
  if (query.isLoading) return <p role="status">กำลังโหลดประวัติการซื้อ…</p>;
  const items = query.data?.pages.flatMap(page => page.items) ?? [];
  if (!items.length) return <Card><CardContent className="p-6 text-center text-muted-foreground">
    {purchaseId ? "ไม่พบรายการซื้อของบัญชีนี้" : "ยังไม่มีประวัติการซื้อรายบท"}
    <div className="mt-3"><Button variant="outline" asChild><Link href={purchaseId ? "/orders/chapters" : "/novels"}>{purchaseId ? "ดูประวัติทั้งหมด" : "เลือกนิยาย"}</Link></Button></div>
  </CardContent></Card>;
  return <div className="space-y-3">
    {purchaseId !== undefined && <Link href="/orders/chapters" className="text-primary underline text-sm">กลับไปประวัติซื้อรายบททั้งหมด</Link>}
    {items.map(item => <Card key={item.id}>
      <CardContent className="p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap justify-between items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-xs text-muted-foreground flex items-center gap-1"><ReceiptText className="w-4 h-4" aria-hidden /> ซื้อรายบท #{item.id}</div>
            <h2 className="font-semibold break-words mt-1">{item.novelTitle ?? "ไม่พบข้อมูลนิยาย"}</h2>
            <p className="text-sm break-words">{item.episodeNumber ? `ตอน ${item.episodeNumber}` : "ไม่พบข้อมูลตอน"}{item.episodeTitle ? ` • ${item.episodeTitle}` : ""}</p>
          </div>
          <div className="text-right">
            <p className="font-semibold text-lg tabular-nums">฿{formatPurchaseMoney(item.pricePaid)}</p>
            <Badge variant="secondary">ซื้อสำเร็จ</Badge>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">ซื้อเมื่อ {formatPurchaseTime(item.purchasedAt)} · Wallet</p>
        <div className="flex flex-wrap gap-2">
          {item.canOpenNovel && <Button variant="outline" size="sm" asChild><Link href={`/novels/${item.novelId}`}>ดูนิยาย</Link></Button>}
          {item.canOpenReader && <Button size="sm" asChild><Link href={`/read/${item.readEpisodeId ?? item.episodeId}`}><BookOpen className="w-4 h-4 mr-1" aria-hidden />อ่านตอนนี้</Link></Button>}
          {!item.canOpenReader && <p className="text-xs text-muted-foreground">ตอนนี้ไม่เปิดให้เข้าถึงจากประวัติ แต่ยังคงบันทึกรายการซื้อไว้</p>}
        </div>
      </CardContent>
    </Card>)}
    {query.hasNextPage && <Button variant="outline" className="w-full" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? "กำลังโหลด…" : "โหลดรายการเก่ากว่า"}</Button>}
  </div>;
}

export default function ChapterPurchasePage() {
  useDocumentHead({ robots: "noindex,nofollow" });
  const auth = useAuth();
  const queryClient = useQueryClient();
  const scope = resolveNotificationAccountScope(queryClient, auth.isAuthenticated && !auth.authMeError && !auth.isLoggingOut, auth.user);
  const { purchaseId: rawId } = useParams<{ purchaseId?: string }>();
  const parsedId = rawId === undefined ? undefined : /^[1-9][0-9]*$/.test(rawId) ? Number(rawId) : NaN;
  const invalid = parsedId !== undefined && !isReceiptId(parsedId);
  return <div className="min-h-screen py-6 bg-slate-50">
    <div className="container mx-auto px-4 max-w-3xl">
      <h1 className="text-2xl sm:text-3xl font-bold mb-4">ประวัติการซื้อ</h1>
      <PurchaseHistoryTabs chapter />
      {auth.loading ? <p role="status">กำลังตรวจสอบบัญชี…</p> : !scope
        ? <Card><CardContent className="p-6 text-center"><p>กรุณาเข้าสู่ระบบเพื่อดูประวัติการซื้อ</p><Button asChild className="mt-3"><a href={getLoginUrl()}>เข้าสู่ระบบ</a></Button></CardContent></Card>
        : invalid ? <p role="alert">ไม่พบรายการซื้อของบัญชีนี้</p>
        : <ChapterHistorySession key={notificationScopeKey(scope) + ":" + (parsedId ?? "all")} scope={scope} purchaseId={parsedId} />}
    </div>
  </div>;
}

import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isNotificationQueryKey } from "./NotificationBellContainer";
import { NotificationCenter, filterNotifications, safeNotificationItems, unreadBadgeText } from "./NotificationCenter";
const items = [
  {id:"a",category:"finance" as const,title:"เติมเงินสำเร็จ",summary:"เติมเงิน",createdAt:"2026-10-24T00:00:00Z",readAt:null},
  {id:"b",category:"novel" as const,title:"ตอนใหม่",summary:"นิยาย",createdAt:"2026-10-24T00:02:00Z",readAt:"2026-10-24T00:03:00Z"},
];
const handlers = {
  open:false,onOpenChange:(_value:boolean)=>{},items,unreadCount:null,
  activeFilter:"all" as const,onFilterChange:(_next:"all"|"finance"|"novel"|"engagement")=>{},
  hasMore:false,loadingMore:false,onLoadMore:async()=>{},
  loading:true,loadError:null,onRefresh:async()=>{},onMarkRead:async(_id:string)=>{},
  onMarkAllRead:async()=>{},onDeleteAll:async()=>{},onOpenItem:async(_id:string)=>{},
};
describe("NotificationCenter presentation contract",()=>{
  it("does not render a fake zero from unknown count",()=>{
    expect(unreadBadgeText(null)).toBeNull();
    expect(unreadBadgeText(0)).toBeNull();
    expect(unreadBadgeText(5)).toBe("5");
    expect(unreadBadgeText(123)).toBe("99+");
  });
  it("filters the caller-provided account list without mutating it",()=>{
    expect(filterNotifications(items,"all")).toHaveLength(2);
    expect(filterNotifications(items,"finance").map(x=>x.id)).toEqual(["a"]);
    expect(filterNotifications(items,"engagement")).toEqual([]);
    expect(items).toHaveLength(2);
  });
  it("hides stale notification rows when authenticated list fetch fails",()=>{
    expect(safeNotificationItems(items,"failed to fetch")).toEqual([]);
    expect(safeNotificationItems(items,null)).toBe(items);
  });
  it("renders an accessible mobile/desktop-compatible bell",()=>{
    const html=renderToStaticMarkup(createElement(NotificationCenter,handlers));
    expect(html).toContain("aria-haspopup=\"dialog\"");
    expect(html).toContain("เปิดการแจ้งเตือน");
    expect(html).not.toContain("99+");
  });
  it("caps display badge, not underlying count",()=>{
    const html=renderToStaticMarkup(createElement(NotificationCenter,{...handlers,unreadCount:120}));
    expect(html).toContain("99+");
    expect(html).toContain("120 รายการยังไม่อ่าน");
  });
  it("purges tRPC v11 nested notification queries on account switch without touching unrelated cache entries",()=>{
    const qc=new QueryClient();
    qc.setQueryData([["notifications","unreadCount"],{type:"query"}],{count:3});
    qc.setQueryData([["notifications","list"],{input:{category:"all",limit:20},type:"infinite"}],{pages:[]});
    qc.setQueryData([["notifications","preferences"],{type:"query"}],{order_completed:true});
    qc.setQueryData(["notifications","legacyFlatKey"],{count:1});
    qc.setQueryData([["auth","me"],{type:"query"}],{id:42});

    expect(isNotificationQueryKey([["notifications","list"]])).toBe(true);
    expect(isNotificationQueryKey(["notifications","legacyFlatKey"])).toBe(true);
    expect(isNotificationQueryKey([["auth","me"]])).toBe(false);
    expect(isNotificationQueryKey([])).toBe(false);

    qc.removeQueries({predicate:q=>isNotificationQueryKey(q.queryKey)});
    const remainingKeys=qc.getQueryCache().getAll().map(q=>q.queryKey);
    expect(remainingKeys).toEqual([[["auth","me"],{type:"query"}]]);
  });
});

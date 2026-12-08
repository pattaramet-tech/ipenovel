// @vitest-environment jsdom
import React,{createElement} from "react";
import {cleanup,fireEvent,render,screen} from "@testing-library/react";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
const state=vi.hoisted(()=>({id:11,role:"author",responseId:11,loading:false,fetching:false,error:false,bankConfigured:true,overview:vi.fn(),novels:vi.fn(),history:vi.fn(),bank:vi.fn(),refetch:vi.fn()}));
vi.mock("@/_core/hooks/useAuth",()=>({useAuth:()=>({user:{id:state.id,role:state.role},loading:state.loading})}));
vi.mock("wouter",()=>({Link:({href,children}:any)=>React.createElement("a",{href},children)}));
vi.mock("@/lib/trpc",()=>({trpc:{
  authorDashboard:{
    overview:{useQuery:(input:any)=>{state.overview(input);return {isFetching:state.fetching,isError:state.error,refetch:state.refetch,data:{accountId:state.responseId,periodStart:input.periodStart??"2026-12-01",periodEnd:"2026-12-16",currentPeriod:"2026-12-01",firstCapturedPeriod:"2026-11-16",totals:{saleCount:2,grossSatang:"16000",netSatang:"15000",authorSatang:"8000",reversedAuthorSatang:"5000",recognizedAuthorSatang:"3000",couponSatang:"1000",pointsSatang:"0",refundSatang:"10000"},bySource:[{sourceType:"wallet_chapter",recognizedAuthorSatang:"0",saleCount:1},{sourceType:"order_item",recognizedAuthorSatang:"3000",saleCount:1}],closed:null,closedTotalSatang:"-100",rate:{current:{shareBps:5000},next:{shareBps:6500,effectiveDate:"2026-12-16"}}}}}},
    novels:{useQuery:(input:any)=>{state.novels(input);return {isFetching:false,isError:false,data:{accountId:state.responseId,periodStart:input.periodStart,rows:[{id:1,title:input.novelId?"แพ็กแรก":"นิยายทดสอบ",sourceType:input.novelId?"order_item":null,saleCount:2,reversalCount:1,grossSatang:"16000",reversedAuthorSatang:"5000",recognizedAuthorSatang:"3000"}],nextCursor:input.afterId?null:1}}}},
    settlements:{useQuery:(input:any)=>{state.history(input);return {isFetching:false,isError:false,data:{accountId:state.responseId,rows:[{id:1,periodStart:"2026-11-16",periodEnd:"2026-12-01",settledAuthorSatang:"-100",saleCount:0,reversalCount:1,lateCount:1}],nextCursor:null}}}}
  },
  authorPayout:{mine:{useQuery:()=>({data:{accountId:state.responseId,rows:[],nextCursor:null},isError:false,isFetching:false})}},
  authorBankProfile:{get:{useQuery:(input:any)=>{state.bank(input);return {isFetching:state.fetching,isError:false,data:state.bankConfigured?{configured:true,bankName:"Test Bank",last4:"5678"}:{configured:false}}}}}
}}));
import AuthorDashboardPage,{formatAuthorMoney} from "./AuthorDashboardPage";
describe("Author dashboard",()=>{
  beforeEach(()=>{vi.stubGlobal("React",React);Object.assign(state,{id:11,role:"author",responseId:11,loading:false,fetching:false,error:false,bankConfigured:true});for(const f of [state.overview,state.novels,state.history,state.bank])f.mockClear();});
  afterEach(()=>{cleanup();vi.unstubAllGlobals();});
  it("formats arbitrary satang exactly without floating point",()=>{
    expect(formatAuthorMoney("0")).toBe("฿0.00");
    expect(formatAuthorMoney("-1")).toBe("−฿0.01");
    expect(formatAuthorMoney("900719925474099312345")).toBe("฿9,007,199,254,740,993,123.45");
  });
  it("displays channel totals, settlement and masked bank; navigates to episode detail",()=>{
    render(createElement(AuthorDashboardPage));
    expect(screen.getByText("รายได้ของฉัน")).toBeTruthy();
    expect(screen.getByText("รายบท (ซื้อโดยตรง)")).toBeTruthy();
    expect(screen.getByText("ผ่านคำสั่งซื้อ (รวมแพ็ก/อัปเกรด)")).toBeTruthy();
    expect(screen.getByText("•••• 5678")).toBeTruthy();
    expect(screen.getAllByText("−฿1.00").length).toBeGreaterThan(0);
    expect(state.overview).toHaveBeenCalledWith({expectedAccountId:11,periodStart:undefined});
    fireEvent.click(screen.getByRole("button",{name:"ดูรายละเอียดตอนและแพ็ก"}));
    expect(screen.getByText("แพ็กแรก")).toBeTruthy();
    expect(state.novels).toHaveBeenLastCalledWith(expect.objectContaining({novelId:1,expectedAccountId:11}));
    fireEvent.click(screen.getByRole("button",{name:"กลับไปรายชื่อนิยาย"}));
    expect(screen.getByText("นิยายทดสอบ")).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"งวดก่อน"}));
    expect(state.overview).toHaveBeenLastCalledWith({expectedAccountId:11,periodStart:"2026-11-16"});
  });
  it("does not query for readers/admins and discards old identity data when account changes",()=>{
    const view=render(createElement(AuthorDashboardPage));
    state.id=22;state.fetching=true;view.rerender(createElement(AuthorDashboardPage));
    expect(screen.queryByText("นิยายทดสอบ")).toBeNull();
    expect(screen.queryByText("•••• 5678")).toBeNull();
    expect(state.overview).toHaveBeenLastCalledWith({expectedAccountId:22,periodStart:undefined});
    state.role="user";state.overview.mockClear();view.rerender(createElement(AuthorDashboardPage));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(state.overview).not.toHaveBeenCalled();
    state.role="admin";view.rerender(createElement(AuthorDashboardPage));
    expect(state.overview).not.toHaveBeenCalled();
  });
});

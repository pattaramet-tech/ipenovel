// @vitest-environment jsdom
import React,{createElement} from "react";
import {render,cleanup,screen,fireEvent} from "@testing-library/react";
import {beforeEach,afterEach,it,describe,expect,vi} from "vitest";
const state=vi.hoisted(()=>({query:vi.fn(),refetch:vi.fn(),data:null as any,isFetching:false,isError:false}));
vi.mock("@/lib/trpc",()=>({trpc:{authorRegistration:{refundAudit:{useQuery:(input:any,options:any)=>{state.query(input,options);return state;}}}}}));
import AdminAuthorRefundAudit from "./AdminAuthorRefundAudit";
const btn=()=>screen.getByRole("button",{name:"ตรวจหลักฐาน"}) as HTMLButtonElement;
const fill=()=>{fireEvent.change(screen.getByLabelText("รหัสธุรกรรมคืน"),{target:{value:"17"}});fireEvent.click(btn());};
describe("AUTHOR-13 read-only refund audit UI",()=>{
 beforeEach(()=>{vi.stubGlobal("React",React);state.data=null;state.isFetching=false;state.isError=false;state.query.mockClear();state.refetch.mockClear();});
 afterEach(()=>{cleanup();vi.unstubAllGlobals();});
 it("requires a valid source ID and binds the admin and source type",()=>{
  render(createElement(AdminAuthorRefundAudit,{accountId:9}));expect(btn().disabled).toBe(true);fireEvent.change(screen.getByLabelText("ประเภทหลักฐาน"),{target:{value:"points"}});fill();expect(state.query).toHaveBeenLastCalledWith({expectedAccountId:9,kind:"points",refundTransactionId:17},expect.objectContaining({enabled:true,gcTime:0}));expect(screen.queryByRole("button",{name:/บันทึก|จ่ายเงินจริง/})).toBeNull();
 });
 it("shows unresolved evidence but no new adjustment or transfer action",()=>{
  const view=render(createElement(AdminAuthorRefundAudit,{accountId:9}));fill();state.data={actorAdminId:9,kind:"wallet",refundTransactionId:17,status:"REVIEW_REQUIRED",periodStart:"2001-01-16",totals:null,blockers:["PARTIAL_REFUND_POLICY_REQUIRED"],lines:[],supportedReversal:null,digest:"a".repeat(64)};view.rerender(createElement(AdminAuthorRefundAudit,{accountId:9}));expect(screen.getByText("รอนโยบายคืนเงินบางส่วน — ใช้หน้าปรับยอดตามหลักฐาน")).toBeTruthy();expect(screen.queryByText("ตัวอย่างปรับยอดตามนโยบายคืนเต็มจำนวนเดิม")).toBeNull();
  view.rerender(createElement(AdminAuthorRefundAudit,{accountId:10}));expect(screen.queryByText("รอนโยบายคืนเงินบางส่วน — ใช้หน้าปรับยอดตามหลักฐาน")).toBeNull();
 });
 it("rejects invalid source IDs and clears old evidence on changing source",()=>{
  render(createElement(AdminAuthorRefundAudit,{accountId:9}));fireEvent.change(screen.getByLabelText("รหัสธุรกรรมคืน"),{target:{value:"2147483648"}});expect(btn().disabled).toBe(true);fill();state.data={actorAdminId:9,kind:"wallet",refundTransactionId:17};fireEvent.change(screen.getByLabelText("ประเภทหลักฐาน"),{target:{value:"points"}});expect(state.query).toHaveBeenLastCalledWith(expect.anything(),expect.objectContaining({enabled:false}));
 });
});

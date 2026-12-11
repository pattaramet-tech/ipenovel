// @vitest-environment jsdom
import React,{createElement} from "react";
import {render,cleanup,screen,fireEvent} from "@testing-library/react";
import {beforeEach,afterEach,it,describe,expect,vi} from "vitest";
const periodState=vi.hoisted(()=>({open:false,digest:"a".repeat(64),bulk:vi.fn(),page:vi.fn()}));
const resolutionState=vi.hoisted(()=>({rows:null as any[]|null,scopeExceeded:false,refresh:vi.fn()}));
const state=vi.hoisted(()=>({role:"admin",id:9,enabled:false,active:false as boolean|string,stale:false,payoutDay:true,blockers:[] as string[],queueState:"ready",historyState:"ready",mineState:"ready",review:vi.fn(),approve:vi.fn(),cancel:vi.fn(),record:vi.fn(),preview:vi.fn(),mine:vi.fn()}));
vi.mock("@/_core/hooks/useAuth",()=>({useAuth:()=>({user:{id:state.id,role:state.role},loading:false})}));
vi.mock("./AdminAuthorProfilePanel",()=>({default:({userId,close}:any)=>React.createElement("div",null,React.createElement("p",null,"Fixture bank profile #"+userId),React.createElement("button",{onClick:close},"ปิดข้อมูล"))}));
vi.mock("./AdminAuthorRefundAudit",()=>({default:({initialKind}:any)=>React.createElement("p",null,"Fixture refund "+initialKind)}));
vi.mock("@/components/AdminLayout",()=>({default:({children}:any)=>children}));
vi.mock("wouter",()=>({Link:({href,children}:any)=>React.createElement("a",{href},children)}));
vi.mock("@/lib/trpc",()=>({trpc:{
  useUtils:()=>({authorPayout:{queue:{invalidate:vi.fn()},center:{invalidate:vi.fn()}}}),
  authorRegistration:{
    settlementPeriodPage:{useQuery:(input:any)=>{periodState.page(input);const periodStart=input.periodStart??"2026-11-16";const canClose=!periodState.open&&periodStart!=="2026-12-01";return {data:{periodStart,periodEnd:"2026-12-01",currentPeriod:"2026-12-01",previousPeriod:"2026-11-16",canClose,schedule:{nextPayoutDate:"2026-12-16"},nextCursor:input.afterId?null:22,rows:input.afterId?[]:[{userId:21,name:"Ready Author",penName:null,status:"ready",settlementId:null,grossSatang:"10000",netSatang:"10000",amountSatang:"5000",saleCount:1,reversalCount:0,adjustmentCount:0,unresolvedAttributionCount:0,blockers:[],expectedDigest:periodState.digest},{userId:22,name:"Held Author",penName:null,status:"held",settlementId:null,grossSatang:"0",netSatang:"0",amountSatang:null,saleCount:null,reversalCount:null,adjustmentCount:null,unresolvedAttributionCount:null,blockers:["SETTLEMENT_BATCH_LIMIT"],expectedDigest:null}]},isFetching:false,isError:false,refetch:vi.fn()}}},
    settlementBulkClose:{useMutation:()=>({mutate:periodState.bulk,isPending:false})}
  },
  authorPayout:{
    center:{useQuery:()=>({data:{scopeExceeded:resolutionState.scopeExceeded,limit:100,policyEnabled:state.enabled,schedule:{nextPayoutDate:"2026-12-16"},summary:{eligibleCount:1,totals:{accumulated:"10000",eligible:"10000",carryForward:"0",held:"0",negative:"0"}},rows:resolutionState.rows??(state.queueState==="empty"?[]:[{userId:21,name:"Fixture Author",penName:null,amountSatang:"10000",unpaidCount:2,status:"eligible",blockers:[],activeStatus:null}])},isFetching:state.queueState==="loading",isError:state.queueState==="error",refetch:resolutionState.refresh})},
    queue:{useQuery:()=>({data:{rows:state.queueState==="empty"?[]:[{userId:21,name:"Fixture Author",penName:null,amountSatang:"10000",unpaidCount:2}],nextCursor:null},isFetching:state.queueState==="loading",isError:state.queueState==="error",refetch:resolutionState.refresh})},
    preview:{useQuery:(input:any)=>{state.preview(input);return {data:{amountSatang:"10000",receipts:[{id:1,periodStart:"2026-11-01",amount:"15000"},{id:2,periodStart:"2026-11-16",amount:"-5000"}],policyEnabled:state.enabled,eligibility:{status:state.blockers.includes("BELOW_MINIMUM_PAYOUT")?"CARRY_FORWARD":state.payoutDay?"READY_FOR_APPROVAL":"WAITING_PAYOUT_DAY",minimumSatang:"10000",nextPayoutDate:"2026-12-16",isPayoutDay:state.payoutDay,businessDate:"2026-12-15"},bank:{bankName:"Test Bank",last4:"5678",revision:2},blockers:state.blockers,digest:"a".repeat(64),active:state.active?{id:3,status:state.active==="reviewed"?"reviewed":"approved",digest:(state.stale?"b":"a").repeat(64),amountSatang:"10000"}:null},isError:false,isFetching:false,refetch:vi.fn()}}},
    history:{useQuery:()=>({data:{rows:[],nextCursor:null},isError:state.historyState==="error",isFetching:state.historyState==="loading",refetch:vi.fn()})},
    review:{useMutation:()=>({mutate:state.review,isPending:false})},approve:{useMutation:()=>({mutate:state.approve,isPending:false})},cancel:{useMutation:()=>({mutate:state.cancel,isPending:false})},record:{useMutation:()=>({mutate:state.record,isPending:false})},
    mine:{useQuery:(input:any)=>{state.mine(input);return {data:{accountId:21,rows:state.mineState==="empty"?[]:[{id:3,status:"recorded",amountSatang:"10000",settlementCount:2,createdAt:new Date("2026-12-01"),paidAt:new Date("2026-12-08")}],nextCursor:null},isError:state.mineState==="error",isFetching:state.mineState==="loading"}}}
  }
}}));
import AdminAuthorPayoutPage from "./AdminAuthorPayoutPage";
import AuthorPayoutHistory from "./AuthorPayoutHistory";
import {resolvePayoutRow} from "@shared/authorPayoutResolution";
const button=(name:string)=>screen.getByRole("button",{name}) as HTMLButtonElement;
function open(){render(createElement(AdminAuthorPayoutPage));fireEvent.click(button("ตรวจรายละเอียด"));}
describe("payout UI guards",()=>{
  beforeEach(()=>{resolutionState.rows=null;resolutionState.scopeExceeded=false;resolutionState.refresh.mockClear();vi.stubGlobal("React",React);vi.stubGlobal("confirm",()=>true);Object.assign(state,{role:"admin",id:9,enabled:false,active:false as boolean|string,stale:false,payoutDay:true,blockers:[],queueState:"ready",historyState:"ready",mineState:"ready"});for(const f of [state.preview,state.review,state.approve,state.record,state.cancel,state.mine])f.mockClear();});
  afterEach(()=>{cleanup();vi.unstubAllGlobals();});
  it("requires review acknowledgement bound to exact account and digest, shows signed receipts",()=>{
    open();expect(button("บันทึกผลตรวจสอบ").disabled).toBe(true);
    expect(screen.getByText(/Test Bank •••• 5678/)).toBeTruthy();
    expect(screen.getByText(/−฿50.00/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox"));fireEvent.click(button("บันทึกผลตรวจสอบ"));
    expect(state.review).toHaveBeenCalledWith({expectedAccountId:9,userId:21,expectedDigest:"a".repeat(64),confirmed:true,acknowledgeProspective:true,acknowledgeExternalReview:true,bankVerified:true});
  });
  it("blocks review with reconciliation problems and never records when policy disabled or snapshot stale",()=>{
    state.blockers=["UNCLOSED_REVERSALS"];open();
    fireEvent.click(screen.getByRole("checkbox"));expect(button("บันทึกผลตรวจสอบ").disabled).toBe(true);
    cleanup();state.blockers=[];state.active=true;open();
    fireEvent.change(screen.getByLabelText("รหัสอ้างอิงรายการโอน"),{target:{value:"FIXTURE-123"}});
    fireEvent.change(screen.getByLabelText(/เวลาที่โอนจริง/),{target:{value:"2026-12-08T12:00:00+07:00"}});
    fireEvent.change(screen.getByLabelText("ยอดโอนตามหลักฐาน (บาท)"),{target:{value:"100.00"}});
    expect(button("บันทึกการโอนที่เกิดขึ้นแล้ว").disabled).toBe(true);
    expect(state.record).not.toHaveBeenCalled();
    cleanup();state.enabled=true;state.stale=true;open();
    expect(button("บันทึกการโอนที่เกิดขึ้นแล้ว").disabled).toBe(true);
  });
  it("shows minimum carry forward and disables review",()=>{
    state.blockers=["BELOW_MINIMUM_PAYOUT"];open();
    expect(screen.getByText(/สะสมยอดไปงวดถัดไป/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(button("บันทึกผลตรวจสอบ").disabled).toBe(true);
  });
  it("shows next payout day and disables new approval outside schedule",()=>{
    state.enabled=true;state.active="reviewed";state.payoutDay=false;open();
    expect(screen.getByText(/รอรอบจ่าย/)).toBeTruthy();
    expect(button("อนุมัติรายการ").disabled).toBe(true);
    expect(state.approve).not.toHaveBeenCalled();
  });
  it("rejects wrong amount and binds the exact reviewed amount when recording a fixture",()=>{
    state.enabled=true;state.active=true;open();
    fireEvent.change(screen.getByLabelText("รหัสอ้างอิงรายการโอน"),{target:{value:"FIXTURE-123"}});
    fireEvent.change(screen.getByLabelText(/เวลาที่โอนจริง/),{target:{value:"2026-12-08T12:00:00+07:00"}});
    fireEvent.change(screen.getByLabelText("ยอดโอนตามหลักฐาน (บาท)"),{target:{value:"100.01"}});
    expect(button("บันทึกการโอนที่เกิดขึ้นแล้ว").disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("ยอดโอนตามหลักฐาน (บาท)"),{target:{value:"100.00"}});
    fireEvent.click(button("บันทึกการโอนที่เกิดขึ้นแล้ว"));
    expect(state.record).toHaveBeenCalledWith(expect.objectContaining({expectedAccountId:9,userId:21,reviewId:3,amountSatang:"10000",attestExternalTransfer:true}));
  });
  it.each([["empty","ไม่มีนักเขียนในคิวตรวจสอบยอดจ่าย"],["loading","กำลังโหลด..."],["error","โหลดรายการไม่สำเร็จ"]])("renders admin queue %s state", (mode,label)=>{
    state.queueState=mode;render(createElement(AdminAuthorPayoutPage));expect(screen.getByText(label,{exact:false})).toBeTruthy();expect(screen.queryByRole("button",{name:"ตรวจรายละเอียด"})).toBeNull();expect(state.review).not.toHaveBeenCalled();
  });
  it.each([["ready","ยังไม่มีประวัติการตรวจสอบยอดจ่าย"],["loading","กำลังโหลดประวัติ..."],["error","โหลดประวัติไม่สำเร็จ"]])("renders admin history %s state", (mode,label)=>{
    state.historyState=mode;open();expect(screen.getByText(label)).toBeTruthy();expect(state.record).not.toHaveBeenCalled();
  });
  it.each([["empty","ยังไม่มีรายการตรวจสอบการจ่าย"],["loading","กำลังโหลดสถานะ..."],["error","โหลดสถานะไม่สำเร็จ"]])("renders author history %s state", (mode,label)=>{
    state.mineState=mode;render(createElement(AuthorPayoutHistory,{accountId:21}));expect(screen.getByText(label,{exact:false})).toBeTruthy();expect(screen.queryByText("บันทึกการโอนภายนอกแล้ว")).toBeNull();
  });
  it("filters dashboard without altering global totals",()=>{
    render(createElement(AdminAuthorPayoutPage));
    expect(screen.getByText("ยอดเข้าเกณฑ์รอบจ่าย")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("ค้นหานักเขียน"),{target:{value:"not-found"}});
    expect(screen.queryByRole("button",{name:"ตรวจรายละเอียด"})).toBeNull();
    expect(screen.getByText("ยอดเข้าเกณฑ์รอบจ่าย")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("ค้นหานักเขียน"),{target:{value:"21"}});
    expect(button("ตรวจรายละเอียด")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("สถานะ"),{target:{value:"held"}});
    expect(screen.queryByRole("button",{name:"ตรวจรายละเอียด"})).toBeNull();
  });
  it("does not show admin tools to authors or render mismatched author history",()=>{
    state.role="author";render(createElement(AdminAuthorPayoutPage));expect(screen.queryByText("ตรวจสอบยอดจ่ายนักเขียน")).toBeNull();expect(state.preview).not.toHaveBeenCalled();
    const view=render(createElement(AuthorPayoutHistory,{accountId:21}));
    expect(screen.getByText("บันทึกการโอนภายนอกแล้ว")).toBeTruthy();
    view.rerender(createElement(AuthorPayoutHistory,{accountId:22}));
    expect(screen.queryByText("บันทึกการโอนภายนอกแล้ว")).toBeNull();
  });
  it("AUTHOR-14B selects only ready rows and binds batch confirmation to period and exact digests",()=>{
    Object.assign(periodState,{open:false,digest:"a".repeat(64)});periodState.bulk.mockClear();
    const view=render(createElement(AdminAuthorPayoutPage));
    fireEvent.click(button("จัดการรอบปิดงวด"));
    expect(button("ยืนยันปิดงวดที่เลือก").disabled).toBe(true);
    expect((screen.getByLabelText("เลือกนักเขียน 22") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(button("เลือกพร้อมปิดในหน้านี้"));
    const ack=screen.getByRole("checkbox",{name:/ตรวจ Preview ล่าสุด/});
    fireEvent.click(ack);expect(button("ยืนยันปิดงวดที่เลือก").disabled).toBe(false);
    periodState.digest="b".repeat(64);view.rerender(createElement(AdminAuthorPayoutPage));
    expect(button("ยืนยันปิดงวดที่เลือก").disabled).toBe(true);
    fireEvent.click(button("เลือกพร้อมปิดในหน้านี้"));
    fireEvent.click(screen.getByRole("checkbox",{name:/ตรวจ Preview ล่าสุด/}));
    fireEvent.click(button("ยืนยันปิดงวดที่เลือก"));
    expect(periodState.bulk).toHaveBeenCalledWith({expectedAccountId:9,periodStart:"2026-11-16",items:[{userId:21,expectedDigest:"b".repeat(64)}],confirmed:true,acknowledgeProspective:true,acknowledgeUnattributed:true});
    fireEvent.click(button("ถัดไป"));
    expect(periodState.page).toHaveBeenLastCalledWith(expect.objectContaining({afterId:22}));
    expect(button("ยืนยันปิดงวดที่เลือก").disabled).toBe(true);
    fireEvent.click(button("รอบปัจจุบัน"));
    expect(button("เลือกพร้อมปิดในหน้านี้").disabled).toBe(true);
    expect(button("ยืนยันปิดงวดที่เลือก").disabled).toBe(true);
  });
  it("AUTHOR-14C filters secondary reasons without changing signed summary and opens existing workflows",()=>{
    const mk=(userId:number,amountSatang:string,blockers:string[],eligibility:string,count=0)=>resolvePayoutRow({userId,name:"Author "+userId,penName:null,amountSatang,unpaidCount:1,status:"held",blockers,activeStatus:null},eligibility,count);
    resolutionState.rows=[mk(21,"20000",["BANK_NOT_CONFIGURED","UNRECONCILED_POINTS_REFUND"],"RECONCILIATION_REQUIRED",1),mk(22,"9999",["BELOW_MINIMUM_PAYOUT"],"CARRY_FORWARD"),mk(23,"-5000",["NON_POSITIVE_BALANCE"],"NON_POSITIVE_BALANCE")];
    render(createElement(AdminAuthorPayoutPage));fireEvent.click(button("จัดการยอดพักจ่าย"));
    expect(screen.getByText("฿249.99")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("สาเหตุพักจ่าย"),{target:{value:"BANK_NOT_CONFIGURED"}});
    expect(screen.getByText("#21 Author 21")).toBeTruthy();expect(screen.queryByText("#22 Author 22")).toBeNull();
    expect(screen.getByText("฿249.99")).toBeTruthy();
    fireEvent.click(button("ตรวจข้อมูลนักเขียน"));expect(screen.getByText("Fixture bank profile #21")).toBeTruthy();
    fireEvent.click(button("ปิดข้อมูล"));expect(resolutionState.refresh).toHaveBeenCalled();
    fireEvent.click(button("ตรวจหลักฐานคืนเงิน"));expect(screen.getByText("Fixture refund points")).toBeTruthy();
    expect(screen.getByText(/กำลังตรวจสอบสาเหตุของนักเขียน #21/)).toBeTruthy();
    fireEvent.click(button("กลับไปตรวจสถานะล่าสุด"));expect(screen.getByText("จัดการยอดพักจ่ายนักเขียน")).toBeTruthy();
    expect(state.record).not.toHaveBeenCalled();expect(state.approve).not.toHaveBeenCalled();
  });
  it("AUTHOR-14C paginates, searches, sorts, and fails closed on incomplete scope",()=>{
    const mk=(userId:number)=>resolvePayoutRow({userId,name:"Author "+userId,penName:null,amountSatang:String(userId*100),status:"held",unpaidCount:1,blockers:["BELOW_MINIMUM_PAYOUT"],activeStatus:null},"CARRY_FORWARD",0);
    resolutionState.rows=Array.from({length:21},(_,i)=>mk(i+1));
    const view=render(createElement(AdminAuthorPayoutPage));fireEvent.click(button("จัดการยอดพักจ่าย"));
    expect(screen.queryByText("#1 Author 1")).toBeNull();
    fireEvent.click(button("ถัดไป"));expect(screen.getByText("#1 Author 1")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("เรียงลำดับพักจ่าย"),{target:{value:"amount_asc"}});expect(screen.getByText("#1 Author 1")).toBeTruthy();expect(screen.queryByText("#21 Author 21")).toBeNull();
    fireEvent.change(screen.getByLabelText("ค้นหานักเขียนพักจ่าย"),{target:{value:"Author 21"}});expect(screen.getByText("#21 Author 21")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("สถานะพักจ่าย"),{target:{value:"held"}});expect(screen.getByText("ไม่มีรายการตรงตัวกรอง")).toBeTruthy();
    resolutionState.scopeExceeded=true;view.rerender(createElement(AdminAuthorPayoutPage));
    expect(screen.getByText(/นักเขียนเกิน 100 ราย/)).toBeTruthy();expect(screen.queryByText("#21 Author 21")).toBeNull();
    expect(state.record).not.toHaveBeenCalled();
  });
});

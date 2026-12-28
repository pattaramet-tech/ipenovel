// @vitest-environment jsdom
import React,{createElement} from "react";
import {render,cleanup,screen,fireEvent,waitFor} from "@testing-library/react";
import {beforeEach,afterEach,it,describe,expect,vi} from "vitest";
const approvalState=vi.hoisted(()=>({rows:[] as any[],enabled:false,payoutDay:true,scopeExceeded:false,refresh:vi.fn(),review:vi.fn(),approve:vi.fn(),export:vi.fn(),validate:vi.fn()}));
const periodState=vi.hoisted(()=>({open:false,digest:"a".repeat(64),bulk:vi.fn(),page:vi.fn()}));
const resolutionState=vi.hoisted(()=>({rows:null as any[]|null,scopeExceeded:false,refresh:vi.fn()}));
const state=vi.hoisted(()=>({role:"admin",id:9,enabled:false,active:false as boolean|string,stale:false,payoutDay:true,blockers:[] as string[],queueState:"ready",historyState:"ready",mineState:"ready",review:vi.fn(),approve:vi.fn(),cancel:vi.fn(),record:vi.fn(),preview:vi.fn(),mine:vi.fn()}));
vi.mock("@/_core/hooks/useAuth",()=>({useAuth:()=>({user:{id:state.id,role:state.role},loading:false})}));
vi.mock("./AdminAuthorProfilePanel",()=>({default:({userId,close}:any)=>React.createElement("div",null,React.createElement("p",null,"Fixture bank profile #"+userId),React.createElement("button",{onClick:close},"ปิดข้อมูล"))}));
vi.mock("./AdminAuthorRefundAudit",()=>({default:({initialKind}:any)=>React.createElement("p",null,"Fixture refund "+initialKind)}));
vi.mock("@/components/AdminLayout",()=>({default:({children}:any)=>children}));
vi.mock("wouter",()=>({Link:({href,children}:any)=>React.createElement("a",{href},children)}));
vi.mock("@/lib/trpc",()=>({trpc:{
  useUtils:()=>({client:{authorPayout:{bulkReview:{mutate:approvalState.review},bulkApprove:{mutate:approvalState.approve},exportTransfer:{mutate:approvalState.export},validateExport:{query:approvalState.validate}}},authorPayout:{queue:{invalidate:vi.fn()},center:{invalidate:vi.fn()},preview:{invalidate:vi.fn()},history:{invalidate:vi.fn()}}}),
  authorRegistration:{
    settlementPeriodPage:{useQuery:(input:any)=>{periodState.page(input);const periodStart=input.periodStart??"2026-11-16";const canClose=!periodState.open&&periodStart!=="2026-12-01";return {data:{periodStart,periodEnd:"2026-12-01",currentPeriod:"2026-12-01",previousPeriod:"2026-11-16",canClose,schedule:{nextPayoutDate:"2026-12-16"},nextCursor:input.afterId?null:22,rows:input.afterId?[]:[{userId:21,name:"Ready Author",penName:null,status:"ready",settlementId:null,grossSatang:"10000",couponSatang:"0",pointsSatang:"500",netSatang:"9500",amountSatang:"5000",saleCount:1,reversalCount:0,adjustmentCount:0,unresolvedAttributionCount:0,blockers:[],expectedDigest:periodState.digest},{userId:22,name:"Held Author",penName:null,status:"held",settlementId:null,grossSatang:"0",netSatang:"0",amountSatang:null,saleCount:null,reversalCount:null,adjustmentCount:null,unresolvedAttributionCount:null,blockers:["SETTLEMENT_BATCH_LIMIT"],expectedDigest:null}]},isFetching:false,isError:false,refetch:vi.fn()}}},
    settlementBulkClose:{useMutation:()=>({mutate:periodState.bulk,isPending:false})}
  },
  authorPayout:{
    approvalQueue:{useQuery:()=>({data:{scopeExceeded:approvalState.scopeExceeded,limit:100,policyEnabled:approvalState.enabled,schedule:{businessDate:"2026-12-16",nextPayoutDate:"2026-12-16",isPayoutDay:approvalState.payoutDay},rows:approvalState.rows},isFetching:false,isError:false,refetch:approvalState.refresh})},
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
  beforeEach(()=>{Object.assign(approvalState,{rows:[],enabled:false,payoutDay:true,scopeExceeded:false});for(const f of [approvalState.review,approvalState.approve,approvalState.export,approvalState.validate,approvalState.refresh])f.mockReset();resolutionState.rows=null;resolutionState.scopeExceeded=false;resolutionState.refresh.mockClear();vi.stubGlobal("React",React);vi.stubGlobal("confirm",()=>true);Object.assign(state,{role:"admin",id:9,enabled:false,active:false as boolean|string,stale:false,payoutDay:true,blockers:[],queueState:"ready",historyState:"ready",mineState:"ready"});for(const f of [state.preview,state.review,state.approve,state.record,state.cancel,state.mine])f.mockClear();});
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
    fireEvent.change(screen.getByLabelText(/เวลาที่โอนจริง/),{target:{value:"2026-12-08T12:00"}});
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
    fireEvent.change(screen.getByLabelText(/เวลาที่โอนจริง/),{target:{value:"2026-12-08T12:00"}});
    fireEvent.change(screen.getByLabelText("ยอดโอนตามหลักฐาน (บาท)"),{target:{value:"100.01"}});
    expect(button("บันทึกการโอนที่เกิดขึ้นแล้ว").disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("ยอดโอนตามหลักฐาน (บาท)"),{target:{value:"100.00"}});
    fireEvent.click(button("บันทึกการโอนที่เกิดขึ้นแล้ว"));
    expect(state.record).toHaveBeenCalledWith(expect.objectContaining({expectedAccountId:9,userId:21,reviewId:3,paidAt:"2026-12-08T12:00:00+07:00",amountSatang:"10000",attestExternalTransfer:true}));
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
    for (const label of ["ยอดขายก่อนส่วนลด", "คูปอง", "ส่วนลดจากแต้ม", "ลูกค้าชำระสุทธิ", "ส่วนแบ่งนักเขียนสุทธิ"]) expect(screen.getByRole("columnheader", { name: label })).toBeTruthy();
    const periodGuide = screen.getByRole("note", { name: "วิธีอ่านยอดปิดงวด" }).textContent;
    expect(periodGuide).toContain("ลูกค้าชำระ ฿95 นักเขียนได้ ฿50");
    expect(periodGuide).toContain("ยอดสะสมต่ำกว่า 100 บาทยกไปงวดถัดไป");
    const readyRow = screen.getByText(/Ready Author/).closest("tr")!;
    const cells = Array.from(readyRow.querySelectorAll("td")).map(td => td.textContent);
    expect(cells.slice(2, 7).map(value => value?.replace(/[^\d.]/g, ""))).toEqual(["50.00", "100.00", "0.00", "5.00", "95.00"]);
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
  const approvalRow=(userId:number,approvalStatus:"review"|"reviewed"|"approved"|"exported"|"held",amountSatang="10000")=>({userId,name:"Author "+userId,penName:null,amountSatang,status:"eligible",unpaidCount:1,blockers:[],activeStatus:approvalStatus==="review"?null:approvalStatus==="reviewed"?"reviewed":"approved",approvalStatus,expectedDigest:"a".repeat(64),reviewId:approvalStatus==="review"?null:userId+100,bankName:"Fixture Bank",bankLast4:"5678",bankRevision:1,exported:approvalStatus==="exported"});
  function openApproval(){render(createElement(AdminAuthorPayoutPage));fireEvent.click(button("จัดการอนุมัติและส่งออก"));}
  it("AUTHOR-14D disables approval/export when policy disabled or not payout day and binds selection to current page",()=>{
    approvalState.rows=Array.from({length:12},(_,i)=>approvalRow(i+1,"reviewed"));
    approvalState.rows.push(approvalRow(21,"approved"),approvalRow(22,"exported"));
    openApproval();
    fireEvent.click(screen.getByLabelText("เลือกทั้งหมดในหน้านี้"));
    expect(screen.getByText(/เลือก 10 ราย · ฿1,000.00/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/ตรวจยอดและบัญชีของรายการที่เลือกแล้ว/));
    expect(button("อนุมัติที่เลือก").disabled).toBe(true);
    fireEvent.click(button("ถัดไป"));expect(screen.getByText(/เลือก 0 ราย/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("สถานะคิวอนุมัติ"),{target:{value:"approved"}});
    fireEvent.click(screen.getByLabelText("เลือกทั้งหมดในหน้านี้"));
    fireEvent.click(screen.getByLabelText(/ยืนยันว่าไม่เคยโอนหรือออกไฟล์ก่อนหน้า/));
    expect(button("ออกไฟล์ที่เลือก").disabled).toBe(true);
    expect(approvalState.approve).not.toHaveBeenCalled();expect(approvalState.export).not.toHaveBeenCalled();
    expect(screen.queryByText("0012345678")).toBeNull();
    fireEvent.change(screen.getByLabelText("สถานะคิวอนุมัติ"),{target:{value:"exported"}});
    expect(screen.queryByRole("button",{name:"ออกไฟล์ที่เลือก"})).toBeNull();
  });
  it("AUTHOR-14D sends only the selected digest-bound batch after acknowledgment and clears selection",async()=>{
    approvalState.enabled=true;approvalState.rows=[approvalRow(21,"reviewed"),approvalRow(22,"reviewed","25000")];
    approvalState.approve.mockResolvedValue({rows:[{},{}],totalSatang:"35000"});
    openApproval();fireEvent.click(screen.getByLabelText("เลือกทั้งหมดในหน้านี้"));
    expect(button("อนุมัติที่เลือก").disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/ตรวจยอดและบัญชีของรายการที่เลือกแล้ว/));
    expect(button("อนุมัติที่เลือก").disabled).toBe(false);
    fireEvent.click(button("อนุมัติที่เลือก"));
    await waitFor(()=>expect(approvalState.approve).toHaveBeenCalledWith({expectedAccountId:9,items:[{userId:22,reviewId:122,expectedDigest:"a".repeat(64)},{userId:21,reviewId:121,expectedDigest:"a".repeat(64)}],confirmed:true}));
    await waitFor(()=>expect(screen.getByText(/อนุมัติ 2 ราย/)).toBeTruthy());
    expect(button("อนุมัติที่เลือก").disabled).toBe(true);
    expect(approvalState.export).not.toHaveBeenCalled();
  });
  it("AUTHOR-14D can review while disabled and refuses export outside Bangkok payout date",async()=>{
    approvalState.rows=[approvalRow(21,"review"),approvalRow(22,"approved")];approvalState.payoutDay=false;
    approvalState.review.mockResolvedValue({rows:[{}],totalSatang:"10000"});
    openApproval();fireEvent.change(screen.getByLabelText("สถานะคิวอนุมัติ"),{target:{value:"review"}});
    fireEvent.click(screen.getByLabelText("เลือกทั้งหมดในหน้านี้"));fireEvent.click(screen.getByLabelText(/ตรวจบัญชีและหลักฐานของทุกรายการแล้ว/));
    expect(button("บันทึกผลตรวจสอบที่เลือก").disabled).toBe(false);
    fireEvent.click(button("บันทึกผลตรวจสอบที่เลือก"));
    await waitFor(()=>expect(approvalState.review).toHaveBeenCalledWith({expectedAccountId:9,items:[{userId:21,expectedDigest:"a".repeat(64)}],confirmed:true,acknowledgeProspective:true,acknowledgeExternalReview:true,bankVerified:true}));
    expect(approvalState.approve).not.toHaveBeenCalled();
    cleanup();approvalState.enabled=true;openApproval();fireEvent.change(screen.getByLabelText("สถานะคิวอนุมัติ"),{target:{value:"approved"}});
    fireEvent.click(screen.getByLabelText("เลือกทั้งหมดในหน้านี้"));fireEvent.click(screen.getByLabelText(/ยืนยันว่าไม่เคยโอนหรือออกไฟล์ก่อนหน้า/));
    expect(button("ออกไฟล์ที่เลือก").disabled).toBe(true);
  });
  it("AUTHOR-14D validates an issued batch without revealing file data or retrying an export",async()=>{
    approvalState.enabled=true;approvalState.rows=[approvalRow(21,"exported")];
    const id="c612061c-78dd-4dac-9d31-05fe1d4a0980";
    approvalState.validate.mockResolvedValue({valid:false,reason:"PAYOUT_EXPORT_STALE",count:1,exportId:id});
    openApproval();fireEvent.change(screen.getByLabelText("Export ID"),{target:{value:id}});
    fireEvent.click(button("ตรวจความถูกต้องของชุดไฟล์"));
    await waitFor(()=>expect(approvalState.validate).toHaveBeenCalledWith({expectedAccountId:9,exportId:id}));
    await waitFor(()=>expect(screen.getByText(/รายการในไฟล์เปลี่ยนแปลงหรือไม่ครบ/)).toBeTruthy());
    expect(approvalState.export).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Export ID"),{target:{value:""}});
    expect(screen.queryByText(/รายการในไฟล์เปลี่ยนแปลงหรือไม่ครบ/)).toBeNull();
  });
  it("AUTHOR-14E shows exact review/approval/export queues and only approved records in transfer step",()=>{
    resolutionState.rows=[
      {userId:21,name:"Transfer Ready",penName:null,status:"eligible",amountSatang:"10000",unpaidCount:1,blockers:[],activeStatus:"approved"},
      {userId:22,name:"Still Reviewed",penName:null,status:"eligible",amountSatang:"25000",unpaidCount:2,blockers:[],activeStatus:"reviewed"}
    ];
    render(createElement(AdminAuthorPayoutPage));
    fireEvent.click(button("2. ตรวจสอบ"));
    expect((screen.getByLabelText("สถานะคิวอนุมัติ") as HTMLSelectElement).value).toBe("review");
    fireEvent.click(button("จัดการอนุมัติและส่งออก"));
    expect((screen.getByLabelText("สถานะคิวอนุมัติ") as HTMLSelectElement).value).toBe("reviewed");
    fireEvent.click(button("4. ส่งออกไฟล์"));
    expect((screen.getByLabelText("สถานะคิวอนุมัติ") as HTMLSelectElement).value).toBe("approved");
    fireEvent.click(button("5. บันทึกผลโอน"));
    expect(screen.getByText("รายการอนุมัติที่รอบันทึกผลโอน")).toBeTruthy();
    expect(screen.getByText("#21 Transfer Ready")).toBeTruthy();
    expect(screen.queryByText("#22 Still Reviewed")).toBeNull();
    expect(state.record).not.toHaveBeenCalled();
  });
  it.skipIf(process.env.PAYOUT_VISUAL_QA!=="1")("AUTHOR-14E Chromium responsive layout keeps scrolling inside payout tables",async()=>{
    const {chromium}=await import("@playwright/test");
    const fs=await import("node:fs/promises");
    const path=await import("node:path");
    const assets=process.env.PAYOUT_QA_ASSETS || path.join(process.cwd(),"dist","public","assets");
    const cssFile=(await fs.readdir(assets)).find(file=>/^index-.*\.css$/.test(file));
    expect(cssFile).toBeDefined();
    const css=await fs.readFile(path.join(assets,cssFile!),"utf8");
    approvalState.rows=Array.from({length:3},(_,i)=>approvalRow(i+21,"reviewed"));
    const browser=await chromium.launch({headless:true,channel:process.env.PAYOUT_QA_CHANNEL || undefined});
    try{
      const page=await browser.newPage({offline:true});
      for(const view of ["center","periods","approval"] as const){
        cleanup();render(createElement(AdminAuthorPayoutPage));
        if(view==="periods")fireEvent.click(button("จัดการรอบปิดงวด"));
        if(view==="approval")fireEvent.click(button("จัดการอนุมัติและส่งออก"));
        const html=document.body.innerHTML;
        for(const width of [320,390,768,1440]){
          await page.setViewportSize({width,height:900});
          await page.setContent('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>'+css+'</style></head><body>'+html+'</body></html>');
          const m=await page.evaluate(()=>({outer:document.documentElement.scrollWidth,regions:Array.from(document.querySelectorAll('[role="region"]')).map(x=>({client:x.clientWidth,scroll:x.scrollWidth}))}));
          expect(m.outer,view+" width="+width).toBeLessThanOrEqual(width+1);
          expect(m.regions.length,view+" missing region").toBeGreaterThan(0);
          if(width<=390)expect(m.regions.some(r=>r.scroll>r.client),view+" width="+width+" table should scroll").toBe(true);
        }
      }
    }finally{await browser.close()}
  });
});

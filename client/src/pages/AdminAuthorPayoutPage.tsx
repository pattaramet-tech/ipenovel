import {useState} from "react";
import {Link} from "wouter";
import AdminLayout from "@/components/AdminLayout";
import {useAuth} from "@/_core/hooks/useAuth";
import {trpc} from "@/lib/trpc";
import {Button} from "@/components/ui/button";
import {Card} from "@/components/ui/card";
import {formatAuthorMoney} from "./authorMoney";
import AdminAuthorOpeningBalance from "./AdminAuthorOpeningBalance";
import AdminAuthorRefundAudit from "./AdminAuthorRefundAudit";
import AdminAuthorAdjustment from "./AdminAuthorAdjustment";
import AdminPayoutCenter from "./AdminPayoutCenter";
import AdminPayoutPeriods from "./AdminPayoutPeriods";
import AdminPayoutResolution from "./AdminPayoutResolution";
import AdminPayoutApproval from "./AdminPayoutApproval";
import {type ApprovalStatus} from "@shared/authorPayoutApproval";
import {toBangkokIso} from "./payoutThaiDateTime";
import {type ResolutionAction,type ResolutionReason,resolutionReasonInfo} from "@shared/authorPayoutResolution";
import {bahtInputToSatang} from "@shared/authorPayoutDomain";
const options={gcTime:0,staleTime:0,retry:false,refetchOnMount:"always" as const};
const labels={reviewed:"ตรวจสอบแล้ว",approved:"อนุมัติบันทึก",recorded:"บันทึกการโอนภายนอกแล้ว",cancelled:"ยกเลิก"};
const blockers:Record<string,string>={BELOW_MINIMUM_PAYOUT:"ยอดต่ำกว่า 100 บาท สะสมไปงวดถัดไป",PAYOUT_BATCH_LIMIT:"จำนวนใบปิดงวดเกินขอบเขต",NON_POSITIVE_BALANCE:"ยอดรวมไม่เป็นบวก",AMOUNT_OUT_OF_RANGE:"ยอดเกินขอบเขตที่รองรับ",UNKNOWN_COVERAGE:"ขอบเขตข้อมูลไม่รองรับ",UNCLOSED_ADJUSTMENTS:"มีรายการปรับยอดที่ยังไม่ปิดงวด",UNCLOSED_REVERSALS:"มีรายการกลับยอดที่ยังไม่ปิดงวด",UNRECONCILED_WALLET_REFUND:"มี Wallet Refund ยังไม่กระทบยอด",UNRECONCILED_POINTS_REFUND:"มี Points Refund ยังไม่กระทบยอด",BANK_NOT_CONFIGURED:"ยังไม่มีบัญชีรับเงิน",BANK_UNAVAILABLE:"ตรวจบัญชีรับเงินไม่ได้"};
const eligibilityLabels={NON_POSITIVE_BALANCE:"ยอดรวมไม่เป็นบวก",RECONCILIATION_REQUIRED:"รอกระทบยอด",CARRY_FORWARD:"สะสมยอดไปงวดถัดไป",WAITING_PAYOUT_DAY:"รอรอบจ่าย",READY_FOR_APPROVAL:"เข้าเกณฑ์ตรวจสอบเพื่ออนุมัติ"};
function Detail({accountId,userId}:{accountId:number;userId:number}){
  const utils=trpc.useUtils(),base={expectedAccountId:accountId,userId};
  const q=trpc.authorPayout.preview.useQuery(base,options);
  const [cursor,setCursor]=useState<number|undefined>();
  const h=trpc.authorPayout.history.useQuery({...base,beforeId:cursor},options);
  const [checked,setChecked]=useState<string|null>(null);
  const [reference,setReference]=useState(""),[paidAt,setPaidAt]=useState(""),[amount,setAmount]=useState("");
  const [error,setError]=useState(false);
  const refresh=async()=>{setChecked(null);setReference("");setPaidAt("");setAmount("");setError(false);await Promise.all([q.refetch(),h.refetch(),utils.authorPayout.queue.invalidate(),utils.authorPayout.center.invalidate()]);};
  const fail=()=>{setChecked(null);setError(true);void q.refetch();void h.refetch();};
  const review=trpc.authorPayout.review.useMutation({onSuccess:refresh,onError:fail});
  const approve=trpc.authorPayout.approve.useMutation({onSuccess:refresh,onError:fail});
  const cancel=trpc.authorPayout.cancel.useMutation({onSuccess:refresh,onError:fail});
  const record=trpc.authorPayout.record.useMutation({onSuccess:refresh,onError:fail});
  const data=q.data,active=data?.active;
  const busy=q.isFetching||review.isPending||approve.isPending||cancel.isPending||record.isPending;
  const decision=active?{...base,reviewId:active.id,expectedDigest:active.digest,confirmed:true as const}:null;
  const fresh=!!data&&!data.blockers.length&&(!active||active.digest===data.digest);
  return <Card className="space-y-4 p-4" aria-label="ตรวจสอบยอดนักเขียน">
    <div className="flex flex-wrap justify-between gap-2"><h2 className="font-semibold">ตรวจสอบนักเขียน #{userId}</h2><Button variant="outline" disabled={busy} onClick={()=>void refresh()}>โหลดข้อมูลล่าสุด</Button></div>
    {error&&<p role="alert">ดำเนินการไม่สำเร็จ กรุณาตรวจยอดและหลักฐานล่าสุดก่อนยืนยันอีกครั้ง</p>}
    {q.isError?<p role="alert">โหลดรายละเอียดไม่สำเร็จ</p>:!data||q.isFetching?<p role="status">กำลังตรวจสอบ...</p>:<>
      <p className="text-2xl font-bold break-all">{formatAuthorMoney(data.amountSatang)}</p>
      <p>{data.blockers.includes("PAYOUT_BATCH_LIMIT")?"ยอดบางส่วน (เกินขอบเขต ห้ามอนุมัติ)":"ยอดรวมใบปิดงวดที่ยังไม่บันทึกจ่าย"} {data.receipts.length} ใบ (รวมยอดติดลบ)</p>
      <p role="status">{eligibilityLabels[data.eligibility.status]} · ขั้นต่ำ {formatAuthorMoney(data.eligibility.minimumSatang)} · รอบจ่าย {data.eligibility.nextPayoutDate} (เวลาไทย)</p>
      <p className="text-sm">เฉพาะ Ledger ที่บันทึกแล้ว ไม่รับรองยอดย้อนหลังหรือยอดเงินพร้อมโอน</p>
      {!data.policyEnabled&&<p role="status" className="rounded border p-3">นโยบายการจ่ายยังไม่เปิดใช้งาน — ตรวจสอบได้ แต่ไม่สามารถอนุมัติหรือบันทึกจ่าย</p>}
      <p>{data.bank?data.bank.bankName+" •••• "+data.bank.last4+" (revision "+data.bank.revision+")":"ไม่มีบัญชีที่ตรวจสอบได้"}</p>
      <Link href="/admin/author-registrations" className="underline text-sm">ตรวจข้อมูลบัญชีผ่านหน้าจัดการนักเขียน (มี Audit เมื่อเปิดเลขบัญชี)</Link>
      {data.blockers.map(b=><p role="alert" key={b}>{blockers[b]??resolutionReasonInfo[b as ResolutionReason]?.label??"ข้อมูลหรือเงื่อนไขอื่นยังไม่พร้อม"}</p>)}
      {data.receipts.length>0&&<details><summary>ใบปิดงวดที่ใช้คำนวณ</summary><div className="max-h-60 overflow-auto space-y-1">{data.receipts.map(r=><p key={r.id} className="text-sm">#{r.id} · {r.periodStart} · {formatAuthorMoney(r.amount)}</p>)}</div></details>}
      {!active?<><label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={checked===data.digest} onChange={e=>setChecked(e.target.checked?data.digest:null)}/>ตรวจบัญชีตรง revision นี้แล้ว ตรวจยอดย้อนหลังและรายการคืนเงินภายนอกแล้ว และรับทราบขอบเขต prospective-only</label><Button disabled={busy||!fresh||checked!==data.digest} onClick={()=>{if(window.confirm("บันทึกผลตรวจสอบยอดนี้ (ไม่ใช่อนุมัติการโอน)?"))review.mutate({...base,expectedDigest:data.digest,confirmed:true,acknowledgeProspective:true,acknowledgeExternalReview:true,bankVerified:true});}}>บันทึกผลตรวจสอบ</Button></>:<>
        <p className="font-semibold">รายการ #{active.id} · {labels[active.status]} · {formatAuthorMoney(active.amountSatang)}</p>
        {!fresh&&<p role="alert">ยอดหรือบัญชีเปลี่ยนแปลง ไม่สามารถอนุมัติ/บันทึกจ่ายจากรายการนี้ได้ ต้องกระทบยอดใหม่</p>}
        <div className="flex flex-wrap gap-2">
          {active.status==="reviewed"&&<Button disabled={busy||!fresh||!data.policyEnabled||!data.eligibility.isPayoutDay} onClick={()=>{if(decision&&window.confirm("ยืนยันอนุมัติรายการตรวจสอบนี้? ระบบไม่โอนเงิน"))approve.mutate(decision);}}>อนุมัติรายการ</Button>}
          <Button variant="outline" disabled={busy} onClick={()=>{if(decision&&window.confirm("ยืนยันว่าไม่มีการโอนเงินจริงสำหรับรายการนี้และต้องการยกเลิก?"))cancel.mutate({...decision,attestNoTransfer:true});}}>ยกเลิก (ยังไม่ได้โอน)</Button>
        </div>
        {active.status==="approved"&&<div className="space-y-3 border rounded p-3"><p className="text-sm">บันทึกเฉพาะการโอนที่เสร็จจริงนอกระบบ ไม่ใช่คำสั่งโอน</p><label className="block text-sm">รหัสอ้างอิงรายการโอน<input className="block w-full rounded border bg-background p-2" value={reference} maxLength={100} onChange={e=>setReference(e.target.value)}/></label><label className="block text-sm">วันและเวลาที่โอนจริง (เวลาไทย 24 ชั่วโมง)<input aria-label="วันและเวลาที่โอนจริง (เวลาไทย)" type="datetime-local" step={60} className="block w-full rounded border bg-background p-2" value={paidAt} onChange={e=>setPaidAt(e.target.value)}/></label><label className="block text-sm">ยอดโอนตามหลักฐาน (บาท)<input className="block w-full rounded border bg-background p-2" inputMode="decimal" value={amount} onChange={e=>setAmount(e.target.value)}/></label><Button disabled={busy||!fresh||!data.policyEnabled||bahtInputToSatang(amount)!==active.amountSatang||reference.trim().length<6||!toBangkokIso(paidAt)} onClick={()=>{if(decision&&window.confirm("ยืนยันว่าตรวจหลักฐานการโอนภายนอกเสร็จแล้ว และยอดตรงกัน?"))record.mutate({...decision,externalReference:reference,paidAt:toBangkokIso(paidAt)!,amountSatang:bahtInputToSatang(amount)!,attestExternalTransfer:true});}}>บันทึกการโอนที่เกิดขึ้นแล้ว</Button></div>}
      </>}
    </>}
    <h3 className="font-semibold">ประวัติและ Audit</h3>
    {h.isError?<p role="alert">โหลดประวัติไม่สำเร็จ</p>:h.isFetching?<p role="status">กำลังโหลดประวัติ...</p>:h.data?.rows.length===0?<p className="text-sm text-muted-foreground">ยังไม่มีประวัติการตรวจสอบยอดจ่าย</p>:h.data?.rows.map(r=><div className="rounded border p-3 space-y-1" key={r.id}><p>#{r.id} · {labels[r.status]} · {formatAuthorMoney(r.amountSatang)}</p><p className="text-xs">ตรวจโดย #{r.reviewedBy} · {new Date(r.createdAt).toLocaleString("th-TH",{timeZone:"Asia/Bangkok"})}</p>{r.approvedBy&&<p className="text-xs">อนุมัติโดย #{r.approvedBy}</p>}{r.terminalBy&&<p className="text-xs">สิ้นสุดโดย #{r.terminalBy}</p>}{r.externalReference&&<p className="text-xs break-all">อ้างอิง: {r.externalReference}</p>}{r.paidAt&&<p className="text-xs">โอนภายนอก: {new Date(r.paidAt).toLocaleString("th-TH",{timeZone:"Asia/Bangkok"})}</p>}</div>)}
    <div className="flex gap-2"><Button variant="outline" disabled={!cursor} onClick={()=>setCursor(undefined)}>ล่าสุด</Button><Button variant="outline" disabled={!h.data?.nextCursor} onClick={()=>setCursor(h.data?.nextCursor??undefined)}>รายการเก่า</Button></div>
  </Card>;
}
function Manager({accountId}:{accountId:number}){
  const [view,setView]=useState<"center"|"periods"|"resolution"|"approval">("center");
  const [approvalStep,setApprovalStep]=useState<ApprovalStatus>("reviewed");
  const [recordGuide,setRecordGuide]=useState(false);
  const [opening,setOpening]=useState(false);
  const [refundAudit,setRefundAudit]=useState(false);
  const [refundKind,setRefundKind]=useState<"wallet"|"points">("wallet");
  const [adjustment,setAdjustment]=useState(false);
  const [selected,setSelected]=useState<number|null>(null),[afterId,setAfterId]=useState<number|undefined>();
  const [resolutionTarget,setResolutionTarget]=useState<number|null>(null);
  const [fallback,setFallback]=useState(false);
  const q=trpc.authorPayout.queue.useQuery({expectedAccountId:accountId,afterId},{...options,enabled:fallback&&view==="center"});
  const navigate=(next:typeof view,step?:ApprovalStatus)=>{if(step)setApprovalStep(step);setRecordGuide(false);setView(next);setSelected(null);setOpening(false);setRefundAudit(false);setAdjustment(false);setResolutionTarget(null)};
  const resolve=(action:ResolutionAction,userId:number,reason:ResolutionReason)=>{
    navigate(action==="periods"?"periods":"center");setFallback(false);setResolutionTarget(userId);
    if(action==="detail")setSelected(userId);
    if(action==="refund"){setRefundKind(reason==="UNRECONCILED_POINTS_REFUND"?"points":"wallet");setRefundAudit(true);}
    if(action==="adjustment")setAdjustment(true);
  };
  return <div className="space-y-4">
    <div className="space-y-1"><h1 className="text-2xl font-bold">ศูนย์จ่ายเงินนักเขียน</h1><p className="text-sm text-muted-foreground">ปิดงวด ตรวจยอด อนุมัติ แล้วจึงส่งออกไฟล์เพื่อโอนภายนอกและบันทึกผลจริง ระบบนี้ไม่โอนเงินอัตโนมัติ</p></div>
    <nav className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5" aria-label="ขั้นตอนการจ่ายเงินนักเขียน">
      <Button aria-label="จัดการรอบปิดงวด" variant={view==="periods"?"default":"outline"} className="h-auto min-h-12 whitespace-normal text-left" onClick={()=>navigate("periods")}>1. ปิดงวด</Button>
      <Button variant={view==="approval"&&approvalStep==="review"?"default":"outline"} className="h-auto min-h-12 whitespace-normal" onClick={()=>navigate("approval","review")}>2. ตรวจสอบ</Button>
      <Button aria-label="จัดการอนุมัติและส่งออก" variant={view==="approval"&&approvalStep==="reviewed"?"default":"outline"} className="h-auto min-h-12 whitespace-normal" onClick={()=>navigate("approval","reviewed")}>3. อนุมัติ</Button>
      <Button variant={view==="approval"&&approvalStep==="approved"?"default":"outline"} className="h-auto min-h-12 whitespace-normal" onClick={()=>navigate("approval","approved")}>4. ส่งออกไฟล์</Button>
      <Button variant={view==="center"&&recordGuide?"default":"outline"} className="h-auto min-h-12 whitespace-normal" onClick={()=>{navigate("center");setRecordGuide(true)}}>5. บันทึกผลโอน</Button>
    </nav>
    <div className="flex flex-wrap items-center gap-2 border-b pb-3">
      <Button variant={view==="center"&&!recordGuide?"secondary":"outline"} onClick={()=>navigate("center")}>ภาพรวม</Button>
      <Button aria-label="จัดการยอดพักจ่าย" variant={view==="resolution"?"secondary":"outline"} onClick={()=>navigate("resolution")}>ยอดพักจ่ายและกรณีผิดปกติ</Button>
      {view!=="center"&&<span className="text-xs text-muted-foreground">เลือกขั้นตอนจากแถบด้านบน</span>}
    </div>
    {recordGuide&&selected===null&&<p role="status" className="rounded border p-3 text-sm">เลือกนักเขียนที่มีรายการอนุมัติแล้วจากตาราง แล้วกดตรวจรายละเอียดเพื่อบันทึกผลโอนจริงพร้อมหลักฐาน</p>}
    {resolutionTarget!==null&&<Card className="p-3 space-y-2"><p className="text-sm">กำลังตรวจสอบสาเหตุของนักเขียน #{resolutionTarget} · ตรวจรหัสและหลักฐานก่อนบันทึก</p><Button variant="outline" onClick={()=>navigate("resolution")}>กลับไปตรวจสถานะล่าสุด</Button></Card>}
    {view==="approval"?<AdminPayoutApproval key={accountId+":"+approvalStep} accountId={accountId} initialStatus={approvalStep} onSelect={id=>{navigate("center");setSelected(id);setFallback(false)}}/>:view==="resolution"?<AdminPayoutResolution accountId={accountId} onAction={resolve}/>:view==="periods"?<AdminPayoutPeriods accountId={accountId}/>:<>
      {selected!==null?<><Button variant="outline" onClick={()=>setSelected(null)}>กลับรายการนักเขียน</Button><Detail key={accountId+":"+selected} accountId={accountId} userId={selected}/></>:<>
      <Button variant="outline" onClick={()=>setOpening(v=>!v)}>กระทบยอดย้อนหลัง</Button>
      {opening&&<AdminAuthorOpeningBalance key={accountId} accountId={accountId}/>}
      <Button variant="outline" onClick={()=>{setRefundKind("wallet");setRefundAudit(v=>!v)}}>ตรวจหลักฐานคืนเงิน</Button>
      {refundAudit&&<AdminAuthorRefundAudit key={accountId+":"+refundKind} accountId={accountId} initialKind={refundKind}/>}
      <Button variant="outline" onClick={()=>setAdjustment(v=>!v)}>ปรับยอดตามหลักฐาน</Button>
      {adjustment&&<AdminAuthorAdjustment key={accountId} accountId={accountId}/>}
      {!fallback?<AdminPayoutCenter key={accountId+":"+recordGuide} accountId={accountId} recordOnly={recordGuide} onSelect={setSelected} onFallback={()=>{setSelected(null);setFallback(true)}}/>:<>
        <Button variant="outline" onClick={()=>{setSelected(null);setFallback(false)}}>กลับภาพรวม</Button>
        {q.isError?<p role="alert">โหลดรายการไม่สำเร็จ <Button onClick={()=>void q.refetch()}>ลองใหม่</Button></p>:q.isFetching?<p role="status">กำลังโหลด...</p>:q.data?.rows.length===0?<Card className="p-4">ไม่มีนักเขียนในคิวตรวจสอบยอดจ่าย</Card>:<div className="grid gap-3 sm:grid-cols-2">{q.data?.rows.map(r=><Card className="p-4 min-w-0 space-y-2" key={r.userId}><p className="font-semibold break-words">#{r.userId} {r.penName??r.name??"ไม่มีชื่อ"}</p><p className="break-all">{formatAuthorMoney(r.amountSatang)} · {r.unpaidCount} ใบ</p><Button variant="outline" onClick={()=>setSelected(r.userId)}>ตรวจรายละเอียด</Button></Card>)}</div>}
        <div className="flex gap-2"><Button variant="outline" disabled={!afterId} onClick={()=>{setAfterId(undefined);setSelected(null);}}>หน้าแรก</Button><Button variant="outline" disabled={!q.data?.nextCursor} onClick={()=>{setAfterId(q.data?.nextCursor??undefined);setSelected(null);}}>ถัดไป</Button></div>
      </>}
      </>}
    </>}
  </div>;
}

export default function AdminAuthorPayoutPage(){const {user,loading}=useAuth();return <AdminLayout>{!loading&&user?.role==="admin"?<Manager key={user.id} accountId={user.id}/>:null}</AdminLayout>;}

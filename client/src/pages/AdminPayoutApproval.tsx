import {useEffect,useRef,useState} from "react";
import {trpc} from "@/lib/trpc";
import {Button} from "@/components/ui/button";
import {Card} from "@/components/ui/card";
import {formatAuthorMoney} from "./authorMoney";
import {PAYOUT_ACTION_LIMIT,PAYOUT_ACTION_RECEIPT_LIMIT,APPROVAL_STATUSES,filterApprovalRows,selectedPayoutTotal,type ApprovalRow,type ApprovalStatus,type PayoutExportFormat} from "@shared/authorPayoutApproval";
import {resolutionReasonInfo,type ResolutionReason} from "@shared/authorPayoutResolution";
import AdminAuthorProfilePanel from "./AdminAuthorProfilePanel";
const labels:Record<ApprovalStatus,string>={review:"รอตรวจสอบ",reviewed:"รออนุมัติ",approved:"อนุมัติแล้ว — ยังไม่ออกไฟล์",exported:"ออกไฟล์แล้ว — รอตรวจผลโอน",held:"ไม่พร้อมดำเนินการ"};
const errors:Record<string,string>={
 PAYOUT_POLICY_DISABLED:"นโยบายการจ่ายยังไม่เปิดใช้งาน",PAYOUT_DAY_REQUIRED:"อนุมัติและออกไฟล์ใหม่ได้เฉพาะวันที่ 1 หรือ 16 (เวลาไทย)",
 PAYOUT_PREVIEW_CHANGED:"ยอดเปลี่ยนหลังตรวจสอบ กรุณาโหลดข้อมูลล่าสุด",PAYOUT_REVIEW_STALE:"ยอดหรือบัญชีเปลี่ยนแล้ว ห้ามใช้รายการเดิม",
 REVIEW_CHANGED:"รายการตรวจสอบเปลี่ยนแล้ว",ACTIVE_REVIEW_CHANGED:"รายการตรวจสอบปัจจุบันเปลี่ยนแล้ว",ACTIVE_REVIEW_EXISTS:"มีรายการตรวจสอบเดิมที่ต้องจัดการ",
 PAYOUT_TERMINAL:"รายการสิ้นสุดแล้ว",PAYOUT_APPROVAL_REQUIRED:"รายการยังไม่ได้อนุมัติ",PAYOUT_EXPORT_ALREADY_ISSUED:"รายการนี้เคยออกไฟล์แล้ว ห้ามส่งออกซ้ำ ตรวจหลักฐานการโอนก่อนดำเนินการ",
 PAYOUT_EXPORT_EXPIRED:"ไฟล์หมดอายุรอบจ่าย ห้ามนำไปโอน",PAYOUT_EXPORT_STALE:"รายการในไฟล์เปลี่ยนแปลงหรือไม่ครบ ห้ามนำไปโอน",PAYOUT_EXPORT_NOT_CURRENT:"ไม่พบชุดไฟล์ที่ยังมีผล",PAYOUT_CENTER_LIMIT:"ขอบเขตข้อมูลเกินกำหนด ไม่สามารถรับรองไฟล์",
 PAYOUT_ACTION_RECEIPT_LIMIT:"ใบปิดงวดรวมเกิน 5,000 ใบ กรุณาเลือกจำนวนน้อยลง",
};
function download(file:{fileName:string;mimeType:string;base64:string}){
 const bytes=Uint8Array.from(atob(file.base64),c=>c.charCodeAt(0));
 const url=URL.createObjectURL(new Blob([bytes],{type:file.mimeType}));
 const link=document.createElement("a");link.href=url;link.download=file.fileName;link.rel="noopener";document.body.appendChild(link);
 try{link.click()}finally{link.remove();window.setTimeout(()=>URL.revokeObjectURL(url),0)}
}
type Snapshot={rows:ApprovalRow[];policyEnabled:boolean;schedule:{isPayoutDay:boolean;businessDate:string;nextPayoutDate:string}};
function Queue({accountId,d,refresh,onSelect,report,initialStatus}:{accountId:number;d:Snapshot;refresh:()=>void;onSelect:(id:number)=>void;report:(message:string)=>void;initialStatus:ApprovalStatus}){
 const utils=trpc.useUtils(),[status,setStatus]=useState<ApprovalStatus|"all">(initialStatus),[search,setSearch]=useState(""),[sort,setSort]=useState<"amount_desc"|"amount_asc"|"name">("amount_desc"),[page,setPage]=useState(0);
 const [selected,setSelected]=useState<number[]>([]),[ack,setAck]=useState(false),[format,setFormat]=useState<PayoutExportFormat>("xlsx"),[busy,setBusy]=useState(false),[profile,setProfile]=useState<number|null>(null);
 const [exportId,setExportId]=useState(""),[verification,setVerification]=useState("");
 const active=useRef(true),inFlight=useRef(false),generation=useRef(0);
 useEffect(()=>{active.current=true;const hide=()=>{generation.current++;setAck(false);setVerification("")};window.addEventListener("pagehide",hide);document.addEventListener("visibilitychange",hide);return()=>{active.current=false;generation.current++;window.removeEventListener("pagehide",hide);document.removeEventListener("visibilitychange",hide)}},[]);
 const reset=()=>{setSelected([]);setAck(false);setProfile(null);setVerification("")};
 const change=()=>{reset();setPage(0)};
 const rows=filterApprovalRows(d.rows,search,status,sort),last=Math.max(0,Math.ceil(rows.length/PAYOUT_ACTION_LIMIT)-1),current=Math.min(page,last),visible=rows.slice(current*PAYOUT_ACTION_LIMIT,(current+1)*PAYOUT_ACTION_LIMIT);
 const actionable=status==="review"||status==="reviewed"||status==="approved";
 const allowed=(r:ApprovalRow)=>actionable&&r.approvalStatus===status&&r.expectedDigest!==null&&r.amountSatang!==null&&r.blockers.length===0&&(status==="review"||r.reviewId!==null)&&!r.exported;
 const selectable=visible.filter(allowed);
 const picked=visible.filter(r=>selected.includes(r.userId)&&allowed(r)),total=selectedPayoutTotal(picked),receiptCount=picked.reduce((n,r)=>n+r.unpaidCount,0);
 const ready=actionable&&picked.length>0&&picked.length===selected.length&&receiptCount<=PAYOUT_ACTION_RECEIPT_LIMIT&&total!==null&&ack&&!busy&&!profile&&(status==="review"||d.policyEnabled&&d.schedule.isPayoutDay);
 const toggle=(id:number,checked:boolean)=>{setSelected(prev=>checked?Array.from(new Set([...prev,id])).slice(0,PAYOUT_ACTION_LIMIT):prev.filter(x=>x!==id));setAck(false);setProfile(null)};
 const verify=async()=>{
  if(busy||inFlight.current||!/^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(exportId.trim()))return;
  inFlight.current=true;setBusy(true);setVerification("");
  const attempt=++generation.current;
  try{
   const r=await utils.client.authorPayout.validateExport.query({expectedAccountId:accountId,exportId:exportId.trim().toLowerCase()});
   if(active.current&&generation.current===attempt&&!document.hidden)setVerification(r.valid?"ข้อมูลชุดไฟล์ตรงกับระบบ ณ เวลาตรวจ "+r.count+" ราย · "+formatAuthorMoney(r.totalSatang)+" · "+r.businessDate+" (ไม่ใช่คำสั่งโอน)":errors[r.reason]??"ไม่สามารถรับรองไฟล์ ห้ามนำไปโอน");
  }catch{if(active.current)setVerification("ตรวจไฟล์ไม่ได้ ห้ามนำไปโอน")}finally{inFlight.current=false;if(active.current)setBusy(false)}
 };
 const execute=async()=>{
  if(!ready||inFlight.current||document.hidden)return;
  const kind=status;
  if(!window.confirm(kind==="review"?"ยืนยันตรวจหลักฐานและบัญชีของทุกรายการที่เลือกแล้ว?":kind==="reviewed"?"ยืนยันอนุมัติทุกรายการที่เลือก? ระบบไม่โอนเงินจริง":"ยืนยันว่าไม่มีการโอนหรือไฟล์โอนก่อนหน้า และจะเก็บไฟล์ข้อมูลธนาคารอย่างปลอดภัย? ออกไฟล์ได้ครั้งเดียว"))return;
  inFlight.current=true;setBusy(true);setAck(false);setProfile(null);
  const attempt=++generation.current;
  const items=picked.map(r=>({userId:r.userId,expectedDigest:r.expectedDigest!}));
  const decisions=picked.map(r=>({userId:r.userId,expectedDigest:r.expectedDigest!,reviewId:r.reviewId!}));
  try{
   if(kind==="review"){
    const result=await utils.client.authorPayout.bulkReview.mutate({expectedAccountId:accountId,items,confirmed:true,acknowledgeProspective:true,acknowledgeExternalReview:true,bankVerified:true});
    if(active.current)report("บันทึกผลตรวจสอบ "+result.rows.length+" ราย · "+formatAuthorMoney(result.totalSatang));
   }else if(kind==="reviewed"){
    const result=await utils.client.authorPayout.bulkApprove.mutate({expectedAccountId:accountId,items:decisions,confirmed:true});
    if(active.current)report("อนุมัติ "+result.rows.length+" ราย · "+formatAuthorMoney(result.totalSatang));
   }else if(kind==="approved"){
    // Direct client call: bank file bytes never enter React Query cache or state.
    const result=await utils.client.authorPayout.exportTransfer.mutate({expectedAccountId:accountId,items:decisions,confirmed:true,format,attestNoPriorTransfer:true,acknowledgeSensitiveFile:true});
    if(active.current&&generation.current===attempt&&!document.hidden&&result.actorAdminId===accountId&&result.count===picked.length&&result.totalSatang===total){download(result);report("ออกไฟล์ "+result.count+" ราย · "+formatAuthorMoney(result.totalSatang)+" · ยังไม่บันทึกจ่าย")}
    else if(active.current)report("มีการออกไฟล์แล้ว แต่ยกเลิกการดาวน์โหลดเพื่อความปลอดภัย ตรวจหลักฐานก่อนดำเนินการ ห้ามส่งออกซ้ำ");
   }
  }catch(e){
   if(active.current){const code=(e as {message?:string})?.message??"";report(errors[code]??(kind==="approved"?"ไม่สามารถยืนยันผลการออกไฟล์ได้ ตรวจสถานะล่าสุดและหลักฐานก่อนดำเนินการ ห้ามส่งซ้ำโดยพลการ":"ดำเนินการไม่สำเร็จ ตรวจสถานะและหลักฐานล่าสุดก่อนยืนยันใหม่"))}
  }finally{inFlight.current=false;if(active.current){setBusy(false);reset();refresh()}}
 };
 return <section className="space-y-3 min-w-0" aria-label="อนุมัติและส่งออกยอดจ่าย">
  <div className="flex flex-wrap gap-2 items-center justify-between"><h2 className="font-semibold">อนุมัติและส่งออกยอดจ่าย</h2><Button variant="outline" disabled={busy} onClick={()=>{reset();refresh()}}>โหลดคิวล่าสุด</Button></div>
  <p className="text-sm">รอบจ่าย {d.schedule.nextPayoutDate} (เวลาไทย) · {d.policyEnabled?"เปิดนโยบายบันทึกจ่าย":"ปิดนโยบายบันทึกจ่าย"}</p>
  {!d.policyEnabled&&<p role="status" className="border rounded p-3">ตรวจสอบและเตรียมรายการได้ แต่ไม่สามารถอนุมัติหรือออกไฟล์โอน</p>}
  <p className="text-xs text-muted-foreground">ใช้ยอดใบปิดงวดที่ยังไม่จ่ายเท่านั้น เลือกได้ครั้งละ 10 ราย ไม่เกิน 5,000 ใบปิดงวด ตรวจหลักฐานย้อนหลังและบัญชีแต่ละรายก่อนยืนยัน ไฟล์เป็นรายการประกอบการโอนภายนอก ไม่ใช่การโอนเงินจริง</p>
  <Card className="p-3 space-y-2"><h3 className="font-medium">ตรวจชุดไฟล์ก่อนโอนภายนอก</h3><p className="text-xs">นำ Export ID จากไฟล์มาตรวจใหม่ก่อนใช้ทุกครั้ง ระบบตรวจทั้งชุดตามยอด บัญชี วันจ่าย และสถานะปัจจุบัน ไม่สามารถเพิกถอนไฟล์ที่ดาวน์โหลดไปแล้วได้</p><label className="block text-sm">Export ID<input aria-label="Export ID" className="block w-full rounded border bg-background p-2" value={exportId} maxLength={36} disabled={busy} onChange={e=>{setExportId(e.target.value);setVerification("")}}/></label><Button variant="outline" disabled={busy||exportId.trim().length!==36} onClick={()=>void verify()}>ตรวจความถูกต้องของชุดไฟล์</Button>{verification&&<p role="status" className="text-sm break-words">{verification}</p>}</Card>
  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">{APPROVAL_STATUSES.map(s=>{const group=d.rows.filter(r=>r.approvalStatus===s),amount=selectedPayoutTotal(group);return <Card key={s} className="p-2 min-w-0 space-y-1"><p className="text-xs">{labels[s]}</p><p className="font-semibold break-all">{amount===null?"ยอดไม่ครบ":formatAuthorMoney(amount)}</p><p className="text-xs">{group.length} ราย</p><Button variant="outline" size="sm" className="whitespace-normal h-auto" disabled={busy} onClick={()=>{setStatus(s);change()}}>ดูรายการ</Button></Card>})}</div>
  <div className="grid gap-2 sm:grid-cols-3">
   <label className="text-sm min-w-0">ค้นหานักเขียน<input aria-label="ค้นหาคิวอนุมัติ" className="block w-full rounded border bg-background p-2" value={search} maxLength={100} disabled={busy} onChange={e=>{setSearch(e.target.value);change()}}/></label>
   <label className="text-sm min-w-0">สถานะ<select aria-label="สถานะคิวอนุมัติ" className="block w-full rounded border bg-background p-2" value={status} disabled={busy} onChange={e=>{setStatus(e.target.value as typeof status);change()}}><option value="all">ทั้งหมด</option>{APPROVAL_STATUSES.map(s=><option key={s} value={s}>{labels[s]}</option>)}</select></label>
   <label className="text-sm min-w-0">เรียงลำดับ<select aria-label="เรียงลำดับคิวอนุมัติ" className="block w-full rounded border bg-background p-2" value={sort} disabled={busy} onChange={e=>{setSort(e.target.value as typeof sort);change()}}><option value="amount_desc">ยอดมากไปน้อย</option><option value="amount_asc">ยอดน้อยไปมาก</option><option value="name">ชื่อ</option></select></label>
  </div>
  <p className="text-sm">{rows.length} / {d.rows.length} ราย</p>
  <div className="overflow-x-auto rounded-lg border" role="region" aria-label="ตารางอนุมัติและส่งออก" tabIndex={0}>
   <table className="w-full min-w-[850px] text-sm">
    <thead className="bg-muted/50 text-left"><tr>
     {actionable&&<th className="p-3"><label className="flex items-center gap-2 whitespace-nowrap"><input aria-label="เลือกทั้งหมดในหน้านี้" type="checkbox" checked={selectable.length>0&&selectable.every(r=>selected.includes(r.userId))} disabled={busy||!selectable.length} onChange={e=>{setSelected(e.target.checked?selectable.map(r=>r.userId):[]);setAck(false);setProfile(null)}}/>ทั้งหมด</label></th>}
     <th className="p-3">นักเขียน</th><th className="p-3 text-right">ยอดจ่าย</th><th className="p-3">สถานะ</th><th className="p-3">บัญชีรับเงิน</th><th className="p-3">ดำเนินการ</th>
    </tr></thead>
    <tbody className="divide-y">{visible.map(r=><tr key={r.userId} className="align-top hover:bg-muted/30">
      {actionable&&<td className="p-3"><input aria-label={"เลือกนักเขียน "+r.userId} type="checkbox" checked={selected.includes(r.userId)} disabled={busy||!allowed(r)} onChange={e=>toggle(r.userId,e.target.checked)}/></td>}
      <td className="p-3 font-medium break-words">#{r.userId} {r.penName??r.name??"ไม่มีชื่อ"}</td>
      <td className="p-3 text-right font-semibold tabular-nums whitespace-nowrap">{r.amountSatang===null?"ยอดไม่ครบ":formatAuthorMoney(r.amountSatang)}<p className="text-xs font-normal text-muted-foreground">{r.unpaidCount} ใบ</p></td>
      <td className="p-3 text-xs"><span>{labels[r.approvalStatus]}</span>
        {r.exported&&<p className="mt-1">ออกไฟล์แล้ว ห้ามส่งออกซ้ำ</p>}
        {r.exportInfo&&<><p className="mt-1 break-all">Export ID: {r.exportInfo.exportId}</p><Button variant="outline" size="sm" disabled={busy} onClick={()=>{setExportId(r.exportInfo!.exportId);setVerification("")}}>เลือกตรวจชุดไฟล์นี้</Button></>}
        {r.blockers.map(b=><p key={b} className="mt-1 text-destructive">{resolutionReasonInfo[b as ResolutionReason]?.label??"ข้อมูลหรือเงื่อนไขยังไม่พร้อม"}</p>)}
      </td>
      <td className="p-3 text-xs break-words">{r.bankName?r.bankName+" •••• "+r.bankLast4:"ไม่มีบัญชีที่ตรวจสอบได้"}{r.reviewId!==null&&<p>รายการ #{r.reviewId}</p>}</td>
      <td className="p-3"><div className="flex flex-col items-start gap-1"><Button variant="outline" size="sm" disabled={busy} onClick={()=>onSelect(r.userId)}>ตรวจรายละเอียด</Button><Button variant="ghost" size="sm" disabled={busy||r.blockers.includes("ACCOUNT_MERGE_GUARD")} onClick={()=>{setProfile(r.userId);setAck(false)}}>ตรวจบัญชี</Button></div></td>
     </tr>)}</tbody>
   </table>
  </div>
  {!rows.length&&<p>ไม่มีรายการตรงตัวกรอง</p>}
  {profile!==null&&<AdminAuthorProfilePanel key={accountId+":"+profile} accountId={accountId} userId={profile} close={()=>{setProfile(null);reset();refresh()}}/>}
  <div className="flex flex-wrap gap-2 items-center"><Button variant="outline" disabled={busy||current===0} onClick={()=>{reset();setPage(current-1)}}>ก่อนหน้า</Button><span>{current+1} / {last+1}</span><Button variant="outline" disabled={busy||current>=last} onClick={()=>{reset();setPage(current+1)}}>ถัดไป</Button></div>
  {actionable&&<Card className="p-3 min-w-0 space-y-2">
   <p className="font-semibold break-all">เลือก {picked.length} ราย · {total===null?"ยอดไม่ครบ":formatAuthorMoney(total)} · {receiptCount} ใบปิดงวด</p>
   {receiptCount>PAYOUT_ACTION_RECEIPT_LIMIT&&<p role="alert">ใบปิดงวดรวมเกิน 5,000 ใบ</p>}
   {status==="approved"&&<><label className="text-sm">รูปแบบไฟล์<select aria-label="รูปแบบไฟล์โอน" className="block w-full rounded border bg-background p-2" value={format} disabled={busy} onChange={e=>{setFormat(e.target.value as PayoutExportFormat);setAck(false)}}><option value="xlsx">Excel (.xlsx)</option><option value="csv">CSV (.csv)</option></select></label><p className="text-xs">ไฟล์มีข้อมูลบัญชีจริง ใช้เฉพาะวันจ่าย ตรวจยอดล่าสุดก่อนโอน เก็บอย่างปลอดภัย CSV ต้องนำเข้าคอลัมน์เลขบัญชีเป็นข้อความ ไฟล์นี้ไม่ใช่รูปแบบเฉพาะธนาคารและออกได้ครั้งเดียว</p></>}
   <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={ack} disabled={busy||!picked.length||profile!==null} onChange={e=>setAck(e.target.checked)}/>{status==="review"?"ตรวจบัญชีและหลักฐานของทุกรายการแล้ว รับทราบยอดย้อนหลังและขอบเขต prospective-only":status==="reviewed"?"ตรวจยอดและบัญชีของรายการที่เลือกแล้ว ยืนยันอนุมัติทั้งหมด":"ยืนยันว่าไม่เคยโอนหรือออกไฟล์ก่อนหน้า ตรวจหลักฐานล่าสุดแล้ว และรับทราบความลับของไฟล์"}</label>
   <Button disabled={!ready} onClick={()=>void execute()}>{busy?"กำลังดำเนินการ...":status==="review"?"บันทึกผลตรวจสอบที่เลือก":status==="reviewed"?"อนุมัติที่เลือก":"ออกไฟล์ที่เลือก"}</Button>
  </Card>}
 </section>;
}
export default function AdminPayoutApproval({accountId,onSelect,initialStatus="reviewed"}:{accountId:number;onSelect:(id:number)=>void;initialStatus?:ApprovalStatus}){
 const q=trpc.authorPayout.approvalQueue.useQuery({expectedAccountId:accountId},{gcTime:0,staleTime:0,retry:false,refetchOnMount:"always",refetchOnWindowFocus:false});
 const [message,setMessage]=useState("");
 const utils=trpc.useUtils();
 const refresh=()=>{void q.refetch();void utils.authorPayout.center.invalidate();void utils.authorPayout.preview.invalidate();void utils.authorPayout.queue.invalidate();void utils.authorPayout.history.invalidate()};
 const d=q.data;
 return <div className="space-y-2">{message&&<p role="status" className="border rounded p-3 break-words">{message}</p>}{q.isError?<Card className="p-3"><p role="alert">โหลดคิวอนุมัติไม่สำเร็จ</p><Button onClick={refresh}>ลองใหม่</Button></Card>:q.isFetching||!d?<p role="status">กำลังตรวจยอดล่าสุด...</p>:d.scopeExceeded?<Card className="p-3"><p role="alert">นักเขียนเกิน {d.limit} ราย ไม่สามารถรับรองคิวทั้งหมดได้</p><Button onClick={refresh}>โหลดคิวล่าสุด</Button></Card>:<Queue key={accountId+":"+initialStatus+":"+JSON.stringify(d)} initialStatus={initialStatus} accountId={accountId} d={d} refresh={refresh} onSelect={onSelect} report={setMessage}/>}</div>;
}

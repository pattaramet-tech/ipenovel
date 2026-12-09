import {useState} from "react";
import {trpc} from "@/lib/trpc";
import {Card} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {formatAuthorMoney} from "./authorMoney";
import type {inferRouterInputs} from "@trpc/server";
import type {AppRouter} from "../../../server/routers";
type Manifest=inferRouterInputs<AppRouter>["authorRegistration"]["adjustmentPreview"]["manifest"];
export default function AdminAuthorAdjustment({accountId}:{accountId:number}){
 const [raw,setRaw]=useState(""),[submitted,setSubmitted]=useState<Manifest|null>(null),[checked,setChecked]=useState(false),[invalid,setInvalid]=useState(false);
 const preview=trpc.authorRegistration.adjustmentPreview.useMutation(),record=trpc.authorRegistration.adjustmentRecord.useMutation();
 const utils=trpc.useUtils(),busy=preview.isPending||record.isPending;
 const plan=preview.data?.plan;
 function reset(){preview.reset();record.reset();setSubmitted(null);setChecked(false);setInvalid(false);}
 function calculate(){reset();try{if(raw.length>500000)throw Error();const manifest=JSON.parse(raw);setSubmitted(manifest);preview.mutate({expectedAccountId:accountId,manifest});}catch{setInvalid(true);}}
 return <Card className="space-y-3 p-4 min-w-0" aria-label="บันทึกปรับยอดตามหลักฐาน">
   <h2 className="font-semibold">ปรับยอดตามนโยบายคืนเงิน</h2>
   <p className="text-sm">บันทึกผลทางบัญชีจากหลักฐานที่เกิดขึ้นแล้วเท่านั้น ไม่คืนเงิน ไม่คืนแต้ม ไม่ยกเลิกสิทธิ์อ่าน และไม่โอนเงินให้นักเขียน</p>
   <label className="block text-sm">เอกสารหลักฐานปรับยอด JSON<textarea className="block w-full rounded border bg-background p-2 font-mono text-xs" rows={8} maxLength={500000} value={raw} disabled={busy} onChange={e=>{reset();setRaw(e.target.value);}}/></label>
   <details className="text-xs"><summary>รูปแบบเอกสารและหน่วย</summary><p>kind: cancel หรือ compensate, lines: ledgerId และ cashSatang (สตางค์), walletRefundIds, pointRefundIds, pointClawbackIds, evidenceSha256 และ reason. ระบุรหัสหลักฐานจริงและไม่ใส่ข้อมูลส่วนบุคคล</p></details>
   <Button disabled={busy||!raw.trim()} onClick={calculate}>ตรวจร่างปรับยอด</Button>
   {invalid&&<p role="alert">รูปแบบ JSON ไม่ถูกต้อง</p>}
   {preview.isError&&<p role="alert" className="break-words">ตรวจร่างไม่ได้: {preview.error.message}</p>}
   {preview.isPending&&<p role="status">กำลังตรวจหลักฐาน...</p>}
   {preview.data?.replayed&&<p role="status">มีรายการปรับยอดนี้แล้ว #{preview.data.eventId}</p>}
   {plan&&submitted&&<div className="space-y-2 border rounded p-3">
     <p className="font-semibold">{plan.kind==="cancel"?"ยกเลิกรายการซื้อ":"ชดเชยลูกค้า — ไม่หักนักเขียน"}</p>
     <p className="text-sm">รอบรับรู้ {plan.periodStart}</p>
     <div className="space-y-2 max-h-64 overflow-auto">{plan.lines.map(l=><div key={l.ledgerId} className="text-xs border-b py-1 break-words"><p>Ledger #{l.ledgerId} · นักเขียน #{l.authorUserId??"—"}</p><p>คืน Wallet {formatAuthorMoney(l.cashSatang)} · หักนักเขียน {formatAuthorMoney(l.authorReversalSatang)} · ปรับเว็บไซต์ {formatAuthorMoney(l.websiteReversalSatang)}</p><p>แต้มคืน / หักคืน (หน่วย 1/100 แต้ม) {l.pointReturnHundredths} / {l.pointClawbackHundredths}</p></div>)}</div>
     <p className="text-xs break-all">Digest: {plan.digest}</p>
     <label className="flex gap-2 items-start text-sm"><input type="checkbox" checked={checked} disabled={busy||record.isSuccess} onChange={e=>setChecked(e.target.checked)}/>ตรวจหลักฐานต้นทางและการยกเลิกสิทธิ์/คืนแต้มที่เกี่ยวข้องครบถ้วนแล้ว</label>
     <Button disabled={busy||!checked||record.isSuccess} onClick={()=>{if(window.confirm("ยืนยันบันทึกผลปรับยอดทางบัญชีเท่านั้น? ระบบไม่คืนเงินจริง"))record.mutate({expectedAccountId:accountId,manifest:submitted,expectedDigest:plan.digest,confirmed:true},{onSuccess:()=>{setChecked(false);void utils.authorPayout.queue.invalidate();void utils.authorPayout.center.invalidate();void utils.authorPayout.preview.invalidate();void utils.authorRegistration.refundAudit.invalidate();}});}}>บันทึกผลปรับยอด</Button>
     {record.isError&&<p role="alert" className="break-words">บันทึกไม่ได้: {record.error.message} — ตรวจร่างใหม่ก่อนลองอีกครั้ง</p>}
     {record.isSuccess&&<p role="status">บันทึกหลักฐานบัญชีแล้ว #{record.data.eventId} · ยังไม่จ่ายเงิน</p>}
   </div>}
 </Card>;
}

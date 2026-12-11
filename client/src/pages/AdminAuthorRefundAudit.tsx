import {useState} from "react";
import {trpc} from "@/lib/trpc";
import {Button} from "@/components/ui/button";
import {Card} from "@/components/ui/card";
import {formatAuthorMoney} from "./authorMoney";
const labels:Record<string,string>={REFUND_EVIDENCE_LIMIT:"หลักฐานเกินขอบเขตที่ตรวจได้",REFUND_SOURCE_UNVERIFIED:"หลักฐานต้นทางไม่ครบ",UNRESOLVED_ATTRIBUTION:"เจ้าของรายได้ยังไม่ชัดเจน",INVALID_LEDGER_AMOUNT:"ยอด Ledger ไม่สมดุล",REFUND_MOVEMENT_UNVERIFIED:"หลักฐานการคืนเงินไม่ถูกต้อง",REFUND_EVIDENCE_MISSING:"ไม่พบหลักฐานที่ระบุ",WALLET_OVER_REFUND:"ยอดคืนเงินเกินยอดชำระเดิม",POINTS_OVER_REFUND:"แต้มคืนเกินแต้มที่ใช้",MULTIPLE_REFUNDS_REVIEW:"ต้องตรวจการคืนหลายครั้ง",DISCOUNT_REFUND_POLICY_REQUIRED:"ตรวจเอกสารปรับยอดตามนโยบายใหม่ (ส่วนลด/แต้ม)",PARTIAL_REFUND_POLICY_REQUIRED:"รอนโยบายคืนเงินบางส่วน — ใช้หน้าปรับยอดตามหลักฐาน",REFUND_ALREADY_ALLOCATED:"มีการปรับยอดเดิมแล้ว"};
export default function AdminAuthorRefundAudit({accountId,initialKind="wallet"}:{accountId:number;initialKind?:"wallet"|"points"}){
 const [kind,setKind]=useState<"wallet"|"points">(initialKind),[id,setId]=useState(""),[selected,setSelected]=useState<{kind:"wallet"|"points";refundTransactionId:number}|null>(null);
 const q=trpc.authorRegistration.refundAudit.useQuery({expectedAccountId:accountId,kind:selected?.kind??"wallet",refundTransactionId:selected?.refundTransactionId??1},{enabled:!!selected,gcTime:0,staleTime:0,retry:false,refetchOnMount:"always"});
 const data=selected&&q.data?.actorAdminId===accountId&&q.data.kind===selected.kind&&q.data.refundTransactionId===selected.refundTransactionId?q.data:null;
 const valid=/^[1-9][0-9]*$/.test(id)&&Number(id)<=2147483647;
 return <Card className="space-y-3 p-4 min-w-0" aria-label="ตรวจหลักฐานคืนเงิน">
   <h2 className="font-semibold">ตรวจหลักฐานคืนเงินและปรับยอด</h2><p className="text-sm">ตรวจเฉพาะหลักฐานที่มีอยู่ ไม่คืนเงิน ไม่บันทึกจ่าย และไม่แก้ไขใบปิดงวด</p>
   <label className="block text-sm">ประเภทหลักฐาน<select className="block w-full rounded border bg-background p-2" value={kind} onChange={e=>{setSelected(null);setKind(e.target.value as "wallet"|"points");}}><option value="wallet">คืนเงินเข้า Wallet</option><option value="points">คืนแต้ม</option></select></label>
   <label className="block text-sm">รหัสธุรกรรมคืน<input className="block w-full rounded border bg-background p-2" inputMode="numeric" value={id} onChange={e=>{setSelected(null);setId(e.target.value);}}/></label>
   <Button disabled={!valid||!!selected&&q.isFetching} onClick={()=>{if(selected?.kind===kind&&selected.refundTransactionId===Number(id))void q.refetch();else setSelected({kind,refundTransactionId:Number(id)});}}>ตรวจหลักฐาน</Button>
   {selected&&q.isFetching?<p role="status">กำลังตรวจหลักฐาน...</p>:selected&&q.isError?<p role="alert">ตรวจหลักฐานไม่สำเร็จ ตรวจรหัสธุรกรรมและสิทธิ์</p>:data&&<>
     <p className="font-semibold" role="status">{data.status==="ALREADY_RECORDED"?"บันทึกผลปรับยอดไว้แล้ว":data.status==="FULL_REFUND_RECONCILABLE"?"หลักฐานคืนเต็มจำนวนตามเกณฑ์เดิม — ใช้หน้าปรับยอดตามนโยบายใหม่":"ต้องตรวจสอบเพิ่มเติม — ยังไม่อนุญาตให้ปรับยอด"}</p>
     <p className="text-xs">รอบรับรู้ {data.periodStart} · หลักฐาน #{data.refundTransactionId}</p>
     {data.totals&&<div className="grid gap-2 text-sm sm:grid-cols-2"><p>ยอดก่อนส่วนลด {formatAuthorMoney(data.totals.grossSatang)}</p><p>คูปอง {formatAuthorMoney(data.totals.couponSatang)}</p><p>ส่วนลดแต้ม {formatAuthorMoney(data.totals.pointsDiscountSatang)}</p><p>ยอดชำระเดิม {formatAuthorMoney(data.totals.netSatang)}</p><p>ส่วนแบ่งนักเขียนเดิม {formatAuthorMoney(data.totals.originalAuthorSatang)}</p><p>ส่วนแบ่งเว็บไซต์เดิม {formatAuthorMoney(data.totals.originalWebsiteSatang)}</p><p>คืน Wallet รวม {formatAuthorMoney(data.totals.walletRefundSatang)}</p><p>แต้มคืน/แต้มใช้ (หน่วย 1/100 แต้ม) {data.totals.returnedPointHundredths} / {data.totals.redeemedPointHundredths}</p></div>}
     {data.blockers.map(b=><p key={b} role="alert" className="break-words">{labels[b]??b}</p>)}
     <details><summary>รายการต้นทางและประวัติปรับยอด</summary><div className="max-h-64 overflow-auto">{data.lines.map(l=><div className="border-b py-2 text-xs break-words" key={l.id}>Ledger #{l.id} · นักเขียน {l.authorUserId??"—"} · ส่วนแบ่งเดิม {formatAuthorMoney(l.authorSatang)} · {l.paid?"มี Claim การจ่ายแล้ว":l.settlementId?"ปิดงวดแล้ว":"ยังไม่ปิดงวด"}{l.reversal&&<p>ปรับยอดแล้ว #{l.reversal.refundTransactionId} · โดย Admin #{l.reversal.actorAdminId} · {formatAuthorMoney(l.reversal.authorSatang)}</p>}</div>)}</div></details>
     {data.supportedReversal&&<details><summary>ตัวอย่างปรับยอดตามนโยบายคืนเต็มจำนวนเดิม</summary>{data.supportedReversal.rows.map(l=><p className="text-xs" key={l.ledgerId}>Ledger #{l.ledgerId} · หักนักเขียน {formatAuthorMoney(l.authorSatang)} · หักเว็บไซต์ {formatAuthorMoney(l.websiteSatang)}</p>)}</details>}
     <p className="text-xs break-all">Digest: {data.digest}</p>
     <p className="text-xs text-muted-foreground">ตัวอย่างเท่านั้น ไม่ใช่คำสั่งปรับยอดหรือโอนเงินจริง</p>
   </>}
 </Card>;
}

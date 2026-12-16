import {useState} from "react";
import {trpc} from "@/lib/trpc";
import {Button} from "@/components/ui/button";
import {Card} from "@/components/ui/card";
import {formatAuthorMoney} from "./authorMoney";
import {SETTLEMENT_BULK_LIMIT,SETTLEMENT_PERIOD_MIN,SETTLEMENT_PERIOD_MAX,settlementPeriodInput} from "@shared/authorPayoutPeriods";
const labels:Record<string,string>={
  PERIOD_OPEN:"รอบยังไม่สิ้นสุด",PERIOD_OUT_OF_SEQUENCE:"มีใบปิดงวดหลังรอบนี้แล้ว",
  NO_UNALLOCATED_EVIDENCE:"ไม่มีรายการที่ยังไม่ปิดงวด",UNRECONCILED_WALLET_REFUND:"คืนเงิน Wallet ยังไม่กระทบยอด",
  UNRECONCILED_POINTS_REFUND:"คืนคะแนนยังไม่กระทบยอด",SETTLEMENT_BATCH_LIMIT:"รายการเกินขอบเขต",
  SETTLEMENT_BULK_ENTRY_LIMIT:"รายการรวมเกิน 5,000 รายการ กรุณาเลือกนักเขียนน้อยลง",
  SETTLEMENT_PREVIEW_CHANGED:"ข้อมูลเปลี่ยนหลัง Preview กรุณาตรวจยอดล่าสุด",
  PERIOD_ALREADY_CLOSED:"มีใบปิดงวดเดิม กรุณาตรวจใบปิดงวด",
  ACCOUNT_MERGE_GUARD:"บัญชีอยู่ภายใต้การป้องกันการรวมบัญชี",
};
const money=(v:string|null)=>v===null?"—":formatAuthorMoney(v);
export default function AdminPayoutPeriods({accountId}:{accountId:number}){
  const utils=trpc.useUtils();
  const [period,setPeriod]=useState<string|undefined>(),[month,setMonth]=useState(""),[half,setHalf]=useState("01");
  const [cursors,setCursors]=useState<(number|undefined)[]>([undefined]);
  const [selected,setSelected]=useState<Record<number,string>>({}),[ack,setAck]=useState(false);
  const [result,setResult]=useState<string|null>(null);
  const q=trpc.authorRegistration.settlementPeriodPage.useQuery({expectedAccountId:accountId,periodStart:period,afterId:cursors[cursors.length-1]},{gcTime:0,staleTime:0,retry:false,refetchOnMount:"always",refetchOnWindowFocus:false});
  const reset=()=>{setSelected({});setAck(false);setResult(null)};
  const changePeriod=(p:string)=>{reset();setPeriod(p);setMonth(p.slice(0,7));setHalf(p.slice(8));setCursors([undefined])};
  const mutation=trpc.authorRegistration.settlementBulkClose.useMutation({
    onSuccess:async d=>{
      reset();setResult("ปิดงวดใหม่ "+d.rows.filter(r=>!r.replayed).length+" ราย · รายการเดิม "+d.rows.filter(r=>r.replayed).length+" ราย");
      await Promise.all([q.refetch(),utils.authorRegistration.settlementPreview.invalidate(),utils.authorRegistration.settlementHistory.invalidate(),utils.authorRegistration.settlementDetails.invalidate(),utils.authorPayout.center.invalidate(),utils.authorPayout.preview.invalidate(),utils.authorPayout.queue.invalidate(),utils.authorPayout.history.invalidate()]);
    },
    onError:e=>{reset();setResult(labels[e.message]??"ไม่สามารถยืนยันผลได้ กรุณาโหลดข้อมูลล่าสุดและตรวจใบปิดงวดก่อนดำเนินการใหม่");void q.refetch()}
  });
  const d=q.data;
  const busy=q.isFetching||mutation.isPending;
  const currentMonth=month||d?.periodStart.slice(0,7)||"";
  const currentHalf=month?half:d?.periodStart.slice(8)||half;
  const requested=settlementPeriodInput(currentMonth,currentHalf);
  const ready=d?.rows.filter(r=>r.status==="ready"&&r.expectedDigest!==null)??[];
  const items=ready.filter(r=>selected[r.userId]===r.expectedDigest).map(r=>({userId:r.userId,expectedDigest:r.expectedDigest!}));
  const fresh=items.length>0&&items.length===Object.keys(selected).length&&items.length<=SETTLEMENT_BULK_LIMIT;
  return <section className="space-y-3 min-w-0" aria-label="จัดการรอบปิดงวด">
    <h2 className="font-semibold">จัดการรอบปิดงวดนักเขียน</h2>
    <div className="space-y-1 text-xs text-muted-foreground" role="note" aria-label="วิธีอ่านยอดปิดงวด">
      <p>รอบวันที่ 1–15 และ 16–สิ้นเดือน (เวลาไทย) ปิดงวดเพื่อบันทึกส่วนแบ่ง ไม่ใช่การโอนเงิน ตรวจยอดพร้อมโอนในศูนย์จัดการยอดจ่าย ยอดสะสมต่ำกว่า 100 บาทยกไปงวดถัดไป</p>
      <p>คูปองและแต้มเป็นภาระเว็บไซต์ ไม่ลดฐานส่วนแบ่ง เช่น ขาย ฿100 ใช้แต้มลด ฿5 ลูกค้าชำระ ฿95 นักเขียนได้ ฿50 ที่อัตรา 50% ก่อนกลับยอดหรือปรับยอด</p>
      <p>เมื่ออัปเกรดแพ็ก ฐานขายหักเครดิตจากตอนที่ซื้อไปแล้วก่อนคิดคูปองและแต้ม ยอดลูกค้าชำระสุทธิเป็นยอด ณ ตอนซื้อก่อนคืนเงิน ไม่ใช่ยอดเงินสดรับ</p>
    </div>
    <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={busy||!d} onClick={()=>d&&changePeriod(d.currentPeriod)}>รอบปัจจุบัน</Button><Button variant="outline" disabled={busy||!d} onClick={()=>d&&changePeriod(d.previousPeriod)}>รอบล่าสุดที่สิ้นสุด</Button></div>
    <div className="grid gap-2 sm:grid-cols-3 items-end">
      <label className="text-sm min-w-0">เดือน<input aria-label="เดือน" className="block w-full rounded border bg-background p-2" type="month" min={SETTLEMENT_PERIOD_MIN} max={SETTLEMENT_PERIOD_MAX} value={currentMonth} disabled={busy} onChange={e=>{reset();setHalf(currentHalf);setMonth(e.target.value)}}/></label>
      <label className="text-sm min-w-0">ช่วงรอบ<select aria-label="ช่วงรอบ" className="block w-full rounded border bg-background p-2" value={currentHalf} disabled={busy} onChange={e=>{reset();setMonth(currentMonth);setHalf(e.target.value)}}><option value="01">1–15</option><option value="16">16–สิ้นเดือน</option></select></label>
      <Button disabled={busy||!requested} onClick={()=>requested&&changePeriod(requested)}>เลือกรอบ</Button>
    </div>
    {result&&<p role="status">{result}</p>}
    {q.isError?<Card className="p-3 space-y-2"><p role="alert">โหลดรอบไม่สำเร็จ</p><Button disabled={mutation.isPending} onClick={()=>{reset();void q.refetch()}}>ลองใหม่</Button></Card>:!d||q.isFetching?<p role="status">กำลังโหลดรอบ...</p>:<>
      <Card className="p-3 space-y-1"><p>รอบ {d.periodStart} ถึงก่อน {d.periodEnd}</p><p className="text-sm">รอบจ่ายถัดไปตามปฏิทิน {d.schedule.nextPayoutDate} · {d.canClose?"สิ้นสุดแล้ว":"ยังเปิดอยู่"}</p><p className="text-xs">ข้อมูลทีละหน้า ไม่ใช่ยอดรวมทั้งหมด · ยอดปิดงวดอาจรวมรายการตกค้างจากรอบก่อน</p></Card>
      <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={busy} onClick={()=>{reset();void q.refetch()}}>โหลด Preview ล่าสุด</Button><Button variant="outline" disabled={busy||!d.canClose||!ready.length} onClick={()=>{setSelected(Object.fromEntries(ready.map(r=>[r.userId,r.expectedDigest!])));setAck(false);setResult(null)}}>เลือกพร้อมปิดในหน้านี้</Button><Button variant="outline" disabled={busy||!Object.keys(selected).length} onClick={reset}>ล้างที่เลือก</Button></div>
      {d.rows.length===0&&<p>ไม่มีนักเขียนหรือประวัติรายได้ในหน้านี้</p>}
      <div className="overflow-x-auto rounded-lg border" role="region" aria-label="ตารางปิดงวดนักเขียน" tabIndex={0}>
       <table className="w-full min-w-[1050px] text-sm">
        <thead className="bg-muted/50 text-left"><tr><th className="p-3">เลือก / นักเขียน</th><th className="p-3">สถานะ</th><th className="p-3 text-right">ส่วนแบ่งนักเขียนสุทธิ</th><th className="p-3 text-right">ยอดขายก่อนส่วนลด</th><th className="p-3 text-right">คูปอง</th><th className="p-3 text-right">ส่วนลดจากแต้ม</th><th className="p-3 text-right">ลูกค้าชำระสุทธิ</th><th className="p-3">รายละเอียด</th></tr></thead>
        <tbody className="divide-y">{d.rows.map(r=><tr key={r.userId} className="align-top hover:bg-muted/30">
         <td className="p-3"><label className="flex items-center gap-2 font-medium"><input aria-label={"เลือกนักเขียน "+r.userId} type="checkbox" disabled={busy||!d.canClose||r.status!=="ready"||!r.expectedDigest} checked={!!r.expectedDigest&&selected[r.userId]===r.expectedDigest} onChange={e=>{setAck(false);setResult(null);setSelected(prev=>{const n={...prev};if(e.target.checked&&r.expectedDigest)n[r.userId]=r.expectedDigest;else delete n[r.userId];return n})}}/><span className="break-words">#{r.userId} {r.penName??r.name??"ไม่มีชื่อ"}</span></label></td>
         <td className="p-3">{r.status==="closed"?"ปิดงวดแล้ว #"+r.settlementId:r.status==="ready"?"พร้อมปิดงวด":"พักตรวจสอบ"}</td>
         <td className="p-3 text-right font-semibold tabular-nums whitespace-nowrap">{money(r.amountSatang)}</td>
         <td className="p-3 text-right tabular-nums whitespace-nowrap">{money(r.grossSatang)}</td>
         <td className="p-3 text-right tabular-nums whitespace-nowrap">{money(r.couponSatang??null)}</td>
         <td className="p-3 text-right tabular-nums whitespace-nowrap">{money(r.pointsSatang??null)}</td>
         <td className="p-3 text-right tabular-nums whitespace-nowrap">{money(r.netSatang)}</td>
         <td className="p-3 text-xs">ขาย {r.saleCount??"—"} · กลับยอด {r.reversalCount??"—"} · ปรับยอด {r.adjustmentCount??"—"}
         {r.unresolvedAttributionCount!==null&&r.unresolvedAttributionCount>0&&<p>รายการยังไม่ระบุผู้รับ: {r.unresolvedAttributionCount}</p>}
         {r.blockers.map(b=><p key={b} className="text-destructive">{labels[b]??b}</p>)}</td>
        </tr>)}</tbody>
       </table>
      </div>
      <div className="flex flex-wrap gap-2 items-center"><Button variant="outline" disabled={busy||cursors.length===1} onClick={()=>{reset();setPeriod(d.periodStart);setCursors(c=>c.slice(0,-1))}}>ก่อนหน้า</Button><span>หน้า {cursors.length}</span><Button variant="outline" disabled={busy||d.nextCursor===null} onClick={()=>{reset();setPeriod(d.periodStart);setCursors(c=>[...c,d.nextCursor!])}}>ถัดไป</Button></div>
      <Card className="p-3 space-y-2">
        <p>เลือก {items.length} / {SETTLEMENT_BULK_LIMIT} ราย · ทั้งชุดสำเร็จหรือไม่บันทึกทั้งหมด</p>
        <label className="flex gap-2 items-start text-sm"><input type="checkbox" checked={ack&&fresh} disabled={busy||!fresh||!d.canClose} onChange={e=>setAck(e.target.checked)}/><span>ตรวจ Preview ล่าสุดแล้ว รับทราบว่าเฉพาะรายได้ที่ระบบบันทึกไว้ และรายการไม่ทราบผู้รับส่วนแบ่งไม่ถูกรวมในใบปิดงวด</span></label>
        <Button disabled={busy||!fresh||!ack||!d.canClose||requested!==d.periodStart} onClick={()=>{if(window.confirm("ยืนยันปิดงวด "+d.periodStart+" จำนวน "+items.length+" ราย? ไม่ใช่การโอนเงิน"))mutation.mutate({expectedAccountId:accountId,periodStart:d.periodStart,items,confirmed:true,acknowledgeProspective:true,acknowledgeUnattributed:true})}}>ยืนยันปิดงวดที่เลือก</Button>
      </Card>
    </>}
  </section>;
}

import {useState} from "react";
import {trpc} from "@/lib/trpc";
import {Card} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";

type Metric="cashReceipts"|"novelNet"|"topupPrincipal";
const metrics:Record<Metric,string>={cashReceipts:"เงินซื้อโดยตรง + เติมเงินจริง",novelNet:"ยอดซื้อนิยายสุทธิ",topupPrincipal:"ยอดเติมเงินจริง"};
const currentMonth=()=>new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Bangkok",year:"numeric",month:"2-digit"}).format(new Date()).slice(0,7);
const money=(satang:number)=>(satang/100).toLocaleString("th-TH",{minimumFractionDigits:2,maximumFractionDigits:2});

export default function MonthlyCustomerRanking(){
  const [month,setMonth]=useState(currentMonth);
  const [metric,setMetric]=useState<Metric>("cashReceipts");
  const [open,setOpen]=useState(false);
  const valid=/^\d{4}-(0[1-9]|1[0-2])$/.test(month)&&month>="2000-01"&&month<=currentMonth();
  const report=trpc.admin.analytics.monthlyCustomers.useQuery({month,metric},{enabled:open&&valid,retry:false,staleTime:30000});
  const data=report.data;
  return <Card className="p-3 space-y-3 min-w-0">
    <div className="flex flex-wrap justify-between items-center gap-2">
      <div><h2 className="font-semibold text-sm">Top 10 ลูกค้าประจำเดือน</h2><p className="text-xs text-muted-foreground">สำหรับพิจารณาคูปองลูกค้าประจำ · ยังไม่ออกคูปอง</p></div>
      <Button size="sm" variant={open?"outline":"default"} onClick={()=>setOpen(x=>!x)}>{open?"ซ่อนอันดับลูกค้า":"ดูอันดับลูกค้า"}</Button>
    </div>
    {open&&<>
      <div className="flex flex-wrap gap-2 items-end">
        <label className="text-xs space-y-1">เดือนจัดอันดับ<Input type="month" aria-label="เดือนจัดอันดับ" value={month} max={currentMonth()} onChange={e=>setMonth(e.target.value)} className="w-auto h-8"/></label>
        <label className="text-xs space-y-1">เกณฑ์จัดอันดับ<select aria-label="เกณฑ์จัดอันดับ" className="block h-8 rounded-md border bg-background px-2 text-sm" value={metric} onChange={e=>setMetric(e.target.value as Metric)}>{Object.entries(metrics).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
      </div>
      <p className="text-xs text-muted-foreground">เกณฑ์หลักนับเงินซื้อโดยตรงหลังหักส่วนลด + เงินเติมจริง ไม่รวมโบนัส และไม่นับยอดใช้ Wallet ซ้ำ · กรณียอดเท่ากันเรียงตาม ID ลูกค้า · เวลาไทย</p>
      {!valid&&<p role="alert" className="text-sm text-destructive">กรุณาเลือกเดือนที่ถูกต้อง</p>}
      {valid&&report.isLoading&&<p role="status" className="text-sm">กำลังคำนวณอันดับ...</p>}
      {valid&&report.isError&&<div role="alert" className="text-sm text-destructive">โหลดอันดับไม่สำเร็จ <Button size="sm" variant="outline" onClick={()=>report.refetch()}>ลองใหม่</Button></div>}
      {valid&&data&&!report.isError&&<>
        <div className="text-xs text-muted-foreground">{data.month} · {data.isClosedMonth?"สิ้นสุดเดือนแล้ว (ยังไม่ใช่ยอดรับรองธนาคาร)":"เดือนปัจจุบัน — อันดับยังเปลี่ยนแปลงได้"} · ผู้มีคะแนนจัดอันดับมากกว่า 0 จำนวน {data.eligibleCount.toLocaleString("th-TH")} คน · ณ {new Date(data.range.asOf*1000).toLocaleString("th-TH",{timeZone:"Asia/Bangkok"})}</div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
          {[["เงินรับเข้าตามระบบ",data.systemCashReceipts],["ระบุบัญชีได้",data.attributedCash],["ยังระบุบัญชีไม่ได้",data.unattributedCash]].map(([label,value])=><div key={String(label)} className="rounded-md border p-2"><p className="text-muted-foreground">{label}</p><p className="font-semibold text-sm tabular-nums">฿{money(Number(value))}</p></div>)}
        </div>
        {(data.issues.length>0||data.missingIdentityCount>0||data.unattributedCash!==0)&&<div className="border border-amber-500/60 rounded-md p-2 text-xs space-y-1" role="status"><p className="font-medium">ยังมีรายการต้องตรวจสอบก่อนให้รางวัล</p><p>บัญชีที่หาไม่พบ {data.missingIdentityCount} ราย · เงินรับเข้าที่ยังระบุบัญชีไม่ได้ ฿{money(data.unattributedCash)}</p>{data.issues.length>0&&<details><summary className="cursor-pointer">ดูรายการตรวจสอบ {data.issues.length} ประเภท (หมวดอาจทับซ้อน)</summary><div className="overflow-x-auto"><table className="w-full text-xs"><tbody>{data.issues.map(i=><tr key={i.code}><td className="py-1">{i.code}</td><td className="text-right">{i.count}</td><td className="text-right">{money(i.amount)}</td></tr>)}</tbody></table></div></details>}</div>}
        <div className="overflow-x-auto"><table className="w-full text-xs whitespace-nowrap">
          <thead className="bg-muted"><tr>{["อันดับ","ลูกค้า","ซื้อโดยตรง","เติมเงินจริง","เงินรับเข้ารวม","ซื้อผ่าน Wallet","ออเดอร์สุทธิ","ซื้อรายตอน","ยอดซื้อสุทธิ","ลดคะแนน","ลดคูปอง","โบนัส","คืน Wallet","ออเดอร์","เติมเงิน"].map((label,i)=><th key={label} className={"px-2 py-2 "+(i<2?"text-left":"text-right")}>{label}</th>)}</tr></thead>
          <tbody className="divide-y">{data.customers.map(c=><tr key={c.userId}><td className="px-2 py-2 font-semibold">{c.rank}</td><td className="px-2"><div className="max-w-48 truncate" title={c.name??undefined}>{c.name||"ไม่ระบุชื่อ"}</div><span className="text-muted-foreground">#{c.userId}</span></td>{[c.directOrders,c.topupPrincipal,c.cashReceipts,c.walletOrders,c.orderNet,c.chapterSpend,c.novelNet,c.pointsDiscount,c.couponDiscount,c.topupBonus,c.walletRefund].map((v,i)=><td key={i} className={"px-2 text-right tabular-nums "+((i===2&&metric==="cashReceipts")||(i===6&&metric==="novelNet")||(i===1&&metric==="topupPrincipal")?"font-bold":"")}>{money(v)}</td>)}<td className="px-2 text-right">{c.orders}</td><td className="px-2 text-right">{c.topups}</td></tr>)}</tbody>
        </table>{!data.customers.length&&<p className="p-3 text-xs text-muted-foreground">ไม่พบลูกค้าที่มียอดตามเกณฑ์ในเดือนนี้</p>}</div>
        <p className="text-xs text-muted-foreground">ยอดซื้อสุทธิรวมรายการซื้อรายตอนหลังคืน Wallet อาจรวมเงินโบนัส ไม่ใช่เงินรับเข้าธนาคาร · อันดับเป็นรายงานเท่านั้น ต้องตรวจความถูกต้องและสถานะบัญชีก่อนออกคูปอง</p>
      </>}
    </>}
  </Card>;
}

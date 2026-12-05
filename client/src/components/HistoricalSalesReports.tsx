import {useState} from "react";
import {trpc} from "@/lib/trpc";
import {Card} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {historicalColumns,historicalSalesCsv} from "@shared/historicalSalesCsv";
const today=()=>new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Bangkok",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
const initial=()=>({startDate:today().slice(0,4)+"-01-01",endDate:today(),compare:true});
const validDay=(s:string)=>/^\d{4}-\d{2}-\d{2}$/.test(s)&&s>="2000-01-01"&&s<="2099-12-31"&&Number.isFinite(Date.parse(s+"T00:00:00Z"))&&new Date(s+"T00:00:00Z").toISOString().slice(0,10)===s;
const format=(n:number|bigint,unit:string)=>{
  const exact=BigInt(n),zero=BigInt(0),hundred=BigInt(100),abs=exact<zero?-exact:exact;
  if(unit==="count")return exact.toLocaleString("th-TH");
  return (exact<zero?"-":"")+(abs/hundred).toLocaleString("th-TH")+"."+(abs%hundred).toString().padStart(2,"0");
};
const time=(epoch:number)=>new Date(epoch*1000).toLocaleString("th-TH",{timeZone:"Asia/Bangkok",dateStyle:"medium",timeStyle:"medium"});
const summaryKeys=["cashReceipts","novelNet","couponDiscount","pointsDiscount","topupPrincipal","walletRefund","orders","buyers"] as const;
const compactKeys=new Set<string>([...summaryKeys,"orderGross","topupBonus","pointsUsed","pointsRefunded"]);
const issueLabels:Record<string,string>={ORDER_APPROVAL_DATE_UNKNOWN:"ไม่ทราบวันอนุมัติออเดอร์",TOPUP_APPROVAL_DATE_UNKNOWN:"ไม่ทราบวันอนุมัติเติมเงิน",ORDER_CHANNEL_UNVERIFIED:"ช่องทางชำระยังตรวจสอบไม่ได้",ORDER_POINTS_LEDGER_MISMATCH:"หลักฐานคะแนนไม่ตรง",CUSTOMER_IDENTITY_UNKNOWN:"ยังยืนยันบัญชีไม่ได้",UNMATCHED_WALLET_MOVEMENT:"ธุรกรรม Wallet ที่จับคู่ไม่ได้",UNMATCHED_ORDER_POINTS_MOVEMENT:"ธุรกรรมคะแนนที่จับคู่ไม่ได้",ORDER_POINTS_REFUND_UNVERIFIED:"การคืนคะแนนยังตรวจสอบไม่ได้"};
export default function HistoricalSalesReports(){
  const [open,setOpen]=useState(false);
  const [draft,setDraft]=useState(initial);
  const [applied,setApplied]=useState<ReturnType<typeof initial>|null>(null);
  const [granularity,setGranularity]=useState<"daily"|"monthly">("monthly");
  const [scope,setScope]=useState<"current"|"previous">("current");
  const [allColumns,setAllColumns]=useState(false);
  const [exportError,setExportError]=useState("");
  const valid=validDay(draft.startDate)&&validDay(draft.endDate)&&draft.startDate<=draft.endDate&&draft.startDate<=today()&&((Date.parse(draft.endDate)-Date.parse(draft.startDate))/86400000)<366;
  const dirty=!applied||applied.startDate!==draft.startDate||applied.endDate!==draft.endDate||applied.compare!==draft.compare;
  const q=trpc.admin.analytics.historicalSales.useQuery(applied??initial(),{enabled:open&&applied!==null,retry:false,staleTime:0,refetchOnWindowFocus:false});
  const report=q.data&&!q.isError?q.data:undefined;
  const period=scope==="previous"&&report?.previous?report.previous:report?.current;
  const columns=historicalColumns.filter(([key])=>allColumns||compactKeys.has(key));
  const rows=period?(granularity==="daily"?period.daily.map(d=>({label:d.day,totals:d})):period.monthly.map(m=>({label:m.month+" ("+m.firstDay.slice(8)+"–"+m.lastDay.slice(8)+")",totals:m}))):[];
  function chooseYear(offset:number){const d=today(),year=Number(d.slice(0,4))+offset;setDraft(old=>({...old,startDate:year+"-01-01",endDate:offset===0?d:year+"-12-31"}));}
  function chooseMonth(value:string){if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(value))return;const [y,m]=value.split("-").map(Number);setDraft(old=>({...old,startDate:value+"-01",endDate:new Date(Date.UTC(y,m,0)).toISOString().slice(0,10)}));}
  function submit(){if(!valid)return;setScope("current");setExportError("");if(!dirty)void q.refetch();else setApplied({...draft});}
  function download(){
    if(!report||dirty||q.isFetching)return;
    setExportError("");
    try{
      const csv=historicalSalesCsv(report,granularity);
      const url=URL.createObjectURL(new Blob([csv],{type:"text/csv;charset=utf-8"}));
      const a=document.createElement("a");a.href=url;a.download="ipenovel-sales-"+report.current.range.startDate+"_"+report.current.range.endDate+"-"+granularity+".csv";
      document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch{setExportError("สร้างไฟล์ไม่สำเร็จ กรุณาตรวจรายงานใหม่");}
  }
  return <Card className="p-3 space-y-3 min-w-0">
    <div className="flex flex-wrap justify-between items-center gap-2"><div><h2 className="text-sm font-semibold">รายงานย้อนหลังและส่งออก</h2><p className="text-xs text-muted-foreground">รายวัน / รายเดือน · ยอดจากระบบ ไม่ใช่ยอดรับรองจากธนาคาร</p></div><Button variant="outline" size="sm" onClick={()=>setOpen(v=>!v)}>{open?"ปิดรายงานย้อนหลัง":"เปิดรายงานย้อนหลัง"}</Button></div>
    {open&&<div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <Button variant="outline" size="sm" onClick={()=>chooseYear(0)}>ปีนี้ถึงวันนี้</Button>
        <Button variant="outline" size="sm" onClick={()=>chooseYear(-1)}>ปีก่อน</Button>
        <label className="text-xs">เดือนรายงาน<Input aria-label="เดือนรายงานย้อนหลัง" type="month" max={today().slice(0,7)} value={draft.startDate.slice(0,7)} onChange={e=>chooseMonth(e.target.value)} className="h-8 w-auto"/></label>
        <label className="text-xs">เริ่มวันที่<Input aria-label="เริ่มวันที่รายงานย้อนหลัง" type="date" value={draft.startDate} max={today()} onChange={e=>setDraft(v=>({...v,startDate:e.target.value}))} className="h-8 w-auto"/></label>
        <label className="text-xs">สิ้นสุดวันที่<Input aria-label="สิ้นสุดวันที่รายงานย้อนหลัง" type="date" value={draft.endDate} onChange={e=>setDraft(v=>({...v,endDate:e.target.value}))} className="h-8 w-auto"/></label>
        <label className="flex gap-2 items-center text-xs py-2"><input type="checkbox" checked={draft.compare} onChange={e=>setDraft(v=>({...v,compare:e.target.checked}))}/> เปรียบเทียบช่วงก่อนหน้า</label>
        <Button size="sm" disabled={!valid||q.isFetching} onClick={submit}>คำนวณรายงาน</Button>
      </div>
      <p className="text-xs text-muted-foreground">สูงสุด 366 วัน · ช่วงก่อนหน้าใช้จำนวนวันและเวลาที่ผ่านไปเท่ากัน ไม่ใช่เทียบเดือนเดียวกันของปีก่อน · เวลาประเทศไทย</p>
      {!valid&&<p role="alert" className="text-xs text-destructive">ช่วงวันที่ไม่ถูกต้องหรือเกิน 366 วัน</p>}
      {q.isFetching&&<p role="status" className="text-xs">กำลังคำนวณรายงานย้อนหลัง...</p>}
      {q.isError&&<p role="alert" className="text-sm text-destructive">{q.error.message==="SALES_REPORT_TOO_LARGE"?"ข้อมูลเกินขีดจำกัด กรุณาแบ่งช่วงวันที่ให้สั้นลง":"คำนวณรายงานไม่สำเร็จ กรุณาลองใหม่"}</p>}
      {report&&period&&<>
        <div className="text-xs text-muted-foreground space-y-1">
          <p>รายงานที่แสดง: {report.current.range.startDate} – {report.current.range.endDate} · คำนวณ ณ {time(report.current.range.asOf)}</p>
          <p>ช่วงข้อมูลจริง: {time(report.current.range.start!)} ถึงก่อน {time(report.current.range.end)}</p>
          {report.previous&&<p>ช่วงเปรียบเทียบ: {time(report.previous.range.start!)} ถึงก่อน {time(report.previous.range.end)}</p>}
          {dirty&&<p role="status" className="text-amber-700 dark:text-amber-300">เปลี่ยนตัวกรองแล้ว กรุณาคำนวณใหม่ก่อนส่งออก</p>}
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
          {summaryKeys.map(key=>{
            const [,label,unit]=historicalColumns.find(c=>c[0]===key)!;
            const value=report.current.totals[key],prior=report.previous?.totals[key];
            const change=prior===undefined?null:BigInt(value)-BigInt(prior);
            return <div key={key} className="border rounded-md p-2 min-w-0"><p className="text-xs text-muted-foreground">{label}</p><p className="text-sm sm:text-base font-semibold tabular-nums break-words">{format(value,unit)} {unit==="THB"?"฿":""}</p>
              {prior!==undefined&&<p className="text-xs tabular-nums text-muted-foreground break-words">ก่อนหน้า {format(prior,unit)} · ต่าง {change!>BigInt(0)?"+":""}{format(change!,unit)}</p>}</div>;
          })}
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <Button variant={granularity==="monthly"?"default":"outline"} size="sm" onClick={()=>setGranularity("monthly")}>รายเดือน</Button>
          <Button variant={granularity==="daily"?"default":"outline"} size="sm" onClick={()=>setGranularity("daily")}>รายวัน</Button>
          <Button variant={scope==="current"?"default":"outline"} size="sm" onClick={()=>setScope("current")}>ช่วงที่เลือก</Button>
          {report.previous&&<Button variant={scope==="previous"?"default":"outline"} size="sm" onClick={()=>setScope("previous")}>ช่วงเปรียบเทียบ</Button>}
          <label className="flex gap-2 items-center text-xs"><input type="checkbox" checked={allColumns} onChange={e=>setAllColumns(e.target.checked)}/> ทุกคอลัมน์</label>
          <Button size="sm" disabled={dirty||q.isFetching} onClick={download}>ดาวน์โหลด CSV (Excel)</Button>
        </div>
        <p className="text-xs text-muted-foreground">CSV รวมยอดสรุป แถว{granularity==="monthly"?"รายเดือน":"รายวัน"} ช่วงที่เลือก/ช่วงเปรียบเทียบ (ถ้ามี) ทุกตัวชี้วัดและรายการต้องตรวจสอบ ไม่รวมข้อมูลส่วนบุคคล</p>
        {exportError&&<p role="alert" className="text-xs text-destructive">{exportError}</p>}
        <div className="overflow-auto max-h-[460px]"><table aria-label="ตารางรายงานย้อนหลัง" className="w-full text-xs whitespace-nowrap">
          <thead className="sticky top-0 bg-muted"><tr><th className="text-left p-2">ช่วง</th>{columns.map(([key,label,unit])=><th key={key} className="p-2 text-right">{label}{unit==="THB"?" (บาท)":unit==="points"?" (คะแนน)":""}</th>)}</tr></thead>
          <tbody className="divide-y">{rows.map(row=><tr key={row.label}><td className="p-2">{row.label}</td>{columns.map(([key,,unit])=><td key={key} className="p-2 tabular-nums text-right">{format(row.totals[key],unit)}</td>)}</tr>)}</tbody>
          <tfoot className="font-semibold bg-muted"><tr><td className="p-2">รวมช่วง</td>{columns.map(([key,,unit])=><td key={key} className="p-2 tabular-nums text-right">{format(period.totals[key],unit)}</td>)}</tr></tfoot>
        </table></div>
        <p className="text-xs text-muted-foreground">ผู้ซื้อไม่ซ้ำคำนวณใหม่ในแต่ละช่วง ไม่สามารถนำจำนวนผู้ซื้อรายวันหรือรายเดือนมาบวกกันเป็นยอดรวมได้</p>
        <div className="border rounded p-2 space-y-1 text-xs">
          <p className="font-semibold">ข้อมูลที่ต้องตรวจสอบ — {scope==="previous"&&report.previous?"ช่วงเปรียบเทียบ":"ช่วงที่เลือก"}</p>
          {period.issues.length?<>
            <p className="text-muted-foreground">ไม่แบ่งตามวัน เพราะบางรายการไม่ทราบวันที่จริง ห้ามบวกเป็นยอดเสียหายหรือรวมข้ามช่วงซ้ำ</p>
            {period.issues.map(i=><p key={i.code}>{issueLabels[i.code]??i.code} · {i.count.toLocaleString("th-TH")} รายการ · {format(i.amount,"THB")} {i.code==="ORDER_POINTS_REFUND_UNVERIFIED"||i.code==="UNMATCHED_ORDER_POINTS_MOVEMENT"?"คะแนน":"บาท"}</p>)}
          </>:<p>ไม่พบรายการผิดปกติจากเกณฑ์ที่ระบบตรวจ (ไม่ใช่การกระทบยอดธนาคาร)</p>}
        </div>
      </>}
    </div>}
  </Card>;
}

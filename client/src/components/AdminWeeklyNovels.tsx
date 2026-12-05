import {useState} from "react";
import {trpc} from "@/lib/trpc";
import {Card} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
const money=(n:number)=>(n/100).toLocaleString("th-TH",{minimumFractionDigits:2,maximumFractionDigits:2});
function monday(offset=0){
  const today=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Bangkok",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
  const d=new Date(today+"T00:00:00Z");
  d.setUTCDate(d.getUTCDate()-((d.getUTCDay()+6)%7)+offset*7);
  return d.toISOString().slice(0,10);
}
export default function AdminWeeklyNovels(){
  const [open,setOpen]=useState(false);
  const [date,setDate]=useState(()=>monday());
  const [week,setWeek]=useState(()=>monday());
  const valid=/^\d{4}-\d{2}-\d{2}$/.test(date)&&Number.isFinite(Date.parse(date+"T00:00:00Z"))&&new Date(date+"T00:00:00Z").toISOString().slice(0,10)===date&&new Date(date+"T00:00:00Z").getUTCDay()===1&&date<=monday();
  const q=trpc.admin.analytics.weeklyTopNovels.useQuery({weekStart:week},{enabled:open,retry:false,staleTime:30000});
  function choose(s:string){setDate(s);setWeek(s);}
  return <Card className="p-3 space-y-3 min-w-0">
    <div className="flex flex-wrap justify-between items-center gap-2"><div><h2 className="text-sm font-semibold">นิยายยอดนิยมประจำสัปดาห์</h2><p className="text-xs text-muted-foreground">ยอดซื้อสุทธิที่มีหลักฐาน · ไม่รวมยอดเติมเงินและสิทธิ์ฟรี</p></div><Button size="sm" variant="outline" onClick={()=>setOpen(x=>!x)}>{open?"ปิดอันดับรายสัปดาห์":"ดูอันดับรายสัปดาห์"}</Button></div>
    {open&&<>
      <div className="flex flex-wrap items-end gap-2">
        <Button size="sm" variant="outline" onClick={()=>choose(monday())}>สัปดาห์นี้</Button>
        <Button size="sm" variant="outline" onClick={()=>choose(monday(-1))}>สัปดาห์ก่อน</Button>
        <label className="text-xs">วันจันทร์เริ่มสัปดาห์<Input type="date" aria-label="วันจันทร์เริ่มสัปดาห์" max={monday()} value={date} onChange={e=>setDate(e.target.value)} className="h-8 w-auto"/></label>
        <Button size="sm" disabled={!valid} onClick={()=>setWeek(date)}>ดูสัปดาห์</Button>
      </div>
      {!valid&&<p className="text-xs text-muted-foreground">เลือกวันที่เป็นวันจันทร์และไม่เกินสัปดาห์ปัจจุบัน</p>}
      {q.isFetching?<p role="status" className="text-xs">กำลังคำนวณอันดับ</p>:q.isError?<p role="alert" className="text-xs text-red-600">โหลดอันดับไม่สำเร็จ</p>:q.data&&<>
        <p className="text-xs text-muted-foreground">{q.data.weekStart} – {q.data.weekEnd} · คำนวณย้อนหลังจากหลักฐานปัจจุบัน ไม่ใช่ Snapshot ที่ล็อกถาวร</p>
        {!!q.data.issues.length&&<p role="status" className="text-xs text-amber-700 dark:text-amber-300">พบ {q.data.issues.length} ประเภทข้อมูลที่ต้องตรวจสอบในรายงานการเงิน ({q.data.issues.reduce((s,i)=>s+i.count,0)} รายการ) ดูรายละเอียดในรายงานยอดขาย</p>}
        <div className="overflow-x-auto"><table className="w-full text-xs"><thead className="bg-muted"><tr>{["อันดับ","นิยาย","สถานะเผยแพร่","ยอดซื้อสุทธิ (บาท)","ผู้ซื้อ","รายการซื้อ"].map((s,i)=><th key={s} className={"p-2 "+(i<3?"text-left":"text-right")}>{s}</th>)}</tr></thead>
        <tbody className="divide-y">{q.data.novels.map(n=><tr key={n.novelId}><td className="p-2">{n.rank}</td><td className="p-2">{n.title}</td><td className="p-2">{n.publicationStatus==="published"?"เผยแพร่":n.publicationStatus==="archived"?"เก็บถาวร":"ไม่พบข้อมูล"}</td><td className="p-2 text-right tabular-nums">{money(n.net)}</td><td className="p-2 text-right">{n.buyers}</td><td className="p-2 text-right">{n.purchaseCount}</td></tr>)}</tbody></table></div>
        {!q.data.novels.length&&<p className="text-xs text-muted-foreground">ไม่มียอดซื้อที่เข้าเกณฑ์</p>}
      </>}
    </>}
  </Card>;
}

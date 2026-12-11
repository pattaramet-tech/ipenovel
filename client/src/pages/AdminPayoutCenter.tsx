import {useState} from "react";
import {trpc} from "@/lib/trpc";
import {Card} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {formatAuthorMoney} from "./authorMoney";
import {filterCenter,type CenterStatus} from "@shared/authorPayoutCenter";
const labels:Record<CenterStatus,string>={eligible:"เข้าเกณฑ์รอบจ่าย",carry_forward:"สะสมยอด",held:"พักจ่าย",negative:"ยอดติดลบ",empty:"ยังไม่มียอดปิดงวด"};
const pageSize=20;
export default function AdminPayoutCenter({accountId,onSelect,onFallback,recordOnly=false}:{accountId:number;onSelect:(id:number)=>void;onFallback:()=>void;recordOnly?:boolean}){
 const q=trpc.authorPayout.center.useQuery({expectedAccountId:accountId},{gcTime:0,staleTime:0,retry:false,refetchOnMount:"always",refetchOnWindowFocus:false});
 const [search,setSearch]=useState(""),[status,setStatus]=useState<CenterStatus|"all">(recordOnly?"all":"eligible"),[sort,setSort]=useState<"amount_desc"|"amount_asc"|"name">("amount_desc"),[page,setPage]=useState(0);
 if(q.isError)return <Card className="p-4 space-y-2"><p role="alert">โหลดรายการไม่สำเร็จ</p><Button onClick={()=>void q.refetch()}>ลองใหม่</Button><Button variant="outline" onClick={onFallback}>เปิดคิวตรวจสอบเดิม</Button></Card>;
 if(q.isFetching||!q.data)return <p role="status">กำลังโหลด...</p>;
 const d=q.data,s=d.summary;
 if(d.scopeExceeded)return <Card className="p-4 space-y-2"><p role="alert">จำนวนผู้เขียนเกิน {d.limit} ราย ไม่สามารถรับรองยอดรวมได้</p><Button variant="outline" onClick={onFallback}>เปิดคิวตรวจสอบเดิม</Button></Card>;
 const source=recordOnly?d.rows.filter(r=>r.activeStatus==="approved"):d.rows;
 const rows=filterCenter(source,search,status,sort),last=Math.max(0,Math.ceil(rows.length/pageSize)-1),current=Math.min(page,last);
 const money=(v:string|undefined)=>v===undefined?"—":formatAuthorMoney(v);
 return <section className="space-y-3 min-w-0" aria-label="ภาพรวมยอดจ่าย">
 <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">{recordOnly?"รายการอนุมัติที่รอบันทึกผลโอน":"ภาพรวมยอดจ่ายนักเขียน"}</h2><Button variant="outline" onClick={()=>void q.refetch()}>รีเฟรชภาพรวม</Button></div>
 <p className="text-sm">รอบจ่าย {d.schedule.nextPayoutDate} (เวลาไทย) · {d.policyEnabled?"เปิดนโยบายบันทึกจ่าย":"ปิดนโยบายบันทึกจ่าย"}</p>
 <p className="text-xs text-muted-foreground">ยอดสุทธิจากใบปิดงวดที่ยังไม่บันทึกจ่ายเท่านั้น ไม่รวมรายได้ที่ยังไม่ปิดงวดหรือยอดย้อนหลัง และไม่ใช่ยอดพร้อมโอนจริง</p>
 {!s?.totals&&<p role="alert">มีรายการเกินขอบเขตใบปิดงวด ไม่แสดงยอดรวมบางส่วน</p>}
 <div className="grid grid-cols-2 lg:grid-cols-3 gap-2">
 {[
 ["ยอดเข้าเกณฑ์รอบจ่าย",money(s?.totals?.eligible)],
 ["ยอดสุทธิสะสม",money(s?.totals?.accumulated)],
 ["ยอดพักจ่าย",money(s?.totals?.held)],
 ["ยอดสะสมต่ำกว่าขั้นต่ำ",money(s?.totals?.carryForward)],
 ["ยอดติดลบ",money(s?.totals?.negative)],
 ["ผู้เข้าเกณฑ์",s?.eligibleCount==null?"—":String(s.eligibleCount)]
 ].map(([label,value])=><Card className="p-3 min-w-0" key={label}><p className="text-xs text-muted-foreground">{label}</p><p className="text-lg font-semibold break-all tabular-nums">{value}</p></Card>)}
 </div>
 <div className="grid gap-2 sm:grid-cols-3">
 <label className="text-sm min-w-0">ค้นหานักเขียน<input className="block w-full rounded border bg-background p-2" value={search} maxLength={100} onChange={e=>{setSearch(e.target.value);setPage(0)}} placeholder="ชื่อ นามปากกา หรือ ID"/></label>
 <label className="text-sm min-w-0">สถานะ<select className="block w-full rounded border bg-background p-2" value={status} onChange={e=>{setStatus(e.target.value as typeof status);setPage(0)}}><option value="all">ทั้งหมด</option>{Object.entries(labels).map(([v,n])=><option key={v} value={v}>{n}</option>)}</select></label>
 <label className="text-sm min-w-0">เรียงลำดับ<select className="block w-full rounded border bg-background p-2" value={sort} onChange={e=>{setSort(e.target.value as typeof sort);setPage(0)}}><option value="amount_desc">ยอดมากไปน้อย</option><option value="amount_asc">ยอดน้อยไปมาก</option><option value="name">ชื่อ</option></select></label>
 </div>
 <p className="text-sm">{rows.length} / {d.rows.length} ราย · ยอดรวมด้านบนไม่เปลี่ยนตามตัวกรอง</p>
 {rows.length===0?<Card className="p-4">ไม่มีนักเขียนในคิวตรวจสอบยอดจ่าย</Card>:<div className="overflow-x-auto rounded-lg border" role="region" aria-label="ตารางยอดจ่ายนักเขียน" tabIndex={0}>
  <table className="w-full min-w-[690px] text-sm">
   <thead className="bg-muted/50 text-left"><tr><th className="p-3">นักเขียน</th><th className="p-3 text-right">ยอดคงค้าง</th><th className="p-3">สถานะ</th><th className="p-3 text-right">ใบปิดงวด</th><th className="p-3">ขั้นตอนถัดไป</th></tr></thead>
   <tbody className="divide-y">{rows.slice(current*pageSize,(current+1)*pageSize).map(r=><tr key={r.userId} className="align-middle hover:bg-muted/30">
    <td className="p-3 font-medium"><span className="break-words">#{r.userId} {r.penName??r.name??"ไม่มีชื่อ"}</span></td>
    <td className="p-3 text-right font-semibold tabular-nums whitespace-nowrap">{r.amountSatang===null?"ยอดเกินขอบเขต":formatAuthorMoney(r.amountSatang)}</td>
    <td className="p-3"><span className="text-xs">{labels[r.status]}</span>{r.activeStatus&&<p className="text-xs text-muted-foreground">มีรายการรอดำเนินการ</p>}</td>
    <td className="p-3 text-right tabular-nums">{r.amountSatang===null?"เกิน 1,000":r.unpaidCount}</td>
    <td className="p-3"><Button variant="outline" size="sm" onClick={()=>onSelect(r.userId)}>ตรวจรายละเอียด</Button></td>
   </tr>)}</tbody>
  </table>
 </div>}
 <div className="flex flex-wrap gap-2 items-center"><Button variant="outline" disabled={current===0} onClick={()=>setPage(current-1)}>ก่อนหน้า</Button><span className="text-sm">{current+1} / {last+1}</span><Button variant="outline" disabled={current>=last} onClick={()=>setPage(current+1)}>ถัดไป</Button></div>
 </section>;
}

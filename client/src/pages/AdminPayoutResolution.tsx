import {useState} from "react";
import {Link} from "wouter";
import {trpc} from "@/lib/trpc";
import {Button} from "@/components/ui/button";
import {Card} from "@/components/ui/card";
import {formatAuthorMoney} from "./authorMoney";
import AdminAuthorProfilePanel from "./AdminAuthorProfilePanel";
import {RESOLUTION_REASONS,resolutionReasonInfo,resolutionStatusLabels,resolutionActionLabels,summarizeResolution,filterResolution,type ResolutionAction,type ResolutionReason,type ResolutionStatus} from "@shared/authorPayoutResolution";

const money=(v:string|null)=>v===null?"ตรวจสอบยอดไม่ได้":formatAuthorMoney(v);
const pageSize=20;
export default function AdminPayoutResolution({accountId,onAction}:{accountId:number;onAction:(action:ResolutionAction,userId:number,reason:ResolutionReason)=>void}){
 const q=trpc.authorPayout.center.useQuery({expectedAccountId:accountId},{gcTime:0,staleTime:0,retry:false,refetchOnMount:"always",refetchOnWindowFocus:false});
 const [search,setSearch]=useState(""),[status,setStatus]=useState<ResolutionStatus|"all">("all"),[reason,setReason]=useState<ResolutionReason|"all">("all"),[sort,setSort]=useState<"amount_desc"|"amount_asc"|"name">("amount_desc"),[page,setPage]=useState(0),[profile,setProfile]=useState<number|null>(null);
 const refresh=()=>{setProfile(null);void q.refetch()};
 const resetPage=()=>{setPage(0);setProfile(null)};
 if(q.isError)return <Card className="p-3 space-y-2"><p role="alert">โหลดสถานะพักจ่ายไม่สำเร็จ</p><Button onClick={refresh}>ลองใหม่</Button></Card>;
 if(q.isFetching||!q.data)return <p role="status">กำลังโหลดสถานะล่าสุด...</p>;
 const d=q.data;
 if(d.scopeExceeded)return <Card className="p-3 space-y-2"><p role="alert">นักเขียนเกิน {d.limit} ราย ระบบยังรับรองยอดรวมไม่ได้ กรุณาใช้คิวตรวจสอบเดิม</p><Button onClick={refresh}>โหลดสถานะล่าสุด</Button></Card>;
 if(d.rows.some(r=>!r.resolution))return <Card className="p-3"><p role="alert">ข้อมูลสาเหตุไม่ครบ กรุณาโหลดสถานะล่าสุด</p><Button onClick={refresh}>ลองใหม่</Button></Card>;
 const summary=summarizeResolution(d.rows),rows=filterResolution(d.rows,search,status,reason,sort);
 const last=Math.max(0,Math.ceil(rows.length/pageSize)-1),current=Math.min(page,last);
 return <section className="space-y-3 min-w-0" aria-label="จัดการยอดพักจ่าย">
   <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">จัดการยอดพักจ่ายนักเขียน</h2><Button variant="outline" onClick={refresh}>โหลดสถานะล่าสุด</Button></div>
   <p className="text-sm">รอบจ่ายตามปฏิทิน {d.schedule.nextPayoutDate} (เวลาไทย) · {d.policyEnabled?"เปิดนโยบายบันทึกจ่าย":"ปิดนโยบายบันทึกจ่าย"}</p>
   <p className="text-xs text-muted-foreground">สรุปยอดสุทธิจากใบปิดงวดที่ยังไม่บันทึกจ่าย ไม่ใช่ยอดพร้อมโอน ไม่รวมยอดรายได้ยังไม่ปิดงวดหรือยอดย้อนหลัง แต่ละบัญชีอยู่ในสาเหตุหลักเพียงกลุ่มเดียว สาเหตุร่วมค้นหาได้โดยไม่เพิ่มยอดรวม</p>
   <Card className="p-3 space-y-1"><p>นักเขียน {summary.authorCount} ราย · ยอดสุทธิรวมใบปิดงวด</p><p className="font-semibold break-all">{money(summary.amountSatang)}</p>{summary.unknownCount>0&&<p role="alert">ยอดรวมไม่ครบ {summary.unknownCount} บัญชี ไม่แสดงยอดบางส่วนเป็นยอดรวม</p>}</Card>
   <div className="grid grid-cols-2 lg:grid-cols-3 gap-2">
   {summary.groups.map(g=><Card key={g.reason} className="p-3 space-y-1 min-w-0"><p className="text-xs break-words">{resolutionReasonInfo[g.reason].label}</p><p className="font-semibold break-all">{money(g.amountSatang)}</p><p className="text-xs">{g.count} ราย (สาเหตุหลัก){g.unknownCount>0?" · ยอดไม่ครบ "+g.unknownCount+" ราย":""}</p><Button size="sm" variant="outline" className="whitespace-normal h-auto" onClick={()=>{setReason(g.reason);setStatus("all");setSearch("");resetPage()}}>ดูบัญชีที่เกี่ยวข้อง</Button></Card>)}
   </div>
   <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
    <label className="text-sm min-w-0">ค้นหานักเขียน<input aria-label="ค้นหานักเขียนพักจ่าย" className="block w-full rounded border bg-background p-2" value={search} maxLength={100} placeholder="ชื่อ นามปากกา หรือ ID" onChange={e=>{setSearch(e.target.value);resetPage()}}/></label>
    <label className="text-sm min-w-0">สถานะ<select aria-label="สถานะพักจ่าย" className="block w-full rounded border bg-background p-2" value={status} onChange={e=>{setStatus(e.target.value as typeof status);resetPage()}}><option value="all">ทั้งหมด</option>{Object.entries(resolutionStatusLabels).map(([v,n])=><option key={v} value={v}>{n}</option>)}</select></label>
    <label className="text-sm min-w-0">สาเหตุ (รวมสาเหตุร่วม)<select aria-label="สาเหตุพักจ่าย" className="block w-full rounded border bg-background p-2" value={reason} onChange={e=>{setReason(e.target.value as typeof reason);resetPage()}}><option value="all">ทั้งหมด</option>{RESOLUTION_REASONS.map(r=><option key={r} value={r}>{resolutionReasonInfo[r].label}</option>)}</select></label>
    <label className="text-sm min-w-0">เรียงลำดับ<select aria-label="เรียงลำดับพักจ่าย" className="block w-full rounded border bg-background p-2" value={sort} onChange={e=>{setSort(e.target.value as typeof sort);resetPage()}}><option value="amount_desc">ยอดมากไปน้อย</option><option value="amount_asc">ยอดน้อยไปมาก</option><option value="name">ชื่อ</option></select></label>
   </div>
   <p className="text-sm">{rows.length} / {d.rows.length} ราย · ยอดรวมไม่เปลี่ยนตามตัวกรอง</p>
   {rows.length===0?<Card className="p-3">ไม่มีรายการตรงตัวกรอง</Card>:<div className="grid gap-2 sm:grid-cols-2">
    {rows.slice(current*pageSize,(current+1)*pageSize).map(r=>{
      const info=r.resolution,actions=new Map<ResolutionAction,ResolutionReason>();
      for(const reason of info.reasons){const action=resolutionReasonInfo[reason].action;if(action&&!actions.has(action))actions.set(action,reason)}
      if(actions.has("refund"))actions.set("adjustment",actions.get("refund")!);
      if(!actions.has("detail")&&!info.reasons.includes("ACCOUNT_MERGE_GUARD")&&!info.reasons.includes("MULTIPLE_ACTIVE_REVIEWS"))actions.set("detail",info.primaryReason);
      return <Card className="p-3 min-w-0 space-y-2" key={r.userId}>
       <div className="flex flex-wrap justify-between gap-1"><p className="font-semibold break-all">#{r.userId} {r.penName??r.name??"ไม่มีชื่อ"}</p><span className="text-xs">{resolutionStatusLabels[info.status]}</span></div>
       <p className="font-semibold break-all">{money(r.amountSatang)}</p>
       <p className="text-xs">{r.amountSatang===null?"จำนวนใบปิดงวดเกินขอบเขต":r.unpaidCount+" ใบปิดงวด"}{r.activeStatus?" · มีรายการตรวจสอบค้าง":""}</p>
       {info.unsettledSaleCount>0&&<p className="text-xs">รายการขายงวดที่สิ้นสุดยังไม่อยู่ในใบปิดงวด {info.unsettledSaleCount} รายการ (ไม่ใช่ยอดค้างจ่าย)</p>}
       <div className="space-y-1">{info.reasons.map((reason,i)=><div key={reason} className="text-xs break-words"><p className="font-medium">{i===0?"สาเหตุหลัก: ":"สาเหตุร่วม: "}{resolutionReasonInfo[reason].label}</p><p>{resolutionReasonInfo[reason].guidance}</p></div>)}</div>
       <div className="flex flex-wrap gap-2">{Array.from(actions).map(([action,reason])=>action==="account"?<Link key={action} href="/admin/account-recovery" className="underline text-sm self-center">{resolutionActionLabels[action]}</Link>:<Button key={action} variant="outline" size="sm" className="whitespace-normal h-auto" onClick={()=>{if(action==="bank")setProfile(r.userId);else onAction(action,r.userId,reason)}}>{resolutionActionLabels[action]}</Button>)}</div>
      </Card>;
    })}
   </div>}
   {profile!==null&&<AdminAuthorProfilePanel key={accountId+":"+profile} accountId={accountId} userId={profile} close={refresh}/>}
   <div className="flex flex-wrap gap-2 items-center"><Button variant="outline" disabled={current===0} onClick={()=>{setProfile(null);setPage(current-1)}}>ก่อนหน้า</Button><span>{current+1} / {last+1}</span><Button variant="outline" disabled={current>=last} onClick={()=>{setProfile(null);setPage(current+1)}}>ถัดไป</Button></div>
 </section>;
}

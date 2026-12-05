import {useState} from "react";
import {trpc} from "@/lib/trpc";
import {Card} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
type Rule={type:"flat"|"percentage";value:string;cap:string;minimum:string};
type Campaign={month:string;name:string;startDate:string;endDate:string;selected:{userId:number;rule:Rule}[]};
const day=()=>new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Bangkok",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
const lastMonth=()=>{const [y,m]=day().split("-").map(Number);return new Date(Date.UTC(y,m-2,1)).toISOString().slice(0,7);};
const futureDay=(days:number)=>new Date(Date.parse(day()+"T00:00:00Z")+days*86400000).toISOString().slice(0,10);
const fmt=(n:number)=>(n/100).toLocaleString("th-TH",{minimumFractionDigits:2,maximumFractionDigits:2});
const blank:Rule={type:"percentage",value:"",cap:"",minimum:"0"};
const reasons:Record<string,string>={ACCOUNT_MISSING:"ไม่พบบัญชี",ACCOUNT_NOT_CUSTOMER:"ไม่ใช่บัญชีลูกค้า",ACCOUNT_MERGE_REVIEW:"ต้องตรวจ Account Merge",ALREADY_ISSUED:"ได้รับรางวัลเดือนนี้แล้ว",FINANCIAL_EVIDENCE_INCOMPLETE:"ยังมีรายการการเงินต้องตรวจสอบ",INVALID_CAMPAIGN_DATE:"วันเริ่มหรือหมดอายุไม่ถูกต้อง",RECIPIENT_NOT_IN_TOP10:"รายชื่อไม่ตรงอันดับล่าสุด",CAMPAIGN_PREVIEW_STALE:"ข้อมูลเปลี่ยน กรุณาตรวจ Preview ใหม่",CAMPAIGN_APPLY_FAILED_REPREVIEW:"ออกคูปองไม่สำเร็จ กรุณาตรวจประวัติและ Preview ใหม่",CAMPAIGN_NOT_ELIGIBLE:"ยังไม่ผ่านเงื่อนไข",CAMPAIGN_MONTH_NOT_CLOSED:"ต้องเป็นเดือนที่สิ้นสุดแล้ว"};
export default function CustomerCouponCampaign(){
  const [open,setOpen]=useState(false);
  const [month,setMonth]=useState(lastMonth);
  const [name,setName]=useState("รางวัลลูกค้าประจำ");
  const [startDate,setStart]=useState(day),[endDate,setEnd]=useState(()=>futureDay(30));
  const [rules,setRules]=useState<Record<number,Rule>>({});
  const [globalRule,setGlobalRule]=useState<Rule>(blank);
  const [request,setRequest]=useState<Campaign|null>(null);
  const [confirm,setConfirm]=useState(false);
  const [reconciled,setReconciled]=useState(false);
  const [result,setResult]=useState("");
  const utils=trpc.useUtils();
  const validMonth=/^\d{4}-(0[1-9]|1[0-2])$/.test(month)&&month<=lastMonth()&&month>="2000-01";
  const discovery=trpc.admin.analytics.couponCampaignPreview.useQuery({month,name:name.trim()||"รางวัลลูกค้าประจำ",startDate,endDate,selected:[]},{enabled:open&&validMonth&&!!startDate&&!!endDate,retry:false});
  const history=trpc.admin.analytics.couponCampaignHistory.useQuery({month},{enabled:open&&validMonth,retry:false});
  const preview=trpc.admin.analytics.couponCampaignPreview.useQuery(request??{month,name,startDate,endDate,selected:[]},{enabled:request!==null,retry:false,staleTime:Infinity,refetchOnWindowFocus:false,refetchOnReconnect:false});
  const apply=trpc.admin.analytics.couponCampaignApply.useMutation({onSuccess:async data=>{setResult(data.replayed?"คำขอนี้ดำเนินการแล้ว ไม่สร้างเพิ่ม":"สร้างคูปอง "+data.count+" รายการ");setRequest(null);setRules({});setConfirm(false);setReconciled(false);await utils.admin.analytics.couponCampaignPreview.invalidate();await utils.admin.analytics.couponCampaignHistory.invalidate();}});
  function invalidate(){setRequest(null);setConfirm(false);setReconciled(false);setResult("");apply.reset();}
  function choose(id:number,checked:boolean){invalidate();setRules(old=>{const next={...old};if(checked)next[id]={...globalRule};else delete next[id];return next;});}
  function changeRule(id:number,rule:Rule){invalidate();setRules(old=>({...old,[id]:rule}));}
  function populate(){invalidate();const next:Record<number,Rule>={};for(const r of discovery.data?.recipients??[])if(!r.reason)next[r.userId]={...globalRule};setRules(next);}
  function applyGroupPreset(){invalidate();const next:Record<number,Rule>={};for(const r of discovery.data?.recipients??[])if(!r.reason)next[r.userId]={type:"percentage",value:r.rank===1?"20":r.rank<=3?"15":"10",cap:globalRule.cap,minimum:globalRule.minimum};setRules(next);}
  const selected=Object.entries(rules).map(([id,rule])=>({userId:Number(id),rule:{...rule,cap:rule.type==="flat"?rule.value:rule.cap}}));
  const validRule=(r:Rule)=>/^\d{1,8}(\.\d{1,2})?$/.test(r.value)&&Number(r.value)>0&&(/^\d{1,8}(\.\d{1,2})?$/.test(r.minimum))&&(r.type==="flat"||Number(r.value)<=100&&/^\d{1,8}(\.\d{1,2})?$/.test(r.cap)&&Number(r.cap)>0);
  const canPreview=validMonth&&name.trim().length>0&&selected.length>0&&selected.every(s=>validRule(s.rule))&&!!startDate&&!!endDate&&startDate<=endDate;
  function ruleFields(rule:Rule,change:(r:Rule)=>void,label:string){return <div className="flex flex-wrap gap-1.5 items-end">
    <label className="text-xs">ประเภท<select aria-label={label+" ประเภท"} className="block border rounded bg-background h-8 px-1" value={rule.type} onChange={e=>change({...rule,type:e.target.value as Rule["type"]})}><option value="percentage">เปอร์เซ็นต์</option><option value="flat">บาท</option></select></label>
    <label className="text-xs">ส่วนลด<Input aria-label={label+" ส่วนลด"} type="number" min="0.01" step="0.01" className="w-24 h-8" value={rule.value} onChange={e=>change({...rule,value:e.target.value})}/></label>
    {rule.type==="percentage"&&<label className="text-xs">สูงสุด (บาท)<Input aria-label={label+" เพดาน"} type="number" min="0.01" step="0.01" className="w-24 h-8" value={rule.cap} onChange={e=>change({...rule,cap:e.target.value})}/></label>}
    <label className="text-xs">ซื้อขั้นต่ำ<Input aria-label={label+" ขั้นต่ำ"} type="number" min="0" step="0.01" className="w-24 h-8" value={rule.minimum} onChange={e=>change({...rule,minimum:e.target.value})}/></label>
  </div>;}
  return <Card className="p-3 space-y-3 min-w-0">
    <div className="flex flex-wrap justify-between items-center gap-2"><div><h2 className="font-semibold text-sm">แคมเปญคูปองลูกค้าประจำ</h2><p className="text-xs text-muted-foreground">รางวัลเฉพาะบัญชี ใช้ครั้งเดียว ไม่แจกอัตโนมัติ</p></div><Button size="sm" variant={open?"outline":"default"} onClick={()=>setOpen(!open)}>{open?"ซ่อนแคมเปญ":"จัดการแคมเปญ"}</Button></div>
    {open&&<fieldset disabled={apply.isPending} className="space-y-3 min-w-0">
      <div className="flex flex-wrap gap-2 items-end">
        <label className="text-xs">เดือนรางวัล<Input aria-label="เดือนรางวัล" type="month" max={lastMonth()} value={month} onChange={e=>{invalidate();setRules({});setMonth(e.target.value);}} className="w-auto h-8"/></label>
        <label className="text-xs">ชื่อแคมเปญ<Input aria-label="ชื่อแคมเปญ" maxLength={100} value={name} onChange={e=>{invalidate();setName(e.target.value);}} className="h-8"/></label>
        <label className="text-xs">เริ่มใช้<Input aria-label="วันเริ่มใช้" type="date" min={day()} value={startDate} onChange={e=>{invalidate();setStart(e.target.value);}} className="w-auto h-8"/></label>
        <label className="text-xs">ใช้ถึง (รวมวันนี้)<Input aria-label="วันหมดอายุ" type="date" min={startDate} value={endDate} onChange={e=>{invalidate();setEnd(e.target.value);}} className="w-auto h-8"/></label>
      </div>
      <p className="text-xs text-muted-foreground">ใช้เงินซื้อโดยตรง + เงินเติมจริง เดือนที่ปิดแล้ว เวลาไทย 00:00 ถึงสิ้นวันหมดอายุ · ไม่ใช่ยอดรับรองธนาคาร</p>
      {!validMonth&&<p role="alert" className="text-sm text-destructive">เลือกเดือนย้อนหลังที่สิ้นสุดแล้ว</p>}
      {discovery.isLoading&&<p role="status">กำลังตรวจอันดับลูกค้า...</p>}
      {discovery.isError&&<p role="alert" className="text-sm text-destructive">{reasons[discovery.error.message]??"โหลดแคมเปญไม่สำเร็จ"}</p>}
      {discovery.data&&<>
        {discovery.data.globalIssues.map(i=><p key={i} className="text-sm border rounded p-2">{reasons[i]??i}</p>)}
        <p className="text-xs">ตั้งค่ากลุ่มก่อนเลือกผู้รับ (ไม่มีค่าอัตราส่วนลดอัตโนมัติ)</p>
        {ruleFields(globalRule,r=>{invalidate();setGlobalRule(r);},"กลุ่ม")}
        <div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" onClick={populate}>เลือกผู้มีสิทธิ์ทั้งหมด</Button><Button size="sm" variant="outline" onClick={applyGroupPreset}>ตัวอย่าง 20 / 15 / 10%</Button><Button size="sm" variant="ghost" onClick={()=>{invalidate();setRules({});}}>ล้างการเลือก</Button></div>
        <div className="overflow-x-auto"><table className="w-full text-xs whitespace-nowrap"><thead className="bg-muted"><tr>{["เลือก","อันดับ","ลูกค้า","เงินซื้อโดยตรง","เติมเงินจริง","ส่วนลดเดิม","ประวัติรางวัล","สถานะ","เงื่อนไข"].map(l=><th key={l} className="text-left px-2 py-2">{l}</th>)}</tr></thead><tbody className="divide-y">
          {discovery.data.recipients.map(r=><tr key={r.userId}><td className="px-2 py-2"><input aria-label={"เลือกบัญชี "+r.userId} type="checkbox" disabled={!!r.reason} checked={!!rules[r.userId]} onChange={e=>choose(r.userId,e.target.checked)}/></td><td>{r.rank}</td><td className="px-2">{r.name??"ไม่ระบุชื่อ"} <span className="text-muted-foreground">#{r.userId}</span></td><td>{fmt(r.directOrders)}</td><td>{fmt(r.topupPrincipal)}</td><td>{fmt(r.pointsDiscount+r.couponDiscount)}</td><td>{r.priorAwards} ครั้ง / ใช้ {r.priorUsed}</td><td>{r.reason?reasons[r.reason]??r.reason:"พร้อมตรวจ"}</td><td className="px-2 py-1">{rules[r.userId]?ruleFields(rules[r.userId],rule=>changeRule(r.userId,rule),"บัญชี "+r.userId):"—"}</td></tr>)}
        </tbody></table></div>
        {!discovery.data.recipients.length&&<p className="text-xs text-muted-foreground">ไม่พบลูกค้าในเดือนนี้</p>}
        <Button disabled={!canPreview} size="sm" onClick={()=>{setConfirm(false);setReconciled(false);apply.reset();const next={month,name,startDate,endDate,selected};void utils.admin.analytics.couponCampaignPreview.invalidate(next);setRequest(next);}}>ตรวจ Preview ({selected.length})</Button>
      </>}
      {request&&<div className="border rounded p-3 space-y-2">
        <h3 className="font-medium text-sm">ตรวจสอบก่อนออกคูปอง</h3>
        {preview.isFetching&&<p role="status">กำลังคำนวณ Preview...</p>}
        {preview.isError&&<p role="alert">{reasons[preview.error.message]??"ตรวจ Preview ไม่สำเร็จ"}</p>}
        {preview.data&&!preview.isError&&!preview.isFetching&&<>
          <p className="text-sm">สร้างได้ {preview.data.createCount} รายการ · งบประมาณที่เสนอ ฿{fmt(preview.data.budget)}</p>
          <div className="overflow-x-auto"><table className="w-full text-xs whitespace-nowrap"><tbody>{preview.data.recipients.filter(r=>r.rule).map(r=><tr key={r.userId}><td className="py-1">#{r.userId} {r.name}</td><td>{r.rule!.type==="percentage"?fmt(r.rule!.value)+"%":fmt(r.rule!.value)+" บาท"}</td><td>สูงสุด {fmt(r.rule!.cap)}</td><td>ขั้นต่ำ {fmt(r.rule!.minimum)}</td><td>{r.reason?reasons[r.reason]??r.reason:"พร้อมตรวจ"}</td></tr>)}</tbody></table></div>
          {preview.data.globalIssues.map(i=><p key={i} role="status" className="text-xs">{reasons[i]??i}</p>)}
          <label className="flex gap-2 items-center text-xs"><input type="checkbox" checked={reconciled} onChange={e=>setReconciled(e.target.checked)}/> ยืนยันว่ากระทบยอดเงินจริงและตรวจสิทธิ์ผู้รับแล้ว (ระบบไม่ได้ตรวจธนาคารแทนผู้ดูแล)</label>
          <label className="flex gap-2 items-center text-xs"><input type="checkbox" checked={confirm} onChange={e=>setConfirm(e.target.checked)}/> ยืนยันรายชื่อ เงื่อนไข และงบประมาณข้างต้น</label>
          <Button size="sm" disabled={!preview.data.canApply||!reconciled||!confirm||apply.isPending} onClick={()=>apply.mutate({campaign:request,planHash:preview.data!.planHash,confirmed:true,financialReconciled:true})}>ยืนยันออกคูปอง</Button>
        </>}
      </div>}
      {apply.isError&&<p role="alert" className="text-sm text-destructive">{reasons[apply.error.message]??apply.error.message}</p>}
      {result&&<p role="status" className="text-sm">{result}</p>}
      <div className="space-y-2"><h3 className="font-medium text-sm">ประวัติแคมเปญเดือน {month}</h3>
        {history.isError&&<p role="alert">โหลดประวัติไม่สำเร็จ</p>}
        {history.data?.campaigns.map(c=><div key={c.planHash} className="border rounded p-2 text-xs"><p className="font-semibold">{c.name} · ผู้สร้าง #{c.createdByAdminId}</p><p>{new Date(c.createdAt*1000).toLocaleString("th-TH",{timeZone:"Asia/Bangkok"})} · ออก {c.issued} · ใช้ {c.used} · ยังไม่ใช้ {c.unused} · รอเริ่ม {c.scheduled} · ผูกออเดอร์ {c.reserved} · หมดอายุ {c.expired} · ต้องตรวจ {c.unknown}</p><p>งบสูงสุด ฿{fmt(c.budget)} · ส่วนลดใช้จริง ฿{fmt(c.actualDiscount)} · ภาระส่วนลดที่เหลือ ฿{fmt(c.remainingBudget)}</p><details><summary>ผู้รับและสถานะ</summary>{c.recipients.map(r=><p key={r.couponId}>คูปอง #{r.couponId} · บัญชีเดิม #{r.originalUserId} → #{r.ownerUserId} · {r.state} · ใช้ ฿{fmt(r.actualDiscount)}</p>)}</details></div>)}
        {history.data?.campaigns.length===0&&<p className="text-xs text-muted-foreground">ยังไม่มีแคมเปญเดือนนี้</p>}
      </div>
    </fieldset>}
  </Card>;
}

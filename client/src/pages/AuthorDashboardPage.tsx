import {useState} from "react";
import {Link} from "wouter";
import {useAuth} from "@/_core/hooks/useAuth";
import {trpc} from "@/lib/trpc";
import {Button} from "@/components/ui/button";
import {Card} from "@/components/ui/card";

const options={gcTime:0,staleTime:0,refetchOnMount:"always" as const,retry:false};
export function formatAuthorMoney(satang:string){
  const n=BigInt(satang),negative=n<BigInt(0),v=(negative?-n:n).toString().padStart(3,"0");
  return (negative?"−":"")+"฿"+v.slice(0,-2).replace(/\B(?=(\d{3})+(?!\d))/g,",")+"."+v.slice(-2);
}
const sourceName=(s:string|null)=>s==="wallet_chapter"?"รายบท (ซื้อโดยตรง)":s==="order_item"?"ผ่านคำสั่งซื้อ (รวมแพ็ก/อัปเกรด)":"รวมทุกแหล่ง";
function previousPeriod(start:string){
  if(start.endsWith("-16"))return start.slice(0,7)+"-01";
  const [y,m]=start.split("-").map(Number);
  return new Date(Date.UTC(y,m-2,16)).toISOString().slice(0,10);
}
function Metric({label,value}:{label:string;value:string|number}){
  return <Card className="min-w-0 p-4"><p className="text-sm text-muted-foreground">{label}</p><p className="mt-2 break-all text-xl font-semibold tabular-nums sm:text-2xl">{value}</p></Card>;
}
function ErrorNotice({retry}:{retry:()=>unknown}){
  return <div role="alert" className="rounded border p-3 text-sm">โหลดข้อมูลไม่สำเร็จ <Button size="sm" variant="outline" onClick={()=>void retry()}>ลองใหม่</Button></div>;
}
function NovelSales({accountId,periodStart}:{accountId:number;periodStart:string}){
  const [novelId,setNovelId]=useState<number|undefined>();
  const [cursor,setCursor]=useState<number|undefined>();
  const [previous,setPrevious]=useState<(number|undefined)[]>([]);
  const query=trpc.authorDashboard.novels.useQuery({expectedAccountId:accountId,periodStart,afterId:cursor,novelId},options);
  const switchNovel=(id:number|undefined)=>{setNovelId(id);setCursor(undefined);setPrevious([]);};
  return <section className="space-y-3" aria-label="รายได้แยกตามนิยาย">
    <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-lg font-semibold">{novelId===undefined?"รายได้แยกตามนิยาย":"รายได้แยกตามตอนและแพ็ก"}</h2>{novelId!==undefined&&<Button variant="outline" onClick={()=>switchNovel(undefined)}>กลับไปรายชื่อนิยาย</Button>}</div>
    {query.isError?<ErrorNotice retry={query.refetch}/>:query.isFetching||!query.data||query.data.accountId!==accountId||query.data.periodStart!==periodStart?<p role="status">กำลังโหลดรายได้...</p>:<>
      {!query.data.rows.length?<Card className="p-4 text-sm">ยังไม่มีรายการในงวดนี้</Card>:<div className="grid gap-2 sm:grid-cols-2">{query.data.rows.map(r=><Card className="min-w-0 space-y-2 p-4" key={r.id+":"+r.sourceType}>
        <div className="break-words font-medium">{r.title??((novelId===undefined?"นิยาย":"ตอน")+" #"+r.id+" (ข้อมูลชื่อปัจจุบันไม่พร้อมแสดง)")}</div>
        {r.sourceType&&<p className="text-xs text-muted-foreground">{sourceName(r.sourceType)}</p>}
        <p className="text-sm">{r.saleCount} รายการขาย · {r.reversalCount} รายการกลับยอด</p>
        <p className="text-sm text-muted-foreground">ยอดขายก่อนส่วนลด {formatAuthorMoney(r.grossSatang)}</p>
        <p className="text-sm">กลับยอดส่วนแบ่ง {formatAuthorMoney(r.reversedAuthorSatang)}</p>
        <p className="break-all text-lg font-semibold tabular-nums">{formatAuthorMoney(r.recognizedAuthorSatang)}</p>
        {novelId===undefined&&<Button variant="outline" size="sm" onClick={()=>switchNovel(r.id)}>ดูรายละเอียดตอนและแพ็ก</Button>}
      </Card>)}</div>}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={!previous.length} onClick={()=>{setCursor(previous[previous.length-1]);setPrevious(previous.slice(0,-1));}}>ก่อนหน้า</Button>
        <Button variant="outline" disabled={query.data.nextCursor===null} onClick={()=>{setPrevious([...previous,cursor]);setCursor(query.data!.nextCursor??undefined);}}>ถัดไป</Button>
      </div>
    </>}
  </section>;
}
function SettlementHistory({accountId}:{accountId:number}){
  const [beforeId,setBeforeId]=useState<number|undefined>();
  const [previous,setPrevious]=useState<(number|undefined)[]>([]);
  const q=trpc.authorDashboard.settlements.useQuery({expectedAccountId:accountId,beforeId},options);
  return <section aria-label="ประวัติการปิดงวด" className="space-y-3"><h2 className="text-lg font-semibold">ประวัติการปิดงวด</h2>
    {q.isError?<ErrorNotice retry={q.refetch}/>:q.isFetching||!q.data||q.data.accountId!==accountId?<p role="status">กำลังโหลดประวัติ...</p>:<>
      {!q.data.rows.length?<Card className="p-4 text-sm">ยังไม่มีงวดที่ปิดแล้ว</Card>:<div className="grid gap-2 sm:grid-cols-2">{q.data.rows.map(r=><Card key={r.id} className="p-4 space-y-1 min-w-0"><p className="font-medium">{r.periodStart} ถึงก่อน {r.periodEnd}</p><p className="text-xs text-muted-foreground">ปิดงวดแล้ว · ไม่ใช่หลักฐานการโอนเงิน</p><p className="break-all text-lg font-semibold">{formatAuthorMoney(r.settledAuthorSatang)}</p><p className="text-sm">{r.saleCount} รายการขาย · {r.reversalCount} กลับยอด · {r.lateCount} รายการจากงวดก่อน</p></Card>)}</div>}
      <div className="flex gap-2"><Button variant="outline" disabled={!previous.length} onClick={()=>{setBeforeId(previous[previous.length-1]);setPrevious(previous.slice(0,-1));}}>ก่อนหน้า</Button><Button variant="outline" disabled={q.data.nextCursor===null} onClick={()=>{setPrevious([...previous,beforeId]);setBeforeId(q.data!.nextCursor??undefined);}}>ถัดไป</Button></div>
    </>}
  </section>;
}
function Dashboard({accountId}:{accountId:number}){
  const [selected,setSelected]=useState<string|undefined>();
  const q=trpc.authorDashboard.overview.useQuery({expectedAccountId:accountId,periodStart:selected},options);
  const bank=trpc.authorBankProfile.get.useQuery({expectedAccountId:accountId},options);
  const d=q.data;
  return <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6" data-testid="author-dashboard">
    <header className="space-y-2"><h1 className="text-2xl font-bold">รายได้ของฉัน</h1><p className="text-sm text-muted-foreground">รายได้ที่บันทึกในระบบเท่านั้น · งวดวันที่ 1 และ 16 เวลาไทย</p><div className="flex flex-wrap gap-3 text-sm"><Link href="/admin/novels" className="underline">นิยายของฉัน</Link><Link href="/workspace" className="underline">พื้นที่ทำงาน</Link></div></header>
    <div className="flex flex-wrap items-center gap-2"><Button variant="outline" disabled={!d||q.isFetching||d.periodStart<="2000-01-01"} onClick={()=>d&&setSelected(previousPeriod(d.periodStart))}>งวดก่อน</Button><Button variant="outline" onClick={()=>{setSelected(undefined);if(selected===undefined)void q.refetch();}}>งวดปัจจุบัน</Button><label className="text-sm flex items-center gap-2">เลือกเดือน<input type="month" className="min-w-0 rounded border bg-background p-2" min="2000-01" max={d?.currentPeriod.slice(0,7)} value={(selected??d?.periodStart??"").slice(0,7)} onChange={e=>{if(/^\d{4}-\d{2}$/.test(e.target.value))setSelected(e.target.value+"-01");}}/></label><Button variant="outline" disabled={!d||q.isFetching||(d.periodStart.slice(0,7)+"-16")>d.currentPeriod} onClick={()=>d&&setSelected(d.periodStart.slice(0,7)+"-16")}>วันที่ 16</Button></div>
    {q.isError?<ErrorNotice retry={q.refetch}/>:q.isFetching||!d||d.accountId!==accountId||(selected!==undefined&&selected!==d.periodStart)?<p role="status">กำลังโหลดรายได้...</p>:<>
      <p className="text-sm font-medium">งวด {d.periodStart} ถึงก่อน {d.periodEnd}</p>
      <Card className="p-4 space-y-1"><p className="text-sm">รายได้หลังกลับยอดที่บันทึกในงวด</p><p className="text-3xl font-bold tabular-nums break-all">{formatAuthorMoney(d.totals.recognizedAuthorSatang)}</p><p className="text-xs text-muted-foreground">ยังไม่ใช่ยอดพร้อมจ่าย · {d.closed?"งวดนี้มีใบปิดงวดแล้ว รายการเข้าช้าอาจไปงวดถัดไป":"ยังไม่มีใบปิดงวด"}</p></Card>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4"><Metric label="ยอดขายก่อนส่วนลด" value={formatAuthorMoney(d.totals.grossSatang)}/><Metric label="ยอดชำระสุทธิ" value={formatAuthorMoney(d.totals.netSatang)}/><Metric label="ส่วนแบ่งก่อนกลับยอด" value={formatAuthorMoney(d.totals.authorSatang)}/><Metric label="ส่วนแบ่งที่กลับยอด" value={formatAuthorMoney(d.totals.reversedAuthorSatang)}/><Metric label="รายการขาย" value={d.totals.saleCount}/><Metric label="ยอดปิดงวดสะสม (ไม่ใช่ยอดโอน)" value={formatAuthorMoney(d.closedTotalSatang)}/></div>
      <p className="text-sm text-muted-foreground">คูปอง {formatAuthorMoney(d.totals.couponSatang)} · คะแนน {formatAuthorMoney(d.totals.pointsSatang)} · เงินคืนที่รับรู้ {formatAuthorMoney(d.totals.refundSatang)}</p>
      {d.closed&&<p className="text-sm">ยอดตามใบปิดงวด {formatAuthorMoney(d.closed.settledAuthorSatang)} (อาจรวมรายการงวดก่อน)</p>}
      <p className="text-xs text-muted-foreground">{d.firstCapturedPeriod?"งวดแรกที่มีหลักฐาน: "+d.firstCapturedPeriod:"ยังไม่มีหลักฐานรายได้"} · ไม่รวมยอดย้อนหลังที่ไม่ได้บันทึกใน Ledger หรือการเติมเงิน</p>
      <section className="space-y-3"><h2 className="text-lg font-semibold">รายได้แยกตามช่องทางซื้อ</h2><div className="grid gap-3 sm:grid-cols-2">{(["wallet_chapter","order_item"] as const).map(s=>{const row=d.bySource.find(r=>r.sourceType===s);return <Card className="min-w-0 p-4" key={s}><p className="text-sm">{sourceName(s)}</p><p className="break-all font-semibold text-xl">{formatAuthorMoney(row?.recognizedAuthorSatang??"0")}</p><p className="text-sm">{row?.saleCount??0} รายการขาย</p></Card>;})}</div><p className="text-xs text-muted-foreground">Order รวมแพ็กและส่วนต่างอัปเกรด ไม่ใช้ประเภทตอนปัจจุบันตีความย้อนหลัง</p></section>
      <NovelSales key={d.periodStart} accountId={accountId} periodStart={d.periodStart}/>
      <section className="space-y-3"><h2 className="text-lg font-semibold">อัตราส่วนแบ่ง</h2><div className="grid grid-cols-2 gap-3"><Metric label="ปัจจุบัน" value={(d.rate.current.shareBps/100)+"%"}/><Metric label={"งวดถัดไป "+d.rate.next.effectiveDate} value={(d.rate.next.shareBps/100)+"%"}/></div><p className="text-xs text-muted-foreground">อัตราใหม่ไม่เปลี่ยนยอดที่บันทึกแล้ว</p></section>
    </>}
    <SettlementHistory accountId={accountId}/>
    <section className="space-y-3"><h2 className="text-lg font-semibold">บัญชีรับเงิน</h2><Card className="p-4">{bank.isError?<ErrorNotice retry={bank.refetch}/>:bank.isFetching||!bank.data?<p role="status">กำลังโหลดบัญชี...</p>:bank.data.configured?<><p>{bank.data.bankName}</p><p className="font-semibold tabular-nums">•••• {bank.data.last4}</p><p className="text-xs text-muted-foreground">แสดงเฉพาะ 4 หลักท้าย · ยังไม่มีการจ่ายเงินจริง</p></>:<p>ยังไม่มีข้อมูลบัญชีรับเงิน</p>}</Card></section>
  </main>;
}
export default function AuthorDashboardPage(){
  const {user,loading}=useAuth();
  if(loading)return <main className="p-6" role="status">กำลังตรวจสอบบัญชี...</main>;
  if(user?.role!=="author")return <main className="p-6"><p role="alert">หน้านี้สำหรับบัญชีนักเขียนเท่านั้น</p><Link href="/" className="underline">กลับหน้าแรก</Link></main>;
  return <Dashboard key={user.id} accountId={user.id}/>;
}

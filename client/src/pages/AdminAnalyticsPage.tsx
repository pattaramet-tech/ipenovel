import { useState } from "react";
import AdminLayout from "@/components/AdminLayout";
import MonthlyCustomerRanking from "@/components/MonthlyCustomerRanking";
import CustomerCouponCampaign from "@/components/CustomerCouponCampaign";
import AdminWeeklyNovels from "@/components/AdminWeeklyNovels";
import HistoricalSalesReports from "@/components/HistoricalSalesReports";
import { trpc } from "@/lib/trpc";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BarChart, Bar, CartesianGrid, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer } from "recharts";

type Period="all"|"today"|"yesterday"|"7d"|"week"|"lastWeek"|"month"|"lastMonth"|"custom";
const labels:Record<Period,string>={all:"ทั้งหมด",today:"วันนี้",yesterday:"เมื่อวาน","7d":"7 วันล่าสุด",week:"สัปดาห์นี้",lastWeek:"สัปดาห์ก่อน",month:"เดือนนี้",lastMonth:"เดือนก่อน",custom:"กำหนดช่วง"};
const money=(v:number)=>(v/100).toLocaleString("th-TH",{minimumFractionDigits:2,maximumFractionDigits:2});
const count=(v:number)=>v.toLocaleString("th-TH");
const shortDay=(d:string)=>d.slice(8,10)+"/"+d.slice(5,7);
const dayNow=()=>new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Bangkok",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
const metricNames:Record<string,string>={cashReceipts:"เงินรับเข้าตามระบบ",novelNet:"ยอดซื้อนิยายสุทธิ",pointsDiscount:"ส่วนลดคะแนน",couponDiscount:"ส่วนลดคูปอง",topupPrincipal:"ยอดเติมเงินจริง",topupBonus:"โบนัสเติมเงิน"};
const issueLabels:Record<string,string>={
  ORDER_APPROVAL_MISMATCH:"สถานะการชำระไม่ตรงกัน",ORDER_APPROVAL_DATE_UNKNOWN:"ออเดอร์เก่าไม่ทราบวันอนุมัติ",TOPUP_APPROVAL_DATE_UNKNOWN:"เติมเงินเก่าไม่ทราบวันอนุมัติ",
  ORDER_MONEY_MISMATCH:"ยอดออเดอร์ไม่สมดุล",ORDER_ITEMS_MISMATCH:"ราคาสินค้าไม่ตรงออเดอร์",ORDER_ITEMS_INVALID:"ข้อมูลสินค้าไม่ถูกต้อง",
  ORDER_CHANNEL_UNVERIFIED:"ช่องทางเงินรับไม่ชัดเจน",ORDER_POINTS_LEDGER_MISMATCH:"หลักฐานหักคะแนนไม่ตรง",CUSTOMER_IDENTITY_UNKNOWN:"บัญชีลูกค้ายังตรวจสอบไม่ได้",
  TOPUP_CREDIT_UNVERIFIED:"หลักฐานเครดิตเติมเงินไม่ครบ",CHAPTER_DEBIT_UNVERIFIED:"หลักฐานซื้อรายตอนไม่ครบ",ORDER_REFUND_UNVERIFIED:"คืนเงินออเดอร์ยังตรวจสอบไม่ได้",
  CHAPTER_REFUND_UNVERIFIED:"คืนเงินรายตอนยังตรวจสอบไม่ได้",ORDER_POINTS_REFUND_UNVERIFIED:"คืนคะแนนยังตรวจสอบไม่ได้",UNMATCHED_WALLET_MOVEMENT:"รายการ Wallet ที่จับคู่ไม่ได้",UNMATCHED_ORDER_POINTS_MOVEMENT:"รายการคะแนนจากออเดอร์ที่จับคู่ไม่ได้",
};
const kindLabels:Record<string,string>={order:"ออเดอร์",topup:"เติมเงิน",chapter:"ซื้อรายตอน",order_refund:"คืนเงินออเดอร์",chapter_refund:"คืนเงินรายตอน",points_refund:"คืนคะแนน",adjustment:"ปรับยอด",gift:"มอบสิทธิ์อ่าน"};
function validDate(s:string){return /^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s+"T00:00:00Z"))&&new Date(s+"T00:00:00Z").toISOString().slice(0,10)===s;}

export default function AdminAnalyticsPage(){
  const [period,setPeriod]=useState<Period>("month");
  const [start,setStart]=useState(dayNow),[end,setEnd]=useState(dayNow);
  const [custom,setCustom]=useState({startDate:dayNow(),endDate:dayNow()});
  const [compare,setCompare]=useState(true);
  const [detailDay,setDetailDay]=useState<string|null>(null);
  const [month,setMonth]=useState(dayNow().slice(0,7));
  const valid=validDate(start)&&validDate(end)&&start<=end&&start<=dayNow()&&(+new Date(end)-+new Date(start))/86400000<366;
  const report=trpc.admin.analytics.dailyRevenue.useQuery({period,...(period==="custom"?custom:{}),compare,limit:20},{staleTime:30000,retry:false});
  const detail=trpc.admin.analytics.dailyRevenue.useQuery({period:"custom",startDate:detailDay??dayNow(),endDate:detailDay??dayNow(),detailDay:detailDay??dayNow(),compare:false,limit:1},{enabled:detailDay!==null,retry:false});
  const data=report.data;
  function choose(p:Period){setPeriod(p);setDetailDay(null);}
  function applyMonth(){if(!/^\d{4}-\d{2}$/.test(month))return;const a=month+"-01";if(!validDate(a)||a>dayNow())return;const [y,m]=month.split("-").map(Number);const b=new Date(Date.UTC(y,m,0)).toISOString().slice(0,10);setStart(a);setEnd(b);setCustom({startDate:a,endDate:b});choose("custom");}
  function applyRange(){if(!valid)return;setCustom({startDate:start,endDate:end});choose("custom");}
  const chart=data?.daily.slice(-93).map(d=>({day:shortDay(d.day),date:d.day,net:d.novelNet/100,cash:d.cashReceipts/100,points:d.pointsDiscount/100,coupon:d.couponDiscount/100}))??[];
  return <AdminLayout>
    <div className="space-y-4 min-w-0">
      <header><h1 className="text-xl sm:text-2xl font-bold">ยอดขายและส่วนลด</h1><p className="text-xs text-muted-foreground">เวลาไทย · นับตามเวลาชำระสำเร็จ · ยอดซื้อผ่าน Wallet ไม่ใช่เงินรับเข้าใหม่</p></header>
      <Card className="p-3 space-y-3">
        <div className="flex flex-wrap gap-1.5">{(Object.keys(labels) as Period[]).filter(p=>p!=="custom").map(p=><Button key={p} size="sm" variant={period===p?"default":"outline"} onClick={()=>choose(p)}>{labels[p]}</Button>)}</div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs space-y-1">เลือกเดือน<Input aria-label="เลือกเดือน" type="month" value={month} max={dayNow().slice(0,7)} onChange={e=>setMonth(e.target.value)} className="h-8 w-auto"/></label><Button size="sm" variant="outline" onClick={applyMonth}>ดูเดือน</Button>
          <label className="text-xs space-y-1">จากวันที่<Input aria-label="จากวันที่" type="date" value={start} onChange={e=>setStart(e.target.value)} className="h-8 w-auto"/></label>
          <label className="text-xs space-y-1">ถึงวันที่<Input aria-label="ถึงวันที่" type="date" value={end} onChange={e=>setEnd(e.target.value)} className="h-8 w-auto"/></label>
          <Button size="sm" disabled={!valid} onClick={applyRange}>ดูช่วงวันที่</Button>
          <label className="flex gap-2 items-center text-xs"><input type="checkbox" checked={compare} onChange={e=>setCompare(e.target.checked)}/> เทียบช่วงก่อนหน้า</label>
        </div>
        <p className="text-xs text-muted-foreground">{period==="custom"?custom.startDate+" ถึง "+custom.endDate:labels[period]} · ช่วงกำหนดเองสูงสุด 366 วัน</p>
      </Card>
      <MonthlyCustomerRanking/>
      <CustomerCouponCampaign/>
      <AdminWeeklyNovels/>
      <HistoricalSalesReports/>
      {report.isLoading&&<p role="status">กำลังคำนวณยอดจากข้อมูลการเงิน...</p>}
      {report.isError&&<Card className="p-4 text-sm text-destructive" role="alert">โหลดรายงานไม่สำเร็จ {report.error.message==="SALES_REPORT_TOO_LARGE"?"ช่วงข้อมูลใหญ่เกินขีดจำกัด กรุณาเลือกช่วงสั้นลง":""} <Button size="sm" variant="outline" onClick={()=>report.refetch()}>ลองใหม่</Button></Card>}
      {data&&!report.isError&&<>
        <div className="flex justify-between gap-2 text-xs text-muted-foreground"><span>{data.range.startDate??"ทุกช่วงวันที่ที่ตรวจสอบได้"} – {data.range.endDate} (ถึงเวลาคำนวณ)</span><span>{new Date(data.range.asOf*1000).toLocaleString("th-TH",{timeZone:"Asia/Bangkok"})}</span></div>
        <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-2">
          {(Object.keys(metricNames) as (keyof typeof metricNames)[]).map(k=>{
            const key=k as keyof typeof data.totals;
            const prior=data.previous?.totals[key];const delta=prior===undefined?null:data.totals[key]-prior;
            return <Card key={k} className="p-3"><p className="text-xs text-muted-foreground">{metricNames[k]}</p><p className="text-lg font-semibold tabular-nums break-words">฿{money(data.totals[key])}</p>{delta!==null&&<p className="text-xs text-muted-foreground">{delta>0?"+":""}{money(delta)} เทียบช่วงก่อน</p>}</Card>;
          })}
        </div>
        <Card className="p-3 text-xs space-y-2">
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
            {([
              ["ยอดออเดอร์ก่อนลด",data.totals.orderGross],["ออเดอร์สุทธิ",data.totals.orderNet],["ซื้อโดยตรง",data.totals.directOrders],["ออเดอร์ Wallet",data.totals.walletOrders],["ซื้อรายตอน Wallet",data.totals.chapterSpend],["คืนเงิน Wallet",data.totals.walletRefund],["คะแนนใช้ (แต้ม)",data.totals.pointsUsed],["คะแนนคืน (แต้ม)",data.totals.pointsRefunded],["ปรับยอดโดย Admin (สุทธิ)",data.totals.adminAdjustment],["โอนภายใน (สุทธิ)",data.totals.internalAdjustment],["ปรับยอดอื่น (สุทธิ)",data.totals.otherAdjustment],["ยอดไม่ทราบช่องทาง",data.totals.unknownChannelOrders]
            ] as const).map(([name,v])=><div key={name}><span className="text-muted-foreground">{name}</span><p className="font-semibold tabular-nums">{name.includes("แต้ม")?"":"฿"}{money(v)}</p></div>)}
          </div>
          <p>ออเดอร์ {count(data.totals.orders)} · ซื้อรายตอน {count(data.totals.chapters)} · ผู้ซื้อไม่ซ้ำ {count(data.totals.buyers)} · เติมเงิน {count(data.totals.topups)} รายการ · มอบสิทธิ์อ่าน {count(data.totals.gifts)} ครั้ง ({count(data.totals.giftEntitlements)} สิทธิ์)</p>
          <p className="text-muted-foreground">เงินรับเข้าตามระบบ = ซื้อโดยตรง + เติมเงินจริง ไม่รวมโบนัสหรือการใช้ Wallet · ยอดซื้อนิยายอาจรวมยอด Wallet ที่มาจากโบนัส · ยังไม่ใช่ยอดกระทบธนาคาร</p>
          {data.previous&&<p className="text-muted-foreground">ช่วงเปรียบเทียบ {data.previous.range.startDate} – {data.previous.range.endDate} (เทียบระยะเวลาเท่ากัน) · รายการตรวจสอบไม่ครบ {data.previous.issues.length} ประเภท</p>}
        </Card>
        {data.issues.length>0&&<Card className="p-3 border-amber-500/60 space-y-2"><h2 className="font-semibold text-sm">ข้อมูลที่ต้องตรวจสอบ ({data.issues.length} ประเภท)</h2><p className="text-xs text-muted-foreground">บางยอดถูกแยกออกจากยอดที่พิสูจน์ได้ รายการไม่ทราบวันอนุมัติเป็นข้อมูลทุกช่วงเวลา และหมวดปัญหาอาจทับซ้อนกัน จึงห้ามบวกยอดปัญหาเป็นยอดรวม</p><div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr className="text-left"><th>ประเภท</th><th className="text-right">รายการ</th><th className="text-right">มูลค่าอ้างอิง</th></tr></thead><tbody className="divide-y">{data.issues.map(i=><tr key={i.code}><td className="py-1.5">{issueLabels[i.code]??i.code}</td><td className="text-right">{count(i.count)}</td><td className="text-right tabular-nums">{money(i.amount)}</td></tr>)}</tbody></table></div></Card>}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          <Card className="p-3 min-w-0"><h2 className="text-sm font-semibold mb-2">ยอดขายและเงินรับเข้ารายวัน</h2><div className="h-56" role="img" aria-label="กราฟยอดซื้อสุทธิและเงินรับเข้ารายวัน"><ResponsiveContainer width="100%" height="100%"><BarChart data={chart}><CartesianGrid strokeDasharray="3 3" opacity={0.2}/><XAxis dataKey="day" tick={{fontSize:10}}/><YAxis tick={{fontSize:10}}/><Tooltip labelFormatter={(_,payload)=>payload?.[0]?.payload.date??""}/><Legend wrapperStyle={{fontSize:12}}/><Bar dataKey="net" name="ยอดซื้อสุทธิ" fill="#2563eb"/><Bar dataKey="cash" name="เงินรับเข้า" fill="#16a34a"/></BarChart></ResponsiveContainer></div></Card>
          <Card className="p-3 min-w-0"><h2 className="text-sm font-semibold mb-2">ส่วนลดรายวัน</h2><div className="h-56" role="img" aria-label="กราฟส่วนลดคะแนนและคูปองรายวัน"><ResponsiveContainer width="100%" height="100%"><BarChart data={chart}><CartesianGrid strokeDasharray="3 3" opacity={0.2}/><XAxis dataKey="day" tick={{fontSize:10}}/><YAxis tick={{fontSize:10}}/><Tooltip labelFormatter={(_,payload)=>payload?.[0]?.payload.date??""}/><Legend wrapperStyle={{fontSize:12}}/><Bar dataKey="points" name="คะแนน" stackId="discount" fill="#d97706"/><Bar dataKey="coupon" name="คูปอง" stackId="discount" fill="#7c3aed"/></BarChart></ResponsiveContainer></div></Card>
        </div>
        {data.daily.length>93&&<p className="text-xs text-muted-foreground">กราฟแสดง 93 วันล่าสุดในช่วงที่เลือก ตารางด้านล่างแสดงครบทุกวันที่มีข้อมูล</p>}
        <Card className="overflow-hidden"><h2 className="p-3 text-sm font-semibold">สรุปรายวัน (บาท)</h2><div className="overflow-auto max-h-[440px]"><table className="w-full text-xs whitespace-nowrap"><thead className="sticky top-0 bg-muted"><tr>{["วันที่","ออเดอร์ก่อนลด","ลดคะแนน","ลดคูปอง","ซื้อสุทธิ","เติมเงินจริง","โบนัส","เงินรับเข้า","คืนเงิน","ออเดอร์","ผู้ซื้อ","รายละเอียด"].map((l,i)=><th key={l} className={"px-2 py-2 "+(i===0?"text-left":"text-right")}>{l}</th>)}</tr></thead><tbody className="divide-y">{[...data.daily].reverse().map(d=><tr key={d.day} className="hover:bg-muted/50"><td className="px-2 py-1.5">{d.day}</td>{[d.orderGross,d.pointsDiscount,d.couponDiscount,d.novelNet,d.topupPrincipal,d.topupBonus,d.cashReceipts,d.walletRefund].map((v,i)=><td key={i} className="px-2 text-right tabular-nums">{money(v)}</td>)}<td className="px-2 text-right">{count(d.orders)}</td><td className="px-2 text-right">{count(d.buyers)}</td><td className="px-2 text-right"><Button size="sm" variant="ghost" onClick={()=>setDetailDay(d.day)}>ดูรายการ</Button></td></tr>)}</tbody></table>{!data.daily.length&&<p className="p-3 text-sm text-muted-foreground">ไม่มีข้อมูลในช่วงนี้</p>}</div></Card>
        {detailDay&&<Card className="p-3 space-y-2"><div className="flex justify-between items-center"><h2 className="text-sm font-semibold">รายการต้นทาง {detailDay}</h2><Button size="sm" variant="ghost" onClick={()=>setDetailDay(null)}>ปิด</Button></div>{detail.isLoading&&<p role="status">กำลังโหลด</p>}{detail.isError&&<p role="alert">โหลดรายละเอียดไม่สำเร็จ</p>}{detail.data&&<><p className="text-xs text-muted-foreground">แสดง {detail.data.details.length} จาก {detail.data.detailCount} รายการที่ตรวจสอบได้ (สูงสุด 200)</p><div className="overflow-auto max-h-80"><table className="w-full text-xs"><thead><tr><th className="text-left">ประเภท</th><th className="text-left">ID ต้นทาง</th><th className="text-left">ID ลูกค้า</th><th className="text-right">จำนวนเงิน/แต้ม</th></tr></thead><tbody className="divide-y">{detail.data.details.map(d=><tr key={d.kind+":"+d.id}><td className="py-1.5">{kindLabels[d.kind]??d.kind}</td><td>#{d.id}</td><td>{d.userId??"—"}</td><td className="text-right">{money(d.amount)}</td></tr>)}</tbody></table></div></>}</Card>}
        <Card className="overflow-hidden"><h2 className="p-3 text-sm font-semibold">นิยายยอดขายสูงสุด 20 อันดับ</h2><div className="overflow-x-auto"><table className="w-full text-xs"><thead className="bg-muted"><tr>{["อันดับ","นิยาย","ยอดซื้อสุทธิ","รายการซื้อ","ตอนที่ขาย","ผู้ซื้อ","บันทึกไว้"].map((s,i)=><th key={s} className={"px-2 py-2 "+(i<2?"text-left":"text-right")}>{s}</th>)}</tr></thead><tbody className="divide-y">{data.novels.map(n=><tr key={n.novelId}><td className="px-2 py-2">{n.rank}</td><td className="px-2"><div className="flex gap-2 items-center">{n.coverImageUrl&&<img src={n.coverImageUrl} alt="" loading="lazy" className="w-8 h-11 object-cover rounded"/>}<span>{n.novelTitle}</span></div></td>{[money(n.net),count(n.purchaseCount),count(n.soldEpisodesCount),count(n.buyers),count(n.wishlistCount)].map((v,i)=><td key={i} className="px-2 text-right tabular-nums">{v}</td>)}</tr>)}</tbody></table>{!data.novels.length&&<p className="p-3 text-sm text-muted-foreground">ไม่มียอดซื้อในช่วงนี้</p>}</div></Card>
      </>}
    </div>
  </AdminLayout>;
}

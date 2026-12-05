import type { SalesTotals,SalesRange } from "../server/services/financialAnalyticsDomain";
export type HistoricalPeriod={range:SalesRange;totals:SalesTotals;daily:(SalesTotals&{day:string})[];monthly:(SalesTotals&{month:string;firstDay:string;lastDay:string})[];issues:{code:string;count:number;amount:number}[]};
export type HistoricalReport={timezone:"Asia/Bangkok";methodology:"sales-v1";comparison:"equal-elapsed-preceding-window";current:HistoricalPeriod;previous:HistoricalPeriod|null};
export const historicalColumns=[
  ["orderGross","ยอดออเดอร์ก่อนลด","THB"],["couponDiscount","ส่วนลดคูปอง","THB"],["pointsDiscount","ส่วนลดคะแนน","THB"],
  ["pointsUsed","คะแนนที่ใช้","points"],["pointsRefunded","คะแนนที่คืน","points"],
  ["orderNet","ยอดออเดอร์สุทธิ","THB"],["directOrders","เงินซื้อโดยตรง","THB"],["walletOrders","ซื้อออเดอร์ผ่าน Wallet","THB"],
  ["unknownChannelOrders","ออเดอร์ไม่ทราบช่องทาง","THB"],["chapterSpend","ซื้อรายตอน","THB"],["walletRefund","คืนเงิน Wallet","THB"],
  ["chapterRefund","คืนเงินรายตอน","THB"],["orderRefund","คืนเงินออเดอร์","THB"],
  ["topupPrincipal","เติมเงินจริง","THB"],["topupBonus","โบนัสเติมเงิน","THB"],["adminAdjustment","ปรับยอดโดย Admin","THB"],
  ["internalAdjustment","โอนยอดภายใน","THB"],["otherAdjustment","ปรับยอดอื่น","THB"],["novelNet","ยอดซื้อนิยายสุทธิ","THB"],
  ["cashReceipts","เงินรับเข้าตามระบบ","THB"],["orders","ออเดอร์","count"],["chapters","รายการซื้อรายตอน","count"],
  ["buyers","ผู้ซื้อไม่ซ้ำในช่วง","count"],["topups","รายการเติมเงิน","count"],["gifts","รายการของขวัญ","count"],["giftEntitlements","สิทธิ์อ่านที่มอบ","count"],
] as const satisfies readonly [keyof SalesTotals,string,"THB"|"points"|"count"][];
type Cell=string|number;
function csvCell(value:Cell){
  if(typeof value==="number"){
    if(!Number.isFinite(value))throw new Error("INVALID_CSV_NUMBER");
    return String(value);
  }
  // Defense in depth for spreadsheet formula injection. Typed numeric cells
  // are deliberately separate so legitimate negative refunds stay numeric.
  const safe=/^[\s\u0000-\u001f\ufeff]*[=+\-@]/.test(value)||/^[\t\r\n]/.test(value)?"'"+value:value;
  return '"'+safe.replace(/"/g,'""')+'"';
}
function decimal(value:number,unit:string):number|string {
  if(!Number.isSafeInteger(value))throw new Error("INVALID_CSV_INTEGER");
  if(unit==="count")return value;
  // Fixed two decimals without dividing a potentially large integer into a
  // floating point number. Internal points also use hundredth-unit precision.
  const n=BigInt(value),zero=BigInt(0),hundred=BigInt(100),abs=n<zero?-n:n;
  return (n<zero?"-":"")+(abs/hundred).toString()+"."+(abs%hundred).toString().padStart(2,"0");
}
function rowText(cells:Cell[],numericText:Set<number>=new Set()){
  return cells.map((c,i)=>numericText.has(i)&&typeof c==="string"&&/^-?\d+\.\d{2}$/.test(c)?c:csvCell(c)).join(",");
}
const utc=(epoch:number)=>new Date(epoch*1000).toISOString();
const dayStart=(day:string)=>Date.parse(day+"T00:00:00+07:00")/1000;
const issueUnit=(code:string)=>code==="ORDER_POINTS_REFUND_UNVERIFIED"||code==="UNMATCHED_ORDER_POINTS_MOVEMENT"?"points":"THB";
export function historicalSalesCsv(report:HistoricalReport,granularity:"daily"|"monthly"){
  const prefix=["record_type","scope","period_start","period_end","from_utc","to_exclusive_utc","as_of_utc","timezone","methodology","comparison","issue_code","issue_count","issue_amount","issue_unit"];
  const result=[rowText([...prefix,...historicalColumns.map(([key,,unit])=>key+"_"+unit)])];
  const metricIndices=new Set(historicalColumns.map((c,i)=>c[2]==="count"?-1:prefix.length+i).filter(i=>i>=0));
  for(const [scope,p] of [["current",report.current],["previous",report.previous]] as const){
    if(!p)continue;
    const r=p.range;
    if(r.start===null||r.startDate===null)throw new Error("UNBOUNDED_EXPORT");
    const metadata=(kind:string,first:string,last:string,start:number,end:number)=>[kind,scope,first,last,utc(start),utc(end),utc(r.asOf),report.timezone,report.methodology,report.comparison] as Cell[];
    const values=(totals:SalesTotals)=>historicalColumns.map(([key,,unit])=>decimal(totals[key],unit));
    result.push(rowText([...metadata("total",r.startDate,r.endDate,r.start,r.end),"","","","",...values(p.totals)],metricIndices));
    const rows=granularity==="daily"?p.daily.map(d=>({first:d.day,last:d.day,totals:d})):p.monthly.map(m=>({first:m.firstDay,last:m.lastDay,totals:m}));
    for(const row of rows)result.push(rowText([...metadata(granularity,row.first,row.last,Math.max(r.start,dayStart(row.first)),Math.min(r.end,dayStart(row.last)+86400)),"","","","",...values(row.totals)],metricIndices));
    // Issues are whole-report observations, NOT allocated to individual dates.
    // Missing approval dates may concern older records outside the range.
    for(const issue of p.issues)result.push(rowText([...metadata("issue",r.startDate,r.endDate,r.start,r.end),issue.code,issue.count,decimal(issue.amount,issueUnit(issue.code)),issueUnit(issue.code),...historicalColumns.map(()=> "")],new Set([12])));
  }
  return "\ufeff"+result.join("\r\n")+"\r\n";
}

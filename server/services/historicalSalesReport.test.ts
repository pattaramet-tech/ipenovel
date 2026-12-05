import {describe,it,expect} from "vitest";
import {historicalReportPeriod,historicalSalesRange,historicalSalesInputSchema} from "./historicalSalesReport";
import {aggregateSales,previousSalesRange,moneyKeys,type SalesInput,type OrderFact,type LedgerFact} from "./financialAnalyticsDomain";
import {historicalSalesCsv,historicalColumns,type HistoricalReport} from "../../shared/historicalSalesCsv";
const at=(s:string)=>Date.parse(s)/1000;
const now=new Date("2027-01-01T00:00:00+07:00");
const range=historicalSalesRange({startDate:"2026-12-01",endDate:"2026-12-31",compare:true},now);
function order(id:number,uid:number,time:number|null,overrides:Partial<OrderFact>={}):OrderFact{
 return {id,userId:uid,subtotal:"100.00",discountAmount:"0.00",pointsDiscountAmount:"0.00",totalAmount:"100.00",status:"approved",paymentStatus:"approved",paymentState:"approved",source:"manual",at:time,items:[{id,novelId:1,episodeId:id,unitPrice:"100.00",finalPrice:"100.00",discountAmount:"0.00"}],wallet:[],points:[],...overrides};
}
const facts=(overrides:Partial<SalesInput>):SalesInput=>({orders:[],topups:[],chapters:[],ledger:[],merges:[],...overrides});
function report(input:SalesInput,r=range):HistoricalReport{return {timezone:"Asia/Bangkok",methodology:"sales-v1",comparison:"equal-elapsed-preceding-window",current:historicalReportPeriod(input,r),previous:null};}
describe("historical report calendar and monthly reconciliation",()=>{
 it("validates dates and maximum inclusive range; rejects extra properties",()=>{
   expect(historicalSalesRange({startDate:"2024-01-01",endDate:"2024-12-31",compare:false},now).endDate).toBe("2024-12-31");
   for(const [startDate,endDate] of [["2024-01-01","2025-01-01"],["2026-02-30","2026-03-01"],["2026-12-02","2026-12-01"],["2027-02-01","2027-02-02"]])
     expect(()=>historicalSalesRange({startDate,endDate,compare:false},now)).toThrow();
   expect(historicalSalesInputSchema.safeParse({startDate:"2026-01-01",endDate:"2026-12-31",userId:1}).success).toBe(false);
 });
 it("reconciles exact amounts and distinct canonical buyers across day and month boundaries",()=>{
   const r=historicalSalesRange({startDate:"2026-11-30",endDate:"2026-12-31",compare:false},now);
   const input=facts({orders:[order(1,1,at("2026-11-30T23:59:59+07:00")),order(2,2,at("2026-12-01T00:00:00+07:00")),order(3,1,at("2026-12-02T12:00:00+07:00")),order(4,3,at("2026-12-31T23:59:59+07:00")),order(5,4,at("2027-01-01T00:00:00+07:00"))],
     merges:[{sourceUserId:2,targetUserId:1,status:"completed",dataReceipt:1,financialReceipt:1}]});
   const p=historicalReportPeriod(input,r),old=aggregateSales(input,r);
   expect(p.totals).toEqual(old.totals);expect(p.daily).toEqual(old.daily);
   expect(p.totals).toMatchObject({orders:4,buyers:2,novelNet:40000});
   expect(p.monthly.map(m=>[m.month,m.firstDay,m.lastDay,m.novelNet,m.buyers])).toEqual([["2026-11","2026-11-30","2026-11-30",10000,1],["2026-12","2026-12-01","2026-12-31",30000,2]]);
   expect(p.daily.reduce((s,d)=>s+d.buyers,0)).toBe(4);
   for(const key of moneyKeys)expect(p.monthly.reduce((s,m)=>s+m[key],0)).toBe(p.totals[key]);
 });
 it("zero-fills elapsed days only and compares equal elapsed windows",()=>{
   const instant=new Date("2026-12-05T08:30:00+07:00");
   const r=historicalSalesRange({startDate:"2026-12-01",endDate:"2026-12-31",compare:true},instant);
   const prev=previousSalesRange(r)!;expect(prev.end-prev.start!).toBe(r.end-r.start!);
   const p=historicalReportPeriod(facts({}),r);expect(p.daily.length).toBe(5);expect(p.monthly[0]).toMatchObject({firstDay:"2026-12-01",lastDay:"2026-12-05",novelNet:0,buyers:0});
   expect(p.daily[4].day).toBe("2026-12-05");
 });
 it("keeps cross-period refunds in their actual period, not in original sales or cash twice",()=>{
   const original=at("2026-11-29T10:00:00+07:00"), refundAt=at("2026-12-02T10:00:00+07:00");
   const debit:LedgerFact={id:10,userId:1,type:"debit",referenceType:"order",referenceId:1,amount:"80.00",at:original};
   const refund:LedgerFact={...debit,id:11,type:"refund",amount:"25.01",at:refundAt};
   const p=historicalReportPeriod(facts({orders:[order(1,1,original,{source:"wallet",totalAmount:"80.00",discountAmount:"20.00",wallet:[debit,refund]})],ledger:[refund]}),range);
   expect(p.totals).toMatchObject({walletRefund:2501,novelNet:-2501,cashReceipts:0,orders:0});
   expect(p.monthly[0].novelNet).toBe(-2501);
 });
});
describe("historical CSV snapshot",()=>{
 it("exports every metric, scopes, exact date boundaries, and issue rows; no personal records",()=>{
   const input=facts({orders:[order(1,9,at("2026-12-01T00:00:00+07:00")),order(2,9,null),order(3,8,at("2026-11-01T00:00:00+07:00"))]});
   const r=report(input);r.previous=historicalReportPeriod(input,previousSalesRange(range)!);
   const csv=historicalSalesCsv(r,"monthly");
   const lines=csv.slice(1).trimEnd().split("\r\n");
   expect(csv.charCodeAt(0)).toBe(0xfeff);
   expect(lines[0]).toContain('"pointsUsed_points"');expect(lines[0]).toContain('"cashReceipts_THB"');
   expect(historicalColumns.length).toBe(Object.keys(r.current.totals).length);
   expect(lines.filter(l=>l.startsWith('"total"')).length).toBe(2);
   expect(lines.filter(l=>l.startsWith('"monthly"')).length).toBe(3);
   expect(lines.filter(l=>l.startsWith('"issue"')).length).toBe(2);
   expect(csv).toContain('"2026-11-30T17:00:00.000Z"');expect(csv).toContain('"ORDER_APPROVAL_DATE_UNKNOWN"');
   expect(csv).not.toMatch(/userId|openId|customerName|orderNumber|paymentSlip/);
   for(const line of lines)expect(line.split(",").length).toBe(14+historicalColumns.length);
 });
 it("escapes formula-looking strings and preserves signed fixed-decimal numeric cells",()=>{
   const r=report(facts({}));r.current.issues.push({code:'=HYPERLINK("x")',count:1,amount:-2501});
   r.current.totals.adminAdjustment=-2501;
   const csv=historicalSalesCsv(r,"daily");
   expect(csv).toContain('"\'=HYPERLINK(""x"")",1,-25.01');
   expect(csv).toContain(",-25.01,");expect(csv).not.toContain('"\'-25.01"');
 });
});

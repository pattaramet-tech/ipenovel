import { describe,expect,it } from "vitest";
import { aggregateSales,allocateSatang,orderAllocation,salesRange,previousSalesRange,inSalesRange,satang,type OrderFact,type SalesInput,type LedgerFact,type ChapterFact } from "./financialAnalyticsDomain";
const at=(s:string)=>Date.parse(s)/1000;
const d=at("2026-12-01T00:00:00+07:00"), prev=at("2026-11-30T00:00:00+07:00"), now=new Date("2027-01-02T00:00:00+07:00");
const range=salesRange({period:"custom",startDate:"2026-12-01",endDate:"2026-12-31"},now);
const item=(id:number,novelId=1,finalPrice="100.00",unitPrice=finalPrice,discountAmount="0.00")=>({id,novelId,episodeId:id,finalPrice,unitPrice,discountAmount});
const ledger=(id:number,referenceId:number,amount:string,type="debit",referenceType="order",userId=1,time=d):LedgerFact=>({id,userId,type,referenceId,referenceType,amount,at:time});
const order=(x:Partial<OrderFact>={}):OrderFact=>({id:1,userId:1,subtotal:"100.00",discountAmount:"0.00",pointsDiscountAmount:"0.00",totalAmount:"100.00",status:"approved",paymentStatus:"approved",paymentState:"approved",source:"manual",at:d,items:[item(1)],wallet:[],points:[],...x});
const input=(x:Partial<SalesInput>={}):SalesInput=>({orders:[],chapters:[],topups:[],ledger:[],merges:[],...x});
describe("sales period",()=>{
 it("starts Monday and excludes next Monday midnight Bangkok",()=>{const r=salesRange({period:"week"},new Date("2026-12-06T23:59:59.999+07:00"));expect(r.start).toBe(at("2026-11-30T00:00:00+07:00"));expect(r.endDate).toBe("2026-12-06");const next=salesRange({period:"week"},new Date("2026-12-07T00:00:00+07:00"));expect(next.start).toBe(at("2026-12-07T00:00:00+07:00"));expect(inSalesRange(next.start!,r)).toBe(false);});
 it("handles month/year/leap day boundaries and partial periods",()=>{const r=salesRange({period:"lastMonth"},new Date("2028-03-01T00:00:00+07:00"));expect(r.startDate).toBe("2028-02-01");expect(r.endDate).toBe("2028-02-29");expect(range.end).toBe(at("2027-01-01T00:00:00+07:00"));expect(previousSalesRange(range)?.end).toBe(d);});
 it("rejects invalid calendar, reverse, oversized and future start",()=>{for(const [startDate,endDate] of [["2026-02-30","2026-03-01"],["2026-12-03","2026-12-02"],["2024-01-01","2026-12-31"],["2027-02-01","2027-02-02"]])expect(()=>salesRange({period:"custom",startDate,endDate},now)).toThrow("INVALID_SALES_RANGE");});
 it("caps current period at asOf",()=>{const r=salesRange({period:"today"},new Date("2026-12-05T08:15:00+07:00"));expect(r.end-r.start!).toBe(29700);expect(previousSalesRange(r)!.end-previousSalesRange(r)!.start!).toBe(29700);});
});
describe("satang allocation",()=>{
 it("uses exact decimals and stable largest remainder",()=>{expect(satang("99999999.99")).toBe(9999999999);expect(satang("-0.01")).toBe(-1);expect(()=>satang("1.001")).toThrow();expect(allocateSatang(2,[1,1,1])).toEqual([1,1,0]);expect(allocateSatang(1,[1,2])).toEqual([0,1]);});
 it("allocates coupon then points over all items",()=>{const a=orderAllocation(order({subtotal:"500.00",discountAmount:"100.00",pointsDiscountAmount:"50.00",totalAmount:"350.00",items:[item(1,1,"300.00"),item(2,2,"200.00")]}));expect(a.items.map(i=>i.net)).toEqual([21000,14000]);});
 it("does not discount historical pre-net lines twice",()=>{expect(orderAllocation(order({subtotal:"100.00",discountAmount:"10.00",totalAmount:"90.00",items:[item(1,1,"90.00","100.00","10.00")]})).items[0].net).toBe(9000);});
 it("fails closed for inconsistent totals or line prices",()=>{expect(()=>orderAllocation(order({totalAmount:"99.99"}))).toThrow("ORDER_MONEY_MISMATCH");expect(()=>orderAllocation(order({items:[item(1,1,"80.00")]}))).toThrow("ORDER_ITEMS_MISMATCH");});
});
describe("financial snapshot",()=>{
 it("separates actual cash, wallet use, bonus, discount and distinct buyers",()=>{
 const w=ledger(5,2,"80.00"), c=ledger(6,1,"1100.00","topup_approved","topup"), ch=ledger(7,4,"20.00","debit","episode_purchase");
 const result=aggregateSales(input({orders:[order({discountAmount:"10.00",pointsDiscountAmount:"5.00",totalAmount:"85.00",points:[{id:1,userId:1,type:"redeem",amount:"5.00",at:d}]}),order({id:2,source:"wallet",discountAmount:"20.00",totalAmount:"80.00",items:[item(2,2)],wallet:[w]})],topups:[{id:1,userId:1,requestedAmount:"1000.00",bonusAmount:"100.00",creditedAmount:"1100.00",status:"approved",at:d,wallet:[c]}],chapters:[{id:1,userId:1,novelId:2,episodeId:4,pricePaid:"20.00",at:d,walletTransactionId:7,debit:ch}],ledger:[w,c,ch],gifts:[{id:1,at:d,entitlementCount:3}]}),range,"2026-12-01");
 expect(result.totals).toMatchObject({orderGross:20000,couponDiscount:3000,pointsDiscount:500,pointsUsed:500,orderNet:16500,directOrders:8500,walletOrders:8000,chapterSpend:2000,topupPrincipal:100000,topupBonus:10000,cashReceipts:108500,novelNet:18500,buyers:1,orders:2,gifts:1,giftEntitlements:3});
 expect(result.ranking.map(n=>n.net)).toEqual([10000,8500]);expect(result.issues).toEqual([]);expect(result.detailCount).toBe(5);expect(result.daily.reduce((s,x)=>s+x.novelNet,0)).toBe(result.totals.novelNet);
 });
 it("excludes pending/rejected/cancelled, zero entitlements, and unknown date",()=>{const result=aggregateSales(input({orders:[order({id:2,status:"pending",paymentStatus:"unpaid",paymentState:"pending"}),order({id:3,status:"rejected",paymentStatus:"rejected",paymentState:"rejected"}),order({id:4,status:"cancelled",paymentStatus:"unpaid",paymentState:"pending"}),order({id:5,at:null}),order({id:6,paymentState:null}),order({id:7,source:"legacy"})],chapters:[{id:1,userId:1,novelId:1,episodeId:1,pricePaid:"0.00",at:d,walletTransactionId:null,debit:null}]}),range);expect(result.totals.novelNet).toBe(10000);expect(result.totals.cashReceipts).toBe(0);expect(result.issues.map(i=>i.code)).toEqual(["ORDER_APPROVAL_DATE_UNKNOWN","ORDER_APPROVAL_MISMATCH","ORDER_CHANNEL_UNVERIFIED"]);});
 it("proves actual wallet debits, reports unmatched rows and refuses duplicate links",()=>{const w=ledger(1,2,"20.00","debit","episode_purchase");const ch={id:1,userId:1,novelId:1,episodeId:2,pricePaid:"20.00",at:d,walletTransactionId:1,debit:w};const result=aggregateSales(input({chapters:[ch,{...ch,id:2}],ledger:[w]}),range);expect(result.totals.chapterSpend).toBe(0);expect(result.issues.find(i=>i.code==="CHAPTER_DEBIT_UNVERIFIED")?.count).toBe(2);expect(result.issues.some(i=>i.code==="UNMATCHED_WALLET_MOVEMENT")).toBe(true);});
 it("dates cumulative partial refunds and does not create cash reversal from wallet credit",()=>{const debit=ledger(1,1,"100.00","debit","order",1,prev);const before=ledger(2,1,"30.00","refund","order",1,prev+10);const current=ledger(3,1,"50.00","refund","order");const tooMuch=ledger(4,1,"30.00","refund","order",1,d+10);const result=aggregateSales(input({orders:[order({at:prev,source:"wallet",wallet:[debit,before,current,tooMuch]})],ledger:[current,tooMuch]}),range);expect(result.totals.novelNet).toBe(-5000);expect(result.totals.walletRefund).toBe(5000);expect(result.totals.cashReceipts).toBe(0);expect(result.issues.some(i=>i.code==="ORDER_REFUND_UNVERIFIED")).toBe(true);});
 it("caps chapter refund using previous history",()=>{const debit=ledger(1,2,"100.00","debit","episode_purchase",1,prev);const c:ChapterFact={id:1,userId:1,novelId:1,episodeId:2,pricePaid:"100.00",at:prev,walletTransactionId:1,debit};const old=ledger(2,2,"30.00","refund","episode_purchase",1,prev+10), latest=ledger(3,2,"50.00","refund","episode_purchase"), excess=ledger(4,2,"30.00","refund","episode_purchase",1,d+10);const result=aggregateSales(input({chapters:[c],ledger:[old,latest,excess]}),range);expect(result.totals.chapterRefund).toBe(5000);expect(result.totals.novelNet).toBe(-5000);});
 it("resolves only completed merge with both receipts and separates internal transfers",()=>{const w=ledger(1,1,"100.00","debit","order",2), adj=ledger(2,1,"50.00","adjust","account_merge_financial",2);const result=aggregateSales(input({orders:[order({source:"wallet",wallet:[w]})],ledger:[w,adj],merges:[{sourceUserId:2,targetUserId:1,status:"completed",dataReceipt:1,financialReceipt:1}]}),range);expect(result.totals.walletOrders).toBe(10000);expect(result.totals.cashReceipts).toBe(0);expect(result.totals.internalAdjustment).toBe(5000);expect(result.customers[0].userId).toBe(1);const uncertain=aggregateSales(input({orders:[order({source:"wallet",wallet:[w]})],ledger:[w],merges:[{sourceUserId:2,targetUserId:1,status:"completed",dataReceipt:null,financialReceipt:1}]}),range);expect(uncertain.totals.walletOrders).toBe(0);expect(uncertain.totals.unknownChannelOrders).toBe(10000);});
 it("separates missing point proof without subtracting discounts again",()=>{const r=aggregateSales(input({orders:[order({pointsDiscountAmount:"10.00",totalAmount:"90.00"})]}),range);expect(r.totals.pointsDiscount).toBe(1000);expect(r.totals.pointsUsed).toBe(0);expect(r.totals.novelNet).toBe(9000);expect(r.issues.map(i=>i.code)).toContain("ORDER_POINTS_LEDGER_MISMATCH");});
 it("counts an OCR alias once and rejects mixed duplicate or wrong-owner credits",()=>{
   const credit=ledger(11,1,"105.00","topup_approved","wallet_topup");
   const compute=(wallet:LedgerFact[])=>aggregateSales(input({ledger:wallet,topups:[{
     id:1,userId:1,requestedAmount:"100.00",bonusAmount:"5.00",creditedAmount:"105.00",
     at:d,status:"approved",wallet
   }]}),range);
   expect(compute([credit]).totals).toMatchObject({cashReceipts:10000,topupBonus:500,topups:1});
   for(const rows of [[credit,{...credit,id:12,referenceType:"topup"}],[{...credit,userId:2}]]){
     const result=compute(rows);
     expect(result.totals.cashReceipts).toBe(0);
     expect(result.issues.map(i=>i.code)).toContain("TOPUP_CREDIT_UNVERIFIED");
   }
 });
 it("requires matching topup principal and bonus credit",()=>{const r=aggregateSales(input({topups:[{id:1,userId:1,requestedAmount:"100.00",bonusAmount:"5.00",creditedAmount:"105.00",at:d,status:"approved",wallet:[ledger(1,1,"110.00","topup_approved","topup")]}]}),range);expect(r.totals.cashReceipts).toBe(0);expect(r.issues[0].code).toBe("TOPUP_CREDIT_UNVERIFIED");});
 it("never silently counts an invalid or inconsistent source",()=>{const r=aggregateSales(input({orders:[order({totalAmount:"0.01"})]}),range);expect(r.totals.novelNet).toBe(0);expect(r.issues).toEqual([{code:"ORDER_MONEY_MISMATCH",count:1,amount:1}]);});
 it("classifies legacy signed admin adjustments without treating them as sales",()=>{
   const a=ledger(1,1,"15.00","adjust","admin_adjust"),b=ledger(2,2,"-4.00","adjust","admin_wallet_clawback"),c=ledger(3,3,"6.00","adjust","other");
   const r=aggregateSales(input({ledger:[a,b,c]}),range);
   expect(r.totals).toMatchObject({adminAdjustment:1100,otherAdjustment:600,cashReceipts:0,novelNet:0});
 });
 it("reports orphan order points and matches cross-period evidence without counting twice",()=>{
   const w=ledger(1,1,"90.00","debit","order",1,d);
   const p={id:2,userId:1,type:"redeem",amount:"10.00",at:d,orderId:1};
   const orphan={id:3,userId:1,type:"refund",amount:"5.00",at:d,orderId:999};
   const credit=ledger(4,5,"110.00","topup_approved","topup",1,d);
   const r=aggregateSales(input({orders:[order({at:prev,source:"wallet",pointsDiscountAmount:"10.00",totalAmount:"90.00",wallet:[w],points:[p]})],
     topups:[{id:5,userId:1,requestedAmount:"100.00",bonusAmount:"10.00",creditedAmount:"110.00",status:"approved",at:prev,wallet:[credit]}],ledger:[w,credit],windowPoints:[p,orphan]}),range);
   expect(r.totals).toMatchObject({orderNet:0,cashReceipts:0,topupPrincipal:0,pointsUsed:0});
   expect(r.issues).toEqual([{code:"UNMATCHED_ORDER_POINTS_MOVEMENT",count:1,amount:500}]);
 });
 it("does not arbitrarily assign conflicted or cyclic merged identities",()=>{
   const receipt=(sourceUserId:number,targetUserId:number)=>({sourceUserId,targetUserId,status:"completed",dataReceipt:1,financialReceipt:1});
   for(const merges of [[receipt(1,2),receipt(1,3)],[receipt(1,2),receipt(2,1)]]){
     const r=aggregateSales(input({orders:[order()],merges}),range);
     expect(r.totals.orderNet).toBe(10000);expect(r.customers).toEqual([]);expect(r.issues.map(i=>i.code)).toContain("CUSTOMER_IDENTITY_UNKNOWN");
   }
 });
 it("caps order points refunds across periods and keeps them separate from baht",()=>{
   const points=[{id:1,userId:1,type:"redeem",amount:"10.00",at:prev},{id:2,userId:1,type:"refund",amount:"4.00",at:prev+5},{id:3,userId:1,type:"refund",amount:"6.00",at:d},{id:4,userId:1,type:"refund",amount:"1.00",at:d+5}];
   const r=aggregateSales(input({orders:[order({at:prev,pointsDiscountAmount:"10.00",totalAmount:"90.00",points})],windowPoints:points}),range);
   expect(r.totals.pointsRefunded).toBe(600);expect(r.totals.novelNet).toBe(0);expect(r.totals.cashReceipts).toBe(0);expect(r.issues.map(i=>i.code)).toContain("UNMATCHED_ORDER_POINTS_MOVEMENT");
 });
 it("does not accept wallet proof belonging to another reference type or order",()=>{
   const wrong=ledger(1,999,"100.00","debit","order");
   const r=aggregateSales(input({orders:[order({source:"wallet",wallet:[wrong]})],ledger:[wrong]}),range);
   expect(r.totals.walletOrders).toBe(0);expect(r.totals.unknownChannelOrders).toBe(10000);expect(r.issues.map(i=>i.code)).toContain("UNMATCHED_WALLET_MOVEMENT");
 });
});

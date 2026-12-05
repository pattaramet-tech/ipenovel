import {describe,it,expect,beforeAll,afterAll} from "vitest";
import {randomUUID} from "node:crypto";
import {sql,inArray} from "drizzle-orm";
import {ensureVerifiedTestDb} from "../test-helpers/testDb";
import {users,novels,episodes,orders,orderItems,payments,walletTransactions,pointsTransactions,walletTopups} from "../../drizzle/schema";
import {readHistoricalSalesReport} from "./historicalSalesReport";
import {readFinancialDashboard} from "./financialAnalytics";
import {historicalSalesCsv} from "../../shared/historicalSalesCsv";
import {appRouter} from "../routers";
import type {TrpcContext} from "../_core/context";
const tag="history-"+randomUUID().slice(0,12);
const input={startDate:"2004-01-01",endDate:"2004-02-29",compare:true};
const now=new Date("2004-03-01T00:00:00+07:00");
const at=(s:string)=>sql`FROM_UNIXTIME(${Date.parse(s)/1000})`;
let database:Awaited<ReturnType<typeof ensureVerifiedTestDb>>,a:number,b:number,admin:number,novel:number;
const userIds:number[]=[],episodeIds:number[]=[],orderIds:number[]=[],topupIds:number[]=[],walletIds:number[]=[],pointIds:number[]=[];
const id=(r:any)=>Number(r[0].insertId);
async function sale(uid:number,date:string|null,gross:string,coupon="0.00",points="0.00",net=gross,source:"manual"|"wallet"="manual"){
 const when=date?at(date):at("2004-01-01T00:00:00+07:00");
 const orderId=id(await database.insert(orders).values({userId:uid,orderNumber:tag+"-"+orderIds.length,subtotal:gross,discountAmount:coupon,pointsDiscountAmount:points,totalAmount:net,status:"approved",paymentStatus:"approved",createdAt:when}));orderIds.push(orderId);
 await database.insert(orderItems).values({orderId,novelId:novel,episodeId:episodeIds[0],unitPrice:gross,finalPrice:gross});
 await database.insert(payments).values({orderId,status:"approved",approvalSource:source,approvedAt:date?when:null,ocrConfidence:0});
 if(source==="wallet")walletIds.push(id(await database.insert(walletTransactions).values({userId:uid,type:"debit",amount:net,balanceBefore:"1000.00",balanceAfter:(1000-Number(net)).toFixed(2),referenceType:"order",referenceId:orderId,createdAt:when})));
 if(points!=="0.00")pointIds.push(id(await database.insert(pointsTransactions).values({userId:uid,type:"redeem",amount:points,balanceAfter:"0.00",referenceType:"order",referenceId:orderId,createdAt:when})));
 return orderId;
}
const ctx=(uid:number,role:"user"|"admin")=>({user:{id:uid,role,openId:tag+"-"+uid,name:"Fixture",email:null,loginMethod:"test",createdAt:now,updatedAt:now,lastSignedIn:now},req:{protocol:"https",headers:{}},res:{}} as unknown as TrpcContext);
describe("historical financial reporting real database",()=>{
 beforeAll(async()=>{
   database=await ensureVerifiedTestDb();
   for(const role of ["user","user","admin"] as const)userIds.push(id(await database.insert(users).values({openId:tag+"-"+userIds.length,name:"Historical fixture",role})));
   [a,b,admin]=userIds;
   novel=id(await database.insert(novels).values({title:"Historical fixture",slug:tag,publicationStatus:"published"}));
   episodeIds.push(id(await database.insert(episodes).values({novelId:novel,title:"Fixture",episodeNumber:"1",isPublished:true})));
   const old=await sale(a,"2003-12-31T23:59:59+07:00","80.00","0.00","0.00","80.00","wallet");
   await sale(a,"2004-01-01T00:00:00+07:00","100.00","10.00","5.00","85.00");
   await sale(a,"2004-01-31T23:59:59+07:00","20.00");
   await sale(a,"2004-02-01T00:00:00+07:00","30.00");
   await sale(b,"2004-02-29T23:59:59+07:00","40.00");
   await sale(b,"2004-03-01T00:00:00+07:00","999.00");
   await sale(b,null,"777.00");
   walletIds.push(id(await database.insert(walletTransactions).values({userId:a,type:"refund",amount:"25.01",balanceBefore:"0.00",balanceAfter:"25.01",referenceType:"order",referenceId:old,createdAt:at("2004-02-02T12:00:00+07:00")})));
   const when=at("2004-01-01T11:00:00+07:00");
   const topup=id(await database.insert(walletTopups).values({userId:a,requestedAmount:"200.00",bonusAmount:"10.00",creditedAmount:"210.00",status:"approved",approvedAt:when,createdAt:when}));topupIds.push(topup);
   walletIds.push(id(await database.insert(walletTransactions).values({userId:a,type:"topup_approved",amount:"210.00",balanceBefore:"0.00",balanceAfter:"210.00",referenceType:"topup",referenceId:topup,createdAt:when})));
 });
 afterAll(async()=>{
   if(!database)return;
   if(pointIds.length)await database.delete(pointsTransactions).where(inArray(pointsTransactions.id,pointIds));
   if(walletIds.length)await database.delete(walletTransactions).where(inArray(walletTransactions.id,walletIds));
   if(topupIds.length)await database.delete(walletTopups).where(inArray(walletTopups.id,topupIds));
   if(orderIds.length){await database.delete(payments).where(inArray(payments.orderId,orderIds));await database.delete(orderItems).where(inArray(orderItems.orderId,orderIds));await database.delete(orders).where(inArray(orders.id,orderIds));}
   if(episodeIds.length)await database.delete(episodes).where(inArray(episodes.id,episodeIds));
   if(novel)await database.delete(novels).where(inArray(novels.id,[novel]));
   if(userIds.length)await database.delete(users).where(inArray(users.id,userIds));
 });
 it("reconciles monthly/daily/whole report with existing dashboard and independent exact fixture oracle",async()=>{
   const report=await readHistoricalSalesReport(database,input,now);
   const dashboard=await readFinancialDashboard(database,{period:"custom",startDate:input.startDate,endDate:input.endDate},{now,compare:true});
   expect(report.current.totals).toEqual(dashboard.totals);
   expect(report.previous?.totals).toEqual(dashboard.previous?.totals);
   expect(report.current.totals).toMatchObject({orders:4,buyers:2,orderGross:19000,couponDiscount:1000,pointsDiscount:500,pointsUsed:500,orderNet:17500,novelNet:14999,cashReceipts:37500,topupPrincipal:20000,topupBonus:1000,walletRefund:2501});
   expect(report.current.daily).toHaveLength(60);
   expect(report.current.monthly.map(r=>[r.month,r.novelNet,r.buyers])).toEqual([["2004-01",10500,1],["2004-02",4499,2]]);
   expect(report.previous?.totals).toMatchObject({orderNet:8000,walletOrders:8000,novelNet:8000,cashReceipts:0,buyers:1});
   expect(report.current.issues.some(i=>i.code==="ORDER_APPROVAL_DATE_UNKNOWN")).toBe(true);
   const csv=historicalSalesCsv(report,"monthly");
   expect(csv).toContain("149.99");expect(csv).toContain("25.01");expect(csv).toContain('"ORDER_APPROVAL_DATE_UNKNOWN"');
   expect(csv).not.toContain(tag);expect(csv).not.toContain("Historical fixture");
 });
 it("only admin can request aggregate history; invalid ranges rejected and no transaction/customer rows returned",async()=>{
   const guest=appRouter.createCaller({user:null,req:{protocol:"https",headers:{}},res:{}} as unknown as TrpcContext);
   await expect(guest.admin.analytics.historicalSales(input)).rejects.toThrow();
   await expect(appRouter.createCaller(ctx(a,"user")).admin.analytics.historicalSales(input)).rejects.toThrow();
   const caller=appRouter.createCaller(ctx(admin,"admin"));
   await expect(caller.admin.analytics.historicalSales({...input,startDate:"2004-02-30"})).rejects.toMatchObject({code:"BAD_REQUEST"});
   await expect(caller.admin.analytics.historicalSales({...input,endDate:"2005-12-31"})).rejects.toMatchObject({code:"BAD_REQUEST"});
   const r=await caller.admin.analytics.historicalSales({...input,compare:false});
   expect(r.previous).toBeNull();
   expect(Object.keys(r.current).sort()).toEqual(["daily","issues","monthly","range","totals"]);
   expect(r.current.monthly).toHaveLength(2);
   expect(JSON.stringify(r)).not.toMatch(/userId|openId|orderNumber|paymentSlip|customerName/);
 });
});

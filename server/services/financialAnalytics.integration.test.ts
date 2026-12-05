import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { ensureVerifiedTestDb } from "../test-helpers/testDb";
import { readSalesSnapshot,readFinancialDashboard } from "./financialAnalytics";
import {readMonthlyCustomerSnapshot,readMonthlyCustomerRanking} from "./monthlyCustomerRanking";
import { salesRange,moneyKeys } from "./financialAnalyticsDomain";
import { appRouter } from "../routers";
import type { TrpcContext } from "../_core/context";
const money=(n:number)=>(n/100).toFixed(2);
const fixedNow=new Date("2026-12-08T00:00:00+07:00");
const month={period:"custom",startDate:"2026-12-01",endDate:"2026-12-31"} as const;
const week={period:"custom",startDate:"2026-11-30",endDate:"2026-12-06"} as const;
describe("SALES-02 real financial read model",()=>{
 it("reconciles approved sources, multi-item discounts, wallet/refunds and Bangkok boundaries against real schema",async()=>{
  const database=await ensureVerifiedTestDb(),tag="sales-"+randomUUID().slice(0,12);
  const rollback=new Error("FIXTURE_ROLLBACK");
  try {await database.transaction(async tx=>{
   const originalTimezone=String((await tx.execute(sql`SELECT @@session.time_zone AS zone`))[0] as any && ((await tx.execute(sql`SELECT @@session.time_zone AS zone`))[0] as any)[0].zone);
   await tx.execute(sql`SET time_zone='+00:00'`);
   const insert=async(statement:string,params:any[]=[])=>{
     const parts=statement.split("?");expect(parts.length).toBe(params.length+1);
     const stmt=sql.join(parts.flatMap((p,i)=>i<params.length?[sql.raw(p),sql`${params[i]}`]:[sql.raw(p)]),sql``);
     const id=Number(((await tx.execute(stmt))[0] as any).insertId);expect(id).toBeGreaterThan(0);return id;
   };
   try {
   const prior=await readSalesSnapshot(tx,salesRange(month,fixedNow));
   const priorLeaders=await readMonthlyCustomerSnapshot(tx,"2026-12","cashReceipts",fixedNow);
   const priorSpent=await readMonthlyCustomerSnapshot(tx,"2026-12","novelNet",fixedNow);
   const priorWeek=await readSalesSnapshot(tx,salesRange(week,fixedNow));
 const users=[];for(let i=1;i<=12;i++)users.push(await insert('INSERT INTO users(openId,name,role) VALUES (?,?,?)',[tag+'-user-'+i,'Fixture '+i,'user']));
 const a=await insert('INSERT INTO novels(title,slug,publicationStatus) VALUES (?,?,?)',['Fixture A',tag+'-a','published']);
 const b=await insert('INSERT INTO novels(title,slug,publicationStatus) VALUES (?,?,?)',['Fixture B',tag+'-b','published']);
 const ep:Record<number,number[]>={[a]:[],[b]:[]};
 for(const n of [a,b])for(let k=1;k<=12;k++)ep[n].push(await insert('INSERT INTO episodes(novelId,episodeNumber,title,isPublished) VALUES (?,?,?,?)',[n,String(k),'Fixture '+k,1]));
 const u1=users[0],u2=users[1];
 const d1='2026-11-30 17:00:00', last='2026-12-06 16:59:59', next='2026-12-06 17:00:00', weekStart='2026-11-29 17:00:00', previous='2026-11-29 16:59:59';
 let counter=0;
 async function order(user:number,items:[number,number,number][],coupon:number,points:number,source:string,at:string|null,status='approved'){
 const gross=items.reduce((n,x)=>n+x[2],0),total=gross-coupon-points;
 const id=await insert('INSERT INTO orders(orderNumber,userId,subtotal,discountAmount,pointsDiscountAmount,totalAmount,status,paymentStatus,couponCodeSnapshot,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?)',[tag+'-order-'+(++counter),user,money(gross),money(coupon),money(points),money(total),status,status==='approved'?'approved':'unpaid',coupon?'FIXTURE':null,'2026-11-20 00:00:00']);
 await insert('INSERT INTO payments(orderId,status,approvalSource,approvedAt,ocrConfidence) VALUES (?,?,?,?,0)',[id,status==='approved'?'approved':'pending',source,at]);
 for(const [novel,k,price] of items){await insert('INSERT INTO orderItems(orderId,novelId,episodeId,unitPrice,discountAmount,finalPrice) VALUES (?,?,?,?,?,?)',[id,novel,ep[novel][k],money(price),'0.00',money(price)]);}
 if(status==='approved'&&points>0)await insert('INSERT INTO pointsTransactions(userId,type,amount,balanceAfter,referenceType,referenceId,createdAt) VALUES (?,?,?,?,?,?,?)',[user,'redeem',money(points),'0.00','order',id,at]);
 if(status==='approved'&&source==='wallet'&&total>0)await insert('INSERT INTO walletTransactions(userId,type,amount,balanceBefore,balanceAfter,referenceType,referenceId,createdAt) VALUES (?,?,?,?,?,?,?,?)',[user,'debit',money(total),'1100.00',money(110000-total),'order',id,at]);
 return id;
 }
 const mixed=await order(u1,[[a,0,30000],[b,0,20000]],10000,5000,'manual',d1);
 await order(u1,[[a,1,20000]],0,2000,'wallet',d1);
 await order(u2,[[b,1,10000]],10000,0,'wallet',last);
 const upgrade=await order(u2,[[a,2,15000]],3000,0,'auto',next);
 await insert('INSERT INTO packageUpgrades(userId,novelId,packageEpisodeId,idempotencyKey,status,packagePriceSnapshot,creditAmountSnapshot,payableAmountSnapshot,quoteExpiresAt,orderId) VALUES (?,?,?,?,?,?,?,?,?,?)',[u2,a,ep[a][2],tag+'-upgrade','order_created','250.00','100.00','150.00','2026-12-07 00:00:00',upgrade]);
 await order(u2,[[b,2,50000]],0,0,'manual',null,'pending');
 await order(u2,[[b,3,7000]],0,0,'legacy',null);
 await order(u2,[[a,3,4000]],0,0,'manual',weekStart);
 await order(u2,[[a,4,3000]],0,0,'manual',previous);
 async function topup(user:number,base:number,bonus:number,status='approved'){
 const id=await insert('INSERT INTO walletTopups(userId,requestedAmount,bonusAmount,creditedAmount,status,approvedAt,createdAt) VALUES (?,?,?,?,?,?,?)',[user,money(base),money(bonus),money(base+bonus),status,status==='approved'?d1:null,d1]);
 if(status==='approved')await insert('INSERT INTO walletTransactions(userId,type,amount,balanceBefore,balanceAfter,referenceType,referenceId,createdAt) VALUES (?,?,?,?,?,?,?,?)',[user,'topup_approved',money(base+bonus),'0.00',money(base+bonus),'topup',id,d1]);
 }
 await topup(u1,100000,10000);await topup(u2,40000,0);await topup(u2,90000,0,'pending');
 for(let i=2;i<12;i++)await topup(users[i],1000*(i-1),0);
 async function chapter(user:number,novel:number,k:number,paid:number,linked:boolean,refund:boolean){
 const episode=ep[novel][k];let tx=null;
 if(linked)tx=await insert('INSERT INTO walletTransactions(userId,type,amount,balanceBefore,balanceAfter,referenceType,referenceId,createdAt) VALUES (?,?,?,?,?,?,?,?)',[user,'debit',money(paid),'800.00',money(80000-paid),'episode_purchase',episode,d1]);
 await insert('INSERT INTO episodePurchases(userId,novelId,episodeId,pricePaid,walletTransactionId,purchasedAt) VALUES (?,?,?,?,?,?)',[user,novel,episode,money(paid),tx,d1]);
 if(refund)await insert('INSERT INTO walletTransactions(userId,type,amount,balanceBefore,balanceAfter,referenceType,referenceId,createdAt) VALUES (?,?,?,?,?,?,?,?)',[user,'refund',money(paid),'0.00',money(paid),'episode_purchase',episode,last]);
 }
 await chapter(u1,b,4,8000,true,false);await chapter(u2,a,5,5000,true,true);await chapter(u2,b,5,0,false,false);await chapter(u2,b,6,4000,false,false);
 await insert('INSERT INTO purchases(userId,novelId,episodeId,orderId) VALUES (?,?,?,?)',[u1,a,ep[a][0],mixed]);
 await insert('INSERT INTO purchases(userId,novelId,episodeId,orderId) VALUES (?,?,?,?)',[u1,a,ep[a][6],mixed]); // entitlement-only mapping surrogate, no second sale
 await insert('INSERT INTO pointsTransactions(userId,type,amount,balanceAfter,referenceType,referenceId,createdAt) VALUES (?,?,?,?,?,?,?)',[u1,'redeem','25.00','0.00','sports_vote',1,d1]);

   const monthly=await readSalesSnapshot(tx,salesRange(month,fixedNow),"2026-12-01");
   const weekly=await readSalesSnapshot(tx,salesRange(week,fixedNow));
   const diff=(key:keyof typeof monthly.totals)=>monthly.totals[key]-prior.totals[key];
   expect(diff("orderGross")).toBe(95000);expect(diff("couponDiscount")).toBe(23000);
   expect(diff("pointsDiscount")).toBe(7000);expect(diff("pointsUsed")).toBe(7000);
   expect(diff("orderNet")).toBe(65000);expect(diff("directOrders")).toBe(47000);expect(diff("walletOrders")).toBe(18000);
   expect(diff("chapterSpend")).toBe(13000);expect(diff("chapterRefund")).toBe(5000);expect(diff("topupPrincipal")).toBe(195000);expect(diff("topupBonus")).toBe(10000);
   expect(diff("cashReceipts")).toBe(242000);expect(diff("novelNet")).toBe(73000);
   for(const k of moneyKeys)expect(monthly.daily.reduce((n,x)=>n+x[k],0)).toBe(monthly.totals[k]);
   expect(weekly.ranking.find(n=>n.novelId===a)?.net).toBe(43000);
   expect(weekly.ranking.find(n=>n.novelId===b)?.net).toBe(22000);
   expect(weekly.totals.novelNet-priorWeek.totals.novelNet).toBe(65000);
   expect(monthly.customers.find(x=>x.userId===u1)?.cashReceipts).toBe(135000);
   expect(monthly.customers.find(x=>x.userId===u2)?.cashReceipts).toBe(52000);
   const leaders=await readMonthlyCustomerSnapshot(tx,"2026-12","cashReceipts",fixedNow);
   expect(leaders.customers).toHaveLength(10);
   // Other integration files may leave legitimate synthetic transactions.
   // Merge their pre-insert top ten with the independent fixture oracle.
   const expected=[...priorLeaders.customers.map(c=>({userId:c.userId,cashReceipts:c.cashReceipts})),
     {userId:u1,cashReceipts:135000},{userId:u2,cashReceipts:52000},
     ...users.slice(2).map((userId,i)=>({userId,cashReceipts:(i+1)*1000}))].sort((a,b)=>b.cashReceipts-a.cashReceipts||a.userId-b.userId).slice(0,10);
   expect(leaders.customers.map(c=>({userId:c.userId,cashReceipts:c.cashReceipts}))).toEqual(expected);
   const first=leaders.customers.find(c=>c.userId===u1);
   if(expected.some(c=>c.userId===u1))expect(first).toMatchObject({directOrders:35000,topupPrincipal:100000,cashReceipts:135000,walletOrders:18000,chapterSpend:8000,topupBonus:10000,pointsDiscount:7000,couponDiscount:10000,orders:2,topups:1});
   if(expected.some(c=>c.userId===u2))expect(leaders.customers.find(c=>c.userId===u2)).toMatchObject({cashReceipts:52000,walletRefund:5000});
   expect(leaders.eligibleCount-priorLeaders.eligibleCount).toBe(12);
   expect(leaders.systemCashReceipts-leaders.attributedCash).toBe(leaders.unattributedCash);
   expect(leaders.isClosedMonth).toBe(false);
   expect(leaders.customers[0]).not.toHaveProperty("email");
   expect(leaders.customers[0]).not.toHaveProperty("passwordHash");
   const spent=await readMonthlyCustomerSnapshot(tx,"2026-12","novelNet",fixedNow);
   const expectedSpend=[...priorSpent.customers.map(c=>({userId:c.userId,novelNet:c.novelNet})),{userId:u1,novelNet:61000},{userId:u2,novelNet:12000}].sort((a,b)=>b.novelNet-a.novelNet||a.userId-b.userId).slice(0,10);
   expect(spent.customers.map(c=>({userId:c.userId,novelNet:c.novelNet}))).toEqual(expectedSpend);
   expect((await readMonthlyCustomerSnapshot(tx,"2026-11","cashReceipts",fixedNow)).isClosedMonth).toBe(true);
   expect(monthly.issues.find(x=>x.code==="ORDER_APPROVAL_DATE_UNKNOWN")!.count-(prior.issues.find(x=>x.code==="ORDER_APPROVAL_DATE_UNKNOWN")?.count??0)).toBe(1);
   expect(monthly.issues.some(x=>x.code==="CHAPTER_DEBIT_UNVERIFIED")).toBe(true);
   expect(monthly.details.some(x=>x.kind==="order"&&x.id===mixed)).toBe(true);
   // The SQL date source must not depend on the connection's non-UTC zone.
   await tx.execute(sql`SET time_zone='+07:00'`);
   const nonUtc=await readSalesSnapshot(tx,salesRange(month,fixedNow));
   expect(nonUtc.totals).toEqual(monthly.totals);
   // Cross-window ledger rows are not another sale. Use the already approved
   // order and topup fixtures, shift ONLY their ledger event into the next month,
   // and add an orphan order point movement to prove the audit counter.
   await tx.execute(sql`SET time_zone='+00:00'`);
   const shiftedOrder=await order(u1,[[a,8,10000]],0,1000,'wallet',d1);
   await tx.execute(sql`UPDATE walletTransactions SET createdAt='2027-01-01 01:00:00' WHERE referenceType='order' AND referenceId=${shiftedOrder}`);
   await tx.execute(sql`UPDATE pointsTransactions SET createdAt='2027-01-01 01:00:00' WHERE referenceType='order' AND referenceId=${shiftedOrder}`);
   const lateTopup=await insert('INSERT INTO walletTopups(userId,requestedAmount,bonusAmount,creditedAmount,status,approvedAt,createdAt) VALUES (?,?,?,?,?,?,?)',[u1,'100.00','10.00','110.00','approved',d1,d1]);
   await insert('INSERT INTO walletTransactions(userId,type,amount,balanceBefore,balanceAfter,referenceType,referenceId,createdAt) VALUES (?,?,?,?,?,?,?,?)',[u1,'topup_approved','110.00','0.00','110.00','topup',lateTopup,'2027-01-01 01:00:00']);
   await insert('INSERT INTO pointsTransactions(userId,type,amount,balanceAfter,referenceType,referenceId,createdAt) VALUES (?,?,?,?,?,?,?)',[u1,'refund','2.00','2.00','order',null,'2027-01-01 01:00:00']);
   const january=salesRange({period:"custom",startDate:"2027-01-01",endDate:"2027-01-01"},new Date("2027-01-03T00:00:00+07:00"));
   const jan=await readSalesSnapshot(tx,january);
   expect(jan.totals.cashReceipts).toBe(0);
   expect(jan.totals.novelNet).toBe(0);
   expect(jan.issues.find(x=>x.code==="UNMATCHED_WALLET_MOVEMENT")).toBeUndefined();
   expect(jan.issues.find(x=>x.code==="UNMATCHED_ORDER_POINTS_MOVEMENT")).toMatchObject({count:1,amount:200});
   } finally {await tx.execute(sql`SET time_zone=${originalTimezone}`);}
   throw rollback;
  });}catch(error){if(error!==rollback)throw error;}
 });
 it("returns a real read-only dashboard and a bounded payload",async()=>{
  const database=await ensureVerifiedTestDb();
  const report=await readFinancialDashboard(database,month,{now:fixedNow,compare:true,limit:20});
  expect(report.timezone).toBe("Asia/Bangkok");expect(report.methodology).toBe("sales-v1");expect(report.previous).not.toBeNull();
  expect(report).not.toHaveProperty("customers");expect(report).not.toHaveProperty("ranking");expect(report.details).toEqual([]);
 });
 it("rejects anonymous/non-admin callers before exposing financial data",async()=>{
  const ctx={req:{protocol:"https",headers:{}},res:{}} as TrpcContext;
  const unauth=appRouter.createCaller({...ctx,user:null});
  await expect(unauth.admin.analytics.dailyRevenue({period:"month",compare:false})).rejects.toMatchObject({code:"UNAUTHORIZED"});
  await expect(unauth.admin.analytics.monthlyCustomers({month:"2026-12",metric:"cashReceipts"})).rejects.toMatchObject({code:"UNAUTHORIZED"});
  const reader=appRouter.createCaller({...ctx,user:{id:123456789,openId:"sales-reader",role:"user",name:"reader",email:null,loginMethod:"test",createdAt:new Date(),updatedAt:new Date(),lastSignedIn:new Date()} as TrpcContext["user"]});
  await expect(reader.admin.analytics.dailyRevenue({period:"month",compare:false})).rejects.toThrow();
  await expect(reader.admin.analytics.monthlyCustomers({month:"2026-12",metric:"cashReceipts"})).rejects.toThrow();
 });
});

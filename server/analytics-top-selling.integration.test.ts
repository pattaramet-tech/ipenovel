// Migrated the original DB-dependent analytics-top-selling unit suite to the
// disposable integration project. Approval timestamps and real fixture IDs
// replace the old createdAt/insertId assumptions; all data is scoped/cleaned.
import { afterAll,beforeAll,describe,it,expect } from "vitest";
import { inArray,sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { ensureVerifiedTestDb } from "./test-helpers/testDb";
import { getTopSellingNovels,getTopSellingNovelsStats } from "./db";
import { readFinancialDashboard } from "./services/financialAnalytics";
import { users,novels,episodes,orders,orderItems,payments,wishlists } from "../drizzle/schema";
const stamp=(s:string)=>sql`FROM_UNIXTIME(${Date.parse(s)/1000})`;
const now=new Date("2001-02-03T00:00:00+07:00");
const today={period:"custom",startDate:"2001-02-02",endDate:"2001-02-02"} as const;
const both={period:"custom",startDate:"2001-02-01",endDate:"2001-02-02"} as const;
const ids=(r:any)=>{const n=Number(r[0]?.insertId);expect(n).toBeGreaterThan(0);return n;};
describe("Top Selling Novels Analytics - migrated real DB regression",()=>{
 let db:Awaited<ReturnType<typeof ensureVerifiedTestDb>>;
 const tag="sales-ranking-"+randomUUID().slice(0,8);
 const userIds:number[]=[],novelIds:number[]=[],episodeIds:number[]=[],orderIds:number[]=[];
 const eps:number[][]=[];
 async function sale(index:number,prices:string[],day:string,status:"approved"|"pending"="approved"){
  const subtotal=prices.reduce((n,v)=>n+Number(v),0).toFixed(2);
  const id=ids(await db.insert(orders).values({orderNumber:tag+"-"+orderIds.length,userId:userIds[0],subtotal,totalAmount:subtotal,status,paymentStatus:status==="approved"?"approved":"unpaid",createdAt:stamp("2001-01-01T01:00:00Z")}));
  orderIds.push(id);
  await db.insert(orderItems).values(prices.map((price,i)=>({orderId:id,novelId:novelIds[index],episodeId:eps[index][i],unitPrice:price,finalPrice:price})));
  await db.insert(payments).values({orderId:id,status:status==="approved"?"approved":"pending",approvalSource:"manual",approvedAt:status==="approved"?stamp(day):null,ocrConfidence:0});
 }
 beforeAll(async()=>{
  db=await ensureVerifiedTestDb();
  for(let i=0;i<3;i++)userIds.push(ids(await db.insert(users).values({openId:tag+"-"+i,name:tag})));
  for(let i=0;i<12;i++){
   const n=ids(await db.insert(novels).values({title:tag+" "+i,slug:tag+"-"+i,publicationStatus:"published"}));novelIds.push(n);eps[i]=[];
   for(let j=0;j<2;j++){const e=ids(await db.insert(episodes).values({novelId:n,episodeNumber:String(j+1),title:"Test chapter",isPublished:true}));episodeIds.push(e);eps[i].push(e);}
  }
  const at="2001-02-02T01:00:00+07:00";
  await sale(0,["15.00","15.00"],at);
  await sale(1,["20.00"],at);await sale(1,["25.00"],at);
  await sale(0,["50.00"],"2001-02-01T01:00:00+07:00");
  await sale(0,["500.00"],at,"pending");
  for(let i=2;i<12;i++)await sale(i,["1.00"],at);
  await db.insert(wishlists).values([...userIds.map(userId=>({userId,novelId:novelIds[0]})),...userIds.slice(0,2).map(userId=>({userId,novelId:novelIds[1]}))]);
 });
 afterAll(async()=>{
  if(!db)return;
  if(novelIds.length)await db.delete(wishlists).where(inArray(wishlists.novelId,novelIds));
  if(orderIds.length){await db.delete(orderItems).where(inArray(orderItems.orderId,orderIds));await db.delete(payments).where(inArray(payments.orderId,orderIds));await db.delete(orders).where(inArray(orders.id,orderIds));}
  if(episodeIds.length)await db.delete(episodes).where(inArray(episodes.id,episodeIds));
  if(novelIds.length)await db.delete(novels).where(inArray(novels.id,novelIds));
  if(userIds.length)await db.delete(users).where(inArray(users.id,userIds));
 });
 it("two items and three wishlist rows never multiply money or counts",async()=>{
  const r=await readFinancialDashboard(db,today,{now,limit:100});const n=r.novels.find(x=>x.novelId===novelIds[0]);
  expect(n).toMatchObject({totalRevenue:30,purchaseCount:2,soldEpisodesCount:2,wishlistCount:3});
 });
 it("two orders and two wishlist users preserve real sales counts",async()=>{
  const r=await readFinancialDashboard(db,today,{now,limit:100});expect(r.novels.find(x=>x.novelId===novelIds[1])).toMatchObject({totalRevenue:45,purchaseCount:2,wishlistCount:2});
 });
 it("filters by approval not creation, excludes pending, preserves exact totals",async()=>{
  const r=await readFinancialDashboard(db,both,{now,limit:100});
  expect(r.novels.find(x=>x.novelId===novelIds[0])).toMatchObject({totalRevenue:80,purchaseCount:3});
  expect(r.stats).toMatchObject({totalRevenue:135,totalPurchases:15,novelCount:12});
  const single=await readFinancialDashboard(db,today,{now,limit:100});expect(single.stats).toMatchObject({totalRevenue:85,totalPurchases:14,novelCount:12});
 });
 it("retains the ranking response shape and stable tie/limit behavior",async()=>{
  const r=await readFinancialDashboard(db,today,{now,limit:5});
  expect(r.novels).toHaveLength(5);expect(r.novels[0]).toMatchObject({rank:1,novelId:novelIds[1],novelTitle:expect.any(String),coverImageUrl:null,totalRevenue:45,purchaseCount:2,soldEpisodesCount:1,wishlistCount:2});
  expect(r.novels[0]).toHaveProperty("createdAt");expect(r.novels.slice(2).map(x=>x.novelId)).toEqual(novelIds.slice(2,5));
  expect((await readFinancialDashboard(db,today,{now,limit:20})).novels).toHaveLength(12);
 });
 it("legacy helpers still return valid shapes for all, today, 7d and month",async()=>{
  for(const period of ["all","today","7d","month"] as const){
   const ranked=await getTopSellingNovels(period,5),stats=await getTopSellingNovelsStats(period);
   expect(ranked.length).toBeLessThanOrEqual(5);expect(stats).toMatchObject({totalRevenue:expect.any(Number),totalPurchases:expect.any(Number),novelCount:expect.any(Number)});
   if(ranked.length)expect(ranked[0].rank).toBe(1);
  }
 });
});

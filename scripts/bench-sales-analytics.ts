import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import {drizzle} from "drizzle-orm/mysql2";
import {buildTestDbConnectionOptions} from "../server/test-helpers/testDbConnectionOptions";
import {__setDbForTests} from "../server/db";
import {appRouter} from "../server/routers";
import type {TrpcContext} from "../server/_core/context";
import express from "express";
import {createExpressMiddleware} from "@trpc/server/adapters/express";
import {writeFileSync} from "node:fs";
assert.equal(process.env.SALES_BENCH_CONFIRM,"DISPOSABLE_FIXTURE");
const url=process.env.TEST_DATABASE_URL!;
const parsed=new URL(url);
assert(!process.env.DATABASE_URL&&parsed.hostname==="127.0.0.1"&&["13306","16381","16382"].includes(parsed.port)&&parsed.pathname==="/ipenovel_test");
const c=await mysql.createConnection({...buildTestDbConnectionOptions(url,undefined),timezone:"Z"});
const query=async(s:string,p:any[]=[]) => (await c.query(s,p))[0] as any[];
const fixture={users:1200,novels:720,episodes:12000,orders:15000,topups:2400,chapters:500};
const D=1000000;
const stamp=(month:number,day:number)=>`2026-${String(month).padStart(2,"0")}-${String(day).padStart(2,"0")} 02:00:00`;
const count=(table:string)=>query("SELECT COUNT(*) AS n FROM "+table).then(r=>Number(r[0].n));
async function batch(table:string,cols:string[],data:any[][]){
 for(let i=0;i<data.length;i+=300){const part=data.slice(i,i+300);await c.query("INSERT INTO "+table+" ("+cols.join(",")+") VALUES "+part.map(()=> "("+cols.map(()=>"?").join(",")+")").join(","),part.flat());}
}
let server:any,committed=false;
try{
 const identity=(await query("SELECT DATABASE() AS db, VERSION() AS version"))[0];assert.equal(identity.db,"ipenovel_test");
 await c.query("SET time_zone='+00:00'");
 const existing=await count("orders");
 if(existing===0){
   for(const t of ["users","novels","episodes","orders","payments","walletTopups","walletTransactions","episodePurchases"])assert.equal(await count(t),0,"isolated empty fixture");
   await c.beginTransaction();
   await batch("users",["id","openId","name","role"],Array.from({length:fixture.users},(_,i)=>[D+i,"sales-bench-"+i,"Benchmark "+i,i===0?"admin":"user"]));
   await batch("novels",["id","title","slug","publicationStatus"],Array.from({length:fixture.novels},(_,i)=>[D+i,"Benchmark Novel "+i,"sales-bench-"+i,"published"]));
   await batch("episodes",["id","novelId","episodeNumber","title","isPublished"],Array.from({length:fixture.episodes},(_,i)=>[D+i,D+i%fixture.novels,String(Math.floor(i/fixture.novels)+1),"Benchmark",1]));
   const orders:any[][]=[],items:any[][]=[],payments:any[][]=[],wallet:any[][]=[],points:any[][]=[],topups:any[][]=[],chapters:any[][]=[];
   let wid=D;
   for(let i=0;i<fixture.orders;i++){
    const id=D+i,u=D+i%fixture.users,month=9+Math.floor(i/5000),day=1+i%28,when=stamp(month,day),cp=i%5===0?10:0,pt=i%4===0?5:0,total=100-cp-pt,w=i%3===0;
    orders.push([id,"sales-bench-"+i,u,100,cp,pt,total,"approved","approved",when]);
    payments.push([id,id,"approved",w?"wallet":"manual",when,0]);
    const a=i%fixture.episodes,b=(i+701)%fixture.episodes;
    items.push([id,D+a%fixture.novels,D+a,60,0,60],[id,D+b%fixture.novels,D+b,40,0,40]);
    if(w)wallet.push([wid++,u,"debit",total,1000,1000-total,"order",id,when]);
    if(pt)points.push([u,"redeem",pt,0,"order",id,when]);
   }
   await batch("orders",["id","orderNumber","userId","subtotal","discountAmount","pointsDiscountAmount","totalAmount","status","paymentStatus","createdAt"],orders);
   await batch("payments",["id","orderId","status","approvalSource","approvedAt","ocrConfidence"],payments);
   await batch("orderItems",["orderId","novelId","episodeId","unitPrice","discountAmount","finalPrice"],items);
   for(let i=0;i<fixture.topups;i++){
    const id=D+i,u=D+i%fixture.users,when=stamp(9+Math.floor(i/800),1+i%28);
    topups.push([id,u,200,10,210,"approved",when,when]);wallet.push([wid++,u,"topup_approved",210,0,210,"topup",id,when]);
   }
   for(let i=0;i<fixture.chapters;i++){
    const id=D+i,u=D+i%fixture.users,ep=D+i,when=stamp(10,1+i%28),tx=wid++;
    wallet.push([tx,u,"debit",2,100,98,"episode_purchase",ep,when]);chapters.push([id,u,D+i%fixture.novels,ep,2,tx,when]);
    if(i%10===0)wallet.push([wid++,u,"refund",2,98,100,"episode_purchase",ep,stamp(11,1+i%28)]);
   }
   await batch("walletTopups",["id","userId","requestedAmount","bonusAmount","creditedAmount","status","approvedAt","createdAt"],topups);
   await batch("walletTransactions",["id","userId","type","amount","balanceBefore","balanceAfter","referenceType","referenceId","createdAt"],wallet);
   await batch("pointsTransactions",["userId","type","amount","balanceAfter","referenceType","referenceId","createdAt"],points);
   await batch("episodePurchases",["id","userId","novelId","episodeId","pricePaid","walletTransactionId","purchasedAt"],chapters);
   await c.commit();committed=true;
 }else{
   assert.equal(existing,fixture.orders);assert.equal(await count("orderItems"),fixture.orders*2);
   assert.equal(Number((await query("SELECT COUNT(*) n FROM orders WHERE orderNumber LIKE 'sales-bench-%'"))[0].n),fixture.orders);committed=true;
 }
 const db=drizzle({client:c});__setDbForTests(db);
 const input={period:"custom",startDate:"2026-10-01",endDate:"2026-10-31",compare:true,limit:20} as const;
 const admin={id:D,openId:"sales-bench-0",name:"Benchmark Admin",role:"admin",email:null,loginMethod:"test",createdAt:new Date(),updatedAt:new Date(),lastSignedIn:new Date()} as TrpcContext["user"];
 const app=express();
 app.use("/api/trpc",createExpressMiddleware({router:appRouter,createContext:({req,res})=>({req,res,user:admin,authSession:null,authSessionExpiresAt:null})}));
 server=app.listen(0,"127.0.0.1");await new Promise<void>((resolve,reject)=>{server.once("listening",resolve);server.once("error",reject);});
 const address=server.address();assert(address&&typeof address!=="string");
 const base="http://127.0.0.1:"+address.port+"/api/trpc/admin.analytics.dailyRevenue";
 async function request(value:any,endpoint=base){const start=performance.now();const response=await fetch(endpoint+"?input="+encodeURIComponent(JSON.stringify({json:value})));const body:any=await response.json();assert.equal(response.status,200,JSON.stringify(body).slice(0,250));return {ms:performance.now()-start,report:body.result.data.json};}
 const sample=await request(input);assert.equal(sample.report.totals.orderGross,50000000);assert.equal(sample.report.totals.couponDiscount,1000000);assert.equal(sample.report.totals.pointsDiscount,625000);assert.equal(sample.report.totals.novelNet,48475000);assert.equal(sample.report.totals.topupPrincipal,16000000);assert.equal(sample.report.issues.length,0);
 const all=await request({period:"all",compare:false,limit:20});assert.equal(all.report.totals.orders,fixture.orders);assert.equal(all.report.issues.length,0);
 const percentile=(a:number[],p:number)=>a.slice().sort((x,y)=>x-y)[Math.ceil(a.length*p)-1];
 const measure=async(v:any,n:number,endpoint=base)=>{const times:number[]=[];for(let i=0;i<n;i++)times.push((await request(v,endpoint)).ms);return {samples:n,p50:percentile(times,.50),p95:percentile(times,.95),min:Math.min(...times),max:Math.max(...times),values:times};};
 const rankEndpoint=base.replace("dailyRevenue","monthlyCustomers");
 const rankInput={month:"2026-10",metric:"cashReceipts"};
 const rankSample=(await request(rankInput,rankEndpoint)).report;
 // Independent oracle from deterministic seed contract: only October direct
 // orders and principal credits, no wallet debits, bonuses or chapter spends.
 const expectedCash=new Map<number,number>();
 const addCash=(id:number,n:number)=>expectedCash.set(id,(expectedCash.get(id)??0)+n);
 for(let i=5000;i<10000;i++)if(i%3!==0)addCash(D+i%fixture.users,(100-(i%5===0?10:0)-(i%4===0?5:0))*100);
 for(let i=800;i<1600;i++)addCash(D+i%fixture.users,20000);
 const expectedTop=Array.from(expectedCash).sort((a,b)=>b[1]-a[1]||a[0]-b[0]).slice(0,10);
 assert.deepEqual(rankSample.customers.map((c:any)=>[c.userId,c.cashReceipts]),expectedTop);
 assert.equal(rankSample.systemCashReceipts,sample.report.totals.cashReceipts);
 assert.equal(rankSample.attributedCash,rankSample.systemCashReceipts);
 assert.equal(rankSample.unattributedCash,0);assert.equal(rankSample.issues.length,0);
 const campaignEndpoint=base.replace("dailyRevenue","couponCampaignPreview");
 const localDay=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Bangkok",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
 const campaignInput={month:"2026-10",name:"Benchmark Preview Only",startDate:localDay,endDate:new Date(Date.parse(localDay+"T00:00:00Z")+30*86400000).toISOString().slice(0,10),selected:expectedTop.map(([userId])=>({userId,rule:{type:"percentage",value:"10",cap:"25",minimum:"50"}}))};
 const campaignSample=(await request(campaignInput,campaignEndpoint)).report;
 assert.deepEqual(campaignSample.recipients.map((c:any)=>[c.userId,c.cashReceipts]),expectedTop);
 assert.equal(campaignSample.canApply,true);assert.equal(campaignSample.createCount,10);assert.equal(campaignSample.budget,25000);
 const campaignPreview=await measure(campaignInput,20,campaignEndpoint);
 assert(campaignPreview.p95<=500,"Campaign preview p95 exceeded 500 ms");
 const result={identity,fixture,campaignPreview,customerRanking:await measure(rankInput,20,rankEndpoint),customerTop10:expectedTop,month:await measure(input,20),all:await measure({period:"all",compare:false,limit:20},10),monthTotals:sample.report.totals,allTotals:all.report.totals,method:"actual HTTP tRPC, loopback fixed synthetic admin context, sequential warmed requests; auth service not benchmarked"};
 const suffix=String(identity.version).includes("MariaDB")?"maria":"mysql84";writeFileSync("sales-analytics-benchmark-"+suffix+".json",JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
}finally{if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));__setDbForTests(null);if(!committed)await c.rollback().catch(()=>{});await c.end();}

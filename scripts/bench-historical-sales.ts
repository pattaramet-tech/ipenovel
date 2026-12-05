import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import {drizzle} from "drizzle-orm/mysql2";
import express from "express";
import {createExpressMiddleware} from "@trpc/server/adapters/express";
import {writeFileSync} from "node:fs";
import {buildTestDbConnectionOptions} from "../server/test-helpers/testDbConnectionOptions";
import {__setDbForTests} from "../server/db";
import {appRouter} from "../server/routers";
import type {TrpcContext} from "../server/_core/context";
import {historicalSalesCsv,type HistoricalReport} from "../shared/historicalSalesCsv";
assert.equal(process.env.SALES_BENCH_CONFIRM,"DISPOSABLE_FIXTURE");
const url=process.env.TEST_DATABASE_URL!,parsed=new URL(url);
assert(!process.env.DATABASE_URL&&parsed.hostname==="127.0.0.1"&&["13306","16381","16382"].includes(parsed.port)&&parsed.pathname==="/ipenovel_test");
const c=mysql.createPool({...buildTestDbConnectionOptions(url,undefined),timezone:"Z",connectionLimit:4});
const query=async(s:string)=>(await c.query(s))[0] as any[];
let server:any;
try{
 const identity=(await query("SELECT DATABASE() db,VERSION() version"))[0];assert.equal(identity.db,"ipenovel_test");
 const counts=(await query("SELECT COUNT(*) n,SUM(orderNumber LIKE 'sales-bench-%') fixture FROM orders"))[0];
 assert.equal(Number(counts.n),15000);assert.equal(Number(counts.fixture),15000);
 assert.equal(Number((await query("SELECT COUNT(*) n FROM orderItems"))[0].n),30000);
 assert(Date.now()>Date.parse("2026-11-28T02:00:00Z"));
 __setDbForTests(drizzle({client:c}));
 const admin={id:1000000,openId:"sales-bench-0",name:"Benchmark Admin",role:"admin",email:null,loginMethod:"test",createdAt:new Date(),updatedAt:new Date(),lastSignedIn:new Date()} as TrpcContext["user"];
 const app=express();
 app.use("/api/trpc",createExpressMiddleware({router:appRouter,createContext:({req,res})=>({req,res,user:admin,authSession:null,authSessionExpiresAt:null})}));
 server=app.listen(0,"127.0.0.1");await new Promise<void>((resolve,reject)=>{server.once("listening",resolve);server.once("error",reject);});
 const address=server.address();assert(address&&typeof address!=="string");
 const endpoint="http://127.0.0.1:"+address.port+"/api/trpc/admin.analytics.historicalSales";
 const year={startDate:"2026-01-01",endDate:"2026-12-31",compare:true};
 const month={startDate:"2026-10-01",endDate:"2026-10-31",compare:true};
 const expected={orders:15000,orderGross:150000000,couponDiscount:3000000,pointsDiscount:1875000,orderNet:145125000,novelNet:145215000,topupPrincipal:48000000,topupBonus:2400000,chapterSpend:100000,chapterRefund:10000,buyers:1200,cashReceipts:48000000};
 for(let i=0;i<15000;i++)if(i%3!==0)expected.cashReceipts+=(100-(i%5===0?10:0)-(i%4===0?5:0))*100;
 async function request(input:typeof year){
   const start=performance.now(),response=await fetch(endpoint+"?input="+encodeURIComponent(JSON.stringify({json:input}))),body:any=await response.json();
   assert.equal(response.status,200,JSON.stringify(body).slice(0,200));
   return {ms:performance.now()-start,report:body.result.data.json as HistoricalReport};
 }
 const annual=(await request(year)).report;
 for(const [key,value] of Object.entries(expected))assert.equal(annual.current.totals[key as keyof typeof annual.current.totals],value,key);
 assert.equal(annual.current.issues.length,0);assert.equal(annual.previous?.totals.orders,0);
 assert.equal(annual.current.monthly.filter(m=>m.orders>0).length,3);
 assert.equal(annual.current.monthly.reduce((n,m)=>n+m.orders,0),15000);
 assert.equal(annual.current.monthly.reduce((n,m)=>n+m.buyers,0),3600);
 assert.equal(annual.current.totals.buyers,1200);
 const monthly=(await request(month)).report;
 assert.equal(monthly.current.totals.novelNet,48475000);
 assert.equal(monthly.current.totals.orders,5000);
 const stats=(values:number[])=>({samples:values.length,p95:[...values].sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1],values});
 async function measure(input:typeof year,n:number){const times:number[]=[];for(let i=0;i<n;i++)times.push((await request(input)).ms);return stats(times);}
 const exportTimes:number[]=[];let bytes=0;
 for(let i=0;i<20;i++){
  const t=performance.now(),csv=historicalSalesCsv(annual,"daily");exportTimes.push(performance.now()-t);bytes=Buffer.byteLength(csv);
  assert.equal(csv.charCodeAt(0),0xfeff);assert(!/userId|openId|orderNumber|paymentSlip/.test(csv));assert(csv.includes("1452150.00"));
 }
 const result={identity,fixture:{orders:15000,months:3},year:await measure(year,10),month:await measure(month,15),csv:stats(exportTimes),csvBytes:bytes,yearTotals:annual.current.totals,method:"actual admin HTTP tRPC, fixed fixture context, sequential warmed requests; CSV from exact response"};
 const suffix=String(identity.version).includes("MariaDB")?"maria":"mysql84";
 writeFileSync("sales-history-benchmark-"+suffix+".json",JSON.stringify(result,null,2));
 console.log(JSON.stringify(result,null,2));
 assert(result.month.p95<=500,"monthly historical report p95 exceeds 500ms");
 assert(result.year.p95<=1000,"annual historical report p95 exceeds 1000ms");
}finally{if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));__setDbForTests(null);await c.end();}

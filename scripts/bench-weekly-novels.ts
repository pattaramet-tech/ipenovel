import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import {drizzle} from "drizzle-orm/mysql2";
import express from "express";
import {createExpressMiddleware} from "@trpc/server/adapters/express";
import {writeFileSync} from "node:fs";
import {buildTestDbConnectionOptions} from "../server/test-helpers/testDbConnectionOptions";
import {__setDbForTests} from "../server/db";
import {appRouter} from "../server/routers";
import {weeklyNovelRange} from "../server/services/weeklyNovelRanking";

assert.equal(process.env.SALES_BENCH_CONFIRM,"DISPOSABLE_FIXTURE");
const url=process.env.TEST_DATABASE_URL!;
const parsed=new URL(url);
assert(!process.env.DATABASE_URL&&parsed.hostname==="127.0.0.1"&&["13306","16381","16382"].includes(parsed.port)&&parsed.pathname==="/ipenovel_test");
const pool=mysql.createPool({...buildTestDbConnectionOptions(url,undefined),timezone:"Z",connectionLimit:4});
const query=async(s:string,p:any[]=[]) => (await pool.query(s,p))[0] as any[];
const D=1000000,range=weeklyNovelRange(),from=D+5000,to=D+10000;
let server:any,shifted=false;
try{
  const identity=(await query("SELECT DATABASE() db,VERSION() version"))[0];
  assert.equal(identity.db,"ipenovel_test");
  const [orders]=await query("SELECT COUNT(*) n,SUM(orderNumber LIKE 'sales-bench-%') fixture FROM orders");
  assert.equal(Number(orders.n),15000);assert.equal(Number(orders.fixture),15000);
  assert.equal(Number((await query("SELECT COUNT(*) n FROM orderItems"))[0].n),30000);
  const [baseline]=await query("SELECT COUNT(*) n FROM orders o INNER JOIN payments p ON p.orderId=o.id WHERE o.id>=? AND o.id<? AND p.approvedAt=o.createdAt",[from,to]);
  assert.equal(Number(baseline.n),5000);
  // Keep the inherited 15,000-order dataset; place one representative
  // 5,000-order slice in the current Bangkok week. Restore dates in finally.
  assert(range.start!==null&&range.end-range.start>=2);
  const eventAt=Math.floor((range.start!+range.end)/2);
  assert(range.start!> Date.parse("2026-11-28T02:00:00Z")/1000,
    "weekly benchmark requires a week after the original synthetic seed");
  shifted=true;
  await query("UPDATE payments SET approvedAt=FROM_UNIXTIME(?) WHERE orderId>=? AND orderId<?",[eventAt,from,to]);
  await query("UPDATE walletTransactions SET createdAt=FROM_UNIXTIME(?) WHERE referenceType='order' AND referenceId>=? AND referenceId<?",[eventAt,from,to]);
  await query("UPDATE pointsTransactions SET createdAt=FROM_UNIXTIME(?) WHERE referenceType='order' AND referenceId>=? AND referenceId<?",[eventAt,from,to]);
  const expected=new Map<number,{net:number;buyers:Set<number>}>();
  for(let i=5000;i<10000;i++){
    const total=(100-(i%5===0?10:0)-(i%4===0?5:0))*100;
    for(const [ep,net] of [[i%12000,total*0.6],[(i+701)%12000,total*0.4]]){
      const id=D+ep%720,row=expected.get(id)??{net:0,buyers:new Set<number>()};
      assert(Number.isInteger(net));row.net+=net;row.buyers.add(D+i%1200);expected.set(id,row);
    }
  }
  const top=Array.from(expected).sort((a,b)=>b[1].net-a[1].net||b[1].buyers.size-a[1].buyers.size||a[0]-b[0]).slice(0,10).map(([id])=>id);
  const app=express();
  app.use("/api/trpc",createExpressMiddleware({router:appRouter,createContext:({req,res})=>({req,res,user:null,authSession:null,authSessionExpiresAt:null})}));
  server=app.listen(0,"127.0.0.1");await new Promise<void>((resolve,reject)=>{server.once("listening",resolve);server.once("error",reject);});
  const address=server.address();assert(address&&typeof address!=="string");
  const endpoint="http://127.0.0.1:"+address.port+"/api/trpc/home.weeklyTopNovels";
  async function request(){
    const start=performance.now(),response=await fetch(endpoint),body:any=await response.json();
    assert.equal(response.status,200,JSON.stringify(body).slice(0,200));
    const report=body.result.data.json;
    assert.equal(report.weekStart,range.startDate);
    assert.deepEqual(report.novels.map((n:any)=>n.id),top);
    for(const n of report.novels)assert.deepEqual(Object.keys(n).sort(),["coverImageUrl","id","rank","slug","title"]);
    return performance.now()-start;
  }
  const cold:number[]=[],warm:number[]=[];
  for(let i=0;i<10;i++){__setDbForTests(drizzle({client:pool}));cold.push(await request());}
  for(let i=0;i<20;i++)warm.push(await request());
  const stats=(samples:number[])=>({samples:samples.length,p95:[...samples].sort((a,b)=>a-b)[Math.ceil(samples.length*.95)-1],values:samples});
  const result={identity,week:range.startDate,fixture:{orders:15000,weekOrders:5000,novels:720},cold:stats(cold),warm:stats(warm),top,
    method:"actual anonymous HTTP tRPC, separate DB wrapper per cold sample, same cached ranking for warm samples"};
  const suffix=String(identity.version).includes("MariaDB")?"maria":"mysql84";
  writeFileSync("sales-weekly-benchmark-"+suffix+".json",JSON.stringify(result,null,2));
  console.log(JSON.stringify(result,null,2));
  assert(result.cold.p95<=500,"weekly cold p95 exceeds 500ms");
  assert(result.warm.p95<=100,"weekly warm p95 exceeds 100ms");
}finally{
  if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));
  __setDbForTests(null);
  try{
    if(shifted){
      await query("UPDATE payments p JOIN orders o ON o.id=p.orderId SET p.approvedAt=o.createdAt WHERE o.id>=? AND o.id<?",[from,to]);
      await query("UPDATE walletTransactions w JOIN orders o ON o.id=w.referenceId SET w.createdAt=o.createdAt WHERE w.referenceType='order' AND o.id>=? AND o.id<?",[from,to]);
      await query("UPDATE pointsTransactions p JOIN orders o ON o.id=p.referenceId SET p.createdAt=o.createdAt WHERE p.referenceType='order' AND o.id>=? AND o.id<?",[from,to]);
      assert.equal(Number((await query("SELECT COUNT(*) n FROM payments p JOIN orders o ON o.id=p.orderId WHERE o.id>=? AND o.id<? AND p.approvedAt=o.createdAt",[from,to]))[0].n),5000);
    }
  }finally{await pool.end();}
}

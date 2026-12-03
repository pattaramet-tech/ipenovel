// Browser smoke on the actual built SPA + real tRPC with a synthetic admin.
// A loopback-only server; no production session, no mutation, no external I/O.
import assert from "node:assert/strict";
import path from "node:path";
import { performance } from "node:perf_hooks";
import mysql from "mysql2/promise";
import express from "express";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { drizzle } from "drizzle-orm/mysql2";
import { chromium } from "@playwright/test";
import { buildTestDbConnectionOptions, parseTestDbTransportMode, isLoopbackTestHost } from "../server/test-helpers/testDbConnectionOptions";
import { __setDbForTests } from "../server/db";
import { appRouter } from "../server/routers";
import type { TrpcContext } from "../server/_core/context";
const url=process.env.TEST_DATABASE_URL;
assert.equal(process.env.HH_BENCH_CONFIRM,"DISPOSABLE_FIXTURE");
assert(url && isLoopbackTestHost(new URL(url).hostname));
const pool=mysql.createPool({...buildTestDbConnectionOptions(url,parseTestDbTransportMode(process.env.TEST_DATABASE_TRANSPORT)),connectionLimit:5});
let server:ReturnType<ReturnType<typeof express>["listen"]>|undefined;
try {
  const [identity]=await pool.query<any[]>("SELECT DATABASE() AS db");
  assert.equal(identity[0].db,"ipenovel_test");
  const [fixture]=await pool.query<any[]>("SELECT COUNT(*) AS n FROM novels WHERE slug LIKE 'hh-fixture-%'");
  assert(Number(fixture[0].n)>=1000,"completed benchmark fixture required");
  const [state]=await pool.query<any[]>("SELECT complete,version FROM hybridHealthMetadataState WHERE id=1");
  assert.equal(Number(state[0]?.complete),1);
  assert.equal(Number(state[0]?.version),1);
  process.env.HYBRID_HEALTH_METADATA_ENABLED="1";
  __setDbForTests(drizzle({client:pool}));
  const app=express();
  app.use("/api/trpc",(req,res,next)=>req.method==="GET"?next():res.sendStatus(405));
  app.use("/api/trpc",createExpressMiddleware({router:appRouter,createContext:()=>({user:{id:1,role:"admin",name:"Fixture Admin",openId:"hh-fixture",email:"fixture@example.test",loginMethod:"google",createdAt:new Date(),updatedAt:new Date(),lastSignedIn:new Date()},req:{headers:{},protocol:"http"},res:{}} as unknown as TrpcContext)}));
  const dist=path.resolve("dist/public");
  app.use(express.static(dist));
  app.get("/admin/hybrid-health",(_req,res)=>res.sendFile(path.join(dist,"index.html")));
  server=app.listen(0,"127.0.0.1");
  await new Promise<void>((resolve,reject)=>{server!.once("listening",resolve);server!.once("error",reject)});
  const address=server.address();
  assert(address && typeof address!=="string");
  const origin="http://127.0.0.1:"+address.port;
  const browser=await chromium.launch({headless:true});
  try {
    for(const viewport of [{width:1366,height:900},{width:390,height:844}]){
      const ctx=await browser.newContext({viewport,serviceWorkers:"block"});
      try {
        await ctx.route("**/*",route=>{const u=new URL(route.request().url());return u.origin===origin&&route.request().method()==="GET"?route.continue():route.abort()});
        const page=await ctx.newPage();
        const started=performance.now();
        await page.goto(origin+"/admin/hybrid-health",{waitUntil:"domcontentloaded"});
        await page.locator("tbody tr").filter({hasText:"HH fixture"}).first().waitFor({state:"visible",timeout:10000});
        const elapsed=Math.round(performance.now()-started);
        console.log("UI first row",JSON.stringify({viewport:viewport.width,ms:elapsed}));
        assert(elapsed<=2000,"first visible row must be <=2000ms");
        assert.equal(await page.locator("tbody tr").filter({hasText:"HH fixture"}).count(),25);
      } finally { await ctx.close(); }
    }
  } finally { await browser.close(); }
} finally {
  if(server) await new Promise<void>(resolve=>server!.close(()=>resolve()));
  __setDbForTests(null);
  await pool.end();
}

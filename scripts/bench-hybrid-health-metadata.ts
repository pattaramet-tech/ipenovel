// Explicit, disposable local benchmark. Never reads DATABASE_URL.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import mysql, { type RowDataPacket } from "mysql2/promise";
import express from "express";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { drizzle } from "drizzle-orm/mysql2";
import { buildTestDbConnectionOptions, parseTestDbTransportMode, isLoopbackTestHost } from "../server/test-helpers/testDbConnectionOptions";
import { __setDbForTests } from "../server/db";
import { appRouter } from "../server/routers";
import type { TrpcContext } from "../server/_core/context";
import { buildCandidateNovelIdsQuery, buildAggregatesForNovelIdsQuery, buildSummaryBatchQuery, type HybridHealthOverviewQueryParams } from "../server/services/hybridHealthQueries";
import { installHybridHealthMetadata, backfillHybridHealthBatch } from "./lib/hybridHealthMetadata.mjs";

const url = process.env.TEST_DATABASE_URL;
assert.equal(process.env.HH_BENCH_CONFIRM, "DISPOSABLE_FIXTURE");
assert(url && isLoopbackTestHost(new URL(url).hostname), "Loopback-only fixture");
const options = buildTestDbConnectionOptions(url, parseTestDbTransportMode(process.env.TEST_DATABASE_TRANSPORT));
const conn = await mysql.createConnection(options);
const pool = mysql.createPool({...options, connectionLimit: 5});
const db = drizzle({client: pool});
const base: HybridHealthOverviewQueryParams = {page:1,pageSize:25,lookahead:true,status:"missing_plaintext",publicationStatus:"all",saleMode:"all",purchasedOnly:false,sortBy:"novelId",sortOrder:"desc"};
const rows = async (sql: string, values: any[] = []) => (await conn.execute<RowDataPacket[]>(sql,values))[0];
const run = async (sql: string, values: any[] = []) => conn.execute(sql,values);
const novelCount = Number(process.env.HH_BENCH_NOVELS ?? 1000), episodesPerNovel = 50;
assert(Number.isSafeInteger(novelCount) && novelCount >= 1000 && novelCount <= 2000);
const packageBytes = Number(process.env.HH_BENCH_PACKAGE_BYTES ?? 262144);
assert(Number.isSafeInteger(packageBytes) && packageBytes >= 262144 && packageBytes <= 1048576);
let server: ReturnType<ReturnType<typeof express>["listen"]> | undefined;
try {
  assert.equal((await rows("SELECT DATABASE() AS db"))[0].db,"ipenovel_test");
  const reuse = process.env.HH_BENCH_REUSE_LEGACY_FIXTURE === "1";
  const novelRows = Number((await rows("SELECT COUNT(*) AS n FROM novels"))[0].n);
  const episodeRows = Number((await rows("SELECT COUNT(*) AS n FROM episodes"))[0].n);
  if(reuse){
    assert.equal(novelRows,novelCount);
    assert.equal(episodeRows,novelCount*episodesPerNovel);
    assert.equal(Number((await rows("SELECT COUNT(*) AS n FROM novels WHERE slug LIKE 'hh-fixture-%'"))[0].n),novelCount);
    assert.equal(Number((await rows("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('hybridHealthMetadata','hybridHealthMetadataState')"))[0].n),0);
  }else{
    assert.equal(novelRows,0,"fresh disposable catalog required");
    assert.equal(episodeRows,0);
  }
  console.log("ENGINE", (await rows("SELECT VERSION() AS version"))[0].version);
  if(!reuse){
  // Generate on the server; no production data, no large payloads crossing the wire.
  for(let i=1;i<=novelCount;i+=100){
    const batch=Array.from({length:Math.min(100,novelCount-i+1)},(_,j)=>i+j);
    await run("INSERT INTO novels (id,title,slug,publicationStatus) VALUES "+batch.map(()=>"(?,?,?,?)").join(","),batch.flatMap(n=>[n,"HH fixture "+String(n).padStart(4,"0"),"hh-fixture-"+n,n%7===0?"archived":"published"]));
  }
  for(let n=1;n<=novelCount;n+=10){
    const items=Array.from({length:Math.min(10,novelCount-n+1)*episodesPerNovel},(_,j)=>({novel:n+Math.floor(j/episodesPerNovel),ep:j%episodesPerNovel+1}));
    await run("INSERT INTO episodes (novelId,episodeNumber,title,content,fileUrl,saleMode,isPublished) VALUES "+items.map(()=>"(?,?,?,CASE WHEN ?=0 THEN NULL WHEN ?=1 THEN '   ' ELSE REPEAT('x',?) END,?,?,?)").join(","),items.flatMap(({novel,ep})=>[novel,String(ep),"Fixture "+ep,ep===50?novel%5:ep%5,ep===50?novel%5:ep%5,ep===50?packageBytes:8192,ep%3===0?"legacy-fixture":null,ep===50?"package":"chapter",ep%4===0?0:1]));
  }
  // Both entitlement sources, including overlapping purchase records.
  await run("INSERT INTO purchases (userId,novelId,episodeId,orderId) SELECT 1,novelId,id,1 FROM episodes WHERE MOD(id,11)=0");
  await run("INSERT INTO episodePurchases (userId,novelId,episodeId,pricePaid) SELECT 1,novelId,id,0 FROM episodes WHERE MOD(id,13)=0 OR MOD(id,11)=0");
  }
  console.log("FIXTURE", await rows("SELECT COUNT(*) AS episodes, SUM(OCTET_LENGTH(content)) AS contentBytes FROM episodes"));
  __setDbForTests(db);
  const app=express();
  app.use("/api/trpc",createExpressMiddleware({router:appRouter,createContext:()=>({user:{id:1,role:"admin"},req:{headers:{},protocol:"http"},res:{}} as unknown as TrpcContext)}));
  server=app.listen(0,"127.0.0.1");
  await new Promise<void>((resolve,reject)=>{server!.once("listening",resolve);server!.once("error",reject)});
  const address=server.address();
  assert(address && typeof address!=="string");
  const endpoint="http://127.0.0.1:"+address.port+"/api/trpc/admin.hybridHealth.overview";
  const inputs: HybridHealthOverviewQueryParams[]=[
    base,{...base,page:2},{...base,status:"legacy_only",saleMode:"package"},
    {...base,status:"missing_both",purchasedOnly:true},{...base,status:"has_plaintext",sortBy:"title",sortOrder:"asc"},
    {...base,status:"all",publicationStatus:"archived"},{...base,search:"0999"},{...base,status:"all",purchasedOnly:true},
  ];
  async function request(input: HybridHealthOverviewQueryParams, timeout=20000){
    const started=performance.now();
    const response=await fetch(endpoint+"?input="+encodeURIComponent(JSON.stringify({json:input})),{signal:AbortSignal.timeout(timeout)});
    const body=await response.json() as any;
    assert.equal(response.status,200,JSON.stringify(body.error??{}));
    return {ms:performance.now()-started,data:body.result.data.json};
  }
  async function measure(label:string, loops:number){
    const times:number[]=[];
    const outputs=[];
    for(let i=0;i<loops;i++){
      // Legacy reference is allowed to finish solely to compare exact results.
      // Log requests over the original 20s budget; do not relax metadata SLA.
      const result=await request(inputs[i%inputs.length],label.startsWith("legacy")?120000:20000);
      times.push(result.ms);
      outputs.push(result.data);
    }
    times.sort((a,b)=>a-b);
    const p95=times[Math.ceil(times.length*.95)-1];
    console.log("HTTP",label,JSON.stringify({samples:times.length,p95:Math.round(p95),max:Math.round(times.at(-1)!),over20s:times.filter(ms=>ms>20000).length}));
    return {p95,outputs};
  }
  process.env.HYBRID_HEALTH_METADATA_ENABLED="0";
  const legacy=novelCount===1000&&!reuse?await measure("legacy",inputs.length):null;
  await installHybridHealthMetadata(conn);
  // Explicitly fail closed before historical rows are covered.
  process.env.HYBRID_HEALTH_METADATA_ENABLED="1";
  const notReady=await fetch(endpoint+"?input="+encodeURIComponent(JSON.stringify({json:base})));
  assert.notEqual(notReady.status,200,"incomplete read model must not return partial results");
  const first = await backfillHybridHealthBatch(conn);
  assert.equal(first.count,100);
  await installHybridHealthMetadata(conn); // resume must preserve checkpoint
  const resumeConnection = await mysql.createConnection(options);
  let resumed;
  try { resumed = await backfillHybridHealthBatch(resumeConnection); }
  finally { await resumeConnection.end(); }
  assert(resumed.cursor>first.cursor);
  let batches=2,total=first.count+resumed.count;
  while(true){
    const batch=await backfillHybridHealthBatch(conn);
    assert(batch.count<=100);
    batches++; total+=batch.count;
    if(batch.complete)break;
    assert(batches<=Math.ceil(novelCount*episodesPerNovel/100)+2,"bounded fixture backfill");
  }
  assert.equal(total,novelCount*episodesPerNovel);
  await installHybridHealthMetadata(conn); // idempotent; do not reset cursor.
  assert.equal((await backfillHybridHealthBatch(conn)).complete,true);
  async function assertParity(){
    const result=await rows("SELECT COUNT(*) AS bad FROM episodes e LEFT JOIN hybridHealthMetadata m ON m.id=e.id WHERE m.id IS NULL OR m.novelId<>e.novelId OR m.hasPlaintext<>(TRIM(COALESCE(e.content,''))<>'') OR m.hasLegacyFile<>(TRIM(COALESCE(e.fileUrl,''))<>'') OR m.saleMode<>e.saleMode OR m.isPublished<>e.isPublished");
    assert.equal(Number(result[0].bad),0);
    assert.equal(Number((await rows("SELECT COUNT(*) AS bad FROM hybridHealthMetadata m LEFT JOIN episodes e ON e.id=m.id WHERE e.id IS NULL"))[0].bad),0);
  }
  await assertParity();
  // Update, insert, delete and rollback exercise the same transactional trigger
  // path used by reader/editor/package operations; purchase status stays live.
  await conn.beginTransaction();
  await run("UPDATE episodes SET content='   ',fileUrl=NULL,saleMode='chapter',isPublished=0 WHERE id=1");
  await assertParity();
  await conn.rollback();
  await run("UPDATE episodes SET content='changed',fileUrl='legacy-fixture',saleMode='package',isPublished=1 WHERE id=1");
  await run("INSERT INTO episodes (novelId,episodeNumber,title,content) VALUES (1,'extra','extra','')");
  await assertParity();
  await run("DELETE FROM episodes WHERE novelId=1 AND episodeNumber='extra'");
  await assertParity();
  // Compare result data after the controlled writes on both implementations.
  process.env.HYBRID_HEALTH_METADATA_ENABLED="0";
  const oldAfter=await measure("legacy-after-writes",inputs.length);
  process.env.HYBRID_HEALTH_METADATA_ENABLED="1";
  const fresh=await measure("metadata",40);
  const concurrent: number[]=[];
  for(let wave=0;wave<8;wave++){
    const results=await Promise.all(Array.from({length:5},(_,i)=>request(inputs[(wave*5+i)%inputs.length])));
    for(let i=0;i<results.length;i++){
      assert.deepEqual(results[i].data,oldAfter.outputs[(wave*5+i)%inputs.length]);
      concurrent.push(results[i].ms);
    }
  }
  concurrent.sort((a,b)=>a-b);
  const concurrentP95=concurrent[Math.ceil(concurrent.length*.95)-1];
  console.log("HTTP metadata-concurrent",JSON.stringify({samples:concurrent.length,concurrency:5,p95:Math.round(concurrentP95),max:Math.round(concurrent.at(-1)!)}));
  assert(concurrentP95<=1000,"concurrent metadata p95 must be <=1000ms");
  for(let i=0;i<fresh.outputs.length;i++) assert.deepEqual(fresh.outputs[i],oldAfter.outputs[i%inputs.length]);
  if(legacy) assert.equal(legacy.outputs.length,inputs.length);
  const ids=await buildCandidateNovelIdsQuery(db,base,true);
  const builders=[buildCandidateNovelIdsQuery(db,base,true),buildAggregatesForNovelIdsQuery(db,ids.slice(0,25).map((r:any)=>r.novelId),true),buildSummaryBatchQuery(db,0,250,true)];
  for(const builder of builders){
    const query=builder.toSQL();
    assert(!/\b(content|fileUrl)\b|TRIM\(/i.test(query.sql),"metadata query must not read text");
    console.log("EXPLAIN",JSON.stringify((await conn.query<RowDataPacket[]>("EXPLAIN "+query.sql,query.params))[0]));
  }
  assert.deepEqual(await buildSummaryBatchQuery(db,0,250,true),await buildSummaryBatchQuery(db,0,250,false));
  assert(fresh.p95<=1000,"metadata API p95 must be <=1000ms");
  console.log("PASS metadata parity, transactional maintenance, bounded checkpoint, HTTP p95");
} finally {
  if(server) await new Promise<void>(resolve=>server!.close(()=>resolve()));
  __setDbForTests(null);
  await pool.end();
  await conn.end();
}

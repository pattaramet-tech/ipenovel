// Explicit one-shot staging operator; no startup integration or production mode.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import mysql, { type Connection, type RowDataPacket } from "mysql2/promise";
import { assertProductionStagingDatabaseIsolation } from "../server/_core/productionStagingSafety";
import { normalizeDatabaseIdentityFingerprint } from "./lib/databaseIdentity.mjs";
import { inspectHybridHealthSchema, installHybridHealthMetadata, backfillHybridHealthBatch } from "./lib/hybridHealthMetadata.mjs";

type Mode = "preflight" | "install" | "backfill" | "audit";
type Env = Record<string,string|undefined>;
type Options = {mode:Mode;url:string;liveFingerprint:string;batchSize:number;maxBatches:number;budgetMs:number;pauseMs:number};

function integer(value:string|undefined, fallback:number, min:number, max:number) {
  const n=value===undefined?fallback:Number(value);
  if(value!==undefined&&!/^\d+$/.test(value)||!Number.isSafeInteger(n)||n<min||n>max) throw new Error("Invalid operator budget");
  return n;
}

export function parseOperatorOptions(env:Env, args:string[]): Options {
  if(env.DEPLOYMENT_ENVIRONMENT!=="production-staging") throw new Error("Operator requires production-staging");
  assertProductionStagingDatabaseIsolation(env);
  const mode=args[0]??"preflight";
  if(args.length>1||!["preflight","install","backfill","audit"].includes(mode)) throw new Error("Unknown operator mode");
  if(env.HYBRID_HEALTH_METADATA_ENABLED==="1") throw new Error("Disable metadata reads before operator run");
  if((mode==="install"||mode==="backfill")&&env.HH_STAGING_CONFIRM!=="APPLY_STAGING_METADATA") throw new Error("Explicit staging write approval required");
  const liveFingerprint=normalizeDatabaseIdentityFingerprint(env.HH_STAGING_SERVER_FINGERPRINT);
  const productionLive=normalizeDatabaseIdentityFingerprint(env.HH_PRODUCTION_SERVER_FINGERPRINT);
  if(!liveFingerprint||!productionLive||liveFingerprint===productionLive) throw new Error("Distinct approved staging and production live fingerprints required");
  // Only standard connection URLs. Refuse query options that can override
  // identity, transport, database or connection behavior.
  const url=new URL(env.DATABASE_URL!);
  if(url.protocol!=="mysql:"||url.search||url.hash||!url.username) throw new Error("Unsupported staging connection URL");
  return {mode:mode as Mode,url:env.DATABASE_URL!,liveFingerprint,
    batchSize:integer(env.HH_BATCH_SIZE,100,1,100),
    maxBatches:integer(env.HH_MAX_BATCHES,mode==="audit"?2000:20,1,mode==="audit"?20000:100),
    budgetMs:integer(env.HH_BUDGET_SECONDS,mode==="audit"?120:30,1,300)*1000,
    pauseMs:integer(env.HH_PAUSE_MS,100,0,1000)};
}

async function query(conn:Connection,sql:string,params:unknown[]=[]){
  return (await conn.query<RowDataPacket[]>(sql,params))[0];
}

export async function liveIdentity(conn:Connection) {
  const [row]=await query(conn,"SELECT DATABASE() AS db, @@hostname AS host, @@server_id AS serverId, VERSION() AS version");
  if(!row?.db||!row.host||row.serverId==null||!row.version) throw new Error("Live database identity unavailable");
  const maria=String(row.version).includes("MariaDB");
  if(maria?!String(row.version).startsWith("11.4."):!/^8\.(0|4)\./.test(String(row.version))) throw new Error("Unsupported staging engine");
  const uuid=maria?null:(await query(conn,"SELECT @@server_uuid AS uuid"))[0]?.uuid;
  if(!maria&&!uuid) throw new Error("MySQL server UUID unavailable");
  const fingerprint=createHash("sha256").update(JSON.stringify([row.db,row.host,String(row.serverId),uuid])).digest("hex");
  return {database:String(row.db),fingerprint,engine:maria?"MariaDB":"MySQL"};
}

// Full independently calculated parity, including extra metadata rows, in
// one repeatable-read snapshot. Each SELECT is bounded by an indexed keyset;
// incomplete/expired runs fail, never publish a partial PASS.
async function audit(conn:Connection,options:Options,expired:()=>boolean){
  await conn.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  await conn.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
  try{
    const [state]=await query(conn,"SELECT complete,version FROM hybridHealthMetadataState WHERE id=1");
    if(Number(state?.complete)!==1||Number(state?.version)!==1) throw new Error("Backfill incomplete");
    for(const table of ["episodes","hybridHealthMetadata"]) {
      const bad=await query(conn,"SELECT id FROM "+table+" WHERE id<=0 LIMIT 1");
      if(bad.length)throw new Error("Audit keyset contains nonpositive ID");
    }
    let sourceCount=0,metadataCount=0,mismatchCount=0,orphanCount=0,batches=0;
    for(const side of ["source","metadata"] as const){
      let cursor=0;
      while(true){
        if(expired()||++batches>options.maxBatches) throw new Error("Audit budget exhausted; no parity verdict");
        // Integer bound validated by parseOperatorOptions; query params are
        // driver-escaped on the text protocol, no untrusted SQL fragments.
        const data=side==="source"
          ?await query(conn,"SELECT e.id, CASE WHEN m.id IS NULL OR NOT(m.novelId <=> e.novelId) OR NOT(m.hasPlaintext <=> (TRIM(COALESCE(e.content,''))<>'')) OR NOT(m.hasLegacyFile <=> (TRIM(COALESCE(e.fileUrl,''))<>'')) OR NOT(m.saleMode <=> e.saleMode) OR NOT(m.isPublished <=> e.isPublished) THEN 1 ELSE 0 END AS bad FROM episodes e LEFT JOIN hybridHealthMetadata m ON m.id=e.id WHERE e.id>? ORDER BY e.id LIMIT ?",[cursor,options.batchSize])
          :await query(conn,"SELECT m.id, CASE WHEN e.id IS NULL THEN 1 ELSE 0 END AS bad FROM hybridHealthMetadata m LEFT JOIN episodes e ON e.id=m.id WHERE m.id>? ORDER BY m.id LIMIT ?",[cursor,options.batchSize]);
        if(!data.length)break;
        cursor=Number(data.at(-1)!.id);
        if(side==="source"){sourceCount+=data.length;mismatchCount+=data.reduce((n,r)=>n+Number(r.bad),0);}
        else {metadataCount+=data.length;orphanCount+=data.reduce((n,r)=>n+Number(r.bad),0);}
      }
    }
    if(expired())throw new Error("Audit budget exhausted; no parity verdict");
    if(mismatchCount||orphanCount||sourceCount!==metadataCount) throw new Error("Metadata parity mismatch");
    return {sourceCount,metadataCount,mismatchCount,orphanCount,batches,parity:"PASS"};
  }finally{await conn.rollback();}
}

export async function operate(conn:Connection,options:Options){
  const start=performance.now(),expired=()=>performance.now()-start>=options.budgetMs;
  const identity=await liveIdentity(conn);
  if(identity.fingerprint!==options.liveFingerprint||identity.database!==decodeURIComponent(new URL(options.url).pathname.slice(1))) throw new Error("Live staging identity mismatch");
  // Session-local only; never change server globals. The outer CLI also
  // destroys its connection on wall-time expiration.
  await conn.query("SET SESSION lock_wait_timeout=5");
  await conn.query("SET SESSION innodb_lock_wait_timeout=5");
  if(identity.engine==="MariaDB")await conn.query("SET SESSION max_statement_time=10");
  else await conn.query("SET SESSION max_execution_time=10000");
  const before=await inspectHybridHealthSchema(conn);
  const [invalid]=await query(conn,"SELECT id FROM episodes WHERE id<=0 LIMIT 1");
  if(invalid) throw new Error("Source keyset contains nonpositive ID");
  if(options.mode==="preflight"){
    const sizes=await query(conn,"SELECT TABLE_NAME AS tableName,TABLE_ROWS AS estimatedRows,DATA_LENGTH AS dataBytes,INDEX_LENGTH AS indexBytes FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('novels','episodes','purchases','episodePurchases','hybridHealthMetadata','hybridHealthMetadataState')");
    return {mode:options.mode,engine:identity.engine,...before,sizes};
  }
  if(options.mode==="install"){
    if(expired())throw new Error("Operator budget expired");
    await installHybridHealthMetadata(conn);
    return {mode:options.mode,...await inspectHybridHealthSchema(conn,true)};
  }
  await inspectHybridHealthSchema(conn,true);
  if(options.mode==="audit")return {mode:options.mode,...await audit(conn,options,expired)};
  let count=0,batches=0,cursor=before.cursor,complete=before.complete;
  while(!complete&&batches<options.maxBatches&&!expired()){
    const result=await backfillHybridHealthBatch(conn,options.batchSize);
    count+=result.count;batches++;cursor=result.cursor;complete=result.complete;
    if(!complete&&!expired())await delay(options.pauseMs);
  }
  return {mode:options.mode,count,batches,cursor,complete,parity:"NOT_RUN"};
}

export async function runOperator(env:Env,args:string[]){
  const options=parseOperatorOptions(env,args);
  // Use a dedicated connection with the repo's approved internal runtime
  // transport. No test-URL fallback. URL options were rejected above.
  const url=new URL(options.url);
  // Staging runs inside the approved private Coolify network. Do not
  // silently send credentials to arbitrary public hosts or external URLs.
  if(!/^[a-z0-9][a-z0-9-]{1,62}$/i.test(url.hostname)||isIP(url.hostname)||url.hostname==="localhost"||Number(url.port||3306)!==3306) throw new Error("Operator requires approved internal database hostname");
  const conn=await mysql.createConnection({host:url.hostname,port:Number(url.port||3306),user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),database:decodeURIComponent(url.pathname.slice(1)),connectTimeout:5000});
  let timer:ReturnType<typeof setTimeout>|undefined;
  let timedOut=false;
  try{
    return await Promise.race([
      operate(conn,options),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>{timedOut=true;conn.destroy();reject(new Error("Operator deadline exceeded; inspect checkpoint before resume"));},options.budgetMs+5000);})
    ]);
  }finally{
    if(timer)clearTimeout(timer);
    if(!timedOut)await conn.end();
  }
}

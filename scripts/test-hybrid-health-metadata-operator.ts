// Real disposable DB operator qualification. Never read DATABASE_URL.
// The fixture deliberately emulates staging identity with known test-only inputs.
import assert from "node:assert/strict";
import mysql, {type Connection, type RowDataPacket} from "mysql2/promise";
import { buildTestDbConnectionOptions,parseTestDbTransportMode,isLoopbackTestHost } from "../server/test-helpers/testDbConnectionOptions";
import { databaseIdentityFingerprint } from "./lib/databaseIdentity.mjs";
import { backfillHybridHealthBatch,inspectHybridHealthSchema } from "./lib/hybridHealthMetadata.mjs";
import { parseOperatorOptions,liveIdentity,operate } from "./hybrid-health-metadata-operator-core";
const url=process.env.TEST_DATABASE_URL;
assert.equal(process.env.HH_BENCH_CONFIRM,"DISPOSABLE_FIXTURE");
assert(url&&isLoopbackTestHost(new URL(url).hostname));
const conn=await mysql.createConnection(buildTestDbConnectionOptions(url,parseTestDbTransportMode(process.env.TEST_DATABASE_TRANSPORT)));
const q=async(sql:string)=>(await conn.query<RowDataPacket[]>(sql))[0];
try{
  const identity=await liveIdentity(conn);
  assert.equal(identity.database,"ipenovel_test");
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM episodes"))[0].n),0);
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM novels"))[0].n),0);
  assert.equal((await inspectHybridHealthSchema(conn)).installed,false);
  const env={
    DEPLOYMENT_ENVIRONMENT:"production-staging",DATABASE_URL:url,
    PRODUCTION_STAGING_DB_FINGERPRINT:databaseIdentityFingerprint(url),
    PRODUCTION_DB_FINGERPRINT:databaseIdentityFingerprint("mysql://fixture:fixture@never-connect-production:3306/fixture"),
    HH_STAGING_SERVER_FINGERPRINT:identity.fingerprint,HH_PRODUCTION_SERVER_FINGERPRINT:"f".repeat(64),
    HH_STAGING_CONFIRM:"APPLY_STAGING_METADATA",HH_BATCH_SIZE:"1",HH_MAX_BATCHES:"1",HH_PAUSE_MS:"0"
  };
  const options=(mode:string,override:Record<string,string>={})=>parseOperatorOptions({...env,...override},[mode]);
  await assert.rejects(operate(conn,options("install",{HH_STAGING_SERVER_FINGERPRINT:"a".repeat(64)})),/identity mismatch/);
  assert.equal((await inspectHybridHealthSchema(conn)).installed,false);
  const pre=await operate(conn,options("preflight"));
  assert.equal(pre.mode,"preflight");
  assert.equal((await inspectHybridHealthSchema(conn)).installed,false);
  await conn.query("INSERT INTO novels (id,title,slug) VALUES (1,'operator fixture','operator-fixture')");
  await conn.query("INSERT INTO episodes (id,novelId,episodeNumber,title,content,fileUrl) VALUES (1,1,'1','First','text',NULL),(2,1,'2','Second','   ','legacy'),(3,1,'3','Third',NULL,NULL)");
  await operate(conn,options("install"));
  await assert.rejects(operate(conn,options("audit")),/Backfill incomplete/);
  // Fault injection on the checkpoint update only; the real metadata INSERT
  // precedes it within the real transaction. Verify no partial commit.
  const fault=new Proxy(conn,{get(target,prop){
    if(prop==="execute") return async(sql:string,params:unknown[])=>{
      if(sql.startsWith("UPDATE hybridHealthMetadataState SET"))throw new Error("fixture checkpoint fault");
      return target.execute(sql,params);
    };
    const value=Reflect.get(target,prop);
    return typeof value==="function"?value.bind(target):value;
  }}) as Connection;
  await assert.rejects(backfillHybridHealthBatch(fault,1),/fixture checkpoint fault/);
  assert.equal((await inspectHybridHealthSchema(conn,true)).cursor,0);
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM hybridHealthMetadata"))[0].n),0);
  await operate(conn,options("backfill"));
  assert.equal((await inspectHybridHealthSchema(conn,true)).cursor,1);
  await operate(conn,options("install")); // idempotent, cursor preserved
  assert.equal((await inspectHybridHealthSchema(conn,true)).cursor,1);
  const next=await mysql.createConnection(buildTestDbConnectionOptions(url,parseTestDbTransportMode(process.env.TEST_DATABASE_TRANSPORT)));
  try{await operate(next,options("backfill"));}finally{await next.end();}
  assert.equal((await inspectHybridHealthSchema(conn,true)).cursor,2);
  await operate(conn,options("backfill",{HH_MAX_BATCHES:"3"}));
  assert.equal((await inspectHybridHealthSchema(conn,true)).complete,true);
  await assert.rejects(operate(conn,options("audit")),/budget exhausted/);
  const good=await operate(conn,options("audit",{HH_MAX_BATCHES:"20"}));
  assert.equal(good.mode,"audit");
  assert.equal((good as {parity?:string}).parity,"PASS");
  // Faults are confined to disposable metadata. The operator must detect,
  // not repair or hide them. Reconcile the fixture through real triggers.
  await conn.query("UPDATE hybridHealthMetadata SET hasPlaintext=0 WHERE id=1");
  await assert.rejects(operate(conn,options("audit",{HH_MAX_BATCHES:"20"})),/parity mismatch/);
  await conn.query("UPDATE episodes SET content='text again' WHERE id=1");
  await conn.query("INSERT INTO hybridHealthMetadata (id,novelId,hasPlaintext,hasLegacyFile,saleMode,isPublished) VALUES (999,1,0,0,'chapter',1)");
  await assert.rejects(operate(conn,options("audit",{HH_MAX_BATCHES:"20"})),/parity mismatch/);
  await conn.query("DELETE FROM hybridHealthMetadata WHERE id=999");
  assert.equal((await operate(conn,options("audit",{HH_MAX_BATCHES:"20"})) as {parity?:string}).parity,"PASS");
  // Drift must be refused without DDL replacement.
  await conn.query("ALTER TABLE hybridHealthMetadata ADD COLUMN fixtureDrift INT NULL");
  await assert.rejects(operate(conn,options("install")),/column contract mismatch/);
  await conn.query("ALTER TABLE hybridHealthMetadata DROP COLUMN fixtureDrift");
  await conn.query("ALTER TABLE hybridHealthMetadata DROP INDEX hh_novel_health_idx");
  await assert.rejects(operate(conn,options("preflight")),/health index mismatch/);
  await conn.query("ALTER TABLE hybridHealthMetadata ADD INDEX hh_novel_health_idx (novelId,hasPlaintext,hasLegacyFile,saleMode,id)");
  await conn.query("DROP TRIGGER hh_metadata_ai");
  await assert.rejects(operate(conn,options("install")),/trigger missing/);
  console.log("PASS staging operator live identity, read-only preflight, install, bounded resume, rollback, audit, drift rejection");
}finally{await conn.end();}

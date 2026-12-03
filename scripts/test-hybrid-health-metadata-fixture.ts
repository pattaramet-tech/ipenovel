// Test-only entrypoint: explicit disposable fixture, never DATABASE_URL.
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import { buildTestDbConnectionOptions, parseTestDbTransportMode, isLoopbackTestHost } from "../server/test-helpers/testDbConnectionOptions";
import { installHybridHealthMetadata, backfillHybridHealthBatch } from "./lib/hybridHealthMetadata.mjs";
const url=process.env.TEST_DATABASE_URL;
assert.equal(process.env.HH_BENCH_CONFIRM,"DISPOSABLE_FIXTURE");
assert(url && isLoopbackTestHost(new URL(url).hostname));
const conn=await mysql.createConnection(buildTestDbConnectionOptions(url,parseTestDbTransportMode(process.env.TEST_DATABASE_TRANSPORT)));
try {
  const [identity]=await conn.query<any[]>("SELECT DATABASE() AS db");
  assert.equal(identity[0].db,"ipenovel_test");
  const [rows]=await conn.query<any[]>("SELECT COUNT(*) AS n FROM episodes");
  assert.equal(Number(rows[0].n),0,"empty disposable fixture required");
  await installHybridHealthMetadata(conn);
  assert.equal((await backfillHybridHealthBatch(conn)).complete,true);
  console.log("PASS empty fixture shadow triggers enabled");
} finally { await conn.end(); }

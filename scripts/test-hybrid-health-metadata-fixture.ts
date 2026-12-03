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
  // Seed historical rows BEFORE installing triggers to exercise the bound
  // keyset and LIMIT on both MySQL and MariaDB, not just an empty query.
  await conn.execute("INSERT INTO novels (id,title,slug) VALUES (1,'HH prefill','hh-prefill')");
  await conn.execute("INSERT INTO episodes (id,novelId,episodeNumber,title,content) VALUES (1,1,'1','First','text'),(2,1,'2','Second','   ')");
  await installHybridHealthMetadata(conn);
  for (const invalid of [0,101,1.5,NaN,Infinity]) await assert.rejects(backfillHybridHealthBatch(conn,invalid),/Invalid batch size/);
  assert.deepEqual(await backfillHybridHealthBatch(conn,1),{count:1,cursor:1,complete:false});
  assert.deepEqual(await backfillHybridHealthBatch(conn,1),{count:1,cursor:2,complete:false});
  const [flags]=await conn.query<any[]>("SELECT id,hasPlaintext FROM hybridHealthMetadata ORDER BY id");
  assert.deepEqual(flags.map(row=>[Number(row.id),Number(row.hasPlaintext)]),[[1,1],[2,0]]);

  assert.equal((await backfillHybridHealthBatch(conn)).complete,true);
  await conn.execute("DELETE FROM episodes WHERE novelId=1");
  await conn.execute("DELETE FROM novels WHERE id=1");
  const [remaining]=await conn.query<any[]>("SELECT COUNT(*) AS n FROM hybridHealthMetadata");
  assert.equal(Number(remaining[0].n),0);
  console.log("PASS bounded MySQL/MariaDB backfill, invalid limits, parity and delete triggers");
} finally { await conn.end(); }

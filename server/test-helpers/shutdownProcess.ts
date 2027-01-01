// Runs only in a disposable test process. A private temporary table cannot
// survive the verified SQL connection or touch existing application rows.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import express from "express";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import type { Pool } from "mysql2";
import { createShutdown } from "../_core/shutdown";
import { publicProcedure, router } from "../_core/trpc";
import { closeTestDb, ensureVerifiedTestDb } from "./testDb";

async function run() {
  const mode = process.argv[2];
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(["commit", "rollback", "disconnect"].includes(mode));
  const db = await ensureVerifiedTestDb();
  const pool = (db as unknown as { $client: Pool }).$client;
  const conn = await pool.promise().getConnection();
  await conn.query("CREATE TEMPORARY TABLE drain_probe (step INT PRIMARY KEY) ENGINE=InnoDB");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  const app = express();
  const server = createServer(app);
  let complete = false;
  let earlyClose = false;

  const shutdown = createShutdown(server, async () => {
    earlyClose = !complete;
    conn.release();
    await closeTestDb();
    drained.resolve();
  });
  app.use(shutdown.gate);
  const probe = router({
    work: publicProcedure.query(async () => {
      await conn.beginTransaction();
      try {
        await conn.query("INSERT INTO drain_probe VALUES (1)");
        entered.resolve();
        await release.promise;
        if (mode === "rollback") throw new Error("synthetic rollback");
        await conn.query("INSERT INTO drain_probe VALUES (2)");
        await conn.commit();
        return "done";
      } catch (error) {
        await conn.rollback();
        throw error;
      } finally {
        const [rows] = await conn.query("SELECT step FROM drain_probe ORDER BY step");
        assert.deepEqual(rows, mode === "rollback" ? [] : [{ step: 1 }, { step: 2 }]);
        complete = true;
      }
    }),
  });
  app.use("/api", createExpressMiddleware({
    router: probe,
    createContext: ({ req, res }) => ({ req, res, user: null, authSession: null, authSessionExpiresAt: null }),
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const url = "http://127.0.0.1:" + addr.port + "/api/work";
  const closed = once(server, "close");
  const controller = new AbortController();
  const response = fetch(url, { signal: controller.signal })
    .then(async r => ({ status: r.status, body: await r.text() }))
    .catch(() => ({ status: 0, body: "" }));
  await entered.promise;

  shutdown.listenForSignals();
  const signal = once(process, "SIGTERM");
  // Windows TerminateProcess cannot deliver a catchable POSIX signal.
  if (process.platform === "win32") process.emit("SIGTERM", "SIGTERM");
  else process.kill(process.pid, "SIGTERM");
  await signal;
  assert.equal(server.listening, false);
  await assert.rejects(fetch(url, { headers: { Connection: "close" }, signal: AbortSignal.timeout(2000) }), TypeError);
  if (mode === "disconnect") {
    controller.abort();
    await closed;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(earlyClose, false);
  }
  release.resolve();
  const result = await response;
  await drained.promise;
  assert.ok(complete && !earlyClose);
  assert.equal(result.status, mode === "disconnect" ? 0 : mode === "rollback" ? 500 : 200);
  if (mode === "commit") assert.match(result.body, /"done"/);
  console.log("drain verified " + mode);
}

run().catch(() => {
  console.error("shutdown probe failed");
  process.exit(1);
});

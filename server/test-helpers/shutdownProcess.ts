// Runs only in a disposable test process. A private temporary table cannot
// survive the verified SQL connection or touch existing application rows.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import express from "express";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import type { Pool } from "mysql2";
import { createShutdown } from "../_core/shutdown";
import { publicProcedure, router } from "../_core/trpc";
import { closeTestDb, ensureVerifiedTestDb } from "./testDb";

async function run() {
  const mode = process.argv[2];
  const withdrawal = process.argv[3] === "withdraw";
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
  }, undefined, undefined, withdrawal);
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
  async function terminate() {
    const signal = once(process, "SIGTERM");
    // Windows TerminateProcess cannot deliver a catchable POSIX signal.
    if (process.platform === "win32") process.emit("SIGTERM", "SIGTERM");
    else process.kill(process.pid, "SIGTERM");
    await signal;
  }

  shutdown.listenForSignals();
  if (withdrawal) {
    await terminate();
    assert.ok(server.listening);
    const readiness = await fetch(new URL("/readyz", url));
    assert.equal(readiness.status, 503);
    assert.deepEqual(await readiness.json(), { status: "not_ready" });
  }
  // A proxy may preconnect but never send a request. Ensure this connection
  // was accepted, including when it arrives during the withdrawal window.
  const accepted = once(server, "connection");
  const unused = connect(addr.port, "127.0.0.1");
  const retired = once(unused, "close");
  unused.resume();
  await accepted;
  assert.equal(unused.destroyed, false);

  // Exercise a request routed to the retiring backend after SIGTERM.
  const response = fetch(url, { signal: controller.signal })
    .then(async r => ({ status: r.status, body: await r.text() }))
    .catch(() => ({ status: 0, body: "" }));
  await entered.promise;

  if (withdrawal) {
    const limit = performance.now() + 5000;
    while (server.listening && performance.now() < limit) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } else {
    await terminate();
  }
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
  await retired;
  assert.equal(unused.bytesRead, 0);
  assert.ok(complete && !earlyClose);
  assert.equal(result.status, mode === "disconnect" ? 0 : mode === "rollback" ? 500 : 200);
  if (mode === "commit") assert.match(result.body, /"done"/);
  console.log("drain verified " + mode + (withdrawal ? " after withdrawal" : ""));
}

run().catch(() => {
  console.error("shutdown probe failed");
  process.exit(1);
});

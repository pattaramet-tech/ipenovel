import http from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { registerHealthReadinessRoutes } from "./health.mjs";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
const [rev, port] = process.argv.slice(2);
assert(
  ["candidate", "old"].includes(rev) &&
    ["9301", "9302"].includes(port) &&
    process.send
);
const { createShutdown, backgroundWork, pendingProcedures } = await import(
  "./" + rev + ".ts"
);
const routes = {};
let lag = 0,
  workerReady = false,
  work = false,
  pings = 0;
registerHealthReadinessRoutes(
  { get: (p, h) => (routes[p] = h) },
  async () => {
    pings++;
    await wait(lag);
  },
  3000,
  () => undefined,
  () => undefined,
  () => workerReady
);
const db = new DatabaseSync(":memory:");
db.exec("create table probe(id integer primary key)");
let closing = false,
  release;
const app = http.createServer((req, res) => {
  req.path = req.url;
  res.status = s => {
    res.statusCode = s;
    return res;
  };
  res.set = (k, v) => res.setHeader(k, v);
  res.json = v => res.end(JSON.stringify(v));
  ctl.gate(req, res, () => {
    if (req.url === "/readyz" && work && !workerReady) {
      res.once("finish", () => {
        if (res.statusCode === 503) console.log("RETIRING_PROBE_503");
      });
    }
    if (routes[req.url]) return routes[req.url](req, res);
    if (req.url === "/tx") {
      assert(!work);
      work = true;
      backgroundWork.run(async () => {
        db.exec("BEGIN;INSERT INTO probe VALUES (1)");
        console.log("TX_ENTERED");
        const mode = await new Promise(r => (release = r));
        db.exec(mode);
        work = false;
        console.log(
          "rows",
          db.prepare("select count(*) as n from probe").get().n
        );
      });
      return pendingProcedures.run(async () => {
        while (!closing) await wait(15);
        await wait(250);
        res.end("tx");
      });
    }
    res.end(rev);
  });
});
const ctl = createShutdown(
  app,
  async () => {
    assert(!work);
    db.close();
    console.log("POOL_OK", pings);
  },
  undefined,
  () => {
    closing = true;
    process.disconnect();
    if (release)
      setTimeout(() => release(+port % 2 ? "rollback" : "commit"), 650);
  },
  false
);
process.on("message", m => {
  if (m.lag != null) lag = m.lag;
  if (m.ready != null) workerReady = m.ready;
  process.send("set");
});
ctl.listenForSignals();
app.listen(+port, "127.0.0.1", () => process.send("up"));

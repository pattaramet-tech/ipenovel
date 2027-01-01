import { backendConfig } from "./profile.mjs";
import http from "node:http";
import { fork } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { networkInterfaces } from "node:os";
import { existsSync } from "node:fs";
// This fixture controls the lab proxy through loopback. Refuse a host network.
assert(
  process.env.IPE_QA_NET === "isolated" &&
    existsSync("/.dockerenv") &&
    Object.values(networkInterfaces())
      .flat()
      .every(x => x.internal)
);
const report = [];
const engine = process.argv[2],
  t = engine === "traefik",
  host = "127.0.0.1";
assert(["traefik", "caddy"].includes(engine));
let config = {},
  serial = 0,
  stop = false,
  seen = [],
  children = new Set();
const target = p => "http://127.0.0.1:" + p;
const provider = http.createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(config));
});
const agent = new http.Agent({ keepAlive: true, maxSockets: 6 });
function hit(port = 9000, path = "/read", fresh = false) {
  return new Promise(done => {
    const r = http.get(
      { host, port, path, agent: fresh ? false : agent },
      resp => {
        let out = "";
        resp.on("data", s => (out += s));
        resp.on("aborted", () => done("abort"));
        resp.on("end", () =>
          done(resp.statusCode === 200 ? out : resp.statusCode)
        );
      }
    );
    r.on("error", e => done(e.code || e.message || "error"));
    r.setTimeout(9000, () => r.destroy(new Error("request timeout")));
  });
}
async function until(fn, msg, limit = 12000) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    if (await fn()) return;
    await wait(70);
  }
  throw Error(msg);
}
async function apply(ports) {
  config = backendConfig(engine, ports);
  if (!t) {
    config.apps.http.metrics = {};
    const r = await fetch(target(2019) + "/load", {
      signal: AbortSignal.timeout(5000),
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: target(2019) },
      body: JSON.stringify(config),
    });
    assert(r.ok, "load " + r.status + " " + (await r.text()).slice(0, 180));
  }
  await until(async () => {
    try {
      const r = await fetch(
        target(t ? 8080 : 2019) +
          (t
            ? "/api/http/services/lab@http"
            : "/config/apps/http/servers/lab/routes/0/handle/0/"),
        {
          signal: AbortSignal.timeout(750),
          headers: t ? {} : { Origin: target(2019) },
        }
      );
      if (!r.ok) return false;
      const obj = await r.json();
      const live = t
        ? obj.loadBalancer.servers.map(s => s.url)
        : obj.upstreams.map(s => "http://" + s.dial);
      return live.join() === ports.map(target).join();
    } catch {
      return false;
    }
  }, "routing not confirmed " + ports);
}
// Keep Caddy's listener stable under traffic. A full config reload can race
// an idle keep-alive socket. Observe active upstream health, not just elapsed
// time. The worker switch below is fixture-only, never a real admin endpoint.
async function caddyHealth(active, inactive) {
  await until(
    async () => {
      const res = await fetch(target(2019) + "/metrics", {
        headers: { Origin: target(2019) },
        signal: AbortSignal.timeout(1500),
      });
      assert.equal(res.status, 200);
      const metrics = (await res.text()).split("\n");
      const value = p =>
        metrics
          .find(
            line =>
              line.startsWith("caddy_reverse_proxy_upstreams_healthy{") &&
              line.includes('upstream="127.0.0.1:' + p + '"')
          )
          ?.trim()
          .split(/\s+/)
          .at(-1);
      return (
        active.every(p => value(p) === "1") &&
        inactive.every(p => value(p) === "0")
      );
    },
    "Caddy upstream health not confirmed for " + active,
    20000
  );
}

async function worker(rev, port) {
  const cp = fork("/exp/backend.mjs", [rev, "" + port], { silent: true });
  children.add(cp);
  cp.rev = rev;
  cp.port = port;
  cp.buf = "";
  cp.stdout.on("data", b => (cp.buf += b));
  cp.stderr.on("data", b => (cp.buf += b));
  cp.exitResult = once(cp, "exit");
  cp.once("exit", () => children.delete(cp));
  await until(() => cp.connected || cp.exitCode !== null, "worker spawn");
  const [v] = await Promise.race([once(cp, "message"), cp.exitResult]);
  assert.equal(v, "up", cp.buf);
  return cp;
}
async function set(cp, data) {
  const ok = once(cp, "message");
  cp.send(data);
  await ok;
}
async function accept(cp) {
  const r = await hit(cp.port, "/readyz", true);
  return (
    typeof r === "string" &&
    r.startsWith("{") &&
    JSON.parse(r).status === "ready"
  );
}
async function retire(cp, tx) {
  cp.kill("SIGTERM");
  if (tx) assert.equal(await tx, "tx", "held request failed");
  const [status] = await cp.exitResult;
  assert.equal(status, 0, cp.buf);
  assert.match(cp.buf, /POOL_OK/);
  if (tx) assert(cp.buf.includes("rows " + (cp.port % 2 ? 0 : 1)), cp.buf);
}
function summary(a) {
  return a.reduce((r, k) => {
    r[k] = (r[k] || 0) + 1;
    return r;
  }, {});
}
async function pump() {
  const all = [];
  while (!stop) {
    const id = serial++;
    all.push(
      hit(9000, "/read", id % 3 === 0).then(r => {
        seen.push(r);
      })
    );
    await wait(30);
  }
  await Promise.all(all);
}
const hard = setTimeout(() => {
  console.error("time limit");
  process.exit(1);
}, 150000);
try {
  if (t) {
    provider.listen(9200, host);
    await once(provider, "listening");
  }
  for (let run = 1; run <= 3; run++) {
    const op = run % 2 ? 9301 : 9302,
      np = op === 9301 ? 9302 : 9301;
    const slow = [];
    const a = await worker("old", op),
      b = await worker("candidate", np);
    await set(a, { ready: true });
    assert(await accept(a));
    await apply(t ? [op] : [op, np]);
    if (!t) await caddyHealth([op], [np]);
    await until(async () => (await hit()) === "old", "not old");
    seen = [];
    stop = false;
    const traffic = pump();
    assert.equal(await hit(b.port, "/readyz", true), 503);
    await until(() => seen.length >= 6, "no traffic while unready");
    assert(seen.every(s => s === "old"));
    await set(b, { ready: true });
    assert(await accept(b));
    if (t) await apply([op, np]);
    else await caddyHealth([op, np], []);
    await until(() => seen.includes("candidate"), "candidate unavailable");
    if (run === 1) {
      for (const lag of [1200, 2400]) {
        await Promise.all([set(a, { lag }), set(b, { lag })]);
        const i = seen.length;
        await wait(8100);
        const counts = summary(seen.slice(i));
        console.log("SLOW", lag, JSON.stringify(counts));
        assert(counts.old && counts.candidate);
        slow.push({ lag, ...counts });
      }
      await Promise.all([set(a, { lag: 0 }), set(b, { lag: 0 })]);
      await wait(2600);
    }
    if (run !== 1) {
      const lag = run === 2 ? 2400 : 1200;
      await Promise.all([set(a, { lag }), set(b, { lag })]);
      await wait(6000);
    }
    assert(await accept(b));
    // Hold one procedure and a transaction on the retiring server. Only signal
    // after the route update or health probe AND actual traffic confirm handoff.
    const tx = hit(op, "/tx", true);
    await until(() => a.buf.includes("TX_ENTERED"), "transaction not open");
    if (t) await apply([np]);
    else {
      await set(a, { ready: false });
      // The previous transaction must not wait on a sampled metrics gauge.
      // Only the proxy probes this endpoint after the old worker stands down.
      await until(
        () => a.buf.includes("RETIRING_PROBE_503"),
        "missing Caddy probe"
      );
    }
    await wait(140);
    const k = seen.length;
    await until(
      () => seen.length >= k + 15,
      "insufficient post-removal traffic"
    );
    assert(
      seen.slice(k).every(s => s === "candidate"),
      "old still receiving"
    );
    await retire(a, tx);
    if (!t) await caddyHealth([np], [op]);
    await wait(3800);
    stop = true;
    await traffic;
    const counts = summary(seen);
    console.log(
      "SWITCH",
      engine,
      run,
      JSON.stringify(counts),
      op % 2 ? "rollback" : "commit"
    );
    assert(
      seen.every(s => s === "old" || s === "candidate") &&
        counts.old &&
        counts.candidate
    );
    assert(await accept(b));
    const tx2 = hit(np, "/tx", true);
    await until(() => b.buf.includes("TX_ENTERED"), "candidate TX missing");
    await retire(b, tx2);
    assert(
      seen.slice(k).every(s => s === "candidate"),
      "unexpected routing after removal"
    );
    report.push({
      run,
      method: t ? "remove-route" : "active-health",
      counts,
      slow,
      oldTx: op % 2 ? "rollback" : "commit",
      newTx: np % 2 ? "rollback" : "commit",
      lag: [0, 2400, 1200][run - 1],
      postRemoval: seen.length - k,
    });
  }
  console.log("REPORT " + JSON.stringify({ engine, report }));
} finally {
  stop = true;
  for (const cp of children) cp.kill("SIGKILL");
  agent.destroy();
  if (t) provider.close();
  clearTimeout(hard);
}

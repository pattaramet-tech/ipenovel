#!/usr/bin/env node
// IPE-APP-HEAP-01 evidence tool: HTTP soak test against the BUILT server
// running in a memory-capped Linux container (the way Coolify runs it).
//
// What it does
//   1. copies a built dist/ and the drizzle/ migration folder into the app
//      volume - a production checkout layout: the server runs
//      `node dist/migrate.mjs` before it opens its port - and starts
//      `node --inspect --max-old-space-size=N dist/index.js` in a container
//      with --restart=on-failure (a V8 OOM therefore restarts, as in
//      production, and every restart is recorded),
//   2. samples the server's process.memoryUsage()/getHeapStatistics() over
//      the inspector port once a second and forces a full GC once a minute
//      (heap-after-GC is the "is anything retained?" signal),
//   3. drives a concurrent mixed workload (anonymous storefront, signed-in
//      readers, an admin, an author) through phases: idle, mixed, mixed while
//      a full mariadb-dump backup runs, a burst, then idle again,
//   4. runs the notification delivery tick (the external scheduler's
//      one-shot CLI) once a minute while the gates are on,
//   5. writes samples, per-endpoint latency/error aggregates and a summary.
//
// Synthetic only: refuses unless --confirm SYNTHETIC_ONLY is given and the
// database is ipenovel_test on the ipe-heap-oom-mariadb container. One driver
// at a time: refuses while the app container exists.
//
// Usage (host):
//   node scripts/heap-oom/soak.mjs --confirm SYNTHETIC_ONLY --label after \
//     --dist <host dir with index.js/migrate.mjs/[public]> --evidence-dir <dir> \
//     [--drizzle <migration folder>] \
//     [--heap-mb 1024] [--memory-mb 1536] [--minutes 65] [--fast] \
//     [--image node:24-bookworm-slim]   the Node image the server runs on. For
//                       runtime parity with production pass its Node version
//                       (node:22.11.0-bookworm-slim) and its V8 heap limit:
//                       --heap-mb is --max-old-space-size in MiB, and 4096
//                       gives the 4,144 MiB heap limit production has on Node
//                       22.11.0 (the default depends on the memory the runtime
//                       sees, so it is never left to it). Every sample records
//                       the Node version and V8 heap_size_limit the SERVER
//                       reported - the parity claim rests on those.
//     [--crash-demo]   (an admin's operator sequence, replayed until the server
//                       has restarted three times: dashboard, /admin/import-episodes,
//                       the largest novel)
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SignJWT } from "jose";
import mysql from "mysql2/promise";
import { databaseIdentityFingerprint } from "../lib/databaseIdentity.mjs";

// ---------- arguments ----------
const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const label = arg("label", "soak");
const distDir = resolve(arg("dist", ""));
const evidenceDir = resolve(arg("evidence-dir", "soak-evidence"));
const heapMb = Number(arg("heap-mb", 1024));
const memoryMb = Number(arg("memory-mb", 1536));
const image = arg("image", "node:24-bookworm-slim");
const minutes = Number(arg("minutes", 65));
const fast = argv.includes("--fast");
const crashDemo = argv.includes("--crash-demo");
if (arg("confirm", "") !== "SYNTHETIC_ONLY") {
  console.error("[soak] REFUSED: --confirm SYNTHETIC_ONLY is required");
  process.exit(2);
}
if (!distDir || !existsSync(join(distDir, "index.js"))) {
  console.error("[soak] REFUSED: --dist must be a directory containing index.js");
  process.exit(2);
}

const DB_URL = "mysql://root:heapoom_local_only@ipe-heap-oom-mariadb:3306/ipenovel_test";
const DB_URL_HOST = DB_URL.replace("ipe-heap-oom-mariadb", "127.0.0.1").replace(":3306", ":13379");
const APP = "ipe-heap-oom-app";
const HTTP_PORT = 13100;
const INSPECTOR_PORT = 9230;
const BASE = `http://127.0.0.1:${HTTP_PORT}`;
// Synthetic, local-only values for the throwaway session cookies.
const JWT_SECRET = "heap-oom-soak-synthetic-secret-not-a-real-credential-0123456789abcdef";
const APP_ID = "heap-oom-soak-synthetic-app";

mkdirSync(evidenceDir, { recursive: true });
const logPath = join(evidenceDir, `${label}.soak.log`);
const log = (message) => {
  const line = `${new Date().toISOString()} ${message}`;
  appendFileSync(logPath, line + "\n");
  console.log(line);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (args, options = {}) => spawnSync("docker", args, { encoding: "utf8", ...options });

// ---------- 1. deploy + start ----------
// Like a production checkout, the app directory holds dist/ AND the drizzle/
// migration folder: the server runs `node dist/migrate.mjs` before it opens
// its port, and that resolves <dist>/../drizzle.
const drizzleDir = resolve(arg("drizzle", join(import.meta.dirname, "..", "..", "drizzle")));
if (!existsSync(join(drizzleDir, "meta", "_journal.json"))) {
  console.error("[soak] REFUSED: the drizzle folder has no meta/_journal.json:", drizzleDir);
  process.exit(2);
}
// One driver at a time: the app container, its volume and the two ports are
// shared by name. A second driver would replace the container under the first
// one's feet and both would then record the other's server as their own.
const existing = docker(["inspect", "--format", "{{.State.Status}}", APP]);
if (existing.status === 0 && !argv.includes("--takeover")) {
  console.error(`[soak] REFUSED: container ${APP} already exists (status ${String(existing.stdout).trim()}) - another soak or crash-demo driver is running. Stop that driver and remove the container first.`);
  process.exit(2);
}
docker(["rm", "-f", APP]);
const copy = docker([
  "run", "--rm",
  "-v", `${distDir.replace(/\\/g, "/")}:/src:ro`,
  "-v", `${drizzleDir.replace(/\\/g, "/")}:/drizzle:ro`,
  "-v", "ipe-heap-oom-appdata:/app",
  "alpine:3.20", "sh", "-c", "rm -rf /app/dist /app/drizzle && mkdir -p /app/dist /app/drizzle && cp -r /src/. /app/dist/ && cp -r /drizzle/. /app/drizzle/ && ls /app/dist /app/drizzle | head -n 5",
]);
if (copy.status !== 0) {
  console.error("[soak] FAILED to copy dist into the volume:", copy.stderr);
  process.exit(1);
}
const fingerprint = databaseIdentityFingerprint(DB_URL);
const startedAt = new Date();
const run = docker([
  "run", "-d", "--name", APP, "--restart=on-failure:20",
  "--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`, "--cpus", "4",
  "--network", "ipe-heap-oom-net",
  "-p", `127.0.0.1:${HTTP_PORT}:3000`,
  "-p", `127.0.0.1:${INSPECTOR_PORT}:9229`,
  "-e", "NODE_ENV=production", "-e", "PORT=3000",
  "-e", `DATABASE_URL=${DB_URL}`,
  "-e", `JWT_SECRET=${JWT_SECRET}`,
  "-e", `VITE_APP_ID=${APP_ID}`,
  // Hybrid-health metadata is installed and complete in the synthetic
  // database, as it is in production.
  "-e", "HYBRID_HEALTH_METADATA_ENABLED=1",
  // Production-shaped identity so the unattended publish worker (the one
  // in-process timer that can be on in production) actually polls.
  "-e", "DEPLOYMENT_ENVIRONMENT=production",
  "-e", `PRODUCTION_DB_FINGERPRINT=${fingerprint}`,
  "-e", "WORKSPACE_PUBLISH_EXTERNAL_PROVIDER_ENABLED=true",
  "-e", "OCR_ENABLED=false",
  "-v", "ipe-heap-oom-appdata:/app", "-w", "/app",
  image,
  "node", `--inspect=0.0.0.0:9229`, `--max-old-space-size=${heapMb}`, "dist/index.js",
]);
if (run.status !== 0) {
  console.error("[soak] FAILED to start the app container:", run.stderr);
  process.exit(1);
}

async function http(path, headers = {}) {
  const t0 = performance.now();
  try {
    const res = await fetch(`${BASE}${path}`, { headers, signal: AbortSignal.timeout(120_000) });
    const text = await res.text();
    return { status: res.status, ms: performance.now() - t0, text };
  } catch (error) {
    return { status: 0, ms: performance.now() - t0, text: "", error: String(error?.cause?.code ?? error?.name ?? error) };
  }
}
async function waitReady(timeoutMs = 180_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const h = await http("/healthz");
    if (h.status === 200) {
      const r = await http("/readyz");
      if (r.status === 200) return Date.now() - t0;
    }
    await sleep(500);
  }
  return -1;
}

const restarts = [];
let bootMs = await waitReady();
if (bootMs < 0) {
  log("server never became ready");
  docker(["logs", APP]).stdout && writeFileSync(join(evidenceDir, `${label}.docker.log`), docker(["logs", APP]).stdout + docker(["logs", APP]).stderr);
  docker(["rm", "-f", APP]);
  process.exit(1);
}
log(`server ready in ${bootMs} ms (heap limit ${heapMb} MB, container ${memoryMb} MB)`);

// ---------- sessions ----------
async function sessionCookie(openId) {
  return new SignJWT({ openId, appId: APP_ID, name: `synthetic ${openId}` })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt()
    .setExpirationTime(`${Math.ceil(minutes * 60 * 2 + 3600)}s`)
    .setIssuer("ipenovel-session")
    .setAudience(APP_ID)
    .sign(new TextEncoder().encode(JWT_SECRET));
}
const ADMIN = `app_session_id=${await sessionCookie("synthetic-user-1")}`;
const AUTHOR = `app_session_id=${await sessionCookie("synthetic-user-3")}`;
// reader id -> session cookie. Procedures that echo the caller's id get the id of the cookie actually sent.
const READERS = new Map();
for (let id = 43; id <= 62; id += 1) READERS.set(id, `app_session_id=${await sessionCookie(`synthetic-user-${id}`)}`);

// ---------- popularity + entitlement pools ----------
const db = await mysql.createConnection({ uri: DB_URL_HOST });
const [[live]] = await db.query("SELECT DATABASE() AS db");
if (live.db !== "ipenovel_test") {
  console.error("[soak] REFUSED: live database is not ipenovel_test");
  process.exit(2);
}
// Every novel that has both a row and episodes (the edge-case fixture has episodes only).
const novelsRows = (await db.query("SELECT e.novelId, COUNT(*) AS n FROM episodes e JOIN novels n ON n.id = e.novelId GROUP BY e.novelId"))[0];
const totalWeight = novelsRows.reduce((s, r) => s + Math.sqrt(Number(r.n)), 0);
const pickNovel = () => {
  let x = Math.random() * totalWeight;
  for (const r of novelsRows) {
    x -= Math.sqrt(Number(r.n));
    if (x <= 0) return Number(r.novelId);
  }
  return Number(novelsRows.at(-1).novelId);
};
const freeEpisodes = (await db.query("SELECT id FROM episodes WHERE isFree = 1 AND isPublished = 1 ORDER BY id LIMIT 5000"))[0].map((r) => Number(r.id));
const allEpisodesLite = (await db.query("SELECT id, novelId FROM episodes WHERE isPublished = 1 ORDER BY id LIMIT 20000"))[0].map((r) => ({ id: Number(r.id), novelId: Number(r.novelId) }));
const ownedByReader = new Map();
for (let id = 43; id <= 62; id += 1) {
  const rows = (await db.query(
    "SELECT episodeId FROM purchases WHERE userId = ? UNION SELECT episodeId FROM episodePurchases WHERE userId = ? LIMIT 500",
    [id, id]
  ))[0];
  ownedByReader.set(id, rows.map((r) => Number(r.episodeId)));
}
// The largest novels by episode count: the storefront TOC at its heaviest.
const heavyNovels = (await db.query("SELECT novelId, COUNT(*) AS n FROM episodes GROUP BY novelId ORDER BY n DESC LIMIT 5"))[0].map((r) => Number(r.novelId));
await db.end();
const pick = (arr) => arr[(Math.random() * arr.length) | 0];
const READER_IDS = [...READERS.keys()];
const pickReader = () => pick(READER_IDS);

// ---------- request templates ----------
const trpc = (proc, input) => `/api/trpc/${proc}?input=${encodeURIComponent(JSON.stringify({ json: input ?? {} }))}`;
const T = [];
const add = (kind, name, weight, fn) => T.push({ kind, name, weight, fn });
const page = (max) => 1 + ((Math.random() * max) | 0);
for (const [name, proc, input] of [
  ["novels.detail", "novels.detail", () => ({ novelId: pickNovel() })],
  ["novels.episodes", "novels.episodes", () => ({ novelId: pickNovel() })],
  ["novels.browse", "novels.browse", () => ({ page: page(30), pageSize: 24, filter: Math.random() < 0.2 ? "free" : "all" })],
  ["novels.search", "novels.search", () => ({ q: pick(["ตอน", "นิยาย", "ชุด", "รัก", "1"]), page: 1, pageSize: 12 })],
  ["novels.suggest", "novels.suggest", () => ({ q: pick(["ตอน", "นิย", "ชุด"]) })],
  ["home.getSections", "home.getSections", () => ({})],
  ["home.weeklyTopNovels", "home.weeklyTopNovels", () => ({})],
  ["categories.list", "categories.list", () => ({})],
]) add("anonymous", name, 6, () => trpc(proc, input()));
add("anonymous", "http:/healthz", 4, () => "/healthz");
add("anonymous", "http:/readyz", 2, () => "/readyz");
add("anonymous", "http:/sitemap.xml", 1, () => "/sitemap.xml");
add("anonymous", "http:/novels/:id (SPA+SEO)", 5, () => `/novels/${pickNovel()}`);
add("anonymous", "http:/ (SPA)", 2, () => "/");
for (const [name, proc, input] of [
  ["reader.myLibrary", "reader.myLibrary", () => ({})],
  ["reader.myLibrary(novel)", "reader.myLibrary", () => ({ novelId: pickNovel() })],
  ["orders.list", "orders.list", (readerId) => ({ expectedUserId: readerId })],
  ["orders.chapterPurchases", "orders.chapterPurchases", (readerId) => ({ expectedUserId: readerId })],
  ["cart.get", "cart.get", () => ({})],
  ["wishlists.list", "wishlists.list", () => ({})],
  ["wishlists.ids", "wishlists.ids", () => ({})],
  ["points.balance", "points.balance", () => ({})],
  ["points.history", "points.history", () => ({})],
  ["wallet.getBalance", "wallet.getBalance", () => ({})],
  ["wallet.getSummary", "wallet.getSummary", (readerId) => ({ expectedUserId: readerId })],
  ["reader.getProgress", "reader.getProgress", () => ({ episodeId: pick(allEpisodesLite).id })],
  ["reader.getEpisode", "reader.getEpisode", () => ({ episodeId: pick(freeEpisodes) })],
  ["reader.myPurchases", "reader.myPurchases", () => ({ novelId: pickNovel() })],
  ["myNovels.list", "myNovels.list", () => ({})],
  ["auth.me", "auth.me", () => ({})],
]) add("user", name, 3, (readerId) => trpc(proc, input(readerId)));
add("user", "novels.episodes", 8, () => trpc("novels.episodes", { novelId: pickNovel() }));
add("user", "novels.detail", 4, () => trpc("novels.detail", { novelId: pickNovel() }));
for (const [name, proc, input] of [
  ["admin.getAllEpisodes({novelId})", "admin.getAllEpisodes", () => ({ novelId: pickNovel() })],
  ["admin.novels.managementPage", "admin.novels.managementPage", () => ({ page: page(17), pageSize: 50 })],
  ["admin.episodes.list", "admin.episodes.list", () => ({ page: page(200), pageSize: 50 })],
  ["admin.episodes.list(novel)", "admin.episodes.list", () => ({ page: page(5), pageSize: 50, novelId: pickNovel() })],
  ["admin.episodes.detail", "admin.episodes.detail", () => ({ episodeId: pick(allEpisodesLite).id })],
  ["admin.novels.detail", "admin.novels.detail", () => ({ novelId: pickNovel() })],
  ["admin.novels.list", "admin.novels.list", () => ({ q: pick(["1", "2", "5", "8"]), limit: 30 })],
  ["admin.orders.list", "admin.orders.list", () => ({ page: page(80), pageSize: 20 })],
  ["admin.users.list", "admin.users.list", () => ({ page: page(16), pageSize: 50 })],
  ["admin.payments.pending", "admin.payments.pending", () => ({})],
  ["admin.payments.approved", "admin.payments.approved", () => ({})],
  ["admin.hybridHealth.overview", "admin.hybridHealth.overview", () => ({ page: page(20), pageSize: 50 })],
  ["admin.hybridHealth.summary", "admin.hybridHealth.summary", () => ({})],
  ["admin.hybridHealth.detail", "admin.hybridHealth.detail", () => ({ novelId: pickNovel() })],
]) add("admin", name, 2, () => trpc(proc, input()));
add("admin", "admin.getAllEpisodes({})", 0.2, () => trpc("admin.getAllEpisodes", {}));
for (const [name, proc, input] of [
  ["authorCatalog.novels.managementPage", "admin.novels.managementPage", () => ({ page: page(3), pageSize: 50 })],
  ["authorCatalog.episodes.list", "admin.episodes.list", () => ({ page: page(10), pageSize: 50 })],
  ["authorCatalog.getAllEpisodes({novelId})", "admin.getAllEpisodes", () => ({ novelId: pickNovel() })],
  ["myNovels.list", "myNovels.list", () => ({})],
]) add("author", name, 2, () => trpc(proc, input()));
const byKind = (kind) => T.filter((t) => t.kind === kind);
const weightSum = (list) => list.reduce((s, t) => s + t.weight, 0);
function pickTemplate(kind) {
  const list = byKind(kind);
  let x = Math.random() * weightSum(list);
  for (const t of list) {
    x -= t.weight;
    if (x <= 0) return t;
  }
  return list.at(-1);
}

// ---------- metrics ----------
const requestsPath = join(evidenceDir, `${label}.requests.jsonl`);
const samplesPath = join(evidenceDir, `${label}.samples.jsonl`);
const stats = new Map();
let phase = "startup";
function record(kind, name, status, ms, ok) {
  const key = `${kind} ${name}`;
  let s = stats.get(key);
  if (!s) {
    s = { count: 0, errors: 0, unreachable: 0, latencies: [] };
    stats.set(key, s);
  }
  s.count += 1;
  if (status === 0) s.unreachable += 1;
  else if (!ok) s.errors += 1;
  s.latencies.push(Math.round(ms));
}
async function call(kind) {
  const t = pickTemplate(kind);
  const readerId = pickReader();
  const headers = { "trpc-accept": "application/json", accept: "application/json" };
  if (kind === "admin") headers.cookie = ADMIN;
  else if (kind === "author") headers.cookie = AUTHOR;
  else if (kind === "user") headers.cookie = READERS.get(readerId);
  const r = await http(t.fn(readerId), headers);
  let ok = r.status >= 200 && r.status < 300;
  if (ok && r.text.startsWith("{") && r.text.includes('"error"')) ok = false;
  record(kind, t.name, r.status, r.ms, ok);
  if (!ok && r.status !== 0) {
    appendFileSync(requestsPath, JSON.stringify({ at: Date.now(), phase, kind, name: t.name, status: r.status, body: r.text.slice(0, 300) }) + "\n");
  }
  return ok;
}

// ---------- inspector (CDP) memory sampler ----------
let ws = null;
let msgId = 0;
const pending = new Map();
let inspectorUp = false;
async function connectInspector() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${INSPECTOR_PORT}/json`)).json();
      const target = list.find((t) => t.webSocketDebuggerUrl);
      if (!target) throw new Error("no target");
      ws = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((res, rej) => {
        ws.addEventListener("open", res, { once: true });
        ws.addEventListener("error", () => rej(new Error("ws error")), { once: true });
      });
      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(event.data);
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          p(msg);
        }
      });
      ws.addEventListener("close", () => {
        inspectorUp = false;
      });
      inspectorUp = true;
      return true;
    } catch {
      await sleep(500);
    }
  }
  return false;
}
function cdp(method, params = {}) {
  return new Promise((res) => {
    const id = ++msgId;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (pending.delete(id)) res({ timeout: true });
    }, 5000);
  });
}
async function sampleMemory(tag) {
  if (!inspectorUp) return null;
  const r = await cdp("Runtime.evaluate", {
    expression: `(() => { const m = process.memoryUsage(); const h = process.getBuiltinModule("v8").getHeapStatistics(); return JSON.stringify({ heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, arrayBuffers: m.arrayBuffers, rss: m.rss, heapLimit: h.heap_size_limit, malloced: h.malloced_memory, node: process.version, v8: process.versions.v8 }); })()`,
    returnByValue: true,
  });
  const value = r?.result?.result?.value;
  if (!value) return null;
  return { ...JSON.parse(value), tag };
}
function writeSample(s) {
  // appendFileSync keeps the file complete even if this driver is killed
  appendFileSync(samplesPath, JSON.stringify({ at: Date.now(), phase, ...s }) + "\n");
}

// ---------- background jobs ----------
const backups = [];
async function runBackup(tag) {
  const t0 = Date.now();
  const p = spawn("docker", ["exec", "ipe-heap-oom-mariadb", "sh", "-c",
    "mariadb-dump -uroot -pheapoom_local_only --single-transaction --quick --hex-blob --routines --events --triggers ipenovel_test | wc -c"]);
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", () => {});
  const code = await new Promise((res) => p.on("close", res));
  backups.push({ tag, startedAt: t0, durationMs: Date.now() - t0, exitCode: code, bytes: Number(out.trim()) || 0 });
  log(`backup ${tag} finished in ${((Date.now() - t0) / 1000).toFixed(0)} s (${Number(out.trim() || 0)} bytes, exit ${code})`);
}
const ticks = [];
async function runTick() {
  const r = docker(["exec", "-e", "DEPLOYMENT_ENVIRONMENT=local-test",
    "-e", `TEST_DATABASE_URL=${DB_URL}`,
    "-e", "TEST_DATABASE_TRANSPORT=internal_plaintext",
    "-e", "NOTIFICATIONS_ENABLED=true", "-e", "NOTIFICATIONS_DELIVERY_ENABLED=true",
    APP, "node", "dist/notifications-tick.js"], { timeout: 60_000 });
  ticks.push({ at: Date.now(), exitCode: r.status, tail: String(r.stdout + r.stderr).slice(-200) });
}

// ---------- phases ----------
const fastScale = fast ? 0.04 : 1; // --fast: ~2.6 minutes total, for dry runs
const MIXED = { anonymous: 24, user: 8, admin: 2, author: 1 };
const BURST = { anonymous: 48, user: 16, admin: 4, author: 2 };
const PHASES = crashDemo
  ? [{ name: "crash-demo", minutes, actors: { admin: 1 } }]
  : [
      { name: "idle", minutes: 5, actors: {} },
      { name: "mixed", minutes: 20, actors: MIXED, tick: true },
      { name: "mixed+backup", minutes: 15, actors: MIXED, backup: true, tick: true },
      { name: "burst+admin+backup", minutes: 15, actors: BURST, backup: true, tick: true },
      { name: "cooldown-idle", minutes: 10, actors: {}, tick: true },
    ];
for (const p of PHASES) p.minutes *= fastScale;

let stopped = false;
let samplerError = 0;
async function samplerLoop() {
  let lastGc = 0;
  while (!stopped) {
    try {
      if (!inspectorUp) {
        if (!(await connectInspector())) {
          await sleep(1000);
          continue;
        }
      }
      if (Date.now() - lastGc > 60_000) {
        await cdp("HeapProfiler.collectGarbage");
        lastGc = Date.now();
        const s = await sampleMemory("post-gc");
        if (s) writeSample(s);
      }
      const s = await sampleMemory("live");
      if (s) writeSample(s);
    } catch (error) {
      samplerError += 1;
      void error;
    }
    await sleep(1000);
  }
}
let restartsSeen = 0;
let lastRestartCount = 0;
async function watchdogLoop() {
  while (!stopped) {
    const r = docker(["inspect", "--format", "{{.RestartCount}} {{.State.Status}} {{.State.OOMKilled}}", APP]);
    const [countText, status, oomKilled] = String(r.stdout ?? "-1 missing false").trim().split(" ");
    const count = Number(countText);
    if (Number.isFinite(count) && count > lastRestartCount) {
      restarts.push({ at: Date.now(), restartCount: count, sinceStartMs: Date.now() - startedAt.getTime(), previousStatus: status, oomKilled });
      log(`RESTART detected: restartCount=${count} status=${status} oomKilled=${oomKilled} (+${((Date.now() - startedAt.getTime()) / 1000).toFixed(0)} s)`);
      lastRestartCount = count;
      restartsSeen += 1;
      inspectorUp = false;
      bootMs = await waitReady();
      log(`server ready again in ${bootMs} ms`);
    }
    await sleep(fast ? 1000 : 3000);
  }
}
async function actorLoop(kind, stopAt) {
  while (Date.now() < stopAt && !stopped) {
    await call(kind);
    await sleep(fast ? 20 : 60 + Math.random() * 400);
  }
}

log(`phases: ${PHASES.map((p) => `${p.name} ${p.minutes.toFixed(1)}m`).join(", ")}`);
const sampler = samplerLoop();
const watchdog = watchdogLoop();
if (crashDemo) {
  // What an operator does right after a restart, repeated: sign in as admin,
  // open the dashboard (admin.payments.pending + .approved), open
  // /admin/import-episodes (its first query is admin.getAllEpisodes - with no
  // novelId from a cached client - then repeated for a few novels), and check
  // the storefront's largest novel. On the base commit any of the first three
  // is enough to abort the process; the loop stops after 3 restarts.
  const largest = heavyNovels[0];
  const steps = [
    ["admin.payments.pending", "admin.payments.pending", {}, ADMIN],
    ["admin.payments.approved", "admin.payments.approved", {}, ADMIN],
    ["admin.getAllEpisodes({})", "admin.getAllEpisodes", {}, ADMIN],
    ["admin.getAllEpisodes({novelId})", "admin.getAllEpisodes", { novelId: largest }, ADMIN],
    ["novels.episodes(largest, anonymous)", "novels.episodes", { novelId: largest }, null],
  ];
  const deadline = Date.now() + minutes * 60_000;
  let round = 0;
  while (Date.now() < deadline && restartsSeen < (fast ? 1 : 3)) {
    round += 1;
    for (const [name, proc, input, cookie] of steps) {
      phase = "crash-demo";
      // Never measures a boot: wait until the (possibly restarted) server answers.
      await waitReady();
      const before = restartsSeen;
      const headers = { "trpc-accept": "application/json", accept: "application/json" };
      if (cookie) headers.cookie = cookie;
      const r = await http(trpc(proc, input), headers);
      record(cookie === ADMIN ? "admin" : "anonymous", name, r.status, r.ms, r.status === 200 && !r.text.includes('"error"'));
      // The size below is millions of characters (JS string length), not bytes;
      // Thai text is three bytes per character in UTF-8. Byte sizes of the same
      // responses are in the profile summaries (serializedBytes).
      log(`round ${round}: ${name} -> status ${r.status} in ${(r.ms / 1000).toFixed(1)} s, ${(r.text.length / 1048576).toFixed(1)} MB (restarts so far ${restartsSeen})`);
      // A V8 heap OOM aborts the process mid-response: the connection drops and
      // the restart policy brings the server back. Give the watchdog time to
      // count it before deciding whether to go on.
      const t0 = Date.now();
      while (restartsSeen === before && r.status === 0 && Date.now() - t0 < 60_000) await sleep(1000);
      if (restartsSeen >= (fast ? 1 : 3)) break;
      await sleep(fast ? 500 : 5000);
    }
  }
} else {
  for (const p of PHASES) {
    phase = p.name;
    const stopAt = Date.now() + p.minutes * 60_000;
    log(`phase ${phase} starts (actors ${JSON.stringify(p.actors)})`);
    const loops = [];
    for (const [kind, n] of Object.entries(p.actors)) for (let i = 0; i < n; i += 1) loops.push(actorLoop(kind, stopAt));
    let backupDone = !p.backup;
    let tickTimer = 0;
    while (Date.now() < stopAt) {
      if (p.backup && !backupDone) {
        backupDone = true;
        void runBackup(p.name);
      }
      if (p.tick && Date.now() - tickTimer > 60_000) {
        tickTimer = Date.now();
        void runTick();
      }
      // idle phases still receive the platform's health probes
      if (!p.actors || Object.keys(p.actors).length === 0) {
        await http("/healthz");
        await http("/readyz");
        await sleep(fast ? 500 : 5000);
      } else {
        await sleep(500);
      }
    }
    await Promise.all(loops);
    const s = await sampleMemory("phase-end");
    log(`phase ${phase} ends ${s ? `heapUsed ${(s.heapUsed / 1e6).toFixed(0)} MB rss ${(s.rss / 1e6).toFixed(0)} MB` : ""}`);
  }
}
stopped = true;
await Promise.all([sampler, watchdog]);

// ---------- summary ----------
const logs = String(docker(["logs", APP]).stdout ?? "") + String(docker(["logs", APP]).stderr ?? "");
writeFileSync(join(evidenceDir, `${label}.docker.log`), logs);
const samples = existsSync(samplesPath) ? readFileSync(samplesPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const phaseOf = (s) => s.phase;
const phases = {};
for (const s of samples) {
  const p = (phases[phaseOf(s)] ??= { samples: 0, peakHeapUsed: 0, peakRss: 0, peakExternal: 0, postGc: [] });
  p.samples += 1;
  p.peakHeapUsed = Math.max(p.peakHeapUsed, s.heapUsed ?? 0);
  p.peakRss = Math.max(p.peakRss, s.rss ?? 0);
  p.peakExternal = Math.max(p.peakExternal, s.external ?? 0);
  if (s.tag === "post-gc") p.postGc.push(s.heapUsed ?? 0);
}
const percentile = (arr, q) => {
  if (!arr.length) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};
const endpoints = [...stats.entries()].map(([name, s]) => ({
  name,
  count: s.count,
  errors: s.errors,
  unreachable: s.unreachable,
  p50ms: percentile(s.latencies, 0.5),
  p95ms: percentile(s.latencies, 0.95),
  p99ms: percentile(s.latencies, 0.99),
  maxMs: percentile(s.latencies, 1),
}));
const postGcAll = samples.filter((s) => s.tag === "post-gc").map((s) => ({ at: s.at, heapUsed: s.heapUsed, phase: s.phase }));
const summary = {
  label,
  crashDemo,
  fast,
  heapLimitMb: heapMb,
  containerMemoryMb: memoryMb,
  // As reported by the server process itself, not as asked of the flags.
  image,
  runtime: samples[0]
    ? { node: samples[0].node, v8: samples[0].v8, heapLimitMiB: Math.round(samples[0].heapLimit / 1048576), flag: `--max-old-space-size=${heapMb}` }
    : null,
  startedAt: startedAt.toISOString(),
  endedAt: new Date().toISOString(),
  wallMinutes: (Date.now() - startedAt.getTime()) / 60_000,
  initialBootMs: bootMs,
  restarts,
  oomInLogs: /heap out of memory|Reached heap limit|FATAL ERROR/.test(logs),
  phases,
  postGcHeapUsed: postGcAll.map((p) => ({ at: p.at, phase: p.phase, mb: Math.round(p.heapUsed / 1e6) })),
  backups,
  ticks: { count: ticks.length, nonZeroExit: ticks.filter((t) => t.exitCode !== 0).length, sample: ticks.at(-1)?.tail ?? null },
  endpoints,
  samplerError,
};
writeFileSync(join(evidenceDir, `${label}.summary.json`), JSON.stringify(summary, null, 2));
docker(["rm", "-f", APP]);
const failed = summary.restarts.length > 0 || summary.oomInLogs;
console.log(JSON.stringify({
  label,
  wallMinutes: summary.wallMinutes.toFixed(1),
  restarts: summary.restarts.length,
  oomInLogs: summary.oomInLogs,
  requests: endpoints.reduce((s, e) => s + e.count, 0),
  requestErrors: endpoints.reduce((s, e) => s + e.errors, 0),
  unreachable: endpoints.reduce((s, e) => s + e.unreachable, 0),
  peakHeapUsedMB: Math.round(Math.max(0, ...endpoints.map(() => 0), ...samples.map((s) => s.heapUsed ?? 0)) / 1e6),
  peakRssMB: Math.round(Math.max(0, ...samples.map((s) => s.rss ?? 0)) / 1e6),
  postGcFirstLastMB: [postGcAll[0]?.heapUsed, postGcAll.at(-1)?.heapUsed].map((v) => (v == null ? null : Math.round(v / 1e6))),
  backups: backups.length,
  ticks: ticks.length,
}));
process.exit(failed ? 1 : 0);

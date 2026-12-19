#!/usr/bin/env node
// IPE-APP-HEAP-01 evidence tool: run ONE tRPC procedure through the real
// appRouter (same middleware chain the HTTP adapter uses) against the
// disposable synthetic database and record what it does to process memory.
//
// Run through profile-run.mjs, which owns the heap limit and the exit-code
// bookkeeping. This file only:
//   1. imports the real router,
//   2. builds a caller for a synthetic session (anonymous / user N / admin N),
//   3. samples process.memoryUsage(), v8.getHeapStatistics() and GC events
//      every SAMPLE_MS until the call settles,
//   4. writes the samples (JSONL) and the serialized response (optional).
//
// A V8 out-of-memory aborts the process before step 4 can finish; the sample
// file is written incrementally, so the last lines are the crash approach.
import { openSync, writeSync, closeSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { PerformanceObserver, constants } from "node:perf_hooks";
import v8 from "node:v8";
import superjson from "superjson";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const procedurePath = arg("procedure", "");
const inputJson = arg("input", "{}");
const session = arg("session", "anonymous");
const samplesPath = arg("samples", "");
const outPath = arg("out", "");
const dumpPath = arg("dump", "");
const SAMPLE_MS = Number(arg("sample-ms", 100));

const url = process.env.DATABASE_URL ?? "";
// Synthetic database only: this machine's loopback or the dedicated
// ipe-heap-oom-mariadb container on its private network. Never anything else.
if (!/^(mysql|mysql2):\/\/[^@]+@(127\.0\.0\.1|ipe-heap-oom-mariadb):\d+\/ipenovel_test$/.test(url)) {
  console.error("[profile] REFUSED: DATABASE_URL must point at 127.0.0.1 or ipe-heap-oom-mariadb, database ipenovel_test (synthetic database only)");
  process.exit(2);
}

function report(line) {
  if (dumpPath) {
    const fd = openSync(dumpPath, "a");
    writeSync(fd, line.endsWith("\n") ? line : line + "\n");
    closeSync(fd);
  } else {
    process.stderr.write(line.endsWith("\n") ? line : line + "\n");
  }
}

// The URL guard above is the safety net; the live database name is re-checked.
const mysql = (await import("mysql2/promise")).default;
const probe = await mysql.createConnection({ uri: url });
const [[live]] = await probe.query("SELECT DATABASE() AS db");
await probe.end();
if (live.db !== "ipenovel_test") {
  report(`[profile] REFUSED: live database is "${live.db}", expected ipenovel_test`);
  process.exit(2);
}

const { appRouter } = await import("../../server/routers");
const { getDb } = await import("../../server/db");

let user = null;
if (session !== "anonymous") {
  const [role, idText] = session.split(":");
  const db = await getDb();
  const { users } = await import("../../drizzle/schema");
  const { eq } = await import("drizzle-orm");
  const [row] = await db.select().from(users).where(eq(users.id, Number(idText))).limit(1);
  if (!row || row.role !== role) {
    report(`[profile] REFUSED: synthetic session ${session} does not match the users row`);
    process.exit(2);
  }
  user = row;
}

const caller = appRouter.createCaller({
  req: { headers: {}, originalUrl: "/api/trpc", hostname: "127.0.0.1", protocol: "http", ip: "127.0.0.1" },
  res: {},
  user,
  authSession: null,
  authSessionExpiresAt: null,
});

const segments = procedurePath.split(".");
let target = caller;
for (const segment of segments) {
  target = target[segment];
  if (target === undefined) {
    report(`[profile] REFUSED: no procedure "${procedurePath}"`);
    process.exit(2);
  }
}
const input = JSON.parse(inputJson);

// ---- memory sampling -------------------------------------------------------
let gcCount = 0;
let gcTimeMs = 0;
let majorGcCount = 0;
const gcObserver = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    gcCount += 1;
    gcTimeMs += entry.duration;
    if (entry.detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR) majorGcCount += 1;
  }
});
gcObserver.observe({ entryTypes: ["gc"] });

const sampleFd = samplesPath ? openSync(samplesPath, "w") : -1;
if (sampleFd >= 0) mkdirSync(dirname(samplesPath), { recursive: true });
const sample = (phase) => {
  if (sampleFd < 0) return;
  const m = process.memoryUsage();
  const h = v8.getHeapStatistics();
  writeSync(
    sampleFd,
    JSON.stringify({
      t: Math.round(performance.now()),
      phase,
      heapUsed: m.heapUsed,
      heapTotal: m.heapTotal,
      external: m.external,
      arrayBuffers: m.arrayBuffers,
      rss: m.rss,
      malloced: h.malloced_memory,
      peakHeapUsedSinceInit: h.peak_val_uint32 ?? undefined,
      gcCount,
      gcTimeMs: Math.round(gcTimeMs * 100) / 100,
      majorGcCount,
      heapLimit: h.heap_size_limit,
    }) + "\n"
  );
};

const startedAt = Date.now();
const baseline = process.memoryUsage();
sample("baseline");
const timer = setInterval(() => sample("call"), SAMPLE_MS);

let status = "resolved";
let errorText = null;
let result;
try {
  result = await target(input);
} catch (error) {
  status = "rejected";
  errorText = String(error?.message ?? error).slice(0, 500);
}
clearInterval(timer);
sample("settled");

let serializedBytes = 0;
if (result !== undefined) {
  // Block scope: the serialized copy must be unreachable for the post-GC floor.
  const serialized = superjson.serialize(result);
  const text = JSON.stringify(serialized, null, 0);
  serializedBytes = Buffer.byteLength(text, "utf8");
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    const fd = openSync(outPath, "w");
    writeSync(fd, text);
    closeSync(fd);
  }
}
result = undefined;

// Post-GC floor: what the application still holds once the call's garbage is
// collected. Only meaningful when the runtime was started with --expose-gc.
// Taken from a fresh stack (so no stale register keeps the last row alive),
// after the serialized copy is out of scope.
await new Promise((resolve) => setImmediate(resolve));
let postGcHeapUsed = null;
if (typeof globalThis.gc === "function") {
  globalThis.gc();
  globalThis.gc();
  postGcHeapUsed = process.memoryUsage().heapUsed;
}
sample("post-gc");
if (sampleFd >= 0) closeSync(sampleFd);
const finalMemory = process.memoryUsage();
// The cold call's own duration and GC counters, taken before the warm repetitions below.
const coldDurationMs = Date.now() - startedAt;
const coldGc = { gcCount, gcTimeMs: Math.round(gcTimeMs * 100) / 100, majorGcCount };

// ---- warm repetitions (optional) -------------------------------------------
// `--repeat N`: the same call N more times in this now-warm process, with a
// forced full GC before each one, so that a latency comparison rests on a
// median of warm calls and not on one cold call per process. The heap a
// repetition starts from is recorded: on the base commit an idle pooled
// connection still holds the previous call's buffered rows at that point.
const REPEAT = Number(arg("repeat", "0"));
const warm = [];
for (let i = 0; i < REPEAT && status === "resolved"; i += 1) {
  if (typeof globalThis.gc === "function") globalThis.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  let value;
  try {
    value = await target(input);
  } catch (error) {
    warm.push({ error: String(error?.message ?? error).slice(0, 200) });
    break;
  }
  const ms = performance.now() - t0;
  const bytes = Buffer.byteLength(JSON.stringify(superjson.serialize(value)), "utf8");
  warm.push({ ms: Math.round(ms), bytes, heapBefore, heapAfter: process.memoryUsage().heapUsed });
  value = undefined;
}

report(
  JSON.stringify({
    status,
    error: errorText,
    procedure: procedurePath,
    session,
    durationMs: coldDurationMs,
    serializedBytes,
    ...coldGc,
    baseline: { heapUsed: baseline.heapUsed, rss: baseline.rss, external: baseline.external },
    final: finalMemory,
    postGcHeapUsed,
    heapLimitBytes: v8.getHeapStatistics().heap_size_limit,
    node: process.version,
    warm,
  })
);
process.exit(status === "resolved" ? 0 : 3);

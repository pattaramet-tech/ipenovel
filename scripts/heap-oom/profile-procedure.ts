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
//
// `--mix` (IPE-APP-HEAP-01-R1) replaces the single call by a concurrent
// workload: a JSON list of { procedure, session, input } entries, run
// --rounds times over --workers callers at once, each entry exactly as the
// single-call form would run it. Every response is hashed, so a run can be
// compared with saved responses and with its own other rounds.
import { createHash } from "node:crypto";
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
const mixJson = arg("mix", "");
const WORKERS = Number(arg("workers", "0"));
const ROUNDS = Number(arg("rounds", "1"));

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
const { users } = await import("../../drizzle/schema");
const { eq } = await import("drizzle-orm");

/** A caller for a synthetic session; its user row is checked against the role the session claims. */
async function callerFor(session) {
  let user = null;
  if (session !== "anonymous") {
    const [role, idText] = session.split(":");
    const db = await getDb();
    const [row] = await db.select().from(users).where(eq(users.id, Number(idText))).limit(1);
    if (!row || row.role !== role) {
      report(`[profile] REFUSED: synthetic session ${session} does not match the users row`);
      process.exit(2);
    }
    user = row;
  }
  return appRouter.createCaller({
    req: { headers: {}, originalUrl: "/api/trpc", hostname: "127.0.0.1", protocol: "http", ip: "127.0.0.1" },
    res: {},
    user,
    authSession: null,
    authSessionExpiresAt: null,
  });
}

function procedureAt(caller, path) {
  let target = caller;
  for (const segment of path.split(".")) {
    target = target[segment];
    if (target === undefined) {
      report(`[profile] REFUSED: no procedure "${path}"`);
      process.exit(2);
    }
  }
  return target;
}

/** Exactly what the single-call form writes to --out, as text. */
const serialize = (value) => JSON.stringify(superjson.serialize(value), null, 0);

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

const medianOf = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
};

const startedAt = Date.now();
const baseline = process.memoryUsage();
sample("baseline");
const timer = setInterval(() => sample("call"), SAMPLE_MS);

let status = "resolved";
let errorText = null;
let result;
let serializedBytes = 0;
/** The concurrent workload's per-entry record, when --mix was given. */
let mixReport = null;

if (mixJson) {
  // ---- concurrent workload ---------------------------------------------------
  const mix = JSON.parse(mixJson);
  if (!Array.isArray(mix) || mix.length === 0) {
    report("[profile] REFUSED: --mix must be a non-empty JSON list of { procedure, session, input }");
    process.exit(2);
  }
  const workers = WORKERS > 0 ? WORKERS : mix.length;
  const callers = new Map();
  const callerForSession = (name) => {
    if (!callers.has(name)) callers.set(name, callerFor(name));
    return callers.get(name);
  };
  const perEntry = mix.map((entry) => ({
    procedure: entry.procedure,
    session: entry.session ?? "anonymous",
    input: entry.input ?? {},
    calls: 0,
    errors: 0,
    error: null,
    ms: [],
    bytes: 0,
    sha256: new Set(),
  }));
  const totalCalls = mix.length * ROUNDS;
  let next = 0;
  sample("mix");
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const index = next++;
        if (index >= totalCalls) return;
        const entry = perEntry[index % mix.length];
        const target = procedureAt(await callerForSession(entry.session), entry.procedure);
        const t0 = performance.now();
        let value;
        try {
          value = await target(entry.input);
        } catch (error) {
          entry.errors += 1;
          entry.error = String(error?.message ?? error).slice(0, 500);
          status = "rejected";
          errorText = entry.error;
          continue;
        }
        entry.ms.push(Math.round(performance.now() - t0));
        entry.calls += 1;
        const text = serialize(value);
        value = undefined;
        entry.bytes = Buffer.byteLength(text, "utf8");
        entry.sha256.add(createHash("sha256").update(text).digest("hex"));
      }
    })
  );
  // Sampling stops when the work settles, as it does for the single call.
  clearInterval(timer);
  sample("settled");
  serializedBytes = perEntry.reduce((sum, entry) => sum + entry.bytes * entry.calls, 0);
  mixReport = {
    workers,
    rounds: ROUNDS,
    calls: mix.length * ROUNDS,
    entries: perEntry.map((entry) => ({
      procedure: entry.procedure,
      session: entry.session,
      input: entry.input,
      calls: entry.calls,
      errors: entry.errors,
      error: entry.error,
      medianMs: medianOf(entry.ms),
      maxMs: entry.ms.length ? Math.max(...entry.ms) : null,
      bytes: entry.bytes,
      distinctResponses: entry.sha256.size,
      sha256: [...entry.sha256],
    })),
  };
} else {
  const caller = await callerFor(session);
  const target = procedureAt(caller, procedurePath);
  const input = JSON.parse(inputJson);

  try {
    result = await target(input);
  } catch (error) {
    status = "rejected";
    errorText = String(error?.message ?? error).slice(0, 500);
  }
  clearInterval(timer);
  sample("settled");

  if (result !== undefined) {
    // Block scope: the serialized copy must be unreachable for the post-GC floor.
    const text = serialize(result);
    serializedBytes = Buffer.byteLength(text, "utf8");
    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true });
      const fd = openSync(outPath, "w");
      writeSync(fd, text);
      closeSync(fd);
    }
  }
  result = undefined;
}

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

report(
  JSON.stringify({
    status,
    error: errorText,
    procedure: mixJson ? "mix" : procedurePath,
    session: mixJson ? null : session,
    durationMs: coldDurationMs,
    serializedBytes,
    ...coldGc,
    baseline: { heapUsed: baseline.heapUsed, rss: baseline.rss, external: baseline.external },
    final: finalMemory,
    postGcHeapUsed,
    heapLimitBytes: v8.getHeapStatistics().heap_size_limit,
    node: process.version,
    v8: process.versions.v8,
    mix: mixReport ?? undefined,
    warm: mixJson ? undefined : await warmRepetitions(),
  })
);
process.exit(status === "resolved" ? 0 : 3);

// ---- warm repetitions (optional) -------------------------------------------
// `--repeat N`: the same call N more times in this now-warm process, with a
// forced full GC before each one, so that a latency comparison rests on a
// median of warm calls and not on one cold call per process. The heap a
// repetition starts from is recorded: on the base commit an idle pooled
// connection still holds the previous call's buffered rows at that point.
async function warmRepetitions() {
  const REPEAT = Number(arg("repeat", "0"));
  const warm = [];
  if (mixJson || REPEAT <= 0 || status !== "resolved") return warm;
  const caller = await callerFor(session);
  const target = procedureAt(caller, procedurePath);
  const input = JSON.parse(inputJson);
  for (let i = 0; i < REPEAT; i += 1) {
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
    const bytes = Buffer.byteLength(serialize(value), "utf8");
    warm.push({ ms: Math.round(ms), bytes, heapBefore, heapAfter: process.memoryUsage().heapUsed });
    value = undefined;
  }
  return warm;
}

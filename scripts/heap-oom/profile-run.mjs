#!/usr/bin/env node
// IPE-APP-HEAP-01 evidence tool: run profile-procedure.ts under a chosen V8
// heap limit and turn its exit into a compact JSON record.
//
// The child is the process whose memory is measured, so the V8 flags must be
// passed to the node that actually runs the code (node --import tsx ...).
// On a heap OOM the child is aborted by V8; this parent records the exit
// code, the last memory sample and the fatal-error text from stderr.
//
// Two engines:
//   --engine host    (default) run on this machine
//   --engine docker  run inside a throw-away Linux container with a hard
//                    cgroup memory limit (no swap), the way Coolify runs the
//                    production app. Needs --source <repo dir> (mounted
//                    read-only at /repo) and --memory-mb. Linux
//                    node_modules come from the ipe-heap-oom-appdata volume,
//                    mounted over /repo/node_modules.
//   --image <ref>    the Node image that container runs (docker engine only).
//                    Default node:24-bookworm-slim. For runtime parity with
//                    production pass its Node version, e.g.
//                    --image node:22.11.0-bookworm-slim, and the heap limit
//                    it has (--heap-mb is --max-old-space-size in MiB;
//                    4096 gives the 4,144 MiB V8 heap limit of Node 22.11.0 -
//                    the limit depends on the memory the runtime sees, so it
//                    is pinned, never left to the default). The report records
//                    process.version and v8 heap_size_limit of every run.
//   --mix/--workers/--rounds   a concurrent workload instead of one call:
//                    --mix '<json list of {procedure, session, input}>'
//                    --workers N (at once; default one per entry)
//                    --rounds R (each entry R times).
//
// Usage:
//   node scripts/heap-oom/profile-run.mjs --label before-getAllEpisodes-1g \
//     --heap-mb 1024 --procedure admin.getAllEpisodes --session admin:1 \
//     --evidence-dir <dir> [--input '{"novelId":1}'] [--out resp.json] \
//     [--engine docker --source <repo> --memory-mb 1536]
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const label = arg("label", "run");
const heapMb = Number(arg("heap-mb", 2048));
const procedure = arg("procedure", "");
const session = arg("session", "anonymous");
const input = arg("input", "{}");
const evidenceDir = resolve(arg("evidence-dir", "heap-oom-evidence"));
const engine = arg("engine", "host");
const sourceDir = arg("source", "");
const memoryMb = Number(arg("memory-mb", "0"));
const sampleMs = arg("sample-ms", "100");
const image = arg("image", "node:24-bookworm-slim");
const mix = arg("mix", "");
const workers = Number(arg("workers", "0"));
const rounds = Number(arg("rounds", "1"));

if (!procedure && !mix) {
  console.error("usage: profile-run.mjs --procedure <path> [--heap-mb N] [--session role:id] [--input json] --evidence-dir <dir> --label <name> [--engine docker --source <repo> --memory-mb N] [--image <node image>] [--mix <json> --workers N --rounds R]");
  process.exit(2);
}
const databaseUrl = process.env.DATABASE_URL ?? "";
// Synthetic database only: either this machine's loopback or the dedicated
// container on the private ipe-heap-oom-net network. Never anything else.
if (!/^(mysql|mysql2):\/\/[^@]+@(127\.0\.0\.1|ipe-heap-oom-mariadb):\d+\/ipenovel_test$/.test(databaseUrl)) {
  console.error("DATABASE_URL must point at 127.0.0.1 or ipe-heap-oom-mariadb, database ipenovel_test (synthetic data only)");
  process.exit(2);
}
if (engine === "docker" && (!sourceDir || !memoryMb)) {
  console.error("--engine docker needs --source <repo dir> and --memory-mb N");
  process.exit(2);
}

mkdirSync(evidenceDir, { recursive: true });
const samplesName = `${label}.samples.jsonl`;
const dumpName = `${label}.child.log`;
const outName = arg("out", "") || "";
const childArgs = [
  "--procedure", procedure,
  "--session", session,
  "--input", input,
  "--samples", engine === "docker" ? `/evidence/${samplesName}` : join(evidenceDir, samplesName),
  "--dump", engine === "docker" ? `/evidence/${dumpName}` : join(evidenceDir, dumpName),
  "--sample-ms", sampleMs,
];
if (outName) childArgs.push("--out", engine === "docker" ? `/evidence/${outName}` : join(evidenceDir, outName));
// --repeat N: N more timed calls in the same warm process (see profile-procedure.ts).
const repeat = Number(arg("repeat", "0"));
if (Number.isInteger(repeat) && repeat > 0) childArgs.push("--repeat", String(repeat));
if (mix) childArgs.push("--mix", mix, "--rounds", String(rounds), ...(workers > 0 ? ["--workers", String(workers)] : []));

const nodeArgs = [`--max-old-space-size=${heapMb}`, "--expose-gc", "--import", "tsx", "scripts/heap-oom/profile-procedure.ts", ...childArgs];
const command =
  engine === "docker"
    ? [
        "run", "--rm", "--name", `ipe-heap-oom-profile-${process.pid}`,
        "--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`,
        "--cpus", "6",
        "--network", "ipe-heap-oom-net",
        "-e", `DATABASE_URL=${databaseUrl}`,
        "--mount", "type=volume,source=ipe-heap-oom-appdata,target=/repo/node_modules,volume-subpath=node_modules",
        "-v", `${sourceDir.replace(/\\/g, "/")}:/repo:ro`,
        "-v", `${evidenceDir.replace(/\\/g, "/")}:/evidence`,
        "-w", "/repo",
        image, "node", ...nodeArgs,
      ]
    : nodeArgs;

const startedAt = Date.now();
const child = engine === "docker" ? spawnSync("docker", command, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: process.env }) : spawnSync(process.execPath, command, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: process.env });
const wallMs = Date.now() - startedAt;
const stderr = String(child.stderr ?? "");
const stdout = String(child.stdout ?? "");
const samplesPath = join(evidenceDir, samplesName);
const dumpPath = join(evidenceDir, dumpName);
// The child writes its one-line report to the dump file when --dump is given.
const reportSource = existsSync(dumpPath) ? readFileSync(dumpPath, "utf8") : stderr;
const reportLine = reportSource
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => l.startsWith("{") && l.includes('"status"'))
  .pop();
let reported = null;
if (reportLine) {
  try {
    reported = JSON.parse(reportLine);
  } catch {
    reported = null;
  }
}

const samples = existsSync(samplesPath) ? readFileSync(samplesPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const peak = (key) => samples.reduce((m, s) => Math.max(m, s[key] ?? 0), 0);
const last = samples.at(-1) ?? null;
const oomText = /heap out of memory|Reached heap limit|FATAL ERROR/.test(stderr);
const cgroupOom = /OOMKilled|exit code: 137|exit status 137|OutOfMemoryError/i.test(stderr);
const summary = {
  label,
  engine,
  image: engine === "docker" ? image : null,
  containerMemoryLimitMb: engine === "docker" ? memoryMb : null,
  procedure,
  session,
  input: JSON.parse(input),
  heapLimitMb: heapMb,
  exitCode: child.status,
  signal: child.signal,
  wallMs,
  oom: child.status !== 0 && oomText,
  cgroupOomKilled: child.status !== 0 && !oomText && cgroupOom,
  nodeVersion: reported?.node ?? null,
  v8HeapLimitMiB: reported?.heapLimitBytes ? Math.round(reported.heapLimitBytes / 1048576) : null,
  mix: reported?.mix ?? null,
  childReport: reported,
  sampleCount: samples.length,
  peaks: {
    heapUsed: peak("heapUsed"),
    heapTotal: peak("heapTotal"),
    external: peak("external"),
    arrayBuffers: peak("arrayBuffers"),
    rss: peak("rss"),
  },
  lastSample: last,
  fatalExcerpt: oomText
    ? (stderr.match(/FATAL ERROR:[\s\S]{0,400}/) ?? [""])[0].replace(/\s+/g, " ").slice(0, 400)
    : null,
  stderrTail: child.status === 0 ? null : stderr.slice(-1500),
  stdoutTail: stdout.slice(-300),
};
writeFileSync(join(evidenceDir, `${label}.summary.json`), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({
  label,
  exitCode: summary.exitCode,
  signal: summary.signal,
  oom: summary.oom,
  cgroupOomKilled: summary.cgroupOomKilled,
  wallMs,
  node: summary.nodeVersion,
  v8HeapLimitMiB: summary.v8HeapLimitMiB,
  durationMs: reported?.durationMs ?? null,
  status: reported?.status ?? null,
  serializedBytes: reported?.serializedBytes ?? null,
  gcCount: reported?.gcCount ?? last?.gcCount ?? null,
  peakHeapUsedMB: Math.round(summary.peaks.heapUsed / 1e6),
  peakHeapTotalMB: Math.round(summary.peaks.heapTotal / 1e6),
  peakExternalMB: Math.round(summary.peaks.external / 1e6),
  peakRssMB: Math.round(summary.peaks.rss / 1e6),
  postGcHeapUsedMB: reported?.postGcHeapUsed != null ? Math.round(reported.postGcHeapUsed / 1e6) : null,
  warmMedianMs: medianOf(reported?.warm?.filter((w) => w.ms != null).map((w) => w.ms)),
}));

function medianOf(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}
process.exit(child.status === 0 ? 0 : 1);

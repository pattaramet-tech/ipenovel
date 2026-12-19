#!/usr/bin/env node
// IPE-APP-HEAP-01 evidence tool: latency of the base commit against this
// branch, measured warm and interleaved in time.
//
//   node scripts/heap-oom/warm-latency.mjs --base <base worktree> \
//     --candidate <candidate worktree> --evidence-dir <dir> \
//     [--repeat 5] [--rounds 2] [--only name,name] [--report-only]
//
// --report-only rebuilds the table from the summaries already on disk.
//
// Why not the profile matrix: that is one cold call per fresh process, taken
// hours apart, so it says nothing about latency (the same endpoint moved by
// tens of ms between runs on this shared host). Here every run makes the call
// once cold and then `--repeat` more times in the same warm process, with a
// forced full GC before each; base and candidate runs alternate, and the
// order flips every round, so host drift lands on both trees alike. The table
// reports the median warm call.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const baseDir = resolve(arg("base", "C:/ai-workspace/ipenovel-heap-oom-base"));
const candidateDir = resolve(arg("candidate", "C:/ai-workspace/ipenovel-heap-oom"));
const evidenceDir = resolve(arg("evidence-dir", "C:/ai-workspace/ipe-heap-01-evidence/profiles/warm"));
const repeat = Number(arg("repeat", "5"));
const rounds = Number(arg("rounds", "2"));
const only = arg("only", "").split(",").filter(Boolean);
if (arg("confirm", "") !== "SYNTHETIC_ONLY") {
  console.error("[warm-latency] REFUSED: --confirm SYNTHETIC_ONLY is required");
  process.exit(2);
}
process.env.DATABASE_URL ??= "mysql://root:heapoom_local_only@ipe-heap-oom-mariadb:3306/ipenovel_test";

const CASES = [
  // name, procedure, session, input, heap MB (container = 1.5x)
  ["episodes-anonymous-n1", "novels.episodes", "anonymous", { novelId: 1 }, 1024],
  ["episodes-anonymous-n300", "novels.episodes", "anonymous", { novelId: 300 }, 1024],
  ["episodes-anonymous-n500", "novels.episodes", "anonymous", { novelId: 500 }, 1024],
  ["episodes-anonymous-n765", "novels.episodes", "anonymous", { novelId: 765 }, 1024],
  ["episodes-anonymous-n365", "novels.episodes", "anonymous", { novelId: 365 }, 1024],
  ["episodes-anonymous-n541", "novels.episodes", "anonymous", { novelId: 541 }, 1024],
  ["episodes-anonymous-n581", "novels.episodes", "anonymous", { novelId: 581 }, 1024],
  ["episodes-user50-n300", "novels.episodes", "user:50", { novelId: 300 }, 1024],
  ["episodes-user50-n581", "novels.episodes", "user:50", { novelId: 581 }, 1024],
  ["episodes-admin1-n581", "novels.episodes", "admin:1", { novelId: 581 }, 1024],
  ["myLibrary-user50", "reader.myLibrary", "user:50", {}, 1024],
  ["cart.get-user50", "cart.get", "user:50", {}, 1024],
  ["orders.list-user43", "orders.list", "user:43", { expectedUserId: 43 }, 1024],
  ["admin.payments.pending", "admin.payments.pending", "admin:1", {}, 1024],
  ["admin.payments.approved", "admin.payments.approved", "admin:1", {}, 1024],
  ["admin.orders.detail-o2364", "admin.orders.detail", "admin:1", { orderId: 2364 }, 1024],
  ["admin.getAllEpisodes-author3", "admin.getAllEpisodes", "author:3", {}, 1024],
];

const TREES = { base: baseDir, candidate: candidateDir };
for (const dir of Object.values(TREES)) {
  if (!existsSync(join(dir, "scripts", "heap-oom", "profile-procedure.ts"))) {
    console.error(`[warm-latency] ${dir} has no scripts/heap-oom/profile-procedure.ts`);
    process.exit(2);
  }
}
mkdirSync(evidenceDir, { recursive: true });

function run(tree, name, round, [procedure, session, input, heapMb]) {
  const label = `${name}.r${round}`;
  const out = join(evidenceDir, tree);
  const existing = join(out, `${label}.summary.json`);
  if (existsSync(existing)) return JSON.parse(readFileSync(existing, "utf8"));
  const started = Date.now();
  const r = spawnSync(
    process.execPath,
    [
      "scripts/heap-oom/profile-run.mjs", "--engine", "docker", "--source", TREES[tree],
      "--memory-mb", String(heapMb * 1.5), "--heap-mb", String(heapMb), "--label", label,
      "--procedure", procedure, "--session", session, "--input", JSON.stringify(input),
      "--evidence-dir", out, "--repeat", String(repeat),
    ],
    { cwd: candidateDir, encoding: "utf8", env: process.env }
  );
  const line = String(r.stdout).trim().split("\n").at(-1) ?? "";
  let summary = null;
  try {
    summary = JSON.parse(line);
  } catch {
    summary = null;
  }
  console.log(`${tree.padEnd(9)} ${label.padEnd(34)} cold ${String(summary?.durationMs ?? r.status).padStart(6)} ms  warm median ${String(summary?.warmMedianMs ?? "-").padStart(6)} ms  (${((Date.now() - started) / 1000).toFixed(0)} s)`);
  return existsSync(existing) ? JSON.parse(readFileSync(existing, "utf8")) : null;
}

const results = {};
const reportOnly = argv.includes("--report-only");
const loadRun = (tree, name, round) => {
  const dir = join(evidenceDir, tree);
  const summaryPath = join(dir, `${name}.r${round}.summary.json`);
  if (!existsSync(summaryPath)) return null;
  const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  // The cold call's length comes from the sample file (baseline -> settled),
  // so it never includes the warm repetitions.
  const samplesPath = join(dir, `${name}.r${round}.samples.jsonl`);
  const samples = existsSync(samplesPath) ? readFileSync(samplesPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const t0 = samples.find((s) => s.phase === "baseline")?.t;
  const t1 = samples.find((s) => s.phase === "settled")?.t;
  summary.coldSampleMs = t0 != null && t1 != null ? t1 - t0 : null;
  return summary;
};
for (const spec of CASES) {
  const [name] = spec;
  if (only.length && !only.includes(name)) continue;
  results[name] = { base: [], candidate: [] };
  for (let round = 1; round <= rounds; round += 1) {
    const order = round % 2 ? ["base", "candidate"] : ["candidate", "base"];
    for (const tree of order) {
      if (!reportOnly) run(tree, name, round, spec.slice(1));
      const summary = loadRun(tree, name, round);
      if (summary) results[name][tree].push(summary);
    }
  }
}
writeFileSync(join(evidenceDir, "results.json"), JSON.stringify(results, null, 2));

const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const pretty = (name) =>
  name
    .replace(/^episodes-/, "novels.episodes ")
    .replace(/^myLibrary-/, "reader.myLibrary ")
    .replace(/^cart\.get-/, "cart.get ")
    .replace(/^orders\.list-/, "orders.list ")
    .replace(/^admin\.getAllEpisodes-/, "admin.getAllEpisodes ")
    .replace(/-(anonymous|user-?\d+|admin-?\d+|author-?\d+)-n(\d+)$/, (m, s, n) => ` · ${s.replace("user-", "user:").replace("admin-", "admin:").replace("author-", "author:")} · novel ${n}`);
const ms = (value) => (value == null ? "—" : `${Math.round(value)} ms`);
const signed = (value) => (value == null ? "—" : `${value >= 0 ? "+" : "−"}${Math.round(Math.abs(value))} ms`);

const lines = [];
lines.push(`Warm calls per run: ${repeat}; runs per tree: ${rounds}, alternating base/candidate and flipping the order each round; a forced full GC precedes every warm call. Median of all warm calls. "Cold" is the first call of each fresh process.`);
lines.push("");
lines.push("| Procedure · session · novel | Warm calls (base / candidate) | Median before | Median after | Δ | After / before | Min before → after | Cold first call before → after |");
lines.push("|---|---|---|---|---|---|---|---|");
for (const [name, byTree] of Object.entries(results)) {
  const warmOf = (tree) => byTree[tree].flatMap((s) => (s.childReport?.warm ?? []).filter((w) => w.ms != null).map((w) => w.ms));
  const b = warmOf("base");
  const a = warmOf("candidate");
  const cold = (tree) => median(byTree[tree].filter((s) => s.childReport?.status === "resolved").map((s) => s.coldSampleMs));
  if (!b.length && !a.length) continue;
  const mb = median(b);
  const ma = median(a);
  const ratio = mb && ma ? `${(ma / mb).toFixed(2)}×` : "—";
  lines.push(`| ${pretty(name)} | ${b.length} / ${a.length} | ${ms(mb)} | ${ms(ma)} | ${signed(mb != null && ma != null ? ma - mb : null)} | ${ratio} | ${b.length ? Math.round(Math.min(...b)) : "—"} → ${a.length ? Math.round(Math.min(...a)) : "—"} ms | ${ms(cold("base"))} → ${ms(cold("candidate"))} |`);
}
const table = lines.join("\n");
writeFileSync(join(evidenceDir, "warm-latency.md"), table + "\n");
console.log(table);

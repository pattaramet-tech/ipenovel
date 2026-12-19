#!/usr/bin/env node
// IPE-APP-HEAP-01 evidence tool: markdown benchmark tables from the saved
// profile summaries (before = base commit, after = this branch).
//
//   node scripts/heap-oom/benchmark-table.mjs [--evidence-dir <dir>] [--out <file>]
//
// Only labels present in BOTH profiles/after and profiles/before are compared;
// after-only labels are listed separately. Every number comes straight from
// the summary files written by profile-run.mjs (bytes and ms, converted here).
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const evidenceDir = resolve(arg("evidence-dir", "C:/ai-workspace/ipe-heap-01-evidence"));
const outFile = arg("out", "");

const MB = 1048576;
const load = (phase) => {
  const dir = join(evidenceDir, "profiles", phase);
  const out = new Map();
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".summary.json"))) {
    const summary = JSON.parse(readFileSync(join(dir, name), "utf8"));
    out.set(summary.label.replace(`${phase}-`, ""), summary);
  }
  return out;
};

function metrics(summary) {
  if (!summary) return null;
  const child = summary.childReport ?? {};
  const last = summary.lastSample ?? {};
  return {
    oom: summary.oom === true,
    exitCode: summary.exitCode,
    // Time until V8 aborted (last sample), or the procedure's own duration.
    ms: summary.oom === true ? last.t : child.status === "resolved" ? child.durationMs : null,
    rejected: child.status === "rejected" ? String(child.error ?? "rejected") : null,
    peakHeap: summary.peaks?.heapUsed ?? null,
    peakRss: summary.peaks?.rss ?? null,
    peakExternal: summary.peaks?.external ?? null,
    postGc: child.postGcHeapUsed ?? null,
    response: child.serializedBytes ?? null,
    gcCount: child.gcCount ?? last.gcCount ?? null,
    majorGc: child.majorGcCount ?? last.majorGcCount ?? null,
  };
}

const mb = (bytes) => (bytes == null ? "—" : (bytes / MB).toFixed(bytes / MB >= 100 ? 0 : 1));
const seconds = (ms) => (ms == null ? "—" : ms >= 10000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const pair = (a, b) => `${a} → ${b}`;
const signed = (x) => (x == null ? "—" : x === 0 ? "±0" : x > 0 ? `+${x}` : `${x}`);
const deltaMb = (a, b) => (a == null || b == null ? "—" : signed(Math.round((a - b) / MB)));

const pretty = (label) =>
  label
    .replace(/^episodes-/, "novels.episodes ")
    .replace(/^myLibrary-/, "reader.myLibrary ")
    .replace(/^orders\.list-/, "orders.list ")
    .replace(/^cart\.get-/, "cart.get ")
    .replace(/^admin\.payments\.(\w+)-/, "admin.payments.$1 ")
    .replace(/^admin\.orders\.detail-/, "admin.orders.detail ")
    .replace(/^admin\.getAllEpisodes-/, "admin.getAllEpisodes ")
    .replace(/-heap\d+$/, "")
    .replace(/-(anonymous|user-?\d+|admin-?\d+|author-?\d+)-n(\d+)$/, (m, session, novel) => ` · ${session.replace("user-", "user:").replace("admin-", "admin:").replace("author-", "author:")} · novel ${novel}`);

const outcome = (m) => (m.oom ? `**heap OOM** (exit ${m.exitCode} after ${seconds(m.ms)})` : m.rejected ? `rejected: ${m.rejected}` : "resolved");

const before = load("before");
const after = load("after");
const compared = [...after.entries()].sort().filter(([label]) => before.has(label));
const afterOnly = [...after.entries()].sort().filter(([label]) => !before.has(label));

const lines = [];

lines.push("### Memory (same procedure, same synthetic data, same heap limit)");
lines.push("");
lines.push("Peak = highest 100 ms sample while the call ran. After GC = `heapUsed` after an explicit full GC once the response was serialized, i.e. what the call left behind. Container memory limit = 1.5 × heap limit.");
lines.push("");
lines.push("| Procedure · session · novel | Heap limit | Outcome before → after | Peak heap MB | After GC heap MB | Peak RSS MB | Peak external MB | Response MB | GC count |");
lines.push("|---|---|---|---|---|---|---|---|---|");
for (const [label, summary] of compared) {
  const b = metrics(before.get(label));
  const a = metrics(summary);
  lines.push(
    `| ${pretty(label)} | ${summary.heapLimitMb} MB | ${outcome(b)} → ${outcome(a)} | ${pair(mb(b.peakHeap), mb(a.peakHeap))} (${deltaMb(a.peakHeap, b.peakHeap)}) | ${pair(mb(b.postGc), mb(a.postGc))} (${deltaMb(a.postGc, b.postGc)}) | ${pair(mb(b.peakRss), mb(a.peakRss))} (${deltaMb(a.peakRss, b.peakRss)}) | ${pair(mb(b.peakExternal), mb(a.peakExternal))} | ${pair(mb(b.response), mb(a.response))} | ${pair(b.gcCount, a.gcCount)} |`
  );
}
lines.push("");
lines.push("### Duration");
lines.push("");
lines.push("| Procedure · session · novel | Heap limit | Before | After | Δ | After / before |");
lines.push("|---|---|---|---|---|---|");
for (const [label, summary] of compared) {
  const b = metrics(before.get(label));
  const a = metrics(summary);
  let delta = "—";
  let ratio = "—";
  if (!b.oom && !a.oom && b.ms != null && a.ms != null) {
    delta = `${signed(Math.round(a.ms - b.ms))} ms`;
    ratio = `${(a.ms / b.ms).toFixed(2)}×`;
  }
  lines.push(`| ${pretty(label)} | ${summary.heapLimitMb} MB | ${seconds(b.ms)} | ${seconds(a.ms)} | ${delta} | ${ratio} |`);
}

if (afterOnly.length) {
  lines.push("");
  lines.push("### After-only (the base commit has no counterpart: no scoped form, or it aborted at every heap limit tried)");
  lines.push("");
  lines.push("| Procedure · session · novel | Heap limit | Outcome | Peak heap MB | After GC heap MB | Peak RSS MB | Response MB | Duration |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const [label, summary] of afterOnly) {
    const a = metrics(summary);
    lines.push(`| ${pretty(label)} | ${summary.heapLimitMb} MB | ${outcome(a)} | ${mb(a.peakHeap)} | ${mb(a.postGc)} | ${mb(a.peakRss)} | ${mb(a.response)} | ${seconds(a.ms)} |`);
  }
}

const table = lines.join("\n");
if (outFile) writeFileSync(outFile, table + "\n");
console.log(table);

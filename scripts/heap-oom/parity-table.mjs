#!/usr/bin/env node
// IPE-APP-HEAP-01-R1 evidence tool: one table per profile folder (tag), for
// runs made under a chosen runtime - node-parity.sh writes them.
//
//   node scripts/heap-oom/parity-table.mjs [--evidence-dir <dir>] --tag <name> [--tag <name> ...] [--out <file>]
//
// One row per profile summary in the folder: the runtime the process reported
// (Node version, V8 heap_size_limit), the outcome, and what the call did to
// memory. For a --mix run, one block per entry of the concurrent workload,
// with the sha256 of every response so it can be lined up with a saved dump.
// Every number comes straight from the summary files profile-run.mjs wrote.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const tags = argv.flatMap((value, index) => (value === "--tag" ? [argv[index + 1]] : []));
if (tags.length === 0) {
  console.error("usage: parity-table.mjs --tag <name> [--tag <name> ...] [--evidence-dir <dir>] [--out <file>]");
  process.exit(2);
}
const evidenceDir = resolve(arg("evidence-dir", "C:/ai-workspace/ipe-heap-01-evidence"));
const MB = 1048576;
const mb = (bytes) => (bytes == null ? "—" : (bytes / MB).toFixed(1));
const ms = (value) => (value == null ? "—" : `${value} ms`);

const lines = [];
for (const tag of tags) {
  const dir = join(evidenceDir, "profiles", tag);
  const summaries = readdirSync(dir)
    .filter((name) => name.endsWith(".summary.json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
  lines.push(`## ${tag} (${summaries.length} runs)`);
  lines.push("");
  lines.push("| Run | Runtime the process reported | Outcome | Peak heap MB | After GC MB | Peak RSS MB | Response MB | Duration |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const summary of summaries) {
    const child = summary.childReport ?? {};
    const last = summary.lastSample ?? {};
    const peaks = summary.peaks ?? {};
    const outcome = summary.oom
      ? `**heap OOM** (exit ${summary.exitCode}) after ${(last.t / 1000).toFixed(1)} s`
      : summary.cgroupOomKilled
        ? `**container OOM-killed** (exit ${summary.exitCode})`
        : child.status === "resolved"
          ? `ok (exit ${summary.exitCode})`
          : `rejected: ${String(child.error ?? "").slice(0, 80)}`;
    const runtime = summary.nodeVersion ? `${summary.nodeVersion}, V8 limit ${summary.v8HeapLimitMiB} MiB, container ${summary.containerMemoryLimitMb} MB` : "—";
    lines.push(
      `| ${summary.label.replace(`${tag}-`, "")} | ${runtime} | ${outcome} | ${mb(peaks.heapUsed)} | ${mb(child.postGcHeapUsed)} | ${mb(peaks.rss)} | ${mb(child.serializedBytes)} | ${summary.oom ? "—" : ms(child.durationMs)} |`
    );
  }
  lines.push("");
  for (const summary of summaries.filter((entry) => entry.mix)) {
    lines.push(`### ${summary.label.replace(`${tag}-`, "")}: ${summary.mix.workers} workers × ${summary.mix.rounds} rounds = ${summary.mix.calls} calls`);
    lines.push("");
    lines.push("| Procedure · session · input | Calls | Errors | Median | Max | Response MB | Distinct responses | sha256 |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const entry of summary.mix.entries) {
      lines.push(
        `| ${entry.procedure} · ${entry.session} · ${JSON.stringify(entry.input)} | ${entry.calls} | ${entry.errors} | ${ms(entry.medianMs)} | ${ms(entry.maxMs)} | ${mb(entry.bytes)} | ${entry.distinctResponses} | ${entry.sha256.map((hash) => hash.slice(0, 16)).join(", ")} |`
      );
    }
    lines.push("");
  }
}

const table = lines.join("\n");
const outFile = arg("out", "");
if (outFile) writeFileSync(outFile, table + "\n");
console.log(table);

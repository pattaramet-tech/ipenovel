#!/usr/bin/env node
// The canonical CLI runs the full coordinator. Every unit, integration and
// scratch result must pass, including any former baseline failures.
// Local usage: pnpm test:gate --merchant-fixture <absolute private JSON path>
// The original baseline comparator remains available for diagnostics only.
// Supplying Vitest filters always leaves the CLI gate closed.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCasesDocument, evaluateQaGate, failResult, formatSummary, formatVerdict } from "./lib/qaGate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "..");

/** Everything after a bare `--` (and the `--` itself) goes straight to vitest, exactly as before. */
export function parseExtraArgs(argv) {
  return argv.slice(2).filter((a) => a !== "--");
}

function readVitestVersion(repoRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, "node_modules", "vitest", "package.json"), "utf8"));
    return typeof parsed.version === "string" ? parsed.version : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Runs the gate and returns its exit code. Every external effect is
 * injectable, so qaGate.test.mjs drives the real wiring - spawn arguments,
 * report handling, JSON persistence, exit code - with a fake vitest and a
 * temp directory, never the real suite.
 *
 * @param {{
 *   repoRoot?: string
 *   snapshotPath?: string
 *   vitestEntry?: string
 *   spawn?: typeof spawnSync
 *   tmpBase?: string
 *   extraArgs?: string[]
 *   log?: (line: string) => void
 *   warn?: (line: string) => void
 * }} [options]
 * @returns {{ exitCode: 0 | 1, result: object }}
 */
export function runReleaseGate({
  repoRoot = defaultRepoRoot,
  snapshotPath = path.join(repoRoot, "docs", "test-baseline-snapshot.json"),
  vitestEntry = path.join(repoRoot, "node_modules", "vitest", "vitest.mjs"),
  spawn = spawnSync,
  tmpBase = os.tmpdir(),
  extraArgs = [],
  log = console.log,
  warn = console.error,
} = {}) {
  // A private, uniquely named directory in the OS temp dir. The raw vitest
  // report - failure messages and stacks - lives here only until it has been
  // read; the sanitized per-case JSON is what stays.
  let workDir = null;
  try {
    workDir = fs.mkdtempSync(path.join(tmpBase, "ipenovel-qa-gate-"));
  } catch (error) {
    warn(`\n[release-gate] could not create a temp directory: ${error.message}`);
  }
  const rawReportPath = workDir === null ? null : path.join(workDir, "vitest-report.json");
  const vitestVersion = readVitestVersion(repoRoot);

  // Run vitest through this repo's own entry with node itself: no shell, no
  // npx resolution, nothing on a command line to quote or inject.
  let exit = { status: null, signal: null, error: null };
  if (workDir === null) {
    exit.error = "no temp directory is available for the JSON report";
  } else if (!fs.existsSync(vitestEntry)) {
    exit.error = `vitest entry not found at ${path.relative(repoRoot, vitestEntry).replace(/\\/g, "/")} - install dependencies first`;
  } else {
    log(`[release-gate] vitest ${vitestVersion} via node ${process.version}, no shell`);
    log("[release-gate] Running the test suite (this may take a while)...");
    // The gate's own reporter flags come last so no extra argument can
    // replace them; anything that still slips past fails closed downstream.
    const result = spawn(
      process.execPath,
      [vitestEntry, "run", ...extraArgs, "--reporter=./scripts/lib/qaReporter.mjs", `--outputFile=${rawReportPath}`],
      { cwd: repoRoot, stdio: "inherit", env: process.env }
    );
    exit = {
      status: result.status ?? null,
      signal: result.signal ?? null,
      error: result.error ? result.error.message : null,
    };
  }

  // Read both inputs. The raw report is removed the moment it has been read,
  // on every path.
  let snapshotText = null;
  try {
    snapshotText = fs.readFileSync(snapshotPath, "utf8");
  } catch {
    snapshotText = null;
  }
  let reportText = null;
  if (rawReportPath !== null && fs.existsSync(rawReportPath)) {
    try {
      reportText = fs.readFileSync(rawReportPath, "utf8");
    } finally {
      fs.rmSync(rawReportPath, { force: true });
    }
  }

  const result = evaluateQaGate({
    snapshotText,
    snapshotLabel: "docs/test-baseline-snapshot.json",
    reportText,
    exit,
    root: repoRoot,
  });
  result.vitestVersion = vitestVersion;

  // The sanitized per-case JSON is persisted on passing AND failing runs. A
  // run whose evidence cannot be written is not allowed to pass.
  if (workDir !== null) {
    try {
      const file = path.join(workDir, "cases.json");
      fs.writeFileSync(file, `${JSON.stringify(buildCasesDocument(result), null, 2)}\n`, { mode: 0o600 });
      result.reportPath = file;
    } catch (error) {
      failResult(result, "PERSIST_FAILED", `Could not write the per-case report: ${error.message}`);
    }
  } else {
    failResult(result, "PERSIST_FAILED", "No temp directory was available for the per-case report.");
  }

  for (const line of formatSummary(result)) log(line);
  (result.ok ? log : warn)(formatVerdict(result));
  return { exitCode: result.ok ? 0 : 1, result };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const invoked = path.resolve(process.argv[1]);
  const self = fileURLToPath(import.meta.url);
  return process.platform === "win32" ? invoked.toLowerCase() === self.toLowerCase() : invoked === self;
})();

if (isMain) {
  // Setting exitCode (not calling process.exit()) lets Node flush the summary
  // on pipes once the event loop is empty; nothing is left pending here.
  if (process.env.DATABASE_URL || process.env.TEST_DATABASE_URL ||
      [".env", ".env.local", ".env.test", ".env.test.local"].some(f => fs.existsSync(path.join(defaultRepoRoot, f)))) {
    console.error("[release-gate] Use a DB-free worktree. Use node scripts/qa-disposable.mjs for disposable databases.");
    process.exitCode = 1;
  } else if (process.argv.length === 2 || process.argv[2] === "--merchant-fixture") {
    await import("./qa-full.mjs");
  } else {
    // A filtered diagnostic run can identify problems, never authorize release.
    const { result } = runReleaseGate({ extraArgs: parseExtraArgs(process.argv) });
    if (result.reportPath && process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, "qa_report=" + result.reportPath + "\n");
    }
    process.exitCode = 1;
  }
}

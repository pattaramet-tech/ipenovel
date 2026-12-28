// Local and hosted verification. Do not reuse artifacts from previous invocations.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { evaluateFull } from "./lib/qaFull.mjs";

import { merchantReview } from "./lib/qaMerchant.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = process.argv[2] === "--merchant-fixture" ? process.argv[3] : undefined;
if (process.argv.length !== 2 && (process.argv.length !== 4 || !fixture ||
    !isAbsolute(fixture) || !fixture.endsWith(".json") || !existsSync(fixture))) {
  throw Error("Expected --merchant-fixture with an absolute path to an approved local JSON file");
}
const hosted = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
  !!process.env.GITHUB_OUTPUT;
if (hosted ? fixture : !fixture)
  throw Error("Local QA requires --merchant-fixture. Never supply merchant data on hosted CI.");
if (process.env.DATABASE_URL || process.env.TEST_DATABASE_URL ||
    process.env.DOCKER_CONTEXT || process.env.DOCKER_HOST ||
    [".env", ".env.local", ".env.test", ".env.test.local", ".env.production", ".env.production.local"].some(f => existsSync(join(root, f)))) {
  throw Error("Requires a clean local test worktree without database or Docker overrides");
}
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|SystemRoot|ComSpec|WINDIR|TEMP|TMP|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramFiles|ProgramData|PATHEXT|OS|NUMBER_OF_PROCESSORS|HOMEDRIVE|HOMEPATH|LANG|LC_ALL)$/i.test(key)
));
const evidence = mkdtempSync(join(tmpdir(), "ipe-qa-full-"));
const snapshotText = readFileSync(join(root, "docs/test-baseline-snapshot.json"), "utf8");
console.log("QA evidence", evidence);
const reports = join(evidence, "reports");
mkdirSync(reports);
if (hosted) appendFileSync(process.env.GITHUB_OUTPUT, "qa_report=" + reports + "\n");
function save(label, value) {
  writeFileSync(join(reports, label + ".json"), JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}
// Build into this run's empty directory. Never reuse stale CSS, credentials
// or a user's browser profile. No real payment images are requested.
const build = spawnSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", join(evidence, "web")], {
  cwd: root, env: { ...env, VITE_PAYMENT_QR_IMAGE_URL: "https://fixtures.invalid/payment.png" },
  encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
});
if (build.error || build.signal || build.status !== 0) throw Error("QA client build failed");
const channel = process.env.PAYOUT_QA_CHANNEL || "";
if (!["", "msedge", "chrome"].includes(channel)) throw Error("Unsupported Chromium channel");
const unitOptions = { ...(fixture ? { MERCHANT_QR_FIXTURE_FILE: fixture } : { IPE_QA_QR_PROJECT: "public" }),
  PAYOUT_VISUAL_QA: "1", PAYOUT_QA_CHANNEL: channel, PAYOUT_QA_ASSETS: join(evidence, "web", "assets") };
function run(label, args, output) {
  const proc = spawnSync(process.execPath, args, {
    cwd: root, env: { ...env, ...(label === "unit" ? unitOptions : {}), NODE_ENV: "test", CI: "true" },
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  });
  const match = proc.stdout?.match(/^QA results: (.+)$/m);
  if (proc.error || proc.signal || ![0, 1].includes(proc.status) || (!output && !match)) {
    throw Error("Runner did not complete: " + label);
  }
  const report = JSON.parse(readFileSync(output ?? match[1].trim(), "utf8"));
  const data = { exit: proc.status, report };
  if (!output) save(label, data);
  if (proc.status !== 0) console.error(label, "runner failed");
  writeFileSync(join(evidence, label + ".json"), JSON.stringify(data), { flag: "wx", mode: 0o600 });
  return data;
}

const unitFile = join(evidence, "unit-cases.json");
const unit = run("unit", ["node_modules/vitest/vitest.mjs", "run", "-c", "vitest.qa-unit.config.ts",
  "--reporter=./scripts/lib/qaReporter.mjs", "--outputFile=" + unitFile], unitFile);
console.log("Unit", unit.report.numPassedTests, "/", unit.report.numTotalTests);
let review;
try {
  review = merchantReview(root, unit, hosted);
  console.log(hosted ? "K SHOP: checked local source-bound review only" : "K SHOP: live local fixture matched");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
for (const engine of ["mysql", "mariadb"]) {
  const projects = {};
  for (const id of ["financial", "legacy", "scratch"]) {
    try {
      projects[id] = run(engine + "-" + id, ["scripts/qa-disposable.mjs", engine, id]);
    } catch {
      console.error(engine, id, "missing results or infrastructure failure");
      process.exitCode = 1;
    }
  }
  try {
    const report = evaluateFull({ root, engine, unit, projects, snapshotText });
    save(engine, report);
    if (!report.ok) {
      console.error("Blocking suites", report.blocking, report.audit.reasons.map(r => r.code));
      for (const c of report.audit.cases.filter(c => c.status !== "passed" || !c.assertions).slice(0, 30))
        console.error(c.file, c.name, c.status, c.assertions);
    }
    console.log(engine, report.ok ? "PASS" : "FAIL", report.passed, "/", report.total,
      "additional integration cases", report.extra);
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(engine, error.message);
    process.exitCode = 1;
  }
}
if (!process.exitCode && review) save(hosted ? "verified-local-review" : "qa-merchant-review", review);

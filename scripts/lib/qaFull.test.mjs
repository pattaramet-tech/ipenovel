import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { evaluateFull, literalPasses } from "./qaFull.mjs";
import { inventory, dbCases, repeated, financial, legacy, scratch } from "./qaProjects.mjs";

const matchday = "server/sportsAutomation/nextMatchday.integration.test.ts";
const matchdayCases = inventory("qaMatchdayCases.json");
const settlement = "server/sportsAutomation/settlementWorker.integration.test.ts";
const pinned = inventory("qaSettlementCases.json");
const recovery = "server/sportsAutomation/startupRecovery.test.ts";
const recoveryCases = inventory("qaStartupRecoveryCases.json");
const recoverySuite = p => p.unit.report.testResults.find(s => s.name === resolve(p.root, recovery));
const schedulerCases = inventory("qaSchedulerCases.json");
const leaseSuite = p => p.unit.report.testResults.find(s => s.name.endsWith("simulationLease.test.ts"));
const storageSuite = p => p.unit.report.testResults.find(s => s.name.endsWith("simulationStorage.test.ts"));
const proxy = "server/_core/proxyWithdrawal.test.ts";
const proxyCases = inventory("qaProxyWithdrawalCases.json");
const proxySuite = p => p.unit.report.testResults.find(s => s.name === resolve(p.root, proxy));
const shutdown = "server/_core/shutdown.integration.test.ts";
const shutdownCases = ["commit", "rollback", "disconnect"].flatMap(mode =>
  ["", " after withdrawal"].map(suffix => "graceful shutdown during SQL " + mode + suffix)
);
const voteStats = "server/sportsAutomation/voteStats.integration.test.ts";
const sports = p => p.projects.financial.report.results.find(s => s.file === settlement).cases;
function input() {
  const root = process.cwd();
  const projects = {};
  const testCases = n => Array.from({length: n}, (_, i) => ({ name: "case " + i, status: "passed", assertions: 1 }));
  for (const [project, inventory] of Object.entries({ financial, legacy, scratch })) {
    const results = Object.entries(inventory).map(([file, n]) => ({
      file, status: "passed", setupFailed: false, cases: file === settlement ? testCases(n).map((t, i) => ({ ...t, name: pinned[i] })) :
        file === shutdown ? testCases(n).map((t, i) => ({ ...t, name: shutdownCases[i] })) :
        file === matchday ? testCases(n).map((t, i) => ({ ...t, name: matchdayCases[i] })) : testCases(n),
    }));
    projects[project] = { exit: 0, report: {
      project, engine: "mysql", results, success: true, unhandled: 0,
      total: results.reduce((a, s) => a + s.cases.length, 0),
    }};
  }
  const suite = (file, n) => ({
    name: resolve(root, file), status: "passed", qaSuiteError: false,
    assertionResults: testCases(n).map(t => ({ fullName: t.name, status: t.status, meta: { qaAssertions: t.assertions } })),
  });
  const tests = repeated.map(f => suite(f, financial[f]));
  const n = 647 - dbCases.length - repeated.length;
  const required = 8637 - Object.values({ ...financial, ...legacy, ...scratch }).reduce((a,b) => a+b,0) + 148 + matchdayCases.length + pinned.length + financial[voteStats] + shutdownCases.length;
  for (let i = 0; i < n; i++) tests.push(suite("server/u" + i + ".test.ts", i ? 1 : required - n + 1));
  const worker = suite(recovery, recoveryCases.length);
  worker.assertionResults.forEach((t, i) => { t.fullName = recoveryCases[i]; });
  const withdrawal = suite(proxy, proxyCases.length);
  withdrawal.assertionResults.forEach((t, i) => { t.fullName = proxyCases[i]; });
  tests.push(worker, withdrawal);
  for (const [file, cases] of Object.entries(schedulerCases)) {
    const scheduler = suite(file, cases.length);
    scheduler.assertionResults.forEach((t, i) => { t.fullName = cases[i]; });
    tests.push(scheduler);
  }
  const total = tests.reduce((a,t) => a + t.assertionResults.length, 0);
  const unit = { exit: 0, report: {
    testResults: tests, numTotalTests: total, numPassedTests: total,
    numFailedTests: 0, numPendingTests: 0, qaUnhandled: 0, success: true,
  }};
  const snapshotText = JSON.stringify({ meta: { minimumExpectedTotalTests: 8637, minimumExpectedFileCount: 647 },
    failures: [{file:"server/u0.test.ts", name:"case 0", category:"DB_FIXTURE_MISSING"}] });
  return { root, engine: "mysql", projects, unit, snapshotText, readSource: () => "" };
}

test("count the 651 files with all original and added cases exactly once and keep integration separate", () => {
  const r = evaluateFull(input());
  assert.deepEqual([r.ok, r.total, r.files, r.extra], [true, 8658, 651, 229]);
  assert.deepEqual(r.recovery, { passed: 11, required: 11 });
});
for (const [name, mutate] of [
  ["missing lease suite with unchanged totals", p => { leaseSuite(p).name = resolve(p.root, "server/renamed.test.ts"); }],
  ["replaced storage case", p => { storageSuite(p).assertionResults[0].fullName = "unrelated"; }],
  ["duplicate lease title", p => { const rows = leaseSuite(p).assertionResults; rows[1].fullName = rows[0].fullName; }],
  ["missing proxy suite with unchanged totals", p => { proxySuite(p).name = resolve(p.root, "server/other.test.ts"); }],
  ["replaced withdrawal case", p => { proxySuite(p).assertionResults[0].fullName = "other"; }],
  ["duplicate withdrawal case", p => { const rows = proxySuite(p).assertionResults; rows[1].fullName = rows[0].fullName; }],
  ["replaced withdrawal SQL case", p => { p.projects.financial.report.results.find(s => s.file === shutdown).cases.at(-1).name = "other"; }],
  ["missing recovery suite with unchanged totals", p => { recoverySuite(p).name = resolve(p.root, "server/other.test.ts"); }],
  ["replaced recovery case", p => { recoverySuite(p).assertionResults[0].fullName = "unrelated"; }],
  ["duplicate recovery case", p => { const rows = recoverySuite(p).assertionResults; rows[1].fullName = rows[0].fullName; }],
  ["replaced cross-season league", p => p.projects.financial.report.results.find(s => s.file === matchday).cases.at(-1).name = "unrelated"],
  ["replaced settlement scenario", p => sports(p)[0].name = "unrelated"],
  ["duplicate settlement title", p => sports(p)[1].name = sports(p)[0].name],
  ["replaced shutdown case", p => p.projects.financial.report.results.find(s => s.file === shutdown).cases[0].name = "other"],
  ["missing engine result", p => delete p.projects.legacy],
  ["wrong engine", p => p.projects.scratch.report.engine = "mariadb"],
  ["missing vote stats suite", p => { const db = p.projects.financial.report; db.results = db.results.filter(s => s.file !== voteStats); db.total -= financial[voteStats]; }],
  ["truncated result", p => p.projects.financial.report.results.pop()],
  ["duplicate file", p => p.projects.legacy.report.results.push(p.projects.legacy.report.results[0])],
  ["mismatched repeated title", p => p.unit.report.testResults[0].assertionResults[0].fullName = "new"],
]) test(name, () => { const p = input(); mutate(p); assert.throws(() => evaluateFull(p)); });
for (const [name, mutate] of [
  ["skipped lease case", p => { leaseSuite(p).assertionResults[0].status = "skipped"; }],
  ["storage case without assertions", p => { storageSuite(p).assertionResults[0].meta.qaAssertions = 0; }],
  ["skipped withdrawal case", p => { proxySuite(p).assertionResults[0].status = "skipped"; }],
  ["withdrawal with no assertions", p => { proxySuite(p).assertionResults[0].meta.qaAssertions = 0; }],
  ["skipped withdrawal SQL case", p => { p.projects.financial.report.results.find(s => s.file === shutdown).cases.at(-1).status = "skipped"; }],
  ["skipped recovery case", p => { recoverySuite(p).assertionResults[0].status = "skipped"; }],
  ["assertion-free recovery case", p => { recoverySuite(p).assertionResults[0].meta.qaAssertions = 0; }],
  ["skipped shutdown case", p => p.projects.financial.report.results.find(s => s.file === shutdown).cases[1].status = "skipped"],
  ["skipped vote stats", p => p.projects.financial.report.results.find(s => s.file === voteStats).cases[0].status = "skipped"],
  ["skipped child process case", p => sports(p).at(-1).status = "skipped"],
  ["settlement case without assertions", p => sports(p)[0].assertions = 0],
  ["masked unhandled error", p => p.projects.legacy.report.unhandled++],
  ["literal equality hiding a false pass", p => p.readSource = f => f.endsWith("u0.test.ts") ? "expect(true).toBe(true)" : ""],
  ["unit zero assertions", p => p.unit.report.testResults[0].assertionResults[0].meta.qaAssertions = 0],
  ["masked skip with successful unit exit", p => p.unit.report.testResults[0].assertionResults[0].status = "pending"],
  ["unit hook failure", p => p.unit.report.testResults[0].qaSuiteError = true],
  ["zero assertions", p => p.projects.scratch.report.results[0].cases[0].assertions = 0],
  ["failed SQL process", p => p.projects.financial.exit = 1],
  ["missing unit metadata", p => delete p.unit.report.testResults[0].assertionResults[0].meta],
  ["skipped integration test", p => p.projects.financial.report.results.find(s => s.file.endsWith(".integration.test.ts")).cases[0].status = "pending"],
  ["setup error", p => p.projects.scratch.report.results[0].setupFailed = true],
]) test(name, () => { const p = input(); mutate(p); assert.equal(evaluateFull(p).ok, false); });

test("ignore examples and real comparisons but detect standalone literal assertions", () => {
  const src = [
    "// expect(true).toBe(true);", "'expect(true).toBe(true)'", "expect(isValid).toBe(true);",
    "expect(false).toEqual(false);", "expect(1).toStrictEqual(1);", "expect(true, 'guard').toBe(true);",
  ].join("\n");
  assert.deepEqual(literalPasses("demo.test.ts", src), [4, 5, 6]);
});

import { resolve, relative } from "node:path";
import { evaluateQaGate, buildCasesDocument } from "./qaGate.mjs";
import { inventory, dbCases, financial, legacy, repeated, scratch } from "./qaProjects.mjs";

import { readFileSync } from "node:fs";
import ts from "typescript";

// Runtime assertion counts cannot distinguish expect(true).toBe(true) from
// real checks. Inspect executable calls, excluding comments and string samples.
export function literalPasses(file, source) {
  const hits = [];
  if (!/expect\s*\(\s*(?:true|false|\d|["'`])/.test(source)) return hits;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  function inspect(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ["toBe", "toEqual", "toStrictEqual"].includes(node.expression.name.text)) {
      const call = node.expression.expression;
      if (ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === "expect") {
        const actual = call.arguments[0], expected = node.arguments[0];
        if (actual && expected && (ts.isLiteralExpression(actual) ||
            actual.kind === ts.SyntaxKind.TrueKeyword || actual.kind === ts.SyntaxKind.FalseKeyword)
            && actual.kind === expected.kind && actual.getText() === expected.getText()) {
          hits.push(tree.getLineAndCharacterOfPosition(node.getStart()).line + 1);
        }
      }
    }
    ts.forEachChild(node, inspect);
  }
  inspect(tree);
  return hits;
}

const matchday = "server/sportsAutomation/nextMatchday.integration.test.ts";
const matchdayCases = inventory("qaMatchdayCases.json");
const settlement = "server/sportsAutomation/settlementWorker.integration.test.ts";
const pinned = inventory("qaSettlementCases.json");
if (financial[matchday] !== matchdayCases.length || matchdayCases.length < 12 ||
    new Set(matchdayCases).size !== matchdayCases.length ||
    matchdayCases.some(name => typeof name !== "string" || !name.trim()) || pinned.length < 62 || new Set(pinned).size !== pinned.length ||
    pinned.some(name => typeof name !== "string" || !name.trim()) ||
    !Object.hasOwn(financial, settlement) || financial[settlement] < pinned.length) {
  throw Error("Missing or inconsistent settlement inventory");
}

const recovery = "server/sportsAutomation/startupRecovery.test.ts";
const recoveryCases = inventory("qaStartupRecoveryCases.json");
if (!Array.isArray(recoveryCases) || recoveryCases.length < 11 ||
    new Set(recoveryCases).size !== recoveryCases.length ||
    recoveryCases.some(name => typeof name !== "string" || !name.trim()))
  throw Error("Missing or inconsistent worker recovery inventory");

const schedulerCases = inventory("qaSchedulerCases.json");
for (const [file, minimum] of [["simulationLease", 4], ["simulationStorage", 1]]) {
  const cases = schedulerCases["server/sportsAutomation/" + file + ".test.ts"];
  if (!Array.isArray(cases) || cases.length < minimum || new Set(cases).size !== cases.length ||
      cases.some(name => typeof name !== "string" || !name.trim()))
    throw Error("Missing or inconsistent scheduler inventory");
}
const schedulerCount = Object.values(schedulerCases).flat().length;

const proxy = "server/_core/proxyWithdrawal.test.ts";
const proxyCases = inventory("qaProxyWithdrawalCases.json");
if (!Array.isArray(proxyCases) || proxyCases.length < 5 ||
    new Set(proxyCases).size !== proxyCases.length ||
    proxyCases.some(name => typeof name !== "string" || !name.trim()))
  throw Error("Missing or inconsistent proxy withdrawal inventory");

const shutdown = "server/_core/shutdown.integration.test.ts";
const shutdownCases = ["commit", "rollback", "disconnect"].flatMap(mode =>
  ["", " after withdrawal"].map(suffix => "graceful shutdown during SQL " + mode + suffix)
);
if (financial[shutdown] !== shutdownCases.length) throw Error("Missing shutdown inventory");
const voteStats = "server/sportsAutomation/voteStats.integration.test.ts";
if (!Number.isSafeInteger(financial[voteStats]) || financial[voteStats] < 1) throw Error("Missing vote stats inventory");
const plans = { financial, legacy, scratch };
const pathOf = (root, name) => relative(root, name).replaceAll("\\", "/");
const names = suite => suite.assertionResults.map(t => t.fullName).sort();
const fail = message => { throw new Error(message); };

// Preserve all occurrences of duplicate titles. An engine is never allowed to
// supply missing cases for another engine, or to replace DB-free evidence.
export function evaluateFull({ root, engine, unit, projects, snapshotText, readSource = f => readFileSync(f, "utf8") }) {
  if (!["mysql", "mariadb"].includes(engine)) fail("Unknown engine");
  const report = structuredClone(unit.report);
  const blocking = [];
  const files = new Map();
  let extra = 0;
  if (!Array.isArray(report.testResults) || !report.testResults.length) fail("No unit results");
  for (const suite of report.testResults) {
    const file = pathOf(root, suite.name);
    if (dbCases.includes(file) || files.has(file)) fail("Unit overlap: " + file);
    if (suite.qaSuiteError !== false || suite.status !== "passed" || !suite.assertionResults?.length ||
        suite.assertionResults.some(t => t.status !== "passed" || !Number.isSafeInteger(t.meta?.qaAssertions) ||
          t.meta.qaAssertions < 1)) blocking.push(file);
    files.set(file, suite);
  }
  // Require the actual DB-free suite before SQL results can contribute.
  // Extra tests cannot substitute for any pinned startup or drain scenario.
  for (const [file, expected] of Object.entries(schedulerCases)) {
    const suite = files.get(file);
    if (!suite) fail("Missing scheduler suite: " + file);
    const actual = new Set(names(suite));
    if (actual.size !== suite.assertionResults.length || expected.some(name => !actual.has(name)))
      fail("Missing or duplicate scheduler case: " + file);
  }
  const proxySuite = files.get(proxy);
  if (!proxySuite) fail("Missing proxy withdrawal suite");
  const actualProxy = new Set(names(proxySuite));
  if (actualProxy.size !== proxySuite.assertionResults.length ||
      proxyCases.some(name => !actualProxy.has(name)))
    fail("Missing or duplicate proxy withdrawal case");
  const recoverySuite = files.get(recovery);
  if (!recoverySuite) fail("Missing worker recovery suite");
  const actualRecovery = new Set(names(recoverySuite));
  if (actualRecovery.size !== recoverySuite.assertionResults.length ||
      recoveryCases.some(name => !actualRecovery.has(name)))
    fail("Missing or duplicate worker recovery case");
  const recoveryPassed = recoverySuite.assertionResults.filter(t =>
    recoveryCases.includes(t.fullName) && t.status === "passed" &&
    Number.isSafeInteger(t.meta?.qaAssertions) && t.meta.qaAssertions > 0
  ).length;
  if (unit.exit !== 0 || report.success !== true || report.qaUnhandled !== 0) blocking.push("unit");
  for (const [id, plan] of Object.entries(plans)) {
    const { report: db, exit } = projects[id] ?? {};
    if (db?.project !== id || db.engine !== engine || !Array.isArray(db.results)) fail("Wrong/missing project: " + id);
    if (exit !== 0 || db.success !== true || db.unhandled !== 0) blocking.push(id);
    const seen = new Set();
    let count = 0;
    for (const s of db.results) {
      if (!Object.hasOwn(plan, s.file) || seen.has(s.file) || s.cases.length < plan[s.file]) fail("Inventory drift: " + s.file);
      if (s.file === matchday) {
        const actual = new Set(s.cases.map(t => t.name));
        if (actual.size !== s.cases.length || matchdayCases.some(name => !actual.has(name)))
          fail("Missing or duplicate matchday case: " + engine);
      }
      if (s.file === shutdown) {
        const actual = new Set(s.cases.map(t => t.name));
        if (actual.size !== s.cases.length || shutdownCases.some(name => !actual.has(name)))
          fail("Missing or duplicate shutdown case: " + engine);
      }
      if (s.file === settlement) {
        // Totals alone allow an unrelated test to replace a required scenario.
        const actual = new Set(s.cases.map(t => t.name));
        if (actual.size !== s.cases.length || pinned.some(name => !actual.has(name)))
          fail("Missing or duplicate settlement case: " + engine);
      }
      seen.add(s.file);
      count += s.cases.length;
      if (s.status !== "passed" || s.setupFailed !== false ||
          s.cases.some(t => t.status !== "passed" || !Number.isSafeInteger(t.assertions) || t.assertions < 1)) {
        blocking.push(s.file);
      }
      const suite = {
        name: resolve(root, s.file), status: s.status, qaSuiteError: s.setupFailed,
        assertionResults: s.cases.map(t => ({
          fullName: t.name, status: t.status, meta: { qaAssertions: t.assertions },
        })),
      };
      if (repeated.includes(s.file)) {
        const original = files.get(s.file);
        if (!original || JSON.stringify(names(original)) !== JSON.stringify(names(suite))) fail("Repeat mismatch: " + s.file);
        continue;
      }
      if (s.file.endsWith(".integration.test.ts")) {
        // These must pass, but may never inflate the original 8611-case floor.
        extra += s.cases.length;
        continue;
      }
      if (files.has(s.file)) fail("Double counted: " + s.file);
      files.set(s.file, suite);
      report.testResults.push(suite);
      for (const t of s.cases) {
        report.numTotalTests++;
        if (t.status === "passed") report.numPassedTests++;
        else if (t.status === "failed") report.numFailedTests++;
        else report.numPendingTests++;
      }
      if (suite.status !== "passed") report.success = false;
    }
    if (count !== db.total || seen.size !== Object.keys(plan).length) fail("Incomplete project: " + id);
  }
  const literalChecks = [];
  for (const file of new Set([...files.keys(), ...Object.keys(financial)])) {
    if (!/^(server|client\/src)\/[\w./-]+\.test\.tsx?$/.test(file) || file.includes("..")) fail("Unexpected test path: " + file);
    if (file.includes("/.env")) fail("Unexpected test path");
    const lines = literalPasses(file, readSource(resolve(root, file)));
    if (lines.length) {
      blocking.push(file);
      literalChecks.push({ file, lines });
    }
  }
  const result = evaluateQaGate({
    snapshotText, root, reportText: JSON.stringify(report),
    exit: { status: report.success ? 0 : 1, signal: null, error: null },
  });
  if (report.numTotalTests < 8637 + recoveryCases.length + proxyCases.length + schedulerCount || files.size < 651 || extra < 148 + matchdayCases.length + pinned.length + financial[voteStats] + shutdownCases.length) blocking.push("inventory floor");
  if (report.numPassedTests !== report.numTotalTests || report.numFailedTests || report.numPendingTests || report.numTodoTests) blocking.push("non-passing cases");
  if (result.ok && !blocking.length) {
    console.log(engine, "shared worker recovery cases", recoveryPassed, "/", recoveryCases.length);
    console.log(engine, "proxy withdrawal cases", proxyCases.length, "SQL drain cases", shutdownCases.length);
  }
  return { engine, recovery: { passed: recoveryPassed, required: recoveryCases.length },
    ok: result.ok && blocking.length === 0, blocking, literalChecks, extra, files: files.size,
    total: report.numTotalTests, passed: report.numPassedTests, failed: report.numFailedTests,
    pending: report.numPendingTests, audit: buildCasesDocument(result) };
}

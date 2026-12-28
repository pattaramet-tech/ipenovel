import { test } from "node:test";
import { evaluateQaGate, failResult } from "./qaGate.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("promotion keeps candidate setup files isolated from the control plane", () => {
  const workflow = readFileSync(join(root, ".github/workflows/production-promotion.yml"), "utf8");
  const checkout = workflow.indexOf("path: qualification/candidate");
  const guard = workflow.indexOf("test ! -e qualification && test ! -L qualification");
  assert.ok(guard >= 0 && guard < checkout);
  assert.match(workflow, /ref: \$\{\{ inputs\.candidate_sha \}\}\s+path: qualification\/candidate\s+fetch-depth: 0/);
  assert.ok(workflow.includes('test "$(git -C qualification/candidate rev-parse HEAD)" = "$PRODUCTION_CANDIDATE_SHA"'));
  assert.match(workflow, /cache-dependency-path: qualification\/candidate\/pnpm-lock\.yaml/);
  const dirs = Array.from(workflow.matchAll(/working-directory:\s*(\S+)/g), m => m[1]);
  assert.deepEqual(dirs, Array(5).fill("qualification/candidate"));
});

test("disposable runner refuses external targets before Docker or migration", () => {
  for (const key of ["TEST_DATABASE_URL", "DATABASE_URL", "DOCKER_HOST", "DOCKER_CONTEXT"]) {
    const result = spawnSync(process.execPath, ["scripts/qa-disposable.mjs", "mysql"], {
      cwd: root, encoding: "utf8", env: { ...process.env, [key]: "qa-invalid-target" },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Refusing external/);
    assert.doesNotMatch(result.stderr, /qa-invalid-target/);
  }
});

test("Vitest exposes silent returns and nested suite errors, even with a failing sibling", () => {
  // Keep the scratch suite under node_modules, outside the normal test globs.
  const dir = mkdtempSync(join(root, "node_modules", "qa-probe-"));
  try {
    const report = join(dir, "result.json");
    writeFileSync(join(dir, "vitest.config.ts"), `
      import { defineConfig } from 'vitest/config';
      export default defineConfig({ test: { include: ['probe.test.ts'], exclude: [],
        setupFiles: ['../../vitest.setup.qa.ts'] } });
    `);
    writeFileSync(join(dir, "probe.test.ts"), `
      import { it, describe, expect, beforeAll } from 'vitest';
      it("real", () => { expect(2).toBe(2) });
      it("empty", () => { return });
      it("local", ({expect}) => { expect(true).toBe(true) });
      it("sibling", () => { throw Error("private-failure-marker") });
      describe("broken", () => {
        beforeAll(() => { throw Error("private-hook-marker") });
        it("never reached", () => expect(1).toBe(1));
      });
    `);
    const r = spawnSync(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"),
      "run", "--reporter=" + join(root, "scripts/lib/qaReporter.mjs"), "--outputFile=" + report],
      { cwd: dir, encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 1, r.error?.message);
    const json = readFileSync(report, "utf8");
    assert.doesNotMatch(json, /private-(hook|failure)-marker/);
    const [suite] = JSON.parse(json).testResults;
    assert.equal(suite.qaSuiteError, true);
    assert.deepEqual(suite.assertionResults.map(t => [t.status, t.meta.qaAssertions]), [
      ["passed", 1], ["passed", 0], ["passed", 1], ["failed", 0], ["skipped", undefined],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate rejects a broken hook alongside a known failed test and retains duplicate passes", () => {
  const source = { file: "server/example.test.ts", name: "already known" };
  const report = {
    numTotalTests: 4, numFailedTests: 1, numPassedTests: 2, numPendingTests: 1, success: false,
    qaUnhandled: 0,
    testResults: [{
      name: source.file, status: "failed", qaSuiteError: true,
      assertionResults: [
        { fullName: source.name, status: "failed" },
        { fullName: "did not run", status: "skipped" },
        ...[1, 2].map(n => ({ fullName: "repeated", status: "passed", meta: { qaAssertions: n } })),
      ],
    }],
  };
  const evaluate = () => evaluateQaGate({
    reportText: JSON.stringify(report),
    snapshotText: JSON.stringify({ failures: [source] }),
    exit: { status: 1, signal: null },
    root,
  });
  const decision = evaluate();
  assert.deepEqual(decision.reasons.map(r => r.code), ["SETUP_FAILURE"]);
  assert.equal(decision.cases.length, 4);
  assert.equal(decision.cases[3].occurrence, 2);
  report.testResults[0].qaSuiteError = false;
  assert.equal(evaluate().ok, true);
  report.qaUnhandled = 1;
  assert.equal(evaluate().ok, false);
  report.qaUnhandled = 0;
  report.numPendingTests = 0;
  assert.equal(evaluate().ok, false);
  report.testResults[0].assertionResults[1] = { fullName: source.name, status: "failed" };
  report.numFailedTests = 2;
  assert.ok(evaluate().reasons.some(r => r.code === "DUPLICATE_TEST"));
});

test("a persistence failure always records a finite count", () => {
  const result = { reasons: [], ok: true };
  failResult(result, "PERSIST_FAILED", "disk unavailable");
  assert.equal(result.ok, false);
  assert.equal(result.reasons[0].count, 1);
});

test("CI receives the private report path on a rejected partial run", () => {
  const scratch = mkdtempSync(join(root, "node_modules", "qa-output-"));
  const output = join(scratch, "step-output");
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(PATH|SystemRoot|ComSpec|WINDIR|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|PATHEXT|OS)$/i.test(k)));
    const result = spawnSync(process.execPath, ["scripts/release-gate-check.mjs",
      "server/productionPromotionGate.static.test.ts"], {
      cwd: root, timeout: 60000, encoding: "utf8",
      env: { ...env, TMP: scratch, TEMP: scratch, TMPDIR: scratch, NODE_ENV: "test",
        CI: "true", GITHUB_ACTIONS: "true", GITHUB_OUTPUT: output },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TEST_COUNT_FLOOR/);
    const line = readFileSync(output, "utf8").trim();
    assert.match(line, /^qa_report=[^\r\n]+cases\.json$/);
    const file = line.slice("qa_report=".length);
    assert.ok(file.startsWith(scratch));
    const report = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(report.ok, false);
    assert.ok(report.cases.length >= 8);
    assert.ok(report.cases.every(row => row.status === "passed" && row.assertions > 0));
    const workflow = readFileSync(join(root, ".github/workflows/production-promotion.yml"), "utf8");
    assert.match(workflow, /id: release_gate\s+working-directory: qualification\/candidate\s+run: pnpm test:gate/);
    assert.match(workflow, /always\(\) && steps\.release_gate\.outputs\.qa_report != ''/);
    assert.match(workflow, /path: \$\{\{ steps\.release_gate\.outputs\.qa_report \}\}/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

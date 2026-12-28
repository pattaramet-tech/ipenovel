// IPE-QA-01B - regression tests for the release gate: the pure evaluator in
// scripts/lib/qaGate.mjs and its wiring in scripts/release-gate-check.mjs.
//
// Offline and side-effect free: node --test scripts/lib/qaGate.test.mjs.
// No vitest run, no shell, no database. The evaluator is driven with
// hand-built vitest JSON reports; the script's wiring is driven with a fake
// spawn and a throw-away temp directory that is removed afterwards.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { parseExtraArgs, runReleaseGate } from "../release-gate-check.mjs";
import {
  buildCasesDocument,
  classifyStatus,
  evaluateQaGate,
  failResult,
  formatSummary,
  formatVerdict,
  parseBaselineSnapshot,
  parseVitestReport,
  toRelativeFile,
} from "./qaGate.mjs";

const exitCodeAtImport = process.exitCode;

// A virtual repo root: never created, only used to build absolute report paths.
const ROOT = path.join(os.tmpdir(), "qa-gate-virtual-repo");
const DEBT_FILE = "server/debt.test.ts";
const DEBT = "suite should delete coupon";
const DEBT_ENTRY = [DEBT_FILE, DEBT, "DB_FIXTURE_MISSING"];
const SECRET = "SECRET_FAILURE_MESSAGE password=hunter2";

const CASE_KEYS = ["assertions", "file", "name", "reason", "status", "summary"];

/** One vitest JSON assertion result. A passed test carries a healthy qaAssertions unless `meta` says otherwise. */
function test(name, status = "passed", meta = status === "passed" ? { qaAssertions: 1 } : undefined) {
  return { ancestorTitles: [], fullName: name, status, title: name, duration: 1, failureMessages: [], ...(meta === undefined ? {} : { meta }) };
}

/** A raw assertion result with full control: failure messages, odd meta, missing fields. */
function raw(extra) {
  return { ancestorTitles: [], fullName: "raw", status: "passed", title: "raw", duration: 1, failureMessages: [], ...extra };
}

/** One vitest JSON test file. Its status follows its tests unless `overrides` says otherwise. */
function file(name, tests, overrides = {}, root = ROOT) {
  const assertionResults = tests.map((t) => (typeof t === "string" ? test(t) : t));
  const failed = assertionResults.some((t) => t.status === "failed");
  return {
    name: path.join(root, name),
    status: failed ? "failed" : "passed",
    assertionResults,
    message: "",
    startTime: 1,
    endTime: 2,
    summary: "",
    ...overrides,
  };
}

/** A vitest JSON report whose header agrees with its files, unless `overrides` breaks it on purpose. */
function report(files, overrides = {}) {
  const tests = files.flatMap((f) => f.assertionResults);
  const of = (status) => tests.filter((t) => t.status === status).length;
  const failedFiles = files.filter((f) => f.status === "failed").length;
  return {
    numTotalTestSuites: files.length,
    numPassedTestSuites: files.length - failedFiles,
    numFailedTestSuites: failedFiles,
    numPendingTestSuites: 0,
    numTotalTests: tests.length,
    numPassedTests: of("passed"),
    numFailedTests: of("failed"),
    numPendingTests: of("pending") + of("skipped"),
    numTodoTests: of("todo"),
    startTime: 1,
    success: of("failed") === 0 && failedFiles === 0,
    testResults: files,
    ...overrides,
  };
}

/** The baseline snapshot. The default floors (1 test, 1 file) never interfere with the cases under test. */
function snapshot(entries, meta = { minimumExpectedTotalTests: 1, minimumExpectedFileCount: 1 }) {
  return { meta, failures: entries.map(([file, name, category]) => ({ file, name, category })) };
}

/** A run with one known failure still failing, one honest pass and one skip. */
function healthy() {
  return {
    files: [
      file(DEBT_FILE, [raw({ fullName: DEBT, status: "failed", failureMessages: ["Error: Database not available"] })]),
      file("server/ok.test.ts", [test("ok works"), test("ok skipped", "pending")]),
    ],
    baseline: snapshot([DEBT_ENTRY]),
  };
}

/** Evaluates a run. `exit` defaults to the exit code vitest would really return for this report. */
function run({ files = [], reportOverrides, baseline, reportText, snapshotText, exit, root = ROOT }) {
  const failures = files.some((f) => f.assertionResults.some((t) => t.status === "failed") || f.status === "failed");
  return evaluateQaGate({
    snapshotText: snapshotText !== undefined ? snapshotText : JSON.stringify(baseline),
    reportText: reportText !== undefined ? reportText : JSON.stringify(report(files, reportOverrides)),
    exit: exit !== undefined ? exit : { status: failures ? 1 : 0, signal: null, error: null },
    root,
    now: new Date(0),
  });
}

const codes = (result) => result.reasons.map((r) => r.code);

/** Every string anywhere inside a value, so a leak check sees decoded text rather than JSON escapes. */
function strings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => strings(v, out));
  return out;
}

describe("classifyStatus", () => {
  it("maps every word vitest may emit and rejects the rest", () => {
    assert.equal(classifyStatus("passed"), "passed");
    assert.equal(classifyStatus("pass"), "passed");
    assert.equal(classifyStatus("failed"), "failed");
    assert.equal(classifyStatus("fail"), "failed");
    for (const word of ["skipped", "skip", "pending", "todo"]) assert.equal(classifyStatus(word), "skipped");
    for (const word of ["run", "queued", "disabled", "PASSED!", "", undefined, null, 1]) {
      assert.equal(classifyStatus(word), "unknown", String(word));
    }
  });
});

describe("toRelativeFile", () => {
  it("makes vitest's absolute path repo-relative, whatever the separator or drive-letter case", () => {
    assert.equal(toRelativeFile(path.join(ROOT, "server", "tests", "a.test.ts"), ROOT), "server/tests/a.test.ts");
    assert.equal(toRelativeFile("C:\\work\\repo\\server\\a.test.ts", "C:/work/repo"), "server/a.test.ts");
    assert.equal(toRelativeFile("c:/WORK/repo/server/a.test.ts", "C:\\work\\repo\\"), "server/a.test.ts");
    assert.equal(toRelativeFile("/repo/client/src/a.test.ts", "/repo"), "client/src/a.test.ts");
  });

  it("keeps the baseline's own convention without a root: everything after the first /server/", () => {
    assert.equal(toRelativeFile("C:\\x\\repo\\server\\tests\\a.test.ts"), "server/tests/a.test.ts");
    assert.equal(toRelativeFile("/home/u/repo/server/a.test.ts"), "server/a.test.ts");
  });

  it("never returns an absolute path", () => {
    assert.equal(toRelativeFile("C:\\x\\client\\src\\a.test.ts"), "client/src/a.test.ts");
    assert.equal(toRelativeFile("server/already/relative.test.ts"), "server/already/relative.test.ts");
    assert.equal(toRelativeFile("/opt/elsewhere/deep/nested/odd.test.ts"), "nested/odd.test.ts");
  });
});

describe("parseBaselineSnapshot", () => {
  it("reads the { meta, failures } format with its floors", () => {
    const parsed = parseBaselineSnapshot(
      JSON.stringify(snapshot([DEBT_ENTRY], { minimumExpectedTotalTests: 1379, minimumExpectedFileCount: 87 }))
    );
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.floors, { minimumExpectedTotalTests: 1379, minimumExpectedFileCount: 87 });
    assert.deepEqual([...parsed.keys], [`${DEBT_FILE}::${DEBT}`]);
    assert.equal(parsed.failures[0].category, "DB_FIXTURE_MISSING");
  });

  it("stays backward-compatible with the older bare-array format (no floors)", () => {
    const parsed = parseBaselineSnapshot(JSON.stringify([{ file: DEBT_FILE, name: DEBT }]));
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.floors, { minimumExpectedTotalTests: null, minimumExpectedFileCount: null });
  });

  it("fails closed on a malformed snapshot", () => {
    const bad = [
      "{",
      "null",
      "{}",
      '{"failures": 3}',
      '{"failures": [{"file": "a"}]}',
      '{"failures": [{"file": "a", "name": ""}]}',
      '{"failures": [{"file": "a", "name": "n"}, {"file": "a", "name": "n"}]}',
      '{"failures": [], "meta": {"minimumExpectedTotalTests": "many"}}',
    ];
    for (const text of bad) {
      const parsed = parseBaselineSnapshot(text);
      assert.equal(parsed.ok, false, text);
      assert.equal(parsed.reason, "BASELINE_MALFORMED", text);
      assert.ok(parsed.detail, text);
    }
  });
});

describe("parseVitestReport", () => {
  it("keeps only file, name, status and qaAssertions - never a message, stack or other meta", () => {
    const parsed = parseVitestReport(
      JSON.stringify(
        report([
          file(DEBT_FILE, [raw({ fullName: DEBT, status: "failed", failureMessages: [SECRET], meta: { token: "SECRET_TOKEN" } })]),
          file("server/ok.test.ts", [raw({ fullName: "ok", meta: { qaAssertions: 3, note: SECRET } })]),
        ])
      ),
      ROOT
    );
    assert.equal(parsed.ok, true);
    assert.deepEqual(
      parsed.cases.map((c) => [c.file, c.name, c.kind, c.assertions]),
      [
        ["server/debt.test.ts", DEBT, "failed", null],
        ["server/ok.test.ts", "ok", "passed", 3],
      ]
    );
    assert.ok(!strings(parsed).some((s) => s.includes("SECRET")));
  });

  it("fails closed on a report that is not vitest's JSON shape", () => {
    const bad = ["", "   ", "{", "[]", '{"testResults": {}}', JSON.stringify({ numTotalTests: 1 }), JSON.stringify(report([file(DEBT_FILE, [test(DEBT)])], { numFailedTests: "1" }))];
    for (const text of bad) {
      const parsed = parseVitestReport(text, ROOT);
      assert.equal(parsed.ok, false, text);
      assert.equal(parsed.reason, "REPORT_MALFORMED", text);
    }
  });

  it("fails closed on a file entry without assertionResults or with a nameless result", () => {
    const name = path.join(ROOT, "server/a.test.ts");
    const noResults = { numTotalTests: 0, numPassedTests: 0, numFailedTests: 0, testResults: [{ name, status: "failed" }] };
    assert.equal(parseVitestReport(JSON.stringify(noResults), ROOT).ok, false);
    const nameless = {
      numTotalTests: 1,
      numPassedTests: 1,
      numFailedTests: 0,
      testResults: [{ name, status: "passed", assertionResults: [{ status: "passed" }] }],
    };
    assert.equal(parseVitestReport(JSON.stringify(nameless), ROOT).ok, false);
  });
});

describe("evaluateQaGate - preserved guards", () => {
  it("passes when only the known baseline failures fail and vitest exits 1", () => {
    const r = run(healthy());
    assert.equal(r.ok, true);
    assert.deepEqual(codes(r), []);
    assert.deepEqual(r.counts, { files: 2, tests: 3, passed: 1, failed: 1, skipped: 1, unknown: 0 });
    assert.equal(r.baseline.stillFailing, 1);
    assert.equal(r.baseline.byCategory.DB_FIXTURE_MISSING, 1);
    assert.equal(r.cases[0].reason, "KNOWN_BASELINE_FAILURE");
  });

  it("accepts the short pass/fail spelling vitest uses internally", () => {
    const r = run({
      baseline: snapshot([DEBT_ENTRY]),
      exit: { status: 1, signal: null, error: null },
      reportText: JSON.stringify({
        numTotalTests: 2,
        numPassedTests: 1,
        numFailedTests: 1,
        success: false,
        testResults: [
          file(DEBT_FILE, [raw({ fullName: DEBT, status: "fail" })], { status: "fail" }),
          file("server/ok.test.ts", [raw({ fullName: "ok", status: "pass", meta: { qaAssertions: 1 } })], { status: "pass" }),
        ],
      }),
    });
    assert.equal(r.ok, true);
  });

  it("passes a clean suite that retired its debt with real assertions (vitest exits 0)", () => {
    const r = run({ files: [file(DEBT_FILE, [test(DEBT)])], baseline: snapshot([DEBT_ENTRY]) });
    assert.equal(r.ok, true);
    assert.equal(r.exit.status, 0);
    assert.equal(r.baseline.fixed, 1);
    assert.equal(r.baseline.stillFailing, 0);
  });

  it("NEW_FAILURE: a failing test that is not in the baseline", () => {
    const r = run({ files: [file("server/new.test.ts", [test("broke", "failed")])], baseline: snapshot([]) });
    assert.deepEqual(codes(r), ["NEW_FAILURE"]);
    assert.equal(r.reasons[0].items[0].name, "broke");
    assert.equal(r.cases[0].reason, "NEW_FAILURE");
  });

  it("matches the baseline exactly, per test: another file or a near-miss name is still new", () => {
    const nearMisses = [["server/other.test.ts", DEBT], [DEBT_FILE, `${DEBT} `], [DEBT_FILE, DEBT.toUpperCase()]];
    for (const [name, title] of nearMisses) {
      const r = run({ files: [file(name, [test(title, "failed")])], baseline: snapshot([DEBT_ENTRY]) });
      assert.deepEqual(codes(r), ["BASELINE_MISSING", "NEW_FAILURE"], `${name} ${title}`);
    }
  });

  it("BASELINE_TURNED_SKIPPED: a known failure converted to skipped, pending or todo", () => {
    for (const status of ["skipped", "pending", "todo"]) {
      const r = run({ files: [file(DEBT_FILE, [test(DEBT, status)])], baseline: snapshot([DEBT_ENTRY]) });
      assert.deepEqual(codes(r), ["BASELINE_TURNED_SKIPPED"], status);
      assert.equal(r.baseline.turnedSkipped, 1, status);
      assert.equal(r.cases[0].reason, "BASELINE_TURNED_SKIPPED", status);
    }
  });

  it("TEST_COUNT_FLOOR / FILE_COUNT_FLOOR: tests or files silently disappearing", () => {
    const files = [file(DEBT_FILE, [test(DEBT, "failed")])];
    assert.deepEqual(codes(run({ files, baseline: snapshot([DEBT_ENTRY], { minimumExpectedTotalTests: 5 }) })), ["TEST_COUNT_FLOOR"]);
    assert.deepEqual(codes(run({ files, baseline: snapshot([DEBT_ENTRY], { minimumExpectedFileCount: 5 }) })), ["FILE_COUNT_FLOOR"]);
    const both = run({ files, baseline: snapshot([DEBT_ENTRY], { minimumExpectedTotalTests: 5, minimumExpectedFileCount: 5 }) });
    assert.deepEqual(codes(both), ["TEST_COUNT_FLOOR", "FILE_COUNT_FLOOR"]);
    assert.match(both.reasons[0].details[0], /Total test count dropped: 1 < recorded floor 5/);
    assert.match(both.reasons[1].details[0], /Test file count dropped: 1 < recorded floor 5/);
  });

  it("COLLECTION_ERROR: a file that failed before running a single test", () => {
    const r = run({ files: [file("server/broken.test.ts", [], { status: "failed", message: SECRET })], baseline: snapshot([], {}) });
    assert.deepEqual(codes(r), ["REPORT_EMPTY", "COLLECTION_ERROR"]);
    assert.equal(r.files[0].reason, "COLLECTION_ERROR");
    assert.ok(!strings(r).some((s) => s.includes("SECRET")));
  });
});

describe("evaluateQaGate - setup and hook failures", () => {
  it("SETUP_FAILURE: a file whose beforeAll failed so every assertion was skipped", () => {
    const r = run({ files: [file("server/hook.test.ts", [test("a", "skipped"), test("b", "pending")], { status: "failed" })], baseline: snapshot([], {}) });
    assert.deepEqual(codes(r), ["SETUP_FAILURE"]);
    assert.equal(r.files[0].file, "server/hook.test.ts");
    assert.ok(r.cases.every((c) => c.summary.includes("file: SETUP_FAILURE")));
  });

  it("SETUP_FAILURE: an afterAll failure leaves every test passed but the file failed", () => {
    const r = run({ files: [file("server/hook.test.ts", [test("a"), test("b")], { status: "failed" })], baseline: snapshot([], {}) });
    assert.deepEqual(codes(r), ["SETUP_FAILURE"]);
    assert.equal(r.counts.passed, 2);
  });

  it("a beforeAll failure that marks its tests failed is never a pass, even when nothing asserted", () => {
    const r = run({
      files: [file("server/hook.test.ts", [test("a", "failed"), test("b", "failed")], { status: "failed", message: SECRET })],
      baseline: snapshot([], {}),
    });
    assert.deepEqual(codes(r), ["NEW_FAILURE"]);
    assert.deepEqual(r.reasons[0].items.map((i) => i.name), ["a", "b"]);
  });

  it("setup failures are never excused by an exit code of 0", () => {
    const r = run({ files: [file("server/hook.test.ts", [test("a")], { status: "failed" })], baseline: snapshot([], {}), exit: { status: 0, signal: null } });
    assert.deepEqual(codes(r), ["ABNORMAL_EXIT", "SETUP_FAILURE"]);
  });
});

describe("evaluateQaGate - known debt may not vanish", () => {
  it("BASELINE_MISSING: a recorded failure absent from the run", () => {
    const r = run({ files: healthy().files, baseline: snapshot([DEBT_ENTRY, [DEBT_FILE, "suite should have vanished", "DB_NOT_AVAILABLE"]]) });
    assert.deepEqual(codes(r), ["BASELINE_MISSING"]);
    assert.equal(r.baseline.missing, 1);
    assert.deepEqual(r.baselineMissing, [{ file: DEBT_FILE, name: "suite should have vanished", category: "DB_NOT_AVAILABLE" }]);
  });

  it("deleting a known-failing file fails the gate instead of shrinking the debt", () => {
    const r = run({ files: [file("server/ok.test.ts", [test("ok works")])], baseline: snapshot([DEBT_ENTRY], {}) });
    assert.deepEqual(codes(r), ["BASELINE_MISSING"]);
    assert.equal(r.ok, false);
  });
});

describe("evaluateQaGate - false passes", () => {
  it("ZERO_ASSERTIONS: passed with qaAssertions === 0 (a silent early return)", () => {
    const r = run({
      files: [file("server/guarded.test.ts", [test("no-op without DB", "passed", { qaAssertions: 0 })])],
      baseline: snapshot([], {}),
    });
    assert.deepEqual(codes(r), ["ZERO_ASSERTIONS"]);
    assert.equal(r.cases[0].assertions, 0);
    assert.equal(r.cases[0].reason, "ZERO_ASSERTIONS");
  });

  it("a known failure that now passes with zero assertions is a false pass, not retired debt", () => {
    const r = run({ files: [file(DEBT_FILE, [test(DEBT, "passed", { qaAssertions: 0 })])], baseline: snapshot([DEBT_ENTRY]) });
    assert.deepEqual(codes(r), ["ZERO_ASSERTIONS"]);
    assert.equal(r.baseline.fixed, 0);
    assert.equal(r.baseline.stillFailing, 0);
  });

  it("META_MISSING: passed without qaAssertions metadata", () => {
    const r = run({
      files: [
        file("server/ok.test.ts", [
          raw({ fullName: "no meta at all" }),
          raw({ fullName: "meta without the key", meta: { other: 1 } }),
          raw({ fullName: "meta is null", meta: null }),
        ]),
      ],
      baseline: snapshot([], {}),
    });
    assert.deepEqual(codes(r), ["META_MISSING"]);
    assert.equal(r.reasons[0].count, 3);
    assert.deepEqual(r.cases.map((c) => c.assertions), [null, null, null]);
  });

  it("META_INVALID: passed with a qaAssertions that is not a non-negative integer", () => {
    const r = run({
      files: [
        file("server/ok.test.ts", [
          test("string", "passed", { qaAssertions: "3" }),
          test("negative", "passed", { qaAssertions: -1 }),
          test("fraction", "passed", { qaAssertions: 1.5 }),
          test("not a number", "passed", { qaAssertions: true }),
          raw({ fullName: "meta is not an object", meta: 3 }),
        ]),
      ],
      baseline: snapshot([], {}),
    });
    assert.deepEqual(codes(r), ["META_INVALID"]);
    assert.equal(r.reasons[0].count, 5);
  });

  it("failed and skipped tests owe no assertion metadata", () => {
    const r = run(healthy());
    assert.deepEqual(r.cases.map((c) => c.assertions), [null, 1, null]);
  });

  it("does not let one honest pass cover a zero-assertion neighbour", () => {
    const r = run({
      files: [file("server/ok.test.ts", [test("honest"), test("silent", "passed", { qaAssertions: 0 })])],
      baseline: snapshot([], {}),
    });
    assert.deepEqual(codes(r), ["ZERO_ASSERTIONS"]);
    assert.deepEqual(r.cases.map((c) => c.reason), [null, "ZERO_ASSERTIONS"]);
  });
});

describe("evaluateQaGate - unrecognised or ambiguous results", () => {
  it("UNKNOWN_STATUS: a test or file status the gate does not recognise", () => {
    for (const status of ["run", "queued", "disabled"]) {
      const r = run({ files: [file("server/odd.test.ts", [test("stuck", status)])], baseline: snapshot([], {}) });
      assert.deepEqual(codes(r), ["UNKNOWN_STATUS"], status);
      assert.equal(r.cases[0].reason, "UNKNOWN_STATUS", status);
    }
    const r = run({ files: [file("server/odd.test.ts", [test("fine")], { status: "running" })], baseline: snapshot([], {}) });
    assert.deepEqual(codes(r), ["UNKNOWN_STATUS"]);
    assert.equal(r.files[0].reason, "UNKNOWN_STATUS");
  });

  it("UNKNOWN_STATUS: a garbage status never reaches the per-case JSON", () => {
    const r = run({ files: [file("server/odd.test.ts", [raw({ fullName: "garbage", status: "p\x07assed; drop table users" })])], baseline: snapshot([], {}) });
    assert.deepEqual(codes(r), ["UNKNOWN_STATUS"]);
    assert.equal(r.cases[0].status, "unknown");
    assert.ok(!strings(r).some((s) => s.includes("drop table")));
  });

  it("DUPLICATE_TEST: the same file::name failing and passing cannot hide behind each other", () => {
    const r = run({ files: [file("server/dup.test.ts", [test("same", "failed"), test("same")])], baseline: snapshot([], {}) });
    assert.deepEqual(codes(r), ["DUPLICATE_TEST", "NEW_FAILURE"]);
  });

  it("DUPLICATE_TEST: a baseline key shadowed by a same-named pass is not retired debt", () => {
    const r = run({ files: [file(DEBT_FILE, [test(DEBT, "failed"), test(DEBT)])], baseline: snapshot([DEBT_ENTRY]) });
    assert.deepEqual(codes(r), ["DUPLICATE_TEST"]);
    assert.equal(r.ok, false);
  });

  it("repeated results that agree are not a conflict", () => {
    const r = run({ files: [file("server/dup.test.ts", [test("same"), test("same")])], baseline: snapshot([], {}) });
    assert.equal(r.ok, true);
    assert.equal(r.counts.tests, 2);
  });
});

describe("evaluateQaGate - report integrity", () => {
  it("REPORT_MISSING: vitest produced no JSON report at all", () => {
    const r = run({ baseline: snapshot([DEBT_ENTRY]), reportText: null, exit: { status: 1, signal: null } });
    assert.deepEqual(codes(r), ["REPORT_MISSING"]);
    assert.equal(r.ok, false);
    assert.equal(r.counts, null);
    assert.equal(r.cases.length, 0);
    assert.match(r.reasons[0].details[0], /vitest exit code: 1/);
  });

  it("REPORT_MALFORMED: truncated or mis-shaped JSON", () => {
    for (const reportText of ["", "{", "[]", '{"testResults": "nope"}', JSON.stringify({ numTotalTests: 2 })]) {
      const r = run({ baseline: snapshot([DEBT_ENTRY]), reportText });
      assert.deepEqual(codes(r), ["REPORT_MALFORMED"], reportText);
      assert.equal(r.cases.length, 0);
    }
  });

  it("REPORT_EMPTY: a report with no test files", () => {
    const r = run({ files: [], baseline: snapshot([], {}) });
    assert.deepEqual(codes(r), ["REPORT_EMPTY"]);
  });

  it("REPORT_INCOMPLETE: collected tests that never reported (bail, abort, crash)", () => {
    const r = run({ ...healthy(), reportOverrides: { numTotalTests: 10 } });
    assert.deepEqual(codes(r), ["REPORT_INCOMPLETE"]);
    assert.match(r.reasons[0].details[0], /collects 10 test\(s\) but has a result for only 3/);
  });

  it("REPORT_INCONSISTENT: header counts that disagree with the results", () => {
    assert.deepEqual(codes(run({ ...healthy(), reportOverrides: { numFailedTests: 0 } })), ["REPORT_INCONSISTENT"]);
    assert.deepEqual(codes(run({ ...healthy(), reportOverrides: { numPassedTests: 9 } })), ["REPORT_INCONSISTENT"]);
    assert.deepEqual(codes(run({ ...healthy(), reportOverrides: { numTotalTests: 2 } })), ["REPORT_INCONSISTENT"]);
    assert.deepEqual(codes(run({ ...healthy(), reportOverrides: { success: true } })), ["REPORT_INCONSISTENT"]);
  });

  it("REPORT_INCONSISTENT: a file marked passed that holds a failing test", () => {
    const r = run({ files: [file("server/odd.test.ts", [test("broke", "failed")], { status: "passed" })], baseline: snapshot([], {}) });
    assert.deepEqual(codes(r), ["REPORT_INCONSISTENT", "NEW_FAILURE"]);
  });
});

describe("evaluateQaGate - abnormal exit", () => {
  it("passes the known-failure run only with the exit code vitest really returns", () => {
    assert.equal(run(healthy()).ok, true);
    for (const exit of [{ status: 0 }, { status: 2 }, { status: null }, { status: null, signal: "SIGSEGV" }, null]) {
      const r = run({ ...healthy(), exit });
      assert.deepEqual(codes(r), ["ABNORMAL_EXIT"], JSON.stringify(exit));
    }
    const crashed = run({ ...healthy(), exit: { status: null, signal: "SIGABRT" } });
    assert.match(crashed.reasons[0].details[0], /terminated by signal SIGABRT/);
  });

  it("a spawn failure is a gate failure", () => {
    const r = run({ ...healthy(), exit: { status: null, signal: null, error: new Error("spawn node EACCES") } });
    assert.deepEqual(codes(r), ["ABNORMAL_EXIT"]);
    assert.match(r.reasons[0].details[0], /Failed to spawn vitest: spawn node EACCES/);
  });

  it("a non-zero exit on a report without any failure is abnormal (unhandled error, crash after the report)", () => {
    const clean = { files: [file("server/ok.test.ts", [test("ok works")])], baseline: snapshot([], {}) };
    assert.equal(run(clean).ok, true);
    assert.deepEqual(codes(run({ ...clean, exit: { status: 1, signal: null } })), ["ABNORMAL_EXIT"]);
  });

  it("a signal is a failure even when the report on disk looks perfect", () => {
    const r = run({ ...healthy(), exit: { status: null, signal: "SIGKILL" } });
    assert.deepEqual(codes(r), ["ABNORMAL_EXIT"]);
    assert.equal(r.ok, false);
  });
});

describe("evaluateQaGate - baseline problems", () => {
  it("a missing snapshot fails the gate", () => {
    const r = run({ ...healthy(), snapshotText: null });
    assert.deepEqual(codes(r), ["BASELINE_MISSING_FILE"]);
    assert.match(r.reasons[0].details[0], /Baseline snapshot not found at docs\/test-baseline-snapshot\.json/);
  });

  it("a malformed snapshot fails the gate and never turns its failures into new ones", () => {
    const r = run({
      files: [file("server/new.test.ts", [test("broke", "failed"), test("silent", "passed", { qaAssertions: 0 })])],
      snapshotText: "{",
    });
    assert.deepEqual(codes(r), ["BASELINE_MALFORMED", "ZERO_ASSERTIONS"]);
    assert.equal(r.cases[0].reason, null);
    assert.ok(r.cases[0].summary.includes("baseline could not be read"));
  });
});

describe("sanitized per-case JSON", () => {
  const noisy = () =>
    run({
      files: [
        file(DEBT_FILE, [raw({ fullName: DEBT, status: "failed", failureMessages: [SECRET], meta: { token: "SECRET_TOKEN" } })], { message: `Error: ${SECRET}\n    at SECRET_STACK` }),
        file("server/new.test.ts", [raw({ fullName: "broke", status: "failed", failureMessages: [SECRET] })]),
        file("server/hook.test.ts", [test("a")], { status: "failed", message: SECRET }),
        file("server/ok.test.ts", [raw({ fullName: "fine", meta: { qaAssertions: 2, token: "SECRET_TOKEN" } })]),
      ],
      baseline: snapshot([DEBT_ENTRY]),
    });

  it("carries exactly file, name, status, assertion count, reason code and summary per case", () => {
    const doc = buildCasesDocument(noisy());
    assert.equal(doc.schema, "ipenovel-qa-gate-cases/1");
    assert.equal(doc.cases.length, 4);
    for (const c of doc.cases) assert.deepEqual(Object.keys(c).sort(), CASE_KEYS);
    assert.deepEqual(doc.cases.map((c) => [c.file, c.status, c.assertions, c.reason]), [
      ["server/debt.test.ts", "failed", null, "KNOWN_BASELINE_FAILURE"],
      ["server/new.test.ts", "failed", null, "NEW_FAILURE"],
      ["server/hook.test.ts", "passed", 1, null],
      ["server/ok.test.ts", "passed", 2, null],
    ]);
  });

  it("never carries a message, stack, environment value, absolute path or raw metadata", () => {
    const all = strings(buildCasesDocument(noisy()));
    for (const leak of ["SECRET_FAILURE_MESSAGE", "hunter2", "SECRET_STACK", "SECRET_TOKEN", ROOT, os.tmpdir()]) {
      assert.ok(!all.some((s) => s.includes(leak)), leak);
    }
  });

  it("is still produced, with its reasons, when the run never produced a report", () => {
    const doc = buildCasesDocument(run({ baseline: snapshot([DEBT_ENTRY]), reportText: null, exit: { status: null, signal: "SIGSEGV" } }));
    assert.equal(doc.ok, false);
    assert.deepEqual(doc.reasons.map((r) => r.code), ["ABNORMAL_EXIT", "REPORT_MISSING"]);
    assert.equal(doc.reasons[0].details, undefined);
    assert.deepEqual(doc.cases, []);
    assert.equal(doc.baseline.known, 1);
  });

  it("keeps the known debt visible", () => {
    const doc = buildCasesDocument(run(healthy()));
    assert.deepEqual(doc.baseline, { known: 1, stillFailing: 1, fixed: 0, turnedSkipped: 0, missing: 0, byCategory: { DB_FIXTURE_MISSING: 1 } });
    assert.equal(doc.cases.filter((c) => c.reason === "KNOWN_BASELINE_FAILURE").length, 1);
  });

  it("lists every baseline failure that vanished, with its category", () => {
    const doc = buildCasesDocument(run({ files: healthy().files, baseline: snapshot([DEBT_ENTRY, ["server/gone.test.ts", "should still exist", "DB_NOT_AVAILABLE"]]) }));
    assert.deepEqual(doc.baselineMissing, [{ file: "server/gone.test.ts", name: "should still exist", category: "DB_NOT_AVAILABLE" }]);
    assert.equal(doc.reasons.find((r) => r.code === "BASELINE_MISSING").count, 1);
  });

  it("reduces a category the snapshot did not record as a plain code to nothing", () => {
    const r = run({ files: healthy().files, baseline: snapshot([[DEBT_FILE, DEBT, "drop table users"]]) });
    assert.equal(r.ok, true);
    assert.equal(r.baseline.byCategory["drop table users"], undefined);
    assert.ok(!strings(r).some((s) => s.includes("drop table")));
  });
});

describe("summary and verdict", () => {
  it("prints the counts the gate has always printed, plus the new guards", () => {
    const lines = formatSummary(run(healthy())).join("\n");
    for (const expected of [
      "Total tests this run   : 3 (floor: 1)",
      "Test files this run    : 2 (floor: 1)",
      "Passed                 : 1",
      "Failed (raw)           : 1  <- pnpm test will still exit non-zero for this, correctly",
      "Skipped/pending        : 1 (informational only",
      "Known baseline failures: 1 (still failing: 1) (see docs/TEST_BASELINE.md)",
      "New failures (not in baseline): 0",
      "Fixed since baseline snapshot : 0",
      "Collection errors (file failed to even run): 0",
      "Baseline failures now suspiciously skipped (not fixed, not failing): 0",
      "Setup/hook failures (including nested suites): 0",
      "Baseline names missing from this run: 0",
      "Zero Vitest assertions (requires review): 0",
      "Passed without valid assertion metadata: 0",
      "Unknown result statuses: 0",
      "vitest exit            : code 1",
      "Per-case report        : not written",
      "Known debt still failing by category: DB_FIXTURE_MISSING 1",
    ]) {
      assert.ok(lines.includes(expected), expected);
    }
  });

  it("says unknown, not zero, when there is no report to count", () => {
    const lines = formatSummary(run({ baseline: snapshot([DEBT_ENTRY]), reportText: null, exit: { status: null, signal: "SIGSEGV" } })).join("\n");
    assert.ok(lines.includes("Total tests this run   : unknown"));
    assert.ok(lines.includes("Known baseline failures: 1 (still failing: unknown)"));
    assert.ok(lines.includes("vitest exit            : signal SIGSEGV"));
  });

  it("lists each failure under its own heading and caps long lists", () => {
    const r = run({
      files: [file("server/new.test.ts", Array.from({ length: 25 }, (_, i) => test(`broke ${i}`, "failed")))],
      baseline: snapshot([], {}),
    });
    const lines = formatSummary(r);
    assert.ok(lines.includes("[release-gate] NEW FAILURES NOT PRESENT IN THE BASELINE:"));
    assert.equal(lines.filter((l) => l.startsWith("  - [server/new.test.ts] broke ")).length, 20);
    assert.ok(lines.includes("  ... and 5 more (see the per-case report)"));
    assert.equal(r.reasons[0].count, 25);
  });

  it("states PASS only for a clean result and spells out that it is not a green suite", () => {
    const verdict = formatVerdict(run(healthy()));
    assert.match(verdict, /^\n\[release-gate\] PASS: no failures beyond the 1 known, pre-existing baseline failures/);
    assert.ok(verdict.includes("This does NOT mean the test suite is green"));
  });

  it("names every reason code with its count on FAIL", () => {
    const r = run({
      files: [file("server/new.test.ts", [test("broke", "failed"), test("silent", "passed", { qaAssertions: 0 })])],
      baseline: snapshot([], {}),
    });
    const verdict = formatVerdict(r);
    assert.match(verdict, /FAIL: NEW_FAILURE \(1\), ZERO_ASSERTIONS \(1\)\./);
    assert.ok(verdict.includes("Do not update the baseline snapshot to silence this"));
  });

  it("failResult turns a passing result into a failing one", () => {
    const r = run(healthy());
    assert.equal(r.ok, true);
    failResult(r, "PERSIST_FAILED", "disk full");
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ["PERSIST_FAILED"]);
    assert.match(formatVerdict(r), /FAIL: PERSIST_FAILED \(1\)\./);
  });
});

describe("release-gate-check.mjs wiring", () => {
  const repos = [];
  after(() => {
    for (const repo of repos) fs.rmSync(repo, { recursive: true, force: true });
  });

  let repoRoot;
  function makeRepo(snapshotText) {
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ipenovel-qa-gate-test-"));
    repos.push(repoRoot);
    fs.mkdirSync(path.join(repoRoot, "docs"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, "node_modules", "vitest"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "docs", "test-baseline-snapshot.json"), snapshotText);
    fs.writeFileSync(path.join(repoRoot, "node_modules", "vitest", "vitest.mjs"), "// stand-in for the real entry; the fake spawn never executes it\n");
    fs.writeFileSync(path.join(repoRoot, "node_modules", "vitest", "package.json"), JSON.stringify({ version: "2.1.9" }));
    return repoRoot;
  }

  /** A spawnSync stand-in: records the call, writes `reportText` where the gate asked, answers with `outcome`. */
  function fakeSpawn(reportText, outcome = {}) {
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      if (reportText !== null) {
        fs.writeFileSync(args.find((a) => a.startsWith("--outputFile=")).slice("--outputFile=".length), reportText);
      }
      return { status: null, signal: null, error: null, ...outcome };
    };
    spawn.calls = calls;
    return spawn;
  }

  function gate(spawn, extraArgs = []) {
    const lines = [];
    const out = runReleaseGate({
      repoRoot,
      tmpBase: repoRoot,
      spawn,
      extraArgs,
      log: (line) => lines.push(line),
      warn: (line) => lines.push(`ERR ${line}`),
    });
    return { ...out, lines };
  }

  it("importing the script runs nothing", () => {
    assert.equal(exitCodeAtImport, undefined);
  });

  it("parseExtraArgs forwards everything after -- and drops the separators, as before", () => {
    assert.deepEqual(parseExtraArgs(["node", "script", "--", "a", "--", "b"]), ["a", "b"]);
    assert.deepEqual(parseExtraArgs(["node", "script", "server/x.test.ts"]), ["server/x.test.ts"]);
  });

  it("spawns the local vitest entry with node, without a shell, and keeps only the sanitized JSON", () => {
    makeRepo(JSON.stringify(snapshot([DEBT_ENTRY], { minimumExpectedTotalTests: 3, minimumExpectedFileCount: 2 })));
    const healthyReport = report([
      file(DEBT_FILE, [raw({ fullName: DEBT, status: "failed", failureMessages: [SECRET] })], {}, repoRoot),
      file("server/ok.test.ts", [test("ok works"), test("ok skipped", "pending")], {}, repoRoot),
    ]);
    const spawn = fakeSpawn(JSON.stringify(healthyReport), { status: 1 });

    const { exitCode, result, lines } = gate(spawn, ["-c", "vitest.config.ts"]);

    assert.equal(exitCode, 0);
    assert.equal(spawn.calls.length, 1);
    const [{ command, args, options }] = spawn.calls;
    assert.equal(command, process.execPath);
    assert.deepEqual(args.slice(0, 4), [path.join(repoRoot, "node_modules", "vitest", "vitest.mjs"), "run", "-c", "vitest.config.ts"]);
    // The gate's own flags come last, so no extra argument can replace them.
    assert.deepEqual(args.slice(-2).map((a) => a.split("=")[0]), ["--reporter", "--outputFile"]);
    assert.equal(args.at(-2), "--reporter=./scripts/lib/qaReporter.mjs");
    assert.equal(options.shell, undefined);
    assert.equal(options.cwd, repoRoot);
    assert.equal(options.stdio, "inherit");
    assert.equal(options.env, process.env);

    // The raw report is gone; the sanitized one stays in the same private directory.
    const rawReportPath = args.at(-1).slice("--outputFile=".length);
    assert.equal(fs.existsSync(rawReportPath), false);
    assert.equal(result.reportPath, path.join(path.dirname(rawReportPath), "cases.json"));
    assert.ok(path.dirname(rawReportPath).startsWith(path.join(repoRoot, "ipenovel-qa-gate-")));
    const persisted = fs.readFileSync(result.reportPath, "utf8");
    assert.ok(!persisted.includes("SECRET"));
    assert.equal(JSON.parse(persisted).cases.length, 3);
    assert.equal(JSON.parse(persisted).vitestVersion, "2.1.9");
    assert.equal(result.vitestVersion, "2.1.9");
    assert.ok(lines.includes(`Per-case report        : ${result.reportPath}`));
    assert.ok(lines.some((l) => l.includes("[release-gate] PASS:")));
  });

  it("persists the sanitized per-case JSON on a failing run and exits 1", () => {
    makeRepo(JSON.stringify(snapshot([DEBT_ENTRY])));
    const failing = report([
      file(DEBT_FILE, [raw({ fullName: DEBT, status: "failed", failureMessages: [SECRET] })], {}, repoRoot),
      file("server/new.test.ts", [raw({ fullName: "broke", status: "failed", failureMessages: [SECRET] }), test("silent", "passed", { qaAssertions: 0 })], {}, repoRoot),
    ]);
    const { exitCode, result, lines } = gate(fakeSpawn(JSON.stringify(failing), { status: 1 }));

    assert.equal(exitCode, 1);
    assert.deepEqual(codes(result), ["NEW_FAILURE", "ZERO_ASSERTIONS"]);
    assert.ok(lines.some((l) => l.startsWith("ERR \n[release-gate] FAIL: NEW_FAILURE (1), ZERO_ASSERTIONS (1).")));
    const persisted = fs.readFileSync(result.reportPath, "utf8");
    assert.ok(!persisted.includes("SECRET"));
    assert.equal(JSON.parse(persisted).ok, false);
    assert.equal(JSON.parse(persisted).cases.find((c) => c.name === "broke").reason, "NEW_FAILURE");
  });

  it("persists the per-case JSON even when vitest crashed and left no report", () => {
    makeRepo(JSON.stringify(snapshot([DEBT_ENTRY])));
    const { exitCode, result } = gate(fakeSpawn(null, { status: null, signal: "SIGSEGV" }));

    assert.equal(exitCode, 1);
    assert.deepEqual(codes(result), ["ABNORMAL_EXIT", "REPORT_MISSING"]);
    assert.ok(fs.existsSync(result.reportPath));
    const persisted = JSON.parse(fs.readFileSync(result.reportPath, "utf8"));
    assert.equal(persisted.ok, false);
    assert.deepEqual(persisted.cases, []);
    assert.deepEqual(persisted.reasons.map((r) => r.code), ["ABNORMAL_EXIT", "REPORT_MISSING"]);
    // Process text stays on the console; the JSON keeps codes only.
    assert.equal(persisted.reasons[0].details, undefined);
  });

  it("a spawn error, or a missing vitest entry, fails closed without running anything it should not", () => {
    makeRepo(JSON.stringify(snapshot([DEBT_ENTRY])));
    const errorSpawn = fakeSpawn(null, { error: new Error("spawn node EACCES") });
    const errored = gate(errorSpawn);
    assert.equal(errored.exitCode, 1);
    assert.equal(errored.result.reasons[0].code, "ABNORMAL_EXIT");
    assert.match(errored.result.reasons[0].details[0], /Failed to spawn vitest: spawn node EACCES/);

    fs.rmSync(path.join(repoRoot, "node_modules", "vitest"), { recursive: true, force: true });
    const idleSpawn = fakeSpawn("must never be written");
    const missing = gate(idleSpawn);
    assert.equal(missing.exitCode, 1);
    assert.equal(idleSpawn.calls.length, 0);
    assert.deepEqual(codes(missing.result), ["ABNORMAL_EXIT", "REPORT_MISSING"]);
    assert.match(missing.result.reasons[0].details[0], /vitest entry not found at node_modules\/vitest\/vitest\.mjs/);
  });

  it("a missing baseline snapshot fails closed even on a spotless report", () => {
    makeRepo(JSON.stringify(snapshot([DEBT_ENTRY])));
    fs.rmSync(path.join(repoRoot, "docs", "test-baseline-snapshot.json"));
    const spotless = JSON.stringify(report([file("server/ok.test.ts", [test("ok works")], {}, repoRoot)]));
    const { exitCode, result } = gate(fakeSpawn(spotless, { status: 0 }));
    assert.equal(exitCode, 1);
    assert.deepEqual(codes(result), ["BASELINE_MISSING_FILE"]);
  });

  it("an exit code of 0 without any report is not a pass", () => {
    makeRepo(JSON.stringify(snapshot([DEBT_ENTRY])));
    const { exitCode, result } = gate(fakeSpawn(null, { status: 0 }));
    assert.equal(exitCode, 1);
    assert.deepEqual(codes(result), ["REPORT_MISSING"]);
    assert.ok(fs.existsSync(result.reportPath));
  });

  it("a run whose per-case JSON cannot be written does not pass, and never spawns vitest", () => {
    makeRepo(JSON.stringify(snapshot([DEBT_ENTRY])));
    const spawn = fakeSpawn(JSON.stringify(report([file(DEBT_FILE, [raw({ fullName: DEBT, status: "failed" })], {}, repoRoot)])));
    const { exitCode, result } = runReleaseGate({
      repoRoot,
      tmpBase: path.join(repoRoot, "does-not-exist"),
      spawn,
      log: () => {},
      warn: () => {},
    });
    assert.equal(exitCode, 1);
    assert.equal(spawn.calls.length, 0);
    assert.deepEqual(codes(result), ["ABNORMAL_EXIT", "REPORT_MISSING", "PERSIST_FAILED"]);
    assert.equal(result.reportPath, null);
  });
});

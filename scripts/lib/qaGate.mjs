// IPE-QA-01B - the pure evaluator behind `pnpm test:gate`
// (scripts/release-gate-check.mjs). No I/O lives here: every verdict is a
// function of the baseline snapshot text, the vitest JSON report text and the
// vitest process's exit facts, so scripts/lib/qaGate.test.mjs proves each rule
// with node --test - no shell, no suite run, no database.
//
// The gate compares one `vitest run --reporter=json` result against
// docs/test-baseline-snapshot.json (the known, pre-existing failing tests,
// documented in docs/TEST_BASELINE.md). It passes ONLY when none of the
// reason codes below was recorded. Every one of them fails closed:
//
//   NEW_FAILURE              a failure that is not in the baseline
//   COLLECTION_ERROR         a file failed before running a single test
//   SETUP_FAILURE            a file failed while none of its tests failed -
//                            a beforeAll/afterAll hook or file-level setup
//                            error, even where every assertion was skipped
//   BASELINE_TURNED_SKIPPED  a known failure is now skipped/pending/todo
//   BASELINE_MISSING         a known failure is absent from the run
//   TEST_COUNT_FLOOR         fewer tests than the recorded floor
//   FILE_COUNT_FLOOR         fewer files than the recorded floor
//   ZERO_ASSERTIONS          passed with meta.qaAssertions === 0
//   META_MISSING             passed with no qaAssertions metadata
//   META_INVALID             passed with a qaAssertions that is not a
//                            non-negative integer
//   UNKNOWN_STATUS           a status word the gate does not recognise
//   DUPLICATE_TEST           one file::name, conflicting results
//   REPORT_*                 report missing/empty/malformed/incomplete/inconsistent
//   ABNORMAL_EXIT            vitest crashed, was signalled, or its exit code
//                            disagrees with its own report
//   BASELINE_*               snapshot missing or malformed
//   PERSIST_FAILED           the sanitized per-case JSON could not be written
//
// Tests are matched to the baseline exactly, per test, on `file::name` as the
// snapshot stores them. Nothing here is tolerant by design: a shape, status
// or count the gate does not recognise is a failure, never a pass.

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const PASS_WORDS = new Set(["passed", "pass"]);
const FAIL_WORDS = new Set(["failed", "fail"]);
const SKIP_WORDS = new Set(["skipped", "skip", "pending", "todo"]);

/** Returned by readAssertionCount when meta.qaAssertions is present but unusable. */
const INVALID = "invalid";

export const CASES_SCHEMA = "ipenovel-qa-gate-cases/1";

/** How many offending items one console section lists; the per-case JSON lists them all. */
const MAX_LISTED_ITEMS = 20;

/** Console heading of every reason code, in the order the summary prints them. */
export const REASON_TITLES = Object.freeze({
  BASELINE_MISSING_FILE: "BASELINE SNAPSHOT MISSING",
  BASELINE_MALFORMED: "BASELINE SNAPSHOT MALFORMED",
  ABNORMAL_EXIT: "ABNORMAL VITEST EXIT",
  REPORT_MISSING: "JSON REPORT MISSING",
  REPORT_MALFORMED: "JSON REPORT MALFORMED",
  REPORT_EMPTY: "JSON REPORT EMPTY",
  REPORT_INCOMPLETE: "JSON REPORT INCOMPLETE",
  REPORT_INCONSISTENT: "JSON REPORT INCONSISTENT",
  UNKNOWN_STATUS: "UNKNOWN RESULT STATUSES",
  DUPLICATE_TEST: "DUPLICATE TEST NAMES WITH CONFLICTING RESULTS",
  COLLECTION_ERROR: "COLLECTION ERRORS (file(s) failed to run at all)",
  SETUP_FAILURE: "SETUP / HOOK FAILURES",
  BASELINE_TURNED_SKIPPED: "SUSPICIOUS: previously-failing tests are now skipped (not fixed, not failing)",
  TEST_COUNT_FLOOR: "TEST COUNT GUARD FAILURES",
  FILE_COUNT_FLOOR: "TEST COUNT GUARD FAILURES",
  BASELINE_MISSING: "BASELINE NAMES MISSING FROM THIS RUN",
  NEW_FAILURE: "NEW FAILURES NOT PRESENT IN THE BASELINE",
  ZERO_ASSERTIONS: "POSSIBLE FALSE PASSES (zero Vitest assertions)",
  META_MISSING: "PASSED WITHOUT ASSERTION METADATA",
  META_INVALID: "PASSED WITH INVALID ASSERTION METADATA",
  PERSIST_FAILED: "PER-CASE REPORT NOT PERSISTED",
});

/**
 * Reason codes whose console detail is kept in the per-case JSON. Only codes
 * whose detail is built from counts and structure qualify - never process or
 * report text.
 */
const PERSISTED_DETAILS = new Set([
  "BASELINE_MISSING_FILE",
  "BASELINE_MALFORMED",
  "REPORT_MISSING",
  "REPORT_MALFORMED",
  "REPORT_EMPTY",
  "REPORT_INCOMPLETE",
  "REPORT_INCONSISTENT",
  "TEST_COUNT_FLOOR",
  "FILE_COUNT_FLOOR",
]);

/** "passed" | "failed" | "skipped" | "unknown" for one vitest status word (test or file). */
export function classifyStatus(raw) {
  if (typeof raw !== "string") return "unknown";
  const word = raw.toLowerCase();
  if (PASS_WORDS.has(word)) return "passed";
  if (FAIL_WORDS.has(word)) return "failed";
  if (SKIP_WORDS.has(word)) return "skipped";
  return "unknown";
}

/** The status word as the per-case JSON keeps it: lower-case, short, printable - "unknown" for anything else. */
function statusWord(raw) {
  return typeof raw === "string" && /^[a-z_-]{1,24}$/i.test(raw) ? raw.toLowerCase() : "unknown";
}

/**
 * meta.qaAssertions as a number, null when the key is absent (the
 * assertion-counting Vitest setup never recorded this test), or INVALID when
 * it is present but is not a non-negative safe integer.
 */
function readAssertionCount(meta) {
  if (meta === undefined || meta === null) return null;
  if (!isPlainObject(meta)) return INVALID;
  if (!("qaAssertions" in meta)) return null;
  const value = meta.qaAssertions;
  return Number.isSafeInteger(value) && value >= 0 ? value : INVALID;
}

/**
 * Repo-relative, "/"-separated form of a test file path exactly as vitest
 * reports it (absolute, OS-specific) - the form the baseline snapshot stores.
 * Under `root` the path is made relative to it; otherwise the baseline's own
 * convention applies (everything after the first "/server/"). Anything else
 * still comes out relative: the per-case JSON never carries an absolute path.
 */
export function toRelativeFile(absName, root) {
  const norm = String(absName).replace(/\\/g, "/");
  const absolute = /^([a-z]:)?\//i.test(norm);
  if (!absolute) return norm;
  if (root) {
    const rootNorm = String(root).replace(/\\/g, "/").replace(/\/+$/, "");
    if (norm.toLowerCase().startsWith(rootNorm.toLowerCase() + "/")) return norm.slice(rootNorm.length + 1);
  }
  for (const marker of ["/server/", "/client/"]) {
    const idx = norm.indexOf(marker);
    if (idx >= 0) return norm.slice(idx + 1);
  }
  return norm.split("/").filter(Boolean).slice(-2).join("/");
}

function errorText(error) {
  if (error instanceof Error) return error.message;
  return typeof error === "string" && error ? error : null;
}

/**
 * The baseline snapshot: `{ meta, failures: [{ file, name, category }] }`, or
 * the older bare `failures` array. Floor keys are optional (absent = not
 * recorded); anything present must be well formed.
 */
export function parseBaselineSnapshot(text) {
  const malformed = (detail) => ({ ok: false, reason: "BASELINE_MALFORMED", detail });
  if (typeof text !== "string") return malformed("the snapshot is not readable text");
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return malformed("the snapshot is not valid JSON");
  }
  // Backward-compatible with the older bare-array format (no meta block).
  const snapshot = Array.isArray(raw) ? { meta: {}, failures: raw } : raw;
  if (!isPlainObject(snapshot) || !Array.isArray(snapshot.failures)) return malformed("the snapshot must hold a `failures` array");
  const meta = snapshot.meta === undefined ? {} : snapshot.meta;
  if (!isPlainObject(meta)) return malformed("`meta` must be an object when present");

  const floors = {};
  for (const key of ["minimumExpectedTotalTests", "minimumExpectedFileCount"]) {
    const value = meta[key];
    if (value === undefined) {
      floors[key] = null;
      continue;
    }
    if (!Number.isSafeInteger(value) || value < 0) return malformed(`meta.${key} must be a non-negative integer`);
    floors[key] = value;
  }

  const failures = [];
  const keys = new Set();
  for (const [index, entry] of snapshot.failures.entries()) {
    if (!isPlainObject(entry) || typeof entry.file !== "string" || !entry.file || typeof entry.name !== "string" || !entry.name) {
      return malformed(`failures[${index}] needs a non-empty string \`file\` and \`name\``);
    }
    const key = `${entry.file}::${entry.name}`;
    if (keys.has(key)) return malformed(`failures[${index}] repeats ${key}`);
    keys.add(key);
    failures.push({
      key,
      file: entry.file,
      name: entry.name,
      category: /^[A-Z0-9_]{1,64}$/.test(entry.category ?? "") ? entry.category : null,
    });
  }
  return { ok: true, failures, keys, floors };
}

/**
 * Structural read of vitest's JSON report. Only `name`, `status` and
 * `meta.qaAssertions` are kept - failure messages, stacks and any other meta
 * are dropped here, so nothing downstream can persist them. Anything that is
 * not the expected shape is REPORT_MALFORMED.
 */
export function parseVitestReport(text, root) {
  const malformed = (detail) => ({ ok: false, reason: "REPORT_MALFORMED", detail });
  if (typeof text !== "string" || text.trim() === "") return malformed("the report is empty");
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return malformed("the report is not valid JSON (truncated output from a crash?)");
  }
  if (!isPlainObject(raw) || !Array.isArray(raw.testResults)) return malformed("`testResults` is missing or not an array");
  const header = {};
  for (const key of ["numTotalTests", "numPassedTests", "numFailedTests"]) {
    if (!Number.isSafeInteger(raw[key]) || raw[key] < 0) return malformed(`\`${key}\` is missing or not a non-negative integer`);
    header[key] = raw[key];
  }
  if (raw.success !== undefined && typeof raw.success !== "boolean") return malformed("`success` is not a boolean");

  const files = [];
  const cases = [];
  for (const [fileIndex, tr] of raw.testResults.entries()) {
    if (!isPlainObject(tr) || typeof tr.name !== "string" || !tr.name || !Array.isArray(tr.assertionResults)) {
      return malformed(`testResults[${fileIndex}] needs a non-empty string \`name\` and an \`assertionResults\` array`);
    }
    const file = toRelativeFile(tr.name, root);
    const entry = { file, status: statusWord(tr.status), kind: classifyStatus(tr.status), tests: 0, passed: 0, failed: 0, skipped: 0, unknown: 0 };
    entry.suiteError = tr.qaSuiteError === true;
    files.push(entry);
    for (const ar of tr.assertionResults) {
      if (!isPlainObject(ar) || typeof ar.fullName !== "string" || !ar.fullName.trim()) {
        return malformed(`a result in testResults[${fileIndex}] needs a string \`fullName\``);
      }
      const kind = classifyStatus(ar.status);
      entry.tests += 1;
      entry[kind] += 1;
      cases.push({
        file,
        name: ar.fullName,
        status: statusWord(ar.status),
        kind,
        assertions: readAssertionCount(ar.meta),
        fileIndex,
      });
    }
  }
  if (raw.numPendingTests !== undefined &&
      raw.numPendingTests + (raw.numTodoTests ?? 0) !== cases.filter(c => c.kind === "skipped").length) {
    return malformed("inconsistent skipped test count");
  }
  return { ok: true, files, cases, header, success: raw.success, unhandled: raw.qaUnhandled };
}

function emptyView(known) {
  return {
    counts: null,
    failedFiles: 0,
    baseline: { known, stillFailing: 0, fixed: 0, turnedSkipped: 0, missing: 0, byCategory: {} },
    files: [],
    baselineMissing: [],
    baselineFixed: [],
    cases: [],
  };
}

/** Every rule that needs a parsed report. `flag` records an offending test/file, `note` a free-form failure. */
function evaluateReport(parsed, snapshot, flag, note) {
  const { files, cases, header } = parsed;
  if (parsed.unhandled !== undefined && parsed.unhandled !== 0) {
    note("ABNORMAL_EXIT", "Unhandled runner errors, even if the suite also has known failures.");
  }

  if (new Set(files.map(f => f.file)).size !== files.length) note("REPORT_INCONSISTENT", "Repeated test file");
  if (files.length === 0 || cases.length === 0) {
    note("REPORT_EMPTY", "The report contains no test files at all - nothing was collected, or every file was filtered out.");
  }

  // Exact per-test identity: `file::name`. The last result wins, as it always
  // did - but two results for one key that disagree are reported instead of
  // silently overwritten.
  const byKey = new Map();
  const occurrences = new Map();
  for (const c of cases) {
    const key = `${c.file}::${c.name}`;
    const previous = byKey.get(key);
    c.occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, c.occurrence);
    // A known failure exempts one case, never an additional failing row.
    if (previous && (previous.kind !== c.kind || c.kind === "failed")) {
      flag("DUPLICATE_TEST", { file: c.file, name: c.name });
    }
    byKey.set(key, c);
    if (c.kind === "unknown") flag("UNKNOWN_STATUS", { file: c.file, name: c.name });
  }

  const counts = { files: files.length, tests: cases.length, passed: 0, failed: 0, skipped: 0, unknown: 0 };
  for (const c of cases) counts[c.kind] += 1;

  // --- Report integrity: vitest's own totals must agree with the results it
  // reported. A collected test without a result never ran - queued, aborted,
  // bailed out or cut short by a crash - and the run is not complete.
  if (header.numTotalTests !== counts.tests) {
    const incomplete = header.numTotalTests > counts.tests;
    note(incomplete ? "REPORT_INCOMPLETE" : "REPORT_INCONSISTENT", incomplete
      ? `The report collects ${header.numTotalTests} test(s) but has a result for only ${counts.tests} - the rest never ran (queued, aborted, bailed out or cut short by a crash).`
      : `The report collects ${header.numTotalTests} test(s) but details ${counts.tests}.`);
  }
  if (header.numPassedTests !== counts.passed) {
    note("REPORT_INCONSISTENT", `numPassedTests is ${header.numPassedTests} but ${counts.passed} test(s) are marked passed.`);
  }
  if (header.numFailedTests !== counts.failed) {
    note("REPORT_INCONSISTENT", `numFailedTests is ${header.numFailedTests} but ${counts.failed} test(s) are marked failed.`);
  }
  const failedFiles = files.filter((f) => f.kind === "failed").length;
  if (parsed.success === false && !counts.failed && !failedFiles) {
    note("REPORT_INCONSISTENT", "The runner reported an unsuccessful run without failed files or cases.");
  }
  if (parsed.success === true && (counts.failed > 0 || failedFiles > 0)) {
    note("REPORT_INCONSISTENT", "The report claims success although it holds failing test(s)/file(s).");
  }

  // --- File level. A file that failed without a single failing test never
  // reached its assertions: either nothing was collected (legacy collection
  // error) or a beforeAll/afterAll hook / file-level setup error failed while
  // every test was skipped or passed on its own.
  const fileProblems = new Map();
  const problemFiles = [];
  files.forEach((f, index) => {
    let reason = null;
    let summary = null;
    if (f.kind === "unknown") {
      reason = "UNKNOWN_STATUS";
      summary = `unrecognized file status "${f.status}"`;
      flag("UNKNOWN_STATUS", { file: f.file });
    } else if (f.tests === 0) {
      reason = "COLLECTION_ERROR";
      summary = "no cases collected in this file";
      flag("COLLECTION_ERROR", { file: f.file });
    } else if (f.suiteError || (f.kind === "failed" && f.failed === 0)) {
      reason = "SETUP_FAILURE";
      summary = `suite or hook error (${f.passed} passed, ${f.failed} failed, ${f.skipped} skipped)`;
      flag("SETUP_FAILURE", { file: f.file });
    } else if (f.kind !== "failed" && f.failed > 0) {
      reason = "REPORT_INCONSISTENT";
      summary = `file is "${f.status}" but holds ${f.failed} failing test(s)`;
      flag("REPORT_INCONSISTENT", { file: f.file });
    }
    if (reason) {
      fileProblems.set(index, reason);
      problemFiles.push({ file: f.file, status: f.status, reason, summary });
    }
  });

  // --- Per test. A pass only counts when the body actually asserted:
  // `meta.qaAssertions` (written by the Vitest setup) must be an integer >= 1.
  const categories = new Map(snapshot.failures.map((b) => [b.key, b.category]));
  const caseOut = cases.map((c) => {
    const key = `${c.file}::${c.name}`;
    const known = snapshot.keys.has(key);
    let reason = null;
    let summary;
    if (c.kind === "unknown") {
      reason = "UNKNOWN_STATUS";
      summary = `unrecognized result status "${c.status}"`;
    } else if (c.kind === "failed") {
      if (!snapshot.ok) {
        summary = "failing - the baseline could not be read, so it cannot be matched";
      } else if (known) {
        reason = "KNOWN_BASELINE_FAILURE";
        const category = categories.get(key);
        summary = `known baseline failure${category ? ` (${category})` : ""}, still failing - counted, not new`;
      } else {
        reason = "NEW_FAILURE";
        summary = "failing and not in the recorded baseline";
        flag("NEW_FAILURE", { file: c.file, name: c.name });
      }
    } else if (c.kind === "skipped") {
      if (snapshot.ok && known) {
        reason = "BASELINE_TURNED_SKIPPED";
        summary = `known baseline failure now "${c.status}" instead of passing or failing`;
        flag("BASELINE_TURNED_SKIPPED", { file: c.file, name: c.name });
      } else {
        summary = `"${c.status}" - informational only, not gated`;
      }
    } else if (c.assertions === 0) {
      reason = "ZERO_ASSERTIONS";
      summary = "passed with 0 Vitest assertions - review the executed path";
      flag("ZERO_ASSERTIONS", { file: c.file, name: c.name });
    } else if (c.assertions === null) {
      reason = "META_MISSING";
      summary = "passed but the report carries no qaAssertions metadata for it";
      flag("META_MISSING", { file: c.file, name: c.name });
    } else if (c.assertions === INVALID) {
      reason = "META_INVALID";
      summary = "passed but qaAssertions is not a non-negative integer";
      flag("META_INVALID", { file: c.file, name: c.name });
    } else {
      summary = `passed with ${c.assertions} assertion(s)`;
    }
    const fileProblem = fileProblems.get(c.fileIndex);
    if (fileProblem) summary += `; file: ${fileProblem}`;
    return {
      file: c.file,
      name: c.name,
      ...(c.occurrence > 1 ? { occurrence: c.occurrence } : {}),
      status: c.status,
      assertions: typeof c.assertions === "number" ? c.assertions : null,
      reason,
      summary,
    };
  });

  // --- Known debt stays visible: every baseline entry is accounted for.
  const baseline = { known: snapshot.failures.length, stillFailing: 0, fixed: 0, turnedSkipped: 0, missing: 0, byCategory: {} };
  const baselineMissing = [];
  const baselineFixed = [];
  if (snapshot.ok) {
    for (const b of snapshot.failures) {
      const current = byKey.get(b.key);
      if (!current) {
        baseline.missing += 1;
        baselineMissing.push({ file: b.file, name: b.name, category: b.category });
        flag("BASELINE_MISSING", { file: b.file, name: b.name });
      } else if (current.kind === "failed") {
        baseline.stillFailing += 1;
        const category = b.category ?? "UNCATEGORIZED";
        baseline.byCategory[category] = (baseline.byCategory[category] ?? 0) + 1;
      } else if (current.kind === "skipped") {
        baseline.turnedSkipped += 1;
      } else if (current.kind === "passed" && current.assertions >= 1) {
        // Only a real pass retires debt - a zero-assertion or metadata-less
        // "pass" is flagged above and stays debt.
        baseline.fixed += 1;
        baselineFixed.push({ file: b.file, name: b.name, category: b.category });
      }
    }
  }

  // --- Test count guards: catch tests silently disappearing (a file that
  // used to be collected no longer is, or a test was deleted without
  // updating the baseline/meta deliberately).
  if (snapshot.floors.minimumExpectedTotalTests !== null && counts.tests < snapshot.floors.minimumExpectedTotalTests) {
    note("TEST_COUNT_FLOOR", `Total test count dropped: ${counts.tests} < recorded floor ${snapshot.floors.minimumExpectedTotalTests}. Tests may have been silently deleted, or a file failed to collect.`);
  }
  if (snapshot.floors.minimumExpectedFileCount !== null && counts.files < snapshot.floors.minimumExpectedFileCount) {
    note("FILE_COUNT_FLOOR", `Test file count dropped: ${counts.files} < recorded floor ${snapshot.floors.minimumExpectedFileCount}. A test file may have been deleted or excluded.`);
  }

  return { counts, failedFiles, baseline, files: problemFiles, baselineMissing, baselineFixed, cases: caseOut };
}

/**
 * The whole gate in one call.
 *
 * @param {{
 *   snapshotText: string | null   null = the baseline file is missing
 *   snapshotLabel?: string
 *   reportText: string | null     null = vitest wrote no JSON report
 *   exit: { status: number | null, signal: string | null, error?: Error | string | null } | null
 *   root?: string                 repo root, for relative file paths
 *   now?: Date
 * }} input
 * @returns {{ ok: boolean, reasons: Array<{ code: string, count: number, items: object[], details: string[] }>, cases: object[] }}
 */
export function evaluateQaGate({
  snapshotText,
  snapshotLabel = "docs/test-baseline-snapshot.json",
  reportText,
  exit,
  root,
  now = new Date(),
}) {
  const reasons = new Map();
  const reasonFor = (code) => {
    let reason = reasons.get(code);
    if (!reason) reasons.set(code, (reason = { code, items: [], details: [] }));
    return reason;
  };
  const flag = (code, ref) => {
    reasonFor(code).items.push(ref);
  };
  const note = (code, detail) => {
    reasonFor(code).details.push(detail);
  };

  // --- Process facts: a crash is a failure whatever else is on disk.
  const spawnError = exit ? errorText(exit.error) : "vitest exit status is unknown";
  const status = exit ? exit.status : null;
  const signal = exit ? exit.signal ?? null : null;
  if (spawnError) note("ABNORMAL_EXIT", `Failed to spawn vitest: ${spawnError}`);
  if (signal) note("ABNORMAL_EXIT", `vitest was terminated by signal ${signal} (process crash, not a normal test failure).`);
  if (!spawnError && !signal && !Number.isInteger(status)) {
    note("ABNORMAL_EXIT", "vitest did not exit with a status code (process crash, not a normal test failure).");
  }

  // --- Baseline snapshot.
  const snapshot = snapshotText === null || snapshotText === undefined
    ? { ok: false, reason: "BASELINE_MISSING_FILE", detail: `Baseline snapshot not found at ${snapshotLabel}. Cannot evaluate the gate without it.` }
    : parseBaselineSnapshot(snapshotText);
  if (!snapshot.ok) note(snapshot.reason, snapshot.detail);
  const baseline = snapshot.ok
    ? snapshot
    : { failures: [], keys: new Set(), floors: { minimumExpectedTotalTests: null, minimumExpectedFileCount: null } };

  // --- Vitest's own report.
  const parsed = typeof reportText === "string"
    ? parseVitestReport(reportText, root)
    : {
        ok: false,
        reason: "REPORT_MISSING",
        detail:
          "vitest did not produce a JSON report - it likely crashed before running any tests " +
          "(config error, collection failure, etc). Treating this as a gate failure, not a pass, " +
          `since no result can be evaluated.${Number.isInteger(status) ? ` (vitest exit code: ${status})` : ""}`,
      };
  if (!parsed.ok) note(parsed.reason, parsed.detail);

  const view = parsed.ok ? evaluateReport(parsed, baseline, flag, note) : emptyView(baseline.failures.length);

  // --- The exit code must agree with the report it came with: vitest exits 1
  // when anything failed and 0 only when nothing did.
  if (parsed.ok && !spawnError && !signal && Number.isInteger(status)) {
    const failures = view.counts.failed + view.failedFiles;
    if (status === 0 && failures > 0) {
      note("ABNORMAL_EXIT", `vitest exited 0 although its report holds ${failures} failing test(s)/file(s) - an exit code may not contradict the report.`);
    } else if (status !== 0 && failures === 0) {
      note("ABNORMAL_EXIT", `vitest exited ${status} although its report holds no failure - an unhandled error, a config/globalSetup failure, or a crash after the report was written.`);
    } else if (status !== 0 && status !== 1) {
      note("ABNORMAL_EXIT", `vitest exited with unexpected code ${status} (only 0 or 1 is a normal test run).`);
    }
  }

  const ordered = Object.keys(REASON_TITLES).filter((code) => reasons.has(code)).map((code) => reasons.get(code));
  for (const reason of ordered) reason.count = reason.items.length + reason.details.length;

  return {
    ok: ordered.length === 0,
    generatedAt: new Date(now).toISOString(),
    exit: { status, signal },
    floors: baseline.floors,
    counts: view.counts,
    failedFiles: view.failedFiles,
    baseline: view.baseline,
    files: view.files,
    baselineMissing: view.baselineMissing,
    baselineFixed: view.baselineFixed,
    cases: view.cases,
    reasons: ordered,
    reportPath: null,
    vitestVersion: null,
  };
}

/** Records a late failure (the per-case JSON could not be written) on an already-built result. */
export function failResult(result, code, detail) {
  let reason = result.reasons.find((r) => r.code === code);
  if (!reason) result.reasons.push((reason = { code, items: [], details: [], count: 0 }));
  reason.details.push(detail);
  reason.count += 1;
  result.ok = false;
}

/** The sanitized per-case document that is persisted on every run, passing or failing. */
export function buildCasesDocument(result) {
  return {
    schema: CASES_SCHEMA,
    generatedAt: result.generatedAt,
    ok: result.ok,
    vitestVersion: result.vitestVersion,
    vitestExit: { code: result.exit.status, signal: result.exit.signal },
    counts: result.counts,
    baseline: result.baseline,
    reasons: result.reasons.map((r) => ({
      code: r.code,
      count: r.count,
      ...(PERSISTED_DETAILS.has(r.code) && r.details.length > 0 ? { details: r.details } : {}),
    })),
    files: result.files,
    baselineMissing: result.baselineMissing,
    cases: result.cases,
  };
}

/** The summary block, the known-debt note and one section per failure reason. */
export function formatSummary(result) {
  const { counts, baseline, floors } = result;
  const count = (code) => result.reasons.find((r) => r.code === code)?.count ?? 0;
  const show = (value) => (counts ? value : "unknown");
  const floor = (value) => (value === null ? "" : ` (floor: ${value})`);
  const exitText = result.exit.signal
    ? `signal ${result.exit.signal}`
    : Number.isInteger(result.exit.status)
      ? `code ${result.exit.status}`
      : "unknown";
  const categories = Object.entries(baseline.byCategory).map(([category, n]) => `${category} ${n}`);

  const lines = [
    "",
    "========================================",
    "[release-gate] SUMMARY",
    "========================================",
    `Total tests this run   : ${show(counts?.tests)}${floor(floors.minimumExpectedTotalTests)}`,
    `Test files this run    : ${show(counts?.files)}${floor(floors.minimumExpectedFileCount)}`,
    `Passed                 : ${show(counts?.passed)}`,
    `Failed (raw)           : ${show(counts?.failed)}  <- pnpm test will still exit non-zero for this, correctly`,
    `Skipped/pending        : ${show(counts?.skipped)} (informational only - not gated, varies a lot by environment/DB availability)`,
    `Known baseline failures: ${baseline.known} (still failing: ${show(baseline.stillFailing)}) (see docs/TEST_BASELINE.md)`,
    `New failures (not in baseline): ${count("NEW_FAILURE")}`,
    `Fixed since baseline snapshot : ${show(baseline.fixed)}`,
    `Collection errors (file failed to even run): ${count("COLLECTION_ERROR")}`,
    `Baseline failures now suspiciously skipped (not fixed, not failing): ${count("BASELINE_TURNED_SKIPPED")}`,
    `Setup/hook failures (including nested suites): ${count("SETUP_FAILURE")}`,
    `Baseline names missing from this run: ${count("BASELINE_MISSING")}`,
    `Zero Vitest assertions (requires review): ${count("ZERO_ASSERTIONS")}`,
    `Passed without valid assertion metadata: ${count("META_MISSING") + count("META_INVALID")}`,
    `Unknown result statuses: ${count("UNKNOWN_STATUS")}`,
    `vitest exit            : ${exitText}`,
    `Per-case report        : ${result.reportPath ?? "not written"}`,
  ];
  if (categories.length > 0) {
    lines.push(`Known debt still failing by category: ${categories.join(", ")}`);
  }

  if (result.baselineFixed.length > 0) {
    lines.push(
      "",
      "[release-gate] NOTE: some previously-known failures are no longer failing. " +
      "Consider updating docs/test-baseline-snapshot.json to shrink the known-debt list " +
      "ONLY once this has been verified deterministic (see docs/TEST_BASELINE.md):"
    );
    for (const t of result.baselineFixed.slice(0, MAX_LISTED_ITEMS)) lines.push(`  - [${t.file}] ${t.name}`);
    if (result.baselineFixed.length > MAX_LISTED_ITEMS) lines.push(`  ... and ${result.baselineFixed.length - MAX_LISTED_ITEMS} more`);
  }

  let lastTitle = null;
  for (const r of result.reasons) {
    const title = REASON_TITLES[r.code];
    if (title !== lastTitle) {
      lines.push("", `[release-gate] ${title}:`);
      lastTitle = title;
    }
    const listed = [
      ...r.details.map((detail) => `- ${detail}`),
      ...r.items.map((item) => `- [${item.file}]${item.name ? ` ${item.name}` : ""}`),
    ];
    for (const line of listed.slice(0, MAX_LISTED_ITEMS)) lines.push(`  ${line}`);
    if (listed.length > MAX_LISTED_ITEMS) lines.push(`  ... and ${listed.length - MAX_LISTED_ITEMS} more (see the per-case report)`);
  }
  return lines;
}

/** The single PASS or FAIL line; the FAIL line names each reason code with its count. */
export function formatVerdict(result) {
  if (result.ok) {
    return (
      `\n[release-gate] PASS: no failures beyond the ${result.baseline.known} known, pre-existing baseline failures, ` +
      "no collection errors, no setup/hook failures, no silently-vanished tests, no failure-to-skip conversions, " +
      "no zero-assertion passes, and a complete report. This does NOT mean the test suite is green - " +
      "see docs/TEST_BASELINE.md for the outstanding test debt."
    );
  }
  const aggregate = result.reasons.map((r) => `${r.code} (${r.count})`).join(", ");
  return (
    `\n[release-gate] FAIL: ${aggregate}. ` +
    "Fix the underlying issue before pushing/deploying. Do not update the baseline snapshot to " +
    "silence this without first confirming each item is a genuine, understood pre-existing/" +
    "environment issue - never to hide a real regression."
  );
}

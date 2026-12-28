import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { merchantReview } from "./qaMerchant.mjs";

const root = process.cwd();
function suite() {
  return {
    name: resolve(root, "server/payments/merchantQr.test.ts"), status: "passed", qaSuiteError: false,
    assertionResults: [{
      fullName: "private user-provided K SHOP fixtures matches the bank-app sample byte for byte and independently decodes both images",
      status: "passed", meta: { qaAssertions: 6 },
    }],
  };
}
const unit = s => ({ report: { testResults: [s] } });
for (const [label, change] of [
  ["missing", s => s.assertionResults.pop()],
  ["duplicate", s => s.assertionResults.push(...s.assertionResults)],
  ["skipped", s => s.assertionResults[0].status = "pending"],
  ["incomplete", s => s.assertionResults[0].meta.qaAssertions--],
  ["setup error", s => s.qaSuiteError = true],
]) test("reject " + label + " private case", () => {
  const s = suite();
  change(s);
  assert.throws(() => merchantReview(root, unit(s), false, () => "code"));
});

test("hosted gate binds the review to source, dependencies, tests and harness without importing a local case", () => {
  const record = merchantReview(root, unit(suite()), false, () => "code\r\n");
  const remote = suite();
  remote.assertionResults = [];
  const read = file => file.startsWith("docs/") ? JSON.stringify(record) : "code\n";
  assert.deepEqual(merchantReview(root, unit(remote), true, read), record);
  assert.deepEqual(remote.assertionResults, []);
  for (const input of ["server/payments/merchantQr.ts", "server/payments/merchantQr.test.ts",
    "pnpm-lock.yaml", "vitest.qa-unit.config.ts", "scripts/qa-full.mjs"]) {
    assert.throws(() => merchantReview(root, unit(remote), true, f => f === input ? "changed" : read(f)));
  }
  assert.throws(() => merchantReview(root, unit(suite()), true, read));
  for (const patch of [{ status: "failed" }, { assertions: 0 }, { extra: "unexpected" }])
    assert.throws(() => merchantReview(root, unit(remote), true, f =>
      f.startsWith("docs/") ? JSON.stringify({ ...record, ...patch }) : read(f)));
});

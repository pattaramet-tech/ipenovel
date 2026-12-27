import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";

const suite = "server/payments/merchantQr.test.ts";
const name = "private user-provided K SHOP fixtures matches the bank-app sample byte for byte and independently decodes both images";
const inputs = [
  suite, "server/payments/merchantQr.ts", "server/payments/fixtures/merchant-qr.synthetic.json",
  "package.json", "pnpm-lock.yaml", "vitest.config.ts", "vitest.qa-unit.config.ts",
  "vitest.setup.qa.ts", "vitest.setup.database-safety.ts", "scripts/lib/qaReporter.mjs",
  "scripts/lib/qaMerchant.mjs", "scripts/qa-full.mjs", "scripts/release-gate-check.mjs",
];

// This is a review record, not a replacement Vitest result. The PR reviewer
// must compare changes to this record with a fresh, successful local run.
// Nothing derived from either merchant payload is persisted.
export function merchantReview(root, unit, hosted, read = f => readFileSync(join(root, f), "utf8")) {
  const matches = unit.report.testResults.filter(s => relative(root, s.name).replaceAll("\\", "/") === suite);
  if (matches.length !== 1 || matches[0].qaSuiteError !== false || matches[0].status !== "passed")
    throw Error("Missing or failed merchant suite");
  const cases = matches[0].assertionResults.filter(t => t.fullName.trim() === name);
  const digest = createHash("sha256");
  for (const file of inputs)
    digest.update(file).update("\0").update(read(file).replaceAll("\r\n", "\n")).update("\0");
  const record = { sourceSha256: digest.digest("hex"), file: suite, name, status: "passed", assertions: 6 };
  if (hosted) {
    if (cases.length || !isDeepStrictEqual(JSON.parse(read("docs/qa-merchant-review.json")), record))
      throw Error("Missing or stale local K SHOP review. Re-run locally and review the new record.");
  } else if (cases.length !== 1 || cases[0].status !== "passed" || cases[0].meta?.qaAssertions !== 6) {
    throw Error("Expected one real K SHOP comparison with six assertions");
  }
  return record;
}

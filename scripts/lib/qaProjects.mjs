import { readFileSync } from "node:fs";

export const inventory = name => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
export const financial = inventory("qaFinancialFiles.json");
export const legacy = inventory("qaLegacyDbFiles.json");
// These five checks belong to the DB-free suite and are also repeated by the
// financial harness for continuity. Count each once in the full baseline.
export const repeated = [
  "server/ocr-slip-e2e.test.ts",
  "server/ocr-slip-hardening.test.ts",
  "server/ocr-slip-integration.test.ts",
  "server/wallet-checkout-atomicity.test.ts",
  "server/wallet-rollback.test.ts",
];
export const scratch = {
  "server/workspace/authorRead.sql.test.ts": 1,
  "server/workspace/authorEditorial.sql.test.ts": 3,
};
export const dbCases = [
  ...Object.keys(financial).filter(f => !f.endsWith(".integration.test.ts") && !repeated.includes(f)),
  ...Object.keys(legacy), ...Object.keys(scratch),
];
if (new Set(dbCases).size !== dbCases.length || repeated.some(f => !financial[f])) {
  throw Error("Overlapping or incomplete QA inventory");
}

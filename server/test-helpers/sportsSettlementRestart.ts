// Isolated SQL integration harness only. No inherited application configuration.
import { readFileSync } from "node:fs";
import { assertSettlementGate } from "../sportsAutomation/settlementGate";
import { closeTestDb, ensureVerifiedTestDb } from "./testDb";
import type { SettlementConfig } from "../sportsAutomation/settlementWorker";
import type { Fixture } from "../sportsAutomation/footballData";

async function run() {
  const {
    config,
    fixture,
    now,
  }: { config: Omit<SettlementConfig, "read">; fixture: Fixture; now: number } =
    JSON.parse(readFileSync(0, "utf8"));
  assertSettlementGate(process.env, config.bindings[0].kind);
  const db = await ensureVerifiedTestDb();
  const app = await import("../db");
  app.__setDbForTests(db);
  Date.now = () => now;
  const poll = app.createSportsSettlementWorker({
    ...config,
    read: async () => [fixture],
  });
  const [outcome] = await poll();
  console.log("R1:" + outcome.state);
}
run()
  .catch(() => {
    process.exitCode = 1;
  })
  .finally(closeTestDb);

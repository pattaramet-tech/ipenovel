// Local/CI only. Run with Node 24 and pnpm exec tsx scripts/qualify-sports-transition.ts
// Requires the pinned baseline tree (checkout with fetch-depth: 0). Uses no server, HTTP or SQL credentials.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { createMonitor } from "../server/sportsAutomation/monitor";
import { example } from "../server/sportsAutomation/demo";
import {
  storageIdentity,
  storageWitness,
} from "../server/sportsAutomation/simulationStorage";
import type { League } from "../server/sportsAutomation/footballData";

const base = "d22bd4cc46877ff24fbb3d6c7757ff4baf3ad65f";
assert.equal(Number(process.versions.node.split(".")[0]), 24);
const head = execFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
if (process.env.GITHUB_ACTIONS === "true") {
  assert.equal(head, process.env.QA_HEAD, "Unexpected candidate revision");
}
const tmp = join(process.cwd(), "tmp");
mkdirSync(tmp, { recursive: true });
const work = mkdtempSync(join(tmp, "sports-compat-"));
const archive = join(work, "baseline.tar");
execFileSync("git", [
  "archive",
  "--format=tar",
  "--output=" + archive,
  base,
  "server",
  "shared",
  "scripts",
  "drizzle",
  "package.json",
  "tsconfig.json",
]);
execFileSync("tar", ["-xf", archive, "-C", work]);
const old = await import(
  pathToFileURL(join(work, "server/sportsAutomation/monitor.ts")).href
);
const path = join(work, "sim-stage-check.sqlite");
const proof = join(work, "approval");
const boot = randomUUID();
const database = createHash("sha256").update(randomUUID()).digest("hex");
const { initial, fixtures, settings } = example();
const calls: League[] = [];
const feed = async (league: League) => {
  calls.push(league);
  return fixtures.filter(x => x.competition.code === league);
};
const source = async () => ({ snapshot: initial, rewarded: [] as number[] });
const a = new DatabaseSync(path);
const blue = old.createMonitor(a, source, feed, settings);
blue.emergencyStop(1);
const b = new DatabaseSync(path);
const permit = storageWitness(b, database, proof, boot);
const green = createMonitor(
  b,
  source,
  feed,
  settings,
  Date.now,
  () => false,
  permit
);
green.watchScheduler(() => true);
assert(green.status().halted);
assert.throws(() => green.setEnabled(true, green.status().version, 1));
green.releaseStop(green.status().version, 1);
assert(!blue.status().enabled && !blue.status().halted);
assert.throws(() => green.setEnabled(true, green.status().version, 1));
green.emergencyStop(1);
assert(blue.status().halted);
assert.throws(() => blue.setEnabled(true, blue.status().version, 1));
blue.stop();
a.close();
green.releaseStop(green.status().version, 1);
assert.equal(calls.length, 0);

const canonical = storageIdentity(path, database, boot);
writeFileSync(proof, canonical);
assert(permit());
assert(!storageWitness(b, "0".repeat(64), proof, boot)());
assert(!storageWitness(b, database, proof, randomUUID())());
const other = join(work, "other");
mkdirSync(other);
const duplicate = join(other, "sim-stage-check.sqlite");
copyFileSync(path, duplicate);
const c = new DatabaseSync(duplicate);
const split = storageWitness(c, database, proof, boot);
assert(!split());
const isolated = createMonitor(
  c,
  source,
  feed,
  settings,
  Date.now,
  () => false,
  split
);
assert.throws(() => isolated.setEnabled(true, isolated.status().version, 1));
isolated.stop();
c.close();
green.setEnabled(true, green.status().version, 1);
for (let i = 0; i < 100 && green.status().history[0]?.kind !== "complete"; i++)
  await wait(20);
assert.equal(green.status().history[0]?.kind, "complete");
assert.deepEqual([...calls].sort(), ["BL1", "CL", "FL1", "PD", "PL", "SA"]);
writeFileSync(proof, "0".repeat(64));
assert(!green.ready());
await assert.rejects(green.poll(1), /Disabled/);
green.emergencyStop(1);
green.stop();
b.close();
const reopened = new DatabaseSync(path);
const rollback = old.createMonitor(reopened, source, feed, settings);
rollback.resume();
assert(rollback.status().halted);
assert(!rollback.status().enabled);
assert(
  rollback.status().history.some((e: { kind: string }) => e.kind === "complete")
);
assert.equal(
  reopened.prepare("PRAGMA integrity_check").get()?.integrity_check,
  "ok"
);
assert.equal(calls.length, 6);
rollback.stop();
reopened.close();
console.log(
  JSON.stringify({
    suite: "sports-mixed-version",
    base,
    head,
    legacyRollback: true,
    splitRejected: true,
    calls: calls.length,
    leagues: calls,
    status: "passed",
  })
);

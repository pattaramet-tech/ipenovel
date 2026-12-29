import type { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";
import { mkdirSync, realpathSync, lstatSync, existsSync } from "node:fs";
import { worker, interval, type FetchSeason } from "./worker";
import { snapshot, minute, type Policy, type Snapshot } from "./engine";
import { leagues } from "./footballData";

// Vite 5 misclassifies node:sqlite as a third-party dependency.
const sqlite = createRequire(import.meta.url)(
  "node:sqlite"
) as typeof import("node:sqlite");
export function memorySandbox() {
  return new sqlite.DatabaseSync(":memory:");
}

type Settings = Omit<Policy, "now" | "observeOnLink">;
type Tick = Awaited<ReturnType<ReturnType<typeof worker>>>;
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Only fixed, per-user local simulation files. No connection strings or arbitrary paths.
export function openSandbox(profile: string) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(profile))
    throw Error("Invalid simulation name");
  const dir = join(homedir(), ".ipenovel-sport-sim");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rel = relative(realpathSync(resolve(".")), realpathSync(dir));
  if (
    lstatSync(dir).isSymbolicLink() ||
    (!isAbsolute(rel) && !rel.startsWith(".."))
  )
    throw Error("Unsafe simulation directory");
  const path = join(dir, "sim-" + profile + ".sqlite");
  if (
    existsSync(path) &&
    (lstatSync(path).isSymbolicLink() ||
      !lstatSync(path).isFile() ||
      lstatSync(path).nlink !== 1)
  )
    throw Error("Unsafe simulation file");
  return new sqlite.DatabaseSync(path);
}

function transaction<T>(db: DatabaseSync, fn: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// Persist only anonymous state plus the decision trail. No network I/O inside a transaction.
export function automation(
  db: DatabaseSync,
  initial: Snapshot,
  read: FetchSeason,
  settings: Settings
) {
  const seed = snapshot.parse(initial);
  if (
    seed.asOf ||
    seed.observations.length ||
    seed.grants.length ||
    seed.settlements.length
  )
    throw Error("Start from a clean simulation seed");
  const config = structuredClone(settings);
  const fingerprint = hash({ seed, config });
  db.exec(`CREATE TABLE IF NOT EXISTS sim_checkpoint (
    id INTEGER PRIMARY KEY CHECK(id=1), fingerprint TEXT NOT NULL,
    revision INTEGER NOT NULL, state TEXT NOT NULL, digest TEXT NOT NULL,
    owner TEXT, lease INTEGER, attempted INTEGER);
    CREATE TABLE IF NOT EXISTS sim_history (
    revision INTEGER PRIMARY KEY, sampled TEXT UNIQUE NOT NULL, summary TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sim_results (
    external_id INTEGER PRIMARY KEY, match_id INTEGER UNIQUE NOT NULL, score TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sim_grants (
    vote_id INTEGER PRIMARY KEY, match_id INTEGER NOT NULL, actor INTEGER NOT NULL,
    reward TEXT NOT NULL, UNIQUE(match_id,actor));`);
  db.prepare(
    "INSERT OR IGNORE INTO sim_checkpoint(id,fingerprint,revision,state,digest) VALUES(1,?,0,?,?)"
  ).run(fingerprint, JSON.stringify(seed), hash(seed));
  return async (time = new Date()) => {
    const ms = time.getTime(),
      owner = randomUUID();
    if (!Number.isFinite(ms)) throw Error("Invalid poll time");
    const { state, revision } = transaction(db, () => {
      const row = db.prepare("SELECT * FROM sim_checkpoint WHERE id=1").get()!;
      if (row.fingerprint !== fingerprint)
        throw Error("Changed simulation input");
      if (row.owner && Number(row.lease) > ms) throw Error("Concurrent poll");
      if (row.attempted !== null && ms - Number(row.attempted) < interval)
        throw Error("Poll too early");
      const stored: unknown = JSON.parse(String(row.state));
      if (hash(stored) !== row.digest) throw Error("Invalid checkpoint");
      const state = snapshot.parse(stored);
      if (row.owner) state.observations = []; // interrupted fetch invalidates earlier confirmations
      db.prepare(
        "UPDATE sim_checkpoint SET owner=?,lease=?,attempted=? WHERE id=1"
      ).run(owner, ms + 3 * minute, ms);
      return { state, revision: Number(row.revision) };
    });
    const before = state.grants.length,
      settled = state.settlements.length;
    const result = await worker(state, read, {
      ...config,
      observeOnLink: true,
    })(time);
    const active = eligible(result);
    const audit = {
      mode: result.mode,
      errors: result.errors,
      active,
      actions: result.actions.filter(a => a.action !== "skip"),
    };
    transaction(db, () => {
      const changed = db
        .prepare(
          "UPDATE sim_checkpoint SET revision=revision+1,state=?,digest=?,owner=NULL,lease=NULL WHERE id=1 AND owner=? AND revision=?"
        )
        .run(JSON.stringify(result.state), hash(result.state), owner, revision);
      if (changed.changes !== 1) throw Error("Lost simulation lease");
      const finish = db.prepare("INSERT INTO sim_results VALUES(?,?,?)");
      const grant = db.prepare("INSERT INTO sim_grants VALUES(?,?,?,?)");
      for (const g of result.state.settlements.slice(settled))
        finish.run(g.externalId, g.matchId, g.score);
      for (const g of result.state.grants.slice(before))
        grant.run(g.voteId, g.matchId, g.userId, JSON.stringify(g.reward));
      db.prepare("INSERT INTO sim_history VALUES(?,?,?)").run(
        revision + 1,
        result.now,
        JSON.stringify(audit)
      );
    });
    return { ...result, active, revision: revision + 1 };
  };
}

// An open flag alone never authorizes a vote. Missing feeds, holds and finals cannot qualify.
function eligible(tick: Tick) {
  const accepted = new Set(
    tick.actions
      .filter(
        a =>
          a.action === "open" ||
          a.action === "create" ||
          a.action === "reschedule" ||
          a.reason === "unchanged" ||
          a.action === "link"
      )
      .map(a => a.externalId)
  );
  for (const a of tick.actions)
    if (["hold", "observe", "settle", "close"].includes(a.action))
      accepted.delete(a.externalId);
  const ids = new Set(
    tick.state.links
      .filter(
        l =>
          accepted.has(l.externalId) &&
          leagues.some(code => code === l.league && !tick.errors.includes(code))
      )
      .map(l => l.matchId)
  );
  return tick.state.matches
    .filter(
      m =>
        ids.has(m.id) &&
        m.active &&
        m.status === "open" &&
        m.kickoff &&
        Date.parse(tick.now) <
          Math.min(Date.parse(m.deadline), Date.parse(m.kickoff))
    )
    .map(m => m.id);
}

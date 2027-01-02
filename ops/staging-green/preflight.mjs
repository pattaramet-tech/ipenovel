// Cold start only. Authorizations and reviewed snapshots come from outside the app.
import { createHash } from "node:crypto";
import {
  lstatSync,
  readFileSync as read,
  readdirSync,
  realpathSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import mysql from "mysql2/promise";
import { databaseIdentityFingerprint } from "../../scripts/lib/databaseIdentity.mjs";
const sha = x => createHash("sha256").update(x).digest("hex");
const digest = x => sha(JSON.stringify(x));
const data = "/root/.ipenovel-sport-sim",
  proof = "/run/ipenovel-sports",
  review = "/run/ipe-green-review";
const hex = /^[0-9a-f]{64}$/;
const check = ok => {
  if (!ok) throw Error("Rejected");
};
let step = "runtime";
function stat(path, dir = false) {
  const s = lstatSync(path, { bigint: true });
  check(
    realpathSync(path) === path &&
      (dir ? s.isDirectory() : s.isFile() && s.nlink === 1n && s.size > 0n)
  );
  return s;
}
function mounts() {
  const rows = read("/proc/self/mountinfo", "utf8")
      .trim()
      .split("\n")
      .map(l => l.split(" ")),
    seen = new Set();
  for (const path of [data, proof, review]) {
    stat(path, true);
    const matches = rows.filter(r => r[4] === path);
    check(matches.length === 1 && !rows.some(r => r[4].startsWith(path + "/")));
    const r = matches[0];
    check(r[5].split(",").includes(path === data ? "rw" : "ro"));
    check(["ext4", "xfs", "btrfs"].includes(r[r.indexOf("-") + 1]));
    seen.add(r[2] + ":" + r[3]);
  }
  check(seen.size === 3 && readdirSync(proof).length === 0);
}
function sqlite(path, p) {
  const s = stat(path);
  check(String(s.dev) === p.dev && String(s.ino) === p.ino);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const ok = db.prepare("PRAGMA integrity_check").all();
    check(
      ok.length === 1 &&
        ok[0].integrity_check === "ok" &&
        !db.prepare("PRAGMA foreign_key_check").get()
    );
    const rows = db.prepare("SELECT id,body,policy FROM sport_review").all();
    check(
      rows.length === 1 && rows[0].id === 1 && digest(rows[0]) === p.reviewHash
    );
    const state = JSON.parse(rows[0].body),
      votes = state.trial?.seed?.votes;
    check(
      state.halted === true &&
        state.enabled === false &&
        !state.owner &&
        !state.pollTerm
    );
    check(
      Array.isArray(votes) &&
        votes.length >= 96 &&
        votes.length === p.votes &&
        digest(votes) === p.voteHash
    );
    const events = db
      .prepare(
        "SELECT id,at,actor,kind,match_id,stamp FROM sport_events ORDER BY id LIMIT 501"
      )
      .all();
    check(
      events.length === 500 &&
        events.at(-1).kind === "halted" &&
        digest(events) === p.eventsHash
    );
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sport_scheduler'"
        )
        .get()
    )
      check(!db.prepare("SELECT 1 FROM sport_scheduler LIMIT 1").get());
    else check(p.allowNewLeaseTable === true);
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
}
async function journal(raw, p) {
  const entries = JSON.parse(
    read("drizzle/meta/_journal.json", "utf8")
  ).entries;
  check(entries.length >= 91);
  const conn = await mysql.createConnection({
    uri: raw,
    connectTimeout: 4500,
    multipleStatements: false,
  });
  try {
    await conn.query("START TRANSACTION READ ONLY");
    const [rows] = await conn.query({
      sql: "SELECT id, created_at, hash FROM __drizzle_migrations ORDER BY id",
      timeout: 5000,
    });
    check(
      entries.length === rows.length &&
        digest(rows.map(r => [String(r.id), String(r.created_at), r.hash])) ===
          p.journalHash
    );
    for (const [i, e] of entries.entries()) {
      check(e.idx === i && /^[0-9]{4}_[a-zA-Z0-9_-]+$/.test(e.tag));
      check(
        String(rows[i].created_at) === String(e.when) &&
          rows[i].hash === sha(read("drizzle/" + e.tag + ".sql"))
      );
    }
    await conn.rollback();
  } finally {
    conn.destroy();
  }
}
async function run() {
  const e = process.env;
  check(
    process.platform === "linux" && process.versions.node.split(".")[0] === "24"
  );
  check(
    process.cwd() === "/app" &&
      e.HOME === "/root" &&
      process.argv[1] === "/app/dist/index.js"
  );
  check(
    e.DEPLOYMENT_ENVIRONMENT === "production-staging" &&
      e.NODE_ENV === "production" &&
      e.SPORTS_SIM_STAGING === "1" &&
      e.SPORTS_SIM_LOCAL === "0"
  );
  check(
    e.SPORTS_AUTO_STOP === "1" && e.STAGING_PROXY_WITHDRAWAL_ENABLED === "0"
  );
  for (const key of [
    "ENABLED",
    "SYNC_ENABLED",
    "MATCHDAY_ENABLED",
    "SETTLE_ENABLED",
    "POINTS_ENABLED",
    "COUPONS_ENABLED",
    "SHADOW",
  ])
    check(e["SPORTS_AUTO_" + key] === "0");
  step = "mounts";
  mounts();
  step = "review";
  const file = review + "/halted.json",
    st = stat(file);
  check(st.uid === 0n && !(st.mode & 0o022n) && st.size <= 16384n);
  const p = JSON.parse(read(file, "utf8"));
  const fresh = () =>
    Number.isSafeInteger(p.checkedAt) &&
    p.checkedAt <= Date.now() &&
    Date.now() - p.checkedAt < 300000;
  check(
    fresh() &&
      p.version === 1 &&
      p.scope === "production-staging" &&
      p.archiveVerified === true &&
      hex.test(p.archiveHash)
  );
  check(p.boot === read("/proc/sys/kernel/random/boot_id", "utf8").trim());
  check(
    /^[a-f0-9]{40}$/.test(p.revision) &&
      p.revision === e.SOURCE_COMMIT &&
      read("/app/green.revision", "utf8") === p.revision
  );
  check(
    sha(read("dist/index.js")) === p.serverHash &&
      sha(read("dist/migrate.mjs")) === p.runnerHash
  );
  step = "target";
  const raw = e.DATABASE_URL,
    url = new URL(raw),
    id = databaseIdentityFingerprint(raw);
  check(
    url.protocol === "mysql:" &&
      /^\/[a-zA-Z0-9_-]{1,64}$/.test(url.pathname) &&
      !url.hash &&
      !url.search &&
      !raw.includes("\\") &&
      raw.trim() === raw
  );
  check(
    id === p.database &&
      id === e.PRODUCTION_STAGING_DB_FINGERPRINT &&
      hex.test(e.PRODUCTION_DB_FINGERPRINT) &&
      id !== e.PRODUCTION_DB_FINGERPRINT
  );
  const profile = JSON.parse(e.SPORTS_SIM_SETTINGS).profile;
  check(
    typeof profile === "string" &&
      /^[a-z][a-z0-9-]{0,32}$/.test(profile) &&
      sha(e.SPORTS_SIM_SETTINGS) === p.settingsHash
  );
  const path =
    data + "/sim-stage-" + sha(id + ":" + profile).slice(0, 40) + ".sqlite";
  step = "sqlite";
  sqlite(path, p);
  step = "journal";
  await journal(raw, p);
  step = "recheck";
  mounts();
  sqlite(path, p);
  check(fresh() && digest(p) === digest(JSON.parse(read(file, "utf8"))));
}
try {
  await run();
  console.info("[green-preflight] PASS");
} catch {
  console.error("[green-preflight] HOLD " + step);
  process.exit(78);
}

import { z } from "zod";
import {
  databaseIdentityFingerprint,
  normalizeDatabaseIdentityFingerprint as normalize,
} from "../../scripts/lib/databaseIdentity.mjs";
import { reward } from "./engine";
import { leagues } from "./footballData";
import { createHash } from "node:crypto";
import { readFileSync, lstatSync, writeFileSync } from "node:fs";

const positive = z.number().int().positive().max(2147483647);
const league = z.enum(leagues);
const settings = z
  .object({
    activationId: z.string().uuid(),
    artifact: z.string().regex(/^[0-9a-f]{64}$/),
    validUntil: z.iso.datetime(),
    revision: z.string().regex(/^[0-9a-f]{40}$/),
    season: z.number().int().min(2000).max(2099),
    mappings: z
      .array(
        z.object({ league, localId: positive, externalId: positive }).strict()
      )
      .max(800),
    bindings: z
      .array(
        z
          .object({
            league,
            matchId: positive,
            externalId: positive,
            kind: z.enum(["points", "coupon"]),
          })
          .strict()
      )
      .max(3),
    rounds: z
      .array(
        z
          .object({
            league,
            fixtureIds: z.array(positive).min(1).max(64),
            cost: z.string().regex(/^\d{1,8}(?:\.\d{1,2})?$/),
            reward,
            leadMinutes: z.literal(30),
          })
          .strict()
      )
      .max(6),
  })
  .strict();
function distinct(list: (number | string)[]) {
  if (list.length !== new Set(list).size) throw Error("Ambiguous sports scope");
}
export function activationPlan(env: NodeJS.ProcessEnv) {
  const e = env,
    scope = e.DEPLOYMENT_ENVIRONMENT;
  const flag = (key: string) => {
    const raw = e["SPORTS_AUTO_" + key];
    if (raw !== undefined && raw !== "1" && raw !== "0")
      throw Error("Invalid sports switch");
    return raw === "1";
  };
  const enabled = flag("ENABLED");
  if (!enabled) return null;
  const sync = flag("SYNC_ENABLED"),
    matchday = flag("MATCHDAY_ENABLED"),
    settle = flag("SETTLE_ENABLED"),
    points = flag("POINTS_ENABLED"),
    coupon = flag("COUPONS_ENABLED"),
    shadow = flag("SHADOW");
  if (
    e.NODE_ENV !== "production" ||
    !["production", "production-staging"].includes(scope ?? "") ||
    e.TEST_DATABASE_URL !== undefined ||
    [e.SPORTS_SIM_LOCAL, e.SPORTS_SIM_STAGING, e.SPORTS_SIM_UAT].some(
      x => x !== undefined && x !== "0"
    ) ||
    !sync ||
    e.SPORTS_AUTO_STOP !== "0"
  )
    throw Error("Invalid deployment");
  if (
    (shadow && (matchday || settle || points || coupon)) ||
    (!shadow && (scope !== "production" || (!matchday && !settle))) ||
    settle !== (points || coupon)
  )
    throw Error("Invalid activation phase");
  const prod = normalize(e.PRODUCTION_DB_FINGERPRINT),
    stage = normalize(e.PRODUCTION_STAGING_DB_FINGERPRINT);
  const raw = e.DATABASE_URL ?? "",
    url = new URL(raw),
    schema = url.pathname.slice(1);
  const identity = scope === "production" ? prod : stage;
  if (
    !prod ||
    !stage ||
    prod === stage ||
    !identity ||
    url.protocol !== "mysql:" ||
    !url.hostname ||
    url.search ||
    url.hash ||
    /[\\\s]/.test(raw) ||
    !raw.endsWith("/" + schema) ||
    !/^\w[\w-]{0,63}$/.test(schema) ||
    url.pathname !== "/" + schema ||
    schema === "ipenovel_test" ||
    databaseIdentityFingerprint(raw) !== identity
  )
    throw Error("Unverified sports database");
  const cfg = settings.parse(JSON.parse(e.SPORTS_AUTO_PLAN ?? "{}"));
  if (
    cfg.revision !== e.SOURCE_COMMIT ||
    Date.parse(cfg.validUntil) <= Date.now() ||
    Date.parse(cfg.validUntil) - Date.now() > 24 * 3600000 ||
    matchday !== cfg.rounds.length > 0 ||
    settle !== cfg.bindings.length > 0
  )
    throw Error("Wrong revision or scope");
  distinct(cfg.bindings.map(b => b.matchId));
  distinct(cfg.rounds.map(b => b.league));
  distinct([
    ...cfg.bindings.map(b => b.externalId),
    ...cfg.rounds.flatMap(b => b.fixtureIds),
  ]);
  distinct(cfg.mappings.map(m => m.league + ":" + m.localId));
  distinct(cfg.mappings.map(m => m.league + ":" + m.externalId));
  for (const b of [...cfg.bindings, ...cfg.rounds]) {
    if (cfg.mappings.filter(m => m.league === b.league).length < 2)
      throw Error("Missing mapping");
  }
  for (const b of cfg.bindings)
    if (b.kind === "points" ? !points : !coupon) throw Error("Reward disabled");
  const flags = { enabled, sync, matchday, settle, points, coupon, shadow };
  const digest = createHash("sha256")
    .update(JSON.stringify([identity, cfg, flags]))
    .digest("hex");
  return { cfg, flags, schema, digest, identity };
}
export type Plan = NonNullable<ReturnType<typeof activationPlan>>;
// One dedicated persistent mount shared across replicas. An absent permit or unreadable latch always denies work.
const root = "/var/lib/ipenovel-sports";
export function assertPermit(plan: Plan) {
  const permit = root + "/permit";
  if (
    !lstatSync(root).isDirectory() ||
    !readFileSync("/proc/self/mountinfo", "utf8")
      .split("\n")
      .some(row => row.split(" ")[4] === root) ||
    !lstatSync(permit).isFile() ||
    readFileSync(permit, "utf8").trim() !== plan.digest
  )
    throw Error("Missing sports permit");
  try {
    lstatSync(root + "/STOP");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  throw Error("Sports stopped");
}
export function latchStop() {
  if (!lstatSync(root).isDirectory()) throw Error("Missing latch storage");
  try {
    writeFileSync(root + "/STOP", new Date().toISOString(), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
}

const runtimeDigest =
  process.env.SPORTS_AUTO_ENABLED === "1" &&
  process.env.NODE_ENV === "production"
    ? (() => {
        try {
          return createHash("sha256")
            .update(readFileSync(process.argv[1]))
            .digest("hex");
        } catch {
          return undefined;
        }
      })()
    : undefined;
export function currentPlan(plan: Plan) {
  const now = activationPlan(process.env);
  if (
    !now ||
    now.digest !== plan.digest ||
    now.cfg.artifact !== runtimeDigest ||
    now.identity !== plan.identity ||
    now.schema !== plan.schema
  )
    throw Error("Sports plan changed");
  assertPermit(now);
  return now;
}

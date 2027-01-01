import {
  databaseIdentityFingerprint,
  normalizeDatabaseIdentityFingerprint,
} from "../../scripts/lib/databaseIdentity.mjs";
import { count, eq, inArray, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/mysql2";
import {
  sportsCompetitions as c,
  sportsCompetitionTeams as ct,
  sportsTeams as t,
  sportsMatches as m,
  sportsMatchVotes as v,
  sportsMatchRewards as g,
} from "../../drizzle/schema";
import { type Mapping, project, type Catalog } from "./catalog";
import { leagueOf } from "./footballData";
import type { Snapshot } from "./engine";

type Reader = ReturnType<typeof drizzle>;
export type SportsSource = { snapshot: Snapshot; rewarded: number[] };
export function localTarget(env: NodeJS.ProcessEnv) {
  if (
    env.NODE_ENV !== "development" ||
    env.SPORTS_SIM_LOCAL !== "1" ||
    (env.SPORTS_SIM_STAGING !== undefined && env.SPORTS_SIM_STAGING !== "0") ||
    (env.DEPLOYMENT_ENVIRONMENT && env.DEPLOYMENT_ENVIRONMENT !== "local")
  )
    return false;
  try {
    const url = new URL(env.DATABASE_URL ?? "");
    return (
      url.protocol === "mysql:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      url.pathname === "/ipenovel_test" &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

// The production-staging startup check also runs before application migrations.
// Repeat the identity check here independently, before any sports read or timer.
export function simulationTarget(env: NodeJS.ProcessEnv) {
  if (localTarget(env))
    return { schema: "ipenovel_test", scope: "admin" } as const;
  if (
    env.NODE_ENV !== "production" ||
    env.DEPLOYMENT_ENVIRONMENT !== "production-staging" ||
    env.SPORTS_SIM_STAGING !== "1" ||
    // Refuse a mixed simulation/settlement configuration, even with only one switch on.
    [
      env.SPORTS_AUTO_ENABLED,
      env.SPORTS_AUTO_SETTLE_ENABLED,
      env.SPORTS_AUTO_POINTS_ENABLED,
      env.SPORTS_AUTO_COUPONS_ENABLED,
    ].some(flag => flag !== undefined && flag !== "0") ||
    (env.SPORTS_SIM_LOCAL !== undefined && env.SPORTS_SIM_LOCAL !== "0")
  )
    return;
  try {
    const raw = env.DATABASE_URL ?? "";
    const url = new URL(raw);
    const schema = url.pathname.slice(1);
    if (
      url.protocol !== "mysql:" ||
      !url.hostname ||
      url.search ||
      url.hash ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(schema) ||
      raw.includes("\\") ||
      raw.trim() !== raw
    )
      return;
    const expected = normalizeDatabaseIdentityFingerprint(
      env.PRODUCTION_STAGING_DB_FINGERPRINT
    );
    const production = normalizeDatabaseIdentityFingerprint(
      env.PRODUCTION_DB_FINGERPRINT
    );
    if (
      !expected ||
      !production ||
      expected === production ||
      databaseIdentityFingerprint(raw) !== expected
    )
      return;
    return { schema, scope: "staging", identity: expected } as const;
  } catch {
    return;
  }
}

// The adapter verifies the active schema on the application pool for every read. No SELECT * or application writes.
// Aggregate votes before crossing the database boundary, never retaining account identifiers.
export async function readSportsSource(
  db: Reader,
  mappings: Mapping[],
  expectedSchema = "ipenovel_test",
  beforeCommit?: () => void
): Promise<SportsSource> {
  return db.transaction(
    afterRead(async tx => {
      const [identity] = await tx.execute(sql`SELECT DATABASE() AS dbname`);
      if (
        (identity as unknown as { dbname: string }[])[0]?.dbname !==
        expectedSchema
      )
        throw Error("Wrong simulation database");
      const competitions = (
        await tx
          .select({ id: c.id, code: c.code, isActive: c.isActive })
          .from(c)
          .where(eq(c.isActive, true))
      ).filter(row => leagueOf(row.code));
      const ids = competitions.map(x => x.id);
      if (!ids.length)
        return {
          snapshot: project(
            {
              competitions,
              teams: [],
              memberships: [],
              matches: [],
              votes: [],
            },
            []
          ),
          rewarded: [],
        };
      const teams = await tx
        .select({ id: t.id, name: t.name, isActive: t.isActive })
        .from(t)
        .where(eq(t.isActive, true));
      const memberships = await tx
        .select({ teamId: ct.teamId, competitionId: ct.competitionId })
        .from(ct)
        .where(inArray(ct.competitionId, ids));
      const rows = await tx
        .select({
          id: m.id,
          competitionId: m.competitionId,
          homeTeamId: m.homeTeamId,
          awayTeamId: m.awayTeamId,
          matchStartAt: sql<number | null>`UNIX_TIMESTAMP(${m.matchStartAt})`,
          voteDeadlineAt: sql<number>`UNIX_TIMESTAMP(${m.voteDeadlineAt})`,
          status: m.status,
          result: m.result,
          isActive: m.isActive,
          voteCostPoints: m.voteCostPoints,
          rewardKind: m.rewardKind,
          rewardPointsAmount: m.rewardPointsAmount,
          rewardDiscountType: m.rewardDiscountType,
          rewardDiscountValue: m.rewardDiscountValue,
          rewardMinPurchaseAmount: m.rewardMinPurchaseAmount,
          rewardCouponExpiresAt: sql<
            number | null
          >`UNIX_TIMESTAMP(${m.rewardCouponExpiresAt})`,
        })
        .from(m)
        .where(inArray(m.competitionId, ids))
        .orderBy(m.id)
        .limit(6001);
      // Compare instants independently of Windows and SQL session time zones.
      const instant = (seconds: number | null) =>
        seconds == null ? null : new Date(Number(seconds) * 1000);
      if (
        rows.some(
          r =>
            r.voteDeadlineAt == null ||
            !Number.isFinite(Number(r.voteDeadlineAt))
        )
      )
        throw Error("Missing vote deadline");
      const matches = rows.map(r => ({
        ...r,
        matchStartAt: instant(r.matchStartAt),
        voteDeadlineAt: instant(r.voteDeadlineAt)!,
        rewardCouponExpiresAt: instant(r.rewardCouponExpiresAt),
      }));
      if (matches.length > 6000) throw Error("Simulation match limit");
      const live = matches
        .filter(x => x.status === "open" || x.status === "closed")
        .map(x => x.id);
      if (!live.length)
        return {
          snapshot: project(
            { competitions, teams, memberships, matches, votes: [] },
            mappings
          ),
          rewarded: [],
        };
      const grouped = await tx
        .select({
          matchId: v.matchId,
          prediction: v.prediction,
          status: v.status,
          n: count(),
        })
        .from(v)
        .where(inArray(v.matchId, live))
        .groupBy(v.matchId, v.prediction, v.status)
        .orderBy(v.matchId, v.prediction, v.status);
      const awarded = await tx
        .selectDistinct({ matchId: g.matchId })
        .from(g)
        .where(inArray(g.matchId, live));
      const votes: Catalog["votes"] = [];
      for (const { n, ...row } of grouped) {
        if (votes.length + n > 50000) throw Error("Simulation ballot limit");
        for (let i = 0; i < n; i++) {
          const id = votes.length + 1;
          votes.push({ ...row, id, userId: id });
        }
      }
      return {
        snapshot: project(
          { competitions, teams, memberships, matches, votes },
          mappings
        ),
        rewarded: awarded.map(a => a.matchId),
      };
    }, beforeCommit),
    { isolationLevel: "repeatable read", accessMode: "read only" }
  );
}

// Mark the boundary before Drizzle takes over COMMIT, including empty
// catalog returns. A lost acknowledgment past this point is not retryable.
function afterRead(
  select: (tx: Parameters<Parameters<Reader["transaction"]>[0]>[0]) => Promise<SportsSource>,
  beforeCommit?: () => void
): typeof select {
  return async tx => {
    const source = await select(tx);
    beforeCommit?.();
    return source;
  };
}

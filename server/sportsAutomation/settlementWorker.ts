import { lockPermit } from "./releaseLock";
import { runSettlementTransaction } from "./settlementRetry";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/mysql2";
import {
  sportsMatches,
  sportsMatchRewards,
  sportsMatchVotes,
  sportsCompetitions,
  sportsTeams,
  sportsCompetitionTeams,
} from "../../drizzle/schema";
import { project, type Mapping } from "./catalog";
import {
  confirmationDigest,
  matchesReceipt,
  validatePair,
  type Confirmation,
  type Receipt,
} from "./confirmation";
import { regulation, simulate, minute, type Snapshot } from "./engine";
import {
  leagueOf,
  parseSeason,
  type Fixture,
  type League,
} from "./footballData";
import type { FetchSeason } from "./worker";
import { createScheduler } from "./scheduler";
import { assertSettlementGate } from "./settlementGate";

type DB = ReturnType<typeof drizzle>;
type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
type Kind = "points" | "coupon";
type Binding = { matchId: number; externalId: number; kind: Kind };
export type SettlementConfig = {
  league: League;
  season: number;
  mappings: Mapping[];
  bindings: Binding[];
  read: FetchSeason;
};
type Apply = (
  tx: Tx,
  id: number,
  result: NonNullable<Snapshot["matches"][number]["result"]>
) => Promise<{ winnerCount: number; idempotent: boolean }>;
type Seen = {
  observation: Snapshot["observations"][number];
  stamp: Confirmation;
  status: string;
};
type Outcome = {
  matchId: number;
  state: "observed" | "held" | "already-settled" | "settled";
  winners?: number;
};
function unique(ids: number[]) {
  if (
    !ids.every(i => Number.isSafeInteger(i) && i > 0) ||
    new Set(ids).size !== ids.length
  )
    throw Error("Invalid or duplicate settlement binding");
}

// Server-only. One complete, independently fetched league per scheduled poll.
// Pending observations are memory only. Restart requires two fresh samples.
// The durable idempotency boundary is the locked match and the unique vote reward.
export function makeSettlementWorker(
  config: SettlementConfig,
  target: () => DB,
  apply: Apply
) {
  return worker(config, target, apply, "ipenovel_test", kind =>
    assertSettlementGate(process.env, kind)
  );
}

import { currentPlan, type Plan } from "./activationGate";
export function makeDeployedWorker(
  plan: Plan,
  league: League,
  read: FetchSeason,
  target: () => DB,
  apply: Apply
) {
  const active = currentPlan(plan);
  if (active.flags.shadow || !active.flags.settle)
    throw Error("Settlement disabled");
  const config = {
    league,
    season: active.cfg.season,
    read,
    mappings: active.cfg.mappings.filter(m => m.league === league),
    bindings: active.cfg.bindings.filter(b => b.league === league),
  };
  return worker(
    config,
    target,
    apply,
    active.schema,
    kind => {
      const { flags } = currentPlan(active);
      if (
        flags.shadow ||
        !flags.settle ||
        !(kind === "points" ? flags.points : flags.coupon)
      )
        throw Error("Settlement disabled");
    },
    active.digest
  );
}

function worker(
  config: SettlementConfig,
  target: () => DB,
  apply: Apply,
  schema: string,
  guard: (kind: Kind) => void,
  permitDigest?: string
) {
  const { read, ...data } = config;
  const { league, season, bindings, mappings } = structuredClone(data);
  if (
    !bindings.length ||
    leagueOf(league) !== league ||
    !Number.isInteger(season) ||
    season < 2000 ||
    season > 2100 ||
    mappings.some(m => m.league !== league)
  )
    throw Error("Invalid settlement configuration");
  unique(bindings.map(b => b.matchId));
  unique(bindings.map(b => b.externalId));
  unique(mappings.map(m => m.localId));
  unique(mappings.map(m => m.externalId));
  const seen = new Map<number, Seen>();
  let busy = false;
  let generation = 0;
  let stopped = false;
  function ensureCurrent(epoch: number) {
    if (stopped || generation !== epoch)
      throw Error("Automatic settlement stopped");
  }
  const enabled = (b: Binding) => {
    try {
      guard(b.kind);
      return true;
    } catch {
      return false;
    }
  };

  async function check(
    tx: Tx,
    b: Binding,
    fixture: Fixture | undefined,
    epoch: number,
    sampled: number,
    prior?: Seen
  ): Promise<{ outcome: Outcome; next?: Seen }> {
    const { matchId, externalId, kind } = b;
    const held = { outcome: { matchId, state: "held" as const } };
    if (!fixture || fixture.status !== "FINISHED") return held;
    ensureCurrent(epoch);
    const [identity] = await tx.execute(sql`SELECT DATABASE() AS dbname`);
    if ((identity as unknown as { dbname: string }[])[0]?.dbname !== schema)
      throw Error("Unexpected database");
    if (schema !== "ipenovel_test") {
      if (!permitDigest) throw Error("Missing permit");
      await lockPermit(tx, permitDigest);
    }
    // Different processes have independent queues. Even observations take
    // gap locks. Take the same existing sports row first, then the match and
    // reward locks. This prevents cycles between empty reward index ranges.
    // InnoDB releases the lock on commit, rollback or connection loss.
    const [anchor] = await tx
      .select({ id: sportsCompetitions.id })
      .from(sportsCompetitions)
      .orderBy(sportsCompetitions.id)
      .limit(1)
      .for("update");
    if (!anchor) return held;
    ensureCurrent(epoch);
    guard(kind);
    const [match] = await tx
      .select()
      .from(sportsMatches)
      .where(eq(sportsMatches.id, matchId))
      .for("update");
    ensureCurrent(epoch);
    guard(kind);
    if (
      !match ||
      !match.isActive ||
      match.rewardKind !== kind ||
      !match.competitionId ||
      !match.homeTeamId ||
      !match.awayTeamId ||
      !match.matchStartAt ||
      match.homeTeamId === match.awayTeamId
    )
      return held;
    if (schema !== "ipenovel_test") {
      const [bound] =
        await tx.execute(sql`SELECT matchId,externalId,league,season FROM sportsFixtureBindings
        WHERE matchId=${matchId} OR externalId=${externalId} FOR UPDATE`);
      const rows = bound as unknown as {
        matchId: number;
        externalId: number;
        league: string;
        season: number;
      }[];
      if (
        rows.length > 1 ||
        rows.some(
          row =>
            row.matchId !== matchId ||
            row.externalId !== externalId ||
            row.league !== league ||
            row.season !== season
        )
      )
        return held;
    }
    const item = fixture;
    if (
      Date.parse(item.utcDate) !== match.matchStartAt.getTime() ||
      match.voteDeadlineAt > match.matchStartAt ||
      match.matchStartAt.getTime() >= sampled ||
      sampled > Date.now() ||
      Date.now() - sampled >= minute
    )
      return held;
    const [comp] = await tx
      .select()
      .from(sportsCompetitions)
      .where(eq(sportsCompetitions.id, match.competitionId))
      .for("update");
    if (!comp?.isActive || leagueOf(comp.code) !== league) return held;
    const ids = [match.homeTeamId, match.awayTeamId].sort((a, b) => a - b);
    const teams = await tx
      .select()
      .from(sportsTeams)
      .where(inArray(sportsTeams.id, ids))
      .orderBy(sportsTeams.id)
      .for("update");
    const memberships = await tx
      .select()
      .from(sportsCompetitionTeams)
      .where(
        and(
          eq(sportsCompetitionTeams.competitionId, comp.id),
          inArray(sportsCompetitionTeams.teamId, ids)
        )
      )
      .for("update");
    if (
      teams.length !== 2 ||
      memberships.length !== 2 ||
      teams.some(t => !t.isActive)
    )
      return held;
    const similar = await tx
      .select({ id: sportsMatches.id })
      .from(sportsMatches)
      .where(
        and(
          eq(sportsMatches.competitionId, comp.id),
          eq(sportsMatches.homeTeamId, match.homeTeamId),
          eq(sportsMatches.awayTeamId, match.awayTeamId),
          eq(sportsMatches.matchStartAt, match.matchStartAt)
        )
      );
    if (similar.length !== 1) return held;
    const votes = await tx
      .select()
      .from(sportsMatchVotes)
      .where(eq(sportsMatchVotes.matchId, matchId))
      .orderBy(sportsMatchVotes.id)
      .for("update");
    if (match.status !== "settled") {
      if (
        votes.some(
          v =>
            v.status !== "pending" ||
            v.rewardCouponId !== null ||
            v.rewardCouponCode !== null ||
            Number(v.pointsSpent) !== Number(match.voteCostPoints) ||
            v.createdAt >= match.voteDeadlineAt
        )
      )
        return held;
      const paid = await tx
        .select({ id: sportsMatchRewards.id })
        .from(sportsMatchRewards)
        .where(eq(sportsMatchRewards.matchId, matchId))
        .limit(1)
        .for("update");
      // A legacy reward may reference this vote but carry the wrong matchId.
      // Hold for reconciliation rather than accepting it as an idempotent win.
      const linked = await tx
        .select({ id: sportsMatchRewards.id })
        .from(sportsMatchVotes)
        .innerJoin(
          sportsMatchRewards,
          eq(sportsMatchRewards.voteId, sportsMatchVotes.id)
        )
        .where(eq(sportsMatchVotes.matchId, matchId))
        .limit(1)
        .for("update");
      if (
        paid.length ||
        linked.length ||
        (kind === "coupon" &&
          match.rewardCouponExpiresAt &&
          match.rewardCouponExpiresAt.getTime() <= Date.now())
      )
        return held;
    }
    // Use the same engine as shadow mode. Never trust a caller-supplied winner.
    const input = project(
      { competitions: [comp], teams, memberships, matches: [match], votes },
      mappings
    );
    const final = regulation(item);
    if (!final) return held;
    const facts = {
      matchId,
      externalId,
      league,
      season,
      competition: comp.id,
      stage: item.stage,
      round: item.matchday,
      status: item.status,
      home: [match.homeTeamId, item.homeTeam.id],
      away: [match.awayTeamId, item.awayTeam.id],
      kickoff: match.matchStartAt.getTime(),
      deadline: match.voteDeadlineAt.getTime(),
      ...final,
      duration: item.score.duration,
      fullTime: [item.score.fullTime.home, item.score.fullTime.away],
      kind,
      ballots: votes.length,
      winners: votes.filter(v => v.prediction === final.result).length,
      policyDigest: confirmationDigest(
        JSON.stringify([match.voteCostPoints, input.matches[0].reward])
      ),
      ballotDigest: confirmationDigest(
        JSON.stringify(
          votes.map(v => [
            v.id,
            v.userId,
            v.prediction,
            v.pointsSpent,
            v.createdAt,
          ])
        )
      ),
    };
    const stamp = {
      at: sampled,
      digest: confirmationDigest(JSON.stringify(facts)),
    };
    // The match is already locked. A unique external ID also fences competing bindings.
    const [rows] = await tx.execute(sql`SELECT matchId,externalId,body,checksum
      FROM sportsSettlementEvidence WHERE matchId=${matchId} OR externalId=${externalId}`);
    const receipts = rows as unknown as Receipt[];
    if (match.status !== "settled" && receipts.length) return held;
    if (
      prior &&
      prior.stamp.digest === stamp.digest &&
      prior.status === match.status
    )
      input.observations = [prior.observation];
    const { state, actions } = simulate(input, [item], {
      season,
      now: new Date(sampled).toISOString(),
      observeOnLink: true,
      newRewards: {},
    });
    const action = actions.find(
      a =>
        a.externalId === externalId &&
        a.matchId === matchId &&
        a.action !== "link"
    );
    if (match.status === "settled") {
      const [receipt] = receipts;
      if (
        action?.reason !== "historical" ||
        match.result !== final.result ||
        receipts.length !== 1 ||
        receipt.matchId !== matchId ||
        receipt.externalId !== externalId ||
        !matchesReceipt(receipt, facts, sampled, facts.kickoff)
      )
        return held;
      return { outcome: { matchId, state: "already-settled" } };
    }
    if (action?.action === "observe") {
      const observation = state.observations.find(o => o.matchId === matchId);
      if (!observation) return held;
      return {
        outcome: { matchId, state: "observed" },
        next: {
          observation,
          stamp: { at: Date.parse(observation.at), digest: stamp.digest },
          status: match.status,
        },
      };
    }
    if (
      action?.action !== "settle" ||
      !action.result ||
      !prior ||
      action.result !== final.result ||
      action.winners !== facts.winners ||
      !validatePair(prior.stamp, stamp)
    )
      return held;
    ensureCurrent(epoch);
    guard(kind);
    const result = await apply(tx, matchId, action.result);
    if (result.idempotent || result.winnerCount !== action.winners)
      throw Error("Settlement mismatch");
    const body = JSON.stringify({
      v: 1,
      facts,
      first: prior.stamp,
      second: stamp,
    });
    await tx.execute(sql`INSERT INTO sportsSettlementEvidence (matchId,externalId,body,checksum)
      VALUES (${matchId},${externalId},${body},${confirmationDigest(body)})`);
    ensureCurrent(epoch);
    guard(kind);
    return {
      outcome: { matchId, state: "settled", winners: result.winnerCount },
    };
  }

  async function poll(): Promise<Outcome[]> {
    const epoch = generation;
    ensureCurrent(epoch);
    if (busy) throw Error("Settlement poll already running");
    busy = true;
    try {
      const allowed = new Set(bindings.filter(enabled));
      for (const b of bindings) if (!allowed.has(b)) seen.delete(b.matchId);
      if (!allowed.size)
        return bindings.map(({ matchId }) => ({ matchId, state: "held" }));
      const db = target();
      const feed = parseSeason(
        { matches: await read(league, season) },
        league,
        season
      );
      const sampled = Date.now();
      ensureCurrent(epoch);
      // Reject duplicate ids or ordered team pairs across the entire response
      // before passing a single candidate to the engine inside the row lock.
      const byId = new Map<number, Fixture | undefined>();
      const pairCount = new Map<string, number>();
      const pair = (f: Fixture) => f.homeTeam.id + ":" + f.awayTeam.id;
      for (const f of feed) {
        byId.set(f.id, byId.has(f.id) ? undefined : f);
        pairCount.set(pair(f), (pairCount.get(pair(f)) ?? 0) + 1);
      }
      const outcomes: Outcome[] = [];
      for (const b of bindings) {
        const prior = seen.get(b.matchId);
        seen.delete(b.matchId);
        if (!allowed.has(b) || !enabled(b)) {
          outcomes.push({ matchId: b.matchId, state: "held" });
          continue;
        }
        ensureCurrent(epoch);
        const item = byId.get(b.externalId);
        if (!item || pairCount.get(pair(item)) !== 1) {
          outcomes.push({ matchId: b.matchId, state: "held" });
          continue;
        }
        const { outcome, next } = await runSettlementTransaction<
          Tx,
          Awaited<ReturnType<typeof check>>
        >(
          body => db.transaction(body),
          tx => check(tx, b, item, epoch, sampled, prior),
          () => {
            ensureCurrent(epoch);
            guard(b.kind);
          }
        );
        ensureCurrent(epoch);
        if (next) seen.set(b.matchId, next);
        outcomes.push(outcome);
      }
      return outcomes;
    } catch (error) {
      seen.clear();
      throw error;
    } finally {
      busy = false;
    }
  }

  // No timers start on import or construction. Stopping invalidates even an
  // in-flight fetch, and restarting cannot reuse a previous score.
  let report: ((outcomes: Outcome[]) => void) | undefined;
  let failure: (() => void) | undefined;
  const timer = createScheduler(
    async () => {
      const result = await poll();
      report?.(result);
    },
    () => failure?.()
  );
  return Object.assign(poll, {
    start(onReport: (outcomes: Outcome[]) => void, onFailure: () => void) {
      if (timer.running()) return;
      if (busy || !bindings.some(enabled))
        throw Error("Automatic settlement disabled");
      target();
      stopped = false;
      seen.clear();
      report = onReport;
      failure = onFailure;
      timer.start(true);
    },
    stop() {
      generation++;
      stopped = true;
      seen.clear();
      timer.stop();
      report = undefined;
      failure = undefined;
    },
    running: timer.running,
  });
}

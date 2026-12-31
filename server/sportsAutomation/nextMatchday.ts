import { lockPermit } from "./releaseLock";
import { sql, and, eq, inArray, or } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/mysql2";
import {
  sportsFixtureBindings,
  sportsSettlementEvidence,
  sportsCompetitionTeams,
  sportsCompetitions,
  sportsMatches,
  sportsTeams,
  type InsertSportsMatch,
} from "../../drizzle/schema";
import { assertSettlementGate } from "./settlementGate";
import { activationPlan, currentPlan } from "./activationGate";
import { validateSportsRewardConfig } from "../services/sportsVoteDomain";
import type { Mapping } from "./catalog";
import {
  day,
  minute,
  reward as rewardSchema,
  isEarlierSettlement,
  type Reward,
} from "./engine";
import { leagueOf, leagues, type Fixture, type League } from "./footballData";

export type NextMatchdayConfig = {
  league: League;
  season: number;
  mappings: Mapping[];
  fixtureIds: number[];
  cost: string;
  reward: Reward;
  leadMinutes: number;
};

export type NextMatchdayState = {
  competitions: ReadonlyArray<{
    id: number;
    code: string;
    name: string;
    isActive: boolean;
  }>;
  teams: ReadonlyArray<{
    id: number;
    name: string;
    isActive: boolean;
    logoImageUrl?: string | null;
  }>;
  memberships: ReadonlyArray<{
    competitionId: number;
    teamId: number;
  }>;
  settledFixtureIds?: readonly number[];
  bindings?: ReadonlyArray<typeof sportsFixtureBindings.$inferSelect>;
  matches: ReadonlyArray<{
    id: number;
    competitionId: number | null;
    homeTeamId: number | null;
    awayTeamId: number | null;
    status?: string;
    isActive?: boolean;
    matchStartAt?: Date | string | null;
  }>;
};

export type NextMatchdayRejectionReason =
  | "competition"
  | "not-allowed"
  | "not-timed"
  | "unsupported-round"
  | "invalid-season"
  | "invalid-kickoff"
  | "past-kickoff"
  | "voting-window-closed"
  | "reward-policy"
  | "unknown-participants"
  | "duplicate-id"
  | "duplicate-pair"
  | "team-mapping"
  | "ambiguous-team"
  | "inactive-team"
  | "missing-membership"
  | "existing-pair"
  | "protected-pair"
  | "settled-fixture"
  | "fixture-bound"
  | "binding-conflict"
  | "missing-fixture"
  | "outside-window"
  | "ambiguous-fixture"
  | "later-round";

export type NextMatchdayRejection = {
  fixtureId: number;
  reason: NextMatchdayRejectionReason;
};

export type NextMatchdayPlan = {
  competitionId: number | null;
  round: string | null;
  rows: Array<InsertSportsMatch & { fixtureId: number }>;
  rejected: NextMatchdayRejection[];
};

type NormalizedConfig = {
  league: League;
  season: number;
  mappings: Mapping[];
  fixtureIdSet: Set<number>;
  cost: string;
  reward: Reward;
  rewardFields: Pick<
    InsertSportsMatch,
    | "rewardKind"
    | "rewardPointsAmount"
    | "rewardDiscountType"
    | "rewardDiscountValue"
    | "rewardMinPurchaseAmount"
    | "rewardCouponExpiresAt"
  >;
  leadMinutes: number;
};

type Candidate = {
  fixture: Fixture;
  kickoff: number;
  deadline: number;
  round: string;
  seasonStart: number;
  homeExternal: number;
  awayExternal: number;
};

type DB = ReturnType<typeof drizzle>;
type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];

const MONEY = /^\d{1,8}(?:\.\d{1,2})?$/;
const ROUND_QUALIFIER = /QUALIF|PRELIMINARY/;
const leagueQueues = new Map<string, Promise<void>>();

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isMoney(value: unknown): value is string {
  return typeof value === "string" && MONEY.test(value);
}

function normalizeMoney(value: string): string {
  return Number(value).toFixed(2);
}

function validMappingsForLeague(
  mappings: readonly Mapping[],
  league: League
): Mapping[] {
  if (!Array.isArray(mappings)) return [];
  return mappings.filter(
    mapping =>
      !!mapping &&
      typeof mapping === "object" &&
      mapping.league === league &&
      isPositiveInteger(mapping.externalId) &&
      isPositiveInteger(mapping.localId)
  );
}

function activeLeagueCompetition<
  T extends { id: number; code: string; isActive: boolean },
>(competitions: readonly T[], league: League): T | null {
  if (!Array.isArray(competitions)) return null;
  const matches = competitions.filter(
    competition =>
      !!competition &&
      typeof competition === "object" &&
      competition.isActive === true &&
      isPositiveInteger(competition.id) &&
      typeof competition.code === "string" &&
      leagueOf(competition.code) === league
  );
  return matches.length === 1 ? matches[0] : null;
}

function normalizeConfig(config: NextMatchdayConfig): NormalizedConfig {
  if (!config || typeof config !== "object")
    throw new Error("Invalid matchday configuration");

  if (
    typeof config.league !== "string" ||
    !leagues.includes(config.league) ||
    leagueOf(config.league) !== config.league
  )
    throw new Error("Invalid league");

  if (
    typeof config.season !== "number" ||
    !Number.isInteger(config.season) ||
    config.season < 2000 ||
    config.season > 2100
  )
    throw new Error("Invalid season");

  if (
    typeof config.leadMinutes !== "number" ||
    !Number.isSafeInteger(config.leadMinutes) ||
    config.leadMinutes <= 0
  )
    throw new Error("Invalid voting lead time");

  if (!isMoney(config.cost)) throw new Error("Invalid cost");

  const parsed = rewardSchema.safeParse(config.reward);
  if (!parsed.success) throw new Error("Invalid reward configuration");
  const reward: Reward = parsed.data;
  validateSportsRewardConfig(
    reward.kind === "points"
      ? { rewardKind: "points", rewardPointsAmount: reward.amount }
      : {
          rewardKind: "coupon",
          rewardDiscountType: reward.discount,
          rewardDiscountValue: reward.amount,
          rewardMinPurchaseAmount: reward.minimum,
        }
  );
  if (Number(reward.amount) <= 0)
    throw new Error("Invalid reward configuration");
  if (
    reward.kind === "coupon" &&
    reward.discount === "percentage" &&
    Number(reward.amount) > 100
  )
    throw new Error("Invalid reward configuration");
  if (
    reward.kind === "coupon" &&
    reward.expires !== null &&
    !Number.isFinite(Date.parse(reward.expires))
  )
    throw new Error("Invalid reward configuration");

  if (!Array.isArray(config.mappings)) throw new Error("Invalid mappings");
  const mappings = config.mappings.map(mapping =>
    mapping && typeof mapping === "object"
      ? {
          league: mapping.league,
          externalId: mapping.externalId,
          localId: mapping.localId,
        }
      : mapping
  ) as Mapping[];

  if (!Array.isArray(config.fixtureIds))
    throw new Error("Invalid fixture allowlist");
  const fixtureIdSet = new Set<number>();
  for (const fixtureId of config.fixtureIds) {
    if (!isPositiveInteger(fixtureId))
      throw new Error("Invalid fixture allowlist");
    fixtureIdSet.add(fixtureId);
  }

  const rewardFields: NormalizedConfig["rewardFields"] =
    reward.kind === "points"
      ? {
          rewardKind: "points",
          rewardPointsAmount: normalizeMoney(reward.amount),
          rewardDiscountType: null,
          rewardDiscountValue: null,
          rewardMinPurchaseAmount: null,
          rewardCouponExpiresAt: null,
        }
      : {
          rewardKind: "coupon",
          rewardPointsAmount: null,
          rewardDiscountType: reward.discount,
          rewardDiscountValue: normalizeMoney(reward.amount),
          rewardMinPurchaseAmount: normalizeMoney(reward.minimum),
          rewardCouponExpiresAt:
            reward.expires === null ? null : new Date(reward.expires),
        };

  const paidReward: Reward =
    reward.kind === "points"
      ? { kind: "points", amount: normalizeMoney(reward.amount) }
      : {
          kind: "coupon",
          amount: normalizeMoney(reward.amount),
          discount: reward.discount,
          minimum: normalizeMoney(reward.minimum),
          expires: reward.expires,
        };

  return {
    league: config.league,
    season: config.season,
    mappings,
    fixtureIdSet,
    cost: config.cost,
    reward: paidReward,
    rewardFields,
    leadMinutes: config.leadMinutes,
  };
}

function rewardExpiredAt(reward: Reward, kickoff: number): boolean {
  return (
    reward.kind === "coupon" &&
    reward.expires !== null &&
    Date.parse(reward.expires) <= kickoff
  );
}

function parseSeasonStart(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return null;
  const parsed = Date.parse(value + "T00:00:00.000Z");
  return Number.isFinite(parsed) &&
    new Date(parsed).toISOString().slice(0, 10) === value
    ? parsed
    : null;
}

function nextSeasonStart(start: number): number {
  const date = new Date(start);
  return Date.UTC(
    date.getUTCFullYear() + 1,
    date.getUTCMonth(),
    date.getUTCDate()
  );
}

function isFixtureInSeason(
  fixture: Fixture,
  league: League,
  season: number
): boolean {
  return (
    !!fixture &&
    typeof fixture === "object" &&
    fixture.competition?.code === league &&
    typeof fixture.season?.startDate === "string" &&
    Number(fixture.season.startDate.slice(0, 4)) === season
  );
}

// Only a completed fixture with a known earlier kickoff can be ignored.
// Open/postponed rows and unknown dates need review even across a season boundary.
function pairConflict(
  state: NextMatchdayState,
  competitionId: number,
  homeId: number,
  awayId: number,
  candidate: Candidate,
  league: League,
  season: number
): NextMatchdayRejectionReason | undefined {
  const samePair = (m: NextMatchdayState["matches"][number]) =>
    m.competitionId === competitionId &&
    m.homeTeamId === homeId &&
    m.awayTeamId === awayId;
  if (state.settledFixtureIds?.includes(candidate.fixture.id))
    return "settled-fixture";
  const bound = state.bindings?.find(
    b => b.externalId === candidate.fixture.id
  );
  if (bound) {
    const row = state.matches.find(m => m.id === bound.matchId);
    if (
      !row ||
      !samePair(row) ||
      bound.league !== league ||
      bound.season !== season ||
      !row.matchStartAt ||
      new Date(row.matchStartAt).getTime() !== candidate.kickoff
    )
      return "binding-conflict";
    return "fixture-bound";
  }
  for (const m of state.matches) {
    if (!samePair(m)) continue;
    const at =
      m.matchStartAt == null ? NaN : new Date(m.matchStartAt).getTime();
    if (!Number.isFinite(at)) return "protected-pair";
    if (
      at >= candidate.seasonStart &&
      at < nextSeasonStart(candidate.seasonStart)
    )
      return "existing-pair";
    const link = state.bindings?.find(b => b.matchId === m.id);
    if (link && (link.league !== league || link.season >= season))
      return "binding-conflict";
    if (!isEarlierSettlement(m.status, at, candidate.seasonStart))
      return "protected-pair";
  }
}

// Champions League fixtures are opt-in through fixtureIds. A non-empty
// fixtureIds list is also an explicit allowlist for domestic fixtures.
function isAllowedFixture(
  fixtureId: number,
  league: League,
  fixtureIdSet: Set<number>
): boolean {
  if (!fixtureIdSet.size) return false;
  return fixtureIdSet.has(fixtureId);
}

function roundKey(fixture: Fixture): string {
  return `${fixture.stage}:${fixture.matchday ?? "knockout"}`;
}

function pairKey(home: number, away: number): string {
  return `${home}:${away}`;
}

function resolveTeamMapping(
  byExternal: Map<number, Mapping[]>,
  byLocal: Map<number, Mapping[]>,
  externalId: number
): { localId: number } | { reason: "team-mapping" | "ambiguous-team" } {
  const candidates = byExternal.get(externalId) ?? [];
  if (candidates.length === 0) return { reason: "team-mapping" };
  if (candidates.length !== 1) return { reason: "ambiguous-team" };
  const mapping = candidates[0];
  const local = byLocal.get(mapping.localId) ?? [];
  if (local.length !== 1) return { reason: "ambiguous-team" };
  return { localId: mapping.localId };
}

function planNormalized(
  config: NormalizedConfig,
  feed: readonly Fixture[],
  state: NextMatchdayState,
  now: number
): NextMatchdayPlan {
  if (!Number.isFinite(now)) throw new Error("Invalid current time");
  if (!Array.isArray(feed)) throw new Error("Invalid feed");

  const rejected: NextMatchdayRejection[] = [];
  const competition = activeLeagueCompetition(
    state.competitions,
    config.league
  );
  if (
    !competition ||
    typeof competition.name !== "string" ||
    competition.name.trim().length === 0
  ) {
    return {
      competitionId: null,
      round: null,
      rows: [],
      rejected: Array.from(config.fixtureIdSet).map(fixtureId => ({
        fixtureId,
        reason: "competition" as const,
      })),
    };
  }

  const idCounts = new Map<number, number>();
  for (const fixture of feed) {
    if (
      fixture &&
      typeof fixture === "object" &&
      isPositiveInteger(fixture.id)
    ) {
      idCounts.set(fixture.id, (idCounts.get(fixture.id) ?? 0) + 1);
    }
  }

  const scoped = feed.filter(
    fixture =>
      !!fixture &&
      typeof fixture === "object" &&
      fixture.competition?.code === config.league &&
      isFixtureInSeason(fixture, config.league, config.season)
  );
  const providerPairCounts = new Map<string, number>();
  for (const fixture of scoped) {
    const home = fixture.homeTeam?.id;
    const away = fixture.awayTeam?.id;
    if (isPositiveInteger(home) && isPositiveInteger(away)) {
      const key = pairKey(home, away);
      providerPairCounts.set(key, (providerPairCounts.get(key) ?? 0) + 1);
    }
  }

  for (const fixtureId of Array.from(config.fixtureIdSet)) {
    if (!scoped.some(f => f.id === fixtureId))
      rejected.push({
        fixtureId,
        reason: idCounts.has(fixtureId) ? "invalid-season" : "missing-fixture",
      });
  }
  const candidates: Candidate[] = [];
  const allowedScoped = scoped.filter(fixture => {
    if (!isPositiveInteger(fixture.id)) return false;
    if (isAllowedFixture(fixture.id, config.league, config.fixtureIdSet))
      return true;
    rejected.push({ fixtureId: fixture.id, reason: "not-allowed" });
    return false;
  });

  for (const fixture of allowedScoped) {
    const fixtureId = fixture.id;
    const seasonStart = parseSeasonStart(fixture.season.startDate);
    if (seasonStart === null) {
      rejected.push({ fixtureId, reason: "invalid-season" });
      continue;
    }
    if (fixture.status !== "TIMED") {
      rejected.push({ fixtureId, reason: "not-timed" });
      continue;
    }

    const stage = fixture.stage;
    const supported =
      typeof stage === "string" &&
      stage.length > 0 &&
      !ROUND_QUALIFIER.test(stage) &&
      (config.league === "CL"
        ? fixture.matchday == null || isPositiveInteger(fixture.matchday)
        : stage === "REGULAR_SEASON" && isPositiveInteger(fixture.matchday));
    if (!supported) {
      rejected.push({ fixtureId, reason: "unsupported-round" });
      continue;
    }

    const kickoff =
      typeof fixture.utcDate === "string"
        ? Date.parse(fixture.utcDate)
        : Number.NaN;
    if (!Number.isFinite(kickoff)) {
      rejected.push({ fixtureId, reason: "invalid-kickoff" });
      continue;
    }
    if (kickoff < seasonStart || kickoff >= nextSeasonStart(seasonStart)) {
      rejected.push({ fixtureId, reason: "invalid-season" });
      continue;
    }
    if (kickoff <= now) {
      rejected.push({ fixtureId, reason: "past-kickoff" });
      continue;
    }
    const deadline = kickoff - config.leadMinutes * minute;
    if (!Number.isFinite(deadline) || deadline <= now || deadline >= kickoff) {
      rejected.push({ fixtureId, reason: "voting-window-closed" });
      continue;
    }

    const homeExternal = fixture.homeTeam?.id;
    const awayExternal = fixture.awayTeam?.id;
    if (
      !isPositiveInteger(homeExternal) ||
      !isPositiveInteger(awayExternal) ||
      homeExternal === awayExternal
    ) {
      rejected.push({ fixtureId, reason: "unknown-participants" });
      continue;
    }

    if (rewardExpiredAt(config.reward, kickoff)) {
      rejected.push({ fixtureId, reason: "reward-policy" });
      continue;
    }

    candidates.push({
      fixture,
      kickoff,
      deadline,
      round: roundKey(fixture),
      seasonStart,
      homeExternal,
      awayExternal,
    });
  }

  const groups = new Map<
    string,
    { key: string; earliest: number; candidates: Candidate[] }
  >();
  for (const candidate of candidates) {
    let group = groups.get(candidate.round);
    if (!group) {
      group = {
        key: candidate.round,
        earliest: candidate.kickoff,
        candidates: [],
      };
      groups.set(candidate.round, group);
    }
    group.candidates.push(candidate);
    if (candidate.kickoff < group.earliest) group.earliest = candidate.kickoff;
  }
  if (groups.size === 0) {
    return {
      competitionId: competition.id,
      round: null,
      rows: [],
      rejected,
    };
  }

  const selected = Array.from(groups.values()).sort(
    (a, b) =>
      a.earliest - b.earliest || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  )[0];
  for (const group of Array.from(groups.values())) {
    if (group === selected) continue;
    for (const candidate of group.candidates) {
      rejected.push({
        fixtureId: candidate.fixture.id,
        reason: "later-round",
      });
    }
  }

  const ordered = [...selected.candidates].sort(
    (a, b) =>
      a.kickoff - b.kickoff ||
      a.fixture.id - b.fixture.id ||
      a.homeExternal - b.homeExternal ||
      a.awayExternal - b.awayExternal
  );

  const validMappings = validMappingsForLeague(config.mappings, config.league);
  const byExternal = new Map<number, Mapping[]>();
  const byLocal = new Map<number, Mapping[]>();
  for (const mapping of validMappings) {
    const external = byExternal.get(mapping.externalId) ?? [];
    external.push(mapping);
    byExternal.set(mapping.externalId, external);
    const local = byLocal.get(mapping.localId) ?? [];
    local.push(mapping);
    byLocal.set(mapping.localId, local);
  }

  const resolved = ordered.map(candidate => ({
    candidate,
    home: resolveTeamMapping(byExternal, byLocal, candidate.homeExternal),
    away: resolveTeamMapping(byExternal, byLocal, candidate.awayExternal),
  }));

  const localPairCounts = new Map<string, number>();
  const localTeamCounts = new Map<number, number>();
  for (const item of resolved) {
    if (
      "localId" in item.home &&
      "localId" in item.away &&
      item.home.localId !== item.away.localId
    ) {
      const pair = pairKey(item.home.localId, item.away.localId);
      localPairCounts.set(pair, (localPairCounts.get(pair) ?? 0) + 1);
      localTeamCounts.set(
        item.home.localId,
        (localTeamCounts.get(item.home.localId) ?? 0) + 1
      );
      localTeamCounts.set(
        item.away.localId,
        (localTeamCounts.get(item.away.localId) ?? 0) + 1
      );
    }
  }

  const rows: NextMatchdayPlan["rows"] = [];
  for (const item of resolved) {
    const { candidate } = item;
    const fixtureId = candidate.fixture.id;
    const reject = (reason: NextMatchdayRejectionReason) => {
      rejected.push({ fixtureId, reason });
    };

    if (idCounts.get(fixtureId) !== 1) {
      reject("duplicate-id");
      continue;
    }
    if (
      providerPairCounts.get(
        pairKey(candidate.homeExternal, candidate.awayExternal)
      ) !== 1
    ) {
      reject("duplicate-pair");
      continue;
    }
    if ("reason" in item.home) {
      reject(item.home.reason);
      continue;
    }
    if ("reason" in item.away) {
      reject(item.away.reason);
      continue;
    }
    const homeId = item.home.localId;
    const awayId = item.away.localId;
    if (homeId === awayId) {
      reject("ambiguous-team");
      continue;
    }
    if ((localPairCounts.get(pairKey(homeId, awayId)) ?? 0) > 1) {
      reject("ambiguous-fixture");
      continue;
    }
    if (
      (localTeamCounts.get(homeId) ?? 0) > 1 ||
      (localTeamCounts.get(awayId) ?? 0) > 1
    ) {
      reject("ambiguous-team");
      continue;
    }

    const homeRows = state.teams.filter(team => team?.id === homeId);
    const awayRows = state.teams.filter(team => team?.id === awayId);
    if (homeRows.length !== 1 || awayRows.length !== 1) {
      reject(
        homeRows.length > 1 || awayRows.length > 1
          ? "ambiguous-team"
          : "inactive-team"
      );
      continue;
    }
    const homeTeam = homeRows[0];
    const awayTeam = awayRows[0];
    if (
      homeTeam.isActive !== true ||
      awayTeam.isActive !== true ||
      typeof homeTeam.name !== "string" ||
      typeof awayTeam.name !== "string" ||
      homeTeam.name.trim().length === 0 ||
      awayTeam.name.trim().length === 0
    ) {
      reject("inactive-team");
      continue;
    }

    if (
      !state.memberships.some(
        membership =>
          !!membership &&
          membership.competitionId === competition.id &&
          membership.teamId === homeId
      ) ||
      !state.memberships.some(
        membership =>
          !!membership &&
          membership.competitionId === competition.id &&
          membership.teamId === awayId
      )
    ) {
      reject("missing-membership");
      continue;
    }

    const conflict = pairConflict(
      state,
      competition.id,
      homeId,
      awayId,
      candidate,
      config.league,
      config.season
    );
    if (conflict) {
      reject(conflict);
      continue;
    }

    if (rewardExpiredAt(config.reward, candidate.kickoff)) {
      reject("reward-policy");
      continue;
    }

    rows.push({
      fixtureId,
      title: `${homeTeam.name.trim()} vs ${awayTeam.name.trim()}`.slice(0, 255),
      leagueName: competition.name,
      competitionId: competition.id,
      homeTeamId: homeId,
      awayTeamId: awayId,
      homeTeamName: homeTeam.name,
      awayTeamName: awayTeam.name,
      homeTeamImageUrl: homeTeam.logoImageUrl ?? null,
      awayTeamImageUrl: awayTeam.logoImageUrl ?? null,
      coverImageUrl: null,
      matchStartAt: new Date(candidate.kickoff),
      voteDeadlineAt: new Date(candidate.deadline),
      voteCostPoints: config.cost,
      ...config.rewardFields,
      status: candidate.kickoff - now <= 7 * day ? "open" : "draft",
      result: null,
      isActive: true,
      displayOrder: 0,
    });
  }

  return {
    competitionId: competition.id,
    round: selected.key,
    rows,
    rejected,
  };
}

// Pure planner: no clock, database or mutation of feed/config/state.
export function planNextMatchday(
  config: NextMatchdayConfig,
  feed: readonly Fixture[],
  state: NextMatchdayState,
  now: number
): NextMatchdayPlan {
  return planNormalized(normalizeConfig(config), feed, state, now);
}

async function withLeagueQueue<T>(
  league: string,
  task: () => Promise<T>
): Promise<T> {
  const prior = leagueQueues.get(league) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>(resolve => {
    release = resolve;
  });
  leagueQueues.set(league, tail);
  await prior;
  try {
    return await task();
  } finally {
    release();
    if (leagueQueues.get(league) === tail) leagueQueues.delete(league);
  }
}

// Insert-only writer. All reads lock the league catalog, mapped clubs,
// memberships and existing league matches in a stable order. Those InnoDB
// locks are held through commit and released on rollback/connection loss, so
// same-league processes serialize without an explicit unlock step. No existing
// match, team, membership or competition row is updated or deleted.
export async function addMatchday(
  db: ReturnType<typeof drizzle>,
  config: NextMatchdayConfig,
  feed: Fixture[],
  check: () => void
): Promise<number> {
  return (await addMatchdayWithReport(db, config, feed, check)).created;
}

export async function addMatchdayWithReport(
  db: DB,
  config: NextMatchdayConfig,
  feed: Fixture[],
  check: () => void
): Promise<{ created: number; skipped: NextMatchdayRejection[] }> {
  const plan =
    process.env.NODE_ENV === "test" ? null : activationPlan(process.env);
  const schema = plan?.schema ?? "ipenovel_test";
  function guard() {
    if (!plan) {
      assertSettlementGate(process.env, config.reward.kind);
    } else {
      const active = currentPlan(plan);
      const round = active.cfg.rounds.find(r => r.league === config.league);
      if (
        !active.flags.matchday ||
        active.flags.shadow ||
        !round ||
        JSON.stringify({
          ...round,
          season: active.cfg.season,
          mappings: active.cfg.mappings.filter(x => x.league === round.league),
        }) !== JSON.stringify(config)
      )
        throw Error("Not approved");
    }
    if (!config.fixtureIds.length) throw Error("Fixture scope missing");
    check();
  }

  if (typeof check !== "function") throw new Error("Invalid guard");
  const normalized = normalizeConfig(config);
  if (!Array.isArray(feed)) throw new Error("Invalid feed");
  guard();

  const skipped: NextMatchdayRejection[] = [];
  const skipAll = (reason: NextMatchdayRejectionReason) => {
    for (const fixtureId of Array.from(normalized.fixtureIdSet))
      skipped.push({ fixtureId, reason });
    return 0;
  };
  const total = await withLeagueQueue(normalized.league, () =>
    db.transaction(async tx => {
      guard();
      const [identity] = await tx.execute(sql`SELECT DATABASE() AS dbname`);
      if ((identity as unknown as { dbname: string }[])[0]?.dbname !== schema)
        throw Error("Wrong matchday database");
      if (plan) await lockPermit(tx, plan.digest);
      const competitions = await tx
        .select({
          id: sportsCompetitions.id,
          code: sportsCompetitions.code,
          name: sportsCompetitions.name,
          isActive: sportsCompetitions.isActive,
        })
        .from(sportsCompetitions)
        .orderBy(sportsCompetitions.id)
        .for("update");
      guard();

      const target = activeLeagueCompetition(competitions, normalized.league);
      if (
        !target ||
        typeof target.name !== "string" ||
        target.name.trim().length === 0
      ) {
        guard();
        return skipAll("competition");
      }

      const mappedLocalIds = Array.from(
        new Set(
          validMappingsForLeague(normalized.mappings, normalized.league).map(
            mapping => mapping.localId
          )
        )
      ).sort((a, b) => a - b);
      if (mappedLocalIds.length === 0) {
        guard();
        return skipAll("team-mapping");
      }

      const teams = await tx
        .select({
          id: sportsTeams.id,
          name: sportsTeams.name,
          isActive: sportsTeams.isActive,
          logoImageUrl: sportsTeams.logoImageUrl,
        })
        .from(sportsTeams)
        .where(inArray(sportsTeams.id, mappedLocalIds))
        .orderBy(sportsTeams.id)
        .for("update");
      guard();

      const memberships = await tx
        .select({
          competitionId: sportsCompetitionTeams.competitionId,
          teamId: sportsCompetitionTeams.teamId,
        })
        .from(sportsCompetitionTeams)
        .where(
          and(
            eq(sportsCompetitionTeams.competitionId, target.id),
            inArray(sportsCompetitionTeams.teamId, mappedLocalIds)
          )
        )
        .orderBy(sportsCompetitionTeams.id)
        .for("update");
      guard();

      const matches = await tx
        .select({
          id: sportsMatches.id,
          competitionId: sportsMatches.competitionId,
          homeTeamId: sportsMatches.homeTeamId,
          awayTeamId: sportsMatches.awayTeamId,
          matchStartAt: sportsMatches.matchStartAt,
          status: sportsMatches.status,
        })
        .from(sportsMatches)
        .where(eq(sportsMatches.competitionId, target.id))
        .orderBy(sportsMatches.id)
        .for("update");
      guard();

      // Lock the approved provider IDs as well as prior bindings for these rows.
      // A manual change to kickoff or teams must not release an ID for insertion.
      const bindings = await tx
        .select()
        .from(sportsFixtureBindings)
        .where(
          or(
            inArray(
              sportsFixtureBindings.externalId,
              Array.from(normalized.fixtureIdSet)
            ),
            matches.length
              ? inArray(
                  sportsFixtureBindings.matchId,
                  matches.map(m => m.id)
                )
              : undefined
          )
        )
        .orderBy(sportsFixtureBindings.matchId)
        .for("update");
      const receipts = await tx
        .select({ externalId: sportsSettlementEvidence.externalId })
        .from(sportsSettlementEvidence)
        .where(
          inArray(
            sportsSettlementEvidence.externalId,
            Array.from(normalized.fixtureIdSet)
          )
        )
        .orderBy(sportsSettlementEvidence.externalId)
        .for("update");
      const selection = planNormalized(
        normalized,
        feed,
        {
          competitions,
          teams,
          memberships,
          matches,
          bindings,
          settledFixtureIds: receipts.map(r => r.externalId),
        },
        Date.now()
      );
      skipped.push(
        ...selection.rejected.filter(x =>
          normalized.fixtureIdSet.has(x.fixtureId)
        )
      );
      if (selection.rows.length === 0) {
        guard();
        return 0;
      }

      guard();
      let created = 0;
      for (const { fixtureId, ...row } of selection.rows) {
        guard();
        if (
          row.status !== "open" ||
          row.voteDeadlineAt.getTime() <= Date.now()
        ) {
          skipped.push({
            fixtureId,
            reason:
              row.status === "open" ? "voting-window-closed" : "outside-window",
          });
          continue;
        }
        if (!normalized.fixtureIdSet.has(fixtureId))
          throw Error("Fixture outside approved scope");
        guard();
        const [inserted] = await tx.insert(sportsMatches).values(row);
        guard();
        await tx.insert(sportsFixtureBindings).values({
          matchId: inserted.insertId,
          externalId: fixtureId,
          league: config.league,
          season: config.season,
        });
        created++;
      }
      guard();
      return created;
    })
  );
  return { created: total, skipped };
}

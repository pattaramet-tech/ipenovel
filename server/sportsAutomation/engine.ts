import { z } from "zod";
import { fixture, leagueOf, type Fixture, type League } from "./footballData";
import { validateSportsRewardConfig } from "../services/sportsVoteDomain";

export const minute = 60_000,
  day = 1440 * minute;
const id = z.number().int().positive(),
  iso = z.iso.datetime();
const outcome = z.enum(["home_win", "draw", "away_win"]);
type Outcome = z.infer<typeof outcome>;
const money = z.string().regex(/^\d{1,8}(?:\.\d{1,2})?$/);
export const reward = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("points"), amount: money }),
  z.object({
    kind: z.literal("coupon"),
    amount: money,
    discount: z.enum(["flat", "percentage"]),
    minimum: money,
    expires: iso.nullable(),
  }),
]);
const vote = z.object({
  id,
  userId: id,
  matchId: id,
  prediction: outcome,
  status: z.enum(["pending", "won", "lost", "refunded"]),
});
const match = z.object({
  id,
  league: z.string(),
  homeId: id.nullable(),
  awayId: id.nullable(),
  kickoff: iso.nullable(),
  deadline: iso,
  voteCost: money.optional(),
  status: z.enum(["draft", "open", "closed", "cancelled", "settled"]),
  result: outcome.nullable(),
  active: z.boolean(),
  reward: reward.nullable(),
  managed: z.boolean().default(false),
});
const team = z.object({
  league: z.string(),
  externalId: id,
  localId: id,
  active: z.boolean(),
});
const link = z.object({
  matchId: id,
  externalId: id,
  season: id,
  stage: z.string(),
  matchday: id.nullable(),
  league: z.string(),
  home: id,
  away: id,
});
const observation = z.object({
  matchId: id,
  externalId: id,
  at: iso,
  signature: z.string(),
});
const grant = z.object({ matchId: id, voteId: id, userId: id, reward });
const settled = z.object({ externalId: id, matchId: id, score: z.string() });
export const snapshot = z.object({
  matches: z.array(match),
  votes: z.array(vote),
  teams: z.array(team),
  links: z.array(link).default([]),
  observations: z.array(observation).default([]),
  grants: z.array(grant).default([]),
  settlements: z.array(settled).default([]),
  asOf: iso.optional(),
});
export type Snapshot = z.infer<typeof snapshot>;
export type Match = z.infer<typeof match>;
export type Reward = z.infer<typeof reward>;
export type Decision = {
  action:
    | "hold"
    | "skip"
    | "link"
    | "create"
    | "open"
    | "close"
    | "reschedule"
    | "observe"
    | "settle";
  externalId: number;
  matchId?: number;
  reason: string;
  score?: string;
  result?: Outcome;
  winners?: number;
};
export interface Policy {
  season: number;
  now: string;
  newRewards: Partial<Record<League, Reward>>;
  newCosts?: Partial<Record<League, string>>;
  observeOnLink?: boolean;
}
type Observation = z.infer<typeof observation>;

function validReward(r: Reward | null, now: number): r is Reward {
  if (
    !r ||
    Number(r.amount) <= 0 ||
    (r.kind === "coupon" && r.expires && Date.parse(r.expires) <= now)
  )
    return false;
  try {
    validateSportsRewardConfig(
      r.kind === "points"
        ? { rewardKind: "points", rewardPointsAmount: r.amount }
        : {
            rewardKind: "coupon",
            rewardDiscountType: r.discount,
            rewardDiscountValue: r.amount,
            rewardMinPurchaseAmount: r.minimum,
          }
    );
    return true;
  } catch {
    return false;
  }
}
export function regulation(f: Fixture) {
  const { duration, fullTime, regularTime, winner } = f.score;
  const standard = duration === "REGULAR";
  if (
    !standard &&
    (f.competition.code !== "CL" ||
      !["EXTRA_TIME", "PENALTY_SHOOTOUT"].includes(duration ?? ""))
  )
    return;
  const goals = standard ? fullTime : regularTime;
  if (
    !goals ||
    goals.home === null ||
    goals.away === null ||
    fullTime.home === null ||
    fullTime.away === null
  )
    return;
  if (!standard && (fullTime.home < goals.home || fullTime.away < goals.away))
    return;
  if (
    standard &&
    regularTime &&
    (regularTime.home !== null || regularTime.away !== null) &&
    (regularTime.home !== goals.home || regularTime.away !== goals.away)
  )
    return;
  const result: Outcome =
    goals.home === goals.away
      ? "draw"
      : goals.home > goals.away
        ? "home_win"
        : "away_win";
  if (
    standard &&
    winner &&
    winner !==
      { home_win: "HOME_TEAM", draw: "DRAW", away_win: "AWAY_TEAM" }[result]
  )
    return;
  return { result, score: goals.home + ":" + goals.away };
}
function index<T>(items: T[], key: (m: T) => string | number) {
  const map = new Map<string | number, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = map.get(k) ?? [];
    list.push(item);
    map.set(k, list);
  }
  return map;
}
function unique<T>(items: T[], key: (m: T) => string | number) {
  if (index(items, key).size !== items.length)
    throw new Error("Ambiguous local identity");
}
function verify(s: Snapshot) {
  unique(s.matches, m => m.id);
  unique(s.votes, v => v.id);
  unique(s.votes, v => v.matchId + ":" + v.userId);
  unique(s.links, l => l.externalId);
  unique(s.links, l => l.matchId);
  unique(s.grants, g => g.voteId);
  unique(s.observations, o => o.externalId);
  unique(s.settlements, x => x.externalId);
  unique(s.settlements, x => x.matchId);
  unique(s.grants, g => g.matchId + ":" + g.userId);
  const ballotIds = new Map(s.votes.map(v => [v.id, v]));
  if (
    s.grants.some(g => {
      const v = ballotIds.get(g.voteId);
      return !v || v.matchId !== g.matchId || v.userId !== g.userId;
    })
  )
    throw new Error("Grant identity mismatch");
  const ids = new Set(s.matches.map(m => m.id));
  if (
    [
      ...s.votes,
      ...s.links,
      ...s.grants,
      ...s.observations,
      ...s.settlements,
    ].some(v => !ids.has(v.matchId))
  )
    throw new Error("Orphan snapshot record");
}
const pairKey = (
  league: string,
  h: number | null | undefined,
  a: number | null | undefined
) => [league, h, a].join(":");
const roundKey = (f: Fixture) => [f.stage, f.matchday ?? "knockout"].join(":");
const at = (f: Fixture) => Date.parse(f.utcDate);
const scheduled = (f: Fixture) => f.status === "TIMED";
function upcoming(
  fixtures: Fixture[],
  now: number,
  manual: (f: Fixture) => boolean
) {
  const rounds = new Set<string>();
  for (const f of [...fixtures].sort((a, b) => at(a) - at(b))) {
    if (rounds.size === 2) break;
    if (
      scheduled(f) &&
      at(f) > now + 30 * minute &&
      f.homeTeam.id &&
      f.awayTeam.id &&
      !manual(f)
    )
      rounds.add(roundKey(f));
  }
  return rounds;
}

// This is a copy-on-write simulation. There is no database handle or live reward sink here.
// Dates alone cannot prove a repeat pairing is new. The old match must be final.
// Shared by simulation and the locked SQL planner, including short off-seasons.
export function isEarlierSettlement(
  status: string | undefined,
  kickoff: number,
  seasonStart: number
) {
  return (
    status === "settled" && Number.isFinite(kickoff) && kickoff < seasonStart
  );
}

export function simulate(source: Snapshot, feed: Fixture[], policy: Policy) {
  const s = snapshot.parse(source);
  verify(s);
  const now = Date.parse(iso.parse(policy.now));
  const season = z.number().int().min(2000).max(2100).parse(policy.season);
  if (s.asOf && Date.parse(s.asOf) >= now)
    throw new Error("Stale or repeated snapshot time");
  s.asOf = policy.now;
  const incoming = z.array(fixture).max(6000).parse(feed);
  const fixtures = incoming.filter(
    f => Number(f.season.startDate.slice(0, 4)) === season
  );
  const actions: Decision[] = [];
  const perLeague = index(fixtures, f => f.competition.code);

  const byId = index(incoming, f => f.id);
  const byPair = index(fixtures, f =>
    pairKey(f.competition.code, f.homeTeam.id, f.awayTeam.id)
  );
  const teams = s.teams.filter(t => t.active);
  const byProvider = index(teams, t => leagueOf(t.league) + ":" + t.externalId);
  const byLocal = index(teams, t => leagueOf(t.league) + ":" + t.localId);
  const resolve = (league: League, ext: number) => {
    const list = byProvider.get(league + ":" + ext);
    if (
      list?.length !== 1 ||
      byLocal.get(league + ":" + list[0].localId)?.length !== 1
    )
      return;
    return list[0].localId;
  };
  const localById = new Map(s.matches.map(m => [m.id, m]));
  const incomplete = new Set(
    s.matches
      .filter(m => !m.homeId || !m.awayId)
      .map(
        m =>
          leagueOf(m.league) + ":" + (m.kickoff ? Date.parse(m.kickoff) : "*")
      )
  );
  const localByPair = index(s.matches, m =>
    pairKey(leagueOf(m.league) ?? "unsupported", m.homeId, m.awayId)
  );
  // Already covered manual rounds do not consume either of the two automation slots.
  // Managed rounds DO consume a slot, so polling again cannot walk through the season.
  const manual = (f: Fixture) => {
    const league = f.competition.code;
    const key = pairKey(
      league,
      resolve(league, f.homeTeam.id!),
      resolve(league, f.awayTeam.id!)
    );
    const candidates = localByPair.get(key);
    return (
      candidates?.length === 1 &&
      !candidates[0].managed &&
      !!candidates[0].kickoff &&
      Date.parse(candidates[0].kickoff) === at(f)
    );
  };
  const rounds = new Map(
    Array.from(perLeague).map(([k, v]) => [k, upcoming(v, now, manual)])
  );
  const linked = new Map(s.links.map(l => [l.externalId, l]));
  const taken = new Set(s.links.map(l => l.matchId));
  const votes = index(s.votes, v => v.matchId);
  const previous = new Map(s.observations.map(o => [o.externalId, o]));
  const next: Observation[] = [];
  const newFixtures: Array<Fixture> = [];
  const scored = new Map(s.settlements.map(x => [x.externalId, x.score]));
  let last = s.matches.reduce((max, m) => Math.max(max, m.id), 0);

  for (const l of s.links) {
    const m = localById.get(l.matchId)!;
    if (
      l.season === season &&
      !byId.has(l.externalId) &&
      ["open", "closed"].includes(m.status)
    )
      actions.push({
        externalId: l.externalId,
        matchId: m.id,
        action: "hold",
        reason: "missing-feed",
      });
  }
  for (const f of incoming) {
    const league = f.competition.code,
      ext = f.id,
      kick = at(f),
      cutoff = kick - 30 * minute;
    const pin = linked.get(ext);
    let m = pin ? localById.get(pin.matchId) : undefined;
    const record = (
      action: Decision["action"],
      reason: string,
      extra: Partial<Decision> = {}
    ) =>
      actions.push({
        externalId: ext,
        matchId: m?.id,
        action,
        reason,
        ...extra,
      });
    const hold = (reason: string) => record("hold", reason);
    if (Number(f.season.startDate.slice(0, 4)) !== season) {
      hold("wrong-season");
      continue;
    }
    if (byId.get(ext)!.length !== 1) {
      hold("duplicate-id");
      continue;
    }
    const h = f.homeTeam.id,
      a = f.awayTeam.id;
    if (!h || !a || h === a) {
      hold("unknown-participants");
      continue;
    }
    if (byPair.get(pairKey(league, h, a))!.length !== 1) {
      hold("duplicate-pair");
      continue;
    }
    const home = resolve(league, h),
      away = resolve(league, a);
    if (!home || !away || home === away) {
      hold("team-mapping");
      continue;
    }
    if (
      pin &&
      (pin.league !== league ||
        pin.season !== season ||
        pin.home !== h ||
        pin.away !== a ||
        pin.stage !== f.stage ||
        pin.matchday !== f.matchday ||
        !m ||
        leagueOf(m.league) !== league ||
        m.homeId !== home ||
        m.awayId !== away)
    ) {
      hold("identity-drift");
      continue;
    }
    if (
      !pin &&
      (incomplete.has(league + ":*") || incomplete.has(league + ":" + kick))
    ) {
      hold("incomplete-legacy");
      continue;
    }
    const candidates = localByPair.get(pairKey(league, home, away)) ?? [];
    const exact = candidates.filter(
      x => x.kickoff && Date.parse(x.kickoff) === kick
    );
    if (exact.length > 1 || (pin && exact.length === 1 && exact[0] !== m)) {
      hold("ambiguous");
      continue;
    }
    if (!pin) {
      m = exact[0];
      if (m && taken.has(m.id)) {
        hold("already-linked");
        continue;
      }
      if (
        !m &&
        candidates.some(
          x =>
            !x.kickoff ||
            !isEarlierSettlement(
              x.status,
              Date.parse(x.kickoff),
              Date.parse(f.season.startDate)
            )
        )
      ) {
        if (candidates.length === 1) m = candidates[0];
        hold("possible-reschedule");
        continue;
      }
    }
    const bind = (row: Match) => {
      const entry = {
        externalId: ext,
        matchId: row.id,
        league,
        season,
        home: h,
        away: a,
        stage: f.stage,
        matchday: f.matchday,
      };
      s.links.push(entry);
      taken.add(row.id);
    };
    if (m?.status === "settled" || m?.status === "cancelled") {
      const final = f.status === "FINISHED" ? regulation(f) : undefined;
      if (
        m.status === "settled" &&
        (!final ||
          final.result !== m.result ||
          (scored.has(ext) && scored.get(ext) !== final.score))
      )
        hold("result-conflict");
      else record("skip", "historical");
      continue;
    }
    if (
      m &&
      (!m.active || m.result !== null || (!m.managed && m.status === "draft"))
    ) {
      hold("protected");
      continue;
    }
    if (
      (league !== "CL" && (!f.matchday || f.stage !== "REGULAR_SEASON")) ||
      /QUALIF|PRELIMINARY/.test(f.stage)
    ) {
      hold("unsupported-round");
      continue;
    }
    if (f.status !== "FINISHED" && !scheduled(f)) {
      hold("provider-" + f.status);
      continue;
    }
    if (!m) {
      if (!scheduled(f) || cutoff <= now) {
        record("skip", "no-backfill");
        continue;
      }
      if (!rounds.get(league)?.has(roundKey(f))) {
        record("skip", "later-round");
        continue;
      }
      const config = policy.newRewards[league];
      const cost = money.safeParse(policy.newCosts?.[league] ?? "0.00");
      if (!cost.success) {
        hold("cost-policy");
        continue;
      }
      const parsed = reward.safeParse(config);
      if (!parsed.success || !validReward(parsed.data, kick)) {
        hold("reward-policy");
        continue;
      }
      m = {
        id: ++last,
        league,
        voteCost: cost.data,
        homeId: home,
        awayId: away,
        kickoff: f.utcDate,
        deadline: new Date(cutoff).toISOString(),
        status: kick - now <= 7 * day ? "open" : "draft",
        result: null,
        active: true,
        reward: parsed.data,
        managed: true,
      };
      s.matches.push(m);
      bind(m);
      newFixtures.push(f);
      record("create", m.status);
      continue;
    }
    const ballot = votes.get(m.id) ?? [];
    if (!m.kickoff || Date.parse(m.kickoff) !== kick) {
      if (
        !m.managed ||
        !validReward(m.reward, kick) ||
        ballot.length ||
        !scheduled(f) ||
        cutoff <= now ||
        m.status === "closed" ||
        Date.parse(m.deadline) <= now
      ) {
        hold("kickoff-changed");
        continue;
      }
      m.kickoff = f.utcDate;
      m.deadline = new Date(cutoff).toISOString();
      m.status = kick - now <= 7 * day ? "open" : "draft";
      record("reschedule", "unvoted-managed");
      continue;
    }
    if (
      scheduled(f) &&
      m.status === "open" &&
      (!validReward(m.reward, kick) || Date.parse(m.deadline) > kick)
    ) {
      hold("voting-policy");
      continue;
    }
    if (!pin) {
      bind(m);
      record("link", "exact");
      if (!policy.observeOnLink || f.status !== "FINISHED") continue;
    }
    if (scheduled(f)) {
      if (
        m.status === "draft" &&
        m.managed &&
        kick - now <= 7 * day &&
        now < Date.parse(m.deadline)
      ) {
        if (!validReward(m.reward, kick)) {
          hold("reward-policy");
          continue;
        }
        m.status = "open";
        record("open", "voting-window");
      } else if (m.status === "open" && now >= Date.parse(m.deadline)) {
        m.status = "closed";
        record("close", "deadline");
      } else record("skip", "unchanged");
      continue;
    }
    if (
      !["open", "closed"].includes(m.status) ||
      kick >= now ||
      Date.parse(m.deadline) > now ||
      Date.parse(m.deadline) > kick
    ) {
      hold("not-due");
      continue;
    }
    const final = regulation(f);
    if (!final) {
      hold("invalid-score");
      continue;
    }
    if (s.settlements.some(x => x.matchId === m!.id || x.externalId === ext)) {
      hold("settlement-review");
      continue;
    }
    if (
      !validReward(m.reward, now) ||
      ballot.some(v => v.status !== "pending") ||
      s.grants.some(g => g.matchId === m!.id)
    ) {
      hold("reward-review");
      continue;
    }
    const signature = JSON.stringify([
      league,
      season,
      h,
      a,
      kick,
      final.score,
      final.result,
      f.score.duration,
      m.deadline,
      m.voteCost,
      m.reward,
      ballot
        .map(v => [v.id, v.userId, v.prediction])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ]);
    const old = previous.get(ext),
      elapsed = old ? now - Date.parse(old.at) : 0;
    if (
      !old ||
      old.matchId !== m.id ||
      old.signature !== signature ||
      elapsed < 0 ||
      elapsed > 45 * minute ||
      Date.parse(old.at) < kick
    ) {
      next.push({ externalId: ext, matchId: m.id, at: policy.now, signature });
      record("observe", "first-or-changed", final);
      continue;
    }
    if (elapsed < 15 * minute) {
      next.push(old);
      record("observe", "waiting", final);
      continue;
    }
    let winners = 0;
    for (const v of ballot) {
      v.status = v.prediction === final.result ? "won" : "lost";
      if (v.status === "won") {
        s.grants.push({
          voteId: v.id,
          matchId: m.id,
          userId: v.userId,
          reward: m.reward,
        });
        winners++;
      }
    }
    m.status = "settled";
    m.result = final.result;
    s.settlements.push({ externalId: ext, matchId: m.id, score: final.score });
    record("settle", "simulation-only", { ...final, winners });
  }
  s.observations = next;
  return { state: s, actions, newFixtures };
}

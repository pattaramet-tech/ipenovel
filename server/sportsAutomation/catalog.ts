import type {
  SportsCompetition,
  SportsMatch,
  SportsMatchVote,
  SportsTeam,
  SportsCompetitionTeam,
} from "../../drizzle/schema";
import {
  leagueOf,
  competitions,
  leagues,
  type Fixture,
  type League,
} from "./footballData";
import { snapshot, type Reward, type Snapshot } from "./engine";

export type Catalog = {
  competitions: Pick<SportsCompetition, "id" | "code" | "isActive">[];
  teams: Pick<SportsTeam, "id" | "name" | "isActive">[];
  memberships: Pick<SportsCompetitionTeam, "teamId" | "competitionId">[];
  matches: Pick<
    SportsMatch,
    | "id"
    | "competitionId"
    | "homeTeamId"
    | "awayTeamId"
    | "matchStartAt"
    | "voteDeadlineAt"
    | "voteCostPoints"
    | "status"
    | "result"
    | "isActive"
    | "rewardKind"
    | "rewardPointsAmount"
    | "rewardDiscountType"
    | "rewardDiscountValue"
    | "rewardMinPurchaseAmount"
    | "rewardCouponExpiresAt"
  >[];
  votes: Pick<
    SportsMatchVote,
    "id" | "userId" | "matchId" | "prediction" | "status"
  >[];
};
export type Mapping = { league: League; externalId: number; localId: number };

function rewardOf(m: Catalog["matches"][number]): Reward | null {
  if (m.rewardKind === "points")
    return m.rewardPointsAmount
      ? { kind: "points", amount: m.rewardPointsAmount }
      : null;
  if (!m.rewardDiscountType || !m.rewardDiscountValue) return null;
  return {
    kind: "coupon",
    amount: m.rewardDiscountValue,
    discount: m.rewardDiscountType,
    minimum: m.rewardMinPurchaseAmount ?? "0.00",
    expires: m.rewardCouponExpiresAt?.toISOString() ?? null,
  };
}

// Accept already loaded rows only. No ORM/repository import at runtime.
// Team names are display-only. Only explicit provider IDs and active memberships can authorize a match.
export function project(c: Catalog, reviewed: Mapping[]): Snapshot {
  const ids = new Map<number, League>();
  for (const l of c.competitions) {
    const code = leagueOf(l.code);
    if (!code || !l.isActive) continue;
    if (Array.from(ids.values()).includes(code) || ids.has(l.id))
      throw new Error("Ambiguous competition");
    ids.set(l.id, code);
  }
  const active = new Set(c.teams.filter(t => t.isActive).map(t => t.id));
  const valid = new Set(
    c.memberships
      .filter(r => active.has(r.teamId) && ids.has(r.competitionId))
      .map(r => ids.get(r.competitionId) + ":" + r.teamId)
  );
  const teams = reviewed.map(t => ({
    ...t,
    active: valid.has(t.league + ":" + t.localId),
  }));
  return snapshot.parse({
    teams,
    votes: c.votes,
    matches: c.matches.map(m => ({
      id: m.id,
      league: ids.get(m.competitionId ?? 0) ?? "UNMAPPED",
      homeId: m.homeTeamId,
      awayId: m.awayTeamId,
      kickoff: m.matchStartAt?.toISOString() ?? null,
      deadline: m.voteDeadlineAt.toISOString(),
      voteCost: m.voteCostPoints,
      status: m.status,
      result: m.result,
      active: m.isActive,
      reward: rewardOf(m),
    })),
  });
}

// New league and team proposals are intentionally separate from approved mappings.
export function catalogPreview(fixtures: Fixture[], state: Snapshot) {
  return leagues.map(league => {
    const list = fixtures.filter(f => f.competition.code === league);
    const teams = new Map<number, string>();
    for (const f of list)
      for (const t of [f.homeTeam, f.awayTeam])
        if (t.id && t.name) teams.set(t.id, t.name);
    return {
      league,
      name: competitions[league],
      fixtures: list.length,
      teams: Array.from(teams).map(([externalId, name]) => {
        const found = state.teams.filter(
          t =>
            t.active &&
            leagueOf(t.league) === league &&
            t.externalId === externalId
        );
        return {
          externalId,
          name,
          localId: found.length === 1 ? found[0].localId : null,
        };
      }),
    };
  });
}

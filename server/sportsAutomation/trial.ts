import {
  simulate,
  minute,
  snapshot,
  type Snapshot,
  type Reward,
} from "./engine";
import { leagues, type Fixture, type League } from "./footballData";
type Club = { league: League; id: number; name: string; blocked: boolean };
export type PickSide = Snapshot["votes"][number]["prediction"];
export type Trial = {
  active: boolean;
  updated: number;
  clubs: Club[];
  seed: Snapshot;
  feed: Fixture[];
  held: number[];
  season: number;
};
const award = (i: number): Reward =>
  i % 2
    ? { kind: "points", amount: "10.00" }
    : {
        kind: "coupon",
        amount: "5.00",
        minimum: "50.00",
        expires: null,
        discount: "flat",
      };
const idKey = (l: string, id: number) => l + ":" + id;
function preview(t: Trial, now: number) {
  const projected = snapshot.parse(t.seed);
  projected.teams = t.clubs.map(c => ({
    league: c.league,
    externalId: c.id,
    localId: c.id,
    active: !c.blocked,
  }));
  return simulate(projected, t.feed, {
    now: new Date(now).toISOString(),
    observeOnLink: true,
    season: t.season,
    newCosts: Object.fromEntries(leagues.map(l => [l, "0.00"])),
    newRewards: Object.fromEntries(leagues.map((l, i) => [l, award(i)])),
  });
}
// IDs in the sandbox are provider IDs, scoped by competition. Never map by name or resolve an app account.
export function refreshTrial(
  prior: Trial | undefined,
  feed: Fixture[],
  season: number,
  now: number
): Trial {
  if (prior && prior.season !== season) throw Error("Season changed");
  const clubs = new Map(
    (prior?.clubs ?? []).map(c => [idKey(c.league, c.id), c])
  );
  const observed = new Map<string, string>();
  const ids = new Set<number>();
  for (const f of feed) {
    if (ids.has(f.id)) throw Error("Duplicate fixture");
    ids.add(f.id);
    for (const team of [f.homeTeam, f.awayTeam]) {
      if (!team.id || !team.name) continue;
      const league = f.competition.code,
        k = idKey(league, team.id);
      if (observed.has(k) && observed.get(k) !== team.name)
        throw Error("Ambiguous club");
      observed.set(k, team.name);
      const old = clubs.get(k);
      clubs.set(k, {
        league,
        id: team.id,
        name: team.name,
        blocked: old?.blocked ?? false,
      });
    }
  }
  const t: Trial = {
    active: prior?.active ?? false,
    updated: now,
    season,
    clubs: Array.from(clubs.values()),
    feed,
    seed: prior?.seed ?? snapshot.parse({ teams: [], votes: [], matches: [] }),
    held: [],
  };
  if (t.active) advance(t, now);
  return t;
}
function advance(t: Trial, now: number) {
  const out = preview(t, now);
  t.seed = out.state;
  t.held = out.actions.filter(d => d.action === "hold").map(d => d.externalId);
}
export function activateTrial(t: Trial, now: number) {
  const proposed = preview(t, t.updated).newFixtures;
  if (
    t.active ||
    !proposed.length ||
    proposed.some(f => Date.parse(f.utcDate) - 30 * minute <= now)
  )
    throw Error("No preview");
  // Three anonymous ballots on a bounded cross-league set of finished matches.
  // No scores are trusted on the first sighting.
  let id = 0;
  const eligible = t.feed.filter(
    f =>
      f.status === "FINISHED" &&
      !/QUALIF|PRELIMINARY/.test(f.stage) &&
      (f.competition.code === "CL" ||
        (f.stage === "REGULAR_SEASON" && !!f.matchday)) &&
      f.score.duration === "REGULAR" &&
      f.homeTeam.id &&
      f.awayTeam.id &&
      Date.parse(f.utcDate) < now &&
      [f.homeTeam, f.awayTeam].every(team =>
        t.clubs.some(
          c => c.league === f.competition.code && c.id === team.id && !c.blocked
        )
      )
  );
  for (const [i, l] of Array.from(leagues.entries()))
    for (const f of eligible
      .filter(f => f.competition.code === l)
      .slice(0, i < 2 ? 4 : 3)) {
      t.seed.matches.push({
        id: ++id,
        league: l,
        homeId: f.homeTeam.id!,
        awayId: f.awayTeam.id!,
        kickoff: f.utcDate,
        deadline: new Date(Date.parse(f.utcDate) - 30 * minute).toISOString(),
        status: "closed",
        result: null,
        active: true,
        managed: false,
        reward: award(id),
      });
      for (const [j, prediction] of Array.from(
        (["home_win", "draw", "away_win"] as const).entries()
      ))
        t.seed.votes.push({
          id: t.seed.votes.length + 1,
          matchId: id,
          userId: j + 1,
          prediction,
          status: "pending",
        });
    }
  t.active = true;
  advance(t, t.updated);
}
export function toggleTrial(t: Trial, league: string, id: number) {
  const club = t.clubs.find(c => c.league === league && c.id === id);
  if (!club || t.active) throw Error("Locked");
  club.blocked = !club.blocked;
}
function provider(t: Trial, link: Snapshot["links"][number]) {
  const f = t.feed.find(x => x.id === link.externalId);
  return t.held.includes(link.externalId) &&
    ["TIMED", "FINISHED"].includes(f?.status ?? "")
    ? "REVIEW"
    : (f?.status ?? "MISSING");
}
export function trialVote(
  t: Trial,
  id: number,
  actor: number,
  prediction: PickSide,
  now: number
) {
  const m = t.seed.matches.find(m => m.id === id),
    link = t.seed.links.find(x => x.matchId === id);
  if (
    !t.active ||
    !link ||
    provider(t, link) !== "TIMED" ||
    !m?.active ||
    m.status !== "open" ||
    Date.parse(m.deadline) <= now ||
    t.seed.votes.some(v => v.matchId === id && v.userId === actor + 3)
  )
    throw Error("Unavailable");
  t.seed.votes.push({
    id: t.seed.votes.length + 1,
    matchId: id,
    userId: actor + 3,
    prediction,
    status: "pending",
  });
}
// Only label a leg when a unique reverse fixture in the same knockout tie is known.
function knockoutLeg(t: Trial, link: Snapshot["links"][number]) {
  if (
    link.league !== "CL" ||
    !/^(?:PLAYOFFS|PLAY_OFF_ROUND|LAST_16|ROUND_OF_16|QUARTER_FINALS|SEMI_FINALS)$/.test(
      link.stage
    )
  )
    return null;
  const legs = t.feed.filter(
    f =>
      f.competition.code === "CL" &&
      f.stage === link.stage &&
      Number(f.season.startDate.slice(0, 4)) === link.season &&
      !["POSTPONED", "CANCELLED", "SUSPENDED"].includes(f.status) &&
      ((f.homeTeam.id === link.home && f.awayTeam.id === link.away) ||
        (f.homeTeam.id === link.away && f.awayTeam.id === link.home))
  );
  if (
    legs.length !== 2 ||
    legs[0].homeTeam.id === legs[1].homeTeam.id ||
    Date.parse(legs[0].utcDate) === Date.parse(legs[1].utcDate)
  )
    return null;
  const index = legs
    .sort((a, b) => Date.parse(a.utcDate) - Date.parse(b.utcDate))
    .findIndex(f => f.id === link.externalId);
  return index < 0 ? null : index + 1;
}
export function trialBoard(t: Trial, actor: number, admin: boolean) {
  const s = t.active || !admin ? t.seed : preview(t, t.updated).state;
  const names = new Map(t.clubs.map(c => [idKey(c.league, c.id), c.name]));
  const rows = (admin || t.active ? s.matches : [])
    .map(m => {
      const link = s.links.find(x => x.matchId === m.id);
      const v = s.votes.find(v => v.matchId === m.id && v.userId === actor + 3);
      const g = s.grants.find(
        g => g.matchId === m.id && (admin || g.voteId === v?.id)
      );
      const status = link ? provider(t, link) : "MISSING";
      const award = g?.reward;
      return {
        id: m.id,
        league: m.league,
        day: link?.matchday ?? null,
        stage: link?.stage ?? null,
        leg: link ? knockoutLeg(t, link) : null,
        home: names.get(idKey(m.league, m.homeId!)) ?? "–",
        away: names.get(idKey(m.league, m.awayId!)) ?? "–",
        kick: m.kickoff!,
        status: m.status === "open" && status !== "TIMED" ? "closed" : m.status,
        provider: status,
        score: s.settlements.find(x => x.matchId === m.id)?.score ?? null,
        prediction: v?.prediction ?? null,
        result: m.result,
        reward: award
          ? award.kind === "points"
            ? award.amount + " คะแนน"
            : "คูปอง " + award.amount + " บาท"
          : null,
        preview: !t.active,
      };
    })
    .sort(
      (a, b) =>
        Number(b.status === "open") - Number(a.status === "open") ||
        a.kick.localeCompare(b.kick)
    );
  return {
    active: t.active,
    season: t.season,
    updated: t.updated,
    clubs: admin ? t.clubs : [],
    rows,
  };
}

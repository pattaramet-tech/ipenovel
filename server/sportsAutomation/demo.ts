import { leagues, type Fixture, type League } from "./footballData";
import { snapshot, type Match, type Reward, minute } from "./engine";

export const start = Date.parse("2026-12-29T10:00:00Z");
export const time = (delta = 0) =>
  new Date(start + delta * minute).toISOString();
export const points: Reward = { kind: "points", amount: "2.00" };
export const coupon: Reward = {
  kind: "coupon",
  amount: "10.00",
  discount: "percentage",
  minimum: "50.00",
  expires: time(30 * 1440),
};

export function game(league: League, override: Partial<Fixture> = {}): Fixture {
  const offset = leagues.indexOf(league) * 100;
  return {
    id: offset + 1,
    competition: { code: league },
    season: { startDate: "2026-08-01" },
    stage: league === "CL" ? "LAST_16" : "REGULAR_SEASON",
    matchday: 18,
    utcDate: time(1440),
    status: "TIMED",
    homeTeam: { id: offset + 1, name: league + " A" },
    awayTeam: { id: offset + 2, name: league + " B" },
    score: { duration: "REGULAR", fullTime: { home: null, away: null } },
    ...override,
  };
}
export const finalScore = {
  duration: "REGULAR",
  fullTime: { home: 2, away: 1 },
};
export function example() {
  const teams = leagues.flatMap((league, i) =>
    [1, 2, 3, 4].map(n => ({
      league,
      externalId: i * 100 + n,
      localId: i * 100 + n + 1000,
      active: true,
    }))
  );
  const matches: Match[] = leagues.map((league, i) => ({
    id: i + 1,
    league:
      league === "PL"
        ? "EPL"
        : league === "CL"
          ? "UCL"
          : league === "PD"
            ? "LL"
            : league,
    homeId: i * 100 + 1001,
    awayId: i * 100 + 1002,
    kickoff: time(-160),
    deadline: time(-190),
    status: "open",
    result: null,
    active: true,
    reward: i % 2 ? coupon : points,
    managed: false,
  }));
  const votes = matches.flatMap(m =>
    (["home_win", "away_win", "draw"] as const).map((prediction, index) => ({
      prediction,
      matchId: m.id,
      id: m.id * 10 + index,
      userId: index + 10,
      status: "pending",
    }))
  );
  const fixtures = leagues.flatMap((league, i) => [
    game(league, {
      utcDate: time(-160),
      matchday: 17,
      status: "FINISHED",
      score:
        league === "CL"
          ? {
              duration: "PENALTY_SHOOTOUT",
              fullTime: { home: 5, away: 4 },
              regularTime: { home: 1, away: 1 },
            }
          : finalScore,
    }),
    game(league, {
      id: i * 100 + 2,
      homeTeam: { id: i * 100 + 3, name: league + " C" },
      awayTeam: { id: i * 100 + 4, name: league + " D" },
    }),
  ]);
  return {
    initial: snapshot.parse({ teams, matches, votes }),
    fixtures,
    settings: {
      season: 2026,
      newRewards: Object.fromEntries(
        leagues.map((league, i) => [league, i % 2 ? coupon : points])
      ),
    },
  };
}

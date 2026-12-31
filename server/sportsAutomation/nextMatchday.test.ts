import { vi, beforeEach, afterEach, describe, expect, it } from "vitest";
import type { drizzle } from "drizzle-orm/mysql2";
import {
  sportsFixtureBindings,
  sportsCompetitionTeams,
  sportsCompetitions,
  sportsMatches,
  sportsTeams,
} from "../../drizzle/schema";
import { minute, type Reward } from "./engine";
import type { Fixture, League } from "./footballData";
import {
  addMatchday,
  addMatchdayWithReport,
  planNextMatchday,
  type NextMatchdayConfig,
  type NextMatchdayState,
} from "./nextMatchday";

const now = Date.parse("2026-12-31T10:00:00.000Z");
const kickoff = new Date(now + 2 * 60 * minute).toISOString();
const pointsReward: Reward = { kind: "points", amount: "2.00" };
const couponReward: Reward = {
  kind: "coupon",
  amount: "10.00",
  discount: "percentage",
  minimum: "50.00",
  expires: new Date(now + 30 * 24 * 60 * minute).toISOString(),
};

function fixture(league: League, override: Partial<Fixture> = {}): Fixture {
  return {
    id: 101,
    competition: { code: league },
    season: { startDate: "2026-08-01" },
    stage: league === "CL" ? "LAST_16" : "REGULAR_SEASON",
    matchday: 18,
    utcDate: kickoff,
    status: "TIMED",
    homeTeam: { id: 1, name: "Home FC" },
    awayTeam: { id: 2, name: "Away FC" },
    score: {
      duration: "REGULAR",
      fullTime: { home: null, away: null },
    },
    ...override,
  };
}

function config(
  league: League,
  override: Partial<NextMatchdayConfig> = {}
): NextMatchdayConfig {
  return {
    league,
    season: 2026,
    mappings: [
      { league, externalId: 1, localId: 11 },
      { league, externalId: 2, localId: 12 },
    ],
    fixtureIds: league === "CL" ? [] : [1, 2, 3, 4, 101, 102, 103],
    cost: "5.50",
    reward: pointsReward,
    leadMinutes: 30,
    ...override,
  };
}

function state(
  league: League,
  override: Partial<NextMatchdayState> = {}
): NextMatchdayState {
  return {
    competitions: [
      { id: 7, code: league, name: "Premier League", isActive: true },
    ],
    teams: [
      { id: 11, name: "Home FC", isActive: true, logoImageUrl: "/home.png" },
      { id: 12, name: "Away FC", isActive: true, logoImageUrl: null },
    ],
    memberships: [
      { competitionId: 7, teamId: 11 },
      { competitionId: 7, teamId: 12 },
    ],
    matches: [],
    ...override,
  };
}

function expandedLeagueState() {
  const base = state("PL");
  return state("PL", {
    teams: [
      ...base.teams,
      { id: 13, name: "Third FC", isActive: true },
      { id: 14, name: "Fourth FC", isActive: true },
    ],
    memberships: [
      ...base.memberships,
      { competitionId: 7, teamId: 13 },
      { competitionId: 7, teamId: 14 },
    ],
  });
}

function expandedMappings(league: League) {
  return [
    { league, externalId: 1, localId: 11 },
    { league, externalId: 2, localId: 12 },
    { league, externalId: 3, localId: 13 },
    { league, externalId: 4, localId: 14 },
  ];
}

describe("planNextMatchday", () => {
  it("selects only the earliest future confirmed TIMED matchday/stage", () => {
    const feed = [
      fixture("PL", {
        id: 1,
        matchday: 19,
        homeTeam: { id: 3, name: "Third FC" },
        awayTeam: { id: 4, name: "Fourth FC" },
        utcDate: new Date(now + 10 * 24 * 60 * minute).toISOString(),
      }),
      fixture("PL", {
        id: 2,
        matchday: 18,
        homeTeam: { id: 1, name: "Home FC" },
        awayTeam: { id: 2, name: "Away FC" },
        utcDate: new Date(now + 2 * 24 * 60 * minute).toISOString(),
      }),
    ];
    const plan = planNextMatchday(
      config("PL", { mappings: expandedMappings("PL") }),
      feed,
      expandedLeagueState(),
      now
    );
    expect(plan.round).toBe("REGULAR_SEASON:18");
    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0].homeTeamId).toBe(11);
    expect(plan.rows[0].awayTeamId).toBe(12);
    expect(plan.rows[0].voteCostPoints).toBe("5.50");
    expect(plan.rejected).toContainEqual({
      fixtureId: 1,
      reason: "later-round",
    });
  });

  it("ignores non-TIMED and past kickoffs when choosing a round", () => {
    const feed = [
      fixture("PL", {
        id: 1,
        matchday: 18,
        status: "SCHEDULED",
        homeTeam: { id: 3, name: "Third FC" },
        awayTeam: { id: 4, name: "Fourth FC" },
      }),
      fixture("PL", {
        id: 2,
        matchday: 18,
        homeTeam: { id: 5, name: "Fifth FC" },
        awayTeam: { id: 6, name: "Sixth FC" },
        utcDate: new Date(now - minute).toISOString(),
      }),
      fixture("PL", {
        id: 3,
        matchday: 19,
        utcDate: new Date(now + 5 * 24 * 60 * minute).toISOString(),
      }),
    ];
    const plan = planNextMatchday(
      config("PL", { mappings: expandedMappings("PL") }),
      feed,
      expandedLeagueState(),
      now
    );
    expect(plan.round).toBe("REGULAR_SEASON:19");
    expect(plan.rows).toHaveLength(1);
    expect(plan.rejected).toEqual(
      expect.arrayContaining([
        { fixtureId: 1, reason: "not-timed" },
        { fixtureId: 2, reason: "past-kickoff" },
      ])
    );
  });

  it("does not walk through an earlier rejected round", () => {
    const feed = [
      fixture("PL", {
        id: 1,
        matchday: 18,
        homeTeam: { id: 1, name: "Home FC" },
        awayTeam: { id: 2, name: "Away FC" },
      }),
      fixture("PL", {
        id: 2,
        matchday: 19,
        homeTeam: { id: 3, name: "Third FC" },
        awayTeam: { id: 4, name: "Fourth FC" },
        utcDate: new Date(now + 8 * 24 * 60 * minute).toISOString(),
      }),
    ];
    const plan = planNextMatchday(
      config("PL", { mappings: expandedMappings("PL") }),
      feed,
      state("PL", {
        teams: expandedLeagueState().teams,
        memberships: expandedLeagueState().memberships,
        matches: [
          {
            id: 5,
            competitionId: 7,
            homeTeamId: 11,
            awayTeamId: 12,
            status: "open",
            isActive: true,
            matchStartAt: new Date(now + 2 * 24 * 60 * minute),
          },
        ],
      }),
      now
    );
    expect(plan.round).toBe("REGULAR_SEASON:18");
    expect(plan.rows).toEqual([]);
    expect(plan.rejected).toEqual(
      expect.arrayContaining([
        { fixtureId: 1, reason: "existing-pair" },
        { fixtureId: 2, reason: "later-round" },
      ])
    );
  });

  it("preserves the voting window using leadMinutes; expired windows reject", () => {
    const featured = fixture("PL", {
      utcDate: new Date(now + 20 * minute).toISOString(),
    });
    const rejected = planNextMatchday(
      config("PL", { leadMinutes: 30 }),
      [featured],
      state("PL"),
      now
    );
    expect(rejected.rows).toEqual([]);
    expect(rejected.rejected).toContainEqual({
      fixtureId: 101,
      reason: "voting-window-closed",
    });

    const allowed = planNextMatchday(
      config("PL", { leadMinutes: 30 }),
      [fixture("PL")],
      state("PL"),
      now
    );
    expect(allowed.rows[0].voteDeadlineAt).toEqual(
      new Date(now + 2 * 60 * minute - 30 * minute)
    );
    expect(allowed.rows[0].status).toBe("open");
  });

  it("opens within seven days and drafts farther away", () => {
    const far = planNextMatchday(
      config("PL"),
      [
        fixture("PL", {
          utcDate: new Date(now + 8 * 24 * 60 * minute).toISOString(),
        }),
      ],
      state("PL"),
      now
    );
    expect(far.rows[0].status).toBe("draft");
  });

  it("requires explicit fixtureIds for Champions League", () => {
    const feed = [fixture("CL")];
    const blocked = planNextMatchday(config("CL"), feed, state("CL"), now);
    expect(blocked.rows).toEqual([]);
    expect(blocked.rejected).toContainEqual({
      fixtureId: 101,
      reason: "not-allowed",
    });

    const allowed = planNextMatchday(
      config("CL", { fixtureIds: [101] }),
      feed,
      state("CL"),
      now
    );
    expect(allowed.rows).toHaveLength(1);
    expect(allowed.rows[0].leagueName).toBe("Premier League");
  });

  it("uses fixtureIds as an allowlist when provided for domestic leagues", () => {
    const feed = [
      fixture("PL", { id: 1 }),
      fixture("PL", {
        id: 2,
        homeTeam: { id: 3, name: "Third" },
        awayTeam: { id: 4, name: "Fourth" },
      }),
    ];
    const plan = planNextMatchday(
      config("PL", {
        fixtureIds: [2],
        mappings: [
          { league: "PL", externalId: 1, localId: 11 },
          { league: "PL", externalId: 2, localId: 12 },
          { league: "PL", externalId: 3, localId: 13 },
          { league: "PL", externalId: 4, localId: 14 },
        ],
      }),
      feed,
      state("PL", {
        teams: [
          ...state("PL").teams,
          { id: 13, name: "Third", isActive: true },
          { id: 14, name: "Fourth", isActive: true },
        ],
        memberships: [
          ...state("PL").memberships,
          { competitionId: 7, teamId: 13 },
          { competitionId: 7, teamId: 14 },
        ],
      }),
      now
    );
    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0].homeTeamId).toBe(13);
  });

  it("applies points and coupon reward rules correctly", () => {
    const points = planNextMatchday(
      config("PL", { reward: pointsReward }),
      [fixture("PL")],
      state("PL"),
      now
    );
    expect(points.rows[0]).toMatchObject({
      rewardKind: "points",
      rewardPointsAmount: "2.00",
      rewardDiscountType: null,
      rewardDiscountValue: null,
      rewardMinPurchaseAmount: null,
      rewardCouponExpiresAt: null,
    });

    const coupon = planNextMatchday(
      config("PL", { reward: couponReward }),
      [fixture("PL")],
      state("PL"),
      now
    );
    expect(coupon.rows[0]).toMatchObject({
      rewardKind: "coupon",
      rewardPointsAmount: null,
      rewardDiscountType: "percentage",
      rewardDiscountValue: "10.00",
      rewardMinPurchaseAmount: "50.00",
      rewardCouponExpiresAt: new Date(
        couponReward.kind === "coupon" ? couponReward.expires! : ""
      ),
    });

    const expired = planNextMatchday(
      config("PL", {
        reward: {
          ...couponReward,
          expires: new Date(now - minute).toISOString(),
        },
      }),
      [fixture("PL")],
      state("PL"),
      now
    );
    expect(expired.rows).toEqual([]);
    expect(expired.rejected).toContainEqual({
      fixtureId: 101,
      reason: "reward-policy",
    });
  });

  it("rejects unmapped, disabled, non-member and ambiguous identities", () => {
    const unmapped = planNextMatchday(
      config("PL", {
        mappings: [{ league: "PL", externalId: 1, localId: 11 }],
      }),
      [fixture("PL")],
      state("PL"),
      now
    );
    expect(unmapped.rejected).toContainEqual({
      fixtureId: 101,
      reason: "team-mapping",
    });

    const inactive = planNextMatchday(
      config("PL"),
      [fixture("PL")],
      state("PL", {
        teams: [
          { id: 11, name: "Home FC", isActive: false },
          { id: 12, name: "Away FC", isActive: true },
        ],
      }),
      now
    );
    expect(inactive.rejected).toContainEqual({
      fixtureId: 101,
      reason: "inactive-team",
    });

    const nonMember = planNextMatchday(
      config("PL"),
      [fixture("PL")],
      state("PL", { memberships: [{ competitionId: 7, teamId: 11 }] }),
      now
    );
    expect(nonMember.rejected).toContainEqual({
      fixtureId: 101,
      reason: "missing-membership",
    });

    const ambiguousTeam = planNextMatchday(
      config("PL", {
        mappings: [
          { league: "PL", externalId: 1, localId: 11 },
          { league: "PL", externalId: 1, localId: 13 },
          { league: "PL", externalId: 2, localId: 12 },
        ],
      }),
      [fixture("PL")],
      state("PL", {
        teams: [
          ...state("PL").teams,
          { id: 13, name: "Other", isActive: true },
        ],
        memberships: [
          ...state("PL").memberships,
          { competitionId: 7, teamId: 13 },
        ],
      }),
      now
    );
    expect(ambiguousTeam.rejected).toContainEqual({
      fixtureId: 101,
      reason: "ambiguous-team",
    });

    const duplicatePair = planNextMatchday(
      config("PL", { fixtureIds: [1, 2] }),
      [
        fixture("PL", { id: 1 }),
        fixture("PL", {
          id: 2,
          utcDate: new Date(now + 3 * 60 * minute).toISOString(),
        }),
      ],
      state("PL"),
      now
    );
    expect(duplicatePair.rows).toEqual([]);
    expect(duplicatePair.rejected).toEqual(
      expect.arrayContaining([
        { fixtureId: 1, reason: "duplicate-pair" },
        { fixtureId: 2, reason: "duplicate-pair" },
      ])
    );
  });

  it("flags ambiguous local fixture reuse inside the same matchday", () => {
    const plan = planNextMatchday(
      config("PL", {
        mappings: [
          ...config("PL").mappings,
          { league: "PL", externalId: 3, localId: 13 },
          { league: "PL", externalId: 4, localId: 14 },
        ],
      }),
      [
        fixture("PL", { id: 1 }),
        fixture("PL", {
          id: 2,
          homeTeam: { id: 3, name: "Third" },
          awayTeam: { id: 4, name: "Fourth" },
          utcDate: new Date(now + 3 * 60 * minute).toISOString(),
        }),
      ],
      state("PL", {
        teams: [
          ...state("PL").teams,
          { id: 13, name: "Third", isActive: true },
          { id: 14, name: "Fourth", isActive: true },
        ],
        memberships: [
          ...state("PL").memberships,
          { competitionId: 7, teamId: 13 },
          { competitionId: 7, teamId: 14 },
        ],
      }),
      now
    );
    expect(plan.rows).toHaveLength(2);

    const ambiguous = planNextMatchday(
      config("PL", {
        mappings: [
          ...config("PL").mappings,
          { league: "PL", externalId: 3, localId: 11 },
          { league: "PL", externalId: 4, localId: 12 },
        ],
      }),
      [
        fixture("PL", { id: 1 }),
        fixture("PL", {
          id: 2,
          homeTeam: { id: 3, name: "Third" },
          awayTeam: { id: 4, name: "Fourth" },
          utcDate: new Date(now + 3 * 60 * minute).toISOString(),
        }),
      ],
      state("PL"),
      now
    );
    expect(ambiguous.rows).toEqual([]);
    expect(
      ambiguous.rejected.filter(r => r.reason === "ambiguous-team")
    ).toHaveLength(2);
  });

  it("only ignores settled older seasons with an unambiguous kickoff and identity", () => {
    const old = {
      id: 55,
      competitionId: 7,
      homeTeamId: 11,
      awayTeamId: 12,
      status: "settled",
      matchStartAt: "2025-11-03T12:00:00Z",
    };
    const check = (over: Partial<NextMatchdayState> = {}) =>
      planNextMatchday(
        config("PL", { fixtureIds: [101] }),
        [fixture("PL")],
        state("PL", { matches: [old], ...over }),
        now
      );
    expect(check().rows.map(x => x.fixtureId)).toEqual([101]);
    for (const matchStartAt of [
      null,
      "unknown",
      "2026-08-01T00:00:00Z",
      "2027-08-02T00:00:00Z",
    ]) {
      expect(check({ matches: [{ ...old, matchStartAt }] }).rows).toHaveLength(
        0
      );
    }
    for (const status of ["open", "closed", "draft", "cancelled"]) {
      expect(check({ matches: [{ ...old, status }] }).rejected[0].reason).toBe(
        "protected-pair"
      );
    }
    const bound = { matchId: 55, externalId: 99, league: "PL", season: 2025 };
    expect(check({ bindings: [bound] }).rows).toHaveLength(1);
    for (const b of [
      { ...bound, season: 2026 },
      { ...bound, league: "CL" },
      { ...bound, externalId: 101 },
    ]) {
      expect(check({ bindings: [b] }).rejected[0].reason).toBe(
        "binding-conflict"
      );
    }
    expect(check({ settledFixtureIds: [101] }).rejected[0].reason).toBe(
      "settled-fixture"
    );
  });

  it("rejects a kickoff outside its provider season and absent approved fixtures", () => {
    const check = (override: Partial<Fixture>) =>
      planNextMatchday(
        config("PL", { fixtureIds: [101, 102] }),
        [fixture("PL", override)],
        state("PL"),
        now
      );
    for (const utcDate of ["2027-08-01T00:00:00Z", "2026-07-31T23:59:59Z"]) {
      expect(check({ utcDate }).rejected).toContainEqual({
        fixtureId: 101,
        reason: "invalid-season",
      });
    }
    expect(check({ season: { startDate: "2026-02-30" } }).rows).toHaveLength(0);
    expect(check({}).rejected).toContainEqual({
      fixtureId: 102,
      reason: "missing-fixture",
    });
  });

  it("rejects an existing local pair in the same season regardless of time or status", () => {
    const existing = state("PL", {
      matches: [
        {
          id: 1,
          competitionId: 7,
          homeTeamId: 11,
          awayTeamId: 12,
          status: "cancelled",
          isActive: false,
          matchStartAt: new Date(now + 5 * 60 * minute),
        },
      ],
    });
    const plan = planNextMatchday(
      config("PL", { reward: couponReward }),
      [fixture("PL")],
      existing,
      now
    );
    expect(plan.rows).toEqual([]);
    expect(plan.rejected).toContainEqual({
      fixtureId: 101,
      reason: "existing-pair",
    });
  });
});

type FakeRow = Record<string, any>;

function fakeDb(options: {
  competitions: FakeRow[];
  teams: FakeRow[];
  memberships: FakeRow[];
  matches: FakeRow[];
  failInsertAt?: number;
}) {
  const inserts: FakeRow[] = [];
  let mutationCalls = 0;

  const chain = (rows: FakeRow[]) => {
    const result: any = {};
    result.from = () => result;
    result.where = () => result;
    result.orderBy = () => result;
    result.limit = () => result;
    result.for = () => result;
    result.then = (
      resolve: (value: FakeRow[]) => void,
      reject: (error: unknown) => void
    ) => Promise.resolve(rows).then(resolve, reject);
    return result;
  };

  const tx = {
    select: () => {
      let current: FakeRow[] = [];
      const query: any = {
        from(table: unknown) {
          current =
            table === sportsCompetitions
              ? options.competitions
              : table === sportsTeams
                ? options.teams
                : table === sportsCompetitionTeams
                  ? options.memberships
                  : table === sportsMatches
                    ? options.matches
                    : [];
          return query;
        },
        where: () => query,
        orderBy: () => query,
        for: () => query,
        then: (
          resolve: (value: FakeRow[]) => void,
          reject: (error: unknown) => void
        ) => Promise.resolve(current).then(resolve, reject),
      };
      return query;
    },
    insert: (table: unknown) => {
      if (table === sportsFixtureBindings)
        return {
          values: async (row: FakeRow) => {
            expect(row.externalId).toBe(101);
            expect(row.matchId).toBe(703);
            return [{ insertId: 0 }];
          },
        };
      if (table !== sportsMatches) throw new Error("Unexpected insert table");
      return {
        values: async (row: FakeRow) => {
          mutationCalls++;
          if (
            options.failInsertAt !== undefined &&
            inserts.length + 1 === options.failInsertAt
          )
            throw new Error("Insert failed");
          inserts.push(structuredClone(row));
          return [{ insertId: 703 }];
        },
      };
    },
    update: () => {
      mutationCalls++;
      throw new Error("Update is forbidden");
    },
    delete: () => {
      mutationCalls++;
      throw new Error("Delete is forbidden");
    },
    execute: async () => [[{ dbname: "ipenovel_test" }]],
  };

  const db = {
    transaction: async <T>(callback: (tx: typeof tx) => Promise<T>) =>
      callback(tx),
  };

  return {
    db: db as unknown as ReturnType<typeof drizzle>,
    inserts,
    mutations: () => mutationCalls,
  };
}

function transactionState(league: League) {
  return {
    competitions: [
      { id: 7, code: league, name: "Premier League", isActive: true },
    ],
    teams: [
      { id: 11, name: "Home FC", isActive: true, logoImageUrl: "/home.png" },
      { id: 12, name: "Away FC", isActive: true, logoImageUrl: null },
    ],
    memberships: [
      { competitionId: 7, teamId: 11 },
      { competitionId: 7, teamId: 12 },
    ],
    matches: [] as FakeRow[],
  };
}

describe("addMatchday transaction", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    for (const [k, v] of Object.entries({
      TEST_DATABASE_URL: "mysql://localhost/ipenovel_test",
      DATABASE_URL: "mysql://localhost/ipenovel_test",
      SPORTS_AUTO_ENABLED: "1",
      SPORTS_AUTO_SETTLE_ENABLED: "1",
      SPORTS_AUTO_STOP: "0",
      SPORTS_AUTO_POINTS_ENABLED: "1",
      SPORTS_AUTO_COUPONS_ENABLED: "1",
      DEPLOYMENT_ENVIRONMENT: "local",
    }))
      vi.stubEnv(k, v);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });
  it("reports only approved skips without exposing the rest of the feed", async () => {
    const fake = fakeDb(transactionState("PL"));
    const result = await addMatchdayWithReport(
      fake.db,
      config("PL", { fixtureIds: [101] }),
      [fixture("PL", { status: "POSTPONED" }), fixture("PL", { id: 222 })],
      () => {}
    );
    expect(result).toEqual({
      created: 0,
      skipped: [{ fixtureId: 101, reason: "not-timed" }],
    });
    expect(fake.mutations()).toBe(0);
  });
  it("rejects an empty domestic write scope", async () => {
    const fake = fakeDb(transactionState("PL"));
    await expect(
      addMatchday(
        fake.db,
        config("PL", { fixtureIds: [] }),
        [fixture("PL")],
        () => {}
      )
    ).rejects.toThrow();
    expect(fake.inserts).toEqual([]);
  });
  it("inserts only planned rows and preserves manual rows without updates", async () => {
    const fake = fakeDb({
      ...transactionState("PL"),
      matches: [
        {
          id: 99,
          competitionId: 7,
          homeTeamId: 11,
          awayTeamId: 99,
          status: "open",
          isActive: true,
          matchStartAt: new Date(now + 24 * 60 * minute),
        },
      ],
    });
    const created = await addMatchday(
      fake.db,
      config("PL"),
      [fixture("PL")],
      () => {}
    );
    expect(created).toBe(1);
    expect(fake.inserts).toHaveLength(1);
    expect(fake.mutations()).toBe(1);
    expect(fake.inserts[0]).toMatchObject({
      competitionId: 7,
      homeTeamId: 11,
      awayTeamId: 12,
      homeTeamName: "Home FC",
      awayTeamName: "Away FC",
      homeTeamImageUrl: "/home.png",
      awayTeamImageUrl: null,
      status: "open",
      isActive: true,
      voteCostPoints: "5.50",
    });
  });

  it("is idempotent on a second call", async () => {
    const state: ReturnType<typeof transactionState> & { matches: FakeRow[] } =
      transactionState("PL");
    const fake = fakeDb(state);
    const first = await addMatchday(
      fake.db,
      config("PL"),
      [fixture("PL")],
      () => {}
    );
    expect(first).toBe(1);
    state.matches.push({
      id: 1,
      competitionId: 7,
      homeTeamId: 11,
      awayTeamId: 12,
      status: "open",
      isActive: true,
      matchStartAt: new Date(now + 2 * 60 * minute),
    });
    const second = await addMatchday(
      fake.db,
      config("PL"),
      [fixture("PL")],
      () => {}
    );
    expect(second).toBe(0);
    expect(fake.inserts).toHaveLength(1);
  });

  it("rechecks the guard before writes and before commit", async () => {
    let calls = 0;
    const fake = fakeDb(transactionState("PL"));
    await expect(
      addMatchday(fake.db, config("PL"), [fixture("PL")], () => {
        calls++;
        if (calls >= 6) throw new Error("Stopped");
      })
    ).rejects.toThrow("Stopped");
    expect(calls).toBeGreaterThanOrEqual(6);
    expect(fake.inserts).toHaveLength(0);
  });

  it("aborts on a guard trip during insert and surfaces the guard error", async () => {
    let calls = 0;
    const fake = fakeDb(transactionState("PL"));
    await expect(
      addMatchday(fake.db, config("PL"), [fixture("PL")], () => {
        calls++;
        if (calls >= 7) throw new Error("Stopped mid-write");
      })
    ).rejects.toThrow("Stopped mid-write");
    expect(fake.inserts).toHaveLength(0);
  });

  it("does not write when the database already has the local pair", async () => {
    const base = transactionState("PL");
    const fake = fakeDb({
      ...base,
      matches: [
        {
          id: 5,
          competitionId: 7,
          homeTeamId: 11,
          awayTeamId: 12,
          status: "cancelled",
          isActive: false,
          matchStartAt: new Date(now + 9 * 24 * 60 * minute),
        },
      ],
    });
    const created = await addMatchday(
      fake.db,
      config("PL"),
      [fixture("PL")],
      () => {}
    );
    expect(created).toBe(0);
    expect(fake.inserts).toEqual([]);
  });
});

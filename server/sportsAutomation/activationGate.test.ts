import { describe, it, expect } from "vitest";
import { activationPlan, currentPlan } from "./activationGate";
import { databaseIdentityFingerprint } from "../../scripts/lib/databaseIdentity.mjs";
import { evaluateRound } from "./releaseRuntime";
import { snapshot } from "./engine";
import type { Fixture } from "./footballData";

const database = "mysql://isolated.invalid:3306/sports_only";
const cfg = {
  revision: "a".repeat(40),
  artifact: "b".repeat(64),
  activationId: "8bfb73bf-9f3c-44a4-a545-319602debb0b",
  validUntil: new Date(Date.now() + 3600000).toISOString(),
  season: 2026,
  mappings: [
    { league: "PL", externalId: 11, localId: 1 },
    { league: "PL", externalId: 12, localId: 2 },
  ],
  bindings: [],
  rounds: [],
};
const env: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  DEPLOYMENT_ENVIRONMENT: "production",
  DATABASE_URL: database,
  PRODUCTION_STAGING_DB_FINGERPRINT: "e".repeat(64),
  PRODUCTION_DB_FINGERPRINT: databaseIdentityFingerprint(database),
  SPORTS_AUTO_ENABLED: "1",
  SPORTS_AUTO_STOP: "0",
  SPORTS_AUTO_SYNC_ENABLED: "1",
  SPORTS_AUTO_SHADOW: "1",
  SPORTS_AUTO_PLAN: JSON.stringify(cfg),
  SOURCE_COMMIT: cfg.revision,
};
describe("release gates on synthetic input only", () => {
  it("has no implicit activation or permit", () => {
    expect(activationPlan({})).toBeNull();
    const p = activationPlan(env)!;
    expect(p.flags.shadow).toBe(true);
    expect(() => currentPlan(p)).toThrow();
  });
  it.each([
    { SPORTS_AUTO_STOP: "1" },
    {
      SPORTS_AUTO_PLAN: JSON.stringify({
        ...cfg,
        validUntil: new Date(0).toISOString(),
      }),
    },
    { SPORTS_AUTO_STOP: undefined },
    { SPORTS_AUTO_SYNC_ENABLED: "0" },
    { SPORTS_AUTO_POINTS_ENABLED: "1" },
    { SPORTS_AUTO_MATCHDAY_ENABLED: "1" },
    { SPORTS_AUTO_SETTLE_ENABLED: "1" },
    { SPORTS_AUTO_COUPONS_ENABLED: "1" },
    { SPORTS_AUTO_SHADOW: "0" },
    { SPORTS_SIM_STAGING: "1" },
    { SPORTS_SIM_LOCAL: "1" },
    { TEST_DATABASE_URL: database },
    { DEPLOYMENT_ENVIRONMENT: "local" },
    { NODE_ENV: "test" },
    { SOURCE_COMMIT: "b".repeat(40) },
    { PRODUCTION_DB_FINGERPRINT: undefined },
    { PRODUCTION_STAGING_DB_FINGERPRINT: env.PRODUCTION_DB_FINGERPRINT },
    { DATABASE_URL: database + "?a" },
    { DATABASE_URL: database + "/other" },
    { SPORTS_AUTO_PLAN: "{}" },
  ])("rejects unsafe combination %#", x =>
    expect(() => activationPlan({ ...env, ...x })).toThrow()
  );
  it("requires exact allowlist and matching reward switch, production only", () => {
    const binding = {
      matchId: 21,
      externalId: 31,
      kind: "points",
      league: "PL",
    };
    const live = {
      ...env,
      SPORTS_AUTO_SHADOW: "0",
      SPORTS_AUTO_SETTLE_ENABLED: "1",
      SPORTS_AUTO_POINTS_ENABLED: "1",
      SPORTS_AUTO_PLAN: JSON.stringify({ ...cfg, bindings: [binding] }),
    };
    expect(activationPlan(live)?.flags.settle).toBe(true);
    for (const extra of [
      { SPORTS_AUTO_PLAN: env.SPORTS_AUTO_PLAN },
      {
        SPORTS_AUTO_PLAN: JSON.stringify({
          ...cfg,
          bindings: [binding, binding],
        }),
      },
      { SPORTS_AUTO_POINTS_ENABLED: "0", SPORTS_AUTO_COUPONS_ENABLED: "1" },
      {
        DEPLOYMENT_ENVIRONMENT: "production-staging",
        PRODUCTION_DB_FINGERPRINT: env.PRODUCTION_STAGING_DB_FINGERPRINT,
        PRODUCTION_STAGING_DB_FINGERPRINT: env.PRODUCTION_DB_FINGERPRINT,
      },
    ])
      expect(() => activationPlan({ ...live, ...extra })).toThrow();
  });
  it("shadow confirms twice on copies, never credits an existing reward", () => {
    const p = activationPlan(env)!;
    const kickoff = "2026-08-23T12:00:00.000Z";
    const feed: Fixture[] = [
      {
        id: 31,
        status: "FINISHED",
        competition: { code: "PL" },
        stage: "REGULAR_SEASON",
        season: { startDate: "2026-08-01" },
        utcDate: kickoff,
        matchday: 2,
        homeTeam: { id: 11 },
        awayTeam: { id: 12 },
        score: {
          duration: "REGULAR",
          fullTime: { home: 1, away: 0 },
          winner: "HOME_TEAM",
        },
      },
    ];
    const source = {
      snapshot: snapshot.parse({
        teams: cfg.mappings.map(m => ({ ...m, active: true })),
        matches: [
          {
            id: 21,
            league: "PL",
            homeId: 1,
            awayId: 2,
            kickoff,
            deadline: "2026-08-23T11:30:00.000Z",
            voteCost: "0.00",
            status: "open",
            active: true,
            result: null,
            reward: { kind: "points", amount: "5.00" },
          },
        ],
        votes: [
          {
            id: 1,
            matchId: 21,
            userId: 1,
            prediction: "home_win",
            status: "pending",
          },
        ],
      }),
      rewarded: [],
    };
    const t = Date.parse(kickoff) + 3 * 3600000;
    const first = evaluateRound(source, feed, p, t, []);
    expect(first.view.preview).toHaveLength(0);
    const second = evaluateRound(
      source,
      feed,
      p,
      t + 900000,
      first.observations
    );
    expect(second.view.preview[0]).toMatchObject({
      matchId: 21,
      points: 5,
      winners: 1,
    });
    expect(
      evaluateRound(
        { ...source, rewarded: [21] },
        feed,
        p,
        t + 900000,
        first.observations
      ).view.preview
    ).toEqual([]);
    expect(source.snapshot.grants).toHaveLength(0);
    expect(source.snapshot.votes[0].status).toBe("pending");
  });
});

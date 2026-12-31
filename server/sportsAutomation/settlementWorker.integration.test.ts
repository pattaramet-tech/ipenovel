import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { once } from "node:events";
import { fork, spawnSync } from "node:child_process";
import { confirmationDigest, validatePair } from "./confirmation";
import { assertSettlementGate } from "./settlementGate";
import { eq, inArray, sql } from "drizzle-orm";
import * as app from "../db";
import { createTestUser, uniqueTestTag } from "../test-helpers/fixtures";
import { ensureVerifiedTestDb, getTestDb } from "../test-helpers/testDb";
import {
  walletAccounts,
  orders,
  payments,
  purchases,
  episodePurchases,
  walletTransactions,
  walletTopups,
  couponUsages,
  coupons,
  pointsTransactions,
  sportsCompetitions,
  sportsSettlementEvidence,
  sportsCompetitionTeams,
  sportsMatches,
  sportsMatchRewards,
  sportsMatchVotes,
  sportsTeams,
  users,
} from "../../drizzle/schema";
import { minute } from "./engine";
import { leagues, type League, type Fixture } from "./footballData";
import type { SettlementConfig } from "./settlementWorker";

const people: number[] = [],
  teams: number[] = [],
  matches: number[] = [],
  competitions: number[] = [];
beforeEach(async () => {
  for (const name of [
    "ENABLED",
    "SETTLE_ENABLED",
    "POINTS_ENABLED",
    "COUPONS_ENABLED",
  ])
    vi.stubEnv("SPORTS_AUTO_" + name, "1");
  vi.stubEnv("SPORTS_AUTO_STOP", "0");
  assertSettlementGate(process.env, "points");
  await ensureVerifiedTestDb();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const db = getTestDb();
  for (const id of matches.splice(0)) {
    await db.execute(
      sql`DELETE FROM sportsSettlementEvidence WHERE matchId=${id}`
    );
    await db
      .delete(sportsMatchRewards)
      .where(eq(sportsMatchRewards.matchId, id));
    await db.delete(sportsMatchVotes).where(eq(sportsMatchVotes.matchId, id));
    await db.delete(sportsMatches).where(eq(sportsMatches.id, id));
  }
  for (const id of people.splice(0)) {
    await db
      .delete(walletTransactions)
      .where(eq(walletTransactions.userId, id));
    await db.delete(walletAccounts).where(eq(walletAccounts.userId, id));
    await db
      .delete(pointsTransactions)
      .where(eq(pointsTransactions.userId, id));
    await db.delete(coupons).where(eq(coupons.ownerUserId, id));
    await db.delete(users).where(eq(users.id, id));
  }
  for (const id of competitions.splice(0)) {
    await db
      .delete(sportsCompetitionTeams)
      .where(eq(sportsCompetitionTeams.competitionId, id));
    await db.delete(sportsCompetitions).where(eq(sportsCompetitions.id, id));
  }
  for (const id of teams.splice(0))
    await db.delete(sportsTeams).where(eq(sportsTeams.id, id));
});

async function evidence(id: number) {
  return getTestDb()
    .select()
    .from(sportsSettlementEvidence)
    .where(eq(sportsSettlementEvidence.matchId, id));
}
async function moneyFingerprint() {
  const db = getTestDb();
  return confirmationDigest(
    JSON.stringify([
      await db.select().from(walletAccounts).orderBy(walletAccounts.id),
      await db.select().from(walletTransactions).orderBy(walletTransactions.id),
      await db.select().from(walletTopups).orderBy(walletTopups.id),
      await db.select().from(couponUsages).orderBy(couponUsages.id),
      await db.select().from(orders).orderBy(orders.id),
      await db.select().from(payments).orderBy(payments.id),
      await db.select().from(purchases).orderBy(purchases.id),
      await db.select().from(episodePurchases).orderBy(episodePurchases.id),
    ])
  );
}
function workerEnv() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(NODE_ENV|SYSTEMROOT|TEMP|TMP|PATH|TEST_DATABASE_URL|TEST_DATABASE_TRANSPORT|SPORTS_AUTO_(ENABLED|SETTLE_ENABLED|POINTS_ENABLED|COUPONS_ENABLED|STOP))$/i.test(
        k
      )
    )
  );
  return env;
}
function restart(config: SettlementConfig, fixture: Fixture) {
  const { read: _read, ...bindings } = config;
  const env = workerEnv();
  const p = spawnSync(
    process.execPath,
    ["--import", "tsx", "server/test-helpers/sportsSettlementRestart.ts"],
    {
      env,
      input: JSON.stringify({ config: bindings, fixture, now: Date.now() }),
      encoding: "utf8",
      timeout: 20000,
    }
  );
  // Never forward inherited connection details or child driver errors.
  expect(p.status).toBe(0);
  return p.stdout.match(/R1:([a-z-]+)/)?.[1];
}

async function setup(
  kind: "points" | "coupon" = "points",
  league: League = "PL",
  externalId = 55001,
  existingCompetitionId?: number
) {
  const db = getTestDb();
  const stamp = Math.floor(Date.now() / 1000) * 1000,
    kick = stamp - 120 * minute;
  const season = new Date(kick).getUTCFullYear();
  const c = existingCompetitionId
    ? { id: existingCompetitionId }
    : await app.createSportsCompetition({
        code: league === "PL" ? "EPL" : league,
        name: "Test league",
        competitionType: "league",
      });
  if (!existingCompetitionId) competitions.push(c.id);
  const pair: number[] = [];
  for (const name of ["Home", "Away"]) {
    const t = await app.createSportsTeam({ code: uniqueTestTag("team"), name });
    teams.push(t.id);
    pair.push(t.id);
    await app.setSportsCompetitionTeamMembership({
      competitionId: c.id,
      teamId: t.id,
      isMember: true,
    });
  }
  const [ins] = await db.insert(sportsMatches).values({
    competitionId: c.id,
    homeTeamId: pair[0],
    awayTeamId: pair[1],
    homeTeamName: "Home",
    awayTeamName: "Away",
    title: "Local automatic settlement",
    matchStartAt: new Date(kick),
    voteDeadlineAt: new Date(kick - 30 * minute),
    voteCostPoints: "0.00",
    rewardKind: kind,
    rewardPointsAmount: kind === "points" ? "5.00" : null,
    rewardDiscountType: kind === "coupon" ? "flat" : null,
    rewardDiscountValue: kind === "coupon" ? "15.00" : null,
    status: "open",
  });
  const id = Number(ins.insertId);
  matches.push(id);
  for (const prediction of [
    "home_win",
    "draw",
    externalId === 55001 ? "home_win" : "away_win",
  ] as const) {
    const user = await createTestUser();
    people.push(user.id);
    // Non-zero sentinel per synthetic voter so a balance reset cannot pass unnoticed.
    await db.insert(walletAccounts).values({
      userId: user.id,
      balance: "76.50",
      totalTopupApproved: "100.00",
      totalSpent: "23.50",
    });
    await db.insert(walletTransactions).values([
      {
        userId: user.id,
        type: "topup_approved",
        amount: "100.00",
        balanceBefore: "0.00",
        balanceAfter: "100.00",
      },
      {
        userId: user.id,
        type: "debit",
        amount: "23.50",
        balanceBefore: "100.00",
        balanceAfter: "76.50",
      },
    ]);
    await db.insert(sportsMatchVotes).values({
      matchId: id,
      userId: user.id,
      prediction,
      pointsSpent: "0.00",
      createdAt: new Date(kick - 45 * minute),
    });
  }
  const fixture: Fixture = {
    id: externalId,
    competition: { code: league },
    season: { startDate: season + "-01-01" },
    stage: "REGULAR_SEASON",
    matchday: 1,
    utcDate: new Date(kick).toISOString(),
    status: "FINISHED",
    homeTeam: { id: 57 },
    awayTeam: { id: 61 },
    score: {
      fullTime: { home: 2, away: 1 },
      winner: "HOME_TEAM",
      duration: "REGULAR",
    },
  };
  const read = vi.fn(async () => [fixture]);
  const config: SettlementConfig = {
    read,
    league,
    season,
    mappings: pair.map((localId, i) => ({
      league,
      localId,
      externalId: [57, 61][i],
    })),
    bindings: [{ matchId: id, externalId: fixture.id, kind }],
  };
  const poll = app.createSportsSettlementWorker(config);
  let now = stamp;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const advance = (minutes = 15) => {
    now += minutes * minute;
  };
  const inspect = async () => ({
    money: await moneyFingerprint(),
    proof: await evidence(id),
    accounts: await db
      .select()
      .from(users)
      .where(inArray(users.id, people))
      .orderBy(users.id),
    row: (
      await db.select().from(sportsMatches).where(eq(sportsMatches.id, id))
    )[0],
    ballots: await db
      .select()
      .from(sportsMatchVotes)
      .where(eq(sportsMatchVotes.matchId, id))
      .orderBy(sportsMatchVotes.id),
    rewards: await db
      .select()
      .from(sportsMatchRewards)
      .where(eq(sportsMatchRewards.matchId, id)),
    points: await db
      .select()
      .from(pointsTransactions)
      .where(inArray(pointsTransactions.userId, people)),
    issued: await db
      .select()
      .from(coupons)
      .where(inArray(coupons.ownerUserId, people)),
  });
  return { id, fixture, read, config, poll, advance, inspect, db };
}
describe("automatic sports settlement on disposable SQL", () => {
  // Each scenario owns a fresh local league, match and three synthetic voters.
  const matrix = leagues.flatMap((league, i) =>
    ["home_win", "draw", "away_win", "draw"].map((result, j) => ({
      league,
      result,
      externalId: 920000 + i * 4 + j,
      kind: (i + j) % 2 === 0 ? ("points" as const) : ("coupon" as const),
      duration:
        league === "CL" && j === 1
          ? "EXTRA_TIME"
          : league === "CL" && j === 3
            ? "PENALTY_SHOOTOUT"
            : "REGULAR",
    }))
  );
  it.each(matrix)(
    "qualifies synthetic $externalId $league $duration $result ($kind)",
    async ({ league, result, externalId, kind, duration }) => {
      const { fixture, poll, advance, inspect, config } = await setup(
        kind,
        league,
        externalId
      );
      const extra = duration !== "REGULAR";
      if (extra) {
        fixture.stage = "QUARTER_FINALS";
        fixture.matchday = null;
      }
      fixture.score = {
        duration,
        fullTime: extra
          ? { home: 3, away: 2 }
          : result === "draw"
            ? { home: 1, away: 1 }
            : result === "away_win"
              ? { home: 0, away: 1 }
              : { home: 2, away: 1 },
        regularTime: extra ? { home: 1, away: 1 } : null,
        winner:
          extra || result === "home_win"
            ? "HOME_TEAM"
            : result === "draw"
              ? "DRAW"
              : "AWAY_TEAM",
      };
      const before = await inspect();
      expect((await poll())[0].state).toBe("observed");
      advance(15);
      expect((await poll())[0]).toMatchObject({ state: "settled", winners: 1 });
      const paid = await inspect();
      expect(paid.money).toBe(before.money);
      const winner = before.ballots.find(v => v.prediction === result)!;
      expect(paid.row.result).toBe(result);
      expect(
        paid.ballots.filter(v => v.status === "won").map(v => v.id)
      ).toEqual([winner.id]);
      expect(paid.ballots.filter(v => v.status === "lost")).toHaveLength(2);
      expect(paid.proof).toHaveLength(1);
      expect(JSON.parse(paid.proof[0].body).facts).toMatchObject({
        league,
        externalId,
        result,
        duration,
        kind,
      });
      expect(paid.rewards).toHaveLength(1);
      expect(paid.rewards[0]).toMatchObject({
        userId: winner.userId,
        voteId: winner.id,
        rewardKind: kind,
      });
      expect(paid.points.map(p => p.userId)).toEqual(
        kind === "points" ? [winner.userId] : []
      );
      expect(paid.issued.map(c => c.ownerUserId)).toEqual(
        kind === "coupon" ? [winner.userId] : []
      );
      advance();
      expect((await app.createSportsSettlementWorker(config)())[0].state).toBe(
        "already-settled"
      );
      expect(await inspect()).toEqual(paid);
    }
  );

  it.each(["CANCELLED", "POSTPONED", "SUSPENDED"])(
    "does not reuse a confirmation after %s",
    async status => {
      const { poll, advance, fixture, inspect } = await setup();
      const before = await inspect();
      await poll();
      advance();
      fixture.status = status;
      expect((await poll())[0].state).toBe("held");
      advance();
      fixture.status = "FINISHED";
      expect((await poll())[0].state).toBe("observed");
      expect(await inspect()).toEqual(before);
    }
  );

  it.each(["timeout", "HTTP 429", "provider unavailable"])(
    "clears pending evidence after %s",
    async failure => {
      const { poll, read, advance, inspect } = await setup();
      const before = await inspect();
      await poll();
      advance();
      read.mockRejectedValueOnce(new Error(failure));
      await expect(poll()).rejects.toThrow(failure);
      advance();
      expect((await poll())[0].state).toBe("observed");
      expect(await inspect()).toEqual(before);
    }
  );

  it.each(["points", "coupon"] as const)(
    "restarts Node before and after %s confirmation and holds same-winner corrections",
    async kind => {
      const { poll, config, fixture, advance, inspect } = await setup(kind);
      const before = await inspect();
      const firstAt = Date.now();
      expect((await poll())[0].state).toBe("observed");
      advance();
      expect(restart(config, fixture)).toBe("observed");
      expect(await inspect()).toEqual(before);
      expect((await poll())[0].state).toBe("settled");
      const paid = await inspect();
      expect(paid.money).toBe(before.money);
      expect(paid.proof).toHaveLength(1);
      const [{ body, checksum }] = paid.proof;
      expect(confirmationDigest(body)).toBe(checksum);
      expect(body).not.toMatch(
        /userId|voteId|prediction|email|token|couponCode/i
      );
      const { first, second, facts } = JSON.parse(body);
      expect(validatePair(first, second)).toBe(true);
      expect([first.at, second.at]).toEqual([firstAt, Date.now()]);
      expect(facts).toMatchObject({
        score: "2:1",
        winners: 2,
        ballots: 3,
        kind,
      });
      advance();
      expect(restart(config, fixture)).toBe("already-settled");
      fixture.score.fullTime.home = 3;
      expect(restart(config, fixture)).toBe("held");
      expect(await inspect()).toEqual(paid);
    },
    70000
  );

  it("holds a manual result without inventing an automatic receipt", async () => {
    const { id, inspect, poll, advance } = await setup();
    await poll();
    await app.settleSportsMatch(id, "home_win");
    const manual = await inspect();
    expect(manual.proof).toHaveLength(0);
    advance();
    expect((await poll())[0].state).toBe("held");
    expect(await inspect()).toEqual(manual);
  });

  it("holds a missing receipt and a damaged automatic receipt without replaying", async () => {
    const { poll, advance, inspect, config, db, id } = await setup();
    await poll();
    advance();
    await poll();
    await db.execute(
      sql`UPDATE sportsSettlementEvidence SET body='{}' WHERE matchId=${id}`
    );
    const damaged = await inspect();
    expect((await app.createSportsSettlementWorker(config)())[0].state).toBe(
      "held"
    );
    expect(await inspect()).toEqual(damaged);
    await db.execute(
      sql`DELETE FROM sportsSettlementEvidence WHERE matchId=${id}`
    );
    const missing = await inspect();
    expect((await app.createSportsSettlementWorker(config)())[0].state).toBe(
      "held"
    );
    expect(await inspect()).toEqual(missing);
  });

  it.each(["points", "coupon"] as const)(
    "undoes the first %s grant when the second reward insert fails",
    async kind => {
      const { poll, advance, inspect, db } = await setup(kind);
      const before = await inspect();
      await poll();
      advance();
      const run = db.transaction.bind(db);
      let writes = 0;
      vi.spyOn(db, "transaction").mockImplementationOnce(fn =>
        run(async tx => {
          const insert = tx.insert.bind(tx);
          vi.spyOn(tx, "insert").mockImplementation(table => {
            if (table === sportsMatchRewards && ++writes === 2)
              throw Error("injected second reward fault");
            return insert(table);
          });
          return fn(tx);
        })
      );
      await expect(poll()).rejects.toThrow("injected second reward fault");
      expect(writes).toBe(2);
      expect(await inspect()).toEqual(before);
      advance();
      expect((await poll())[0].state).toBe("observed");
      advance();
      expect((await poll())[0]).toMatchObject({ state: "settled", winners: 2 });
      const retried = await inspect();
      expect(retried.proof).toHaveLength(1);
      expect(retried.rewards).toHaveLength(2);
      expect(retried.money).toBe(before.money);
    }
  );

  it("rolls back when the unique external ID is claimed during a grant", async () => {
    const { poll, advance, inspect, db, fixture, id } = await setup();
    await poll();
    advance();
    const before = await inspect();
    const run = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async fn =>
      run(async tx => {
        const execute = tx.execute.bind(tx);
        const spy = vi.spyOn(tx, "execute");
        spy.mockImplementation(async query => {
          if (
            typeof query !== "string" &&
            /^INSERT INTO sportsSettlementEvidence/i.test(
              new MySqlDialect().sqlToQuery(query.getSQL()).sql
            )
          ) {
            const written = await tx
              .select()
              .from(sportsMatchRewards)
              .where(eq(sportsMatchRewards.matchId, id));
            expect(written).toHaveLength(2);
            await execute(
              sql`INSERT INTO sportsSettlementEvidence VALUES (${-id},${fixture.id},'conflict',${"0".repeat(64)})`
            );
          }
          return execute(query);
        });
        return fn(tx);
      })
    );
    await expect(poll()).rejects.toThrow(
      /duplicate|insert into sportsSettlementEvidence/i
    );
    expect(await inspect()).toEqual(before);
  });

  it("starts only explicitly and invalidates a pending poll on stop and restart", async () => {
    const { poll, advance, inspect, read, fixture } = await setup();
    expect(poll.running()).toBe(false);
    const start = () =>
      new Promise<string>((resolve, reject) => {
        poll.start(
          results => resolve(results[0].state),
          () => reject(Error("scheduler failed"))
        );
      });
    try {
      expect(await start()).toBe("observed");
      expect(poll.running()).toBe(true);
      advance();
      read.mockImplementationOnce(async () => {
        poll.stop();
        return [fixture];
      });
      await expect(poll()).rejects.toThrow("stopped");
      expect(poll.running()).toBe(false);
      expect((await inspect()).rewards).toHaveLength(0);
      advance();
      expect(await start()).toBe("observed");
      advance();
      expect((await poll())[0].state).toBe("settled");
    } finally {
      poll.stop();
    }
  });

  it("rejects overlapping ticks and duplicate bindings before attempting any grant", async () => {
    const { poll, config, read, fixture, inspect, advance } = await setup();
    expect(() =>
      app.createSportsSettlementWorker({
        ...config,
        bindings: [...config.bindings, ...config.bindings],
      })
    ).toThrow("duplicate");
    expect(() =>
      app.createSportsSettlementWorker({
        ...config,
        mappings: [...config.mappings, ...config.mappings],
      })
    ).toThrow("duplicate");
    const pending = poll();
    await expect(poll()).rejects.toThrow("already running");
    await pending;
    advance();
    read.mockResolvedValueOnce([fixture, { ...fixture, id: fixture.id + 1 }]);
    expect((await poll())[0].state).toBe("held");
    expect((await inspect()).rewards).toHaveLength(0);
  });

  it.each(["points", "coupon"] as const)(
    "serializes parallel workers and issues %s once per winning ballot",
    async kind => {
      const { poll, config, advance, inspect, fixture } = await setup(kind);
      const other = app.createSportsSettlementWorker(config);
      const before = await inspect();
      await Promise.all([poll(), other()]);
      advance(14);
      await poll();
      expect(await inspect()).toEqual(before);
      advance(1);
      const results = await Promise.all([poll(), other()]);
      expect(
        results
          .flat()
          .map(r => r.state)
          .sort()
      ).toEqual(["already-settled", "settled"]);
      const paid = await inspect();
      expect(paid.row.result).toBe("home_win");
      expect(paid.ballots.map(v => v.status)).toEqual(["won", "lost", "won"]);
      expect(paid.rewards).toHaveLength(2);
      expect(paid.points).toHaveLength(kind === "points" ? 2 : 0);
      expect(paid.issued).toHaveLength(kind === "coupon" ? 2 : 0);
      for (const v of [paid.ballots[0], paid.ballots[2]]) {
        const reward = paid.rewards.find(r => r.voteId === v.id)!;
        expect(reward.userId).toBe(v.userId);
        if (kind === "points") {
          expect(
            paid.points.find(t => t.id === reward.pointsTransactionId)
          ).toMatchObject({
            userId: v.userId,
            referenceId: reward.id,
            referenceType: "sports_reward",
            amount: "5.00",
          });
        } else {
          expect(paid.issued.find(c => c.id === reward.couponId)).toMatchObject(
            {
              scope: "user",
              ownerUserId: v.userId,
              discountValue: "15.00",
              maxUsageCount: 1,
            }
          );
        }
      }
      advance();
      await app.createSportsSettlementWorker(config)();
      fixture.score.fullTime = { home: 0, away: 1 };
      fixture.score.winner = "AWAY_TEAM";
      expect((await poll())[0].state).toBe("held");
      expect(await inspect()).toEqual(paid);
    }
  );
  it("settles six different leagues on the same tick without partial grants", async () => {
    const cases = [];
    for (const [i, league] of leagues.entries()) {
      cases.push(await setup(i % 2 ? "coupon" : "points", league, 950000 + i));
    }
    const baseline = await moneyFingerprint();
    const tick = async () =>
      (await Promise.all(cases.map(x => x.poll()))).flat();
    expect((await tick()).map(x => x.state)).toEqual(Array(6).fill("observed"));
    cases[5].advance();
    expect(await tick()).toEqual(
      cases.map(x => ({ matchId: x.id, state: "settled", winners: 1 }))
    );
    cases[5].advance();
    expect((await tick()).map(x => x.state)).toEqual(
      Array(6).fill("already-settled")
    );
    for (const { inspect } of cases) {
      const s = await inspect();
      expect(s.money).toBe(baseline);
      expect(s.proof).toHaveLength(1);
      expect(s.rewards).toHaveLength(1);
      expect(s.rewards[0].userId).toBe(
        s.ballots.find(v => v.prediction === "home_win")!.userId
      );
      expect(s.issued).toHaveLength(3);
      expect(s.points).toHaveLength(3);
    }
  }, 60000);

  it.each(["points", "coupon"] as const)(
    "rechecks under lock after a deadlock writing %s evidence",
    async kind => {
      const { poll, advance, inspect, db } = await setup(kind);
      await poll();
      advance();
      const before = await inspect();
      const run = db.transaction.bind(db);
      let injected = false;
      const calls = vi.spyOn(db, "transaction").mockImplementationOnce(fn =>
        run(async tx => {
          const execute = tx.execute.bind(tx);
          vi.spyOn(tx, "execute").mockImplementation(async query => {
            if (
              typeof query !== "string" &&
              /^INSERT INTO sportsSettlementEvidence/i.test(
                new MySqlDialect().sqlToQuery(query.getSQL()).sql
              )
            ) {
              injected = true;
              throw Object.assign(Error("deadlock victim"), {
                errno: 1213,
                code: "ER_LOCK_DEADLOCK",
                sqlState: "40001",
              });
            }
            return execute(query);
          });
          return fn(tx);
        })
      );
      expect((await poll())[0]).toMatchObject({ state: "settled", winners: 2 });
      expect(injected).toBe(true);
      expect(calls).toHaveBeenCalledTimes(2);
      const paid = await inspect();
      expect(paid.money).toEqual(before.money);
      expect(paid.proof).toHaveLength(1);
      expect(paid.rewards).toHaveLength(2);
      expect(paid.points).toHaveLength(kind === "points" ? 2 : 0);
      expect(paid.issued).toHaveLength(kind === "coupon" ? 2 : 0);
    }
  );

  it("shares the lock and unique ledger with concurrent manual settlement", async () => {
    const { id, poll, advance, inspect } = await setup();
    await poll();
    advance();
    const [automatic, manual] = await Promise.all([
      poll(),
      app.settleSportsMatch(id, "home_win"),
    ]);
    expect(manual.idempotent).toBe(automatic[0].state === "settled");
    const r = await inspect();
    expect(r.rewards).toHaveLength(2);
    expect(r.points).toHaveLength(2);
  });
  it.each(["points", "coupon"] as const)(
    "rolls back all %s writes on a pre-commit failure and recovers",
    async kind => {
      const { poll, advance, inspect } = await setup(kind);
      const before = await inspect();
      await poll();
      advance();
      const db = (await app.getDb())!;
      const run = db.transaction.bind(db);
      vi.spyOn(db, "transaction").mockImplementationOnce(async fn =>
        run(async tx => {
          await fn(tx);
          const written = await tx
            .select()
            .from(sportsMatchRewards)
            .where(eq(sportsMatchRewards.matchId, before.row.id));
          expect(written).toHaveLength(2);
          const [rows] = await tx.execute(
            sql`SELECT checksum FROM sportsSettlementEvidence WHERE matchId=${before.row.id}`
          );
          expect(rows).toHaveLength(1);
          throw Error("injected precommit fault");
        })
      );
      await expect(poll()).rejects.toThrow("injected precommit fault");
      expect(await inspect()).toEqual(before);
      advance();
      expect((await poll())[0].state).toBe("observed");
      advance();
      expect((await poll())[0].state).toBe("settled");
      expect((await inspect()).rewards).toHaveLength(2);
    }
  );
  it("drops stale evidence when an API failure, stop, reward change or correction intervenes", async () => {
    const { id, poll, advance, inspect, read, db, fixture } = await setup();
    await poll();
    advance();
    read.mockRejectedValueOnce(Error("rate limit"));
    await expect(poll()).rejects.toThrow("rate limit");
    advance();
    expect((await poll())[0].state).toBe("observed");
    advance();
    vi.stubEnv("SPORTS_AUTO_STOP", "1");
    expect((await poll())[0].state).toBe("held");
    vi.stubEnv("SPORTS_AUTO_STOP", "0");
    advance();
    expect((await poll())[0].state).toBe("observed");
    await db
      .update(sportsMatches)
      .set({ rewardPointsAmount: "10.00" })
      .where(eq(sportsMatches.id, id));
    advance();
    expect((await poll())[0].state).toBe("observed");
    fixture.score.fullTime = { home: 4, away: 0 };
    advance();
    expect((await poll())[0].state).toBe("observed");
    vi.stubEnv("SPORTS_AUTO_POINTS_ENABLED", "0");
    advance();
    expect((await poll())[0].state).toBe("held");
    expect((await inspect()).rewards).toHaveLength(0);
    expect((await inspect()).row.status).toBe("open");
  });
  it("restarts confirmation after a changed prediction and holds during an in-flight emergency stop", async () => {
    const { poll, advance, inspect, read, db, fixture } = await setup();
    await poll();
    const ballot = (await inspect()).ballots[0];
    await db
      .update(sportsMatchVotes)
      .set({ prediction: "draw" })
      .where(eq(sportsMatchVotes.id, ballot.id));
    advance();
    expect((await poll())[0].state).toBe("observed");
    advance();
    read.mockImplementationOnce(async () => {
      vi.stubEnv("SPORTS_AUTO_STOP", "1");
      return [fixture];
    });
    expect((await poll())[0].state).toBe("held");
    expect((await inspect()).points).toHaveLength(0);
    vi.stubEnv("SPORTS_AUTO_STOP", "0");
    advance();
    expect((await poll())[0].state).toBe("observed");
    advance();
    expect((await poll())[0]).toMatchObject({ state: "settled", winners: 1 });
  });
  it("holds a vote whose existing reward points to another match", async () => {
    const { id, db, inspect, poll, advance } = await setup();
    await poll();
    const original = await inspect();
    const vote = original.ballots[0];
    const { id: previousId, ...copy } = original.row;
    const [insert] = await db.insert(sportsMatches).values({
      ...copy,
      matchStartAt: new Date(copy.matchStartAt!.getTime() - 86400000),
    });
    const wrongId = Number(insert.insertId);
    matches.push(wrongId);
    await db.insert(sportsMatchRewards).values({
      matchId: wrongId,
      userId: vote.userId,
      voteId: vote.id,
      rewardKind: "points",
      pointsAmount: "5.00",
      status: "issued",
    });
    advance();
    expect((await poll())[0]).toEqual({ matchId: id, state: "held" });
    expect(await inspect()).toEqual(original);
  });
  it("never settles a partially rewarded fixture", async () => {
    const { id, poll, advance, inspect, db } = await setup();
    await poll();
    const vote = (await inspect()).ballots[0];
    await db.insert(sportsMatchRewards).values({
      matchId: id,
      userId: vote.userId,
      voteId: vote.id,
      rewardKind: "points",
      pointsAmount: "5.00",
      status: "issued",
    });
    advance();
    expect((await poll())[0].state).toBe("held");
    const result = await inspect();
    expect(result.row.status).toBe("open");
    expect(result.rewards).toHaveLength(1);
    expect(result.points).toHaveLength(0);
  });
  it("holds time drift, duplicate feed, expired coupons, inactive mappings and late changes", async () => {
    const { id, poll, advance, inspect, read, db, fixture } =
      await setup("coupon");
    await poll();
    advance();
    read.mockResolvedValueOnce([fixture, fixture]);
    expect((await poll())[0].state).toBe("held");
    const observed = fixture.utcDate;
    fixture.utcDate = new Date(Date.parse(observed) + minute).toISOString();
    advance();
    expect((await poll())[0].state).toBe("held");
    fixture.utcDate = observed;
    await db
      .update(sportsMatches)
      .set({ rewardCouponExpiresAt: new Date(Date.now() - minute) })
      .where(eq(sportsMatches.id, id));
    advance();
    expect((await poll())[0].state).toBe("held");
    await db
      .update(sportsMatches)
      .set({ rewardCouponExpiresAt: null })
      .where(eq(sportsMatches.id, id));
    advance();
    await poll();
    await db
      .update(sportsTeams)
      .set({ isActive: false })
      .where(eq(sportsTeams.id, teams[0]));
    advance();
    expect((await poll())[0].state).toBe("held");
    expect((await inspect()).issued).toHaveLength(0);
  });
});

type Sample = Awaited<ReturnType<typeof setup>>;
function contender(samples: Sample[], mode = "race") {
  const child = fork("server/test-helpers/sportsSettlementProcess.ts", [], {
    execArgv: ["--import", "tsx"],
    env: workerEnv(),
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    timeout: 45000,
  });
  const wait = async (type: string) => {
    const [message] = await once(child, "message", {
      signal: AbortSignal.timeout(30000),
    });
    if (message.type !== type) throw Error("unexpected worker phase");
  };
  const ready = wait("ready");
  let result:
    | { states: string[]; attempts: number; victim: number; backoff: number }
    | undefined;
  child.on("message", (msg: { type: string } & NonNullable<typeof result>) => {
    if (msg.type === "result") result = msg;
  });
  const done = once(child, "exit").then(([code]) => ({ code, result }));
  child.send({
    mode,
    now: Date.now(),
    tasks: samples.map(({ config: { read: _, ...config }, fixture }) => ({
      config,
      fixture,
    })),
  });
  return {
    child,
    ready,
    done,
    wait,
    shared: samples.length > 1,
    go: () => child.send("go"),
  };
}
async function release(
  group: ReturnType<typeof contender>[],
  admin?: () => Promise<unknown>
) {
  try {
    await Promise.all(group.map(w => w.ready));
    const shared = group.filter(w => w.shared);
    const second = Promise.all(shared.map(w => w.wait("shared")));
    for (const w of group) w.go();
    if (shared.length) {
      await second;
      for (const w of shared) w.go();
    }
    const [results] = await Promise.all([
      Promise.all(group.map(w => w.done)),
      admin?.(),
    ]);
    return results;
  } finally {
    for (const w of group) if (w.child.exitCode === null) w.child.kill();
  }
}

describe("SQL process isolation", () => {
  it.each([2, 4, 6])(
    "releases %i Node workers on distinct fixtures then one shared fixture",
    async count => {
      const cases: Sample[] = [];
      for (const [i, league] of leagues.slice(0, count).entries())
        cases.push(
          await setup(i % 2 ? "coupon" : "points", league, 960000 + i)
        );
      const shared = await setup("coupon", leagues[0], 960099, competitions[0]);
      const baseline = await moneyFingerprint();
      const group = cases.map(c => contender([c, shared]));
      expect(new Set(group.map(w => w.child.pid)).size).toBe(count);
      const outcomes = await release(group);
      for (const { code, result } of outcomes) {
        expect(code).toBe(0);
        expect(result?.attempts).toBe(2);
        expect(result?.states).toEqual([
          "settled",
          expect.stringMatching(/^(settled|already-settled)$/),
        ]);
      }
      const states = outcomes.flatMap(r => r.result!.states);
      expect(states.filter(s => s === "settled")).toHaveLength(count + 1);
      for (const { inspect } of [...cases, shared]) {
        const s = await inspect();
        expect(s.money).toBe(baseline);
        expect(s.proof).toHaveLength(1);
        expect(s.rewards).toHaveLength(1);
        const winner = s.ballots.find(b => b.prediction === "home_win")!;
        expect(s.rewards[0]).toMatchObject({
          voteId: winner.id,
          userId: winner.userId,
        });
        expect(s.points).toHaveLength(count / 2);
        expect(s.issued).toHaveLength(count / 2 + 1);
        if (s.row.rewardKind === "coupon")
          expect(
            s.issued.find(c => c.id === s.rewards[0].couponId)?.ownerUserId
          ).toBe(winner.userId);
        else
          expect(
            s.points.find(p => p.id === s.rewards[0].pointsTransactionId)
              ?.userId
          ).toBe(winner.userId);
      }
    },
    60000
  );

  it("arbitrates manual and child settlement under the same SQL lock", async () => {
    const c = await setup("coupon", "PL", 961000);
    let manualReplay: boolean | undefined;
    const [r] = await release([contender([c])], async () => {
      manualReplay = (await app.settleSportsMatch(c.id, "home_win")).idempotent;
    });
    expect(manualReplay).toBe(r.result?.states[0] === "settled");
    expect(r.code).toBe(0);
    expect(["held", "settled"]).toContain(r.result?.states[0]);
    const s = await c.inspect();
    expect(s.proof).toHaveLength(r.result!.states[0] === "settled" ? 1 : 0);
    expect(s.rewards).toHaveLength(1);
    expect(s.issued).toHaveLength(1);
    expect(s.issued[0].ownerUserId).toBe(s.ballots[0].userId);
  }, 60000);

  it.each([
    "disconnect-before",
    "disconnect-after",
    "exit-before",
    "exit-after",
    "stop",
  ])(
    "reconciles %s on a fresh process without blind replay",
    async mode => {
      const c = await setup("points", "PL", 961001);
      const before = await c.inspect();
      const [r] = await release([contender([c], mode)]);
      expect(r.code).toBe(
        mode === "exit-before" ? 71 : mode === "exit-after" ? 72 : 0
      );
      if (r.code === 0)
        expect(r.result).toMatchObject({
          states: ["interrupted"],
          attempts: 1,
        });
      const paid = mode.endsWith("-after");
      c.advance(); // Keep the restarted process on the same clock as the confirming child.
      await c.db.transaction(tx =>
        tx.execute(
          sql`SELECT id FROM sportsMatches WHERE id=${c.id} FOR UPDATE`
        )
      );
      const after = await c.inspect();
      if (!paid) expect(after).toEqual(before);
      expect(after.money).toBe(before.money);
      expect(after.proof).toHaveLength(Number(paid));
      expect(after.rewards).toHaveLength(Number(paid));
      expect(after.points).toHaveLength(Number(paid));
      expect(restart(c.config, c.fixture)).toBe(
        paid ? "already-settled" : "observed"
      );
      expect(await c.inspect()).toEqual(after);
    },
    60000
  );

  it("recovers a real cross-process InnoDB deadlock only after rollback and backoff", async () => {
    const c = await setup("points", "PL", 961002);
    const before = await c.inspect();
    const w = contender([c], "deadlock");
    const abort = Error("rollback synthetic blocker");
    try {
      await w.ready;
      const locked = w.wait("locked");
      w.go();
      await locked;
      // Outweigh the child lock so that InnoDB rolls the child back.
      await expect(
        c.db.transaction(async tx => {
          await tx.execute(
            sql`UPDATE sportsMatchVotes SET pointsSpent=1 WHERE matchId=${c.id}`
          );
          await tx.execute(
            sql`UPDATE walletAccounts SET balance=1 WHERE userId IN (${sql.join(
              before.ballots.map(v => sql`${v.userId}`),
              sql`,`
            )})`
          );
          w.go();
          await tx.execute(
            sql`SELECT id FROM sportsMatches WHERE id=${c.id} FOR UPDATE`
          );
          throw abort;
        })
      ).rejects.toBe(abort);
      const r = await w.done;
      expect(r.code).toBe(0);
      expect(r.result).toMatchObject({
        states: ["settled"],
        attempts: 2,
        victim: 1213,
      });
      expect(r.result!.backoff).toBeGreaterThanOrEqual(23);
      const after = await c.inspect();
      expect(after.money).toBe(before.money);
      expect(after.proof).toHaveLength(1);
      expect(after.rewards).toHaveLength(1);
      expect(after.points).toHaveLength(1);
    } finally {
      if (w.child.exitCode === null) w.child.kill();
    }
  }, 60000);
});

import { lockPermit, stopPermit } from "./releaseLock";
import { sportsAutomationControl } from "../../drizzle/schema";
import { it, expect, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { assertSettlementGate } from "./settlementGate";
import { ensureVerifiedTestDb, getTestDb } from "../test-helpers/testDb";
import { uniqueTestTag } from "../test-helpers/fixtures";
import {
  sportsMatches,
  sportsFixtureBindings,
  sportsCompetitions,
  sportsTeams,
  sportsCompetitionTeams,
} from "../../drizzle/schema";
import { addMatchday, type NextMatchdayConfig } from "./nextMatchday";
import { leagues, type Fixture } from "./footballData";

it.each(leagues)(
  "locks %s, stops mid-transaction and binds only one approved fixture",
  async league => {
    for (const key of ["ENABLED", "SETTLE_ENABLED", "POINTS_ENABLED"])
      vi.stubEnv("SPORTS_AUTO_" + key, "1");
    vi.stubEnv("SPORTS_AUTO_STOP", "0");
    assertSettlementGate(process.env, "points");
    await ensureVerifiedTestDb();
    const db = getTestDb();
    if (league === "PL") {
      const digest = "1".repeat(64);
      const check = () => db.transaction(tx => lockPermit(tx, digest));
      await expect(check()).rejects.toThrow("not authorized");
      await db
        .insert(sportsAutomationControl)
        .values({ id: 1, digest, stopped: 0 });
      try {
        await expect(
          db.transaction(tx => lockPermit(tx, "0".repeat(64)))
        ).rejects.toThrow("not authorized");
        await expect(stopPermit(db, "not_the_target")).rejects.toThrow(
          "Wrong stop target"
        );
        let started!: () => void;
        const ready = new Promise<void>(res => {
          started = res;
        });
        const order: string[] = [];
        const inFlight = db.transaction(async tx => {
          await lockPermit(tx, digest);
          started();
          await new Promise(r => setTimeout(r, 120));
          order.push("writer");
        });
        await ready;
        const stopping = stopPermit(db, "ipenovel_test").then(() => {
          order.push("stop");
        });
        await Promise.all([inFlight, stopping]);
        expect(order).toEqual(["writer", "stop"]);
        await expect(check()).rejects.toThrow("not authorized");
      } finally {
        await db
          .delete(sportsAutomationControl)
          .where(eq(sportsAutomationControl.id, 1));
      }
    }
    const teams: number[] = [];
    let id = 0;
    try {
      const [c] = await db
        .insert(sportsCompetitions)
        .values({ name: uniqueTestTag("league"), code: league });
      id = c.insertId;
      for (const name of ["home", "away"]) {
        const [team] = await db
          .insert(sportsTeams)
          .values({ name, code: uniqueTestTag("team") });
        teams.push(team.insertId);
        await db
          .insert(sportsCompetitionTeams)
          .values({ competitionId: id, teamId: team.insertId });
      }
      const externalId = 3000000 + id,
        now = Date.now();
      const cfg: NextMatchdayConfig = {
        league,
        season: 2026,
        mappings: teams.map((localId, i) => ({
          league,
          localId,
          externalId: i + 1,
        })),
        fixtureIds: [externalId],
        cost: "0.00",
        reward: { kind: "points", amount: "5.00" },
        leadMinutes: 30,
      };
      const f: Fixture = {
        id: externalId,
        competition: { code: league },
        season: { startDate: "2026-08-01" },
        stage: league === "CL" ? "LAST_16" : "REGULAR_SEASON",
        matchday: league === "CL" ? null : 16,
        utcDate: new Date(now + 36000000).toISOString(),
        status: "TIMED",
        homeTeam: { id: 1 },
        awayTeam: { id: 2 },
        score: { duration: null, fullTime: { home: null, away: null } },
      };
      const rows = () =>
        db
          .select()
          .from(sportsMatches)
          .where(eq(sportsMatches.competitionId, id));
      const links = () =>
        db
          .select()
          .from(sportsFixtureBindings)
          .where(eq(sportsFixtureBindings.externalId, externalId));
      let checks = 0;
      await expect(
        addMatchday(db, cfg, [f], () => {
          if (++checks === 10) throw Error("trip");
        })
      ).rejects.toThrow("trip");
      expect(await rows()).toHaveLength(0);
      expect(await links()).toHaveLength(0);
      const run = () => addMatchday(db, cfg, [f], () => {});
      expect((await Promise.all([run(), run()])).sort()).toEqual([0, 1]);
      const matches = await rows();
      expect(matches).toHaveLength(1);
      expect(await links()).toEqual([
        { matchId: matches[0].id, externalId, league, season: cfg.season },
      ]);
      expect(
        matches[0].matchStartAt!.getTime() - matches[0].voteDeadlineAt.getTime()
      ).toBe(1800000);
      await db
        .update(sportsMatches)
        .set({ status: "cancelled" })
        .where(eq(sportsMatches.id, matches[0].id));
      expect(await run()).toBe(0);
      expect((await rows())[0].status).toBe("cancelled");
    } finally {
      if (id) {
        await db
          .delete(sportsFixtureBindings)
          .where(eq(sportsFixtureBindings.externalId, 3000000 + id));
        await db
          .delete(sportsMatches)
          .where(eq(sportsMatches.competitionId, id));
        await db
          .delete(sportsCompetitionTeams)
          .where(eq(sportsCompetitionTeams.competitionId, id));
        await db
          .delete(sportsCompetitions)
          .where(eq(sportsCompetitions.id, id));
      }
      if (teams.length)
        await db.delete(sportsTeams).where(inArray(sportsTeams.id, teams));
      vi.unstubAllEnvs();
    }
  }
);

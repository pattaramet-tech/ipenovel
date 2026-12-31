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
import {
  addMatchday,
  addMatchdayWithReport,
  type NextMatchdayConfig,
} from "./nextMatchday";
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
      const kickoff = new Date(Math.floor(now / 1000) * 1000 + 36000000);
      const season =
        kickoff.getUTCFullYear() - Number(kickoff.getUTCMonth() < 7);
      const cfg: NextMatchdayConfig = {
        league,
        season,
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
        season: { startDate: `${season}-08-01` },
        stage: league === "CL" ? "LAST_16" : "REGULAR_SEASON",
        matchday: league === "CL" ? null : 16,
        utcDate: kickoff.toISOString(),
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

it.each(leagues)(
  "creates a new-season match past a previous-season settled match and preserves admin edits for %s",
  async league => {
    for (const key of ["ENABLED", "SETTLE_ENABLED", "POINTS_ENABLED"])
      vi.stubEnv("SPORTS_AUTO_" + key, "1");
    vi.stubEnv("SPORTS_AUTO_STOP", "0");
    assertSettlementGate(process.env, "points");
    await ensureVerifiedTestDb();
    const db = getTestDb();
    const teams: number[] = [];
    const externalIds: number[] = [];
    let id = 0;
    try {
      const competitionName = uniqueTestTag("league");
      const [c] = await db
        .insert(sportsCompetitions)
        .values({ name: competitionName, code: league });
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
      const now = Date.now();
      // SQL TIMESTAMP stores whole seconds.
      const kickoff = Math.floor(now / 1000) * 1000 + 36000000;
      const kickoffDate = new Date(kickoff);
      const season =
        kickoffDate.getUTCMonth() >= 7
          ? kickoffDate.getUTCFullYear()
          : kickoffDate.getUTCFullYear() - 1;
      const seasonStart = `${season}-08-01`;
      const seasonStartMs = Date.parse(`${seasonStart}T00:00:00.000Z`);
      const nextSeasonStartMs = Date.parse(`${season + 1}-08-01T00:00:00.000Z`);
      expect(kickoff).toBeGreaterThanOrEqual(seasonStartMs);
      expect(kickoff).toBeLessThan(nextSeasonStartMs);
      const previousKickoff = new Date(Date.UTC(season - 1, 11, 15, 12, 0, 0));
      expect(previousKickoff.getTime()).toBeGreaterThanOrEqual(
        Date.parse(`${season - 1}-08-01T00:00:00.000Z`)
      );
      expect(previousKickoff.getTime()).toBeLessThan(seasonStartMs);
      const externalId = 4000000 + id * 2;
      const rescheduleId = externalId + 1;
      externalIds.push(externalId, rescheduleId);
      const [prior] = await db.insert(sportsMatches).values({
        title: "home vs away",
        leagueName: competitionName,
        competitionId: id,
        homeTeamId: teams[0],
        awayTeamId: teams[1],
        homeTeamName: "home",
        awayTeamName: "away",
        homeTeamImageUrl: null,
        awayTeamImageUrl: null,
        coverImageUrl: null,
        matchStartAt: previousKickoff,
        voteDeadlineAt: new Date(previousKickoff.getTime() - 1800000),
        voteCostPoints: "0.00",
        rewardKind: "points",
        rewardPointsAmount: "5.00",
        rewardDiscountType: null,
        rewardDiscountValue: null,
        rewardMinPurchaseAmount: null,
        rewardCouponExpiresAt: null,
        status: "settled",
        result: "draw",
        isActive: true,
        displayOrder: 0,
      });
      const priorId = prior.insertId;
      const cfg: NextMatchdayConfig = {
        league,
        season,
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
        season: { startDate: seasonStart },
        stage: league === "CL" ? "LAST_16" : "REGULAR_SEASON",
        matchday: league === "CL" ? null : 16,
        utcDate: kickoffDate.toISOString(),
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
          .where(inArray(sportsFixtureBindings.externalId, externalIds));
      const priorBefore = (await rows()).find(row => row.id === priorId);
      expect(priorBefore).toMatchObject({
        id: priorId,
        status: "settled",
        homeTeamId: teams[0],
        awayTeamId: teams[1],
        matchStartAt: previousKickoff,
      });
      expect(
        await db
          .select()
          .from(sportsFixtureBindings)
          .where(eq(sportsFixtureBindings.matchId, priorId))
      ).toHaveLength(0);
      const run = () => addMatchday(db, cfg, [f], () => {});
      expect((await Promise.all([run(), run()])).sort()).toEqual([0, 1]);
      const matches = await rows();
      const createdMatches = matches.filter(row => row.id !== priorId);
      expect(matches).toHaveLength(2);
      expect(createdMatches).toHaveLength(1);
      const created = createdMatches[0];
      expect(created).toMatchObject({
        competitionId: id,
        homeTeamId: teams[0],
        awayTeamId: teams[1],
        status: "open",
      });
      expect(created.matchStartAt!.getTime()).toBe(kickoff);
      expect(
        created.matchStartAt!.getTime() - created.voteDeadlineAt.getTime()
      ).toBe(1800000);
      expect(await links()).toEqual([
        { matchId: created.id, externalId, league, season },
      ]);
      expect((await rows()).find(row => row.id === priorId)).toEqual(
        priorBefore
      );
      await db
        .update(sportsMatches)
        .set({
          status: "cancelled",
          title: "admin edit",
          voteCostPoints: "25.00",
        })
        .where(eq(sportsMatches.id, created.id));
      const editedBefore = (await rows()).find(row => row.id === created.id);
      expect(editedBefore).toMatchObject({
        id: created.id,
        status: "cancelled",
        title: "admin edit",
      });
      const rescheduledKickoff =
        kickoff + 3600000 < nextSeasonStartMs
          ? kickoff + 3600000
          : kickoff - 3600000;
      expect(rescheduledKickoff).toBeGreaterThanOrEqual(seasonStartMs);
      expect(rescheduledKickoff).toBeLessThan(nextSeasonStartMs);
      // Even if the provider reschedules an existing ID, leave the admin's row untouched.
      const moved = await addMatchdayWithReport(
        db,
        cfg,
        [{ ...f, utcDate: new Date(rescheduledKickoff).toISOString() }],
        () => {}
      );
      expect(moved).toEqual({
        created: 0,
        skipped: [{ fixtureId: externalId, reason: "binding-conflict" }],
      });
      const postponed = await addMatchdayWithReport(
        db,
        cfg,
        [{ ...f, status: "POSTPONED" }],
        () => {}
      );
      expect(postponed).toEqual({
        created: 0,
        skipped: [{ fixtureId: externalId, reason: "not-timed" }],
      });
      const rescheduled: Fixture = {
        ...f,
        id: rescheduleId,
        utcDate: new Date(rescheduledKickoff).toISOString(),
      };
      expect(
        await addMatchday(
          db,
          { ...cfg, fixtureIds: [rescheduleId] },
          [rescheduled],
          () => {}
        )
      ).toBe(0);
      expect(await rows()).toHaveLength(2);
      expect(await links()).toEqual([
        { matchId: created.id, externalId, league, season },
      ]);
      expect((await rows()).find(row => row.id === created.id)).toEqual(
        editedBefore
      );
      expect((await rows()).find(row => row.id === priorId)).toEqual(
        priorBefore
      );
      expect(await run()).toBe(0);
      expect(await rows()).toHaveLength(2);
      expect(await links()).toEqual([
        { matchId: created.id, externalId, league, season },
      ]);
      expect((await rows()).find(row => row.id === created.id)).toEqual(
        editedBefore
      );
      expect((await rows()).find(row => row.id === priorId)).toEqual(
        priorBefore
      );
    } finally {
      if (id) {
        if (externalIds.length)
          await db
            .delete(sportsFixtureBindings)
            .where(inArray(sportsFixtureBindings.externalId, externalIds));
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

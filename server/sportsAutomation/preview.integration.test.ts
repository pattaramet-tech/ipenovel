import { it, expect } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { ensureVerifiedTestDb } from "../test-helpers/testDb";
import { uniqueTestTag } from "../test-helpers/fixtures";
import {
  sportsCompetitions,
  sportsTeams,
  sportsCompetitionTeams,
  sportsMatches,
  sportsMatchVotes,
  sportsMatchRewards,
} from "../../drizzle/schema";
import { project } from "./catalog";
import { simulate } from "./engine";
import { automation, memorySandbox } from "./automation";
import { example, time } from "./demo";

it("projects a legacy SQL fixture and previews a winning vote without mutating rows", async () => {
  const db = await ensureVerifiedTestDb();
  const rollback = new Error("rollback local fixture");
  await expect(
    db.transaction(async tx => {
      const tag = uniqueTestTag("sport");
      const comp = (
        await tx
          .insert(sportsCompetitions)
          .values({ code: tag, name: "Example" })
      )[0].insertId;
      const home = (
        await tx.insert(sportsTeams).values({ code: tag + "H", name: "Home" })
      )[0].insertId;
      const away = (
        await tx.insert(sportsTeams).values({ code: tag + "A", name: "Away" })
      )[0].insertId;
      await tx
        .insert(sportsCompetitionTeams)
        .values([home, away].map(teamId => ({ teamId, competitionId: comp })));
      const mid = (
        await tx.insert(sportsMatches).values({
          competitionId: comp,
          homeTeamId: home,
          awayTeamId: away,
          title: tag,
          homeTeamName: "Home",
          awayTeamName: "Away",
          matchStartAt: new Date(time(-160)),
          voteDeadlineAt: new Date(time(-190)),
          voteCostPoints: "1.00",
          rewardKind: "points",
          rewardPointsAmount: "2.00",
          status: "open",
        })
      )[0].insertId;
      const vid = (
        await tx
          .insert(sportsMatchVotes)
          .values({ matchId: mid, userId: 101, prediction: "home_win" })
      )[0].insertId;
      const read = async () => ({
        matches: await tx
          .select()
          .from(sportsMatches)
          .where(eq(sportsMatches.id, mid)),
        votes: await tx
          .select()
          .from(sportsMatchVotes)
          .where(eq(sportsMatchVotes.matchId, mid)),
        rewards: await tx
          .select()
          .from(sportsMatchRewards)
          .where(eq(sportsMatchRewards.matchId, mid)),
      });
      const before = await read();
      const catalog = {
        ...before,
        competitions: [{ id: comp, code: "EPL", isActive: true }],
        teams: await tx
          .select()
          .from(sportsTeams)
          .where(inArray(sportsTeams.id, [home, away])),
        memberships: await tx
          .select()
          .from(sportsCompetitionTeams)
          .where(eq(sportsCompetitionTeams.competitionId, comp)),
      };
      let s = project(catalog, [
        { league: "PL", externalId: 1, localId: home },
        { league: "PL", externalId: 2, localId: away },
      ]);
      expect(s.matches[0].voteCost).toBe("1.00");
      const { fixtures, settings } = example();
      const checkpoint = memorySandbox();
      try {
        const tick = () =>
          automation(
            checkpoint,
            s,
            async league => (league === "PL" ? [fixtures[0]] : []),
            settings
          );
        const observed = await tick()(new Date(time(0)));
        expect(observed.state.grants).toHaveLength(0);
        await tick()(new Date(time(15)));
        const replay = await tick()(new Date(time(30)));
        expect(replay.state.grants).toEqual([
          {
            matchId: mid,
            voteId: vid,
            userId: 101,
            reward: { kind: "points", amount: "2.00" },
          },
        ]);
        expect(
          checkpoint.prepare("SELECT COUNT(*) n FROM sim_grants").get()?.n
        ).toBe(1);
        expect(await read()).toEqual(before);
      } finally {
        checkpoint.close();
      }
      for (const delta of [0, 15, 30, 45])
        s = simulate(s, [fixtures[0]], { ...settings, now: time(delta) }).state;
      expect(s.grants).toEqual([
        {
          matchId: mid,
          voteId: vid,
          userId: 101,
          reward: { kind: "points", amount: "2.00" },
        },
      ]);
      expect(await read()).toEqual(before);
      throw rollback;
    })
  ).rejects.toBe(rollback);
});

import type { DatabaseSync } from "node:sqlite";
import { it, expect, describe, afterEach } from "vitest";
import { automation, openSandbox, memorySandbox } from "./automation";
import { game, example, time, points } from "./demo";
import { snapshot, simulate } from "./engine";
import type { League } from "./footballData";

const { initial, fixtures, settings } = example();
const read = async (league: League) =>
  fixtures.filter(g => g.competition.code === league);
const databases: DatabaseSync[] = [];
function sandbox() {
  const db = memorySandbox();
  databases.push(db);
  return db;
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
const clock = (n: number) => new Date(time(n));
const counts = (db: DatabaseSync) =>
  ["sim_history", "sim_results", "sim_grants"].map(
    name => db.prepare("SELECT count(*) n FROM " + name).get()!.n
  );

describe("isolated simulation persistence", () => {
  it("commits both observations across restarts and replay is idempotent", async () => {
    const db = sandbox();
    const run = (n: number) =>
      automation(db, initial, read, settings)(clock(n));
    const first = await run(0);
    expect(first.state.observations).toHaveLength(6);
    expect(first.active).toHaveLength(6);
    expect(counts(db)).toEqual([1, 0, 0]);
    await expect(run(14)).rejects.toThrow("early");
    const second = await run(15);
    expect(
      second.state.grants.filter(g => g.reward.kind === "points")
    ).toHaveLength(3);
    expect(
      second.state.grants.filter(g => g.reward.kind === "coupon")
    ).toHaveLength(3);
    expect(counts(db)).toEqual([2, 6, 6]);
    expect((await run(30)).state.grants).toEqual(second.state.grants);
    expect(counts(db)).toEqual([3, 6, 6]);
  });
  it("reserves the poll before fetching and fails closed on a network outage", async () => {
    const db = sandbox();
    const run = automation(db, initial, read, settings);
    const first = run(clock(0));
    await expect(
      automation(db, initial, read, settings)(clock(0))
    ).rejects.toThrow("Concurrent");
    await first;
    const interrupted = await automation(
      db,
      initial,
      async () => {
        throw Error("offline");
      },
      settings
    )(clock(15));
    expect(interrupted.active).toEqual([]);
    expect(interrupted.errors).toHaveLength(6);
    expect((await run(clock(30))).state.grants).toHaveLength(0);
    expect((await run(clock(45))).state.grants).toHaveLength(6);
  });
  it("rolls back an interrupted award batch and discards stale confirmations", async () => {
    const db = sandbox(),
      run = automation(db, initial, read, settings);
    await run(clock(0));
    db.exec(
      "CREATE TRIGGER stop_grant BEFORE INSERT ON sim_grants BEGIN SELECT RAISE(ABORT,'injected'); END"
    );
    await expect(run(clock(15))).rejects.toThrow("injected");
    expect(counts(db)).toEqual([1, 0, 0]);
    db.exec("DROP TRIGGER stop_grant");
    await run(clock(30));
    expect(counts(db)).toEqual([2, 0, 0]);
    await run(clock(45));
    expect(counts(db)).toEqual([3, 6, 6]);
  });
  it("rejects a changed seed, tampered checkpoint or path traversal", async () => {
    expect(() => openSandbox("../../elsewhere")).toThrow("Invalid");
    const db = sandbox(),
      run = automation(db, initial, read, settings);
    await run(clock(0));
    await expect(
      automation(db, { ...initial, votes: [] }, read, settings)(clock(15))
    ).rejects.toThrow("Changed");
    db.exec("UPDATE sim_checkpoint SET digest='invalid'");
    await expect(run(clock(15))).rejects.toThrow("Invalid checkpoint");
    expect(counts(db)).toEqual([1, 0, 0]);
  });
  it("keeps manual kickoff differences on hold and never guesses a rescheduled result", async () => {
    const db = sandbox(),
      copy = structuredClone(initial);
    copy.matches[0].kickoff = time(-160 - 23 * 60);
    const run = automation(db, copy, read, settings);
    await run(clock(0));
    const result = await run(clock(15));
    expect(result.actions).toContainEqual(
      expect.objectContaining({ matchId: 1, reason: "possible-reschedule" })
    );
    expect(result.state.matches[0]).toEqual(copy.matches[0]);
    expect(result.state.grants.some(g => g.matchId === 1)).toBe(false);
  });
  it("prepares MD21 and MD22 after three manual rounds, does not cascade into MD23", () => {
    const teams = Array.from({ length: 12 }, (_, i) => ({
      league: "PL",
      externalId: i + 1,
      localId: i + 1,
      active: true,
    }));
    const feed = Array.from({ length: 6 }, (_, i) =>
      game("PL", {
        id: 10 + i,
        matchday: 18 + i,
        utcDate: time((1 + 7 * i) * 1440),
        homeTeam: { id: 1 + i * 2 },
        awayTeam: { id: 2 + i * 2 },
      })
    );
    const matches = feed.slice(0, 3).map((f, i) => ({
      ...initial.matches[0],
      id: 100 + i,
      homeId: f.homeTeam.id,
      awayId: f.awayTeam.id,
      kickoff: f.utcDate,
      deadline: time((1 + 7 * i) * 1440 - 30),
    }));
    const seed = snapshot.parse({ teams, matches, votes: [] });
    const rules = {
      season: 2026,
      newRewards: { PL: points },
      newCosts: { PL: "1.00" },
    };
    const run = simulate(seed, feed, { ...rules, now: time() });
    expect(run.newFixtures.map(f => f.matchday)).toEqual([21, 22]);
    expect(run.state.matches.slice(0, 3)).toEqual(seed.matches);
    expect(
      run.state.matches
        .slice(3)
        .every(m => m.status === "draft" && m.voteCost === "1.00")
    ).toBe(true);
    expect(
      simulate(run.state, feed, { ...rules, now: time(15) }).newFixtures
    ).toHaveLength(0);
    expect(
      simulate(seed, feed, { ...rules, newCosts: { PL: "-10" }, now: time() })
        .newFixtures
    ).toHaveLength(0);
  });
});

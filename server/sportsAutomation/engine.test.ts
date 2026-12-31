import { describe, expect, it } from "vitest";
import { snapshot, simulate, type Snapshot } from "./engine";
import { example, time, game, points, finalScore } from "./demo";
import { leagues, type Fixture } from "./footballData";
import { worker } from "./worker";

const { initial, fixtures, settings } = example();
const go = (s: Snapshot, feed: Fixture[], delta = 0) =>
  simulate(s, feed, { ...settings, now: time(delta) });
const done = fixtures[0];
const linked = go(initial, [done]).state;
const seen = go(linked, [done], 15).state;

describe("IPE-SPORT-02 matches", () => {
  it.each(leagues)(
    "uses season boundaries for a repeat fixture in %s",
    league => {
      const i = leagues.indexOf(league);
      const old = structuredClone(initial);
      const prior = old.matches[i];
      old.votes = [];
      prior.status = "settled";
      prior.result = "home_win";
      prior.kickoff = "2026-05-29T10:00:00Z";
      prior.deadline = "2026-05-29T09:30:00Z";
      const upcoming = game(league, { id: 90000 + i });
      const preview = go(old, [upcoming]);
      expect(preview.newFixtures.map(x => x.id)).toEqual([upcoming.id]);
      expect(preview.state.matches[i]).toEqual(prior);
      expect(preview.state.grants).toHaveLength(0);
      prior.status = "closed";
      prior.result = null;
      prior.kickoff = "2025-01-12T10:00:00Z";
      prior.deadline = "2025-01-12T09:30:00Z";
      const held = go(old, [upcoming]);
      expect(held.newFixtures).toHaveLength(0);
      expect(held.actions[0]?.reason).toBe("possible-reschedule");
    }
  );
  it("imports all six, keeps manual matches and votes unchanged and creates no duplicates", () => {
    const before = structuredClone(initial);
    const first = go(initial, fixtures);
    expect(first.actions.filter(d => d.action === "link")).toHaveLength(6);
    expect(first.newFixtures.map(f => f.competition.code)).toEqual(leagues);
    expect(first.state.matches.slice(0, 6)).toEqual(before.matches);
    expect(first.state.votes).toEqual(before.votes);
    expect(initial).toEqual(before);
    const again = go(first.state, fixtures, 15);
    expect(again.newFixtures).toHaveLength(0);
    expect(again.state.links).toHaveLength(12);
    expect(again.state.matches).toHaveLength(12);
    expect(again.state.grants).toEqual([]);
  });
  it("takes next two rounds, opens at seven days, closes at minus thirty", () => {
    const teams = Array.from({ length: 6 }, (_, i) => ({
      league: "PL",
      externalId: i + 1,
      localId: 1001 + i,
      active: true,
    }));
    const feed = [0, 1, 2].map(i =>
      game("PL", {
        id: 10 + i,
        matchday: 18 + i,
        utcDate: time((i + 1) * 8 * 1440),
        homeTeam: { id: 1 + 2 * i },
        awayTeam: { id: 2 + 2 * i },
      })
    );
    const a = go(snapshot.parse({ teams, matches: [], votes: [] }), feed);
    expect(a.newFixtures).toHaveLength(2);
    expect(a.state.matches.map(m => m.status)).toEqual(["draft", "draft"]);
    expect(a.state.matches[0].deadline).toBe(time(8 * 1440 - 30));
    const b = go(a.state, feed, 1440);
    expect(b.state.matches[0].status).toBe("open");
    const c = go(b.state, feed, 8 * 1440 - 30);
    expect(c.state.matches[0].status).toBe("closed");
    expect(c.state.matches).toHaveLength(3);
  });
  it("does not create past or unconfirmed matches or link names by guess", () => {
    const empty = { ...initial, matches: [], votes: [] };
    expect(go(empty, [done]).newFixtures).toHaveLength(0);
    expect(
      go(empty, [game("PL", { status: "SCHEDULED" })]).newFixtures
    ).toHaveLength(0);
    expect(go({ ...initial, teams: [] }, [game("PL")]).actions[0].reason).toBe(
      "team-mapping"
    );
    expect(
      go(initial, [game("PL", { homeTeam: { id: null } })]).actions[0].action
    ).toBe("hold");
    expect(
      go({ ...initial, teams: [...initial.teams, initial.teams[0]] }, [done])
        .actions[0].action
    ).toBe("hold");
  });
  it("refuses duplicate ids, ambiguous local rows and foreign seasons", () => {
    for (const feed of [
      [done, done],
      [done, { ...done, id: 10 }],
      [{ ...done, season: { startDate: "2025-08-12" } }],
    ]) {
      expect(go(initial, feed).actions.every(a => a.action === "hold")).toBe(
        true
      );
    }
    const copy = { ...initial.matches[0], id: 999 };
    expect(
      go({ ...initial, matches: [...initial.matches, copy] }, [done]).actions[0]
        .reason
    ).toBe("ambiguous");
  });
  it("holds moved legacy kickoffs, updates only unvoted managed fixtures", () => {
    const moved = { ...done, status: "TIMED", utcDate: time(30 * 60) };
    expect(go(initial, [moved]).actions[0].reason).toBe("possible-reschedule");
    expect(go(linked, [moved], 1).actions[0].reason).toBe("kickoff-changed");
    const row = fixtures[1],
      a = go(initial, [row]);
    const later = { ...row, utcDate: time(2000) };
    const b = go(a.state, [later], 15);
    expect(b.actions[0].action).toBe("reschedule");
    expect(b.state.matches.at(-1)?.deadline).toBe(time(1970));
    b.state.votes.push({
      ...initial.votes[0],
      matchId: b.state.matches.at(-1)!.id,
      id: 888,
    });
    expect(go(b.state, [row], 30).actions[0].action).toBe("hold");
  });
  it.each(["draft", "cancelled", "settled"] as const)(
    "protects %s including mismatched prior results",
    status => {
      const x = structuredClone(initial);
      x.matches[0].status = status;
      x.matches[0].result = status === "settled" ? "away_win" : null;
      const a = go(x, [done]);
      expect(a.state.matches).toEqual(x.matches);
      expect(a.state.links).toHaveLength(0);
      if (status === "settled")
        expect(a.actions[0].reason).toBe("result-conflict");
    }
  );
  it("requires an explicit valid reward policy for new games", () => {
    const r = simulate(initial, [fixtures[1]], {
      now: time(),
      season: 2026,
      newRewards: {},
    });
    expect(r.actions[0].reason).toBe("reward-policy");
  });
});
describe("IPE-SPORT-03 confirmation and non-cash simulation", () => {
  it("requires two independent samples then awards once per vote, never touches the original", async () => {
    const tick = worker(
      initial,
      async l => fixtures.filter(f => f.competition.code === l),
      settings
    );
    await tick(new Date(time()));
    const a = await tick(new Date(time(15)));
    expect(a.state.grants).toHaveLength(0);
    await expect(tick(new Date(time(29)))).rejects.toThrow("early");
    const b = await tick(new Date(time(30)));
    expect(b.actions.filter(x => x.action === "settle")).toHaveLength(6);
    expect(b.state.votes.filter(v => v.status === "lost")).toHaveLength(12);
    expect(b.state.grants.filter(g => g.reward.kind === "points")).toHaveLength(
      3
    );
    expect(b.state.grants.filter(g => g.reward.kind === "coupon")).toHaveLength(
      3
    );
    expect(b.state.grants.find(g => g.matchId === 6)).toMatchObject({
      userId: 12,
      voteId: 62,
    });
    expect(b.state.matches[5].result).toBe("draw");
    const c = await tick(new Date(time(45)));
    expect(c.state.grants).toEqual(b.state.grants);
    expect(initial.votes.every(v => v.status === "pending")).toBe(true);
  });
  it.each([
    "SUSPENDED",
    "CANCELLED",
    "POSTPONED",
    "PAUSED",
    "IN_PLAY",
    "AWARDED",
    "UNKNOWN",
  ])("resets on %s", status => {
    const r = go(seen, [{ ...done, status }], 30);
    expect(r.state.observations).toEqual([]);
    expect(r.state.grants).toEqual([]);
    expect(go(r.state, [done], 45).state.grants).toEqual([]);
  });
  it("restarts confirmation for a corrected score even with same winner, missing or stale results", () => {
    const change = {
      ...done,
      score: { ...finalScore, fullTime: { home: 3, away: 1 } },
    };
    expect(go(seen, [change], 30).actions[0].action).toBe("observe");
    expect(go(seen, [], 30).state.observations).toHaveLength(0);
    expect(go(seen, [done], 61).actions[0].action).toBe("observe");
    expect(go(seen, [done], 29).state.grants).toHaveLength(0);
    expect(() => go(seen, [done], 15)).toThrow("Stale");
    const paid = go(seen, [done], 30).state;
    const conflict = go(paid, [change], 45);
    expect(conflict.actions[0].reason).toBe("result-conflict");
    expect(conflict.state.grants).toEqual(paid.grants);
  });
  it("fails closed on invalid scores, conflicting winner or missing regulation score", () => {
    for (const score of [
      { ...finalScore, winner: "AWAY_TEAM" },
      { duration: "REGULAR", fullTime: { home: null, away: 1 } },
      { ...finalScore, duration: "EXTRA_TIME" },
    ])
      expect(go(seen, [{ ...done, score }], 30).state.grants).toHaveLength(0);
    const cl = fixtures[10];
    const state = go(initial, [cl]).state;
    expect(
      go(state, [{ ...cl, score: { ...cl.score, regularTime: undefined } }], 15)
        .actions[0].reason
    ).toBe("invalid-score");
  });
  it("never settles early, accepts duplicate votes or replaces prior rewards", () => {
    const x = structuredClone(seen);
    x.matches[0].deadline = time(70);
    expect(go(x, [done], 30).actions[0].reason).toBe("not-due");
    const dup = { ...initial.votes[0], id: 555 };
    expect(() =>
      go({ ...seen, votes: [...seen.votes, dup] }, [done], 30)
    ).toThrow("Ambiguous");
    const g = { userId: 10, matchId: 1, voteId: 10, reward: points };
    expect(go({ ...seen, grants: [g] }, [done], 30).actions[0].reason).toBe(
      "reward-review"
    );
  });
  it("isolates provider failures per league and refuses overlapping ticks", async () => {
    const tick = worker(
      seen,
      async l => {
        if (l === "PL") throw Error("no service");
        return fixtures.filter(f => f.competition.code === l);
      },
      settings
    );
    const current = tick(new Date(time(30)));
    await expect(tick(new Date(time(30)))).rejects.toThrow("Concurrent");
    const r = await current;
    expect(r.errors).toEqual(["PL"]);
    expect(r.state.observations).toEqual([]);
    expect(r.state.grants).toEqual([]);
    expect(r.actions.some(d => d.reason === "missing-feed")).toBe(true);
  });
});

describe("independent safety regressions", () => {
  it("does not settle after a vote or reward has changed since the first observation", () => {
    const s = structuredClone(seen);
    s.votes[0].prediction = "draw";
    expect(go(s, [done], 30).actions[0].action).toBe("observe");
    const t = structuredClone(seen);
    t.matches[0].reward = { kind: "points", amount: "999.00" };
    expect(go(t, [done], 30).actions[0].action).toBe("observe");
  });
  it("blocks unknown references on legacy rows without silently recreating them", () => {
    const s = structuredClone(initial);
    s.matches[0].homeId = null;
    expect(go(s, [done]).actions[0].reason).toBe("incomplete-legacy");
    const f = { ...done, homeTeam: { id: 4 } };
    expect(go(seen, [f], 30).actions[0].reason).toBe("identity-drift");
  });
  it("keeps a suspended game out of the reward path after a restart", () => {
    const interrupted = go(seen, [{ ...done, status: "SUSPENDED" }], 30);
    const restored = snapshot.parse(
      JSON.parse(JSON.stringify(interrupted.state))
    );
    expect(go(restored, [done], 45).actions[0].action).toBe("observe");
  });
  it("does not pay expired coupons or fabricate scores when the provider drops a match", () => {
    const s = structuredClone(seen);
    s.matches[0].reward = {
      kind: "coupon",
      discount: "flat",
      minimum: "0",
      amount: "20",
      expires: time(29),
    };
    expect(go(s, [done], 30).actions[0].reason).toBe("reward-review");
    expect(go(s, [], 30).actions[0].reason).toBe("missing-feed");
  });
  it("treats a final with no matchday as a round and respects aggregate ties after extra time", () => {
    const cl = {
      ...fixtures[10],
      stage: "FINAL",
      matchday: null,
      score: {
        duration: "EXTRA_TIME",
        fullTime: { home: 3, away: 1 },
        regularTime: { home: 1, away: 1 },
      },
    };
    const run = [0, 15, 30].reduce((s, t) => go(s, [cl], t).state, initial);
    expect(run.matches[5].result).toBe("draw");
    expect(run.grants[0].userId).toBe(12);
  });
});

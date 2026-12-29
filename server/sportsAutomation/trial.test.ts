import { it, expect, vi, afterEach } from "vitest";
import { start, example, time, finalScore } from "./demo";
import { memorySandbox } from "./automation";
import { createMonitor } from "./monitor";
import { interval } from "./worker";
import { createScheduler } from "./scheduler";
import { leagues, type League } from "./footballData";
import { buildMonitorRouter, buildTrialRouter } from "./admin";
import type { TrpcContext } from "../_core/context";

const close: (() => void)[] = [];
afterEach(() => {
  for (const f of close.splice(0)) f();
  vi.useRealTimers();
});
function rig() {
  const { initial, fixtures, settings } = example();
  const db = memorySandbox();
  let now = start,
    up = true,
    enabled = true;
  const read = async (l: League) => {
    if (!up && l === "PD") throw Error("timeout");
    return fixtures.filter(f => f.competition.code === l);
  };
  const build = () =>
    createMonitor(
      db,
      async () => ({ snapshot: initial, rewarded: [] }),
      read,
      settings,
      () => now,
      () => enabled
    );
  close.push(() => db.close());
  const m = build();
  return {
    m,
    build,
    initial,
    fixtures,
    db,
    step: (ms = interval) => {
      now += ms;
    },
    online: (v: boolean) => {
      up = v;
    },
    enable: (v: boolean) => {
      enabled = v;
    },
  };
}
it("isolates identities, previews, votes, score observations and sandbox rewards", async () => {
  const { m, build, initial, step, fixtures } = rig();
  const before = structuredClone(initial);
  await m.poll(9);
  const preview = m.trial(9, true)!;
  expect(preview.rows).toHaveLength(6);
  expect(m.trial(1, false)?.rows).toEqual([]);
  expect(new Set(preview.clubs.map(x => x.league))).toEqual(new Set(leagues));
  m.toggle(9, preview.version, "PL", 3);
  expect(m.trial(9, true)?.rows).toHaveLength(5);
  expect(() => m.activate(9, preview.version)).toThrow();
  m.toggle(9, m.status().version, "PL", 3);
  m.activate(9, m.status().version);
  const board = m.trial(1, false)!;
  const open = board.rows.find(x => x.league === "PL" && x.status === "open")!;
  expect(board.clubs).toEqual([]);
  expect(() => m.activate(9, m.status().version)).toThrow();
  m.vote(1, board.version, open.id, "home_win");
  expect(() => m.vote(1, m.status().version, open.id, "draw")).toThrow();
  expect(m.trial(2, false)!.rows.every(x => !x.prediction)).toBe(true);
  expect(m.trial(9, true)?.rows.filter(x => x.reward)).toHaveLength(0);
  step();
  await m.poll(9);
  expect(m.trial(9, true)?.rows.filter(x => x.reward)).toHaveLength(5);
  expect(m.trial(1, false)?.rows.filter(x => x.reward)).toHaveLength(0);
  const r = build();
  expect(r.trial(1, false)).toEqual(m.trial(1, false));
  const planned = fixtures.find(f => f.id === 2)!;
  planned.status = "FINISHED";
  planned.score = finalScore;
  step(1500 * 60000);
  await r.poll(9);
  expect(r.trial(1, false)?.rows.filter(x => x.reward)).toHaveLength(0);
  step();
  await r.poll(9);
  step();
  await r.poll(9);
  expect(r.trial(1, false)?.rows.filter(x => x.reward)).toHaveLength(1);
  expect(r.trial(2, false)?.rows.every(x => !x.reward)).toBe(true);
  expect(initial).toEqual(before);
});
it("fails closed during partial feeds, stop, release, expiry and target changes", async () => {
  const { m, enable, online, step } = rig();
  await m.poll(9);
  m.activate(9, m.status().version);
  const id = m.trial(2, false)!.rows.find(x => x.status === "open")!.id;
  const deny = () =>
    expect(() => m.vote(2, m.status().version, id, "draw")).toThrow();
  step();
  deny();
  online(false);
  await m.poll(9);
  deny();
  online(true);
  step();
  await m.poll(9);
  expect(m.trial(9, true)!.rows.every(x => !x.reward)).toBe(true);
  m.emergencyStop(9);
  deny();
  m.releaseStop(m.status().version, 9);
  deny();
  step();
  await m.poll(9);
  enable(false);
  expect(m.trial(2, false)).toBeNull();
  deny();
});
it.each(["CANCELLED", "SUSPENDED", "POSTPONED", "SCHEDULED"])(
  "blocks %s and preserves existing votes",
  async status => {
    const { m, fixtures, step } = rig();
    await m.poll(9);
    m.activate(9, m.status().version);
    const id = m
      .trial(3, false)!
      .rows.find(x => x.league === "PL" && x.status === "open")!.id;
    m.vote(3, m.status().version, id, "draw");
    fixtures.find(f => f.id === 2)!.status = status;
    step();
    await m.poll(9);
    expect(() => m.vote(4, m.status().version, id, "draw")).toThrow();
    expect(m.trial(3, false)?.rows.find(x => x.id === id)).toMatchObject({
      prediction: "draw",
      provider: status,
    });
  }
);
it("rejects premature double ticks without losing a 15-minute slot", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  let due = start + interval + 4;
  const run = vi.fn(async () => {
    due = Date.now() + interval;
  });
  const s = createScheduler(run, undefined, () => due - Date.now());
  s.start();
  await vi.advanceTimersByTimeAsync(interval);
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(4);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(interval);
  expect(run).toHaveBeenCalledTimes(2);
  s.stop();
});
it("prevents guest trial access and role escalation", async () => {
  const { m } = rig();
  await m.poll(9);
  const guest = { user: null } as TrpcContext;
  await expect(
    buildTrialRouter(() => m)
      .createCaller(guest)
      .board()
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  for (const role of ["user", "author"]) {
    const ctx = { user: { id: 6, role } } as TrpcContext;
    await expect(
      buildMonitorRouter(() => m)
        .createCaller(ctx)
        .activate({ version: m.status().version })
    ).rejects.toThrow();
  }
  expect(m.trial(9, true)?.active).toBe(false);
});

it("isolates an ambiguous trial feed and requires two fresh observations to recover", async () => {
  const { m, fixtures, step } = rig();
  await m.poll(9);
  m.activate(9, m.status().version);
  const real = fixtures[1].homeTeam;
  fixtures[1].homeTeam = {
    id: fixtures[0].homeTeam.id,
    name: "Different club",
  };
  step();
  await m.poll(9);
  expect(m.status()).toMatchObject({ failed: false, trialError: true });
  expect(m.trial(9, true)?.stale).toBe(true);
  fixtures[1].homeTeam = real;
  step();
  await m.poll(9);
  expect(m.trial(9, true)?.rows.some(x => x.reward)).toBe(false);
  step();
  await m.poll(9);
  expect(m.trial(9, true)?.rows.filter(x => x.reward)).toHaveLength(5);
});
it("schedules the unelapsed portion on restart", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const due = start + 500,
    run = vi.fn(async () => {});
  const s = createScheduler(run, undefined, () => due - Date.now());
  s.start();
  await vi.advanceTimersByTimeAsync(499);
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(1);
  s.stop();
});
it("excludes unsupported rounds, unknown participants and duplicate fixture ids", async () => {
  const { m, fixtures, step } = rig();
  fixtures[0].stage = "PRELIMINARY";
  fixtures[1].awayTeam = { id: null, name: null };
  await m.poll(9);
  m.activate(9, m.status().version);
  expect(m.trial(9, true)?.rows.some(r => r.league === "PL")).toBe(false);
  fixtures.push(fixtures[2]);
  step();
  await m.poll(9);
  expect(m.status().trialError).toBe(true);
});
it("locks a match when the provider changes kickoff after a vote", async () => {
  const { m, fixtures, step } = rig();
  await m.poll(9);
  m.activate(9, m.status().version);
  const id = m
    .trial(1, false)!
    .rows.find(r => r.status === "open" && r.league === "PL")!.id;
  m.vote(1, m.status().version, id, "draw");
  fixtures[1].utcDate = time(1490);
  step();
  await m.poll(9);
  expect(m.trial(1, false)?.rows.find(x => x.id === id)).toMatchObject({
    provider: "REVIEW",
    prediction: "draw",
    status: "closed",
  });
  expect(() => m.vote(2, m.status().version, id, "draw")).toThrow();
});

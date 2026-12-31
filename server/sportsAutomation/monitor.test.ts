import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validatePair } from "./confirmation";
import { it, expect, vi, afterEach } from "vitest";
import { createScheduler } from "./scheduler";
import { memorySandbox } from "./automation";
import { createMonitor } from "./monitor";
import { example, time } from "./demo";
import { localTarget } from "./appSource";
import { buildMonitorRouter } from "./admin";
import type { TrpcContext } from "../_core/context";
import { interval } from "./worker";
import { type League } from "./footballData";

const closers: Array<() => void> = [];
afterEach(() => {
  for (const fn of closers.splice(0)) fn();
  vi.useRealTimers();
});
function setup(moved = false) {
  const { initial, fixtures, settings } = example();
  if (moved) {
    initial.matches[0].kickoff = time(-1540);
    initial.matches[0].deadline = time(-1570);
    initial.votes = initial.votes.filter(v => v.matchId !== 1);
  }
  const db = memorySandbox();
  const source = { snapshot: initial, rewarded: [] as number[] };
  let now = Date.parse(time());
  const read = vi.fn(async (l: League) =>
    fixtures.filter(f => f.competition.code === l)
  );
  const create = () =>
    createMonitor(
      db,
      async () => source,
      read,
      settings,
      () => now
    );
  const m = create();
  closers.push(() => {
    m.stop();
    db.close();
  });
  return {
    initial,
    fixtures,
    m,
    read,
    db,
    source,
    create,
    advance: () => {
      now += interval;
    },
  };
}

it("requires an opted-in development loopback test schema", () => {
  const env = {
    NODE_ENV: "development",
    SPORTS_SIM_LOCAL: "1",
    DATABASE_URL: "mysql://127.0.0.1:3333/ipenovel_test",
  } as NodeJS.ProcessEnv;
  expect(localTarget(env)).toBe(true);
  for (const delta of [
    { DEPLOYMENT_ENVIRONMENT: "production" },
    { NODE_ENV: "production" },
    { SPORTS_SIM_LOCAL: "0" },
    { DATABASE_URL: "mysql://remote/ipenovel_test" },
    { DATABASE_URL: "mysql://localhost/other" },
    { DATABASE_URL: "mysql://localhost/ipenovel_test?host=outside" },
  ])
    expect(localTarget({ ...env, ...delta })).toBe(false);
});
it("runs only after opt-in, skips overlapping ticks, recovers from errors and stops", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const run = vi
    .fn<() => Promise<void>>()
    .mockImplementationOnce(
      () =>
        new Promise<void>(r => {
          release = r;
        })
    )
    .mockRejectedValueOnce(Error("offline"))
    .mockResolvedValue(undefined);
  const failed = vi.fn();
  const s = createScheduler(run, failed);
  await vi.advanceTimersByTimeAsync(interval);
  expect(run).not.toHaveBeenCalled();
  s.start();
  s.start();
  await vi.advanceTimersByTimeAsync(2 * interval);
  expect(run).toHaveBeenCalledTimes(1);
  release();
  await vi.advanceTimersByTimeAsync(2 * interval);
  expect(failed).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledTimes(3);
  s.stop();
  await vi.advanceTimersByTimeAsync(interval);
  expect(run).toHaveBeenCalledTimes(3);
});
it("retains explicit opt-in across restart and cancels an unfinished run", async () => {
  vi.useFakeTimers();
  const { m, read, create } = setup();
  m.setEnabled(true, 0, 42);
  m.stop();
  const restarted = create();
  restarted.resume();
  await vi.advanceTimersByTimeAsync(interval);
  expect(read).toHaveBeenCalledTimes(6);
  expect(restarted.status().sample?.observing).toBe(6);
  restarted.setEnabled(false, restarted.status().version, 42);
  await vi.advanceTimersByTimeAsync(interval);
  expect(read).toHaveBeenCalledTimes(6);
  restarted.stop();
  const other = setup().m;
  other.setEnabled(true, 0, 1);
  const running = other.poll(null);
  other.setEnabled(false, other.status().version, 1);
  await expect(running).rejects.toThrow();
  expect(other.status().sample).toBeUndefined();
});
it("gates each endpoint for guests, authors and users and never accepts caller-supplied IDs or dates", async () => {
  const { m, read } = setup();
  const r = buildMonitorRouter(() => m);
  for (const role of ["user", "author", null, "admin"]) {
    const caller = r.createCaller({
      user: role ? { id: 42, role } : null,
      req: { headers: {} },
      res: {},
    } as unknown as TrpcContext);
    if (role !== "admin") {
      for (const op of [
        () => caller.status(),
        () => caller.emergencyStop(),
        () => caller.releaseStop({ version: 0 }),
        () => caller.poll(),
        () => caller.schedule({ enabled: true, version: 0 }),
        () =>
          caller.review({ key: "a".repeat(64), version: 0, choice: "accept" }),
      ]) {
        await expect(op()).rejects.toMatchObject({
          code: role ? "FORBIDDEN" : "UNAUTHORIZED",
        });
      }
    } else {
      expect((await caller.status())?.enabled).toBe(false);
      await expect(
        caller.review({
          key: "a".repeat(64),
          version: 0,
          choice: "accept",
          matchId: 1,
        } as never)
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(read).not.toHaveBeenCalled();
      await caller.poll();
      expect(read).toHaveBeenCalledTimes(6);
      await expect(caller.poll()).rejects.toMatchObject({ code: "CONFLICT" });
    }
  }
});
it("only applies a reviewed fixture to a copy and confirms twice without duplicate simulation", async () => {
  const { m, advance, initial, create } = setup(true);
  const before = structuredClone(initial);
  await m.poll(1);
  const s = m.status(),
    row = s.sample!.proposals[0];
  expect(row).toMatchObject({ matchId: 1, canAccept: true, votes: 0 });
  m.review(row.key, "accept", s.version, 1);
  expect(() => m.review(row.key, "accept", s.version, 1)).toThrow();
  advance();
  await m.poll(1);
  expect(m.status().sample).toMatchObject({
    observing: 1,
    confirmed: 5,
    winners: 5,
  });
  advance();
  await m.poll(1);
  expect(m.status().sample).toMatchObject({ confirmed: 6, winners: 5 });
  advance();
  const next = create();
  await next.poll(1);
  expect(next.status().sample).toMatchObject({ confirmed: 6, winners: 5 });
  expect(initial).toEqual(before);
  expect(JSON.stringify(next.status())).not.toMatch(
    /prediction|userId|signature|voteId/
  );
});
it("invalidates reviews on new votes, blocks stale or already rewarded matches", async () => {
  const { m, advance, initial, source } = setup(true);
  source.rewarded = [2];
  await m.poll(1);
  const s = m.status(),
    p = s.sample!.proposals[0];
  m.review(p.key, "accept", s.version, 1);
  initial.votes.push({
    id: 111,
    userId: 123,
    matchId: 1,
    status: "pending",
    prediction: "home_win",
  });
  advance();
  await m.poll(1);
  const next = m.status(),
    q = next.sample!.proposals[0];
  expect(q.canAccept).toBe(false);
  expect(q.choice).toBeUndefined();
  expect(() => m.review(q.key, "accept", next.version, 1)).toThrow();
  expect(next.sample?.confirmed).toBe(4);
  m.review(q.key, "defer", next.version, 1);
  expect(m.status().sample?.proposals[0].choice).toBe("defer");
  advance();
  expect(() => m.review(q.key, "accept", m.status().version, 1)).toThrow();
});
it("does not reuse observations after a partial outage or accept a stale score", async () => {
  const { m, read, advance, fixtures } = setup();
  const start = m.poll(1);
  await expect(m.poll(2)).rejects.toThrow();
  await start;
  read.mockRejectedValueOnce(Error("confidential transport details"));
  advance();
  await m.poll(1);
  expect(m.status().sample?.confirmed).toBe(5);
  expect(m.status().failed).toBe(true);
  expect(JSON.stringify(m.status())).not.toContain("confidential");
  advance();
  await m.poll(1);
  expect(m.status().sample?.confirmed).toBe(5);
  fixtures[0].score = { duration: "REGULAR", fullTime: { home: 0, away: 0 } };
  advance();
  await m.poll(1);
  expect(m.status().sample?.confirmed).toBe(5);
  advance();
  await m.poll(1);
  expect(m.status().sample?.confirmed).toBe(6);
  fixtures[0].score = { duration: "REGULAR", fullTime: { home: 4, away: 0 } };
  advance();
  await m.poll(1);
  expect(m.status().sample?.held).toBeGreaterThanOrEqual(1);
});

it("separates an unlinked game without kickoff confirmation from a manual time change", async () => {
  const { m, fixtures } = setup(true);
  fixtures[1].status = "SCHEDULED";
  await m.poll(1);
  expect(m.status().sample).toMatchObject({
    awaitingTime: 1,
    held: 1,
    observing: 5,
  });
});
it("does not reassign an accepted proposal after the provider changes the date again", async () => {
  const { m, fixtures, advance } = setup(true);
  await m.poll(1);
  const prior = m.status();
  m.review(prior.sample!.proposals[0].key, "accept", prior.version, 1);
  fixtures[0].utcDate = time(-170);
  advance();
  await m.poll(1);
  const now = m.status();
  expect(now.sample?.voided).toEqual([1]);
  expect(now.sample?.proposals[0].choice).toBeUndefined();
  expect(now.sample?.proposals[0].key).not.toBe(prior.sample!.proposals[0].key);
  expect(now.sample?.observing).toBe(0);
});

it("marks stale, partial and expired samples unreviewable in the UI response", async () => {
  const { m, advance, read } = setup(true);
  await m.poll(1);
  expect(m.status().reviewable).toBe(true);
  advance();
  expect(m.status().reviewable).toBe(false);
  read.mockRejectedValueOnce(Error("outage"));
  await m.poll(1);
  expect(m.status().reviewable).toBe(false);
});

it("keeps six confirmation pairs after reopening the isolated simulation file", async () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    "node:sqlite"
  ) as typeof import("node:sqlite");
  const dir = mkdtempSync(join(tmpdir(), "ipe-sport09-"));
  const path = join(dir, "review.sqlite");
  const { initial, fixtures, settings } = example();
  const before = structuredClone(initial);
  const start = Date.parse(time());
  let now = start;
  const open = () => new DatabaseSync(path);
  let db = open();
  const create = () =>
    createMonitor(
      db,
      async () => ({ snapshot: initial, rewarded: [] }),
      async league => fixtures.filter(f => f.competition.code === league),
      settings,
      () => now
    );
  const stored = () =>
    JSON.parse(
      String(db.prepare("SELECT body FROM sport_review WHERE id=1").get()!.body)
    );
  let monitor = create();
  try {
    await monitor.poll(1);
    now += interval;
    await monitor.poll(1);
    const receipts = stored().confirmed;
    expect(receipts).toHaveLength(6);
    for (const { proof, signature } of receipts) {
      expect(validatePair(proof.first, proof.second)).toBe(true);
      expect(proof.first).toEqual({ at: start, digest: signature });
      expect(proof.second.at).toBe(now);
    }
    monitor.stop();
    db.close();
    db = open();
    monitor = create();
    now += interval;
    await monitor.poll(1);
    expect(stored().confirmed).toEqual(receipts);
    expect(monitor.status().sample?.confirmed).toBe(6);
    const damaged = stored();
    damaged.confirmed[0].proof.second.at = start;
    delete damaged.confirmed[1].proof;
    db.prepare("UPDATE sport_review SET body=? WHERE id=1").run(
      JSON.stringify(damaged)
    );
    now += interval;
    await monitor.poll(1);
    expect(monitor.status().sample?.issues).toContainEqual(
      expect.objectContaining({ reason: "invalid-confirmation" })
    );
    expect(stored().confirmed).toEqual(damaged.confirmed);
    expect(initial).toEqual(before);
    expect(JSON.stringify(monitor.status())).not.toMatch(
      /signature|digest|userId|prediction/
    );
  } finally {
    monitor.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

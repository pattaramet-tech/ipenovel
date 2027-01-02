import { afterEach, expect, it, vi } from "vitest";
import { memorySandbox } from "./automation";
import { createMonitor } from "./monitor";
import { example, time } from "./demo";
import { interval } from "./worker";
import type { League } from "./footballData";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.useRealTimers();
});

function pair(hold?: Promise<void>) {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(time()));
  const db = memorySandbox();
  const { initial, fixtures, settings } = example();
  const read = vi.fn(async (league: League) => {
    if (hold) await hold;
    return fixtures.filter(f => f.competition.code === league);
  });
  const open = () =>
    createMonitor(
      db,
      async () => ({ snapshot: initial, rewarded: [] }),
      read,
      settings
    );
  const blue = open(),
    green = open();
  cleanup.push(() => {
    blue.stop();
    green.stop();
    db.close();
  });
  const roles = () => [
    blue.status().schedulerRole,
    green.status().schedulerRole,
  ];
  const watch = () => {
    blue.watchScheduler(() => true);
    green.watchScheduler(() => true);
  };
  return { blue, green, roles, watch, read, db };
}

it("converges after cross-slot toggles without rearming either peer manually", async () => {
  const { blue, green, watch, roles, read } = pair();
  watch();
  blue.setEnabled(true, 0, 2);
  await vi.advanceTimersByTimeAsync(1100);
  expect(roles()).toEqual(["active", "standby"]);
  expect(read).toHaveBeenCalledTimes(6);
  await expect(green.poll(null)).rejects.toThrow("Disabled");
  green.setEnabled(false, green.status().version, 2);
  await vi.advanceTimersByTimeAsync(1100);
  expect(roles()).toEqual(["off", "off"]);
  green.setEnabled(true, green.status().version, 2);
  await vi.advanceTimersByTimeAsync(1100);
  expect(roles()).toEqual(["standby", "active"]);
  expect(blue.ready() && green.ready()).toBe(true);
  await vi.advanceTimersByTimeAsync(interval);
  expect(read).toHaveBeenCalledTimes(12);
  blue.emergencyStop(2);
  await vi.advanceTimersByTimeAsync(interval);
  expect(read).toHaveBeenCalledTimes(12);
  expect(roles()).toEqual(["off", "off"]);
  blue.releaseStop(blue.status().version, 2);
  expect(green.status().enabled).toBe(false);
  green.setEnabled(true, green.status().version, 2);
  await vi.advanceTimersByTimeAsync(1100);
  expect(roles()).toEqual(["standby", "active"]);
  expect(read).toHaveBeenCalledTimes(18);
});

it("fences a suspended poll after lease expiry and preserves the original deadline", async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  const { blue, green, db, read } = pair(hold);
  blue.setEnabled(true, 0, 2);
  const run = blue.poll(null);
  const cutoff = blue.status().allowedAt;
  const old = db.prepare("SELECT term FROM sport_scheduler").get()!.term;
  // Blue's event loop is suspended. Green alone has a heartbeat.
  green.watchScheduler(() => true);
  await vi.advanceTimersByTimeAsync(9000);
  expect(green.status().schedulerRole).toBe("active");
  expect(db.prepare("SELECT term FROM sport_scheduler").get()!.term).not.toBe(
    old
  );
  expect(green.status()).toMatchObject({
    allowedAt: cutoff,
    failed: true,
    busy: false,
  });
  release();
  await expect(run).rejects.toThrow();
  expect(green.status().sample).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
  blue.stop();
  await vi.advanceTimersByTimeAsync(interval - 8999);
  expect(read).toHaveBeenCalledTimes(7);
  expect(
    green
      .status()
      .history.slice(0, 2)
      .map(h => h.kind)
  ).toEqual(["complete", "failed"]);
});

it("hands off after graceful exit and does not cancel a manual poll on takeover", async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  const { blue, green, watch, read } = pair(hold);
  watch();
  blue.setEnabled(true, 0, 2);
  const manual = green.poll(2);
  blue.beginDrain();
  blue.stop();
  await vi.advanceTimersByTimeAsync(1100);
  expect(green.status()).toMatchObject({ busy: true, schedulerRole: "active" });
  release();
  await manual;
  expect(read).toHaveBeenCalledTimes(6);
  expect(green.status().history[0].kind).toBe("complete");
});

it("rejects an outdated result even when disabled and re-enabled within one heartbeat", async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  const { blue, green, watch, read } = pair(hold);
  watch();
  blue.setEnabled(true, 0, 2);
  const run = blue.poll(null);
  green.setEnabled(false, green.status().version, 2);
  green.setEnabled(true, green.status().version, 2);
  const version = green.status().version;
  release();
  await expect(run).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(1001);
  expect(read).toHaveBeenCalledTimes(1);
  expect(green.status()).toMatchObject({
    version,
    busy: false,
    schedulerRole: "active",
  });
  expect(green.status().sample).toBeUndefined();
});

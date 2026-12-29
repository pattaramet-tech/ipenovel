import { it, expect, vi, afterEach } from "vitest";
import { createMonitor } from "./monitor";
import { memorySandbox } from "./automation";
import { example, time } from "./demo";
import { interval, type FetchSeason } from "./worker";

const closers: Array<() => void> = [];
afterEach(() => {
  for (const fn of closers.splice(0)) fn();
  vi.useRealTimers();
});
function setup() {
  const { initial, settings } = example();
  const db = memorySandbox();
  const sourceRead = vi.fn(async () => ({ snapshot: initial, rewarded: [] }));
  const readMock = vi.fn(
    async () =>
      new Promise<never[]>(r => {
        release = () => r([]);
      })
  );
  const read = readMock as unknown as FetchSeason;
  let release!: () => void;
  const now = Date.parse(time());
  const create = () => createMonitor(db, sourceRead, read, settings, () => now);
  const m = create();
  closers.push(() => {
    m.stop();
    db.close();
  });
  return { m, create, db, readMock, sourceRead, release: () => release() };
}

it("latches unconditionally mid-poll, survives restart and needs an explicit release", async () => {
  vi.useFakeTimers();
  const { m, create, readMock, sourceRead, release } = setup();
  m.setEnabled(true, 0, 1);
  const pending = m.poll(1);
  m.emergencyStop(9);
  const halted = m.status();
  expect(halted).toMatchObject({ halted: true, enabled: false });
  m.emergencyStop(9); // idempotent: no version, no extra edit
  expect(m.status().version).toBe(halted.version);
  release();
  await expect(pending).rejects.toThrow();
  expect(readMock).toHaveBeenCalledTimes(1);
  expect(sourceRead).not.toHaveBeenCalled();
  const next = create();
  expect(next.status().halted).toBe(true);
  next.resume();
  await expect(next.poll(1)).rejects.toThrow();
  expect(() => next.setEnabled(true, next.status().version, 1)).toThrow(
    "Halted"
  );
  expect(() => next.releaseStop(0, 1)).toThrow("Stale");
  await vi.advanceTimersByTimeAsync(3 * interval);
  expect(readMock).toHaveBeenCalledTimes(1);
  next.releaseStop(next.status().version, 1);
  expect(next.status()).toMatchObject({ halted: false, enabled: false });
  await vi.advanceTimersByTimeAsync(3 * interval);
  expect(readMock).toHaveBeenCalledTimes(1);
});

it("bounds the sandbox event stream to 500 rows and reports the latest 20", () => {
  const { m, db } = setup();
  for (let i = 0; i < 502; i++) m.setEnabled(false, m.status().version, 1);
  const row = db.prepare("SELECT COUNT(*) c FROM sport_events").get() as {
    c: number;
  };
  expect(row.c).toBe(500);
  const history = m.status().history;
  expect(history).toHaveLength(20);
  expect(history.every(e => e.kind === "disabled")).toBe(true);
});

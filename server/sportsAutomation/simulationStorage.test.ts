import { it, expect, vi, afterEach } from "vitest";
import { memorySandbox } from "./automation";
import { createMonitor } from "./monitor";
import { example, time } from "./demo";
import type { League } from "./footballData";

afterEach(() => vi.useRealTimers());
it("prevents resume, manual polls and stale commits after the volume proof is withdrawn", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(time()));
  const db = memorySandbox();
  const { initial, fixtures, settings } = example();
  let permitted = false;
  let unblock!: () => void;
  const hold = new Promise<void>(resolve => {
    unblock = resolve;
  });
  const read = vi.fn(async (l: League) => {
    await hold;
    return fixtures.filter(f => f.competition.code === l);
  });
  const m = createMonitor(
    db,
    async () => ({ snapshot: initial, rewarded: [] }),
    read,
    settings,
    Date.now,
    () => false,
    () => permitted
  );
  try {
    m.watchScheduler(() => true);
    expect(() => m.setEnabled(true, 0, 1)).toThrow(/Unverified/);
    await expect(m.poll(1)).rejects.toThrow(/Disabled/);
    expect(m.status().version).toBe(0);
    permitted = true;
    m.setEnabled(true, 0, 1);
    const run = m.poll(null);
    expect(read).toHaveBeenCalledOnce();
    permitted = false;
    expect(m.ready()).toBe(false);
    unblock();
    await expect(run).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10000);
    expect(m.status().sample).toBeUndefined();
    expect(read).toHaveBeenCalledOnce();
    expect(m.status().schedulerPermitted).toBe(false);
    expect(m.ready()).toBe(false);
    m.emergencyStop(1);
    expect(m.status()).toMatchObject({
      halted: true,
      enabled: false,
      busy: false,
    });
    expect(m.ready()).toBe(true);
  } finally {
    unblock();
    m.stop();
    db.close();
  }
});

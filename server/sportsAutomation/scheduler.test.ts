import { it, expect, describe, beforeEach, afterEach, vi } from "vitest";
import { createScheduler } from "./scheduler";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("createScheduler", () => {
  it("runs the first tick immediately on start(true)", async () => {
    const run = vi.fn(async () => {});
    const s = createScheduler(run);
    s.start(true);
    expect(run).not.toHaveBeenCalled();
    expect(s.running()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    s.stop();
  });

  it("ignores repeated start while armed (no double scheduling)", async () => {
    const run = vi.fn(async () => {});
    const s = createScheduler(run);
    s.start(true);
    s.start(true);
    s.start(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(run).toHaveBeenCalledTimes(2);
    s.stop();
  });

  it("cancels the pending first tick when stopped before it fires", async () => {
    const run = vi.fn(async () => {});
    const s = createScheduler(run);
    s.start(true);
    s.stop();
    expect(s.running()).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(run).not.toHaveBeenCalled();
    // A later start re-arms only the interval: no immediate tick, no residue.
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).not.toHaveBeenCalled();
    s.stop();
  });

  it("keeps subsequent runs at least 15 minutes apart", async () => {
    const run = vi.fn(async () => {});
    const s = createScheduler(run);
    s.start();
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    s.stop();
  });

  it("never overlaps or duplicates when restarted around an in-flight job", async () => {
    let finish!: () => void;
    const run = vi.fn(() => new Promise<void>(r => (finish = r)));
    const s = createScheduler(run);
    s.start(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);

    // Restart while run #1 is still in flight: the busy guard blocks the
    // restarted scheduler's immediate tick — no duplicate, no overlap.
    s.stop();
    expect(s.running()).toBe(false);
    s.start(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);

    // The restarted interval's first slot also falls inside the in-flight
    // job and is skipped the same way.
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);

    // Once the job settles, the live interval drives the next tick alone,
    // a full interval after the restart — never two invocations at once.
    finish();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(run).toHaveBeenCalledTimes(2);

    // The stopped timer stays dead after the run settles.
    s.stop();
    finish();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

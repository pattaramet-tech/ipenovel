import type { Server } from "node:http";
import type { Response, Request } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createShutdown, PendingProcedures } from "./shutdown";

function setup() {
  const pending = new PendingProcedures();
  let closed!: (error?: Error) => Promise<void>;
  const close = vi.fn(fn => { closed = fn; });
  const pool = vi.fn(async () => {});
  const ctl = createShutdown({ close } as unknown as Server, pool, pending);
  return { ...ctl, close, pool, pending, closed: (e?: Error) => closed(e) };
}

const exitCode = process.exitCode;
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("HTTP shutdown", () => {
  it("allows normal traffic and rejects pipelined requests after a signal", async () => {
    vi.useFakeTimers();
    const s = setup();
    const next = vi.fn();
    const res = { status: vi.fn().mockReturnThis(), end: vi.fn(), setHeader: vi.fn() };
    const request = () => s.gate({} as Request, res as unknown as Response, next);
    request();
    s.stop();
    request();
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.setHeader).toHaveBeenCalledWith("Connection", "close");
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.end).toHaveBeenCalledTimes(1);
    await s.closed();
  });

  it("waits for concurrent procedures even after the client disconnects", async () => {
    vi.useFakeTimers();
    const s = setup();
    let finish!: () => void;
    const work = s.pending.run(() => new Promise<void>(resolve => { finish = resolve; }));
    const failed = s.pending.run(async () => { throw Error("abort"); });
    s.stop();
    s.stop();
    expect(s.close).toHaveBeenCalledTimes(1);
    expect(s.pool).not.toHaveBeenCalled();
    const drained = s.closed();
    await expect(failed).rejects.toThrow("abort");
    expect(s.pool).not.toHaveBeenCalled();
    finish();
    await Promise.all([work, drained]);
    expect(s.pool).toHaveBeenCalledTimes(1);
  });

  it("reports a failed pool close without exposing driver errors", async () => {
    vi.useFakeTimers();
    const s = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    s.pool.mockRejectedValueOnce(Error("private"));
    s.stop();
    await s.closed();
    expect(process.exitCode).toBe(1);
    expect(log).toHaveBeenCalledWith("[shutdown] Could not complete shutdown");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });

  it("fails closed at the deadline without closing a busy pool early", () => {
    vi.useFakeTimers();
    const s = setup();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw Error("timeout"); });
    s.stop();
    vi.advanceTimersByTime(14999);
    expect(exit).not.toHaveBeenCalled();
    expect(() => vi.advanceTimersByTime(1)).toThrow("timeout");
    expect(exit).toHaveBeenCalledWith(1);
    expect(s.pool).not.toHaveBeenCalled();
  });

  it("cancels the drain timer and reports only resource counts before the exit limit", async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const s = setup();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw Error("exit limit"); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "getActiveResourcesInfo").mockReturnValue(["Timeout", "TCPServerWrap", "private-name"]);
    s.stop();
    vi.advanceTimersByTime(4_000);
    await s.closed();
    vi.advanceTimersByTime(17_999);
    expect(exit).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("[shutdown] Active resources after cleanup",
      { timers: 1, sockets: 0, listeners: 1, other: 1 });
    expect(() => vi.advanceTimersByTime(1)).toThrow("exit limit");
    expect(error).toHaveBeenCalledWith("[shutdown] Process still active after cleanup");
    expect(exit).toHaveBeenCalledWith(1);
  });
});

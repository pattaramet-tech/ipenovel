import { afterEach, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { once } from "node:events";
import {
  backgroundWork,
  createShutdown,
  PendingProcedures,
} from "../_core/shutdown";
import { registerHealthReadinessRoutes } from "../_core/healthReadiness";
import { memorySandbox } from "./automation";
import { createMonitor } from "./monitor";
import { example, time } from "./demo";
import {
  probeSimulationSource,
  openSimulationStore,
  probeWorkerState,
} from "./startupRecovery";
import { localSportsReady } from "./simulationRuntime";

const failure = () =>
  Object.assign(Error("private"), { code: "ER_LOCK_WAIT_TIMEOUT" });
const controller = () => new AbortController();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("only retries a wrapped transient failure and bounds the backoff", async () => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  const pause = vi.fn(async (_ms: number) => {});
  const read = vi.fn(async () => {
    throw Object.assign(Error("private query"), { cause: failure() });
  });
  await expect(
    probeSimulationSource(read, controller().signal, pause)
  ).rejects.toThrow("unavailable");
  expect(read).toHaveBeenCalledTimes(5);
  expect(pause.mock.calls.flat()).toEqual([500, 1000, 2000, 4000]);
  expect(JSON.stringify(log.mock.calls)).not.toContain("private");
});

it("recovers once without replaying a successful read", async () => {
  const read = vi.fn(async () => {}).mockRejectedValueOnce(failure());
  await probeSimulationSource(read, controller().signal, async () => {});
  expect(read).toHaveBeenCalledTimes(2);
});

it.each(["identity", "commit", "access"])(
  "does not retry %s failure",
  async reason => {
    const read = vi.fn(async (complete: () => void) => {
      if (reason === "identity") throw Error("Wrong simulation database");
      if (reason === "access")
        throw Object.assign(Error(), { code: "ER_ACCESS_DENIED_ERROR" });
      complete();
      throw Object.assign(Error(), { code: "PROTOCOL_CONNECTION_LOST" });
    });
    const pause = vi.fn(async () => {});
    await expect(
      probeSimulationSource(read, controller().signal, pause)
    ).rejects.toThrow();
    expect(pause).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  }
);

it("cancels a pending retry on shutdown", async () => {
  const ctl = controller();
  const read = vi.fn(async () => {
    throw failure();
  });
  await expect(
    probeSimulationSource(read, ctl.signal, async () => ctl.abort())
  ).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(1);
});

it("reports a missing required simulation without breaking liveness or intentional disable", async () => {
  const app = express();
  vi.stubEnv("SPORTS_SIM_STAGING", "1");
  let ready = localSportsReady;
  registerHealthReadinessRoutes(
    app,
    async () => {},
    300,
    () => undefined,
    () => undefined,
    () => ready()
  );
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("port");
    const get = (route: string) =>
      fetch("http://127.0.0.1:" + address.port + route);
    expect((await get("/healthz")).status).toBe(200);
    expect((await get("/readyz")).status).toBe(503);
    vi.stubEnv("SPORTS_SIM_STAGING", "0");
    expect((await get("/readyz")).status).toBe(200);
    ready = () => {
      throw Error("private");
    };
    const res = await get("/readyz");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "not_ready" });
  } finally {
    server.close();
  }
});

it("drains the scheduled poll after HTTP closes, without restarting the timer", async () => {
  vi.useFakeTimers();
  const db = memorySandbox();
  const { initial, fixtures, settings } = example();
  const hold = Promise.withResolvers<void>();
  const source = vi.fn(async () => {
    await hold.promise;
    return { snapshot: initial, rewarded: [] };
  });
  const m = createMonitor(
    db,
    source,
    async code => fixtures.filter(f => f.competition.code === code),
    settings,
    () => Date.parse(time())
  );
  let close!: () => Promise<void>;
  const server = {
    on: vi.fn(),
    close(fn: typeof close) {
      close = fn;
    },
  } as unknown as Server;
  const finish = vi.fn(async () => {
    expect(m.status().busy).toBe(false);
    expect(m.status().history[0].kind).toBe("complete");
  });
  const ctl = createShutdown(
    server,
    finish,
    new PendingProcedures(),
    m.beginDrain
  );
  try {
    expect(m.ready()).toBe(true);
    m.setEnabled(true, m.status().version, 1);
    m.resume();
    await vi.advanceTimersByTimeAsync(1);
    expect(source).toHaveBeenCalledTimes(1);
    expect(m.status().busy).toBe(true);
    ctl.stop();
    const drain = close();
    await vi.advanceTimersByTimeAsync(10);
    expect(finish).not.toHaveBeenCalled();
    expect(m.ready()).toBe(false);
    expect(() => m.setEnabled(true, m.status().version, 1)).toThrow("Stopped");
    await expect(m.poll(1)).rejects.toThrow("Stopped");
    m.resume();
    hold.resolve();
    await drain;
    expect(finish).toHaveBeenCalledOnce();
    expect(m.status().history[0].kind).toBe("complete");
    expect(m.status().busy).toBe(false);
    expect(source).toHaveBeenCalledTimes(1);
  } finally {
    hold.resolve();
    await backgroundWork.idle();
    m.stop();
    db.close();
  }
});

it("distinguishes a missing enabled timer from a persisted emergency stop", () => {
  vi.useFakeTimers();
  const db = memorySandbox();
  const { initial, settings } = example();
  const create = () =>
    createMonitor(
      db,
      async () => ({ snapshot: initial, rewarded: [] }),
      async () => [],
      settings
    );
  const first = create();
  const next = create();
  try {
    first.setEnabled(true, first.status().version, 1);
    first.stop();
    expect(next.ready()).toBe(false);
    next.resume();
    expect(next.ready()).toBe(true);
    next.emergencyStop(1);
    next.resume();
    expect(next.status()).toMatchObject({ halted: true, enabled: false });
    expect(next.ready()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    next.stop();
    first.stop();
    db.close();
  }
});

it("retries only explicitly busy SQLite initialization and cancels before another open", async () => {
  const busy = Object.assign(Error("private"), {
    code: "ERR_SQLITE_ERROR",
    errcode: 5,
  });
  const open = vi
    .fn(() => "ok")
    .mockImplementationOnce(() => {
      throw busy;
    });
  await expect(openSimulationStore(open, controller().signal)).resolves.toBe(
    "ok"
  );
  expect(open).toHaveBeenCalledTimes(2);
  const invalid = vi.fn(() => {
    throw Error("unsafe");
  });
  await expect(
    openSimulationStore(invalid, controller().signal)
  ).rejects.toThrow("unavailable");
  expect(invalid).toHaveBeenCalledTimes(1);
  const ctl = controller();
  const retry = vi.fn(() => {
    throw busy;
  });
  const pending = openSimulationStore(retry, ctl.signal);
  ctl.abort();
  await expect(pending).rejects.toThrow();
  expect(retry).toHaveBeenCalledTimes(1);
});

it("rechecks a short exclusive lock without accepting a stale ready state", async () => {
  const locked = () => {
    throw Object.assign(Error(), { code: "ERR_SQLITE_ERROR", errcode: 5 });
  };
  const recovered = vi.fn(() => true).mockImplementationOnce(locked);
  expect(await probeWorkerState(recovered)).toBe(true);
  expect(recovered).toHaveBeenCalledTimes(2);
  expect(
    await probeWorkerState(vi.fn(() => false).mockImplementationOnce(locked))
  ).toBe(false);
  const stuck = vi.fn(locked);
  expect(await probeWorkerState(stuck)).toBe(false);
  expect(stuck).toHaveBeenCalledTimes(3);
  const invalid = vi.fn(() => {
    throw Error("account");
  });
  expect(await probeWorkerState(invalid)).toBe(false);
  expect(invalid).toHaveBeenCalledTimes(1);
});

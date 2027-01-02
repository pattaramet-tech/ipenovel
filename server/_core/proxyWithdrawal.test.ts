import { afterEach, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { Request, Response } from "express";
import { databaseIdentityFingerprint } from "../../scripts/lib/databaseIdentity.mjs";
import { stagingProxyWithdrawalEnabled } from "../sportsAutomation/simulationRuntime";
import { backgroundWork, createShutdown, PendingProcedures } from "./shutdown";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("requires explicit opt-in, a verified staging simulation and no live writes", () => {
  const url = "mysql://localhost/isolated_example";
  const env = {
    NODE_ENV: "production",
    DEPLOYMENT_ENVIRONMENT: "production-staging",
    SPORTS_SIM_STAGING: "1",
    STAGING_PROXY_WITHDRAWAL_ENABLED: "1",
    DATABASE_URL: url,
    PRODUCTION_DB_FINGERPRINT: "a".repeat(64),
    PRODUCTION_STAGING_DB_FINGERPRINT: databaseIdentityFingerprint(url),
  };
  expect(stagingProxyWithdrawalEnabled(env)).toBe(true);
  for (const override of [
    { STAGING_PROXY_WITHDRAWAL_ENABLED: undefined },
    { STAGING_PROXY_WITHDRAWAL_ENABLED: "true" },
    { DEPLOYMENT_ENVIRONMENT: "production" },
    { DEPLOYMENT_ENVIRONMENT: "preview" },
    { SPORTS_SIM_STAGING: "0" },
    { SPORTS_AUTO_ENABLED: "1" },
    { SPORTS_AUTO_SETTLE_ENABLED: "1" },
    { SPORTS_SIM_LOCAL: "1" },
    { NODE_ENV: "test" },
    { SPORTS_AUTO_POINTS_ENABLED: "1" },
    { SPORTS_AUTO_COUPONS_ENABLED: "1" },
    { PRODUCTION_DB_FINGERPRINT: env.PRODUCTION_STAGING_DB_FINGERPRINT },
    { DATABASE_URL: url + "-different" },
  ]) expect(stagingProxyWithdrawalEnabled({ ...env, ...override })).toBe(false);
});

function setup() {
  vi.useFakeTimers();
  const pending = new PendingProcedures();
  let onClose!: () => Promise<void>;
  const close = vi.fn(fn => { onClose = fn; });
  const closeIdleConnections = vi.fn();
  const pool = vi.fn(async () => {});
  const stopScheduling = vi.fn();
  const ctl = createShutdown({ on: vi.fn(), close, closeIdleConnections } as unknown as Server, pool, pending, stopScheduling, true);
  function request(path: string) {
    const next = vi.fn();
    const res = {
      status: vi.fn().mockReturnThis(), json: vi.fn(),
      setHeader: vi.fn(), end: vi.fn(), once: vi.fn(),
    };
    ctl.gate({ path } as Request, res as unknown as Response, next);
    return { res, next };
  }
  return { ctl, close, closeIdleConnections, pool, pending, stopScheduling, request, finish: () => onClose() };
}

it("withdraws once, refuses readiness, and serves remaining routed requests exactly once", async () => {
  const s = setup();
  expect(s.request("/readyz").next).toHaveBeenCalledOnce();
  s.ctl.stop();
  await vi.advanceTimersByTimeAsync(1500);
  s.ctl.stop();
  expect(s.stopScheduling).toHaveBeenCalledOnce();
  for (const route of ["/readyz", "/READYZ/"]) {
    const { res, next } = s.request(route);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ status: "not_ready" });
    expect(res.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
  }
  await vi.advanceTimersByTimeAsync(1499);
  for (const route of ["/healthz", "/api/trpc/auth.me"]) {
    const { res, next } = s.request(route);
    expect(next).toHaveBeenCalledOnce();
    expect(res.setHeader).toHaveBeenCalledWith("Connection", "close");
  }
  expect(s.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(s.close).toHaveBeenCalledOnce();
  expect(s.request("/healthz").res.status).toHaveBeenCalledWith(503);
  await s.finish();
  expect(s.pool).toHaveBeenCalledOnce();
});

it("keeps the pool open for a disconnected procedure and a worker across both phases", async () => {
  const s = setup();
  const procedure = Promise.withResolvers<void>();
  const worker = Promise.withResolvers<void>();
  const work = backgroundWork.run(() => worker.promise);
  try {
    s.ctl.stop();
    const op = s.pending.run(() => procedure.promise);
    await vi.advanceTimersByTimeAsync(3000);
    const done = s.finish();
    expect(s.pool).not.toHaveBeenCalled();
    procedure.resolve();
    await op;
    await vi.advanceTimersByTimeAsync(100);
    expect(s.pool).not.toHaveBeenCalled();
    worker.resolve();
    await Promise.all([done, work]);
    expect(s.pool).toHaveBeenCalledOnce();
  } finally {
    procedure.resolve();
    worker.resolve();
    await work;
  }
});

it("preserves the full drain budget after withdrawal without closing a busy pool", () => {
  const s = setup();
  const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw Error("timeout"); });
  s.ctl.stop();
  vi.advanceTimersByTime(17999);
  expect(exit).not.toHaveBeenCalled();
  expect(() => vi.advanceTimersByTime(1)).toThrow("timeout");
  expect(exit).toHaveBeenCalledWith(1);
  expect(s.pool).not.toHaveBeenCalled();
});

it("only reaps idle sockets after a pre-signal response finishes during close", async () => {
  const s = setup();
  const slow = s.request("/read");
  const fast = s.request("/healthz");
  fast.res.once.mock.calls[0][1]();
  s.ctl.stop();
  await vi.advanceTimersByTimeAsync(3000);
  expect(s.closeIdleConnections).not.toHaveBeenCalled();
  expect(slow.res.once.mock.calls[0][0]).toBe("finish");
  slow.res.once.mock.calls[0][1]();
  await vi.advanceTimersByTimeAsync(1);
  expect(s.closeIdleConnections).toHaveBeenCalledOnce();
  await s.finish();
});

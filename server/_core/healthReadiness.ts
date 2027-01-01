/**
 * Coolify-facing liveness/readiness endpoints. Deliberately unauthenticated
 * (Coolify's health checker has no credentials) and deliberately minimal -
 * neither response body may leak environment, host, database name, or
 * error detail. /readyz may expose only a validated Git deployment revision
 * from SOURCE_COMMIT so the Preview regression gate can prove it is testing
 * the container that Coolify just deployed. See registerHealthReadinessRoutes's call site in
 * index.ts for why these must be mounted before the canonical-domain
 * redirect, body parsers, OAuth routes, tRPC, and the SPA static fallback.
 */
import type { Express, Request, Response } from "express";
import type { Pool as CallbackMySql2Pool, PoolConnection, QueryError } from "mysql2";
import { getDb } from "../db";
import { safeErrorSummary } from "../../scripts/lib/safeErrorSummary.mjs";

// Bounds only the SELECT 1 query itself, once pool.getConnection() has
// already handed pingDatabase() a connection - see pingDatabase()'s
// docstring. It does *not* bound how long getConnection() may take to
// acquire that connection in the first place; that phase has no timeout of
// its own here and is only bounded indirectly, at the HTTP layer, by
// registerHealthReadinessRoutes's own READYZ_PING_TIMEOUT_MS race below.
export const DB_PING_TIMEOUT_MS = 2500;

/**
 * Real readiness ping: a live read-only query, not just "did the client
 * construct" - run on a connection this function fully owns and cleans up
 * itself. Two phases, two different timeout stories:
 *
 *   1. `pool.getConnection()` acquires a connection from the pool. **This
 *      phase has no timeout of its own in this function** - if the pool is
 *      exhausted or every connection is stuck establishing against an
 *      unreachable host, this can hang indefinitely on its own. It is only
 *      bounded indirectly: registerHealthReadinessRoutes races the whole
 *      `pingDatabase()` call (both phases) against `READYZ_PING_TIMEOUT_MS`
 *      so the HTTP *response* still arrives within 3s, without cancelling
 *      this still-pending acquisition, and its existing `inFlightPing`
 *      dedup means later `/readyz` requests reuse this same in-flight call
 *      rather than starting a second `getConnection()`.
 *   2. Once a connection is acquired, `connection.query()` runs `SELECT 1`
 *      bounded by mysql2's own `timeout: DB_PING_TIMEOUT_MS` option below
 *      (2.5s) - only *this* phase is guaranteed to settle on its own.
 *
 * This deliberately bypasses Drizzle's `db.execute(sql\`...\`)` (no
 * per-query timeout parameter) and goes through Drizzle's own documented
 * `$client` field (see MySql2Database & { $client } in
 * drizzle-orm/mysql2/driver.d.ts) to reach the underlying mysql2 driver
 * instance directly - `drizzle(DATABASE_URL)` always constructs this via
 * mysql2's own `createPool()` (see drizzle-orm/mysql2/driver.js), so
 * `$client` is a real, callback-style mysql2 `Pool`, confirmed against the
 * mysql2@3.22.5 / drizzle-orm@0.44.7 versions this repo has installed.
 *
 * mysql2's per-query `timeout` option (every operation accepts one) is an
 * inactivity timeout enforced by the client itself, not the MySQL
 * protocol - but per mysql2's own source
 * (mysql2/lib/commands/query.js's `_handleTimeoutError`), firing it only
 * clears mysql2's own internal timer and invokes the callback with a
 * `PROTOCOL_SEQUENCE_TIMEOUT` error; it does *not* destroy the connection
 * or remove it from the pool. Calling `Pool#query()` directly and trusting
 * the timeout alone would let a connection whose server-side query may
 * still be running go straight back into the pool and be handed to the
 * next caller.
 *
 * So this function acquires its own dedicated `PoolConnection` via
 * `pool.getConnection()` (public API - mysql2/typings/mysql/lib/Pool.d.ts)
 * and owns its entire lifecycle by hand:
 *   - success -> `connection.release()` (return it to the pool - safe,
 *     since the query actually completed)
 *   - timeout, any other query/network error, or a synchronous throw from
 *     `connection.query()` -> `connection.destroy()` (public API -
 *     mysql2/typings/mysql/lib/Connection.d.ts, and confirmed against
 *     mysql2/lib/pool_connection.js's runtime `destroy()` to actually
 *     remove the connection from the pool's tracking, not just close the
 *     socket) - never released, so a connection whose state is unknown
 *     (query still in flight server-side, response arrived but not read,
 *     etc.) can never be handed to a later caller.
 *   - `getConnection()` itself failing -> reject directly; there is no
 *     connection to query, release, or destroy.
 * A single `settled` guard makes resolve/reject and the release-or-destroy
 * choice happen exactly once, so a callback that fires twice or arrives
 * late after the timeout already settled this promise can never run
 * cleanup twice or both release *and* destroy the same connection.
 */
export async function pingDatabase(): Promise<void> {
  const db = await getDb();
  if (!db) {
    throw new Error("[readyz] database connection is not available");
  }
  const pool = (db as any).$client as CallbackMySql2Pool;

  const connection = await new Promise<PoolConnection>((resolve, reject) => {
    pool.getConnection((err, conn) => {
      if (err) reject(err);
      else resolve(conn);
    });
  });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    function settleOnce(outcome: () => void, destroyConnection: boolean): void {
      if (settled) return;
      settled = true;
      // Success releases the connection back to the pool; every other
      // outcome destroys it rather than risk returning a connection whose
      // state is no longer known-good.
      if (destroyConnection) connection.destroy();
      else connection.release();
      outcome();
    }

    try {
      connection.query({ sql: "SELECT 1", timeout: DB_PING_TIMEOUT_MS }, (err: QueryError | null) => {
        if (err) settleOnce(() => reject(err), true);
        else settleOnce(resolve, false);
      });
    } catch (err) {
      // A synchronous throw from connection.query() itself, rather than an
      // async callback error - the connection's state is equally unknown.
      settleOnce(() => reject(err), true);
    }
  });
}

export type DatabasePing = () => Promise<void>;
export type RevisionProvider = () => string | undefined;
export type EnvironmentProvider = () => string | undefined;

const GIT_REVISION_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const DEPLOYMENT_ENVIRONMENTS = new Set([
  "preview",
  "production-staging",
  "production",
]);

export function normalizeDeploymentRevision(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const revision = value.trim();
  if (!GIT_REVISION_PATTERN.test(revision)) return undefined;
  return revision.toLowerCase();
}

export function getDeploymentRevision(): string | undefined {
  return normalizeDeploymentRevision(process.env.SOURCE_COMMIT);
}

export function normalizeDeploymentEnvironment(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const environment = value.trim().toLowerCase();
  return DEPLOYMENT_ENVIRONMENTS.has(environment) ? environment : undefined;
}

export function getDeploymentEnvironment(): string | undefined {
  return normalizeDeploymentEnvironment(process.env.DEPLOYMENT_ENVIRONMENT);
}

// Bounds how long a single /readyz request waits before answering -
// including any time still spent waiting for pool.getConnection() to
// acquire a connection, which has no timeout of its own (see
// pingDatabase()'s docstring). Without this, a stuck connection, an
// exhausted pool, or a network partition means the request (and every one
// of Coolify's re-probes piling up behind it) hangs indefinitely instead
// of failing fast. Exported only so the test file can inject a much
// smaller value - production always uses this default.
export const READYZ_PING_TIMEOUT_MS = 3000;

const READYZ_TIMED_OUT = Symbol("readyz-ping-timed-out");

/**
 * Registers GET /healthz (process-only liveness, never touches the
 * database) and GET /readyz. `ping` and `timeoutMs` are both injectable so
 * unit tests can exercise success, failure, and timeout paths
 * deterministically and without a real database connection; production
 * callers should omit both and get the real `pingDatabase`, raced against
 * `READYZ_PING_TIMEOUT_MS` below. That race bounds the HTTP *response*
 * time - including any time still spent acquiring a database connection -
 * not `pingDatabase()` itself, which keeps running in the background past
 * that point and is reused (not restarted) by the next `/readyz` request
 * via `inFlightPing` below.
 *
 * The in-flight ping promise and the log-throttle timestamp both live in
 * this function's own closure (not module scope) so that two separate
 * calls to registerHealthReadinessRoutes - e.g. two independent test app
 * instances in the same process - never share state with each other.
 */
export function registerHealthReadinessRoutes(
  app: Express,
  ping: DatabasePing = pingDatabase,
  timeoutMs: number = READYZ_PING_TIMEOUT_MS,
  revisionProvider: RevisionProvider = getDeploymentRevision,
  environmentProvider: EnvironmentProvider = getDeploymentEnvironment,
  workerReady: () => boolean | Promise<boolean> = () => true
): void {
  app.get("/healthz", (_req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    res.status(200).json({ status: "ok" });
  });

  // Coolify polls /readyz frequently; on a real outage every poll would
  // otherwise log at warning level. One line per minute is enough to see
  // the outage in logs without flooding them.
  const READY_FAILURE_LOG_INTERVAL_MS = 60_000;
  let lastReadyFailureLoggedAt = 0;

  function logReadyFailureThrottled(error: unknown): void {
    const now = Date.now();
    if (now - lastReadyFailureLoggedAt < READY_FAILURE_LOG_INTERVAL_MS) return;
    lastReadyFailureLoggedAt = now;
    console.warn(`[readyz] database not ready: ${safeErrorSummary(error)}`);
  }

  // The single outstanding database ping, shared across every
  // concurrently-arriving /readyz request - never more than one real ping
  // runs at a time. Cleared only once the underlying ping itself resolves
  // or rejects, independent of any individual request's own timeout, so a
  // request that times out waiting on it does *not* cause a second ping to
  // be started while the first is still outstanding.
  let inFlightPing: Promise<void> | null = null;

  function getOrStartPing(): Promise<void> {
    if (!inFlightPing) {
      // Wrapping in Promise.resolve().then(...) also converts a
      // synchronous throw from ping() into an ordinary rejection, so every
      // failure mode (reject, throw, hang) is handled identically below.
      inFlightPing = Promise.resolve()
        .then(() => ping())
        .finally(() => {
          inFlightPing = null;
        });
    }
    return inFlightPing;
  }

  app.get("/readyz", async (_req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");

    const pingPromise = getOrStartPing();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<typeof READYZ_TIMED_OUT>((resolve) => {
      timeoutHandle = setTimeout(() => resolve(READYZ_TIMED_OUT), timeoutMs);
    });

    try {
      // Worker checks share the same request deadline as the database.
      const checks = pingPromise.then(async () => {
        try { return await workerReady(); } catch { return false; }
      });
      const outcome = await Promise.race([checks, timeoutPromise]);
      if (outcome === READYZ_TIMED_OUT) {
        logReadyFailureThrottled(new Error("[readyz] database ping timed out"));
        res.status(503).json({ status: "not_ready" });
        return;
      }
      if (!outcome) {
        res.status(503).json({ status: "not_ready" });
        return;
      }
      const revision = normalizeDeploymentRevision(revisionProvider());
      const environment = normalizeDeploymentEnvironment(environmentProvider());
      res.status(200).json({
        status: "ready",
        ...(revision ? { revision } : {}),
        ...(environment ? { environment } : {}),
      });
    } catch (error) {
      logReadyFailureThrottled(error);
      res.status(503).json({ status: "not_ready" });
    } finally {
      // Always clear the per-request timer, whichever side of the race
      // won - otherwise a fast ping leaves a dangling timeoutMs timer.
      clearTimeout(timeoutHandle);
    }
  });
}

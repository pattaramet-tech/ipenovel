import { describe, it, expect, beforeAll, afterAll } from "vitest";
import path from "node:path";
import mysql from "mysql2/promise";
import { buildTestDbConnectionOptions, parseTestDbTransportMode } from "../test-helpers/testDbConnectionOptions";
import { EXPECTED_TEST_DATABASE_NAME, redactDatabaseUrl } from "../test-helpers/testDatabaseGuard";
import { closeMysqlConnectionSafely } from "../test-helpers/closeMysqlConnectionSafely";
import { readMigrationJournal } from "../test-helpers/migrateTestDbWithLogging";
import { resetToMigrationCutoff } from "../test-helpers/resetToMigrationCutoff";
import {
  bootServerUntilListening,
  createArtifactLab,
  DECOY_RAW_MARKER,
  type Deployment,
  findFreePort,
} from "./artifactContract.fixture";

/**
 * Tests 1 and 2 - the built executable, started exactly the way the hosting
 * platform started it during the incident (`node dist/index.js`, bypassing
 * package.json), must migrate a database that is stuck at migration 0023 up
 * to head and verify the schema BEFORE it opens a port.
 *
 * IPE-135-R34A (F03): the executable is a GENERIC artifact this file builds
 * itself through the real scripts/build-server.mjs, laid out like a deployed
 * application with the real migrations (drizzle/) and - on purpose - a decoy
 * scripts/migrate.mjs that would claim success without migrating anything.
 * The tests used to boot whatever was in the developer's dist/ (and were
 * skipped without a generic build there); they now always run against a known
 * artifact, and the decoy proves the migrations really came from the runner
 * built with the executable.
 *
 * Database safety: this file only ever uses TEST_DATABASE_URL, which
 * buildTestDbConnectionOptions gates on the database name being exactly
 * "ipenovel_test" (plus TLS 1.2+ with rejectUnauthorized). Before anything
 * destructive runs, a live `SELECT DATABASE()` re-confirms the same name.
 * The disposable URL is passed to the child as DATABASE_URL because that is
 * the variable the server reads - it is never sourced from the ambient
 * DATABASE_URL, which the child never inherits (its environment is a whitelist).
 */

const migrationsFolder = path.join(path.resolve(__dirname, "..", ".."), "drizzle");

/** Production's confirmed high-water mark: migration 0023. */
const MIGRATION_0023_WHEN = 1783506394802;
const MIGRATION_0023_TAG = "0023_add_episode_sale_mode";

const REQUIRED_TABLES = [
  "dailyCheckins",
  "dailyCheckinCampaigns",
  "dailyCheckinCouponTemplates",
  "dailyCheckinRewardRules",
  "dailyCheckinRewardGrants",
];

const hasTestDb = Boolean(process.env.TEST_DATABASE_URL);

const lab = createArtifactLab({ kinds: ["generic"] });
let deployment: Deployment;

beforeAll(() => {
  deployment = lab.deploy("generic", { server: "generic", drizzle: true, rawScript: "decoy" });
}, 60_000);

afterAll(() => {
  lab.cleanup();
});

async function connect(): Promise<mysql.Connection> {
  return mysql.createConnection(
    buildTestDbConnectionOptions(process.env.TEST_DATABASE_URL, parseTestDbTransportMode(process.env.TEST_DATABASE_TRANSPORT))
  );
}

async function assertLiveTestDatabase(conn: mysql.Connection): Promise<void> {
  const [rows]: any = await conn.query("SELECT DATABASE() AS name");
  expect(rows?.[0]?.name).toBe(EXPECTED_TEST_DATABASE_NAME);
}

async function tableExists(conn: mysql.Connection, table: string): Promise<boolean> {
  const [rows]: any = await conn.query(
    `SELECT COUNT(*) AS cnt FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?`,
    [table]
  );
  return Number(rows[0].cnt) > 0;
}

async function columnExists(conn: mysql.Connection, table: string, column: string): Promise<boolean> {
  const [rows]: any = await conn.query(
    `SELECT COUNT(*) AS cnt FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
    [table, column]
  );
  return Number(rows[0].cnt) > 0;
}

async function latestRecordedMigration(conn: mysql.Connection): Promise<number | null> {
  const [rows]: any = await conn.query(
    "SELECT created_at AS createdAt FROM `__drizzle_migrations` ORDER BY created_at DESC LIMIT 1"
  );
  return rows[0] ? Number(rows[0].createdAt) : null;
}

/**
 * Establishes the confirmed production state exactly, via
 * resetToMigrationCutoff(): history AND physical schema both genuinely stop
 * at 0023 - nothing from any later migration exists yet, proven rather than
 * assumed. Was previously a selective DELETE FROM __drizzle_migrations +
 * DROP of only REQUIRED_TABLES/coupons.maxDiscountAmount, applied on top of
 * whatever state the shared test database happened to already be in
 * (typically fully migrated through today's newest migration by every other
 * integration test file's own cleanup) - safe only as long as every
 * migration past 0023 happened to be guarded; once 0033/0034 (plain,
 * unguarded CREATE TABLE) existed, rewinding the journal to 0023 while their
 * tables remained physically present made the built server's own startup
 * migration run hit ER_TABLE_EXISTS_ERROR the moment it reached them.
 */
async function rewindToMigration0023(conn: mysql.Connection): Promise<void> {
  await assertLiveTestDatabase(conn);
  await resetToMigrationCutoff(conn, process.env.TEST_DATABASE_URL, migrationsFolder, MIGRATION_0023_TAG);
}

/** Redacts the live TEST_DATABASE_URL value out of captured child-process output before it's ever shown in a test failure message - never the raw output, but never silently hidden either. */
function sanitizeChildOutput(output: string): string {
  const rawUrl = process.env.TEST_DATABASE_URL;
  if (!rawUrl) return output;
  return output.split(rawUrl).join(redactDatabaseUrl(rawUrl));
}

interface ServerRun {
  output: string;
  started: boolean;
  exitCode: number | null;
}

/**
 * Starts the built executable against the disposable database, waits for it
 * to either announce it is listening or exit, terminates it, and only
 * resolves once the OS process has actually closed (see
 * bootServerUntilListening - resolving on anything earlier would let the next
 * test race the release of the migration advisory lock
 * GET_LOCK('ipenovel_schema_migrations', ...) held on the child's own
 * database connection).
 */
function startBuiltServer(timeoutMs = 180000): Promise<ServerRun> {
  return findFreePort().then((port) =>
    bootServerUntilListening(deployment, { DATABASE_URL: process.env.TEST_DATABASE_URL }, { port, timeoutMs })
  );
}

/**
 * Polls IS_FREE_LOCK for the migration advisory lock until it reports free,
 * rather than assuming the child process having closed is instantaneously
 * sufficient. Bounded by attempts, not a blind sleep - fails loudly with the
 * exact last-seen state if the lock is never actually released, rather than
 * silently proceeding into a test that would then race it.
 */
async function waitForMigrationLockReleased(conn: mysql.Connection, maxAttempts = 100): Promise<void> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const [rows]: any = await conn.query("SELECT IS_FREE_LOCK('ipenovel_schema_migrations') AS free");
    if (Number(rows[0]?.free) === 1) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(
    `Migration advisory lock "ipenovel_schema_migrations" was still held after ${maxAttempts} polls - ` +
      "a prior startBuiltServer() child process may not have released it."
  );
}

describe.skipIf(!hasTestDb).sequential("Tests 1 & 2 - `node dist/index.js` migrates a 0023 database before listening", () => {
    it("Test 1: applies 0024-0029, creates the daily check-in schema, and only then starts the server", async () => {
      const conn = await connect();
      try {
        await rewindToMigration0023(conn);

        // Precondition: the exact confirmed production state.
        expect(await latestRecordedMigration(conn)).toBe(MIGRATION_0023_WHEN);
        expect(await tableExists(conn, "dailyCheckins")).toBe(false);
        expect(await columnExists(conn, "coupons", "maxDiscountAmount")).toBe(false);

        const run = await startBuiltServer();
        // Belt-and-suspenders on top of startBuiltServer already awaiting
        // the child's real 'close' event: explicitly confirm the migration
        // advisory lock the child's own DB connection held is free before
        // this test's own connection (or the next test) touches it.
        await waitForMigrationLockReleased(conn);

        // Never hide the child's own output on failure - if the server
        // didn't start, the sanitized (connection-string-redacted) captured
        // stdout/stderr is the only way to tell why from CI.
        expect(
          run.started,
          `built server did not report "Server running" within timeout (exit code ${run.exitCode}). Captured output:\n${sanitizeChildOutput(run.output)}`
        ).toBe(true);
        // Migration output must precede the listening announcement.
        const migrateIndex = run.output.indexOf("[startup] Running database migrations");
        const doneIndex = run.output.indexOf("[migrate] Done - schema is up to date");
        const runningIndex = run.output.indexOf("Server running");
        expect(migrateIndex).toBeGreaterThan(-1);
        expect(doneIndex).toBeGreaterThan(migrateIndex);
        expect(runningIndex).toBeGreaterThan(doneIndex);

        // The migrations came from the runner built with the executable -
        // the decoy scripts/migrate.mjs next to it never ran.
        expect(run.output, sanitizeChildOutput(run.output)).not.toContain(DECOY_RAW_MARKER);

        // Every pending migration ran, in journal order, up to head.
        const journal = readMigrationJournal(migrationsFolder);
        const head = Math.max(...journal.map((entry) => entry.when));
        expect(await latestRecordedMigration(conn)).toBe(head);

        // The schema the application actually queries now exists.
        for (const table of REQUIRED_TABLES) {
          expect(await tableExists(conn, table)).toBe(true);
        }
        expect(await columnExists(conn, "coupons", "maxDiscountAmount")).toBe(true);
      } finally {
        await closeMysqlConnectionSafely(conn);
      }
    }, 240000);

    it("Test 2: a second start against the now-migrated database is a clean idempotent no-op", async () => {
      const conn = await connect();
      try {
        await assertLiveTestDatabase(conn);
        const before = await latestRecordedMigration(conn);

        const run = await startBuiltServer();
        await waitForMigrationLockReleased(conn);

        // Never hide the child's own output on failure - see Test 1's
        // identical rationale. Assertions run against the already-sanitized
        // string (not the raw run.output) so a failure diff can never echo
        // an unredacted connection string either.
        const sanitizedOutput = sanitizeChildOutput(run.output);
        const failureContext = `Captured output:\n${sanitizedOutput}`;
        expect(run.started, `built server did not report "Server running" within timeout (exit code ${run.exitCode}). ${failureContext}`).toBe(
          true
        );
        expect(sanitizedOutput, failureContext).toContain("[migrate] Done - schema is up to date");
        // No duplicate-object failures of any kind.
        expect(sanitizedOutput, failureContext).not.toMatch(/already exists/i);
        expect(sanitizedOutput, failureContext).not.toMatch(/Duplicate (column|key|entry)/i);
        expect(sanitizedOutput, failureContext).not.toContain("[migrate] Migration failed");
        expect(sanitizedOutput, failureContext).not.toContain("[startup] FATAL");

        // History unchanged - nothing was re-applied.
        expect(await latestRecordedMigration(conn)).toBe(before);
        for (const table of REQUIRED_TABLES) {
          expect(await tableExists(conn, table)).toBe(true);
        }
      } finally {
        await closeMysqlConnectionSafely(conn);
      }
    }, 240000);
  }
);

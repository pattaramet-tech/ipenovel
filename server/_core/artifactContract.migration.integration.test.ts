import { afterAll, beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { databaseIdentityFingerprint } from "../../scripts/lib/databaseIdentity.mjs";
import { PREVIEW_EXPECTED_DATABASE } from "../../scripts/lib/previewIdentity.mjs";
import { readMigrationJournal } from "../test-helpers/migrateTestDbWithLogging";
import { closeMysqlConnectionSafely } from "../test-helpers/closeMysqlConnectionSafely";
import { assertSafeTestDatabaseUrl, looksLikeProductionDatabase, parseDatabaseUrl, redactDatabaseUrl } from "../test-helpers/testDatabaseGuard";
import {
  bootServer,
  bootServerUntilListening,
  type ChildEnv,
  createArtifactLab,
  DECOY_RAW_MARKER,
  type Deployment,
  findFreePort,
  reachedMigrationLock,
  runBundledRunner,
  runNode,
  runSourceRunner,
  triedToConnect,
} from "./artifactContract.fixture";

/**
 * IPE-135-R34A — F01 against REALLY BUILT artifacts and REAL MySQL: the
 * migration artifact itself, on the two disposable databases of PR #135.
 *
 * server/_core/artifactContract.subprocess.test.ts proves every refusal with
 * an address nothing listens on. This file proves the other half - what an
 * artifact does when a database actually answers - and that the refusals hold
 * there too: a contracted server that reaches its database still never
 * migrates without the runner built with it, never falls back to
 * scripts/migrate.mjs (a decoy sits there and must never run), and the valid
 * artifact migrates an EMPTY preview database before the server listens.
 *
 * Databases (disposable, never production):
 *   PREVIEW_TEST_DATABASE_URL  must name exactly ipenovel_preview_pr135.
 *                              DROPPED TO AN EMPTY SCHEMA by this file.
 *   RESTRICTED_PREVIEW_TEST_DATABASE_URL  fresh loopback-only preview schema
 *                              for the denied-trigger case. Never reset.
 *   TEST_DATABASE_URL          the integration project's ipenovel_test.
 *
 * Both are gated twice before anything destructive: on the connection string
 * (exact database name) and on a live "SELECT DATABASE()" of the very
 * connection the statements run on. A PREVIEW_TEST_DATABASE_URL that names
 * any other database fails this file loudly; the file is skipped only when
 * the variable is absent - unless IPE_REQUIRE_PREVIEW_TEST_DB=1 (the CI step
 * that provisions the database), which makes "absent" a failure too.
 */

const migrationsFolderOf = (deployment: Deployment) => path.join(deployment.root, "drizzle");

const previewUrl = process.env.PREVIEW_TEST_DATABASE_URL?.trim() || undefined;

function assertPreviewTestDatabaseUrl(url: string): void {
  const parsed = parseDatabaseUrl(url);
  if (!parsed || parsed.databaseName !== PREVIEW_EXPECTED_DATABASE || looksLikeProductionDatabase(parsed)) {
    throw new Error(
      "PREVIEW_TEST_DATABASE_URL must name the disposable PR #135 preview database " +
        `"${PREVIEW_EXPECTED_DATABASE}" - this file drops every table in the database it names ` +
        `(got: ${parsed ? `"${parsed.databaseName}"` : "an unparseable URL"}).`
    );
  }
}

if (process.env.IPE_REQUIRE_PREVIEW_TEST_DB === "1" && !previewUrl) {
  throw new Error(
    "IPE_REQUIRE_PREVIEW_TEST_DB=1 but PREVIEW_TEST_DATABASE_URL is not set: the artifact-contract migration " +
      "qualification must run against the disposable preview database, never be skipped."
  );
}
if (previewUrl) assertPreviewTestDatabaseUrl(previewUrl);

const restrictedUrl = process.env.RESTRICTED_PREVIEW_TEST_DATABASE_URL?.trim() || undefined;
if (process.env.IPE_REQUIRE_PREVIEW_TEST_DB === "1" && !restrictedUrl) {
  throw new Error("CI requires the restricted preview database for the 0085 refusal test.");
}
if (restrictedUrl) {
  assertPreviewTestDatabaseUrl(restrictedUrl);
  const target = new URL(restrictedUrl);
  if (target.hostname !== "127.0.0.1" || !previewUrl || target.host === new URL(previewUrl).host) {
    throw new Error("The restricted preview fixture requires a separate loopback MySQL instance.");
  }
}

const hasPreviewDb = Boolean(previewUrl);
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL);

/** A complete, valid PR #135 preview configuration for the disposable preview database. */
const PREVIEW_ENV: ChildEnv | null = previewUrl
  ? {
      DEPLOYMENT_ENVIRONMENT: "preview",
      DATABASE_URL: previewUrl,
      PREVIEW_DB_FINGERPRINT: databaseIdentityFingerprint(previewUrl),
    }
  : null;

const LOCK_NAME = "ipenovel_schema_migrations";

/** Credentials are decoded exactly like the production guard decodes them. */
function previewConnectionOptions(url: string): mysql.ConnectionOptions {
  const parsed = new URL(url);
  return {
    host: parsed.hostname.replace(/^\[|\]$/g, ""),
    port: Number(parsed.port || "3306"),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: decodeURIComponent(parsed.pathname.replace(/^\/+/, "")),
  };
}

const PLAIN_IDENTIFIER = /^[A-Za-z0-9_]{1,64}$/;

/**
 * Drops every view and base table in the connected preview schema and
 * verifies the schema is really empty afterwards. Test-only, and gated like
 * server/test-helpers/resetToEmptySchema.ts - which is bound to ipenovel_test
 * by construction and therefore cannot be reused for the preview database.
 */
async function resetPreviewDatabaseToEmpty(conn: mysql.Connection, url: string | undefined): Promise<void> {
  if (!url) throw new Error("resetPreviewDatabaseToEmpty: no preview database URL.");
  assertPreviewTestDatabaseUrl(url);
  const [live] = await conn.query<RowDataPacket[]>("SELECT DATABASE() AS name");
  if (live[0]?.name !== PREVIEW_EXPECTED_DATABASE) {
    throw new Error(`refusing to reset: the live database is "${live[0]?.name ?? "(none)"}", not "${PREVIEW_EXPECTED_DATABASE}".`);
  }
  const quote = (name: unknown, kind: string) => {
    if (typeof name !== "string" || !PLAIN_IDENTIFIER.test(name)) {
      throw new Error(`refusing to drop a ${kind} with an unexpected identifier.`);
    }
    return `\`${name}\``;
  };
  await conn.query("SET FOREIGN_KEY_CHECKS = 0");
  try {
    const [views] = await conn.query<RowDataPacket[]>(
      "SELECT TABLE_NAME AS name FROM information_schema.views WHERE TABLE_SCHEMA = DATABASE()"
    );
    for (const row of views) await conn.query(`DROP VIEW IF EXISTS ${quote(row.name, "view")}`);
    const [tables] = await conn.query<RowDataPacket[]>(
      "SELECT TABLE_NAME AS name FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'"
    );
    for (const row of tables) await conn.query(`DROP TABLE IF EXISTS ${quote(row.name, "table")}`);
  } finally {
    await conn.query("SET FOREIGN_KEY_CHECKS = 1");
  }
  expect(await baseTableCount(conn)).toBe(0);
}

async function baseTableCount(conn: mysql.Connection): Promise<number> {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT COUNT(*) AS cnt FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'"
  );
  return Number(rows[0]?.cnt ?? -1);
}

async function migrationLockIsFree(conn: mysql.Connection): Promise<boolean> {
  const [rows] = await conn.query<RowDataPacket[]>("SELECT IS_FREE_LOCK(?) AS free", [LOCK_NAME]);
  return Number(rows[0]?.free) === 1;
}

async function tableExists(conn: mysql.Connection, table: string): Promise<boolean> {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT COUNT(*) AS cnt FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?",
    [table]
  );
  return Number(rows[0]?.cnt) > 0;
}

async function latestRecordedMigration(conn: mysql.Connection): Promise<number | null> {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT created_at AS createdAt FROM `__drizzle_migrations` ORDER BY created_at DESC LIMIT 1"
  );
  return rows[0] ? Number(rows[0].createdAt) : null;
}

/**
 * The environment a booted server inherits from the test process: the
 * integration project's fixed test configuration (JWT_SECRET, VITE_APP_ID,
 * the fake private-R2 settings, ...) - never a database address, a preview
 * marker, a build variable or a port, all of which each test sets itself.
 */
const NOT_INHERITED =
  /^(DATABASE_URL|TEST_DATABASE_URL|PREVIEW_TEST_DATABASE_URL|RESTRICTED_PREVIEW_TEST_DATABASE_URL|TEST_DATABASE_TRANSPORT|IPE_BUILD_TARGET|IPE_REQUIRE_PREVIEW_TEST_DB|DEPLOYMENT_ENVIRONMENT|PREVIEW_DB_FINGERPRINT|PRODUCTION(_STAGING)?_DB_FINGERPRINT|NODE_ENV|PORT)$/;
const inheritedEnv: ChildEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key, value]) => !NOT_INHERITED.test(key) && value !== undefined)
);

/** Never echoes the preview credentials into a failure message. */
function shown(output: string): string {
  return previewUrl ? output.split(previewUrl).join(redactDatabaseUrl(previewUrl)) : output;
}

describe.skipIf(!hasPreviewDb || !hasTestDb).sequential(
  "F01 - the real migration artifact against the disposable databases",
  () => {
    const lab = createArtifactLab();
    let preview: mysql.Connection;
    let contracted: Deployment;
    let contractedWithDecoy: Deployment;
    let runnerMissing: Deployment;
    let manifestAndRunnerMissing: Deployment;
    let genericRunnerSwapped: Deployment;
    let sourceCopyRunner: Deployment;
    let generic: Deployment;
    let sourceOnly: Deployment;

    beforeAll(async () => {
      if (!previewUrl || !PREVIEW_ENV) throw new Error("unreachable without PREVIEW_TEST_DATABASE_URL");
      contracted = lab.deploy("contracted", { server: "contracted", drizzle: true });
      // The same artifact, with a decoy in place of the source runner: only the
      // server boot may run here, and it must never pick the decoy.
      contractedWithDecoy = lab.deploy("contracted-decoy-source-runner", { server: "contracted", drizzle: true, rawScript: "decoy" });
      runnerMissing = lab.deploy("contracted-runner-missing", {
        server: "contracted",
        runner: "none",
        drizzle: true,
        rawScript: "decoy",
      });
      manifestAndRunnerMissing = lab.deploy("contracted-manifest-and-runner-missing", {
        server: "contracted",
        runner: "none",
        manifest: "none",
        drizzle: true,
        rawScript: "real",
      });
      genericRunnerSwapped = lab.deploy("contracted-generic-runner", { server: "contracted", runner: "generic", drizzle: true });
      // The unbundled source runner (scripts/migrate.mjs + lib) where the built runner belongs.
      sourceCopyRunner = lab.deploy("contracted-source-copy-runner", {
        server: "contracted",
        runner: "source-copy",
        drizzle: true,
      });
      generic = lab.deploy("generic", { server: "generic", drizzle: true, rawScript: "real" });
      sourceOnly = lab.sourceOnlyCheckout({ drizzle: true });

      assertSafeTestDatabaseUrl(process.env.TEST_DATABASE_URL);
      assertPreviewTestDatabaseUrl(previewUrl);
      preview = await mysql.createConnection(previewConnectionOptions(previewUrl));
      await resetPreviewDatabaseToEmpty(preview, previewUrl);
    }, 120_000);

    afterAll(async () => {
      await closeMysqlConnectionSafely(preview);
      lab.cleanup();
    });

    it("the preview database account holds no privilege outside the preview database", async () => {
      const [rows] = await preview.query<RowDataPacket[]>("SHOW GRANTS");
      const grants = rows.map((row) => Object.values(row)[0] as string);
      expect(grants.length).toBeGreaterThan(0);
      for (const grant of grants) {
        const scopeOnly = grant.slice(0, grant.lastIndexOf(" TO "));
        expect(
          scopeOnly.startsWith("GRANT USAGE ON *.*") || scopeOnly.endsWith(`ON \`${PREVIEW_EXPECTED_DATABASE}\`.*`),
          `an unexpected grant scope: ${scopeOnly}`
        ).toBe(true);
      }
    });

    it("NEGATIVE (a) - manifest AND runner missing: the server reaches its database and still stops, nothing is migrated", async () => {
      expect(manifestAndRunnerMissing.spec.runner).toBe("none");
      const result = bootServer(manifestAndRunnerMissing, { ...inheritedEnv, ...PREVIEW_ENV });
      expect(result.status).toBe(1);
      expect(result.output).toMatch(/the build manifest "build-target\.json" is missing for an artifact built with target "preview-pr135"/);
      expect(reachedMigrationLock(result.output)).toBe(false);
      expect(await baseTableCount(preview)).toBe(0);
      expect(await migrationLockIsFree(preview)).toBe(true);
    }, 120_000);

    it("NEGATIVE (a) - the source runner (pnpm db:migrate) refuses to take over, with a valid preview configuration", async () => {
      const result = runSourceRunner(manifestAndRunnerMissing, { ...inheritedEnv, ...PREVIEW_ENV });
      expect(result.status).toBe(1);
      expect(result.output).toContain(
        "[migrate] Refusing to migrate from source: this checkout contains a built server artifact (dist/index.js) " +
          "without its migration runner (dist/migrate.mjs)."
      );
      expect(reachedMigrationLock(result.output)).toBe(false);
      expect(await baseTableCount(preview)).toBe(0);
    }, 120_000);

    it("NEGATIVE (b) - a GENERIC runner swapped in for the contracted one: the server verifies its live database, then refuses that runner", async () => {
      const result = bootServer(genericRunnerSwapped, { ...inheritedEnv, ...PREVIEW_ENV });
      expect(result.status).toBe(1);
      // The guard did its job with the database really answering...
      expect(result.output).toMatch(
        /\[preview-identity\] verified live database identity "ipenovel_preview_pr135" on MySQL 8 \(artifact contract "preview-pr135"\) before startup migrations\./
      );
      // ...and the executable then refused the runner that was not built with it.
      expect(result.output).toContain(
        "[startup] FATAL: server did not start: The migration runner built with this artifact (migrate.mjs next to the server executable) " +
          'was built for build target "none" but this server executable was built for "preview-pr135" - they were not built together. ' +
          "Refusing to start the server - rebuild the artifact."
      );
      expect(result.output).not.toContain("[migrate]");

      const direct = runBundledRunner(genericRunnerSwapped, { ...inheritedEnv, ...PREVIEW_ENV });
      expect(direct.status).toBe(1);
      expect(direct.output).toMatch(/were not built together \(runner build target "none", server build target "preview-pr135"\)/);
      expect(reachedMigrationLock(direct.output)).toBe(false);

      expect(await baseTableCount(preview)).toBe(0);
      expect(await migrationLockIsFree(preview)).toBe(true);
    }, 120_000);

    it("NEGATIVE (c) - the unbundled source runner where the built runner belongs: the server verifies its live database, then refuses to spawn it", async () => {
      const result = bootServer(sourceCopyRunner, { ...inheritedEnv, ...PREVIEW_ENV });
      expect(result.status).toBe(1);
      expect(result.output).toMatch(
        /\[preview-identity\] verified live database identity "ipenovel_preview_pr135" on MySQL 8 \(artifact contract "preview-pr135"\) before startup migrations\./
      );
      expect(result.output).toContain(
        "[startup] FATAL: server did not start: The migration runner built with this artifact (migrate.mjs next to the server executable) " +
          "is not intact. Refusing to start the server on the assumption that it migrated - rebuild the artifact."
      );
      expect(result.output).not.toContain("[migrate]");
      expect(await baseTableCount(preview)).toBe(0);
      expect(await migrationLockIsFree(preview)).toBe(true);
    }, 120_000);

    it("NEGATIVE (c) - runner missing, decoy scripts/migrate.mjs in place: no fallback, the decoy never runs", async () => {
      const result = bootServer(runnerMissing, { ...inheritedEnv, ...PREVIEW_ENV });
      expect(result.status).toBe(1);
      expect(result.output).toContain("[startup] FATAL: server did not start: Could not locate the migration runner built with this artifact");
      expect(result.output).toContain("A built artifact never migrates through scripts/migrate.mjs");
      expect(result.output).not.toContain(DECOY_RAW_MARKER);
      expect(result.output).not.toContain("[migrate]");
      expect(await baseTableCount(preview)).toBe(0);
      expect(await migrationLockIsFree(preview)).toBe(true);
    }, 120_000);

    it("NEGATIVE - a valid-looking configuration whose DATABASE_URL is not the preview database is refused before connecting", async () => {
      const testUrl = process.env.TEST_DATABASE_URL!;
      const elsewhere = runBundledRunner(contracted, {
        ...inheritedEnv,
        DEPLOYMENT_ENVIRONMENT: "preview",
        DATABASE_URL: testUrl,
        PREVIEW_DB_FINGERPRINT: databaseIdentityFingerprint(testUrl),
      });
      expect(elsewhere.status).toBe(1);
      expect(elsewhere.output).toMatch(/DATABASE_URL targets database "ipenovel_test" but the PR #135 preview requires "ipenovel_preview_pr135"/);
      expect(triedToConnect(elsewhere.output)).toBe(false);
      expect(reachedMigrationLock(elsewhere.output)).toBe(false);

      const wrongFingerprint = runBundledRunner(contracted, {
        ...inheritedEnv,
        ...PREVIEW_ENV,
        PREVIEW_DB_FINGERPRINT: "a".repeat(64),
      });
      expect(wrongFingerprint.status).toBe(1);
      expect(wrongFingerprint.output).toContain("DATABASE_URL does not match the approved preview database fingerprint");
      expect(reachedMigrationLock(wrongFingerprint.output)).toBe(false);
      expect(await baseTableCount(preview)).toBe(0);
    }, 120_000);

    it.runIf(restrictedUrl)("0085 refuses to start without trigger privileges and never records a successful migration", async () => {
      if (!restrictedUrl) throw new Error("missing restricted preview fixture");
      const conn = await mysql.createConnection(previewConnectionOptions(restrictedUrl));
      try {
        const [live] = await conn.query<RowDataPacket[]>(
          "SELECT DATABASE() AS db, @@GLOBAL.log_bin AS binlog, @@GLOBAL.log_bin_trust_function_creators AS trustCreators"
        );
        expect(live[0]).toMatchObject({ db: PREVIEW_EXPECTED_DATABASE, binlog: 1, trustCreators: 0 });
        // This is a new, empty CI schema. Never reset the restricted database.
        expect(await baseTableCount(conn)).toBe(0);
        const run = await bootServerUntilListening(contracted, {
          ...inheritedEnv,
          DEPLOYMENT_ENVIRONMENT: "preview",
          DATABASE_URL: restrictedUrl,
          PREVIEW_DB_FINGERPRINT: databaseIdentityFingerprint(restrictedUrl),
        }, { port: await findFreePort() });
        expect(run.started).toBe(false);
        expect(run.exitCode).toBe(1);
        expect(reachedMigrationLock(run.output)).toBe(true);
        expect(run.output).toContain("code=ER_BINLOG_CREATE_ROUTINE_NEED_SUPER errno=1419");
        const guard = readMigrationJournal(migrationsFolderOf(contracted))
          .find(entry => entry.tag === "0085_plugin_draft_rollback_guard");
        expect(guard).toBeDefined();
        const recorded = await latestRecordedMigration(conn);
        expect(recorded).not.toBeNull();
        expect(recorded!).toBeLessThan(guard!.when);
        await expectMigrationLockFree(conn);
      } finally {
        await closeMysqlConnectionSafely(conn);
      }
    }, 240_000);

    it("the contracted runner migrates an EMPTY preview database, proving the live identity before the lock", async () => {
      await resetPreviewDatabaseToEmpty(preview, previewUrl);
      const result = runBundledRunner(contracted, { ...inheritedEnv, ...PREVIEW_ENV });
      expect(result.status, shown(result.output)).toBe(0);

      const liveAt = result.output.indexOf(
        '[preview-identity] verified live database identity "ipenovel_preview_pr135" on MySQL 8 (artifact build contract) before the migration lock.'
      );
      const lockAt = result.output.indexOf("[migrate] Acquiring migration lock");
      const doneAt = result.output.indexOf("[migrate] Done - schema is up to date.");
      expect(liveAt, shown(result.output)).toBeGreaterThan(-1);
      expect(lockAt).toBeGreaterThan(liveAt);
      expect(doneAt).toBeGreaterThan(lockAt);

      const head = Math.max(...readMigrationJournal(migrationsFolderOf(contracted)).map((entry) => entry.when));
      expect(await latestRecordedMigration(preview)).toBe(head);
      const [triggers] = await preview.query<RowDataPacket[]>(`
        SELECT TRIGGER_NAME AS name, DEFINER = CURRENT_USER() AS ownDefiner
        FROM information_schema.TRIGGERS
        WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = 'episodes'
          AND TRIGGER_NAME = 'ipe_episode_first_published_bu'
          AND EVENT_MANIPULATION = 'UPDATE' AND ACTION_TIMING = 'BEFORE'
      `);
      expect(triggers).toEqual([{ name: "ipe_episode_first_published_bu", ownDefiner: 1 }]);
      for (const table of ["users", "novels", "episodes", "dailyCheckins", "coupons"]) {
        expect(await tableExists(preview, table), table).toBe(true);
      }
      expect(await migrationLockIsFree(preview)).toBe(true);
    }, 240_000);

    it("the contracted server (`node dist/index.js`) migrates an EMPTY preview database through dist/migrate.mjs and only then listens", async () => {
      await resetPreviewDatabaseToEmpty(preview, previewUrl);
      expect(await baseTableCount(preview)).toBe(0);
      const port = await findFreePort();
      const run = await bootServerUntilListening(contractedWithDecoy, { ...inheritedEnv, ...PREVIEW_ENV }, { port });
      await expectMigrationLockFree(preview);

      expect(run.started, `the contracted server did not start (exit code ${run.exitCode}):\n${shown(run.output)}`).toBe(true);
      const order: RegExp[] = [
        /\[preview-identity\] verified live database identity "ipenovel_preview_pr135" on MySQL 8 \(artifact contract "preview-pr135"\) before startup migrations\./,
        /\[startup\] Running database migrations before opening any port/,
        /\[preview-identity\] verified live database identity "ipenovel_preview_pr135" on MySQL 8 \(artifact build contract\) before the migration lock\./,
        /\[migrate\] Acquiring migration lock/,
        /\[migrate\] Done - schema is up to date\./,
        /\[startup\] Migrations and schema verification completed successfully\./,
        /Server running on/,
      ];
      let cursor = -1;
      for (const marker of order) {
        const at = run.output.search(marker);
        expect(at, `a startup marker was missing or out of order (${marker.source.slice(0, 70)}…):\n${shown(run.output)}`).toBeGreaterThan(cursor);
        cursor = at;
      }
      // The decoy source runner was sitting right there and never ran.
      expect(run.output).not.toContain(DECOY_RAW_MARKER);
      expect(shown(run.output)).not.toContain("mysql://");

      const head = Math.max(...readMigrationJournal(migrationsFolderOf(contracted)).map((entry) => entry.when));
      expect(await latestRecordedMigration(preview)).toBe(head);
      expect(await tableExists(preview, "dailyCheckins")).toBe(true);
    }, 300_000);

    it("`pnpm db:migrate` beside the contracted build hands over to the built runner: idempotent, exit 0", async () => {
      const before = await latestRecordedMigration(preview);
      const result = runSourceRunner(contracted, { ...inheritedEnv, ...PREVIEW_ENV });
      expect(result.status, shown(result.output)).toBe(0);
      expect(result.output).toContain("[migrate] Using the migration runner built with this artifact.");
      expect(result.output).toMatch(/\(artifact build contract\) before the migration lock\./);
      expect(result.output).toContain("[migrate] Done - schema is up to date.");
      expect(await latestRecordedMigration(preview)).toBe(before);
    }, 120_000);

    it("the GENERIC artifact migrates ipenovel_test through its own bundled runner, unguarded - local development and normal deployments are unchanged", async () => {
      const testUrl = process.env.TEST_DATABASE_URL!;
      const bundled = runBundledRunner(generic, { ...inheritedEnv, DATABASE_URL: testUrl });
      expect(bundled.status, shown(bundled.output)).toBe(0);
      expect(reachedMigrationLock(bundled.output)).toBe(true);
      expect(bundled.output).toContain("[migrate] Done - schema is up to date.");
      expect(bundled.output).not.toContain("[preview-identity]");

      const viaSource = runSourceRunner(generic, { ...inheritedEnv, DATABASE_URL: testUrl });
      expect(viaSource.status).toBe(0);
      expect(viaSource.output).toContain("[migrate] Using the migration runner built with this artifact.");
      expect(viaSource.output).toContain("[migrate] Done - schema is up to date.");
      expect(viaSource.output).not.toContain("[preview-identity]");

      // The decoy-free environment marker contract of a plain deployment: nothing preview-related is engaged.
      const productionLike = runBundledRunner(generic, {
        ...inheritedEnv,
        DEPLOYMENT_ENVIRONMENT: "production",
        DATABASE_URL: testUrl,
        PRODUCTION_DB_FINGERPRINT: databaseIdentityFingerprint(testUrl),
      });
      expect(productionLike.status).toBe(0);
      expect(productionLike.output).not.toContain("[preview-identity]");
    }, 240_000);

    it("a checkout WITHOUT any build keeps the environment contract alone (local development): a valid preview configuration migrates from source", async () => {
      expect(sourceOnly.spec.withoutServerExecutable).toBe(true);
      const result = runNode(sourceOnly.root, [sourceOnly.rawRunnerEntry], { ...inheritedEnv, ...PREVIEW_ENV });
      expect(result.status, shown(result.output)).toBe(0);
      expect(result.output).toMatch(
        /\[preview-identity\] verified live database identity "ipenovel_preview_pr135" on MySQL 8 \(environment contract\) before the migration lock\./
      );
      expect(result.output).toContain("[migrate] Done - schema is up to date.");
      expect(result.output).not.toContain("Using the migration runner built with this artifact");
    }, 120_000);

    async function expectMigrationLockFree(conn: mysql.Connection): Promise<void> {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await migrationLockIsFree(conn)) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`the migration advisory lock "${LOCK_NAME}" was still held after 100 polls.`);
    }
  }
);

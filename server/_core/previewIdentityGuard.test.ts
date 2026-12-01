import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import mysqlPromise from "mysql2/promise";
import { databaseIdentityFingerprint } from "../../scripts/lib/databaseIdentity.mjs";
import { evaluateBuildContract } from "../../scripts/lib/buildContract.mjs";
import {
  compiledBuildTarget,
  evaluateMysqlServerIdentity,
  evaluatePreviewActivation,
  evaluatePreviewIdentityConfig,
  isApprovedPreviewMysqlHost,
  isCompiledArtifact,
  loadMigrationRunnerBuildContract,
  loadServerBuildContract,
  PREVIEW_DB_FINGERPRINT_ENV,
  PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV,
  PREVIEW_EXPECTED_DATABASE,
  PREVIEW_MYSQL_CONTAINER_HOST,
  PreviewIdentityGuardError,
  runPreviewIdentityGuard,
  runPreviewLiveChecks,
  type PreviewLiveConnection,
} from "./previewIdentityGuard";

/**
 * IPE-135-R14/R15/R23A/R33 — unit coverage for the PR #135 preview identity
 * guard.
 *
 * The guard must leave every deployment without a PR #135 preview contract
 * marker untouched (Production, Production-Staging and preview-labelled
 * deployments boot exactly as before), engage as soon as any marker is
 * present, and then fail closed on any misconfiguration - with no
 * connection attempted before the configuration is proven and no credential
 * in any message.
 *
 * Since IPE-135-R33 the strongest marker is the artifact's own build
 * contract: an artifact built with IPE_BUILD_TARGET=preview-pr135 carries that
 * identity in the bundle and in dist/build-target.json, so the guard engages
 * for it even when every environment marker is missing. Here the contract is
 * injected (this module is source under vitest, not a bundled executable);
 * server/_core/artifactContract.subprocess.test.ts boots really built
 * artifacts, and scripts/build-server.mjs / buildContract.mjs have their own
 * unit file.
 *
 * Most cases drive the guard with an injected connection factory. The
 * "default driver" block deliberately does NOT: it spies on the real
 * `mysql2/promise` module object and, in one test, runs the real driver
 * against a closed loopback port - so the production code path that connects
 * is exercised too, not only the injected fakes. No database is ever
 * reached: the only network activity is one refused loopback TCP connect.
 */

// The callback API ("mysql2") must never be pulled in by the guard: its
// query() is not awaitable, and a regression to it would start a real dial
// to the container hostname from this unit file. Importing it fails loudly.
vi.mock("mysql2", () => {
  throw new Error("previewIdentityGuard must use mysql2/promise, never the callback API");
});

type Env = Record<string, string | undefined>;
type GuardDeps = Parameters<typeof runPreviewIdentityGuard>[1];

const USER = "ipe_preview";
const PASSWORD = "supersecret123";
const CONTAINER_URL = `mysql://${USER}:${PASSWORD}@${PREVIEW_MYSQL_CONTAINER_HOST}:3306/${PREVIEW_EXPECTED_DATABASE}`;
const DIGEST = "a".repeat(64);

function loopbackUrl(port = 13307, database: string = PREVIEW_EXPECTED_DATABASE): string {
  return `mysql://${USER}:${PASSWORD}@127.0.0.1:${port}/${database}`;
}

/** A fully configured PR #135 preview environment whose fingerprint matches `databaseUrl`. */
function previewEnv(overrides: Env = {}, databaseUrl: string = CONTAINER_URL): Env {
  return {
    [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: "preview",
    DATABASE_URL: databaseUrl,
    [PREVIEW_DB_FINGERPRINT_ENV]: databaseIdentityFingerprint(databaseUrl),
    ...overrides,
  };
}

function expectSecretFree(message: string): void {
  for (const secret of [PASSWORD, USER, "mysql://", "supersecret"]) {
    expect(message, `message must not contain ${JSON.stringify(secret)}`).not.toContain(secret);
  }
}

/** Runs the guard, requires it to reject with a PreviewIdentityGuardError. */
async function guardError(env: Env, deps: GuardDeps = {}): Promise<PreviewIdentityGuardError> {
  const reason: unknown = await runPreviewIdentityGuard(env, deps).then(
    () => {
      throw new Error("expected the guard to reject, but it resolved");
    },
    (error: unknown) => error
  );
  expect(reason).toBeInstanceOf(PreviewIdentityGuardError);
  return reason as PreviewIdentityGuardError;
}

interface FakeConnection extends PreviewLiveConnection {
  query: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

/** What a MySQL 8 server that satisfies the preview contract answers. */
const MYSQL_8_IDENTITY = {
  current_database: PREVIEW_EXPECTED_DATABASE,
  // Real values of the official mysql:8.0 image.
  server_version: "8.0.46",
  server_version_comment: "MySQL Community Server - GPL",
};
const MYSQL_8_CAPABILITY = { regexp_ok: 1, schema_default_charset: "utf8mb4" };

interface LiveAnswers {
  identity?: unknown;
  capability?: unknown;
}

/** One fake connection answering the identity query, then the capability query. */
function fakeConnection(answers: LiveAnswers = {}): FakeConnection {
  const identity = "identity" in answers ? answers.identity : [[MYSQL_8_IDENTITY], []];
  const capability = "capability" in answers ? answers.capability : [[MYSQL_8_CAPABILITY], []];
  return {
    // mysql2/promise shape: query() resolves `[rows, fields]`.
    query: vi.fn(async (sqlText: string) => (sqlText.includes("VERSION()") ? identity : capability)),
    end: vi.fn(async () => {}),
    destroy: vi.fn(),
  };
}

/** A healthy fake that has end() but no destroy() - the graceful-close fallback. */
function connectionWithoutDestroy(): FakeConnection & Record<string, unknown> {
  const full = fakeConnection();
  const connection = { query: full.query, end: full.end } as unknown as FakeConnection & Record<string, unknown>;
  expect("destroy" in connection).toBe(false);
  return connection;
}

/** A fake whose identity row is overridden, e.g. a MariaDB server. */
function serverAs(identity: Record<string, unknown>, capability?: Record<string, unknown>): FakeConnection {
  return fakeConnection({
    identity: [[{ ...MYSQL_8_IDENTITY, ...identity }], []],
    ...(capability ? { capability: [[{ ...MYSQL_8_CAPABILITY, ...capability }], []] } : {}),
  });
}

function resolvedFactory(connection: FakeConnection) {
  return vi.fn(async () => connection);
}

function rejectedFactory(error: unknown) {
  return vi.fn(async (): Promise<PreviewLiveConnection> => {
    throw error;
  });
}

function hangingFactory() {
  return vi.fn(() => new Promise<PreviewLiveConnection>(() => {}));
}

afterEach(() => {
  // Restores the spies on the real mysql2/promise module object, so the
  // real-driver test always sees the untouched driver.
  vi.restoreAllMocks();
});

describe("activation - only a PR #135 preview contract marker engages the guard", () => {
  it.each(["production", "production-staging", "development", "localTest", "preview", undefined, ""])(
    "does nothing for DEPLOYMENT_ENVIRONMENT=%s when no contract marker is present",
    async (environment) => {
      const createConnection = rejectedFactory(new Error("must not be called"));
      await expect(
        runPreviewIdentityGuard(
          { [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: environment, DATABASE_URL: "garbage, not a url" },
          { createConnection }
        )
      ).resolves.toBeUndefined();
      expect(createConnection).not.toHaveBeenCalled();
    }
  );

  it("a preview-labelled deployment pointed at another database is not the PR #135 preview", async () => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const env: Env = {
      [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: "preview",
      DATABASE_URL: "mysql://u:p@preview-db.internal:3306/ipenovel_r2_preview",
    };
    expect(evaluatePreviewActivation(env)).toEqual({ active: false, markers: [] });
    await expect(runPreviewIdentityGuard(env, { createConnection })).resolves.toBeUndefined();
    expect(createConnection).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["misspelled", "prevew"],
    ["misspelled differently", "PREVlEW"],
    ["production", "production"],
    ["production-staging", "production-staging"],
    ["staging", "staging"],
  ])(
    "engages on PREVIEW_DB_FINGERPRINT alone and fails closed when DEPLOYMENT_ENVIRONMENT is %s",
    async (_label, environment) => {
      // DATABASE_URL does NOT name the preview database here: the stray
      // fingerprint variable is the one and only thing engaging the guard.
      const otherUrl = `mysql://${USER}:${PASSWORD}@127.0.0.1:3306/ipenovel_other`;
      const createConnection = rejectedFactory(new Error("must not be called"));
      const error = await guardError(
        previewEnv({ [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: environment }, otherUrl),
        { createConnection }
      );
      expect(error.message).toMatch(/DEPLOYMENT_ENVIRONMENT/);
      expect(error.message).toMatch(/requires exactly "preview"|must set it to exactly "preview"/);
      expect(error.message).toMatch(/targets database "ipenovel_other"/);
      expectSecretFree(error.message);
      expect(createConnection).not.toHaveBeenCalled();
    }
  );

  it("a stray PREVIEW_DB_FINGERPRINT next to a Production URL fails closed before any connection", async () => {
    const productionUrl = `mysql://${USER}:${PASSWORD}@10.0.0.1:3306/ipenovel_prod`;
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(
      {
        [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: "production",
        DATABASE_URL: productionUrl,
        [PREVIEW_DB_FINGERPRINT_ENV]: databaseIdentityFingerprint(productionUrl),
      },
      { createConnection }
    );
    expect(error.message).toMatch(/DEPLOYMENT_ENVIRONMENT is "production" but a guarded PR #135 preview requires exactly "preview"/);
    expect(error.message).toMatch(/targets database "ipenovel_prod"/);
    expect(error.message).toMatch(/outside the approved preview topology/);
    expectSecretFree(error.message);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("engages on the dedicated database name alone and fails closed on the missing fingerprint", async () => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(
      { [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: "preview", DATABASE_URL: CONTAINER_URL },
      { createConnection }
    );
    expect(error.message).toMatch(/PREVIEW_DB_FINGERPRINT is missing/);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("DEPLOYMENT_ENVIRONMENT is accepted with surrounding whitespace and any case", async () => {
    const env = previewEnv({ [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: "  PrEvIeW  " });
    expect(evaluatePreviewIdentityConfig(env).problems).toEqual([]);
    await expect(
      runPreviewIdentityGuard(env, { createConnection: resolvedFactory(fakeConnection()) })
    ).resolves.toBeUndefined();
  });

  it("reports every configuration problem at once (environment, database, host and fingerprint)", () => {
    const env: Env = {
      DATABASE_URL: `mysql://${USER}:${PASSWORD}@production-staging.ipenovel.com:3306/ipenovel_staging`,
      [PREVIEW_DB_FINGERPRINT_ENV]: "approve-this-please",
    };
    const problems = evaluatePreviewIdentityConfig(env).problems;
    expect(problems).toHaveLength(4);
    expect(problems.join(" ")).toMatch(/DEPLOYMENT_ENVIRONMENT is missing/);
    expect(problems.join(" ")).toMatch(/targets database "ipenovel_staging"/);
    expect(problems.join(" ")).toMatch(/outside the approved preview topology/);
    expect(problems.join(" ")).toMatch(/PREVIEW_DB_FINGERPRINT is malformed/);
    expectSecretFree(problems.join(" "));
  });

  it("a production-staging DATABASE_URL carrying a preview fingerprint fails closed, never boots unguarded", async () => {
    // The dangerous shape: staging's own URL plus ONE stray preview variable.
    const stagingUrl = `mysql://${USER}:${PASSWORD}@production-staging.ipenovel.com:3306/ipenovel_staging`;
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(
      {
        [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: "production-staging",
        DATABASE_URL: stagingUrl,
        [PREVIEW_DB_FINGERPRINT_ENV]: databaseIdentityFingerprint(stagingUrl),
      },
      { createConnection }
    );
    expect(error.message).toMatch(
      /DEPLOYMENT_ENVIRONMENT is "production-staging" but a guarded PR #135 preview requires exactly "preview"/
    );
    expect(error.message).toMatch(/targets database "ipenovel_staging"/);
    expect(error.message).toMatch(/outside the approved preview topology/);
    expectSecretFree(error.message);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("a preview-labelled deployment without any marker boots unguarded but says so in one warning line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const env: Env = {
      [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: "Preview",
      DATABASE_URL: "mysql://legacy:legacy-password@preview-db.internal:3306/ipenovel_r2_preview",
    };
    await expect(runPreviewIdentityGuard(env)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    // Fixed text only: nothing from the environment reaches the log.
    expect(warn.mock.calls[0][0]).toBe(
      '[preview-identity] DEPLOYMENT_ENVIRONMENT is "preview" but no PR #135 preview contract marker is set ' +
        `(BUILD_CONTRACT: the artifact's build contract, PREVIEW_DB_FINGERPRINT, or a DATABASE_URL naming "${PREVIEW_EXPECTED_DATABASE}"): ` +
        "the preview identity guard is NOT engaged for this boot."
    );
  });

  it.each(["production", "production-staging", "Production ", undefined, "", "development"])(
    "a deployment labelled %j without markers produces no output at all and never connects",
    async (environment) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      const createConnection = rejectedFactory(new Error("must not be called"));
      await expect(
        runPreviewIdentityGuard(
          {
            [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: environment,
            DATABASE_URL: "mysql://u:p@10.0.0.1:3306/ipenovel_prod",
          },
          { createConnection }
        )
      ).resolves.toBeUndefined();
      expect(createConnection).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    }
  );

  it("a guarded preview logs exactly one success line and no warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(
      runPreviewIdentityGuard(previewEnv(), { createConnection: resolvedFactory(fakeConnection()) })
    ).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toBe(
      `[preview-identity] verified live database identity "${PREVIEW_EXPECTED_DATABASE}" on MySQL 8 before startup migrations.`
    );
  });
});

describe("configuration checks - fail closed BEFORE any connection", () => {
  it("missing DATABASE_URL", async () => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(
      { [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: "preview", [PREVIEW_DB_FINGERPRINT_ENV]: DIGEST },
      { createConnection }
    );
    expect(error.message).toMatch(/preview configuration failed closed.*DATABASE_URL is missing/);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it.each([
    ["not a URL", "not a url with password=hunter2"],
    ["a non-MySQL protocol", "postgres://u:hunter2@127.0.0.1/ipenovel_preview_pr135"],
    ["no database name", "mysql://u:hunter2@127.0.0.1:3306/"],
    ["malformed percent-encoding", "mysql://u:h%ZZunter2@127.0.0.1:3306/ipenovel_preview_pr135"],
  ])("DATABASE_URL that is %s", async (_label, databaseUrl) => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(previewEnv({ DATABASE_URL: databaseUrl }), { createConnection });
    expect(error.message).toMatch(/not a parseable MySQL URL/);
    expect(createConnection).not.toHaveBeenCalled();
    expectSecretFree(error.message);
    expect(error.message).not.toContain("hunter2");
  });

  it.each([
    "ipenovel_staging",
    "ipenovel_production",
    "ipenovel_prod",
    "ipenovel_test",
    "ipenovel_preview",
    "ipenovel_preview_pr135_prod",
  ])("database %s is not the preview database, even with a matching fingerprint", async (database) => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(previewEnv({}, loopbackUrl(13307, database)), { createConnection });
    expect(error.message).toMatch(
      new RegExp(`targets database "${database}" but the PR #135 preview requires`)
    );
    expect(createConnection).not.toHaveBeenCalled();
  });

  it.each([
    ["any other single-label container", "mysql"],
    ["the integration-test MySQL", "ipenovel-test-mysql8"],
    ["a sibling preview's MySQL", "ipenovel-preview-pr138-mysql8"],
    ["a lookalike of the approved container", "ipenovel-preview-pr135-mysql81"],
    ["a suffix of the approved container", `${PREVIEW_MYSQL_CONTAINER_HOST}.evil.example`],
    ["a wildcard address", "0.0.0.0"],
    ["the production-staging host", "production-staging.ipenovel.com"],
    ["a loopback lookalike", "127.0.0.1.nip.io"],
    ["a localhost lookalike", "localhost.example.com"],
  ])("host %s is outside the approved topology, even with a matching fingerprint", async (_label, host) => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const databaseUrl = `mysql://${USER}:${PASSWORD}@${host}:3306/${PREVIEW_EXPECTED_DATABASE}`;
    const error = await guardError(previewEnv({}, databaseUrl), { createConnection });
    expect(error.message).toMatch(/outside the approved preview topology/);
    expectSecretFree(error.message);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it.each([
    ["the approved container", CONTAINER_URL],
    ["IPv4 loopback", loopbackUrl()],
    ["localhost", `mysql://${USER}:${PASSWORD}@localhost:3306/${PREVIEW_EXPECTED_DATABASE}`],
    ["IPv6 loopback", `mysql://${USER}:${PASSWORD}@[::1]:3306/${PREVIEW_EXPECTED_DATABASE}`],
  ])("accepts %s at the configuration level", (_label, databaseUrl) => {
    expect(evaluatePreviewIdentityConfig(previewEnv({}, databaseUrl)).problems).toEqual([]);
  });

  it("isApprovedPreviewMysqlHost is an exact match, not a pattern", () => {
    expect(isApprovedPreviewMysqlHost(PREVIEW_MYSQL_CONTAINER_HOST)).toBe(true);
    expect(isApprovedPreviewMysqlHost("[::1]")).toBe(true);
    expect(isApprovedPreviewMysqlHost("MySQL")).toBe(false);
  });

  it("the fingerprint pins the port: same host and database on another port is rejected", async () => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(
      previewEnv({ DATABASE_URL: loopbackUrl(3306) }, loopbackUrl(13307)),
      { createConnection }
    );
    expect(error.message).toMatch(/does not match the approved preview database fingerprint/);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("the fingerprint pins the host: the container's fingerprint does not approve a loopback URL", async () => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(
      previewEnv({ DATABASE_URL: loopbackUrl(3306) }, CONTAINER_URL),
      { createConnection }
    );
    expect(error.message).toMatch(/does not match the approved preview database fingerprint/);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it.each([
    ["blank", "   ", /PREVIEW_DB_FINGERPRINT is missing/],
    ["not a digest", "approve-this-please", /PREVIEW_DB_FINGERPRINT is malformed/],
    ["one character short", "a".repeat(63), /PREVIEW_DB_FINGERPRINT is malformed/],
    ["not hexadecimal", "z".repeat(64), /PREVIEW_DB_FINGERPRINT is malformed/],
    [
      "the production-staging database's digest",
      databaseIdentityFingerprint("mysql://u:p@127.0.0.1:3306/ipenovel_staging"),
      /does not match the approved preview database fingerprint/,
    ],
    [
      "the integration-test database's digest",
      databaseIdentityFingerprint("mysql://u:p@127.0.0.1:3306/ipenovel_test"),
      /does not match the approved preview database fingerprint/,
    ],
  ])(
    "fails closed before connecting when the approved fingerprint is %s",
    async (_label, fingerprint, expected) => {
      const createConnection = rejectedFactory(new Error("must not be called"));
      const error = await guardError(
        previewEnv({ [PREVIEW_DB_FINGERPRINT_ENV]: fingerprint }),
        { createConnection }
      );
      expect(error.message).toMatch(expected);
      expectSecretFree(error.message);
      expect(createConnection).not.toHaveBeenCalled();
    }
  );

  it("a digest in uppercase is the same approved identity (normalized like the staging guard)", () => {
    const fingerprint = databaseIdentityFingerprint(CONTAINER_URL).toUpperCase();
    expect(evaluatePreviewIdentityConfig(previewEnv({ [PREVIEW_DB_FINGERPRINT_ENV]: fingerprint })).problems).toEqual([]);
  });
});

describe("live verification - session database, server engine and capabilities", () => {
  it("resolves for the preview database on MySQL 8 and tears the connection down", async () => {
    const connection = fakeConnection();
    await expect(
      runPreviewIdentityGuard(previewEnv(), { createConnection: resolvedFactory(connection) })
    ).resolves.toBeUndefined();
    expect(connection.query).toHaveBeenCalledTimes(2);
    expect(connection.query.mock.calls[0][0]).toContain("SELECT DATABASE()");
    expect(connection.query.mock.calls[0][0]).toContain("VERSION()");
    expect(connection.query.mock.calls[0][0]).toContain("@@version_comment");
    // The runtime's own operator and pattern, verbatim.
    expect(connection.query.mock.calls[1][0]).toContain("REGEXP '^[0-9]+$'");
    expect(connection.query.mock.calls[1][0]).toContain("DEFAULT_CHARACTER_SET_NAME");
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["ipenovel_staging", "ipenovel_staging"],
    ["ipenovel_test", "ipenovel_test"],
    ["an empty name", ""],
  ])("rejects when the live session database is %s", async (_label, current_database) => {
    const connection = serverAs({ current_database });
    const error = await guardError(previewEnv(), { createConnection: resolvedFactory(connection) });
    expect(error.message).toMatch(/live session database .* does not match/);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
    // The capability query is never reached once the identity is wrong.
    expect(connection.query).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an empty rowset", [[]]],
    ["no tuple at all", []],
    ["undefined", undefined],
    ["an object instead of a tuple", { rows: [[MYSQL_8_IDENTITY]] }],
  ])("rejects an unexpected identity result shape: %s (never treated as a match)", async (_label, identity) => {
    const connection = fakeConnection({ identity });
    const error = await guardError(previewEnv(), { createConnection: resolvedFactory(connection) });
    // No readable database name comes back, so the guard prints the
    // redaction marker rather than a guess or an empty quote.
    expect(error.message).toMatch(/live session database "<redacted>" does not match/);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["MySQL 8.0 Community", "8.0.46", "MySQL Community Server - GPL", true],
    ["MySQL 8.4 LTS", "8.4.5", "MySQL Community Server - GPL", true],
    ["MySQL 8 Enterprise", "8.0.36-commercial", "MySQL Enterprise Server - Commercial", true],
    ["MySQL 8 Cluster", "8.0.35", "MySQL Cluster Community Server - GPL", true],
    ["a Linux distribution build of MySQL 8", "8.0.40-0ubuntu0.22.04.3", "MySQL Community Server - GPL", true],
    ["MariaDB 10", "10.11.8-MariaDB-1:10.11.8+maria~ubu2204", "MariaDB Server", false],
    ["MariaDB 11", "11.4.2-MariaDB", "MariaDB Server", false],
    ["MariaDB reporting a MySQL-like version", "8.0.46", "MariaDB Server", false],
    ["MariaDB reporting a MySQL version and comment shape", "8.0.46-MariaDB", "MySQL Community Server - GPL", false],
    ["MySQL 5.7", "5.7.40", "MySQL Community Server - GPL", false],
    ["MySQL 9", "9.2.0", "MySQL Community Server - GPL", false],
    ["Percona Server", "8.0.36-28", "Percona Server (GPL), Release 28 (Ubuntu)", false],
    ["Aurora MySQL", "8.0.mysql_aurora.3.05.2", "MySQL Community Server - GPL", false],
    ["TiDB", "5.7.25-TiDB-v7.5.0", "TiDB Server (Apache License 2.0) Community Edition, MySQL 5.7 compatible", false],
    ["an unversioned server", "", "MySQL Community Server - GPL", false],
    ["no version comment", "8.0.46", "", false],
    ["a comment that does not name MySQL", "8.0.46", "Source distribution", false],
    ["a generic comment", "8.0.46", "MySQL-compatible server", false],
  ])("server identity %s is %s", (_label, version, comment, ok) => {
    expect(evaluateMysqlServerIdentity(version, comment).ok).toBe(ok);
  });

  it.each([
    ["MariaDB 10", { server_version: "10.11.8-MariaDB-1:10.11.8+maria~ubu2204", server_version_comment: "MariaDB Server" }, /identifies a non-MySQL engine/],
    ["MariaDB 11", { server_version: "11.4.2-MariaDB", server_version_comment: "MariaDB Server" }, /identifies a non-MySQL engine/],
    ["MariaDB behind a MySQL-like version", { server_version: "8.0.46", server_version_comment: "MariaDB Server" }, /engine type cannot be verified/],
    ["MySQL 5.7", { server_version: "5.7.40" }, /is not MySQL 8/],
    ["MySQL 9", { server_version: "9.2.0" }, /is not MySQL 8/],
    ["Percona Server", { server_version: "8.0.36-28", server_version_comment: "Percona Server (GPL), Release 28" }, /engine type cannot be verified/],
    ["Aurora MySQL", { server_version: "8.0.mysql_aurora.3.05.2" }, /is not MySQL 8/],
    ["TiDB", { server_version: "5.7.25-TiDB-v7.5.0", server_version_comment: "TiDB Server" }, /identifies a non-MySQL engine/],
    ["a server that reports no version", { server_version: "" }, /did not report its version/],
  ])("rejects %s on the live connection", async (_label, identity, expected) => {
    const connection = serverAs(identity);
    const error = await guardError(previewEnv(), { createConnection: resolvedFactory(connection) });
    expect(error.message).toMatch(expected);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
    // Capabilities are probed only on an accepted engine.
    expect(connection.query).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["MySQL 8.4", { server_version: "8.4.5" }],
    ["MySQL 8 Enterprise", { server_version: "8.0.36-commercial", server_version_comment: "MySQL Enterprise Server - Commercial" }],
  ])("accepts %s on the live connection", async (_label, identity) => {
    const connection = serverAs(identity);
    await expect(
      runPreviewIdentityGuard(previewEnv(), { createConnection: resolvedFactory(connection) })
    ).resolves.toBeUndefined();
  });

  it.each([
    ["the REGEXP operator answering 0", { regexp_ok: 0 }, /REGEXP operator is unavailable/],
    ["the REGEXP operator not reported", { regexp_ok: null }, /REGEXP operator is unavailable/],
    ["a latin1 database default", { schema_default_charset: "latin1" }, /default character set is "latin1"/],
    ["a utf8mb3 database default", { schema_default_charset: "utf8mb3" }, /default character set is "utf8mb3"/],
    ["a database default that is not reported", { schema_default_charset: null }, /default character set is not reported/],
    ["an unprintable database default", { schema_default_charset: `utf8mb4 ${PASSWORD}` }, /default character set is "<redacted>"/],
  ])("rejects a server without a required capability: %s", async (_label, capability, expected) => {
    const connection = serverAs({}, capability);
    const error = await guardError(previewEnv(), { createConnection: resolvedFactory(connection) });
    expect(error.message).toMatch(expected);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it("an empty capability rowset is not treated as capable", async () => {
    const connection = fakeConnection({ capability: [[]] });
    const error = await guardError(previewEnv(), { createConnection: resolvedFactory(connection) });
    expect(error.message).toMatch(/REGEXP operator is unavailable/);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it("an identity row that lost its version is not an accepted engine", async () => {
    const connection = serverAs({ server_version: undefined, server_version_comment: undefined });
    const error = await guardError(previewEnv(), { createConnection: resolvedFactory(connection) });
    expect(error.message).toMatch(/the server did not report its version/);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
    expect(connection.query).toHaveBeenCalledTimes(1);
  });

  it("an engine verdict never carries the server's version comment", () => {
    const verdict = evaluateMysqlServerIdentity("10.11.8-MariaDB", `MariaDB Server ${PASSWORD}`);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).not.toContain(PASSWORD);
    expect(verdict.reason).not.toContain("MariaDB Server");
  });

  it("a failing capability query is reported by code and the connection is still destroyed", async () => {
    const connection = fakeConnection();
    connection.query.mockImplementation(async (sqlText: string) => {
      if (sqlText.includes("VERSION()")) return [[MYSQL_8_IDENTITY], []];
      throw Object.assign(new Error(`SELECT failed for ${USER}:${PASSWORD}`), { code: "ER_NO_SUCH_TABLE" });
    });
    const error = await guardError(previewEnv(), { createConnection: resolvedFactory(connection) });
    expect(error.message).toMatch(/live capability query failed \(driver error code ER_NO_SUCH_TABLE\)\.$/);
    expectSecretFree(error.message);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it("a loopback topology is verified the same way - container DNS is not a precondition", async () => {
    const connection = fakeConnection();
    const createConnection = resolvedFactory(connection);
    await expect(
      runPreviewIdentityGuard(previewEnv({}, loopbackUrl(13307)), { createConnection })
    ).resolves.toBeUndefined();
    expect(createConnection).toHaveBeenCalledWith({
      host: "127.0.0.1",
      port: 13307,
      user: USER,
      password: PASSWORD,
      database: PREVIEW_EXPECTED_DATABASE,
      connectTimeout: 10_000,
    });
  });
});

describe("secret hygiene - driver errors are reported by code only", () => {
  it("an access-denied error never quotes the account, host or address", async () => {
    const error = await guardError(
      previewEnv(),
      {
        createConnection: rejectedFactory(
          Object.assign(
            new Error(`Access denied for user '${USER}'@'172.18.0.5' (using password: YES)`),
            {
              code: "ER_ACCESS_DENIED_ERROR",
              sqlMessage: `Access denied for user '${USER}'@'172.18.0.5'`,
              host: PREVIEW_MYSQL_CONTAINER_HOST,
              address: "172.18.0.5",
              config: { password: PASSWORD },
            }
          )
        ),
      }
    );
    expect(error.message).toMatch(/live connection failed \(driver error code ER_ACCESS_DENIED_ERROR\)\.$/);
    expectSecretFree(error.message);
    expect(error.message).not.toMatch(/Access denied|172\.18\.0\.5/);
    expect(error.message).not.toContain(PREVIEW_MYSQL_CONTAINER_HOST);
  });

  it("an unresolvable container name fails closed without echoing the name", async () => {
    const error = await guardError(
      previewEnv(),
      {
        createConnection: rejectedFactory(
          Object.assign(new Error(`getaddrinfo ENOTFOUND ${PREVIEW_MYSQL_CONTAINER_HOST}`), {
            code: "ENOTFOUND",
            hostname: PREVIEW_MYSQL_CONTAINER_HOST,
          })
        ),
      }
    );
    expect(error.message).toMatch(/live connection failed \(driver error code ENOTFOUND\)\.$/);
    expect(error.message).not.toContain(PREVIEW_MYSQL_CONTAINER_HOST);
  });

  it("a query-phase error is sanitized and the connection is still destroyed", async () => {
    const connection = fakeConnection();
    connection.query.mockRejectedValue(
      Object.assign(new Error(`Lost connection to MySQL server at '${USER}:${PASSWORD}'`), {
        code: "PROTOCOL_CONNECTION_LOST",
      })
    );
    const error = await guardError(previewEnv(), { createConnection: resolvedFactory(connection) });
    expect(error.message).toMatch(/live identity query failed \(driver error code PROTOCOL_CONNECTION_LOST\)\.$/);
    expectSecretFree(error.message);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it("an engine rejection never echoes the server's version comment", async () => {
    const connection = serverAs({
      server_version: "10.11.8-MariaDB",
      server_version_comment: `MariaDB Server password=${PASSWORD}`,
    });
    const error = await guardError(previewEnv(), { createConnection: resolvedFactory(connection) });
    expect(error.message).toMatch(/identifies a non-MySQL engine/);
    expectSecretFree(error.message);
    expect(error.message).not.toMatch(/password=/);
  });

  it.each([
    ["a code carrying free text", { code: "secret: supersecret123", message: "x" }],
    ["a code with a second line", { code: `ER_ACCESS_DENIED_ERROR\npassword=${PASSWORD}`, message: "x" }],
    ["no code at all", new Error(`connect ${PASSWORD} refused for ${USER}`)],
    ["a non-Error rejection", `mysql://${USER}:${PASSWORD}@127.0.0.1/${PREVIEW_EXPECTED_DATABASE}`],
  ])("never forwards $1", async (_label, driverError) => {
    const error = await guardError(previewEnv(), { createConnection: rejectedFactory(driverError) });
    expect(error.message).toMatch(/live connection failed \(unknown driver error\)\.$/);
    expectSecretFree(error.message);
  });

  it("a factory that throws synchronously is a sanitized connection failure", async () => {
    const createConnection = vi.fn((): Promise<PreviewLiveConnection> => {
      throw new Error(`boom ${PASSWORD}`);
    });
    const error = await guardError(previewEnv(), { createConnection });
    expect(error.message).toMatch(/live connection failed \(unknown driver error\)\.$/);
    expectSecretFree(error.message);
  });
});

describe("timeouts, late resolution and cleanup", () => {
  it("a connect that never settles times out", async () => {
    const createConnection = hangingFactory();
    const startedAt = Date.now();
    const error = await guardError(previewEnv(), { createConnection, timeoutMs: 20 });
    expect(error.message).toMatch(/connection timed out after 20ms\.$/);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  /** A healthy connection whose query for `phase` does not settle until `fail()` is called. */
  function stalledConnection(phase: "identity" | "capability") {
    let fail!: (reason: unknown) => void;
    const connection = fakeConnection();
    connection.query.mockImplementation((sqlText: string) => {
      const isIdentity = sqlText.includes("VERSION()");
      const stalled = phase === "identity" ? isIdentity : !isIdentity;
      return stalled
        ? new Promise<never>((_resolve, reject) => (fail = reject))
        : Promise.resolve(isIdentity ? [[MYSQL_8_IDENTITY], []] : [[MYSQL_8_CAPABILITY], []]);
    });
    return { connection, fail: (reason: unknown) => fail(reason) };
  }

  it.each([
    ["identity query", "identity", 1],
    ["capability query", "capability", 2],
  ])(
    "a stalled %s times out, the connection is destroyed and its late rejection is handled",
    async (_label, phase, queryCount) => {
      const { connection, fail } = stalledConnection(phase as "identity" | "capability");
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        const startedAt = Date.now();
        const error = await guardError(previewEnv(), {
          createConnection: resolvedFactory(connection),
          timeoutMs: 20,
        });
        expect(error.message).toMatch(new RegExp(`${phase} query timed out after 20ms\\.$`));
        expect(Date.now() - startedAt).toBeLessThan(2_000);
        expect(connection.query).toHaveBeenCalledTimes(queryCount);
        expect(connection.destroy).toHaveBeenCalledTimes(1);

        // The query settles AFTER its phase timed out: the rejection must
        // surface nowhere (vitest fails the run on an unhandled one) and
        // must not change the outcome already reported.
        fail(new Error(`late ${phase} failure ${PASSWORD}`));
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(unhandled).toEqual([]);
        expect(error.message).toMatch(new RegExp(`${phase} query timed out after 20ms\\.$`));
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    }
  );

  it("a connection that resolves AFTER the connect timeout is destroyed instead of leaking", async () => {
    let release!: (connection: FakeConnection) => void;
    const createConnection = vi.fn(
      () => new Promise<FakeConnection>((resolve) => (release = resolve))
    );
    const error = await guardError(previewEnv(), { createConnection, timeoutMs: 20 });
    expect(error.message).toMatch(/connection timed out after 20ms\.$/);

    const late = fakeConnection();
    release(late);
    await vi.waitFor(() => expect(late.destroy).toHaveBeenCalledTimes(1));
    expect(late.query).not.toHaveBeenCalled();
  });

  it("a connection promise that REJECTS after the connect timeout leaves nothing unhandled", async () => {
    let fail!: (reason: unknown) => void;
    const createConnection = vi.fn(
      () => new Promise<PreviewLiveConnection>((_resolve, reject) => (fail = reject))
    );
    await guardError(previewEnv(), { createConnection, timeoutMs: 20 });
    fail(new Error(`late ${PASSWORD}`));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("a connection without destroy() is closed with a bounded end()", async () => {
    const connection = connectionWithoutDestroy();
    const startedAt = Date.now();
    await expect(
      runPreviewIdentityGuard(previewEnv(), { createConnection: async () => connection })
    ).resolves.toBeUndefined();
    expect(connection.end).toHaveBeenCalledTimes(1);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("a hanging end() on a connection without destroy() cannot block startup", async () => {
    const connection = connectionWithoutDestroy();
    connection.end.mockImplementation(() => new Promise<void>(() => {}));
    const startedAt = Date.now();
    await expect(
      runPreviewIdentityGuard(previewEnv(), {
        createConnection: async () => connection,
        timeoutMs: 20,
      })
    ).resolves.toBeUndefined();
    expect(connection.end).toHaveBeenCalledTimes(1);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("a failing end() on a connection without destroy() never masks the verification outcome", async () => {
    const connection = connectionWithoutDestroy();
    connection.query.mockImplementation(async (sqlText: string) =>
      sqlText.includes("VERSION()")
        ? [[{ ...MYSQL_8_IDENTITY, current_database: "ipenovel_staging" }], []]
        : [[MYSQL_8_CAPABILITY], []]
    );
    connection.end.mockRejectedValue(new Error(`end failed ${PASSWORD}`));
    const error = await guardError(previewEnv(), { createConnection: async () => connection });
    expect(error.message).toMatch(/live session database "ipenovel_staging" does not match/);
    expect(connection.end).toHaveBeenCalledTimes(1);
  });

  it("a failing destroy() never masks the verification outcome", async () => {
    const mismatch = serverAs({ current_database: "ipenovel_staging" });
    mismatch.destroy.mockImplementation(() => {
      throw new Error("destroy failed");
    });
    const failure = await guardError(previewEnv(), { createConnection: resolvedFactory(mismatch) });
    expect(failure.message).toMatch(/live session database "ipenovel_staging" does not match/);

    const healthy = fakeConnection();
    healthy.destroy.mockImplementation(() => {
      throw new Error("destroy failed");
    });
    await expect(
      runPreviewIdentityGuard(previewEnv(), { createConnection: resolvedFactory(healthy) })
    ).resolves.toBeUndefined();
  });
});

describe("default driver factory - the production connection path, no injected factory", () => {
  it("connects through the real mysql2/promise module with the URL's decoded options", async () => {
    const connection = fakeConnection();
    const spy = vi
      .spyOn(mysqlPromise, "createConnection")
      .mockResolvedValue(connection as unknown as mysqlPromise.Connection);

    // "%40" decodes to "@" - the credential handed to the driver must be decoded.
    const url = `mysql://${USER}:p%40ss@127.0.0.1:13307/${PREVIEW_EXPECTED_DATABASE}`;
    await expect(runPreviewIdentityGuard(previewEnv({}, url), { timeoutMs: 5_000 })).resolves.toBeUndefined();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({
      host: "127.0.0.1",
      port: 13307,
      user: USER,
      password: "p@ss",
      database: PREVIEW_EXPECTED_DATABASE,
      connectTimeout: 5_000,
    });
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it("reports a real-driver rejection by its code, never its message", async () => {
    vi.spyOn(mysqlPromise, "createConnection").mockRejectedValue(
      Object.assign(new Error(`Access denied for user '${USER}'@'10.0.0.5' (using password: YES)`), {
        code: "ER_ACCESS_DENIED_ERROR",
      })
    );
    const error = await guardError(previewEnv({}, loopbackUrl()));
    expect(error.message).toMatch(/live connection failed \(driver error code ER_ACCESS_DENIED_ERROR\)\.$/);
    expectSecretFree(error.message);
  });

  /**
   * The untouched `mysql2/promise` driver, end to end. The port was bound a
   * moment ago and released, so nothing listens there: the driver gets a real
   * ECONNREFUSED (or, on a host that blackholes loopback, a real timeout) -
   * both must surface as ONE sanitized fail-closed error. No database and no
   * remote host is ever contacted.
   */
  it("the untouched mysql2/promise driver fails closed against a closed loopback port", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(port).toBeGreaterThan(0);

    const startedAt = Date.now();
    const error = await guardError(previewEnv({}, loopbackUrl(port)), { timeoutMs: 3_000 });
    expect(error.message).toMatch(/live connection failed \((driver error code [A-Z_]+|unknown driver error)\)\.$/);
    expect(error.message).not.toContain("ECONNREFUSED 127.0.0.1");
    expectSecretFree(error.message);
    expect(error.message).not.toContain(String(port));
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  }, 20_000);
});

describe("artifact build contract - the identity fixed at build time (IPE-135-R33)", () => {
  const PROD_URL = `mysql://${USER}:${PASSWORD}@10.0.0.1:3306/ipenovel_prod`;
  /** An environment that carries NO preview marker of any kind. */
  const noMarkerEnv: Env = { [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: "production", DATABASE_URL: PROD_URL };
  const contracted = evaluateBuildContract({
    compiledBuildTarget: "preview-pr135",
    manifestText: '{"buildTarget":"preview-pr135"}',
  });

  it("the reconciled contract is what the guard consumes: it alone is a marker", () => {
    expect(contracted).toEqual({ buildTarget: "preview-pr135", problems: [] });
    expect(evaluatePreviewActivation(noMarkerEnv)).toEqual({ active: false, markers: [] });
    expect(evaluatePreviewActivation(noMarkerEnv, contracted)).toEqual({
      active: true,
      markers: ["BUILD_CONTRACT"],
    });
  });

  it("a contracted artifact engages the guard with EVERY environment marker missing, and fails closed before connecting", async () => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(noMarkerEnv, { buildContract: contracted, createConnection });
    expect(error.message).toMatch(
      /DEPLOYMENT_ENVIRONMENT is "production" but a guarded PR #135 preview requires exactly "preview"/
    );
    expect(error.message).toMatch(/targets database "ipenovel_prod"/);
    expect(error.message).toMatch(/outside the approved preview topology/);
    expect(error.message).toMatch(/PREVIEW_DB_FINGERPRINT is missing/);
    expectSecretFree(error.message);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["misspelled", "prevew"],
    ["production-staging", "production-staging"],
  ])("a contracted artifact requires DEPLOYMENT_ENVIRONMENT to be exactly preview (found %s)", async (_label, environment) => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(
      { DATABASE_URL: PROD_URL, [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: environment },
      { buildContract: contracted, createConnection }
    );
    expect(error.message).toMatch(
      /DEPLOYMENT_ENVIRONMENT (is missing|is "prevew"|is "production-staging" but a guarded PR #135 preview requires)/
    );
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("a complete, valid production-staging environment does not turn a contracted artifact into staging", async () => {
    const stagingUrl = `mysql://${USER}:${PASSWORD}@10.0.0.1:3306/ipenovel_staging`;
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(
      {
        [PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]: "production-staging",
        DATABASE_URL: stagingUrl,
        PRODUCTION_STAGING_DB_FINGERPRINT: databaseIdentityFingerprint(stagingUrl),
        PRODUCTION_DB_FINGERPRINT: databaseIdentityFingerprint(PROD_URL),
      },
      { buildContract: contracted, createConnection }
    );
    expect(error.message).toMatch(/DEPLOYMENT_ENVIRONMENT is "production-staging" but a guarded PR #135 preview requires/);
    expect(error.message).toMatch(/targets database "ipenovel_staging"/);
    expectSecretFree(error.message);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("with a valid preview configuration a contracted artifact verifies the live identity and names the contract in its success line", async () => {
    const connection = fakeConnection();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(
      runPreviewIdentityGuard(previewEnv(), {
        buildContract: contracted,
        createConnection: resolvedFactory(connection),
      })
    ).resolves.toBeUndefined();
    expect(connection.query).toHaveBeenCalledTimes(2);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    // Provisioning can tell from the boot log that the deployed artifact is
    // really the contracted build.
    expect(log.mock.calls[0][0]).toBe(
      `[preview-identity] verified live database identity "${PREVIEW_EXPECTED_DATABASE}" on MySQL 8 ` +
        '(artifact contract "preview-pr135") before startup migrations.'
    );
  });

  it("an environment-marker-only engagement keeps its original success line (no contract suffix)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await runPreviewIdentityGuard(previewEnv(), { createConnection: resolvedFactory(fakeConnection()) });
    expect(log.mock.calls[0][0]).toBe(
      `[preview-identity] verified live database identity "${PREVIEW_EXPECTED_DATABASE}" on MySQL 8 before startup migrations.`
    );
  });

  it.each([
    [
      "manifest missing next to a contracted bundle",
      evaluateBuildContract({ compiledBuildTarget: "preview-pr135", manifestText: null }),
      /the build manifest "build-target\.json" is missing for an artifact built with target "preview-pr135"/,
    ],
    [
      "truncated manifest",
      evaluateBuildContract({ compiledBuildTarget: "preview-pr135", manifestText: '{"buildTarget":"preview-pr135",' }),
      /build manifest "build-target\.json" is unreadable or malformed/,
    ],
    [
      "manifest naming an unknown target",
      evaluateBuildContract({ compiledBuildTarget: "preview-pr135", manifestText: '{"buildTarget":"preview-pr999"}' }),
      /build manifest "build-target\.json" is unreadable or malformed/,
    ],
    [
      "contracted manifest next to a bundle built without a target",
      evaluateBuildContract({ compiledBuildTarget: "", manifestText: '{"buildTarget":"preview-pr135"}' }),
      /declares build target "preview-pr135" but this artifact was built without a build target/,
    ],
    [
      "manifest with extra keys",
      evaluateBuildContract({ compiledBuildTarget: "preview-pr135", manifestText: '{"buildTarget":"preview-pr135","note":"x"}' }),
      /build manifest "build-target\.json" is unreadable or malformed/,
    ],
  ])(
    "an inconsistent artifact (%s) fails closed on the artifact problem first - even with a valid preview configuration",
    async (_label, buildContract, expected) => {
      const createConnection = rejectedFactory(new Error("must not be called"));
      const error = await guardError(previewEnv(), { buildContract, createConnection });
      expect(buildContract.buildTarget).toBeNull();
      expect(error.message).toMatch(/^\[preview-identity\] preview configuration failed closed: the build manifest/);
      expect(error.message).toMatch(expected);
      expect(createConnection).not.toHaveBeenCalled();
    }
  );

  it("an inconsistent artifact is fatal for a production environment too - it is not treated as \"generic\"", async () => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError(noMarkerEnv, {
      buildContract: evaluateBuildContract({ compiledBuildTarget: "", manifestText: "garbage" }),
      createConnection,
    });
    expect(error.message).toMatch(/the build manifest "build-target\.json" is unreadable or malformed/);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it.each([
    ["preview-pr135", "preview-pr135"],
    ["empty", ""],
  ])("the runtime environment cannot ADD an identity: IPE_BUILD_TARGET=%j in the environment is ignored", async (_label, runtimeValue) => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    await expect(runPreviewIdentityGuard({ ...noMarkerEnv, IPE_BUILD_TARGET: runtimeValue })).resolves.toBeUndefined();
    expect(createConnection).not.toHaveBeenCalled();
    // The evaluation never reads that variable.
    expect(evaluatePreviewIdentityConfig({ ...noMarkerEnv, IPE_BUILD_TARGET: runtimeValue })).toMatchObject({
      active: false,
      problems: [],
    });
  });

  it("the runtime environment cannot REMOVE an identity either", async () => {
    const createConnection = rejectedFactory(new Error("must not be called"));
    const error = await guardError({ ...noMarkerEnv, IPE_BUILD_TARGET: "" }, { buildContract: contracted, createConnection });
    expect(error.message).toMatch(/DEPLOYMENT_ENVIRONMENT is "production" but a guarded PR #135 preview requires/);
  });

  describe("the contract the server loads for itself (the manifest next to the executable)", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), "ipe-build-contract-"));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const manifestUrl = () => pathToFileURL(path.join(dir, "build-target.json"));

    it("no manifest means a generic artifact", () => {
      expect(loadServerBuildContract(manifestUrl())).toEqual({ buildTarget: null, problems: [] });
    });

    it("a valid manifest declares the contract", () => {
      writeFileSync(manifestUrl(), '{"buildTarget":"preview-pr135"}');
      expect(loadServerBuildContract(manifestUrl())).toEqual({ buildTarget: "preview-pr135", problems: [] });
    });

    it("a malformed manifest is an integrity problem, never an absence", () => {
      writeFileSync(manifestUrl(), '{"buildTarget":"preview-pr135"');
      const contract = loadServerBuildContract(manifestUrl());
      expect(contract.buildTarget).toBeNull();
      expect(contract.problems.join(" ")).toMatch(/unreadable or malformed/);
    });

    it("a manifest that cannot be read at all is an integrity problem too", () => {
      // A directory in place of the file: readFileSync fails on every platform.
      mkdirSync(manifestUrl());
      const contract = loadServerBuildContract(manifestUrl());
      expect(contract.buildTarget).toBeNull();
      expect(contract.problems).toHaveLength(1);
      expect(contract.problems[0]).toMatch(/could not be read \((EISDIR|EPERM|EACCES|UNKNOWN)\)/);
    });

    it("without arguments the server reads the manifest next to its own module - which in source form does not exist", () => {
      // Under vitest this module is source, not a bundled executable, so the
      // default path is inert. artifactContract.subprocess.test.ts covers the
      // bundled executable, where the same expression resolves to dist/.
      expect(loadServerBuildContract()).toEqual({ buildTarget: null, problems: [] });
    });
  });
});

describe("runPreviewLiveChecks - the live half on a connection the CALLER owns (the migration runner's path)", () => {
  it("runs the same two checks and never closes the caller's connection", async () => {
    const connection = fakeConnection();
    await expect(runPreviewLiveChecks(connection, PREVIEW_EXPECTED_DATABASE)).resolves.toBeUndefined();
    expect(connection.query).toHaveBeenCalledTimes(2);
    expect(connection.query.mock.calls[0][0]).toContain("VERSION()");
    expect(connection.query.mock.calls[1][0]).toContain("REGEXP");
    expect(connection.destroy).not.toHaveBeenCalled();
    expect(connection.end).not.toHaveBeenCalled();
  });

  it.each([
    ["another session database", serverAs({ current_database: "ipenovel_staging" }), /live session database "ipenovel_staging" does not match/],
    ["MariaDB", serverAs({ server_version: "11.4.2-MariaDB", server_version_comment: "MariaDB Server" }), /identifies a non-MySQL engine/],
    ["a server without REGEXP", serverAs({}, { regexp_ok: 0 }), /REGEXP operator is unavailable/],
    ["a database without the utf8mb4 default", serverAs({}, { schema_default_charset: "latin1" }), /default character set is "latin1"/],
  ])("rejects %s with the same reason the server's own connection path reports", async (_label, connection, expected) => {
    const error = await runPreviewLiveChecks(connection, PREVIEW_EXPECTED_DATABASE).then(
      () => {
        throw new Error("expected a rejection");
      },
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(PreviewIdentityGuardError);
    expect((error as Error).message).toMatch(expected);
    expect(connection.destroy).not.toHaveBeenCalled();
  });

  it("reports a rejected query by its code only and leaves the connection to the caller", async () => {
    const connection = fakeConnection();
    connection.query.mockRejectedValue(
      Object.assign(new Error(`Access denied for user '${USER}'@'10.0.0.5' (using password: YES)`), {
        code: "ER_ACCESS_DENIED_ERROR",
      })
    );
    const error = await runPreviewLiveChecks(connection, PREVIEW_EXPECTED_DATABASE).then(
      () => {
        throw new Error("expected a rejection");
      },
      (reason: unknown) => reason as Error
    );
    expect(error.message).toBe("[preview-identity] live identity query failed (driver error code ER_ACCESS_DENIED_ERROR).");
    expectSecretFree(error.message);
    expect(connection.end).not.toHaveBeenCalled();
  });

  it("a query that never settles times out instead of hanging the caller", async () => {
    const connection = fakeConnection();
    connection.query.mockImplementation(() => new Promise(() => {}));
    const startedAt = Date.now();
    const error = await runPreviewLiveChecks(connection, PREVIEW_EXPECTED_DATABASE, 20).then(
      () => {
        throw new Error("expected a rejection");
      },
      (reason: unknown) => reason as Error
    );
    expect(error.message).toBe("[preview-identity] identity query timed out after 20ms.");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });
});

describe("the migration runner's own identity (IPE-135-R34A)", () => {
  // scripts/migrate.mjs reaches the shared implementation through this
  // facade. Bundled as dist/migrate.mjs it carries the artifact's compiled
  // identity; here the module is source, which is the other form the runner
  // takes (`pnpm db:migrate` in a checkout without a build).
  const MANIFEST = '{"buildTarget":"preview-pr135"}';

  it("is SOURCE under vitest: no compiled identity, not a compiled artifact", () => {
    expect(compiledBuildTarget()).toBeUndefined();
    expect(isCompiledArtifact()).toBe(false);
  });

  it("loadMigrationRunnerBuildContract: from source the manifest alone decides - absent, contracted, broken", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ipe-runner-contract-"));
    const manifestUrl = pathToFileURL(path.join(dir, "build-target.json"));
    try {
      expect(loadMigrationRunnerBuildContract({ manifestUrl })).toEqual({ buildTarget: null, problems: [] });
      writeFileSync(path.join(dir, "build-target.json"), MANIFEST);
      expect(loadMigrationRunnerBuildContract({ manifestUrl })).toEqual({ buildTarget: "preview-pr135", problems: [] });
      writeFileSync(path.join(dir, "build-target.json"), "{");
      const broken = loadMigrationRunnerBuildContract({ manifestUrl });
      expect(broken.buildTarget).toBeNull();
      expect(broken.problems).toHaveLength(1);
      expect(broken.problems[0]).toMatch(/unreadable or malformed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a contracted manifest next to the source runner engages the guard through the artifact contract alone", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ipe-runner-contract-"));
    try {
      const manifestUrl = pathToFileURL(path.join(dir, "build-target.json"));
      writeFileSync(path.join(dir, "build-target.json"), MANIFEST);
      const contract = loadMigrationRunnerBuildContract({ manifestUrl });
      const evaluation = evaluatePreviewIdentityConfig({ DATABASE_URL: CONTAINER_URL }, contract);
      expect(evaluation.active).toBe(true);
      expect(evaluation.activation.markers).toEqual(["BUILD_CONTRACT", "DATABASE_URL"]);
      expect(evaluation.problems.join(" ")).toMatch(/DEPLOYMENT_ENVIRONMENT is missing/);
      expect(evaluation.problems.join(" ")).toMatch(/PREVIEW_DB_FINGERPRINT is missing/);
      expect(evaluatePreviewIdentityConfig(previewEnv(), contract).problems).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("boot wiring in server/_core/index.ts", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const startServer = source.slice(source.indexOf("async function startServer("));

  it("imports the guard from this module", () => {
    expect(source).toContain('from "./previewIdentityGuard";');
  });

  it("awaits the guard exactly once, before ensureDatabaseMigrated()", () => {
    expect([...startServer.matchAll(/runPreviewIdentityGuard\(\)/g)]).toHaveLength(1);
    // "await" is what makes a guard rejection stop startup: a bare call
    // would let the rejection slip past while migrations start running.
    const guardAt = startServer.indexOf("await runPreviewIdentityGuard();");
    expect(guardAt).toBeGreaterThan(0);
    const migrateAt = startServer.indexOf("await ensureDatabaseMigrated();");
    expect(migrateAt).toBeGreaterThan(guardAt);
  });

  it("is ONE implementation, shared with the unbundled migration runner", () => {
    // The facade re-exports the shared .mjs module and defines no logic of
    // its own, so the server and scripts/migrate.mjs cannot drift apart.
    const facade = readFileSync(new URL("./previewIdentityGuard.ts", import.meta.url), "utf8");
    expect(facade).toContain('export * from "../../scripts/lib/previewIdentity.mjs";');
    expect(facade).not.toMatch(/^(export )?(async )?function /m);
    expect(facade).not.toMatch(/^export (const|class|let) /m);

    const migrate = readFileSync(new URL("../../scripts/migrate.mjs", import.meta.url), "utf8");
    expect(migrate).toContain('from "./lib/previewIdentity.mjs";');
    expect(migrate).toContain("runPreviewLiveChecks(conn, previewContract.expectedDatabase)");
  });
});

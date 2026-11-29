// PR #135 Preview identity guard (fail-closed) - IPE-135-R14/R15/R23A/R33/R34A.
//
// Purpose: the PR #135 preview runs against a DEDICATED disposable MySQL 8
// database (`ipenovel_preview_pr135` on its own MySQL) that must never be
// shared with Production, Production-Staging, a pre-existing preview
// environment, or the integration-test database. `server/db.ts`'s getDb()
// connects to whatever DATABASE_URL says with no database-name verification,
// and startup migrations then run against that same target - so a
// misconfigured URL would silently migrate the wrong database. This guard
// closes that hole for the PR #135 preview only.
//
// ONE implementation, two entry points. This module is plain JavaScript on
// purpose (no TypeScript, no build step): the server's startup guard
// (server/_core/previewIdentityGuard.ts, awaited by server/_core/index.ts
// before ensureDatabaseMigrated()) and the migration runner
// (scripts/migrate.mjs, bundled by the build as dist/migrate.mjs) both call
// it, so no migration entry point can skip the contract the server enforces.
//
// Activation - what makes this process a guarded PR #135 preview:
//   1. The artifact's own build contract (IPE-135-R23A-R2/R33). An artifact
//      built with IPE_BUILD_TARGET=preview-pr135 carries that identity in its
//      bundles (compile-time constant) and in dist/build-target.json, and the
//      two must agree. Neither can be changed through the runtime environment,
//      so the guard engages for a contracted artifact even when every
//      environment marker below is missing - and an inconsistent artifact
//      (missing, unreadable, malformed or mismatching manifest) is fatal
//      whatever the environment says. See scripts/lib/buildContract.mjs.
//      The server executable and the migration runner each carry that
//      compiled identity, so each verifies it independently (R34A).
//   2. PREVIEW_DB_FINGERPRINT is set to a non-empty value.
//   3. DATABASE_URL names the dedicated database `ipenovel_preview_pr135`.
// Any one of them engages the guard, and once engaged it cannot be switched
// off: a missing or misspelled DEPLOYMENT_ENVIRONMENT is itself a fatal
// configuration problem. A deployment with neither a contract nor an
// environment marker is not a PR #135 preview and is left untouched, so
// Production, Production-Staging and pre-existing `DEPLOYMENT_ENVIRONMENT=
// preview` deployments boot exactly as before.
// (Before R23A the environment value alone engaged the guard, which also
// captured preview-labelled deployments that are not the PR #135 preview.)
//
// Configuration checks - all fail closed, all before any connection:
//   - DEPLOYMENT_ENVIRONMENT exactly "preview".
//   - DATABASE_URL present and a parseable MySQL URL.
//   - Database name EXACTLY `ipenovel_preview_pr135`.
//   - Host inside the approved topology: the preview MySQL container by its
//     exact name, or a loopback address. Every other host is rejected.
//   - PREVIEW_DB_FINGERPRINT: the operator-approved SHA-256 database identity
//     (protocol//host:port/database - the same scheme
//     assertProductionStagingDatabaseIsolation uses) must be present, valid,
//     and equal to the identity derived from DATABASE_URL. It pins the exact
//     host/port/database that provisioning approved.
//
// Live checks - see runPreviewLiveChecks: the server-side session database
// must be the preview database, the server must be MySQL 8 (Community,
// Enterprise or Cluster Community Server), and the capabilities the preview
// relies on must be present. MariaDB 10/11, older/newer majors, MySQL-compatible
// engines (TiDB, Aurora, Percona ...) and any server whose type cannot be
// verified are rejected. Every phase is bounded by a timeout, a connection
// that resolves after its phase timed out is destroyed instead of leaking, and
// the server's short-lived connection is torn down on success, failure and
// timeout alike.
//
// Secret hygiene: messages carry only fixed text, the expected database name,
// and identifier-like values. The connection string, username and password are
// never included, the server's version comment is never echoed, and a driver
// error is reported by its whitelisted error CODE only - never by its message,
// which can quote the account or host that was rejected. Because a guard
// message is complete and sanitized by construction, both callers print it
// as-is (the server's startup handler in index.ts bypasses the generic error
// sanitizer for PreviewIdentityGuardError, which would otherwise cut the list
// of reasons short).
//
// Bypass prevention (defense in depth, IPE-135-R13):
//   1. index.ts awaits this guard before ensureDatabaseMigrated().
//   2. The migration runner runs the same checks itself: configuration before
//      it connects, live identity before it requests the migration lock.
//   3. A built artifact migrates ONLY through the migration runner that was
//      built with it (dist/migrate.mjs): the server never resolves another
//      script, and scripts/migrate.mjs hands over to that runner whenever the
//      checkout contains a build (R34A).
//   4. The preview database user is granted privileges ONLY on
//      `ipenovel_preview_pr135.*`, so a migration aimed at another database
//      fails at the SQL privilege layer.
//   5. Provisioning allows exactly one deploy path for this app.

import mysqlPromise from "mysql2/promise";
import {
  databaseIdentityFingerprint,
  normalizeDatabaseIdentityFingerprint,
} from "./databaseIdentity.mjs";
import {
  BUILD_MANIFEST_NAME,
  NO_BUILD_CONTRACT,
  loadBuildContract,
  PREVIEW_BUILD_TARGET,
} from "./buildContract.mjs";

// Re-exported for callers (the guard's tests, scripts/migrate.mjs and the
// server's migration bootstrap) so that the artifact's file names and the
// "no build contract" value are spelled the same everywhere.
export { NO_BUILD_CONTRACT };
export {
  BUILD_BANNER_PREFIX,
  BUILD_COMPONENT_MIGRATION_RUNNER,
  BUILD_COMPONENT_SERVER,
  BUILD_MANIFEST_NAME,
  BUNDLED_MIGRATION_RUNNER_NAME,
  BUNDLED_SERVER_NAME,
  readBuildBanner,
} from "./buildContract.mjs";

export const PREVIEW_ENVIRONMENT = "preview";
export const PREVIEW_EXPECTED_DATABASE = "ipenovel_preview_pr135";
/** Env var holding the operator-approved SHA-256 database identity. */
export const PREVIEW_DB_FINGERPRINT_ENV = "PREVIEW_DB_FINGERPRINT";
export const PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV = "DEPLOYMENT_ENVIRONMENT";
/**
 * The ONLY non-loopback MySQL host of the approved PR #135 preview topology:
 * the preview app's own MySQL container, reachable on the app's private
 * network. The name comes from the reviewed provisioning design
 * (IPE-135-R13) and is NOT assumed to resolve - container DNS exists only
 * once the app and its MySQL share a network - so a loopback address is an
 * equally approved topology, and an unresolvable name is a fail-closed
 * connection error, never a reason to relax the check.
 */
export const PREVIEW_MYSQL_CONTAINER_HOST = "ipenovel-preview-pr135-mysql8";
/** No migration states a charset: new tables inherit the database default. */
export const PREVIEW_REQUIRED_SCHEMA_CHARSET = "utf8mb4";
/** Marker label used when the guard is engaged by the artifact's build contract. */
export const BUILD_CONTRACT_MARKER = "BUILD_CONTRACT";

/**
 * Compile-time build identity. scripts/build-server.mjs replaces this
 * identifier with a string literal (esbuild `define`) when it bundles the
 * server: "" for a generic build, a target such as "preview-pr135" for a
 * contracted one. Anywhere else - vitest, tsx, the unbundled
 * scripts/migrate.mjs - the identifier does not exist, which means "no
 * compiled identity" (the manifest alone then decides, see buildContract.mjs).
 */
const COMPILED_BUILD_TARGET =
  typeof __IPE_BUILD_TARGET__ === "undefined" ? undefined : __IPE_BUILD_TARGET__;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** True only for the approved container hostname or a loopback address. */
export function isApprovedPreviewMysqlHost(hostname) {
  // The WHATWG URL parser keeps the brackets on IPv6 literals ("[::1]").
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === PREVIEW_MYSQL_CONTAINER_HOST || LOOPBACK_HOSTS.has(host);
}

const SAFE_IDENTIFIER = /^[A-Za-z0-9_.:+~-]{1,64}$/;

/**
 * The only kind of value allowed into an error message besides fixed text:
 * a short identifier-like token. Anything else - a URL path with unexpected
 * characters, a string the database server sent - becomes "<redacted>", so
 * no value taken from configuration or the network can carry a credential
 * into the logs.
 */
function printable(value) {
  return typeof value === "string" && SAFE_IDENTIFIER.test(value) ? value : "<redacted>";
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    // Malformed percent-encoding must not escape as a URIError.
    return null;
  }
}

function parseMysqlUrl(databaseUrl) {
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    return null;
  }
  if (!["mysql:", "mysql2:", "mariadb:"].includes(url.protocol.toLowerCase())) {
    return null;
  }
  const database = decode(url.pathname.replace(/^\/+/, ""));
  const user = decode(url.username);
  const password = decode(url.password);
  const port = Number(url.port || "3306");
  if (!url.hostname || !database || user === null || password === null) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port,
    database,
    user,
    password,
  };
}

/**
 * Decides whether this process is a guarded PR #135 preview. Deliberately
 * independent of DEPLOYMENT_ENVIRONMENT: the environment value is asserted
 * later, once the guard has engaged. Pure - never touches the network or
 * the file system (the caller reads the build contract, see loadBuildContract).
 *
 * @param {Record<string, string | undefined>} env
 * @param {import("./buildContract.mjs").BuildContract} [buildContract]
 */
export function evaluatePreviewActivation(env = process.env, buildContract = NO_BUILD_CONTRACT) {
  const markers = [];
  // An inconsistent artifact is a contract failure in its own right: it
  // engages the guard so that the failure is reported and the boot stops,
  // whatever the environment says.
  if (buildContract.problems.length > 0 || buildContract.buildTarget === PREVIEW_BUILD_TARGET) {
    markers.push(BUILD_CONTRACT_MARKER);
  }
  if (env[PREVIEW_DB_FINGERPRINT_ENV]?.trim()) markers.push(PREVIEW_DB_FINGERPRINT_ENV);
  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  if (databaseUrl && parseMysqlUrl(databaseUrl)?.database === PREVIEW_EXPECTED_DATABASE) {
    markers.push("DATABASE_URL");
  }
  return { active: markers.length > 0, markers };
}

/**
 * Pure evaluation of the preview identity configuration. Never touches the
 * network; runPreviewIdentityGuard treats any `problems` as fatal BEFORE a
 * connection is attempted. Artifact integrity problems come first.
 *
 * @param {Record<string, string | undefined>} env
 * @param {import("./buildContract.mjs").BuildContract} [buildContract]
 */
export function evaluatePreviewIdentityConfig(env = process.env, buildContract = NO_BUILD_CONTRACT) {
  const expectedDatabase = PREVIEW_EXPECTED_DATABASE;
  const databaseUrl = env.DATABASE_URL?.trim() ?? "";

  const activation = evaluatePreviewActivation(env, buildContract);
  if (!activation.active) {
    return { active: false, problems: [], expectedDatabase, databaseUrl, activation, buildContract };
  }
  const problems = [...buildContract.problems];

  const environment = env[PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]?.trim().toLowerCase() ?? "";
  if (!environment) {
    problems.push(
      `${PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV} is missing: a guarded PR #135 preview must set it to exactly "${PREVIEW_ENVIRONMENT}".`
    );
  } else if (environment !== PREVIEW_ENVIRONMENT) {
    problems.push(
      `${PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV} is "${printable(environment)}" but a guarded PR #135 preview requires exactly "${PREVIEW_ENVIRONMENT}".`
    );
  }

  const parsed = databaseUrl ? parseMysqlUrl(databaseUrl) : null;
  if (!databaseUrl) {
    problems.push("DATABASE_URL is missing for a guarded PR #135 preview.");
  } else if (!parsed) {
    problems.push("DATABASE_URL is not a parseable MySQL URL with a host, port and database name.");
  }

  if (parsed) {
    if (parsed.database !== expectedDatabase) {
      problems.push(
        `DATABASE_URL targets database "${printable(parsed.database)}" but the PR #135 preview requires "${expectedDatabase}".`
      );
    }
    if (!isApprovedPreviewMysqlHost(parsed.host)) {
      problems.push(
        "DATABASE_URL host is outside the approved preview topology (the preview MySQL container or a loopback address)."
      );
    }
  }

  const rawFingerprint = env[PREVIEW_DB_FINGERPRINT_ENV]?.trim() ?? "";
  const approvedFingerprint = normalizeDatabaseIdentityFingerprint(rawFingerprint);
  if (!rawFingerprint) {
    problems.push(`${PREVIEW_DB_FINGERPRINT_ENV} is missing for a guarded PR #135 preview.`);
  } else if (!approvedFingerprint) {
    problems.push(
      `${PREVIEW_DB_FINGERPRINT_ENV} is malformed (expected a 64-character SHA-256 hex digest).`
    );
  } else if (databaseUrl) {
    let actualFingerprint = "";
    try {
      actualFingerprint = databaseIdentityFingerprint(databaseUrl);
    } catch {
      // Unprintable URL: reported below as an identity that cannot be derived.
    }
    if (!actualFingerprint) {
      problems.push("could not derive a database identity fingerprint from DATABASE_URL.");
    } else if (actualFingerprint !== approvedFingerprint) {
      problems.push("DATABASE_URL does not match the approved preview database fingerprint.");
    }
  }

  return { active: true, problems, expectedDatabase, databaseUrl, activation, buildContract };
}

export class PreviewIdentityGuardError extends Error {
  constructor(message) {
    super(message);
    this.name = "PreviewIdentityGuardError";
  }
}

// Engines that answer on the MySQL protocol but are not MySQL itself.
const NON_MYSQL_ENGINE_MARKERS =
  /\b(mariadb|tidb|aurora|percona|proxysql|galera|columnstore|infobright|myrocks|singlestore|memsql)\b/i;
// 8.<minor>.<patch> plus a build suffix made only of plain build characters.
const MYSQL_8_VERSION = /^8\.(\d{1,3})\.(\d{1,4})([A-Za-z0-9.+-]{0,48})$/;
// The version comment of a real MySQL server, e.g. "MySQL Community Server - GPL".
const MYSQL_SERVER_COMMENT =
  /^MySQL (?:Community Server|Enterprise Server|Cluster Community Server)(?: - (?:GPL|Commercial|Advanced))?\.?$/i;

/**
 * Pure verdict on a server's self-reported identity. Only MySQL 8 built by
 * MySQL itself passes: MariaDB 10/11, MySQL 5.7 and 9.x, MySQL-compatible
 * engines (TiDB, Aurora, Percona, ...) and any server whose type cannot be
 * verified are rejected. The verdict quotes at most the VERSION() string,
 * never the version comment.
 *
 * @returns {{ ok: boolean, reason?: string }}
 */
export function evaluateMysqlServerIdentity(version, versionComment) {
  if (typeof version !== "string" || !version.trim()) {
    return { ok: false, reason: "the server did not report its version" };
  }
  const reported = version.trim();
  if (NON_MYSQL_ENGINE_MARKERS.test(reported)) {
    return {
      ok: false,
      reason: `server VERSION() "${printable(reported)}" identifies a non-MySQL engine; the PR #135 preview requires MySQL 8`,
    };
  }
  if (!MYSQL_8_VERSION.test(reported)) {
    return {
      ok: false,
      reason: `server VERSION() "${printable(reported)}" is not MySQL 8 (expected 8.<minor>.<patch>)`,
    };
  }
  const comment = typeof versionComment === "string" ? versionComment.trim() : "";
  if (!comment || NON_MYSQL_ENGINE_MARKERS.test(comment) || !MYSQL_SERVER_COMMENT.test(comment)) {
    return {
      ok: false,
      reason:
        "the server version comment does not identify MySQL (Community, Enterprise or Cluster Community) Server, so the engine type cannot be verified",
    };
  }
  return { ok: true };
}

/**
 * A connection the live checks can use: `mysql2/promise`'s Connection and the
 * promise wrapper of a callback-API connection both qualify (query() resolves
 * to `[rows, fields]`).
 *
 * @typedef {object} PreviewLiveConnection
 * @property {(sql: string) => Promise<unknown>} query
 * @property {() => Promise<void>} end
 * @property {() => void} [destroy]
 */

/**
 * @typedef {import("mysql2/promise").ConnectionOptions} PreviewConnectionOptions
 * @typedef {(options: PreviewConnectionOptions) => Promise<PreviewLiveConnection>} PreviewConnectionFactory
 */

/**
 * The real driver: `mysql2/promise`, whose query()/end() return promises.
 * (The callback API under "mysql2" returns nothing awaitable from query().)
 * @type {PreviewConnectionFactory}
 */
const createMySqlPromiseConnection = (options) => mysqlPromise.createConnection(options);

const SAFE_DRIVER_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Describes a driver error WITHOUT its message. MySQL driver messages can
 * quote the account, host or address that was rejected ("Access denied for
 * user 'x'@'y' (using password: YES)"), so only an error CODE made of plain
 * uppercase identifier characters is ever forwarded; sqlMessage, host,
 * address and config are never read.
 */
function describeDriverError(error) {
  const code = /** @type {{ code?: unknown } | null} */ (error)?.code;
  return typeof code === "string" && SAFE_DRIVER_ERROR_CODE.test(code)
    ? `driver error code ${code}`
    : "unknown driver error";
}

function timeoutError(phase, timeoutMs) {
  return new PreviewIdentityGuardError(`[preview-identity] ${phase} timed out after ${timeoutMs}ms.`);
}

/** Resolves with `promise`, or rejects with a guard timeout - whichever first. */
async function settleWithin(promise, timeoutMs, phase) {
  let timer;
  try {
    // Promise.race attaches handlers to BOTH inputs, so a rejection that
    // arrives after the timeout can never surface as unhandled.
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeoutError(phase, timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Guarantees the socket is closed and never throws. destroy() is synchronous
 * and forceful - exactly right when the server is unresponsive, which is
 * when the guard times out; end() is only used for a connection that has no
 * destroy(). The result is swallowed on purpose: teardown must not mask the
 * verification outcome or leave a rejection behind.
 */
function disposeConnection(connection, timeoutMs) {
  return Promise.resolve()
    .then(async () => {
      if (typeof connection.destroy === "function") {
        connection.destroy();
        return;
      }
      await settleWithin(Promise.resolve(connection.end()), timeoutMs, "connection cleanup");
    })
    .catch(() => undefined);
}

/** mysql2 resolves `query()` to `[rows, fields]`; accepts the bare rows too. */
function firstRow(raw) {
  const rows = Array.isArray(raw) ? raw[0] : raw;
  const row = Array.isArray(rows) ? rows[0] : rows;
  return row && typeof row === "object" ? row : {};
}

/**
 * @param {string} databaseUrl
 * @param {number} connectTimeoutMs
 * @returns {PreviewConnectionOptions | null}
 */
function buildConnectionOptions(databaseUrl, connectTimeoutMs) {
  const parsed = parseMysqlUrl(databaseUrl);
  if (!parsed) return null;
  return {
    host: parsed.host,
    port: parsed.port,
    user: parsed.user,
    password: parsed.password,
    database: parsed.database,
    connectTimeout: connectTimeoutMs,
  };
}

const IDENTITY_SQL =
  "SELECT DATABASE() AS current_database, VERSION() AS server_version, @@version_comment AS server_version_comment";
// The REGEXP operator in the runtime's own expression shape (server/db.ts's
// sale-mode CASE uses `value REGEXP '^[0-9]+$'`), and the schema default
// charset that every migration-created table inherits.
const CAPABILITY_SQL =
  "SELECT (CASE WHEN '12' REGEXP '^[0-9]+$' THEN 1 ELSE 0 END) AS regexp_ok, " +
  "(SELECT DEFAULT_CHARACTER_SET_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()) AS schema_default_charset";

/**
 * The live half of the guard, on a connection the CALLER owns (it is never
 * closed here): the server-side session database must be `expectedDatabase`,
 * the server must be MySQL 8, and the capabilities the preview relies on must
 * be present. Each query is bounded by `timeoutMs`. Throws a
 * PreviewIdentityGuardError - always sanitized - on any failure.
 *
 * Shared by the server (on a short-lived connection of its own, see
 * verifyLivePreviewDatabaseIdentity) and by scripts/migrate.mjs (on the very
 * connection it is about to migrate with, before it requests the lock).
 *
 * @param {PreviewLiveConnection} connection
 * @param {string} expectedDatabase
 * @param {number} [timeoutMs]
 */
export async function runPreviewLiveChecks(connection, expectedDatabase, timeoutMs = 10_000) {
  try {
    const raw = await settleWithin(connection.query(IDENTITY_SQL), timeoutMs, "identity query");
    const row = firstRow(raw);
    const actualDatabase = typeof row.current_database === "string" ? row.current_database : "";
    if (actualDatabase !== expectedDatabase) {
      throw new PreviewIdentityGuardError(
        `[preview-identity] live session database "${printable(actualDatabase)}" does not match the expected preview database "${expectedDatabase}".`
      );
    }
    const identity = evaluateMysqlServerIdentity(row.server_version, row.server_version_comment);
    if (!identity.ok) {
      throw new PreviewIdentityGuardError(`[preview-identity] ${identity.reason}.`);
    }
  } catch (error) {
    if (error instanceof PreviewIdentityGuardError) throw error;
    throw new PreviewIdentityGuardError(
      `[preview-identity] live identity query failed (${describeDriverError(error)}).`
    );
  }

  try {
    const raw = await settleWithin(connection.query(CAPABILITY_SQL), timeoutMs, "capability query");
    const row = firstRow(raw);
    if (Number(row.regexp_ok) !== 1) {
      throw new PreviewIdentityGuardError(
        "[preview-identity] the MySQL REGEXP operator is unavailable or returned an unexpected result on this server."
      );
    }
    const reportedCharset =
      typeof row.schema_default_charset === "string" ? row.schema_default_charset.trim().toLowerCase() : "";
    if (reportedCharset !== PREVIEW_REQUIRED_SCHEMA_CHARSET) {
      // "not reported" for NULL/an absent column; a value that is reported
      // but unprintable is redacted like any other network-sourced string.
      const shownCharset = reportedCharset ? `"${printable(reportedCharset)}"` : "not reported";
      throw new PreviewIdentityGuardError(
        `[preview-identity] the preview database default character set is ${shownCharset} but the preview migrations require "${PREVIEW_REQUIRED_SCHEMA_CHARSET}".`
      );
    }
  } catch (error) {
    if (error instanceof PreviewIdentityGuardError) throw error;
    throw new PreviewIdentityGuardError(
      `[preview-identity] live capability query failed (${describeDriverError(error)}).`
    );
  }
}

/**
 * Live identity verification over ONE short-lived connection: connects to
 * DATABASE_URL's host with the URL's decoded credentials, runs
 * runPreviewLiveChecks, and tears the connection down whichever way
 * verification ends.
 *
 * @param {{ databaseUrl: string, expectedDatabase: string, createConnection: PreviewConnectionFactory, timeoutMs?: number }} deps
 */
export async function verifyLivePreviewDatabaseIdentity(deps) {
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const options = buildConnectionOptions(deps.databaseUrl, timeoutMs);
  if (!options) {
    throw new PreviewIdentityGuardError(
      "[preview-identity] DATABASE_URL is not a parseable MySQL URL with a host, port and database name."
    );
  }

  let settled = false;
  // Promise.resolve().then(...) turns a factory that throws synchronously
  // into a rejection handled like any other connection failure.
  const pending = Promise.resolve().then(() => deps.createConnection(options));
  const guarded = pending.then((connection) => {
    // Late resolution: this phase already timed out, so the connection
    // nobody is waiting for any more is closed right here.
    if (settled) disposeConnection(connection, timeoutMs);
    return connection;
  });

  let connection;
  try {
    connection = await settleWithin(guarded, timeoutMs, "connection");
    settled = true;
  } catch (error) {
    settled = true;
    if (error instanceof PreviewIdentityGuardError) throw error;
    throw new PreviewIdentityGuardError(
      `[preview-identity] live connection failed (${describeDriverError(error)}).`
    );
  }

  try {
    await runPreviewLiveChecks(connection, deps.expectedDatabase, timeoutMs);
  } finally {
    await disposeConnection(connection, timeoutMs);
  }
}

/**
 * The manifest written next to the bundled server executable
 * (dist/build-target.json in a deployed artifact). Evaluated where this module
 * ends up: inside the bundle that is the executable itself.
 */
export function serverBuildManifestUrl() {
  return new URL(`./${BUILD_MANIFEST_NAME}`, import.meta.url);
}

/** True when the deployment labels itself "preview" (any case, padded). */
function isPreviewLabelled(env) {
  return env[PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV]?.trim().toLowerCase() === PREVIEW_ENVIRONMENT;
}

/**
 * Reads the artifact's build contract for the server: its compiled identity
 * reconciled with the manifest next to the executable. Neither input comes
 * from the environment.
 *
 * @param {URL | string} [manifestUrl]  Test seam; defaults to the bundled executable's own directory.
 * @param {string | null | undefined} [compiledBuildTarget]  Test seam; defaults to what was compiled in.
 */
export function loadServerBuildContract(manifestUrl, compiledBuildTarget = COMPILED_BUILD_TARGET) {
  return loadBuildContract({
    compiledBuildTarget,
    manifestUrl: manifestUrl ?? serverBuildManifestUrl(),
  });
}

/**
 * The build identity compiled into THIS module: "" for a generic bundle, a
 * target such as "preview-pr135" for a contracted one, undefined when the
 * module runs from source (vitest, tsx, an unbundled scripts/migrate.mjs).
 */
export function compiledBuildTarget() {
  return COMPILED_BUILD_TARGET;
}

/**
 * True only inside a bundle produced by scripts/build-server.mjs: the build
 * always defines the identity, "" included, so a bundle can tell itself apart
 * from source at run time without looking at any file or environment value.
 */
export function isCompiledArtifact() {
  return COMPILED_BUILD_TARGET !== undefined;
}

/**
 * The build contract of the MIGRATION RUNNER (scripts/migrate.mjs, bundled as
 * dist/migrate.mjs). The runner is built with the same compile-time identity
 * as the server executable, so it verifies that identity on its own:
 *
 *   bundled   its compiled identity reconciled with the manifest next to it -
 *             a missing, unreadable, malformed or mismatching manifest is fatal,
 *             exactly as it is for the server;
 *   source    no compiled identity (`pnpm db:migrate` in a checkout without a
 *             build). What it can see is the manifest the build wrote next to
 *             the server executable - `manifestUrl`, resolved by the runner
 *             relative to its own file. (A checkout that contains a build
 *             never migrates from source at all: the runner's entry point
 *             hands over to the bundled runner first.)
 *
 * @param {{ manifestUrl: URL | string }} deps
 */
export function loadMigrationRunnerBuildContract({ manifestUrl }) {
  return loadBuildContract({ compiledBuildTarget: COMPILED_BUILD_TARGET, manifestUrl });
}

/**
 * Boot-time orchestration used by server/_core/index.ts BEFORE
 * ensureDatabaseMigrated():
 *   - Deployments without a PR #135 preview contract marker return
 *     immediately (no behavior change). One that nevertheless labels
 *     itself "preview" gets a single warning line, so a provisioned PR #135
 *     preview that lost every marker is visible in the boot log instead of
 *     silently booting as an ordinary unguarded deployment.
 *   - Guarded previews run every artifact and configuration check first and
 *     throw on any problem before a connection is attempted, then verify the
 *     live identity. Either failure aborts startup before a migration runs.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ createConnection?: PreviewConnectionFactory, timeoutMs?: number, buildContract?: import("./buildContract.mjs").BuildContract }} [deps]
 */
export async function runPreviewIdentityGuard(env = process.env, deps = {}) {
  const buildContract = deps.buildContract ?? loadServerBuildContract();
  const evaluation = evaluatePreviewIdentityConfig(env, buildContract);
  if (!evaluation.active) {
    if (isPreviewLabelled(env)) {
      console.warn(
        `[preview-identity] ${PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV} is "preview" but no PR #135 preview contract marker is set ` +
          `(${BUILD_CONTRACT_MARKER}: the artifact's build contract, ${PREVIEW_DB_FINGERPRINT_ENV}, or a DATABASE_URL naming "${PREVIEW_EXPECTED_DATABASE}"): ` +
          "the preview identity guard is NOT engaged for this boot."
      );
    }
    return;
  }
  if (evaluation.problems.length > 0) {
    throw new PreviewIdentityGuardError(
      `[preview-identity] preview configuration failed closed: ${evaluation.problems.join(" ")}`
    );
  }

  await verifyLivePreviewDatabaseIdentity({
    databaseUrl: evaluation.databaseUrl,
    expectedDatabase: evaluation.expectedDatabase,
    createConnection: deps.createConnection ?? createMySqlPromiseConnection,
    timeoutMs: deps.timeoutMs,
  });

  // Naming the contract source in the boot log is what lets provisioning
  // confirm that the deployed artifact really is the contracted build.
  const byContract = evaluation.buildContract.buildTarget === PREVIEW_BUILD_TARGET;
  console.log(
    `[preview-identity] verified live database identity "${evaluation.expectedDatabase}" on MySQL 8` +
      `${byContract ? ` (artifact contract "${PREVIEW_BUILD_TARGET}")` : ""} before startup migrations.`
  );
}

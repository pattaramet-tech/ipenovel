import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { databaseIdentityFingerprint } from "../../scripts/lib/databaseIdentity.mjs";
import {
  bannerOf,
  bootServer,
  CHILD_TIMEOUT_MS,
  type ChildEnv,
  type ChildRun,
  createArtifactLab,
  DECOY_RAW_MARKER,
  type Deployment,
  reachedMigrationLock,
  runBundledRunner,
  runNode,
  runSourceRunner,
  triedToConnect,
} from "./artifactContract.fixture";

/**
 * IPE-135-R33/R34A — the artifact contract against REALLY BUILT artifacts.
 *
 * Every variant is built by the real scripts/build-server.mjs and laid out
 * like a deployed application (see artifactContract.fixture.ts). Each case
 * boots the real executable with `node dist/index.js` - the way the hosting
 * platform starts it - runs the bundled migration runner (`node dist/migrate.mjs`)
 * or the source runner (`node scripts/migrate.mjs`, what `pnpm db:migrate`
 * runs), with a whitelisted environment. Variants are independent and never
 * modified by a test.
 *
 * No database is ever reached here: every DATABASE_URL points at 127.0.0.1:1,
 * where nothing listens. "Migrations were not reached" is the real marker
 * "[migrate] Acquiring migration lock" never appearing in the output. The
 * migration itself, against the disposable MySQL, is exercised by
 * artifactContract.migration.integration.test.ts.
 */

const DUMMY = "disposable:disposable";
const databaseUrl = (database: string) => `mysql://${DUMMY}@127.0.0.1:1/${database}`;
const PROD_URL = databaseUrl("ipenovel_prod");
const STAGING_URL = databaseUrl("ipenovel_staging");
const PREVIEW_URL = databaseUrl("ipenovel_preview_pr135");

const PRODUCTION_ENV: ChildEnv = {
  DEPLOYMENT_ENVIRONMENT: "production",
  DATABASE_URL: PROD_URL,
  PRODUCTION_DB_FINGERPRINT: databaseIdentityFingerprint(PROD_URL),
};
const STAGING_ENV: ChildEnv = {
  DEPLOYMENT_ENVIRONMENT: "production-staging",
  DATABASE_URL: STAGING_URL,
  PRODUCTION_STAGING_DB_FINGERPRINT: databaseIdentityFingerprint(STAGING_URL),
  PRODUCTION_DB_FINGERPRINT: databaseIdentityFingerprint(PROD_URL),
};
/** A pre-existing preview-labelled deployment: its own database, no marker. */
const LEGACY_PREVIEW_ENV: ChildEnv = {
  DEPLOYMENT_ENVIRONMENT: "preview",
  DATABASE_URL: databaseUrl("ipenovel_r2_preview"),
};
const VALID_PREVIEW_ENV: ChildEnv = {
  DEPLOYMENT_ENVIRONMENT: "preview",
  DATABASE_URL: PREVIEW_URL,
  PREVIEW_DB_FINGERPRINT: databaseIdentityFingerprint(PREVIEW_URL),
};
const WRONG_FINGERPRINT_PREVIEW_ENV: ChildEnv = {
  ...VALID_PREVIEW_ENV,
  PREVIEW_DB_FINGERPRINT: "a".repeat(64),
};

/** Every variant, assembled once. A negative case has its own row. */
const VARIANTS = {
  generic: { server: "generic" as const },
  "generic-planted-manifest": { server: "generic" as const, manifest: "contracted" as const },
  "generic-malformed-manifest": { server: "generic" as const, manifest: "malformed" as const },
  "generic-runner-missing": { server: "generic" as const, runner: "none" as const },
  "generic-runner-empty": { server: "generic" as const, runner: "empty" as const },
  "generic-contracted-runner": { server: "generic" as const, runner: "contracted" as const },
  "generic-decoy-raw": { server: "generic" as const, rawScript: "decoy" as const },
  "generic-runner-missing-decoy-raw": {
    server: "generic" as const,
    runner: "none" as const,
    rawScript: "decoy" as const,
  },
  contracted: { server: "contracted" as const },
  "contracted-manifest-missing": { server: "contracted" as const, manifest: "none" as const },
  "contracted-manifest-malformed": { server: "contracted" as const, manifest: "malformed" as const },
  "contracted-manifest-unknown-target": { server: "contracted" as const, manifest: "unknown-target" as const },
  "contracted-manifest-empty": { server: "contracted" as const, manifest: "empty" as const },
  "contracted-manifest-note": { server: "contracted" as const, manifest: "note" as const },
  "contracted-generic-runner": { server: "contracted" as const, runner: "generic" as const },
  "contracted-generic-runner-alone": {
    // dist/ holds ONLY the swapped generic runner and the contracted manifest:
    // no server executable for it to be compared with.
    server: "contracted" as const,
    runner: "generic" as const,
    withoutServerExecutable: true,
  },
  "contracted-generic-runner-no-manifest": {
    server: "contracted" as const,
    runner: "generic" as const,
    manifest: "none" as const,
  },
  "contracted-runner-missing": { server: "contracted" as const, runner: "none" as const },
  "contracted-runner-missing-decoy-raw": {
    server: "contracted" as const,
    runner: "none" as const,
    rawScript: "decoy" as const,
  },
  "contracted-runner-empty": { server: "contracted" as const, runner: "empty" as const },
  // The unbundled source runner (scripts/migrate.mjs + scripts/lib) dropped in
  // where the built runner belongs: it runs, but it is not this artifact's runner.
  "contracted-source-copy-runner": { server: "contracted" as const, runner: "source-copy" as const },
  "generic-source-copy-runner": { server: "generic" as const, runner: "source-copy" as const },
  // dist/index.js replaced by a copy of the runner: the runner's neighbour is
  // not a server executable.
  "contracted-server-is-runner-copy": { server: "contracted" as const, serverIsCopyOfRunner: true },
  "contracted-decoy-raw": { server: "contracted" as const, rawScript: "decoy" as const },
  "contracted-manifest-and-runner-missing": {
    server: "contracted" as const,
    runner: "none" as const,
    manifest: "none" as const,
  },
  "contracted-manifest-and-runner-missing-decoy-raw": {
    server: "contracted" as const,
    runner: "none" as const,
    manifest: "none" as const,
    rawScript: "decoy" as const,
  },
};
type VariantName = keyof typeof VARIANTS;

const lab = createArtifactLab();
const variants = new Map<string, Deployment>();
/** A checkout WITHOUT any build (local development): the source runner and its libraries, no dist/. */
const sourceOnly = lab.sourceOnlyCheckout();
const sourceOnlyRoot = sourceOnly.root;
const sourceOnlyRunner = sourceOnly.rawRunnerEntry;

function d(name: VariantName): Deployment {
  return variants.get(name) as Deployment;
}

function expectClean(run: ChildRun): void {
  // Dummy credentials are all there is, and even those never reach the output.
  expect(run.output).not.toContain(DUMMY);
  expect(run.output).not.toContain("mysql://");
  expect(run.output).not.toMatch(/Server running on/);
}

const RUNNER_MISSING = /Could not locate the migration runner built with this artifact/;
/** The server says "…they were not built together", the runner "…next to it were not built together". */
const NOT_BUILT_TOGETHER = /were not built together/;

beforeAll(() => {
  for (const [name, spec] of Object.entries(VARIANTS)) variants.set(name, lab.deploy(name, spec));
  expect(existsSync(sourceOnly.distDir)).toBe(false);
}, 240_000);

afterAll(() => {
  lab.cleanup();
});

describe("the artifacts under test (built once by the real scripts/build-server.mjs)", () => {
  it("a generic build is index.js + notifications-tick.js + migrate.mjs, and no manifest", () => {
    const generic = d("generic");
    expect(readdirSync(generic.distDir).sort()).toEqual(["index.js", "migrate.mjs", "notifications-tick.js", "public"]);
    expect(existsSync(generic.manifestEntry)).toBe(false);
    expect(bannerOf(generic.serverEntry)).toEqual({ component: "server", buildTarget: "" });
    expect(bannerOf(generic.runnerEntry)).toEqual({ component: "migration-runner", buildTarget: "" });
  });

  it("a contracted build adds the manifest and stamps preview-pr135 into both bundles", () => {
    const contracted = d("contracted");
    expect(readdirSync(contracted.distDir).sort()).toEqual([
      "build-target.json",
      "index.js",
      "migrate.mjs",
      "notifications-tick.js",
      "public",
    ]);
    expect(readFileSync(contracted.manifestEntry, "utf8")).toBe('{"buildTarget":"preview-pr135"}');
    expect(bannerOf(contracted.serverEntry)).toEqual({ component: "server", buildTarget: "preview-pr135" });
    expect(bannerOf(contracted.runnerEntry)).toEqual({ component: "migration-runner", buildTarget: "preview-pr135" });
    // The compiled identity is a literal inside each bundle: no placeholder identifier is left behind.
    for (const file of [d("generic").serverEntry, d("generic").runnerEntry, contracted.serverEntry, contracted.runnerEntry]) {
      expect(readFileSync(file, "utf8"), file).not.toContain("__IPE_BUILD_TARGET__");
    }
    expect(readFileSync(contracted.runnerEntry, "utf8")).not.toBe(readFileSync(d("generic").runnerEntry, "utf8"));
  });

  it("every variant is an independent deployment root", () => {
    expect(variants.size).toBe(Object.keys(VARIANTS).length);
    for (const deployment of variants.values()) {
      expect(path.dirname(deployment.root), deployment.name).toBe(lab.root);
      expect(existsSync(deployment.serverEntry), deployment.name).toBe(!deployment.spec.withoutServerExecutable);
    }
    expect(() => lab.deploy("generic", { server: "generic" })).toThrow(/already exists/);
  });

  it("the source-only checkout (local development) has no build at all", () => {
    expect(readdirSync(sourceOnlyRoot).sort()).toEqual(["scripts"]);
    expect(existsSync(sourceOnlyRunner)).toBe(true);
  });

  it("the decoy source runner really does what it claims (so its marker is meaningful)", () => {
    const run = runNode(d("generic-decoy-raw").root, [d("generic-decoy-raw").rawRunnerEntry]);
    expect(run.status).toBe(0);
    expect(run.output).toContain(DECOY_RAW_MARKER);
  });
});

describe("generic artifact (a normal build) - Production, Staging, unlabelled and legacy preview are unchanged", () => {
  it("production environment: the guard is inert and startup migrates exactly as before", () => {
    const result = bootServer(d("generic"), PRODUCTION_ENV);
    expectClean(result);
    // Exit 1 only because nothing listens at the database address.
    expect(result.status).toBe(1);
    expect(reachedMigrationLock(result.output)).toBe(true);
    expect(result.output).toContain("[migrate] Migration failed:");
    expect(result.output).not.toContain("[preview-identity]");
  }, CHILD_TIMEOUT_MS);

  it("unlabelled deployment: as before", () => {
    const result = bootServer(d("generic"), { DATABASE_URL: databaseUrl("ipenovel_disposable_test") });
    expectClean(result);
    expect(result.status).toBe(1);
    expect(reachedMigrationLock(result.output)).toBe(true);
    expect(result.output).not.toContain("[preview-identity]");
  }, CHILD_TIMEOUT_MS);

  it("production-staging without fingerprints: stopped by the staging safety, the preview guard stays silent", () => {
    const result = bootServer(d("generic"), { DEPLOYMENT_ENVIRONMENT: "production-staging", DATABASE_URL: STAGING_URL });
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[staging-safety] PRODUCTION_STAGING_DB_FINGERPRINT is missing or invalid.");
    expect(reachedMigrationLock(result.output)).toBe(false);
    expect(result.output).not.toContain("[preview-identity]");
  }, CHILD_TIMEOUT_MS);

  it("legacy preview (labelled preview, its own database, no marker): boots as before, with one warning line", () => {
    const result = bootServer(d("generic"), LEGACY_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(reachedMigrationLock(result.output)).toBe(true);
    expect(result.output).toContain("the preview identity guard is NOT engaged for this boot.");
  }, CHILD_TIMEOUT_MS);

  it("a runtime IPE_BUILD_TARGET cannot give a generic artifact a contract", () => {
    const result = bootServer(d("generic"), { ...PRODUCTION_ENV, IPE_BUILD_TARGET: "preview-pr135" });
    expectClean(result);
    expect(reachedMigrationLock(result.output)).toBe(true);
    expect(result.output).not.toContain("[preview-identity]");
  }, CHILD_TIMEOUT_MS);

  it.each([
    ["a contracted manifest planted next to it", "generic-planted-manifest", /declares build target "preview-pr135" but this artifact was built without a build target/],
    ["a malformed manifest planted next to it", "generic-malformed-manifest", /build manifest "build-target\.json" is unreadable or malformed/],
  ])("is fatal: %s - it does not match the artifact", (_label, name, expected) => {
    const result = bootServer(d(name), PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(expected);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);
});

describe("F01 - a BUILT artifact migrates only through the runner that was built with it", () => {
  it("the built server never executes scripts/migrate.mjs: the decoy source runner stays untouched", () => {
    const result = bootServer(d("generic-decoy-raw"), PRODUCTION_ENV);
    expectClean(result);
    expect(reachedMigrationLock(result.output)).toBe(true);
    expect(result.output).not.toContain(DECOY_RAW_MARKER);
  }, CHILD_TIMEOUT_MS);

  it("NEGATIVE - fallback bypass: with its runner removed the server stops instead of falling back to scripts/migrate.mjs", () => {
    const deployment = d("generic-runner-missing");
    // The uncontracted source runner IS there, and would migrate.
    expect(existsSync(deployment.rawRunnerEntry)).toBe(true);
    expect(existsSync(deployment.runnerEntry)).toBe(false);
    const result = bootServer(deployment, PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(RUNNER_MISSING);
    // The complete reason reaches the operator: file names are not redacted
    // and the sentence is not cut off.
    expect(result.output).toContain(
      "[startup] FATAL: server did not start: Could not locate the migration runner built with this artifact " +
        "(migrate.mjs next to the server executable). A built artifact never migrates through scripts/migrate.mjs " +
        "- refusing to start the server without running migrations."
    );
    // Nothing announced a migration before the executable gave up.
    expect(result.output).not.toContain("[startup] Running database migrations");
    expect(result.output).not.toContain("[migrate]");
  }, CHILD_TIMEOUT_MS);

  it("NEGATIVE - fallback bypass: a decoy scripts/migrate.mjs in the working directory is never picked up either", () => {
    const deployment = d("generic-runner-missing-decoy-raw");
    const result = bootServer(deployment, PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(RUNNER_MISSING);
    expect(result.output).not.toContain(DECOY_RAW_MARKER);
    expect(result.output).not.toContain("[migrate]");
  }, CHILD_TIMEOUT_MS);

  it("NEGATIVE - a decoy scripts/migrate.mjs found through the working directory is never picked up", () => {
    // The server is started from inside ANOTHER deployment that has a decoy
    // scripts/migrate.mjs - the old candidate list searched the working directory.
    const server = d("generic-runner-missing");
    const foreignCwd = d("generic-decoy-raw").root;
    expect(existsSync(path.join(foreignCwd, "scripts", "migrate.mjs"))).toBe(true);
    const result = runNode(foreignCwd, [server.serverEntry], PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(RUNNER_MISSING);
    expect(result.output).not.toContain(DECOY_RAW_MARKER);
    expect(result.output).not.toContain("[migrate]");
  }, CHILD_TIMEOUT_MS);

  it("NEGATIVE - an empty runner file cannot pass for a successful migration", () => {
    const deployment = d("generic-runner-empty");
    expect(readFileSync(deployment.runnerEntry, "utf8")).toBe("");
    const result = bootServer(deployment, PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/is not intact\. Refusing to start the server on the assumption that it migrated/);
    expect(result.output).not.toContain("[startup] Running database migrations");
    expect(result.output).not.toContain("[migrate]");
  }, CHILD_TIMEOUT_MS);

  it("NEGATIVE - swapped artifact: a CONTRACTED runner dropped in next to the generic server is refused before it runs", () => {
    const deployment = d("generic-contracted-runner");
    const result = bootServer(deployment, PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(NOT_BUILT_TOGETHER);
    expect(result.output).toContain(
      "[startup] FATAL: server did not start: The migration runner built with this artifact " +
        '(migrate.mjs next to the server executable) was built for build target "preview-pr135" ' +
        'but this server executable was built for "none" - they were not built together. ' +
        "Refusing to start the server - rebuild the artifact."
    );
    expect(result.output).not.toContain("[startup] Running database migrations");
    expect(result.output).not.toContain("[migrate]");
  }, CHILD_TIMEOUT_MS);
});

describe("contracted artifact (IPE_BUILD_TARGET=preview-pr135) - the server engages the guard with EVERY environment marker missing", () => {
  it("production environment, no marker: exit 1 before any migration and before any port", () => {
    const result = bootServer(d("contracted"), PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/DEPLOYMENT_ENVIRONMENT is "production" but a guarded PR #135 preview requires exactly "preview"/);
    expect(result.output).toMatch(/DATABASE_URL targets database "ipenovel_prod"/);
    expect(result.output).toMatch(/PREVIEW_DB_FINGERPRINT is missing/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("no DEPLOYMENT_ENVIRONMENT at all: exit 1 before any migration", () => {
    const result = bootServer(d("contracted"), { DATABASE_URL: PROD_URL });
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/DEPLOYMENT_ENVIRONMENT is missing: a guarded PR #135 preview must set it to exactly "preview"/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("misspelled environment (prevew): exit 1 before any migration", () => {
    const result = bootServer(d("contracted"), { ...VALID_PREVIEW_ENV, DEPLOYMENT_ENVIRONMENT: "prevew" });
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/DEPLOYMENT_ENVIRONMENT is "prevew" but a guarded PR #135 preview requires exactly "preview"/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("no DATABASE_URL: exit 1 before any migration", () => {
    const result = bootServer(d("contracted"), { DEPLOYMENT_ENVIRONMENT: "production" });
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/DATABASE_URL is missing for a guarded PR #135 preview/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("a legacy-preview environment on a contracted artifact: exit 1 before any migration", () => {
    const result = bootServer(d("contracted"), LEGACY_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(
      /DATABASE_URL targets database "ipenovel_r2_preview" but the PR #135 preview requires "ipenovel_preview_pr135"/
    );
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("a complete, valid production-staging environment passes the staging safety and is still stopped by the preview guard", () => {
    const result = bootServer(d("contracted"), STAGING_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[staging-safety] Isolated production-staging database identity verified before migrations.");
    expect(result.output).toMatch(/DEPLOYMENT_ENVIRONMENT is "production-staging" but a guarded PR #135 preview requires exactly "preview"/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it.each([
    ["empty", ""],
    ["another target", "production"],
  ])("a runtime IPE_BUILD_TARGET (%s) cannot remove the contract", (_label, runtimeValue) => {
    const result = bootServer(d("contracted"), { ...PRODUCTION_ENV, IPE_BUILD_TARGET: runtimeValue });
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/DEPLOYMENT_ENVIRONMENT is "production" but a guarded PR #135 preview requires/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("a valid preview configuration with an unreachable MySQL: the live check fails closed, before any migration", () => {
    const result = bootServer(d("contracted"), VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/live connection failed \(driver error code ECONNREFUSED\)/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("a wrong fingerprint with an otherwise valid preview configuration: exit 1 before connecting", () => {
    const result = bootServer(d("contracted"), WRONG_FINGERPRINT_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/DATABASE_URL does not match the approved preview database fingerprint/);
    expect(result.output).not.toMatch(/ECONNREFUSED/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it.each([
    ["MISSING manifest", "contracted-manifest-missing", /the build manifest "build-target\.json" is missing for an artifact built with target "preview-pr135"/],
    ["INVALID manifest (malformed)", "contracted-manifest-malformed", /build manifest "build-target\.json" is unreadable or malformed/],
    ["INVALID manifest (empty)", "contracted-manifest-empty", /build manifest "build-target\.json" is unreadable or malformed/],
    ["MISMATCHED manifest (another target)", "contracted-manifest-unknown-target", /build manifest "build-target\.json" is unreadable or malformed/],
    ["INVALID manifest (not a manifest)", "contracted-manifest-note", /build manifest "build-target\.json" is unreadable or malformed/],
  ])("fails closed - %s - even with a valid preview configuration", (_label, name, expected) => {
    const result = bootServer(d(name), VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(expected);
    expect(result.output).not.toMatch(/ECONNREFUSED/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);
});

describe("F01 - the migration runner verifies its own identity (direct `node dist/migrate.mjs`)", () => {
  it("NEGATIVE - missing identity inputs: with no environment marker and a production database it refuses before connecting", () => {
    const result = runBundledRunner(d("contracted"), PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Preview identity contract refused migration before connecting:");
    expect(result.output).toMatch(/DEPLOYMENT_ENVIRONMENT is "production" but a guarded PR #135 preview requires exactly "preview"/);
    expect(reachedMigrationLock(result.output)).toBe(false);
    expect(triedToConnect(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("a valid preview configuration with an unreachable MySQL: fails closed at the live check, never requests the lock", () => {
    const result = runBundledRunner(d("contracted"), VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Preview identity contract refused migration:");
    expect(result.output).toMatch(/live (identity query failed|connection failed) \(driver error code ECONNREFUSED\)/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it.each([
    ["empty", ""],
    ["another target", "production"],
  ])("a runtime IPE_BUILD_TARGET (%s) cannot remove the runner's identity", (_label, runtimeValue) => {
    const result = runBundledRunner(d("contracted"), { ...PRODUCTION_ENV, IPE_BUILD_TARGET: runtimeValue });
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/DEPLOYMENT_ENVIRONMENT is "production" but a guarded PR #135 preview requires/);
    expect(triedToConnect(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it.each([
    ["MISSING manifest", "contracted-manifest-missing", /the build manifest "build-target\.json" is missing for an artifact built with target "preview-pr135"/],
    ["INVALID manifest (malformed)", "contracted-manifest-malformed", /build manifest "build-target\.json" is unreadable or malformed/],
    ["INVALID manifest (empty)", "contracted-manifest-empty", /build manifest "build-target\.json" is unreadable or malformed/],
    ["MISMATCHED manifest (another target)", "contracted-manifest-unknown-target", /build manifest "build-target\.json" is unreadable or malformed/],
  ])("NEGATIVE - %s: the runner refuses before connecting (its compiled identity alone is not enough)", (_label, name, expected) => {
    const result = runBundledRunner(d(name), VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Preview identity contract refused migration before connecting:");
    expect(result.output).toMatch(expected);
    expect(triedToConnect(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("the GENERIC runner is not guarded: with a production database it proceeds as before", () => {
    const result = runBundledRunner(d("generic"), PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(reachedMigrationLock(result.output)).toBe(true);
    expect(result.output).toContain("[migrate] Migration failed:");
    expect(result.output).not.toContain("[preview-identity]");
  }, CHILD_TIMEOUT_MS);

  it("a runtime IPE_BUILD_TARGET cannot give the generic runner an identity", () => {
    const result = runBundledRunner(d("generic"), { ...PRODUCTION_ENV, IPE_BUILD_TARGET: "preview-pr135" });
    expectClean(result);
    expect(reachedMigrationLock(result.output)).toBe(true);
    expect(result.output).not.toContain("[preview-identity]");
  }, CHILD_TIMEOUT_MS);
});

describe("F01 - NEGATIVE: a GENERIC migration runner is swapped in for the contracted one", () => {
  it("with the server executable next to it: refused before connecting - the two were not built together", () => {
    const deployment = d("contracted-generic-runner");
    expect(bannerOf(deployment.runnerEntry)).toEqual({ component: "migration-runner", buildTarget: "" });
    const result = runBundledRunner(deployment, VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Preview identity contract refused migration before connecting:");
    expect(result.output).toMatch(NOT_BUILT_TOGETHER);
    expect(result.output).toMatch(/runner build target "none", server build target "preview-pr135"/);
    expect(triedToConnect(result.output)).toBe(false);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("with the manifest removed as well it still refuses: the server executable next to it was built for another target", () => {
    const deployment = d("contracted-generic-runner-no-manifest");
    expect(existsSync(deployment.manifestEntry)).toBe(false);
    const result = runBundledRunner(deployment, VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Preview identity contract refused migration before connecting:");
    expect(result.output).toMatch(NOT_BUILT_TOGETHER);
    expect(result.output).toMatch(/runner build target "none", server build target "preview-pr135"/);
    expect(triedToConnect(result.output)).toBe(false);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("with no server executable to compare against, the manifest alone refuses it: the manifest does not match the runner", () => {
    const deployment = d("contracted-generic-runner-alone");
    expect(existsSync(deployment.serverEntry)).toBe(false);
    expect(readFileSync(deployment.manifestEntry, "utf8")).toBe('{"buildTarget":"preview-pr135"}');
    const result = runBundledRunner(deployment, VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Preview identity contract refused migration before connecting:");
    expect(result.output).toMatch(/declares build target "preview-pr135" but this artifact was built without a build target/);
    expect(triedToConnect(result.output)).toBe(false);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("…and with neither the server executable nor the manifest no artifact identity is left to check: the runner then falls back to the environment contract alone", () => {
    // This is the boundary of the design, stated on purpose: a dist/ whose
    // bundles were ALL replaced by a generic build is a generic deployment,
    // exactly like any other wrong build. What keeps a contracted deployment
    // from ever ending up here is that its server executable (compiled
    // identity) refuses to start without its own runner - proven above - so
    // the swapped runner is never reached through the server.
    const deployment = lab.deploy("generic-runner-alone-no-manifest", {
      server: "contracted",
      runner: "generic",
      manifest: "none",
      withoutServerExecutable: true,
    });
    const result = runBundledRunner(deployment, VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    // A valid preview environment engages the guard through its markers and
    // stops at the live check (nothing listens here), before the lock.
    expect(result.output).toContain("[migrate] Preview identity contract refused migration:");
    expect(result.output).toMatch(/ECONNREFUSED/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("the contracted server itself stops first: its own compiled identity rejects the swapped runner's missing/… manifest state", () => {
    // With the manifest still present the server's guard passes the artifact
    // check and stops at the (unreachable) live check; with the manifest gone
    // it stops on the artifact itself. The server-side runner check, which
    // runs after the guard, is proven with a reachable database in
    // artifactContract.migration.integration.test.ts.
    const withManifest = bootServer(d("contracted-generic-runner"), VALID_PREVIEW_ENV);
    expectClean(withManifest);
    expect(withManifest.status).toBe(1);
    expect(withManifest.output).toMatch(/live connection failed \(driver error code ECONNREFUSED\)/);
    expect(reachedMigrationLock(withManifest.output)).toBe(false);

    const withoutManifest = bootServer(d("contracted-generic-runner-no-manifest"), VALID_PREVIEW_ENV);
    expectClean(withoutManifest);
    expect(withoutManifest.status).toBe(1);
    expect(withoutManifest.output).toMatch(/the build manifest "build-target\.json" is missing for an artifact built with target "preview-pr135"/);
    expect(reachedMigrationLock(withoutManifest.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);
});

describe("F01 - NEGATIVE: manifest and migration artifact are BOTH missing", () => {
  it("the contracted server still stops: its compiled identity alone demands the manifest", () => {
    const deployment = d("contracted-manifest-and-runner-missing");
    expect(existsSync(deployment.manifestEntry)).toBe(false);
    expect(existsSync(deployment.runnerEntry)).toBe(false);
    const result = bootServer(deployment, PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/the build manifest "build-target\.json" is missing for an artifact built with target "preview-pr135"/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("the source runner (scripts/migrate.mjs) refuses to take over: a built server without its runner never migrates", () => {
    const deployment = d("contracted-manifest-and-runner-missing");
    expect(existsSync(deployment.rawRunnerEntry)).toBe(true);
    const result = runSourceRunner(deployment, PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain(
      "[migrate] Refusing to migrate from source: this checkout contains a built server artifact (dist/index.js) without its migration runner (dist/migrate.mjs)."
    );
    expect(reachedMigrationLock(result.output)).toBe(false);
    expect(triedToConnect(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("an environment marker does not change that: the source runner still never reaches a database", () => {
    const deployment = d("contracted-manifest-and-runner-missing");
    const result = runSourceRunner(deployment, { DATABASE_URL: PREVIEW_URL });
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Refusing to migrate from source:");
    expect(triedToConnect(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("the working directory does not change that either", () => {
    const deployment = d("contracted-manifest-and-runner-missing");
    const result = runSourceRunner(deployment, PRODUCTION_ENV, d("generic").root);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Refusing to migrate from source:");
    expect(triedToConnect(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("a decoy scripts/migrate.mjs is never executed by the server in this state", () => {
    const deployment = d("contracted-manifest-and-runner-missing-decoy-raw");
    const result = bootServer(deployment, VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/the build manifest "build-target\.json" is missing/);
    expect(result.output).not.toContain(DECOY_RAW_MARKER);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);
});

describe("F01 - NEGATIVE: raw migration entry points and the hand-over to the built runner", () => {
  it("`node scripts/migrate.mjs` beside a build hands over to dist/migrate.mjs - the runner's identity decides, not the source file", () => {
    const deployment = d("contracted");
    const result = runSourceRunner(deployment, PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Using the migration runner built with this artifact.");
    expect(result.output).toContain("[migrate] Preview identity contract refused migration before connecting:");
    expect(triedToConnect(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("the hand-over closes the deleted-manifest hole for `pnpm db:migrate`: the contracted runner, not the source file, is what runs", () => {
    const deployment = d("contracted-manifest-missing");
    // Run from source alone the runner would only see the missing manifest as
    // "no contract"; the bundled runner carries the compiled identity.
    const result = runSourceRunner(deployment, PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Using the migration runner built with this artifact.");
    expect(result.output).toMatch(/the build manifest "build-target\.json" is missing for an artifact built with target "preview-pr135"/);
    expect(triedToConnect(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("for a generic build the hand-over changes nothing observable: the lock step is reached as before", () => {
    const result = runSourceRunner(d("generic"), PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Using the migration runner built with this artifact.");
    expect(reachedMigrationLock(result.output)).toBe(true);
    expect(result.output).not.toContain("[preview-identity]");
  }, CHILD_TIMEOUT_MS);

  it("the runner's exit status is the source runner's exit status", () => {
    const missingUrl = runSourceRunner(d("generic"), { DATABASE_URL: "" });
    expect(missingUrl.status).toBe(1);
    expect(missingUrl.output).toContain("[migrate] DATABASE_URL is not set");
  }, CHILD_TIMEOUT_MS);

  it("a checkout WITHOUT any build migrates from source, as in local development", () => {
    const guarded = runNode(sourceOnlyRoot, [sourceOnlyRunner], { DATABASE_URL: PREVIEW_URL });
    expect(guarded.status).toBe(1);
    expect(guarded.output).toContain("[migrate] Preview identity contract refused migration before connecting:");
    expect(guarded.output).not.toContain("Using the migration runner built with this artifact");

    const plain = runNode(sourceOnlyRoot, [sourceOnlyRunner], PRODUCTION_ENV);
    expect(plain.status).toBe(1);
    expect(reachedMigrationLock(plain.output)).toBe(true);
    expect(plain.output).not.toContain("Using the migration runner built with this artifact");
  }, CHILD_TIMEOUT_MS);
});

describe("F01 - NEGATIVE: the unbundled source runner placed where the built runner belongs", () => {
  it("is not the artifact's runner: it refuses for the contracted server next to it, before connecting", () => {
    const deployment = d("contracted-source-copy-runner");
    // No banner: this file was not built by scripts/build-server.mjs.
    expect(bannerOf(deployment.runnerEntry)).toBeNull();
    expect(existsSync(path.join(deployment.distDir, "lib"))).toBe(true);
    const result = runBundledRunner(deployment, VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Preview identity contract refused migration before connecting:");
    expect(result.output).toMatch(NOT_BUILT_TOGETHER);
    expect(result.output).toMatch(/runner build target "none", server build target "preview-pr135"/);
    expect(triedToConnect(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("`pnpm db:migrate` refuses to hand over to it", () => {
    const deployment = d("contracted-source-copy-runner");
    const result = runSourceRunner(deployment, VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain(
      "[migrate] Refusing to migrate: dist/migrate.mjs is not a migration runner built by scripts/build-server.mjs - rebuild the artifact."
    );
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("next to a GENERIC server it is simply an unguarded source run - nothing about a generic deployment changed", () => {
    // Both sides report "none"; there is no artifact identity to disagree about.
    const deployment = d("generic-source-copy-runner");
    const result = runBundledRunner(deployment, PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(reachedMigrationLock(result.output)).toBe(true);
    expect(result.output).not.toContain("[preview-identity]");
  }, CHILD_TIMEOUT_MS);
});

describe("F01 - NEGATIVE: the runner's neighbour is not a server executable", () => {
  it("a file that merely carries a runner's banner where the server belongs is refused", () => {
    const deployment = d("contracted-server-is-runner-copy");
    expect(bannerOf(deployment.serverEntry)).toEqual({ component: "migration-runner", buildTarget: "preview-pr135" });
    const result = runBundledRunner(deployment, VALID_PREVIEW_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain("[migrate] Preview identity contract refused migration before connecting:");
    expect(result.output).toContain(
      "[preview-identity] the file next to this migration runner is not a server executable built by scripts/build-server.mjs - refusing to migrate for it."
    );
    expect(triedToConnect(result.output)).toBe(false);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);
});

describe("F01 - an empty or replaced runner cannot pass for a successful migration", () => {
  it("NEGATIVE - the server refuses to start on an empty dist/migrate.mjs", () => {
    const result = bootServer(d("contracted-runner-empty"), PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    // The guard runs first on a contracted artifact; the runner check itself is
    // proven on the generic artifact (no guard) and in the integration test.
    expect(result.output).toMatch(/DEPLOYMENT_ENVIRONMENT is "production" but a guarded PR #135 preview requires/);
    expect(reachedMigrationLock(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);

  it("NEGATIVE - the source runner refuses to hand over to a file that is not a built runner", () => {
    // dist/index.js present, dist/migrate.mjs empty, scripts/migrate.mjs real.
    const deployment = d("generic-runner-empty");
    const result = runSourceRunner(deployment, PRODUCTION_ENV);
    expectClean(result);
    expect(result.status).toBe(1);
    expect(result.output).toContain(
      "[migrate] Refusing to migrate: dist/migrate.mjs is not a migration runner built by scripts/build-server.mjs - rebuild the artifact."
    );
    expect(reachedMigrationLock(result.output)).toBe(false);
    expect(triedToConnect(result.output)).toBe(false);
  }, CHILD_TIMEOUT_MS);
});

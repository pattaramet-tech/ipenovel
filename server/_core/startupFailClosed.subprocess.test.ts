import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import {
  bootServer,
  createArtifactLab,
  type Deployment,
  reachedMigrationLock,
  triedToConnect,
} from "./artifactContract.fixture";

/**
 * Tests 3 and 4 against the REAL built executable - the artifact the
 * hosting platform actually runs.
 *
 * These spawn `node dist/index.js` exactly the way the platform did during
 * the incident (bypassing package.json entirely) and assert it refuses to
 * open a port when migrations cannot succeed.
 *
 * IPE-135-R34A (F03): the executable under test is a GENERIC artifact that
 * this file builds itself through the real scripts/build-server.mjs into its
 * own deployment root (see artifactContract.fixture.ts). The tests used to
 * boot whatever happened to be in the developer's dist/ and were skipped when
 * no generic build was there - so whether they ran at all depended on the
 * last build anyone had made. They now always run, against a known artifact.
 *
 * Database safety: no database address is ever inherited - the child's
 * environment is a whitelist - and DATABASE_URL is always either blank or
 * pointed at 127.0.0.1:1, a port nothing listens on. No real database is ever
 * contacted.
 */

/** An address on localhost with nothing listening - connection is refused immediately. */
const UNREACHABLE_DB_URL = "mysql://disposable:disposable@127.0.0.1:1/ipenovel_disposable_test";

const lab = createArtifactLab({ kinds: ["generic"] });
let deployment: Deployment;

beforeAll(() => {
  deployment = lab.deploy("generic", { server: "generic" });
}, 60_000);

afterAll(() => {
  lab.cleanup();
});

describe("Test 3/4 - the built executable fails closed (real subprocess)", () => {
  it("Test 4: refuses to start when no database is configured, exiting non-zero", () => {
    const result = bootServer(deployment, { DATABASE_URL: "" });

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    expect(result.output).not.toContain("Server running");
    expect(result.output).toContain("[startup] FATAL");
    expect(result.output).toContain("DATABASE_URL is not set - refusing to start the server without running migrations.");
    // Nothing was spawned: the executable stopped before its migration runner.
    expect(result.output).not.toContain("[migrate]");
  }, 130000);

  it("Test 3: a failing migration blocks startup - no port opened, non-zero exit, nothing leaked", () => {
    const result = bootServer(deployment, { DATABASE_URL: UNREACHABLE_DB_URL });

    // The server must never have listened.
    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    expect(result.output).not.toContain("Server running");

    // The migration step must have been reached and reported failure.
    expect(result.output).toMatch(/\[migrate\]|\[startup\]/);
    expect(result.output).toContain("[migrate] Migration failed:");

    // Nothing sensitive may appear in the output.
    expect(result.output).not.toContain("disposable:disposable");
    expect(result.output).not.toContain(UNREACHABLE_DB_URL);
    expect(result.output).not.toMatch(/failed\s+query/i);
    expect(result.output).not.toContain("params:");
  }, 130000);

  it("the migration step runs before any 'Server running' line can be printed", () => {
    const result = bootServer(deployment, { DATABASE_URL: UNREACHABLE_DB_URL });
    const startupIndex = result.output.indexOf("[startup] Running database migrations");
    const serverIndex = result.output.indexOf("Server running");

    expect(startupIndex).toBeGreaterThan(-1);
    expect(serverIndex).toBe(-1);
  }, 130000);

  it("the migration that fails is the one built with this executable, reached before any port", () => {
    const result = bootServer(deployment, { DATABASE_URL: UNREACHABLE_DB_URL });
    expect(reachedMigrationLock(result.output)).toBe(true);
    expect(triedToConnect(result.output)).toBe(true);
    expect(result.output).not.toContain("[startup] FATAL: server did not start: Could not locate");
  }, 130000);
});

describe("the built executable contains the bootstrap enforcement", () => {
  it("bundles the startup migration runner and the sanitizer", () => {
    const bundle = readFileSync(deployment.serverEntry, "utf8");
    expect(bundle).toContain("Running database migrations before opening any port");
    expect(bundle).toContain("[redacted-connection-string]");
  });
});

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildBanner, BUNDLED_MIGRATION_RUNNER_NAME } from "../../scripts/lib/buildContract.mjs";
import {
  StartupMigrationError,
  shouldRunStartupMigrations,
  migrationScriptCandidates,
  resolveMigrationScriptPath,
  runStartupMigrations,
} from "./startupMigrations";

/**
 * DB-independent coverage for the startup migration enforcement that makes
 * a direct `node dist/index.js` start safe (the hosting platform bypassed
 * package.json during the incident, so migrations never ran and production
 * stayed at migration 0023).
 *
 * Covers Test 3 (a migration failure must block the server) and Test 4 (a
 * missing migration script must fail closed) at the unit level, with an
 * injected spawn so no real child process, database, or network is used.
 * See startupFailClosed.subprocess.test.ts for the real built-executable
 * version of the same guarantees.
 *
 * IPE-135-R34A (F01): the lower half covers which runner a BUILT artifact may
 * execute - only migrate.mjs built with it, recognized by the banner the build
 * stamps into it - with real files in a temporary directory and an injected
 * spawn. The same rules against really built artifacts live in
 * artifactContract.subprocess.test.ts.
 */

const repoRoot = path.resolve(__dirname, "..", "..");

/** A fake child process that reports the given outcome on next tick. */
function fakeSpawn(outcome: { code?: number | null; signal?: string | null; launchError?: Error }) {
  return ((..._args: any[]) => {
    const child = new EventEmitter() as any;
    process.nextTick(() => {
      if (outcome.launchError) {
        child.emit("error", outcome.launchError);
        return;
      }
      child.emit("close", outcome.code ?? 0, outcome.signal ?? null);
    });
    return child;
  }) as any;
}

const VALID_ENV = { DATABASE_URL: "mysql://user:pass@127.0.0.1:3306/disposable_test" };

describe("shouldRunStartupMigrations - NODE_ENV gating", () => {
  it("skips only for explicit development and test", () => {
    expect(shouldRunStartupMigrations("development")).toBe(false);
    expect(shouldRunStartupMigrations("test")).toBe(false);
    expect(shouldRunStartupMigrations("DEVELOPMENT")).toBe(false);
    expect(shouldRunStartupMigrations("  test  ")).toBe(false);
  });

  it("runs for production, undefined, empty and any other value", () => {
    // undefined is the critical case: the platform ran `node dist/index.js`
    // directly, where NODE_ENV may not be set at all.
    expect(shouldRunStartupMigrations(undefined)).toBe(true);
    expect(shouldRunStartupMigrations("")).toBe(true);
    expect(shouldRunStartupMigrations("production")).toBe(true);
    expect(shouldRunStartupMigrations("staging")).toBe(true);
    expect(shouldRunStartupMigrations("preview")).toBe(true);
  });
});

describe("migration script discovery", () => {
  it("offers candidates for both bundled (dist/) and source (server/_core/) layouts", () => {
    const fromDist = migrationScriptCandidates(path.join(repoRoot, "dist"), repoRoot);
    const fromSource = migrationScriptCandidates(path.join(repoRoot, "server", "_core"), repoRoot);
    const real = path.join(repoRoot, "scripts", "migrate.mjs");

    expect(fromDist).toContain(real);
    expect(fromSource).toContain(real);
  });

  it("derives candidates from the working directory as well as the module location", () => {
    const candidates = migrationScriptCandidates("/nowhere/at/all", repoRoot);
    expect(candidates).toContain(path.join(repoRoot, "scripts", "migrate.mjs"));
  });

  it("resolves the real scripts/migrate.mjs in this repository", () => {
    const resolved = resolveMigrationScriptPath(migrationScriptCandidates(path.join(repoRoot, "dist"), repoRoot));
    expect(fs.existsSync(resolved)).toBe(true);
    expect(resolved.replace(/\\/g, "/")).toMatch(/scripts\/migrate\.mjs$/);
  });

  it("Test 4: throws a sanitized StartupMigrationError when the script cannot be found anywhere", () => {
    expect(() => resolveMigrationScriptPath(["/does/not/exist/migrate.mjs", "/also/missing/migrate.mjs"])).toThrow(
      StartupMigrationError
    );
    try {
      resolveMigrationScriptPath(["/does/not/exist/migrate.mjs"]);
    } catch (error: any) {
      expect(error.message).toContain("Could not locate scripts/migrate.mjs");
      expect(error.message).toContain("refusing to start");
    }
  });
});

describe("migration script discovery - a BUILT artifact (IPE-135-R34A)", () => {
  it("offers exactly one candidate: the migration runner next to the server executable", () => {
    expect(migrationScriptCandidates("/app/dist", "/somewhere/else", { bundledRunnerOnly: true })).toEqual([
      path.resolve("/app/dist", BUNDLED_MIGRATION_RUNNER_NAME),
    ]);
  });

  it("never offers scripts/migrate.mjs - neither from the repository layout nor from the working directory", () => {
    const candidates = migrationScriptCandidates(path.join(repoRoot, "dist"), repoRoot, { bundledRunnerOnly: true });
    expect(candidates).toEqual([path.join(repoRoot, "dist", BUNDLED_MIGRATION_RUNNER_NAME)]);
    expect(candidates.some((candidate) => path.basename(path.dirname(candidate)) === "scripts")).toBe(false);
  });

  it("Test 4 for a built artifact: the missing runner is reported as exactly that, never as a missing script", () => {
    // A location that cannot exist, whatever the developer has built.
    const missing = path.join(tmpdir(), `ipe-no-such-build-${process.pid}`, BUNDLED_MIGRATION_RUNNER_NAME);
    expect(fs.existsSync(missing)).toBe(false);
    try {
      resolveMigrationScriptPath([missing], true);
      throw new Error("expected a rejection");
    } catch (error: any) {
      expect(error).toBeInstanceOf(StartupMigrationError);
      expect(error.message).toContain("Could not locate the migration runner built with this artifact");
      expect(error.message).toContain(`(${BUNDLED_MIGRATION_RUNNER_NAME} next to the server executable)`);
      expect(error.message).toContain(
        "A built artifact never migrates through scripts/migrate.mjs - refusing to start the server"
      );
    }
  });

  it("a directory or anything else that is not a file is not a runner", () => {
    expect(() => resolveMigrationScriptPath([path.join(repoRoot, "dist", "..")], true)).toThrow(StartupMigrationError);
  });

  it("in TypeScript source (no build) the source candidates are offered as before", () => {
    expect(migrationScriptCandidates(path.join(repoRoot, "server", "_core"), repoRoot)).toContain(
      path.join(repoRoot, "scripts", "migrate.mjs")
    );
  });
});

describe("runStartupMigrations - the runner must be the one built with this executable (IPE-135-R34A)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ipe-startup-runner-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const writeRunner = (content: string) => {
    const file = path.join(dir, BUNDLED_MIGRATION_RUNNER_NAME);
    writeFileSync(file, content);
    return file;
  };

  // Under vitest this module carries no compiled identity, which counts as
  // "built without a target": a runner with the generic banner is its own.
  const OWN_RUNNER = `${buildBanner("migration-runner", "")}\nconsole.log("runner");\n`;
  const NOT_INTACT = /is not intact\. Refusing to start the server on the assumption that it migrated/;

  /** A spawn that records what it was asked to launch and reports exit 0. */
  function recordingSpawn() {
    const launched: string[][] = [];
    const spawnFn = ((...args: any[]) => {
      launched.push(args[1]);
      return fakeSpawn({ code: 0 })(...args);
    }) as any;
    return { launched, spawnFn };
  }

  it("spawns the runner that carries this build's banner", async () => {
    const { launched, spawnFn } = recordingSpawn();
    const file = writeRunner(OWN_RUNNER);
    await expect(
      runStartupMigrations({ env: VALID_ENV, bundledRunnerOnly: true, candidates: [file], spawnFn })
    ).resolves.toBeUndefined();
    expect(launched).toEqual([[file]]);
  });

  it.each([
    ["empty", ""],
    ["truncated inside its banner", "/* ipenovel-build component=migration-ru"],
    ["a plain script without a banner", "console.log('migrated');\n"],
    ["carrying the SERVER executable's banner", `${buildBanner("server", "")}\nconsole.log("server");\n`],
    ["carrying a banner for an unknown build target", "/* ipenovel-build component=migration-runner build-target=preview-pr999 */\n"],
  ])("refuses a runner that is %s, and launches nothing", async (_label, content) => {
    const { launched, spawnFn } = recordingSpawn();
    const file = writeRunner(content);
    await expect(
      runStartupMigrations({ env: VALID_ENV, bundledRunnerOnly: true, candidates: [file], spawnFn })
    ).rejects.toThrow(NOT_INTACT);
    expect(launched).toEqual([]);
  });

  it("NEGATIVE - refuses a runner built for ANOTHER build target (a contracted runner next to a generic executable)", async () => {
    const { launched, spawnFn } = recordingSpawn();
    const file = writeRunner(`${buildBanner("migration-runner", "preview-pr135")}\n`);
    await expect(
      runStartupMigrations({ env: VALID_ENV, bundledRunnerOnly: true, candidates: [file], spawnFn })
    ).rejects.toThrow(
      /was built for build target "preview-pr135" but this server executable was built for "none" - they were not built together\. Refusing to start the server - rebuild the artifact\./
    );
    expect(launched).toEqual([]);
  });

  it("the check cannot be skipped: an explicitly given runner is verified just the same", async () => {
    const { launched, spawnFn } = recordingSpawn();
    await expect(
      runStartupMigrations({ env: VALID_ENV, bundledRunnerOnly: true, scriptPath: writeRunner(""), spawnFn })
    ).rejects.toThrow(NOT_INTACT);
    expect(launched).toEqual([]);
  });

  it("nothing announces a migration until the runner has been verified", async () => {
    // The announcement is what an operator reads as "migrations are running";
    // it must not precede the verification that can still refuse the runner.
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { spawnFn } = recordingSpawn();
      await expect(
        runStartupMigrations({ env: VALID_ENV, bundledRunnerOnly: true, candidates: [writeRunner("")], spawnFn })
      ).rejects.toThrow(NOT_INTACT);
      expect(log.mock.calls.some((call) => String(call[0]).includes("Running database migrations"))).toBe(false);

      // ...and once the runner is verified, the announcement is the first thing printed.
      log.mockClear();
      await expect(
        runStartupMigrations({ env: VALID_ENV, bundledRunnerOnly: true, candidates: [writeRunner(OWN_RUNNER)], spawnFn })
      ).resolves.toBeUndefined();
      expect(String(log.mock.calls[0][0])).toContain("[startup] Running database migrations before opening any port");
    } finally {
      log.mockRestore();
    }
  });

  it("with no database configured nothing is read from disk and nothing is launched", async () => {
    const { launched, spawnFn } = recordingSpawn();
    await expect(
      runStartupMigrations({ env: {}, bundledRunnerOnly: true, candidates: [writeRunner("")], spawnFn })
    ).rejects.toThrow(/DATABASE_URL is not set/);
    expect(launched).toEqual([]);
  });

  it("in TypeScript source (bundledRunnerOnly off) the runner is not required to carry a banner", async () => {
    const { launched, spawnFn } = recordingSpawn();
    const file = writeRunner("console.log('scripts/migrate.mjs, run by tsx');\n");
    await expect(runStartupMigrations({ env: VALID_ENV, scriptPath: file, spawnFn })).resolves.toBeUndefined();
    expect(launched).toEqual([[file]]);
  });
});

describe("runStartupMigrations - every failure mode is fatal", () => {
  it("rejects when DATABASE_URL is missing, without spawning anything", async () => {
    let spawned = false;
    const spawnFn = ((..._a: any[]) => {
      spawned = true;
      return new EventEmitter() as any;
    }) as any;

    await expect(
      runStartupMigrations({ env: {}, scriptPath: "/tmp/whatever.mjs", spawnFn })
    ).rejects.toThrow(StartupMigrationError);
    expect(spawned).toBe(false);
  });

  it("rejects when DATABASE_URL is present but blank", async () => {
    await expect(
      runStartupMigrations({ env: { DATABASE_URL: "   " }, scriptPath: "/tmp/x.mjs", spawnFn: fakeSpawn({ code: 0 }) })
    ).rejects.toThrow(StartupMigrationError);
  });

  it("Test 3: rejects on a non-zero migration exit code", async () => {
    await expect(
      runStartupMigrations({ env: VALID_ENV, scriptPath: "/tmp/x.mjs", spawnFn: fakeSpawn({ code: 1 }) })
    ).rejects.toThrow(/exited with code 1/);
  });

  it("rejects when the migration process is killed by a signal", async () => {
    await expect(
      runStartupMigrations({ env: VALID_ENV, scriptPath: "/tmp/x.mjs", spawnFn: fakeSpawn({ code: null, signal: "SIGKILL" }) })
    ).rejects.toThrow(/terminated by signal SIGKILL/);
  });

  it("rejects when the child process cannot be launched at all", async () => {
    await expect(
      runStartupMigrations({
        env: VALID_ENV,
        scriptPath: "/tmp/x.mjs",
        spawnFn: fakeSpawn({ launchError: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) }),
      })
    ).rejects.toThrow(/Failed to launch the migration process/);
  });

  it("resolves only when the migration process exits 0", async () => {
    await expect(
      runStartupMigrations({ env: VALID_ENV, scriptPath: "/tmp/x.mjs", spawnFn: fakeSpawn({ code: 0 }) })
    ).resolves.toBeUndefined();
  });

  it("never includes the DATABASE_URL value in any thrown error", async () => {
    const secretEnv = { DATABASE_URL: "mysql://produser:SuperSecret123@db.internal.example.com:3306/ipenovel" };
    try {
      await runStartupMigrations({ env: secretEnv, scriptPath: "/tmp/x.mjs", spawnFn: fakeSpawn({ code: 1 }) });
      throw new Error("should have rejected");
    } catch (error: any) {
      expect(error.message).not.toContain("SuperSecret123");
      expect(error.message).not.toContain("produser");
      expect(error.message).not.toContain("db.internal.example.com");
    }
  });
});

describe("the built server bootstrap wires migrations before listen()", () => {
  /** Comments are stripped so these assertions describe real code, never prose that merely quotes the old pattern. */
  function codeOnly(source: string): string {
    return source
      .replace(/\r\n/g, "\n")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((line) => line.replace(/\/\/.*$/, ""))
      .join("\n");
  }

  const indexSource = codeOnly(fs.readFileSync(path.join(repoRoot, "server", "_core", "index.ts"), "utf8"));

  it("awaits ensureDatabaseMigrated before constructing express or listening", () => {
    const migrateIndex = indexSource.indexOf("await ensureDatabaseMigrated()");
    const expressIndex = indexSource.indexOf("const app = express()");
    // The real HTTP listener, anchored on the line it logs. isPortAvailable's
    // throwaway probe socket uses textually identical `server.listen(port,`,
    // but is only ever reached from findAvailablePort - i.e. after
    // migrations - so the announcement is the unambiguous marker.
    const listenIndex = indexSource.lastIndexOf("server.listen(port,");
    const runningLogIndex = indexSource.indexOf("Server running on");

    expect(migrateIndex).toBeGreaterThan(-1);
    expect(expressIndex).toBeGreaterThan(migrateIndex);
    expect(listenIndex).toBeGreaterThan(migrateIndex);
    expect(runningLogIndex).toBeGreaterThan(migrateIndex);
  });

  it("fails closed with a non-zero exit code and never logs the raw error object", () => {
    expect(indexSource).not.toContain("startServer().catch(console.error)");
    expect(indexSource).toMatch(/process\.exitCode\s*=\s*1/);
    expect(indexSource).toContain("safeErrorSummary(error)");
  });

  it("prints the bootstrap's own sanitized reasons in full (IPE-135-R34A)", () => {
    // StartupMigrationError messages are fixed text plus validated
    // identifiers. Through the generic sanitizer they were cut to 200
    // characters and lost the file names an operator needs ("they were not
    // built together" arrived as "they were not").
    expect(indexSource).toContain('import { ensureDatabaseMigrated, StartupMigrationError } from "./startupMigrations";');
    expect(indexSource).toMatch(
      /error instanceof PreviewIdentityGuardError \|\| error instanceof StartupMigrationError\s*\? error\.message\s*: safeErrorSummary\(error\)/
    );
  });

  it("a built executable may only run the migration runner built with it (IPE-135-R34A)", () => {
    const helper = fs
      .readFileSync(path.join(repoRoot, "server", "_core", "startupMigrations.ts"), "utf8")
      .replace(/\r\n/g, "\n");
    const code = helper
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((line) => line.replace(/\/\/.*$/, ""))
      .join("\n");
    // The restriction is the default inside a bundle produced by the build.
    expect(code).toContain("options.bundledRunnerOnly ?? isCompiledArtifact()");
    expect(code).toMatch(/if \(options\.bundledRunnerOnly\) \{\s*return \[path\.resolve\(moduleDir, BUNDLED_MIGRATION_RUNNER_NAME\)\];\s*\}/);
    // And the runner's banner is checked before anything is spawned.
    const verifyAt = code.indexOf("if (bundledRunnerOnly) assertRunnerBelongsToThisArtifact(scriptPath);");
    const spawnAt = code.indexOf("spawnFn(process.execPath, [scriptPath]");
    expect(verifyAt).toBeGreaterThan(-1);
    expect(spawnAt).toBeGreaterThan(verifyAt);
  });

  it("does not reimplement drizzle migration logic in the server bootstrap", () => {
    expect(indexSource).not.toContain("drizzle-orm/mysql2/migrator");
    expect(indexSource).not.toContain("migrationsFolder");
  });
});

describe("package.json no longer double-runs migrations", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));

  it("start only launches the built executable (which migrates itself)", () => {
    expect(pkg.scripts.start).toBe("NODE_ENV=production node dist/index.js");
    expect(pkg.scripts.start).not.toContain("scripts/migrate.mjs");
  });

  it("keeps the manual db:migrate command pointing at the single migration implementation", () => {
    expect(pkg.scripts["db:migrate"]).toBe("node scripts/migrate.mjs");
  });
});

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BUILD_BANNER_PREFIX,
  BUILD_COMPONENT_MIGRATION_RUNNER,
  BUILD_COMPONENT_SERVER,
  BUILD_MANIFEST_NAME,
  BUILD_TARGET_ENV,
  BUILD_TARGETS,
  BuildContractError,
  BUNDLED_MIGRATION_RUNNER_NAME,
  BUNDLED_SERVER_NAME,
  buildBanner,
  bundledMigrationRunnerPath,
  COMPILED_BUILD_TARGET_DEFINE,
  evaluateBuildContract,
  loadBuildContract,
  NO_BUILD_CONTRACT,
  parseBuildManifestText,
  readBuildBanner,
  removeBuildManifest,
  removeBundledMigrationRunner,
  resolveRequestedBuildTarget,
  writeBuildManifest,
} from "../../scripts/lib/buildContract.mjs";

/**
 * IPE-135-R33/R34A — unit coverage for the server artifact's build contract.
 *
 * The contract has four halves, and each is covered here with the REAL code:
 *   - the pure reconciliation rules (what "contracted", "generic" and
 *     "inconsistent" mean for a compiled identity plus a manifest),
 *   - the manifest file helpers (exact bytes, removal),
 *   - the build banner (how a server executable and a migration runner
 *     recognize that they were built together),
 *   - scripts/build-server.mjs itself, run as a child process into temporary
 *     output directories: a generic build leaves no manifest and removes a
 *     stale one; every build also writes the migration runner built with the
 *     server; the preview target writes exactly
 *     {"buildTarget":"preview-pr135"}; and an unknown target fails the build
 *     before touching any output - through `pnpm build` too, where the
 *     preflight stops it before Vite even starts (F02).
 *
 * Booting the really built artifacts (and running the migration runner
 * against them) lives in server/_core/artifactContract.subprocess.test.ts.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const buildScript = path.join(repoRoot, "scripts", "build-server.mjs");

/**
 * Every file below a directory with its content hash - "unchanged" means
 * all of this is equal. Directories named by this file or by another
 * artifact-contract test (their own fixtures under dist/) are left out.
 */
function snapshotDirectory(directory: string): string[] {
  if (!existsSync(directory)) return ["(absent)"];
  const entries: string[] = [];
  const walk = (relative: string) => {
    for (const entry of readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith("contract-")) walk(child);
      } else {
        entries.push(`${child}:${createHash("sha256").update(readFileSync(path.join(directory, child))).digest("hex")}`);
      }
    }
  };
  walk("");
  return entries.sort();
}

describe("resolveRequestedBuildTarget - what a build may ask for", () => {
  it.each([
    ["undefined", undefined],
    ["empty", ""],
    ["whitespace", "   "],
  ])("no request (%s) is a generic build", (_label, raw) => {
    expect(resolveRequestedBuildTarget(raw)).toBe("");
  });

  it("accepts the preview target, also padded", () => {
    expect(resolveRequestedBuildTarget("preview-pr135")).toBe("preview-pr135");
    expect(resolveRequestedBuildTarget("  preview-pr135 ")).toBe("preview-pr135");
    expect([...BUILD_TARGETS]).toEqual(["preview-pr135"]);
  });

  it.each(["preview-pr999", "PREVIEW-PR135", "preview-pr135x", "production", "generic", "preview pr135"])(
    "an unknown target (%j) throws instead of building something unspecified",
    (raw) => {
      expect(() => resolveRequestedBuildTarget(raw)).toThrow(BuildContractError);
      try {
        resolveRequestedBuildTarget(raw);
      } catch (error) {
        expect((error as Error).message).toContain(`unknown ${BUILD_TARGET_ENV}`);
        // Only identifier-like values are echoed back.
        expect((error as Error).message).not.toContain("preview pr135");
      }
    }
  );
});

describe("parseBuildManifestText - only the one shape the build writes is a manifest", () => {
  it("accepts exactly {\"buildTarget\":\"preview-pr135\"}, with or without surrounding whitespace", () => {
    expect(parseBuildManifestText('{"buildTarget":"preview-pr135"}')).toEqual({ ok: true, buildTarget: "preview-pr135" });
    expect(parseBuildManifestText('\n{"buildTarget":"preview-pr135"}\n')).toEqual({ ok: true, buildTarget: "preview-pr135" });
  });

  it.each([
    ["truncated JSON", '{"buildTarget":"preview-pr135"'],
    ["not JSON", "preview-pr135"],
    ["empty", ""],
    ["an empty object", "{}"],
    ["an empty target", '{"buildTarget":""}'],
    ["an unknown target", '{"buildTarget":"preview-pr999"}'],
    ["a non-string target", '{"buildTarget":135}'],
    ["extra keys", '{"buildTarget":"preview-pr135","other":1}'],
    ["an array", '[{"buildTarget":"preview-pr135"}]'],
    ["null", "null"],
    ["undefined", undefined],
  ])("rejects %s", (_label, text) => {
    expect(parseBuildManifestText(text)).toEqual({ ok: false });
  });
});

describe("evaluateBuildContract - compiled identity reconciled with the manifest", () => {
  const MANIFEST = '{"buildTarget":"preview-pr135"}';
  const generic = { buildTarget: null, problems: [] };

  it("exactly one build target exists today - a change detector for the cross-target mismatch rule", () => {
    // While a single target exists, a valid manifest can never name a
    // DIFFERENT known target than the bundle, so evaluateBuildContract's
    // cross-target mismatch branch is unreachable and cannot be covered by a
    // real input (a mutation of it survives by design). Adding a second build
    // target MUST come with a test for that branch: a manifest for target B
    // next to a bundle built for target A has to be fatal.
    expect([...BUILD_TARGETS]).toEqual(["preview-pr135"]);
  });

  it.each([
    ["no compiled identity, no manifest", { compiledBuildTarget: undefined, manifestText: null }, generic],
    ["null compiled identity, no manifest", { compiledBuildTarget: null, manifestText: null }, generic],
    ["a bundle built without a target, no manifest", { compiledBuildTarget: "", manifestText: null }, generic],
    ["the contract, declared by the manifest alone (unbundled migrate.mjs)", { compiledBuildTarget: undefined, manifestText: MANIFEST }, { buildTarget: "preview-pr135", problems: [] }],
    ["the contract, compiled identity and manifest in agreement", { compiledBuildTarget: "preview-pr135", manifestText: MANIFEST }, { buildTarget: "preview-pr135", problems: [] }],
    ["the contract, padded compiled identity", { compiledBuildTarget: " preview-pr135 ", manifestText: MANIFEST }, { buildTarget: "preview-pr135", problems: [] }],
  ])("$1 -> $3", (_label, input, expected) => {
    expect(evaluateBuildContract(input)).toEqual(expected);
  });

  it.each([
    ["manifest missing next to a contracted bundle", { compiledBuildTarget: "preview-pr135", manifestText: null }, /build manifest "build-target\.json" is missing for an artifact built with target "preview-pr135"/],
    ["malformed manifest next to a contracted bundle", { compiledBuildTarget: "preview-pr135", manifestText: "{" }, /unreadable or malformed/],
    ["malformed manifest next to a generic bundle", { compiledBuildTarget: "", manifestText: "{" }, /unreadable or malformed/],
    ["malformed manifest next to an unbundled module", { compiledBuildTarget: undefined, manifestText: "{" }, /unreadable or malformed/],
    ["a contracted manifest next to a bundle built without a target", { compiledBuildTarget: "", manifestText: MANIFEST }, /declares build target "preview-pr135" but this artifact was built without a build target/],
    ["a compiled identity this server does not know", { compiledBuildTarget: "preview-pr999", manifestText: MANIFEST }, /compiled build target "preview-pr999" is not a known build target/],
    ["a non-string compiled identity", { compiledBuildTarget: 135 as unknown as string, manifestText: null }, /compiled build target is not a known build target/],
  ])("FATAL: %s", (_label, input, expected) => {
    const contract = evaluateBuildContract(input);
    expect(contract.buildTarget).toBeNull();
    expect(contract.problems).toHaveLength(1);
    expect(contract.problems[0]).toMatch(expected);
  });

  it("an inconsistent artifact declares NOTHING usable, even when one side is valid", () => {
    // The guard keys off `problems`, never off a half-usable buildTarget.
    for (const contract of [
      evaluateBuildContract({ compiledBuildTarget: "preview-pr135", manifestText: null }),
      evaluateBuildContract({ compiledBuildTarget: "", manifestText: MANIFEST }),
    ]) {
      expect(contract.buildTarget).toBeNull();
      expect(contract.problems.length).toBeGreaterThan(0);
    }
  });

  it("messages never quote arbitrary manifest content", () => {
    const contract = evaluateBuildContract({
      compiledBuildTarget: "preview-pr135",
      manifestText: '{"buildTarget":"mysql://user:SuperSecretPassword123@host/db"}',
    });
    expect(contract.problems.join(" ")).not.toContain("SuperSecretPassword123");
    expect(contract.problems.join(" ")).not.toContain("mysql://");
  });
});

describe("manifest files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ipe-build-manifest-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const manifestPath = () => path.join(dir, BUILD_MANIFEST_NAME);

  it("writeBuildManifest writes exactly {\"buildTarget\":\"preview-pr135\"} - no spaces, no trailing newline", () => {
    writeBuildManifest(dir, "preview-pr135");
    expect(readFileSync(manifestPath(), "utf8")).toBe('{"buildTarget":"preview-pr135"}');
  });

  it("writeBuildManifest creates the output directory and refuses unknown targets", () => {
    const nested = path.join(dir, "a", "b");
    writeBuildManifest(nested, "preview-pr135");
    expect(readFileSync(path.join(nested, BUILD_MANIFEST_NAME), "utf8")).toBe('{"buildTarget":"preview-pr135"}');
    expect(() => writeBuildManifest(dir, "preview-pr999")).toThrow(BuildContractError);
  });

  it("removeBuildManifest is idempotent and leaves other files alone", () => {
    writeBuildManifest(dir, "preview-pr135");
    writeFileSync(path.join(dir, "index.js"), "// bundle");
    removeBuildManifest(dir);
    removeBuildManifest(dir);
    removeBuildManifest(path.join(dir, "does-not-exist"));
    expect(readdirSync(dir)).toEqual(["index.js"]);
  });

  it("loadBuildContract: absent file, valid file, unreadable file", () => {
    expect(loadBuildContract({ compiledBuildTarget: "preview-pr135", manifestUrl: pathToFileURL(manifestPath()) })).toEqual({
      buildTarget: null,
      problems: [expect.stringMatching(/is missing for an artifact built with target "preview-pr135"/)],
    });
    writeBuildManifest(dir, "preview-pr135");
    expect(loadBuildContract({ compiledBuildTarget: "preview-pr135", manifestUrl: pathToFileURL(manifestPath()) })).toEqual({
      buildTarget: "preview-pr135",
      problems: [],
    });
    // A directory where the file should be: exists, but cannot be read as a
    // file on any platform - an integrity problem, never an absence.
    rmSync(manifestPath());
    mkdirSync(manifestPath());
    const unreadable = loadBuildContract({ compiledBuildTarget: undefined, manifestUrl: manifestPath() });
    expect(unreadable.buildTarget).toBeNull();
    expect(unreadable.problems).toHaveLength(1);
    expect(unreadable.problems[0]).toMatch(/could not be read \([A-Z_]+\)\.$/);
  });

  it("NO_BUILD_CONTRACT is the frozen generic contract", () => {
    expect(NO_BUILD_CONTRACT).toEqual({ buildTarget: null, problems: [] });
    expect(Object.isFrozen(NO_BUILD_CONTRACT)).toBe(true);
    expect(Object.isFrozen(NO_BUILD_CONTRACT.problems)).toBe(true);
  });

  it("the migration runner's place is <outdir>/migrate.mjs, and removing it is idempotent", () => {
    expect(bundledMigrationRunnerPath(path.join(dir, "dist"))).toBe(path.join(dir, "dist", BUNDLED_MIGRATION_RUNNER_NAME));
    expect(BUNDLED_MIGRATION_RUNNER_NAME).toBe("migrate.mjs");
    expect(BUNDLED_SERVER_NAME).toBe("index.js");
    writeFileSync(bundledMigrationRunnerPath(dir), "/* a runner left by an earlier build */");
    writeBuildManifest(dir, "preview-pr135");
    writeFileSync(path.join(dir, "index.js"), "// bundle");
    removeBundledMigrationRunner(dir);
    removeBundledMigrationRunner(dir);
    removeBundledMigrationRunner(path.join(dir, "does-not-exist"));
    expect(readdirSync(dir).sort()).toEqual(["build-target.json", "index.js"]);
  });
});

describe("build banner - how a server executable and a migration runner recognize each other", () => {
  it("is a fixed comment naming the component and its build target", () => {
    expect(buildBanner(BUILD_COMPONENT_SERVER, "")).toBe("/* ipenovel-build component=server build-target=none */");
    expect(buildBanner(BUILD_COMPONENT_MIGRATION_RUNNER, "preview-pr135")).toBe(
      "/* ipenovel-build component=migration-runner build-target=preview-pr135 */"
    );
    expect(buildBanner(BUILD_COMPONENT_SERVER, "preview-pr135").startsWith(BUILD_BANNER_PREFIX)).toBe(true);
  });

  it("is read back from the head of a bundle", () => {
    expect(readBuildBanner(`${buildBanner("migration-runner", "preview-pr135")}\nconsole.log("runner");\n`)).toEqual({
      component: "migration-runner",
      buildTarget: "preview-pr135",
    });
    // A generic bundle reports "" - "built without a target", not "unknown".
    expect(readBuildBanner(buildBanner("server", ""))).toEqual({ component: "server", buildTarget: "" });
  });

  it.each([
    ["empty", ""],
    ["not a string", undefined],
    ["a file that does not start with it", `// something first\n${buildBanner("server", "")}`],
    ["unterminated", "/* ipenovel-build component=server build-target=none"],
    ["naming an unknown build target", "/* ipenovel-build component=server build-target=preview-pr999 */"],
    ["naming a target with unexpected characters", "/* ipenovel-build component=server build-target=ne;ne */"],
    ["pushed beyond the first 256 characters", `${" ".repeat(300)}${buildBanner("server", "")}`],
  ])("is NOT found in a file that is %s", (_label, fileHead) => {
    expect(readBuildBanner(fileHead)).toBeNull();
  });
});

describe("scripts/build-server.mjs - the real build, into temporary output directories", () => {
  let labRoot: string;
  const outdir = (name: string) => path.join(labRoot, name);

  function runScript(args: string[], target?: string) {
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.IPE_BUILD_TARGET;
    if (target !== undefined) env.IPE_BUILD_TARGET = target;
    return spawnSync(process.execPath, [buildScript, ...args], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      timeout: 120_000,
    });
  }
  const runBuild = (target: string | undefined, name: string) => runScript(["--outdir", outdir(name)], target);
  const runPreflight = (target: string | undefined, name: string) =>
    runScript(["--outdir", outdir(name), "--preflight"], target);
  const bannerOf = (name: string, file: string) => readBuildBanner(readFileSync(path.join(outdir(name), file), "utf8"));

  beforeAll(() => {
    // Inside the git-ignored dist/ so the bundles could resolve the repo's
    // node_modules exactly like a real build output would.
    labRoot = path.join(repoRoot, "dist", `contract-unit-${randomUUID()}`);
    mkdirSync(labRoot, { recursive: true });
  }, 30_000);

  afterAll(() => {
    rmSync(labRoot, { recursive: true, force: true });
  });

  it("a generic build writes the server bundles AND the migration runner, and no manifest", () => {
    const result = runBuild(undefined, "generic");
    expect(result.status).toBe(0);
    expect(readdirSync(outdir("generic")).sort()).toEqual(["index.js", "migrate.mjs", "notifications-tick.js"]);
    expect(result.stdout).toContain("no artifact contract (generic build)");
    expect(result.stdout).toContain("server bundle and migration runner written to");
    // Both bundles carry the generic banner, and the runner really is the migration code.
    expect(bannerOf("generic", "index.js")).toEqual({ component: "server", buildTarget: "" });
    expect(bannerOf("generic", "migrate.mjs")).toEqual({ component: "migration-runner", buildTarget: "" });
    const runner = readFileSync(path.join(outdir("generic"), "migrate.mjs"), "utf8");
    expect(runner).toContain("Acquiring migration lock");
    expect(runner).toContain("Verifying required schema objects (read-only)");
    expect(runner).not.toContain("__IPE_BUILD_TARGET__");
  }, 60_000);

  it("the preview target writes exactly {\"buildTarget\":\"preview-pr135\"}, stamps both bundles, and builds different bundles", () => {
    const result = runBuild("preview-pr135", "preview");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`artifact contract "preview-pr135"`);
    expect(readdirSync(outdir("preview")).sort()).toEqual(["build-target.json", "index.js", "migrate.mjs", "notifications-tick.js"]);
    expect(readFileSync(path.join(outdir("preview"), BUILD_MANIFEST_NAME), "utf8")).toBe('{"buildTarget":"preview-pr135"}');
    expect(bannerOf("preview", "index.js")).toEqual({ component: "server", buildTarget: "preview-pr135" });
    expect(bannerOf("preview", "migrate.mjs")).toEqual({ component: "migration-runner", buildTarget: "preview-pr135" });
    const genericBundle = readFileSync(path.join(outdir("generic"), "index.js"), "utf8");
    const previewBundle = readFileSync(path.join(outdir("preview"), "index.js"), "utf8");
    expect(previewBundle).not.toBe(genericBundle);
    // The identity is a compiled-in literal: no placeholder identifier is left behind in any bundle.
    for (const name of ["generic", "preview"]) {
      for (const file of ["index.js", "notifications-tick.js", "migrate.mjs"]) {
        expect(readFileSync(path.join(outdir(name), file), "utf8"), `${name}/${file}`).not.toContain(COMPILED_BUILD_TARGET_DEFINE);
      }
    }
    // The runner is rebuilt for the target as well - it is not the generic one with a new banner.
    expect(readFileSync(path.join(outdir("preview"), "migrate.mjs"), "utf8")).not.toBe(
      readFileSync(path.join(outdir("generic"), "migrate.mjs"), "utf8")
    );
  }, 60_000);

  it("an unknown target fails the build and writes nothing - not even the output directory", () => {
    const result = runBuild("preview-pr999", "unknown");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`unknown ${BUILD_TARGET_ENV} "preview-pr999"`);
    expect(existsSync(outdir("unknown"))).toBe(false);
  }, 60_000);

  it("an unknown target fails BEFORE touching an existing contracted output", () => {
    const before = snapshotDirectory(outdir("preview"));
    const rejected = runBuild("nope", "preview");
    expect(rejected.status).toBe(1);
    expect(snapshotDirectory(outdir("preview"))).toEqual(before);
    expect(readFileSync(path.join(outdir("preview"), BUILD_MANIFEST_NAME), "utf8")).toBe('{"buildTarget":"preview-pr135"}');
  }, 60_000);

  it("F02 - --preflight validates the target and reads or writes nothing else", () => {
    const generic = runPreflight(undefined, "preflight-generic");
    expect(generic.status).toBe(0);
    expect(generic.stdout).toContain("[build-contract] preflight passed: no artifact contract (generic build).");
    expect(existsSync(outdir("preflight-generic"))).toBe(false);

    const preview = runPreflight("preview-pr135", "preflight-preview");
    expect(preview.status).toBe(0);
    expect(preview.stdout).toContain(`[build-contract] preflight passed: artifact contract "preview-pr135".`);
    expect(existsSync(outdir("preflight-preview"))).toBe(false);

    const unknown = runPreflight("preview-pr999", "preflight-unknown");
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain(`unknown ${BUILD_TARGET_ENV} "preview-pr999"`);
    expect(unknown.stdout).toBe("");
    expect(existsSync(outdir("preflight-unknown"))).toBe(false);
  }, 60_000);

  it("F02 - --preflight with an unknown target leaves an existing contracted output byte-identical", () => {
    const before = snapshotDirectory(outdir("preview"));
    const rejected = runPreflight("not-a-known-target", "preview");
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(snapshotDirectory(outdir("preview"))).toEqual(before);
  }, 60_000);

  it("an unknown argument is rejected instead of being ignored", () => {
    const result = runScript(["--bogus"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unknown argument "--bogus"');
  }, 60_000);

  it("a normal build removes the stale manifest AND replaces the stale migration runner of an earlier contracted build", () => {
    // Contracted, then generic, into the SAME directory.
    expect(runBuild("preview-pr135", "stale").status).toBe(0);
    expect(readFileSync(path.join(outdir("stale"), BUILD_MANIFEST_NAME), "utf8")).toBe('{"buildTarget":"preview-pr135"}');
    const contractedRunner = readFileSync(path.join(outdir("stale"), "migrate.mjs"), "utf8");
    const result = runBuild(undefined, "stale");
    expect(result.status).toBe(0);
    expect(readdirSync(outdir("stale")).sort()).toEqual(["index.js", "migrate.mjs", "notifications-tick.js"]);
    // ... and both bundles are the generic ones again (identical to the plain generic build).
    for (const file of ["index.js", "migrate.mjs"]) {
      expect(readFileSync(path.join(outdir("stale"), file), "utf8")).toBe(readFileSync(path.join(outdir("generic"), file), "utf8"));
    }
    expect(readFileSync(path.join(outdir("stale"), "migrate.mjs"), "utf8")).not.toBe(contractedRunner);
    expect(bannerOf("stale", "migrate.mjs")).toEqual({ component: "migration-runner", buildTarget: "" });
  }, 60_000);
});

describe("build pipeline wiring", () => {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const buildServer = readFileSync(buildScript, "utf8").replace(/\r\n/g, "\n");
  const workflow = readFileSync(
    path.join(repoRoot, ".github", "workflows", "m29-3-7-chapter-editor-release-gate.yml"),
    "utf8"
  );

  it("package.json builds the server bundles through scripts/build-server.mjs and starts the same executable", () => {
    expect(pkg.scripts.start).toBe("NODE_ENV=production node dist/index.js");
    // No script bundles the server through the raw CLI any more (it cannot stamp a build target).
    for (const [name, script] of Object.entries(pkg.scripts as Record<string, string>)) {
      expect(script, name).not.toMatch(/esbuild server\/_core\/index\.ts/);
    }
    expect(pkg.devDependencies.esbuild).toBeDefined();
  });

  it("F02 - package.json runs the preflight BEFORE Vite, and bundles the server after it", () => {
    expect(pkg.scripts.build).toBe("node scripts/build-server.mjs --preflight && vite build && node scripts/build-server.mjs");
    const preflightAt = pkg.scripts.build.indexOf("node scripts/build-server.mjs --preflight");
    const viteAt = pkg.scripts.build.indexOf("vite build");
    const bundleAt = pkg.scripts.build.lastIndexOf("node scripts/build-server.mjs");
    for (const at of [preflightAt, viteAt, bundleAt]) expect(at).toBeGreaterThan(-1);
    expect(preflightAt).toBeLessThan(viteAt);
    expect(viteAt).toBeLessThan(bundleAt);
    // "&&": a failed preflight stops the whole build.
    expect(pkg.scripts.build).toContain("--preflight && vite build && ");
    // Vite is reached through exactly one place, so no path around the preflight exists.
    expect([...pkg.scripts.build.matchAll(/vite build/g)]).toHaveLength(1);
  });

  it("F02 - `pnpm build` with an unknown target exits 1 before Vite starts and leaves the existing dist/ byte-identical", () => {
    // The real pipeline entry, exactly as a build job runs it: `pnpm build`.
    const dist = path.join(repoRoot, "dist");
    const before = snapshotDirectory(dist);
    const env: Record<string, string | undefined> = { ...process.env, CI: "1" };
    delete env.IPE_BUILD_TARGET;
    // npm_execpath points at the pnpm entry ONLY when this suite itself was
    // launched by a pnpm run script (`pnpm test`). Through other launchers it
    // points at npm's own CLI - release-gate-check.mjs spawns the suite via
    // `npx vitest run`, and `node <npm-cli> build` answers "Unknown command:
    // build" instead of running the repo build. Only trust it when it really
    // is pnpm; otherwise run `pnpm` from PATH, exactly as a build job does.
    const npmExecpath = process.env.npm_execpath ?? "";
    const pnpmEntry = /pnpm\.(?:cjs|mjs|js)$/i.test(npmExecpath) ? npmExecpath : "";
    const result = pnpmEntry
      ? spawnSync(process.execPath, [pnpmEntry, "build"], { cwd: repoRoot, env: { ...env, IPE_BUILD_TARGET: "not-a-known-target" }, encoding: "utf8", timeout: 240_000 })
      : spawnSync("pnpm", ["build"], { cwd: repoRoot, env: { ...env, IPE_BUILD_TARGET: "not-a-known-target" }, encoding: "utf8", timeout: 240_000, shell: true });
    expect(result.status).toBe(1);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain(`unknown ${BUILD_TARGET_ENV} "not-a-known-target"`);
    // Vite's banner would be the first thing it prints.
    expect(output).not.toMatch(/vite v\d+\.\d+\.\d+/);
    expect(output).not.toContain("building for production");
    expect(snapshotDirectory(dist)).toEqual(before);
  }, 180_000);

  it("the build script stamps the identity, removes a stale manifest and runner first, bundles the runner with the same define, and writes the manifest last", () => {
    const code = buildServer
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((line) => line.replace(/^\s*\/\/.*$/, ""))
      .join("\n");
    expect(code).toContain(`[COMPILED_BUILD_TARGET_DEFINE]: JSON.stringify(buildTarget)`);
    const resolveAt = code.indexOf("resolveRequestedBuildTarget(process.env[BUILD_TARGET_ENV])");
    const preflightAt = code.indexOf("if (preflight) {");
    const removeManifestAt = code.indexOf("removeBuildManifest(outdir);");
    const removeRunnerAt = code.indexOf("removeBundledMigrationRunner(outdir);");
    const serverBundleAt = code.indexOf('entryPoints: ["server/_core/index.ts"]');
    const serverBannerAt = code.indexOf("banner: { js: buildBanner(BUILD_COMPONENT_SERVER, buildTarget) }");
    const runnerBundleAt = code.indexOf('entryPoints: ["scripts/migrate.mjs"]');
    const runnerBannerAt = code.indexOf("banner: { js: buildBanner(BUILD_COMPONENT_MIGRATION_RUNNER, buildTarget) }");
    const writeAt = code.indexOf("if (buildTarget) writeBuildManifest(outdir, buildTarget);");
    for (const at of [resolveAt, preflightAt, removeManifestAt, removeRunnerAt, serverBundleAt, serverBannerAt, runnerBundleAt, runnerBannerAt, writeAt]) {
      expect(at).toBeGreaterThan(-1);
    }
    expect(resolveAt).toBeLessThan(preflightAt);
    expect(preflightAt).toBeLessThan(removeManifestAt);
    expect(removeManifestAt).toBeLessThan(removeRunnerAt);
    expect(removeRunnerAt).toBeLessThan(serverBundleAt);
    expect(serverBundleAt).toBeLessThan(runnerBundleAt);
    expect(runnerBundleAt).toBeLessThan(writeAt);
    // The preflight returns before anything is removed or built.
    expect(code.slice(preflightAt, removeManifestAt)).toMatch(/return;/);
    // The runner is written next to the server executable, under its fixed name.
    expect(code).toContain("outfile: bundledMigrationRunnerPath(outdir)");
    // Both bundles are built from the same output options - the same compile-time identity.
    expect(code).toMatch(/await build\(\{\s*\.\.\.output,\s*entryPoints: \["scripts\/migrate\.mjs"\]/);
    expect(code).toMatch(/await build\(\{\s*\.\.\.output,\s*entryPoints: \["server\/_core\/index\.ts"\]/);
    // The preflight writes nothing at all: no build call precedes its return.
    expect(code.slice(preflightAt, removeManifestAt)).not.toContain("await build(");
  });

  it("the runtime never reads the build-time variable - the identity cannot come from a runtime environment", () => {
    const stripComments = (source: string) =>
      source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const relative of [
      "scripts/lib/previewIdentity.mjs",
      "scripts/lib/buildContract.mjs",
      "scripts/migrate.mjs",
      "server/_core/previewIdentityGuard.ts",
      "server/_core/startupMigrations.ts",
      "server/_core/index.ts",
    ]) {
      const code = stripComments(readFileSync(path.join(repoRoot, relative), "utf8"));
      // Only scripts/build-server.mjs resolves the build-time variable; the
      // shared contract module merely NAMES it (for messages), it never reads it.
      expect(code, relative).not.toMatch(/process\.env\.(IPE_BUILD_TARGET|BUILD_TARGET_ENV)/);
      expect(code, relative).not.toMatch(/env\[(IPE_BUILD_TARGET|BUILD_TARGET_ENV)\]/);
      expect(code, relative).not.toMatch(/env\.IPE_BUILD_TARGET/);
    }
    const buildContractCode = stripComments(readFileSync(path.join(repoRoot, "scripts/lib/buildContract.mjs"), "utf8"));
    expect(buildContractCode).toContain(`export const BUILD_TARGET_ENV = "IPE_BUILD_TARGET";`);
    expect(buildContractCode).not.toMatch(/BUILD_TARGET_ENV\]/);
  });

  it("CI qualifies the contract: unit/artifact regression steps and a preview-target build whose stale manifest the normal build must remove", () => {
    expect(workflow).toContain("server/_core/buildContract.test.ts");
    expect(workflow).toContain("server/_core/artifactContract.subprocess.test.ts");
    expect(workflow).toMatch(/IPE_BUILD_TARGET=preview-pr135 pnpm build/);
    expect(workflow).toMatch(/test "\$\(cat dist\/build-target\.json\)" = '\{"buildTarget":"preview-pr135"\}'/);
    expect(workflow).toMatch(/test ! -e dist\/build-target\.json/);
  });

  it("CI covers the real migration artifact against a provisioned preview database, and never skips it (F03)", () => {
    expect(workflow).toContain("ipenovel_preview_pr135");
    expect(workflow).toContain("server/_core/artifactContract.migration.integration.test.ts");
    expect(workflow).toContain("PREVIEW_TEST_DATABASE_URL");
    expect(workflow).toContain("IPE_REQUIRE_PREVIEW_TEST_DB: \"1\"");
    // The account CI provisions for it is scoped to that database alone.
    expect(workflow).toMatch(
      /GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, REFERENCES, INDEX, ALTER ON `?ipenovel_preview_pr135`?\.\* TO 'ipe_preview_pr135'@'%';/
    );
    expect(workflow).toContain("RESTRICTED_PREVIEW_TEST_DATABASE_URL:");
    expect(workflow).toContain("export PREVIEW_TEST_DATABASE_URL=");
    expect(workflow).toContain("GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, REFERENCES, INDEX, ALTER, TRIGGER ON ipenovel_preview_pr135.* TO 'ipe_trigger_ci'@'%';");
    expect(workflow).not.toMatch(/GRANT[^;]*\bSUPER\b|SET\s+GLOBAL\s+log_bin_trust_function_creators/i);
    // Unknown target through the REAL pipeline: Vite must never start, and the contracted artifact built just before must survive untouched.
    expect(workflow).toMatch(/IPE_BUILD_TARGET=not-a-known-target pnpm build/);
    expect(workflow).toContain("Vite must not start for an unknown IPE_BUILD_TARGET");
    expect(workflow).toContain('test "$(cat dist/build-target.json)" = \'{"buildTarget":"preview-pr135"}\'');
    expect(workflow).toContain("test ! -e dist/build-target.json");
  });

  it("CI runs the startup-migration tests against the artifact they build themselves - no skip for a missing dist/", () => {
    for (const file of [
      "server/_core/startupMigrations.test.ts",
      "server/_core/startupFailClosed.subprocess.test.ts",
      "server/_core/startupMigrationBootstrap.integration.test.ts",
      "server/migration-deployment-safety.test.ts",
    ]) {
      expect(workflow, file).toContain(file);
    }
  });
});

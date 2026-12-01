import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  BUNDLED_MIGRATION_RUNNER_NAME,
  BUILD_MANIFEST_NAME,
  readBuildBanner,
} from "../../scripts/lib/buildContract.mjs";

/**
 * IPE-135-R34A — isolated deployment fixtures for the artifact-contract tests.
 *
 * Every test that boots a built executable gets its OWN deployment root, laid
 * out exactly like a deployed application:
 *
 *   <lab>/<variant>/dist/index.js            the server executable
 *   <lab>/<variant>/dist/migrate.mjs         the migration runner built with it
 *   <lab>/<variant>/dist/build-target.json   the artifact's manifest (contracted builds)
 *   <lab>/<variant>/scripts/migrate.mjs      the source runner (+ scripts/lib)
 *   <lab>/<variant>/drizzle/                 the migrations (only where a migration can really run)
 *
 * Variants are assembled ONCE from a staging build and are never modified by a
 * test: a negative case gets its own variant (for example "contracted, runner
 * missing") instead of a shared fixture being mutated mid-run. Nothing here
 * depends on the developer's own `dist/` - the generic and the contracted
 * bundles are built by the real `scripts/build-server.mjs` into the lab - so
 * no test has to be skipped because of whatever was built last.
 *
 * The lab lives under the git-ignored `dist/` so the bundles resolve the
 * repository's node_modules exactly like a real build output would.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const buildScript = path.join(repoRoot, "scripts", "build-server.mjs");

export const CHILD_TIMEOUT_MS = 120_000;
export const DECOY_RAW_MARKER = "DECOY_RAW_MIGRATE_EXECUTED";

export type ArtifactKind = "generic" | "contracted";
/** Which migration runner sits in dist/: one built for a kind, none, an empty file, or the unbundled source runner. */
export type RunnerKind = ArtifactKind | "none" | "empty" | "source-copy";
export type ManifestKind = "contracted" | "none" | "malformed" | "unknown-target" | "empty" | "note";
export type RawScriptKind = "real" | "decoy" | "none";

export interface DeploymentSpec {
  /** Which server executable the variant is built around. */
  server: ArtifactKind;
  /** Which migration runner sits next to it. Default: the one of the same kind. */
  runner?: RunnerKind;
  /** The manifest next to the bundles. Default: "contracted" for a contracted server, else "none". */
  manifest?: ManifestKind;
  /** scripts/migrate.mjs inside the variant. Default: the real source runner. */
  rawScript?: RawScriptKind;
  /** Copy the migrations (drizzle/) - needed wherever a migration may really run. */
  drizzle?: boolean;
  /** Leave dist/index.js (and notifications-tick.js) out, so dist/ holds ONLY the migration runner. Default: false. */
  withoutServerExecutable?: boolean;
  /** Replace dist/index.js with a copy of the migration runner: a neighbour that is not a server executable. Default: false. */
  serverIsCopyOfRunner?: boolean;
}

export interface ResolvedDeploymentSpec {
  server: ArtifactKind;
  runner: RunnerKind;
  manifest: ManifestKind;
  rawScript: RawScriptKind;
  drizzle: boolean;
  withoutServerExecutable: boolean;
  serverIsCopyOfRunner: boolean;
}

export interface Deployment {
  readonly name: string;
  readonly spec: Readonly<ResolvedDeploymentSpec>;
  /** The application root of this variant (also the working directory of every child). */
  readonly root: string;
  readonly distDir: string;
  readonly serverEntry: string;
  /** dist/migrate.mjs - may not exist. */
  readonly runnerEntry: string;
  /** scripts/migrate.mjs - may not exist. */
  readonly rawRunnerEntry: string;
  /** dist/build-target.json - may not exist. */
  readonly manifestEntry: string;
}

export interface ArtifactLab {
  readonly root: string;
  /** Assembles a new, independent variant. Fails if the name is taken. */
  deploy(name: string, spec: DeploymentSpec): Deployment;
  /**
   * A checkout WITHOUT any build - local development: scripts/migrate.mjs and
   * scripts/lib, no dist/. Independent of every variant.
   */
  sourceOnlyCheckout(options?: { drizzle?: boolean }): Deployment;
  cleanup(): void;
}

/** Only what a Node process needs to start: no database URL, marker or build variable is ever inherited from the developer's shell. */
const KEEP = [
  "PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "USERPROFILE", "APPDATA",
  "LOCALAPPDATA", "PROGRAMDATA", "ProgramFiles", "ProgramFiles(x86)", "HOMEDRIVE", "HOMEPATH",
  "NUMBER_OF_PROCESSORS",
];
const baseChildEnv = Object.fromEntries(
  KEEP.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key] as string])
);

export type ChildEnv = Record<string, string | undefined>;

export interface ChildRun {
  status: number | null;
  output: string;
}

/** Runs `node <args>` with a whitelisted environment (NODE_ENV=production, PORT=0) plus `env`. */
export function runNode(cwd: string, args: string[], env: ChildEnv = {}): ChildRun {
  const result: SpawnSyncReturns<string> = spawnSync(process.execPath, args, {
    cwd,
    env: { ...baseChildEnv, NODE_ENV: "production", PORT: "0", ...env },
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
  });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.replace(/\r/g, "") };
}

/** Boots the variant's server executable the way the hosting platform does (`node dist/index.js`). */
export function bootServer(deployment: Deployment, env: ChildEnv = {}): ChildRun {
  return runNode(deployment.root, [deployment.serverEntry], env);
}

/** Runs the variant's BUNDLED migration runner directly (`node dist/migrate.mjs`). */
export function runBundledRunner(deployment: Deployment, env: ChildEnv = {}): ChildRun {
  return runNode(deployment.root, [deployment.runnerEntry], env);
}

/** Runs the variant's SOURCE runner directly (`node scripts/migrate.mjs` - what `pnpm db:migrate` runs). */
export function runSourceRunner(deployment: Deployment, env: ChildEnv = {}, cwd: string = deployment.root): ChildRun {
  return runNode(cwd, [deployment.rawRunnerEntry], env);
}

export const reachedMigrationLock = (output: string): boolean => output.includes("[migrate] Acquiring migration lock");
export const triedToConnect = (output: string): boolean => /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|PROTOCOL_CONNECTION_LOST/.test(output);

export interface ServerBoot {
  output: string;
  /** The executable announced "Server running". */
  started: boolean;
  exitCode: number | null;
}

/**
 * Boots the variant's server against a REACHABLE database and waits until it
 * either announces that it is listening or exits by itself. A server that
 * started is then terminated, and the promise resolves only once the OS has
 * actually closed the process - and with it the database connection that may
 * hold the migration lock (killing a process does not synchronously release it).
 */
export function bootServerUntilListening(
  deployment: Deployment,
  env: ChildEnv,
  { port, timeoutMs = 180_000 }: { port: number; timeoutMs?: number }
): Promise<ServerBoot> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [deployment.serverEntry], {
      cwd: deployment.root,
      env: { ...baseChildEnv, NODE_ENV: "production", PORT: String(port), ...env },
    });
    let output = "";
    let terminating = false;
    const terminate = () => {
      if (terminating) return;
      terminating = true;
      clearTimeout(timer);
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("Server running")) terminate();
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", () => terminate());
    child.on("close", (code) => {
      clearTimeout(timer);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      const text = output.replace(/\r/g, "");
      resolve({ output: text, started: text.includes("Server running"), exitCode: code });
    });
    const timer = setTimeout(() => terminate(), timeoutMs);
  });
}

/** A TCP port that was free a moment ago, for a server the test boots itself. */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error("could not find a free port"))));
    });
  });
}

function buildStaging(root: string, kind: ArtifactKind): void {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.IPE_BUILD_TARGET;
  if (kind === "contracted") env.IPE_BUILD_TARGET = "preview-pr135";
  const dist = path.join(root, "_staging", kind, "dist");
  const built = spawnSync(process.execPath, [buildScript, "--outdir", dist], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
  });
  if (built.status !== 0) {
    throw new Error(`building the ${kind} staging artifact failed:\n${built.stderr}`);
  }
}

/** Copies the source runner and its libraries into `<root>/scripts` (no dist/). */
function copySourceRunner(root: string, drizzle: boolean): Deployment {
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  cpSync(path.join(repoRoot, "scripts", "migrate.mjs"), path.join(root, "scripts", "migrate.mjs"));
  cpSync(path.join(repoRoot, "scripts", "lib"), path.join(root, "scripts", "lib"), { recursive: true });
  if (drizzle) {
    cpSync(path.join(repoRoot, "drizzle"), path.join(root, "drizzle"), { recursive: true });
  }
  return {
    name: "source-only",
    spec: {
      server: "generic",
      runner: "none",
      manifest: "none",
      rawScript: "real",
      drizzle,
      withoutServerExecutable: true,
      serverIsCopyOfRunner: false,
    },
    root,
    distDir: path.join(root, "dist"),
    serverEntry: path.join(root, "dist", "index.js"),
    runnerEntry: path.join(root, "dist", BUNDLED_MIGRATION_RUNNER_NAME),
    rawRunnerEntry: path.join(root, "scripts", "migrate.mjs"),
    manifestEntry: path.join(root, "dist", BUILD_MANIFEST_NAME),
  };
}

/** The source runner as a decoy that PRETENDS to have migrated successfully. */
const DECOY_SOURCE = [
  "// Test decoy: stands in for the source migration runner (scripts/migrate.mjs).",
  "// If anything executes it, the marker below proves it.",
  `console.log("${DECOY_RAW_MARKER}");`,
  "process.exit(0);",
  "",
].join("\n");

const MANIFEST_TEXT: Record<Exclude<ManifestKind, "contracted">, string | null> = {
  none: null,
  malformed: "not a manifest",
  "unknown-target": '{"buildTarget":"preview-pr999"}',
  empty: "",
  note: '{"note":"preview-pr135"}',
};

/** Which bundles a lab builds. A file that only boots the generic executable does not pay for the contracted one. */
export interface ArtifactLabOptions {
  /** Default: both. A variant may only be deployed for a kind that was built. */
  kinds?: ArtifactKind[];
}

/**
 * Creates a lab and builds the staging artifacts once (by the real build
 * script): a generic build and a build made with IPE_BUILD_TARGET=preview-pr135.
 */
export function createArtifactLab(options: ArtifactLabOptions = {}): ArtifactLab {
  const kinds = options.kinds ?? ["generic", "contracted"];
  const root = path.join(repoRoot, "dist", `contract-fixtures-${randomUUID()}`);
  for (const kind of kinds) buildStaging(root, kind);

  function deploy(name: string, spec: DeploymentSpec): Deployment {
    // A variant is assembled once and then read-only; deploying a name twice
    // would silently share state between tests.
    if (readdirSync(root).includes(name)) {
      throw new Error(`deployment variant "${name}" already exists - give the test its own variant.`);
    }
    if (!kinds.includes(spec.server)) {
      throw new Error(`deployment variant "${name}" needs the ${spec.server} build, which this lab did not make.`);
    }
    const resolved: ResolvedDeploymentSpec = {
      server: spec.server,
      runner: spec.runner ?? spec.server,
      manifest: spec.manifest ?? (spec.server === "contracted" ? "contracted" : "none"),
      rawScript: spec.rawScript ?? "real",
      drizzle: spec.drizzle ?? false,
      withoutServerExecutable: spec.withoutServerExecutable ?? false,
      serverIsCopyOfRunner: spec.serverIsCopyOfRunner ?? false,
    };
    if ((resolved.runner === "generic" || resolved.runner === "contracted") && !kinds.includes(resolved.runner)) {
      throw new Error(`deployment variant "${name}" needs the ${resolved.runner} build, which this lab did not make.`);
    }
    const variantRoot = path.join(root, name);
    const distDir = path.join(variantRoot, "dist");
    mkdirSync(path.join(distDir, "public"), { recursive: true });

    const stagingDist = path.join(root, "_staging", resolved.server, "dist");
    if (!resolved.withoutServerExecutable) {
      for (const file of ["index.js", "notifications-tick.js"]) {
        cpSync(path.join(stagingDist, file), path.join(distDir, file));
      }
    }
    if (resolved.runner === "empty") {
      writeFileSync(path.join(distDir, BUNDLED_MIGRATION_RUNNER_NAME), "");
    } else if (resolved.runner === "source-copy") {
      // The unbundled source runner placed where the built one belongs, with
      // its libraries next to it so that it really runs.
      cpSync(path.join(repoRoot, "scripts", "migrate.mjs"), path.join(distDir, BUNDLED_MIGRATION_RUNNER_NAME));
      cpSync(path.join(repoRoot, "scripts", "lib"), path.join(distDir, "lib"), { recursive: true });
    } else if (resolved.runner !== "none") {
      cpSync(
        path.join(root, "_staging", resolved.runner, "dist", BUNDLED_MIGRATION_RUNNER_NAME),
        path.join(distDir, BUNDLED_MIGRATION_RUNNER_NAME)
      );
    }
    if (resolved.serverIsCopyOfRunner) {
      cpSync(path.join(distDir, BUNDLED_MIGRATION_RUNNER_NAME), path.join(distDir, "index.js"));
    }
    if (resolved.manifest === "contracted") {
      cpSync(
        path.join(root, "_staging", "contracted", "dist", BUILD_MANIFEST_NAME),
        path.join(distDir, BUILD_MANIFEST_NAME)
      );
    } else {
      const text = MANIFEST_TEXT[resolved.manifest];
      if (text !== null) writeFileSync(path.join(distDir, BUILD_MANIFEST_NAME), text);
    }

    if (resolved.rawScript !== "none") {
      mkdirSync(path.join(variantRoot, "scripts", "lib"), { recursive: true });
      if (resolved.rawScript === "real") {
        cpSync(path.join(repoRoot, "scripts", "migrate.mjs"), path.join(variantRoot, "scripts", "migrate.mjs"));
        cpSync(path.join(repoRoot, "scripts", "lib"), path.join(variantRoot, "scripts", "lib"), { recursive: true });
      } else {
        writeFileSync(path.join(variantRoot, "scripts", "migrate.mjs"), DECOY_SOURCE);
      }
    }
    if (resolved.drizzle) {
      cpSync(path.join(repoRoot, "drizzle"), path.join(variantRoot, "drizzle"), { recursive: true });
    }

    return {
      name,
      spec: resolved,
      root: variantRoot,
      distDir,
      serverEntry: path.join(distDir, "index.js"),
      runnerEntry: path.join(distDir, BUNDLED_MIGRATION_RUNNER_NAME),
      rawRunnerEntry: path.join(variantRoot, "scripts", "migrate.mjs"),
      manifestEntry: path.join(distDir, BUILD_MANIFEST_NAME),
    };
  }

  return {
    root,
    deploy,
    sourceOnlyCheckout({ drizzle = false } = {}) {
      return copySourceRunner(path.join(root, `source-only-${randomUUID()}`), drizzle);
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A source-only checkout outside any lab, for tests that never touch a built artifact. */
export function createSourceOnlyCheckout(options: { drizzle?: boolean } = {}): Deployment & { cleanup(): void } {
  const root = path.join(repoRoot, "dist", `contract-source-only-${randomUUID()}`);
  const deployment = copySourceRunner(root, options.drizzle ?? false);
  return { ...deployment, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** The build banner at the head of a bundle (component + build target), or null when the file has none. */
export function bannerOf(file: string): { component: string; buildTarget: string } | null {
  try {
    return readBuildBanner(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

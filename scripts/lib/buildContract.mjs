// Build contract of the server artifact (IPE-135-R23A-R2/R33/R34A).
//
// An artifact built for the PR #135 preview - a "contracted artifact" - carries
// its identity in two places that are fixed at BUILD time and that nothing in
// the runtime environment can add or remove:
//
//   1. the compile-time constant __IPE_BUILD_TARGET__ inside the bundles
//      (stamped by scripts/build-server.mjs through esbuild's `define`), and
//   2. the manifest dist/build-target.json next to those bundles.
//
// The bundles are the server executable (dist/index.js) and the migration
// runner (dist/migrate.mjs). Both are built with the same define, so each
// carries the SAME compiled identity and verifies it on its own - the runner
// never depends on the server having checked anything first.
//
// The runtime - the server's startup guard AND the migration runner - requires
// the two to agree before it treats an artifact as contracted, and treats every
// inconsistency as fatal:
//
//   compiled identity   manifest         verdict
//   ──────────────────  ───────────────  ──────────────────────────────────────
//   (none)              absent           generic: no contract
//   (none)              preview-pr135    contract, declared by the manifest alone
//                                       (a migration runner started from SOURCE)
//   ""                  absent           generic bundle: no contract
//   ""                  preview-pr135    FATAL: the manifest does not match the bundle
//   preview-pr135       preview-pr135    contract
//   preview-pr135       absent           FATAL: the manifest is missing
//   anything            unreadable or
//                       malformed        FATAL
//
// IPE_BUILD_TARGET is therefore a BUILD-time input only: it is read once, by
// scripts/build-server.mjs, and never from the environment of a running
// server or of a migration run.
//
// This module must stay free of TypeScript and of runtime dependencies: it is
// imported by the unbundled scripts/migrate.mjs in production, exactly like
// scripts/lib/databaseIdentity.mjs and scripts/lib/safeErrorSummary.mjs.

import fs from "node:fs";
import path from "node:path";

/** The only build target that carries a contract today: the PR #135 preview. */
export const PREVIEW_BUILD_TARGET = "preview-pr135";
/** Every build target a build may request. Anything else fails the build. */
export const BUILD_TARGETS = Object.freeze(["preview-pr135"]);
/** Build-time variable that requests a target. Never read at runtime. */
export const BUILD_TARGET_ENV = "IPE_BUILD_TARGET";
/** Name of the manifest file, written next to the bundled server executable. */
export const BUILD_MANIFEST_NAME = "build-target.json";
/**
 * Name of the migration runner the build bundles next to the server
 * executable. It is the ONLY way a built artifact migrates.
 */
export const BUNDLED_MIGRATION_RUNNER_NAME = "migrate.mjs";
/**
 * Name of the server executable the build bundles next to the runner.
 */
export const BUNDLED_SERVER_NAME = "index.js";
/**
 * The build stamps a banner into the first bytes of the server executable and
 * of the migration runner, naming the component and its build target. At run
 * time each reads the other's banner, so a runner and a server that were not
 * built together refuse to work - even when the manifest has been removed.
 * Like the manifest, the banner is a consistency check between the build's own
 * outputs, not a security boundary against someone editing the files.
 */
export const BUILD_BANNER_PREFIX = "/* ipenovel-build";
export const BUILD_COMPONENT_SERVER = "server";
export const BUILD_COMPONENT_MIGRATION_RUNNER = "migration-runner";

/** The identity compiled into the bundle by scripts/build-server.mjs. */
export const COMPILED_BUILD_TARGET_DEFINE = "__IPE_BUILD_TARGET__";

/** The banner of a bundle: fixed text, the component and its build target ("none" for a generic build). */
export function buildBanner(component, buildTarget) {
  return `${BUILD_BANNER_PREFIX} component=${component} build-target=${buildTarget || "none"} */`;
}

/**
 * Parses the banner from the head of a bundle. Returns
 * { component, buildTarget } - buildTarget "" for a generic build - or null
 * when the file does not start with a well-formed banner (empty, truncated,
 * replaced, or not built by scripts/build-server.mjs).
 */
export function readBuildBanner(fileHead) {
  if (typeof fileHead !== "string") return null;
  const match = /^\/\* ipenovel-build component=([a-z-]+) build-target=([a-z0-9-]+) \*\//.exec(fileHead.slice(0, 256));
  if (!match) return null;
  const buildTarget = match[2];
  if (buildTarget !== "none" && !BUILD_TARGETS.includes(buildTarget)) return null;
  return { component: match[1], buildTarget: buildTarget === "none" ? "" : buildTarget };
}

export class BuildContractError extends Error {
  constructor(message) {
    super(message);
    this.name = "BuildContractError";
  }
}

const SAFE_IDENTIFIER = /^[A-Za-z0-9_.:+~-]{1,64}$/;

/**
 * The only kind of value allowed into a message besides fixed text: a short
 * identifier-like token. Anything else becomes "<redacted>", so no value taken
 * from an environment or a file can carry a credential into a log.
 */
function printable(value) {
  return typeof value === "string" && SAFE_IDENTIFIER.test(value) ? value : "<redacted>";
}

function isKnownBuildTarget(value) {
  return typeof value === "string" && BUILD_TARGETS.includes(value);
}

function isMissingFileError(error) {
  return Boolean(error) && typeof error.code === "string" && error.code === "ENOENT";
}

/**
 * What a build requested: "" for a generic build, a known target otherwise.
 * Throws for anything else, so an unknown target fails the build before a
 * single output file is written.
 */
export function resolveRequestedBuildTarget(rawTarget) {
  const requested = typeof rawTarget === "string" ? rawTarget.trim() : "";
  if (!requested) return "";
  if (!isKnownBuildTarget(requested)) {
    throw new BuildContractError(
      `[build-contract] unknown ${BUILD_TARGET_ENV} "${printable(requested)}": expected one of ` +
        `${BUILD_TARGETS.join(", ")}, or no value for a build without a contract.`
    );
  }
  return requested;
}

/**
 * Parses a manifest. Valid only if it is exactly {"buildTarget":"<known target>"}
 * - the one shape scripts/build-server.mjs writes - so nothing else can pose
 * as an artifact manifest.
 */
export function parseBuildManifestText(manifestText) {
  let parsed;
  try {
    parsed = JSON.parse(manifestText);
  } catch {
    return { ok: false };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "buildTarget") return { ok: false };
  if (!isKnownBuildTarget(parsed.buildTarget)) return { ok: false };
  return { ok: true, buildTarget: parsed.buildTarget };
}

/**
 * Pure reconciliation of the two build-time identities (see the table at the
 * top of this file).
 *
 *   compiledBuildTarget  undefined - no compiled identity (a module that was
 *                                      not bundled: the manifest alone decides)
 *                        ""        - a bundle built without a target
 *                        "<target>" - a bundle built for that target
 *   manifestText         the manifest's text, or null when the file is absent
 *
 * Returns the contract the artifact declares (`buildTarget`, null when it is
 * generic) and the sanitized integrity `problems`; any problem is fatal.
 */
export function evaluateBuildContract({ compiledBuildTarget, manifestText }) {
  const problems = [];

  // undefined = no compiled identity, "" = generic or unusable, else a target.
  // `compiledKnown` separates "built without a target" from "built with a
  // target this server does not know", so the latter is reported once.
  let compiled;
  let compiledKnown = true;
  if (compiledBuildTarget === undefined || compiledBuildTarget === null) {
    compiled = undefined;
  } else if (typeof compiledBuildTarget !== "string") {
    problems.push("the compiled build target is not a known build target.");
    compiledKnown = false;
    compiled = "";
  } else {
    compiled = compiledBuildTarget.trim();
    if (compiled !== "" && !isKnownBuildTarget(compiled)) {
      problems.push(`the compiled build target "${printable(compiled)}" is not a known build target.`);
      compiledKnown = false;
      compiled = "";
    }
  }

  let declared = null;
  if (manifestText === null || manifestText === undefined) {
    if (compiledKnown && compiled) {
      problems.push(
        `the build manifest "${BUILD_MANIFEST_NAME}" is missing for an artifact built with target "${compiled}".`
      );
    }
  } else {
    const parsed = parseBuildManifestText(manifestText);
    if (!parsed.ok) {
      problems.push(
        `the build manifest "${BUILD_MANIFEST_NAME}" is unreadable or malformed ` +
          `(expected exactly {"buildTarget":"<target>"} with target one of: ${BUILD_TARGETS.join(", ")}).`
      );
    } else {
      declared = parsed.buildTarget;
      if (compiledKnown && compiled === "") {
        problems.push(
          `the build manifest declares build target "${declared}" but this artifact was built without a build target.`
        );
      } else if (compiledKnown && compiled !== undefined && compiled !== declared) {
        // Unreachable while BUILD_TARGETS has a single entry (both sides are
        // known targets, so they can only be equal). Kept as the safety net
        // for a second target: buildContract.test.ts fails on purpose when a
        // target is added, so this branch gets a test before it can matter.
        problems.push(
          `the build manifest declares build target "${declared}" but the artifact was built with target "${compiled}".`
        );
      }
    }
  }

  return {
    // With any problem the artifact declares nothing usable: `buildTarget`
    // stays null and the caller must fail closed on `problems`.
    buildTarget: problems.length > 0 ? null : declared !== null ? declared : compiled ? compiled : null,
    problems,
  };
}

/**
 * Reads the manifest and reconciles it with the compiled identity. A file
 * that does not exist is "absent"; a file that exists but cannot be read is an
 * integrity problem, never an absence.
 */
export function loadBuildContract({ compiledBuildTarget, manifestUrl }) {
  let manifestText;
  try {
    manifestText = fs.readFileSync(manifestUrl, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      manifestText = null;
    } else {
      return {
        buildTarget: null,
        problems: [
          `the build manifest "${BUILD_MANIFEST_NAME}" could not be read (${printable(error && error.code)}).`
        ],
      };
    }
  }
  return evaluateBuildContract({ compiledBuildTarget, manifestText });
}

/** The contract of a module that was not compiled with an identity and has no manifest. */
export const NO_BUILD_CONTRACT = Object.freeze({ buildTarget: null, problems: Object.freeze([]) });

export function buildManifestPath(outdir) {
  return path.join(outdir, BUILD_MANIFEST_NAME);
}

/** Writes the manifest for `buildTarget`: exactly {"buildTarget":"<target>"}. */
export function writeBuildManifest(outdir, buildTarget) {
  if (!isKnownBuildTarget(buildTarget)) {
    throw new BuildContractError(`[build-contract] refusing to write a manifest for unknown build target "${printable(buildTarget)}".`);
  }
  fs.mkdirSync(outdir, { recursive: true });
  fs.writeFileSync(buildManifestPath(outdir), JSON.stringify({ buildTarget }));
}

/** Removes the manifest if one exists, so a build that did not request a contract never inherits one. */
export function removeBuildManifest(outdir) {
  fs.rmSync(buildManifestPath(outdir), { force: true });
}

/** Where the build puts the migration runner: next to the server executable. */
export function bundledMigrationRunnerPath(outdir) {
  return path.join(outdir, BUNDLED_MIGRATION_RUNNER_NAME);
}

/**
 * Removes a migration runner left behind by an earlier build, so a build that
 * fails half-way never leaves a runner whose identity belongs to another build.
 */
export function removeBundledMigrationRunner(outdir) {
  fs.rmSync(bundledMigrationRunnerPath(outdir), { force: true });
}

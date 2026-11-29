#!/usr/bin/env node
// Bundles the server executable, the notifications tick and the migration
// runner, and stamps the artifact's build identity - the "artifact contract" of
// IPE-135-R23A-R2/R33/R34A, documented in scripts/lib/buildContract.mjs.
//
// The server executable and the migration runner are built with IDENTICAL
// output options, including the compile-time identity, so each of them carries
// the same identity and verifies it on its own at run time. The build also
// stamps a banner (component + build target) into the first bytes of each, so
// each can check that the other belongs to the same build before they work
// together.
//
//   IPE_BUILD_TARGET unset          generic artifact: no contract. A manifest
//                                   or migration runner left behind by an
//                                   earlier build is removed first, so the
//                                   output directory always describes exactly
//                                   this build.
//   IPE_BUILD_TARGET=preview-pr135  contracted artifact: the target is compiled
//                                   into both bundles as __IPE_BUILD_TARGET__
//                                   and written to <outdir>/build-target.json.
//   anything else                   the build fails (non-zero exit) before any
//                                   output file is written.
//
// IPE_BUILD_TARGET is read HERE, at build time, and nowhere else: neither the
// running server nor the migration runner ever reads it from its environment,
// so a runtime environment can neither add nor remove an artifact's identity.
//
//   node scripts/build-server.mjs [--outdir <directory>]     (default: dist)
//   node scripts/build-server.mjs --preflight
//
// --preflight only validates the requested target and reports it. It reads and
// writes nothing else, so package.json can run it BEFORE anything else in the
// build - an unknown target then fails the whole build before Vite has
// rewritten a single client asset.
//
// --preflight must come first in package.json's `build`:
//   node scripts/build-server.mjs --preflight && vite build && node scripts/build-server.mjs

import path from "node:path";
import { build } from "esbuild";
import {
  BUILD_TARGET_ENV,
  COMPILED_BUILD_TARGET_DEFINE,
  BUILD_COMPONENT_MIGRATION_RUNNER,
  BUILD_COMPONENT_SERVER,
  buildBanner,
  bundledMigrationRunnerPath,
  removeBuildManifest,
  removeBundledMigrationRunner,
  resolveRequestedBuildTarget,
  writeBuildManifest,
} from "./lib/buildContract.mjs";

function parseArgs(argv) {
  let outdir = "dist";
  let preflight = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--outdir") {
      outdir = argv[index + 1];
      index += 1;
      continue;
    }
    if (argument.startsWith("--outdir=")) {
      outdir = argument.slice("--outdir=".length);
      continue;
    }
    if (argument === "--preflight") {
      preflight = true;
      continue;
    }
    throw new Error(`[build-contract] unknown argument "${argument}".`);
  }
  if (!outdir) throw new Error("[build-contract] --outdir needs a directory.");
  return { outdir, preflight };
}

function describeTarget(buildTarget) {
  return buildTarget ? `artifact contract "${buildTarget}"` : "no artifact contract (generic build)";
}

async function main() {
  const { outdir, preflight } = parseArgs(process.argv.slice(2));

  // An unknown target fails the build before anything is touched.
  const buildTarget = resolveRequestedBuildTarget(process.env[BUILD_TARGET_ENV]);

  if (preflight) {
    console.log(`[build-contract] preflight passed: ${describeTarget(buildTarget)}.`);
    return;
  }

  const define = { [COMPILED_BUILD_TARGET_DEFINE]: JSON.stringify(buildTarget) };
  const output = {
    platform: "node",
    packages: "external",
    bundle: true,
    format: "esm",
    define,
    logLevel: "warning",
  };

  // Files from an earlier build must never survive into a build that did not
  // request them - nor outlive a build that fails half-way: the stale manifest
  // and runner go first, the new manifest is written only after all three
  // bundles succeeded.
  removeBuildManifest(outdir);
  removeBundledMigrationRunner(outdir);
  await build({
    ...output,
    entryPoints: ["server/_core/index.ts"],
    outdir,
    banner: { js: buildBanner(BUILD_COMPONENT_SERVER, buildTarget) },
  });
  await build({
    ...output,
    entryPoints: ["scripts/notifications-tick.ts"],
    outfile: path.join(outdir, "notifications-tick.js"),
  });
  await build({
    ...output,
    entryPoints: ["scripts/migrate.mjs"],
    outfile: bundledMigrationRunnerPath(outdir),
    // The banner is what tells the server and the source runner that the file
    // really is a runner built here (and not a truncated or empty output), and
    // for which build target.
    banner: { js: buildBanner(BUILD_COMPONENT_MIGRATION_RUNNER, buildTarget) },
  });
  if (buildTarget) writeBuildManifest(outdir, buildTarget);

  console.log(`[build-contract] server bundle and migration runner written to ${outdir}: ${describeTarget(buildTarget)}.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

/** Type declarations for buildContract.mjs - the server artifact's build contract (IPE-135-R23A-R2/R33/R34A). */

export declare const PREVIEW_BUILD_TARGET: "preview-pr135";
export declare const BUILD_TARGETS: readonly string[];
export declare const BUILD_TARGET_ENV: "IPE_BUILD_TARGET";
export declare const BUILD_MANIFEST_NAME: "build-target.json";
export declare const COMPILED_BUILD_TARGET_DEFINE: "__IPE_BUILD_TARGET__";

export declare class BuildContractError extends Error {
  constructor(message: string);
}

/** "" for a generic build, a known target otherwise; throws for anything else. */
export declare function resolveRequestedBuildTarget(rawTarget: unknown): string;

export declare type ParsedBuildManifest =
  | { ok: true; buildTarget: string }
  | { ok: false };

export declare function parseBuildManifestText(manifestText: unknown): ParsedBuildManifest;

/** `buildTarget` is the declared contract (null for a generic artifact); any `problems` entry is fatal. */
export declare interface BuildContract {
  buildTarget: string | null;
  problems: string[];
}

export declare function evaluateBuildContract(deps: {
  /** undefined = no compiled identity, "" = built without a target, else the target. */
  compiledBuildTarget?: string | null;
  /** The manifest's text, or null when the file is absent. */
  manifestText: string | null;
}): BuildContract;

export declare function loadBuildContract(deps: {
  compiledBuildTarget?: string | null;
  manifestUrl: URL | string;
}): BuildContract;

export declare const NO_BUILD_CONTRACT: Readonly<BuildContract>;

export declare function buildManifestPath(outdir: string): string;
export declare function writeBuildManifest(outdir: string, buildTarget: string): void;
export declare function removeBuildManifest(outdir: string): void;

export declare const BUNDLED_MIGRATION_RUNNER_NAME: "migrate.mjs";
export declare const BUNDLED_SERVER_NAME: "index.js";
export declare const BUILD_BANNER_PREFIX: "/* ipenovel-build";
export declare const BUILD_COMPONENT_SERVER: "server";
export declare const BUILD_COMPONENT_MIGRATION_RUNNER: "migration-runner";
export declare function buildBanner(component: string, buildTarget: string): string;
export declare interface BuildBanner {
  component: string;
  /** "" for a generic build. */
  buildTarget: string;
}
/** Parses the banner from the head of a bundle; null when the file does not start with a well-formed one. */
export declare function readBuildBanner(fileHead: unknown): BuildBanner | null;
export declare function bundledMigrationRunnerPath(outdir: string): string;
export declare function removeBundledMigrationRunner(outdir: string): void;

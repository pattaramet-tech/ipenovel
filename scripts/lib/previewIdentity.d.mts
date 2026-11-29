/**
 * Type declarations for previewIdentity.mjs - the ONE implementation of the PR #135
 * preview identity guard, shared by the server's startup guard and scripts/migrate.mjs
 * (IPE-135-R14/R15/R23A/R33). The documentation lives in the .mjs file.
 */
import type { ConnectionOptions } from "mysql2/promise";
import type { BuildContract } from "./buildContract.mjs";

export declare const PREVIEW_ENVIRONMENT: "preview";
export declare const PREVIEW_EXPECTED_DATABASE: "ipenovel_preview_pr135";
export declare const PREVIEW_DB_FINGERPRINT_ENV: "PREVIEW_DB_FINGERPRINT";
export declare const PREVIEW_DEPLOYMENT_ENVIRONMENT_ENV: "DEPLOYMENT_ENVIRONMENT";
export declare const PREVIEW_MYSQL_CONTAINER_HOST: "ipenovel-preview-pr135-mysql8";
export declare const PREVIEW_REQUIRED_SCHEMA_CHARSET: "utf8mb4";
export declare const BUILD_CONTRACT_MARKER: "BUILD_CONTRACT";

export declare const NO_BUILD_CONTRACT: Readonly<BuildContract>;

export declare function isApprovedPreviewMysqlHost(hostname: string): boolean;

export declare type PreviewEnvironment = Record<string, string | undefined>;

/** Which contract source engaged the guard (labels only, never values). */
export declare type PreviewContractMarker = "BUILD_CONTRACT" | "PREVIEW_DB_FINGERPRINT" | "DATABASE_URL";

export declare interface PreviewActivation {
  /** True as soon as ANY PR #135 preview contract marker is present. */
  active: boolean;
  markers: PreviewContractMarker[];
}

export declare interface PreviewIdentityEvaluation {
  /** True only when a PR #135 preview contract marker is present. */
  active: boolean;
  /** Sanitized failure reasons (never the connection string or credentials); artifact problems first. */
  problems: string[];
  expectedDatabase: string;
  databaseUrl: string;
  activation: PreviewActivation;
  buildContract: BuildContract;
}

export declare function evaluatePreviewActivation(
  env?: PreviewEnvironment,
  buildContract?: BuildContract
): PreviewActivation;

export declare function evaluatePreviewIdentityConfig(
  env?: PreviewEnvironment,
  buildContract?: BuildContract
): PreviewIdentityEvaluation;

export declare class PreviewIdentityGuardError extends Error {
  constructor(message: string);
}

export declare interface MysqlServerIdentityVerdict {
  ok: boolean;
  /** Sanitized reason when `ok` is false. */
  reason?: string;
}

export declare function evaluateMysqlServerIdentity(
  version: unknown,
  versionComment: unknown
): MysqlServerIdentityVerdict;

export declare interface PreviewLiveConnection {
  /** mysql2/promise resolves `query()` to `[rows, fields]`. */
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
  destroy?(): void;
}

export declare type PreviewConnectionFactory = (
  options: ConnectionOptions
) => Promise<PreviewLiveConnection>;

export declare function serverBuildManifestUrl(): URL;

export declare function loadServerBuildContract(
  manifestUrl?: URL | string,
  compiledBuildTarget?: string | null
): BuildContract;

/** The build identity compiled into this module: "" (generic bundle), a target (contracted bundle) or undefined (source). */
export declare function compiledBuildTarget(): string | undefined;

/** True only inside a bundle produced by scripts/build-server.mjs. */
export declare function isCompiledArtifact(): boolean;

/** The build contract of the migration runner: its own compiled identity reconciled with the given manifest. */
export declare function loadMigrationRunnerBuildContract(deps: { manifestUrl: URL | string }): BuildContract;

export declare const BUILD_MANIFEST_NAME: "build-target.json";
export declare const BUNDLED_MIGRATION_RUNNER_NAME: "migrate.mjs";
export declare const BUNDLED_SERVER_NAME: "index.js";
export declare const BUILD_COMPONENT_SERVER: "server";
export declare const BUILD_COMPONENT_MIGRATION_RUNNER: "migration-runner";
export declare function readBuildBanner(fileHead: unknown): import("./buildContract.mjs").BuildBanner | null;

/** The live checks on a connection the caller owns (never closed here); throws a sanitized guard error. */
export declare function runPreviewLiveChecks(
  connection: PreviewLiveConnection,
  expectedDatabase: string,
  timeoutMs?: number
): Promise<void>;

export declare function verifyLivePreviewDatabaseIdentity(deps: {
  databaseUrl: string;
  expectedDatabase: string;
  createConnection: PreviewConnectionFactory;
  timeoutMs?: number;
}): Promise<void>;

export declare interface PreviewIdentityGuardDeps {
  /** Injectable so unit tests can force connection failures/timeouts. */
  createConnection?: PreviewConnectionFactory;
  /** Budget per live phase: connect, identity query, capability query (default 10s each). */
  timeoutMs?: number;
  /** Injectable so unit tests can exercise a contracted or inconsistent artifact. */
  buildContract?: BuildContract;
}

export declare function runPreviewIdentityGuard(
  env?: PreviewEnvironment,
  deps?: PreviewIdentityGuardDeps
): Promise<void>;

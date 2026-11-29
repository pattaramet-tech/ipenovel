/**
 * PR #135 preview identity guard (fail-closed) - typed facade
 * (IPE-135-R14/R15/R23A/R33).
 *
 * The implementation lives in scripts/lib/previewIdentity.mjs as plain
 * JavaScript, because the unbundled migration runner (scripts/migrate.mjs)
 * has to run the exact same checks in production, where nothing transpiles
 * TypeScript: ONE implementation, two entry points, so a direct migration
 * cannot bypass the contract the server enforces at startup. The complete
 * contract - activation sources (the artifact's build contract and the two
 * environment markers), configuration checks, live checks, timeouts and
 * secret hygiene - is documented at the top of that file; the artifact's
 * build identity itself is documented in scripts/lib/buildContract.mjs.
 *
 * server/_core/index.ts awaits runPreviewIdentityGuard() BEFORE
 * ensureDatabaseMigrated(): a guarded preview that fails any artifact,
 * configuration or live check aborts startup with a non-zero exit code
 * before a migration runs or a port opens.
 */
export * from "../../scripts/lib/previewIdentity.mjs";

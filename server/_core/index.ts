import "dotenv/config";
import express from "express";
import { createShutdown } from "./shutdown";
import { closeServerDatabase } from "../db";
import { createServer } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerOAuthRoutes } from "./oauth";
import { registerGoogleOAuthRoutes } from "./googleOAuth";
import { appRouter } from "../routers";
import { startRelease, stopRelease, beginReleaseDrain } from "../sportsAutomation/releaseRuntime";
import { startLocalSports, stopLocalSports, beginLocalSportsDrain, localSportsReady, stagingProxyWithdrawalEnabled } from "../sportsAutomation/simulationRuntime";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { storagePut } from "../storage";
import { checkUploadServiceHealth } from "../helpers/uploadHealthCheck";
import { canonicalDomainRedirect } from "./canonicalDomainRedirect";
import { handleSitemapXml } from "./sitemap";
import { ensureDatabaseMigrated, StartupMigrationError } from "./startupMigrations";
import { assertProductionStagingDatabaseIsolation } from "./productionStagingSafety";
import { PreviewIdentityGuardError, runPreviewIdentityGuard } from "./previewIdentityGuard";
import { safeErrorSummary } from "../../scripts/lib/safeErrorSummary.mjs";
import { registerHealthReadinessRoutes } from "./healthReadiness";
import { createUnattendedPublishWorker } from "../workspace/publishUnattendedWorker";
import { registerWorkspaceGoogleDocsOAuthRoutes } from "../workspace/googleDocs.oauth";
import { registerNqaPrivateInferenceBridgeRoutes } from "../nqa/semantic/privateBridge";
import { registerPluginFoundationRoutes } from "../plugin/oauth/routes";
import { createPluginTokenSweeper } from "../plugin/pluginTokenSweeper";

// Procedures that have caused "No procedure found on path ..." client errors
// in production when an older server build was still deployed after the
// client shipped code expecting them. Checked once at boot so a stale
// deploy shows up immediately in server logs instead of only surfacing as a
// confusing client-side runtime error later.
const REQUIRED_TRPC_PROCEDURES = [
  "admin.novels.detail",
  "admin.episodes.list",
  "admin.episodes.detail",
];

function verifyRequiredProcedures() {
  const registered = Object.keys((appRouter as any)._def?.procedures ?? {});
  const missing = REQUIRED_TRPC_PROCEDURES.filter((path) => !registered.includes(path));
  if (missing.length > 0) {
    console.error(
      `[Router Check] MISSING tRPC procedure(s): ${missing.join(", ")}. ` +
      `This server build is likely stale - Sync from GitHub and redeploy from the latest commit on main.`
    );
  } else {
    console.log(`[Router Check] OK - ${REQUIRED_TRPC_PROCEDURES.length} required admin procedures present (${registered.length} total).`);
  }
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function startServer() {
  // Production-staging must prove that DATABASE_URL points at the explicitly
  // approved isolated staging database, and that this identity differs from
  // Production, before any startup migration process is allowed to run.
  assertProductionStagingDatabaseIsolation();

  // IPE-135-R14/R23A/R33: the PR #135 preview proves its dedicated database
  // identity (fail-closed) BEFORE startup migrations are allowed to run. The
  // guard engages on its own contract markers - the artifact's build contract
  // (an artifact built with IPE_BUILD_TARGET=preview-pr135), a
  // PREVIEW_DB_FINGERPRINT, or a DATABASE_URL naming ipenovel_preview_pr135 -
  // never on DEPLOYMENT_ENVIRONMENT alone, so Production, production-staging
  // and other preview-labelled deployments boot exactly as before.
  await runPreviewIdentityGuard();

  // STEP 1-3: environment is loaded by `import "dotenv/config"` at the top of
  // this file; migrations and the post-migration read-only schema
  // verification both run here, inside scripts/migrate.mjs. Nothing below
  // this line may execute unless that succeeded - in particular no Express
  // app is constructed and no port is opened. This is what makes a direct
  // `node dist/index.js` start (bypassing package.json, as the hosting
  // platform did during the incident) safe.
  await ensureDatabaseMigrated();

  // Validate the unattended Controlled Publish worker before opening the port.
  // It is inert unless explicitly enabled; if enabled, Preview-only DB identity
  // and the execution/provider gates must all pass or startup fails closed.
  const unattendedPublishWorker = createUnattendedPublishWorker();

  // IPE-PLUGIN-001B - OAuth + MCP foundation. Routes are registered
  // unconditionally but every handler fails closed to 404 unless
  // PLUGIN_FOUNDATION_ENABLED is exactly "true"; the expired-artifact
  // sweeper is a separate, independently-flagged no-op worker by default.
  const pluginTokenSweeper = createPluginTokenSweeper();

  // STEP 4: construct the Express application.
  const app = express();
  // Trust the first hop reverse proxy (e.g. Manus production) so Express
  // reads X-Forwarded-Proto/-For correctly - without this, req.protocol
  // always reports the proxy's plain-HTTP connection to this process, so
  // isSecureRequest()'s req.protocol === "https" check in cookies.ts can
  // never be true even when the client is genuinely on HTTPS.
  app.set("trust proxy", 1);
  const server = createServer(app);
  const shutdown = createShutdown(server, async () => {
    try {
      stopRelease();
      stopLocalSports();
    } finally {
      await closeServerDatabase();
    }
  }, undefined, () => {
    beginLocalSportsDrain();
    beginReleaseDrain();
    unattendedPublishWorker.stop();
    pluginTokenSweeper.stop();
  }, stagingProxyWithdrawalEnabled(process.env));
  app.use(shutdown.gate);
  // Coolify liveness/readiness probes - registered immediately after `trust
  // proxy` and before every other middleware/route below (canonical domain
  // redirect, body parsers, OAuth, tRPC, static SPA fallback) so a health
  // check can never be redirected to another domain or swallowed by the SPA
  // fallback. /healthz never touches the database; /readyz does, but only
  // ever *after* ensureDatabaseMigrated() above has already succeeded and
  // the port is open, so it cannot report ready during startup migration.
  registerHealthReadinessRoutes(app, undefined, undefined, undefined, undefined, localSportsReady);
  // Canonical domain redirect (old Manus subdomain -> ipenovel.com) - must
  // run before body parsers/routes so a redirected request does no
  // unnecessary work, and after `trust proxy` so it agrees with the rest of
  // the app about the real client-facing host/protocol.
  app.use(canonicalDomainRedirect);
  // Configure body parser with larger size limit for file uploads
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  registerNqaPrivateInferenceBridgeRoutes(app);
  // OAuth callback under /api/oauth/callback (Manus - always registered,
  // unchanged, kept for rollback)
  registerOAuthRoutes(app);
  // Direct Google OpenID Connect login + explicit account-connect under
  // /api/auth/google/{start,callback,connect/start} - always registered,
  // but every route inside fails closed to a plain 404 unless AUTH_PROVIDER
  // is exactly "google" OR "transition" (see server/_core/googleOAuth.ts's
  // isGoogleAuthActive(), server/_core/env.ts), so this is a no-op for any
  // deployment still on the default "manus" flag.
  registerGoogleOAuthRoutes(app);
  // Admin-only incremental Google Docs authorization for Workspace. This is
  // separate from sign-in OAuth because it requests durable read-only Docs
  // scopes and stores only an encrypted refresh credential.
  registerWorkspaceGoogleDocsOAuthRoutes(app);
  // IPE-PLUGIN-001B - /api/plugin/* OAuth 2.1 + PKCE, MCP transport
  // skeleton, and well-known metadata. Every handler inside fails closed
  // to 404 unless PLUGIN_FOUNDATION_ENABLED is exactly "true", so this is
  // a no-op for any deployment that has not opted in.
  registerPluginFoundationRoutes(app);

  // Dynamic sitemap (published novels only) - must be registered before the
  // Vite/static-file fallback below, otherwise /sitemap.xml would 404 and
  // fall through to the SPA's index.html instead of returning XML.
  app.get("/sitemap.xml", handleSitemapXml);

  // REMOVED: /api/upload endpoint
  // Use tRPC payment.uploadSlipFile instead for consistent validation and error handling
  // This endpoint was removed to prevent unauthenticated file uploads and enforce proper validation
  
  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    })
  );
  verifyRequiredProcedures();
  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  const preferredPort = parseInt(process.env.PORT || "3000");
  const port = await findAvailablePort(preferredPort);

  if (port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  // Keep the original single-expression close handler for the publish
  // worker (asserted verbatim by publishUnattendedWorker.static.test.ts);
  // the plugin sweeper registers its own independent close listener.
  server.on("close", () => unattendedPublishWorker.stop());
  server.on("close", () => pluginTokenSweeper.stop());
  server.listen(port, () => {
    shutdown.listenForSignals();
    void startLocalSports().catch(() => {
      console.warn("[sports] Local simulation unavailable");
    });
    console.log(`Server running on http://localhost:${port}/`);
    startRelease();
    unattendedPublishWorker.start();
    pluginTokenSweeper.start();
    // Check upload service health
    checkUploadServiceHealth();
  });
}

// Fail closed. The previous `startServer().catch(console.error)` logged the
// raw error (which for a database failure can embed SQL and connection
// details) and still let the process exit 0, so a hosting platform saw a
// "clean" exit after a failed startup. Now the summary is sanitized and the
// exit status is always non-zero, so a failed migration can never be
// mistaken for a successful boot.
//
// process.exitCode (rather than process.exit) lets Node flush stdio and
// exit naturally - at this point the server never called listen(), so
// nothing is holding the event loop open.
startServer().catch((error: unknown) => {
  // The preview identity guard and the startup-migration bootstrap sanitize
  // their own messages by construction (fixed text plus identifier-like tokens
  // only) and state EVERY reason they refused to boot. The generic sanitizer
  // would cut that list to 200 characters and redact file names that merely
  // look like host names ("build-target.json", "scripts/migrate.mjs") - which
  // is exactly what an operator needs to read.
  const summary =
    error instanceof PreviewIdentityGuardError || error instanceof StartupMigrationError
      ? error.message
      : safeErrorSummary(error);
  console.error(`[startup] FATAL: server did not start: ${summary}`);
  process.exitCode = 1;
});

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { verifyFrontendAssetGraph } from "./lib/frontendAssetGraph.mjs";
import {
  sessionStatus,
  stagingCaptureCommand,
  verifyStorageStateSession,
} from "./lib/storageStateSession.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const STAGING_HOST = "production-staging.ipenovel.com";
const STAGING_ENVIRONMENT = "production-staging";
// A session that dies halfway through the gate turns every later project
// into an anonymous page, so the state must outlive the whole run.
const SESSION_MIN_REMAINING_MS =
  Number(process.env.E2E_GATE_SESSION_MIN_REMAINING_MINUTES || 30) * 60_000;
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const baseURL = process.env.E2E_BASE_URL?.trim() || `https://${STAGING_HOST}`;
const expectedRevision =
  process.env.E2E_EXPECTED_REVISION?.trim().toLowerCase() || "";
const expectedEnvironment =
  process.env.E2E_EXPECTED_ENVIRONMENT?.trim() || STAGING_ENVIRONMENT;
const readyTimeoutMs = Number(process.env.E2E_GATE_READY_TIMEOUT_MS || 180_000);
const readyIntervalMs = Number(process.env.E2E_GATE_READY_INTERVAL_MS || 2_000);
const stableRequired = Number(process.env.E2E_GATE_STABLE_CHECKS || 3);
const userStatePath = path.resolve(
  repoRoot,
  process.env.E2E_STORAGE_STATE?.trim() || ".playwright/.auth/staging-user.json"
);
const adminStatePath = path.resolve(
  repoRoot,
  process.env.E2E_ADMIN_STORAGE_STATE?.trim() ||
    ".playwright/.auth/staging-admin.json"
);

function fail(message) {
  console.error(`[production-staging-gate] FAIL: ${message}`);
  process.exit(1);
}

function assertTarget() {
  let url;
  try {
    url = new URL(baseURL);
  } catch {
    fail(`Invalid E2E_BASE_URL: ${baseURL}`);
  }
  if (url.protocol !== "https:" || url.hostname !== STAGING_HOST) {
    fail(
      `Refusing staging gate target ${url.href}. Required https://${STAGING_HOST}.`
    );
  }
  if (!SHA_PATTERN.test(expectedRevision)) {
    fail("E2E_EXPECTED_REVISION must be a full 40-character Git SHA.");
  }
  if (expectedEnvironment !== STAGING_ENVIRONMENT) {
    fail(`E2E_EXPECTED_ENVIRONMENT must equal ${STAGING_ENVIRONMENT}.`);
  }
}

function decodeStorageState(envName, destination) {
  const encoded = process.env[envName]?.trim();
  // null = no secret in the environment; the gate then falls back to a
  // state file that already exists at the destination path.
  if (!encoded) return null;

  let decoded;
  let parsed;
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8");
    parsed = JSON.parse(decoded);
    if (!Array.isArray(parsed.cookies) || !Array.isArray(parsed.origins)) {
      throw new Error("storageState must contain cookies[] and origins[]");
    }
  } catch (error) {
    fail(
      `${envName} is not a valid base64 Playwright storageState: ${error.message}`
    );
  }

  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, decoded, { mode: 0o600 });
  return parsed;
}

function readStorageState(envName, filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    fail(`${envName}: could not read storage state at ${filePath}: ${error.message}`);
  }
}

function formatExpiry(expiresAtMs) {
  return expiresAtMs === null
    ? "unknown (browser-session cookie)"
    : new Date(expiresAtMs).toISOString();
}

function sessionRemedy(kind, secretName) {
  return (
    `Re-capture the ${kind} session on https://${STAGING_HOST} with ` +
    `\`${stagingCaptureCommand(kind)}\` (sign in inside the opened ` +
    `browser with the dedicated staging ${kind} test account; never paste ` +
    `credentials anywhere), then update the GitHub secret ${secretName} ` +
    `from the new state file.`
  );
}

// IPE-STAGING-AUTH-01 Task 4: fail before any browser test runs when a
// storage state cannot carry a session through this gate. The cookie expiry
// is read from the state file alone, so an expired secret is reported as
// such instead of surfacing as an unrelated assertion inside a smoke test.
function precheckSessionExpiry(envName, secretName, kind, state) {
  // A malformed floor would read as NaN and silently disable the check.
  if (!Number.isFinite(SESSION_MIN_REMAINING_MS) || SESSION_MIN_REMAINING_MS < 0) {
    fail("E2E_GATE_SESSION_MIN_REMAINING_MINUTES must be a non-negative number of minutes.");
  }
  const status = sessionStatus(state, new URL(baseURL), Date.now(), {
    minRemainingMs: SESSION_MIN_REMAINING_MS,
  });
  if (status.status === "missing") {
    fail(
      `${envName}: no ${status.cookieName} cookie for ${STAGING_HOST} in the storage state. ` +
        sessionRemedy(kind, secretName)
    );
  }
  if (status.status === "expired") {
    fail(
      `${envName}: the ${kind} session cookie expired at ${formatExpiry(status.expiresAtMs)} ` +
        `(sessions live 30 days). ` +
        sessionRemedy(kind, secretName)
    );
  }
  if (status.status === "expiring") {
    fail(
      `${envName}: the ${kind} session cookie expires at ${formatExpiry(status.expiresAtMs)} ` +
        `(${Math.max(0, Math.round(status.remainingMs / 60_000))} min left, ` +
        `${Math.round(SESSION_MIN_REMAINING_MS / 60_000)} min required). ` +
        sessionRemedy(kind, secretName)
    );
  }
  console.log(
    `[production-staging-gate] ${envName} session cookie valid until ${formatExpiry(status.expiresAtMs)}`
  );
}

// Live check against the deployed build: the server must know the session
// (auth.me) and the signed-in role must match what the state is used for.
async function precheckLiveSession(envName, secretName, kind, state) {
  const verdict = await verifyStorageStateSession({
    storageState: state,
    baseURL,
    kind,
    label: envName,
    minRemainingMs: SESSION_MIN_REMAINING_MS,
  });
  if (!verdict.ok) {
    fail(`${verdict.message} ${sessionRemedy(kind, secretName)}`);
  }
  console.log(
    `[production-staging-gate] ${envName} auth.me verified role=${verdict.user.role} id=${verdict.user.id}`
  );
}

async function fetchJson(pathname) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(new URL(pathname, baseURL), {
      signal: controller.signal,
      headers: { "cache-control": "no-cache" },
    });
    let body = null;
    try {
      body = await response.json();
    } catch {}
    return { status: response.status, body };
  } finally {
    clearTimeout(timeout);
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForStableStaging() {
  const deadline = Date.now() + readyTimeoutMs;
  let consecutive = 0;
  let lastRevision = "";
  let lastEnvironment = "";

  while (Date.now() < deadline) {
    try {
      const [health, ready] = await Promise.all([
        fetchJson("/healthz"),
        fetchJson("/readyz"),
      ]);
      const revision = String(ready.body?.revision || "")
        .trim()
        .toLowerCase();
      const environment = String(ready.body?.environment || "").trim();
      lastRevision = revision || lastRevision;
      lastEnvironment = environment || lastEnvironment;

      const ok =
        health.status === 200 &&
        health.body?.status === "ok" &&
        ready.status === 200 &&
        ready.body?.status === "ready" &&
        revision === expectedRevision &&
        environment === expectedEnvironment;

      if (ok) {
        consecutive += 1;
        console.log(
          `[production-staging-gate] readiness ${consecutive}/${stableRequired} revision=${revision} environment=${environment}`
        );
        if (consecutive >= stableRequired) return;
      } else {
        consecutive = 0;
        console.log(
          `[production-staging-gate] waiting expectedRevision=${expectedRevision} actualRevision=${revision || "missing"} expectedEnvironment=${expectedEnvironment} actualEnvironment=${environment || "missing"}`
        );
      }
    } catch (error) {
      consecutive = 0;
      console.log(
        `[production-staging-gate] waiting ${error.name === "AbortError" ? "probe timeout" : error.message}`
      );
    }

    await sleep(readyIntervalMs);
  }

  fail(
    `Staging did not stabilize at revision=${expectedRevision} environment=${expectedEnvironment}; lastRevision=${lastRevision || "missing"} lastEnvironment=${lastEnvironment || "missing"}.`
  );
}

function runProject(project, extraEnv = {}) {
  const cli = path.join(
    repoRoot,
    "node_modules",
    "@playwright",
    "test",
    "cli.js"
  );
  if (!fs.existsSync(cli)) {
    fail(`Playwright CLI not found at ${cli}. Run pnpm install first.`);
  }

  console.log(
    `\n[production-staging-gate] === Playwright project: ${project} ===`
  );
  const result = spawnSync(
    process.execPath,
    [cli, "test", `--project=${project}`],
    {
      cwd: repoRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        E2E_BASE_URL: baseURL,
        E2E_STORAGE_STATE: userStatePath,
        E2E_ADMIN_STORAGE_STATE: adminStatePath,
        // IPE-140-R02: no trace and no video may be recorded from a context
        // that carries a staging session (playwright.config.ts also forces
        // this for the staging host; the flag makes the intent explicit).
        E2E_SAFE_ARTIFACTS: "1",
        ...extraEnv,
      },
    }
  );

  if (result.error) {
    fail(`Could not start Playwright ${project}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`Playwright project "${project}" exited ${result.status}.`);
  }
}

async function main() {
  assertTarget();

  const userState =
    decodeStorageState("E2E_STAGING_USER_STORAGE_STATE_B64", userStatePath) ??
    readStorageState("E2E_STAGING_USER_STORAGE_STATE_B64", userStatePath);
  const adminState =
    decodeStorageState("E2E_STAGING_ADMIN_STORAGE_STATE_B64", adminStatePath) ??
    readStorageState("E2E_STAGING_ADMIN_STORAGE_STATE_B64", adminStatePath);

  if (!fs.existsSync(userStatePath)) {
    fail(`Full staging gate requires user storageState at ${userStatePath}.`);
  }
  if (!fs.existsSync(adminStatePath)) {
    fail(`Full staging gate requires admin storageState at ${adminStatePath}.`);
  }

  precheckSessionExpiry(
    "E2E_STAGING_USER_STORAGE_STATE_B64",
    "E2E_PRODUCTION_STAGING_USER_STORAGE_STATE_B64",
    "user",
    userState
  );
  precheckSessionExpiry(
    "E2E_STAGING_ADMIN_STORAGE_STATE_B64",
    "E2E_PRODUCTION_STAGING_ADMIN_STORAGE_STATE_B64",
    "admin",
    adminState
  );

  console.log(`[production-staging-gate] target=${baseURL}`);
  console.log(
    `[production-staging-gate] expectedRevision=${expectedRevision} expectedEnvironment=${expectedEnvironment}`
  );

  await waitForStableStaging();

  await precheckLiveSession(
    "E2E_STAGING_USER_STORAGE_STATE_B64",
    "E2E_PRODUCTION_STAGING_USER_STORAGE_STATE_B64",
    "user",
    userState
  );
  await precheckLiveSession(
    "E2E_STAGING_ADMIN_STORAGE_STATE_B64",
    "E2E_PRODUCTION_STAGING_ADMIN_STORAGE_STATE_B64",
    "admin",
    adminState
  );

  const assetGraph = await verifyFrontendAssetGraph({
    baseUrl: baseURL,
    label: "production-staging",
  });
  console.log(
    `[production-staging-gate] asset graph routes=${assetGraph.routesChecked} assets=${assetGraph.assetsChecked} missing404=${assetGraph.missingAssetStatus}`
  );

  runProject("public");
  runProject("auth");
  runProject("admin");
  runProject("mutation", { E2E_ALLOW_MUTATION: "1" });

  console.log(
    "\n[production-staging-gate] PASS: isolated Production staging Full Gate passed."
  );
}

main().catch(error => fail(error?.stack || error?.message || String(error)));

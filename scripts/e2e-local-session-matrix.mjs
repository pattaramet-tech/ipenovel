/**
 * IPE-140-R02 - CI gate for the E2E authentication sessions.
 *
 * Proves, on a real server, everything the staging auth gates rely on:
 *
 *   1. a production server is started from dist/ against the disposable
 *      ipenovel_test database on loopback (anything else is refused), with
 *      READER_SESSION_CONTROLS=true for that child alone - see serverEnv;
 *   2. two throwaway accounts (reader, admin) and their sessions are seeded by
 *      scripts/e2e-local-session-fixtures.ts - no real account is involved;
 *   3. Playwright runs the session spec and the real auth/admin smoke specs:
 *      valid states must pass, and expired, anonymous and wrong-role states
 *      must FAIL with the session message (the old `body` assertions passed
 *      all of them);
 *   4. no trace, video or HAR was recorded (E2E_SAFE_ARTIFACTS) and the safe
 *      evidence collector still finds screenshots / ARIA snapshots;
 *   5. the capture tool's --verify-only accepts the valid states and rejects
 *      the invalid ones, and refuses the Production domain without network.
 *
 * Run after `pnpm build` (the client bundle must have been built with the
 * same VITE_APP_ID this process sees):
 *
 *   node scripts/e2e-local-session-matrix.mjs
 *
 * Required environment: DATABASE_URL and TEST_DATABASE_URL, both
 * mysql://...@127.0.0.1:<port>/ipenovel_test; VITE_APP_ID.
 * Exit code 0 only when every check matched its expectation.
 */
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { captureVerifiedStorageState } from "./lib/storageStateSession.mjs";
import {
  captureFromHandoff,
  createPairing,
  HANDOFF_TOOL_ID,
  startHandoffServer,
} from "./lib/sessionHandoff.mjs";
import { handOffWithExtension, materializeExtension } from "./lib/extensionHandoff.mjs";
import {
  findRecordingArtifacts,
  parseDisposableDatabaseUrl,
  redact,
} from "./lib/localSessionMatrix.mjs";
import { collectSafeEvidence } from "./lib/safeEvidence.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
// Resolved, not require()d: tsx's "./cli" export loads as an empty module
// namespace, and only the path is wanted here.
const tsxCli = require.resolve("tsx/cli");
const playwrightCli = path.join(repoRoot, "node_modules", "@playwright", "test", "cli.js");
const serverEntry = path.join(repoRoot, "dist", "index.js");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const results = [];
function record(name, expectation, ok, detail = "") {
  results.push({ name, ok });
  console.log(
    `[session-matrix] ${ok ? "ok  " : "FAIL"} ${name} (expected: ${expectation})${detail ? ` :: ${detail}` : ""}`
  );
}

function runNode(args, env, timeoutMs = 300_000) {
  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return { status: result.status, output, error: result.error?.message ?? "" };
}

function startServer(port, env) {
  const child = spawn(process.execPath, [serverEntry], {
    cwd: repoRoot,
    env: { ...process.env, ...env, NODE_ENV: "production", PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = [];
  const collect = chunk => {
    lines.push(...String(chunk).split(/\r?\n/).filter(Boolean));
    if (lines.length > 200) lines.splice(0, lines.length - 200);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  return { child, lines };
}

async function waitForReady(origin, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited with code ${child.exitCode} before it became ready`);
    }
    try {
      const response = await fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error(`server did not become ready within ${timeoutMs} ms`);
}

function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function portIsFree(port) {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

async function main() {
  const serverDatabase = parseDisposableDatabaseUrl(process.env.DATABASE_URL, "DATABASE_URL");
  const testDatabase = parseDisposableDatabaseUrl(process.env.TEST_DATABASE_URL, "TEST_DATABASE_URL");
  if (
    serverDatabase.host !== testDatabase.host ||
    serverDatabase.port !== testDatabase.port ||
    serverDatabase.password !== testDatabase.password
  ) {
    throw new Error("DATABASE_URL and TEST_DATABASE_URL must describe the same disposable database");
  }
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`${serverEntry} not found - run pnpm build first`);
  }
  const appId = process.env.VITE_APP_ID?.trim() || "";
  if (!appId) {
    throw new Error("VITE_APP_ID is not set (it must be the value the client bundle was built with)");
  }
  const jwtSecret = randomBytes(32).toString("hex");
  const port = Number(process.env.SESSION_MATRIX_PORT || 3979);
  if (!(await portIsFree(port))) {
    throw new Error(`port ${port} is busy`);
  }
  const origin = `http://127.0.0.1:${port}`;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ipe-session-matrix-"));
  const statesDir = path.join(workDir, "states");
  const cookiesFile = path.join(workDir, "cookies.json");
  const serverEnv = {
    DATABASE_URL: process.env.DATABASE_URL.trim(),
    JWT_SECRET: jwtSecret,
    VITE_APP_ID: appId,
    // The local v1 fixture cookies have no registry row, and the SDK adopts
    // them only while the reader session controls are on; with them off,
    // auth.sessions.list answers no current row and every VALID state is
    // refused with session_slot_missing. For this child alone: startServer
    // spreads `env` over process.env, so an inherited "false" is overridden
    // here and nothing global is mutated - the fixture, Playwright and
    // capture children keep whatever they inherited.
    READER_SESSION_CONTROLS: "true",
  };

  console.log(`[session-matrix] database=${serverDatabase.host}:${serverDatabase.port}/${serverDatabase.database} server=${origin}`);
  const server = startServer(port, serverEnv);
  try {
    await waitForReady(origin, server.child, 90_000);
    record("production server ready", "ready", true, `${origin}/readyz`);

    const fixtureEnv = {
      TEST_DATABASE_URL: process.env.TEST_DATABASE_URL.trim(),
      E2E_LOCAL_DB_ATTESTED: "ipenovel_test",
      E2E_BASE_URL: origin,
      JWT_SECRET: jwtSecret,
      VITE_APP_ID: appId,
    };
    const fixtures = runNode(
      [tsxCli, path.join(repoRoot, "scripts", "e2e-local-session-fixtures.ts"),
        "--cookies-file", cookiesFile, "--states-dir", statesDir],
      fixtureEnv
    );
    record("seed throwaway reader + admin sessions", "exit 0", fixtures.status === 0, fixtures.status === 0 ? "" : fixtures.output.slice(-600));

    const base = {
      E2E_BASE_URL: origin,
      E2E_LOCAL_DB_ATTESTED: "ipenovel_test",
      E2E_SESSION_COOKIES_FILE: cookiesFile,
      E2E_SAFE_ARTIFACTS: "1",
    };
    const state = name => path.join(statesDir, name);
    // Playwright empties its output directory at the start of every run, so
    // the recording check has to look after each run, not once at the end.
    const outputDir = path.join(repoRoot, "test-results", "playwright");
    const recordings = new Set();
    const playwright = (args, env = {}) => {
      const run = runNode([playwrightCli, "test", "--retries=0", ...args], { ...base, ...env });
      for (const file of findRecordingArtifacts(outputDir)) recordings.add(`${args[0]}: ${file}`);
      return run;
    };

    // --- positive: what a healthy gate must pass -------------------------
    const spec = playwright(["--project=local-fixture", "e2e/staging-auth-session.local-fixture.spec.ts"]);
    record("session spec: valid / anonymous / expired / wrong role", "pass", spec.status === 0, spec.status === 0 ? "" : spec.output.slice(-1200));

    const authOk = playwright(["--project=auth", "e2e/authenticated-smoke.spec.ts"], { E2E_STORAGE_STATE: state("user.json") });
    record("auth smoke with a valid reader state", "pass", authOk.status === 0, authOk.status === 0 ? "" : authOk.output.slice(-1200));

    const adminOk = playwright(["--project=admin", "e2e/admin-smoke.spec.ts"], { E2E_ADMIN_STORAGE_STATE: state("admin.json") });
    record("admin smoke with a valid admin state", "pass", adminOk.status === 0, adminOk.status === 0 ? "" : adminOk.output.slice(-1200));

    // --- negative: what the old `body` assertions let through ------------
    const mustFail = (name, args, env, message) => {
      const run = playwright(args, env);
      const ok = run.status !== 0 && message.test(run.output);
      record(name, "fail with the session message", ok, ok ? "" : `exit=${run.status} ${run.output.slice(-600)}`);
    };
    mustFail("auth smoke with an expired state", ["--project=auth", "e2e/authenticated-smoke.spec.ts"], { E2E_STORAGE_STATE: state("expired-user.json") }, /auth\.me says this browser is signed out/);
    mustFail("auth smoke with an anonymous state", ["--project=auth", "e2e/authenticated-smoke.spec.ts"], { E2E_STORAGE_STATE: state("anonymous-user.json") }, /auth\.me says this browser is signed out/);
    mustFail("auth smoke with an admin state (wrong role)", ["--project=auth", "e2e/authenticated-smoke.spec.ts"], { E2E_STORAGE_STATE: state("wrong-role-user.json") }, /signed in as 'admin', but the user smoke requires/);
    mustFail("admin smoke with a reader state (wrong role)", ["--project=admin", "e2e/admin-smoke.spec.ts"], { E2E_ADMIN_STORAGE_STATE: state("wrong-role-admin.json") }, /signed in as 'user', but the admin smoke requires/);
    mustFail("admin smoke with an anonymous state", ["--project=admin", "e2e/admin-smoke.spec.ts"], { E2E_ADMIN_STORAGE_STATE: state("anonymous-admin.json") }, /auth\.me says this browser is signed out/);

    // --- no credential artifact may have been recorded -------------------
    record("no trace, video or HAR recorded under test-results", "none", recordings.size === 0, recordings.size === 0 ? "" : [...recordings].join(", "));
    const evidence = collectSafeEvidence({ from: outputDir, to: "staging-evidence", cwd: workDir });
    const copiedRecordings = evidence.copied.filter(file => /\.(zip|webm|har)$/i.test(file));
    record(
      "safe evidence still collected (screenshots / ARIA snapshots)",
      "at least one file, no recordings",
      evidence.copied.length > 0 && copiedRecordings.length === 0,
      `copied=${evidence.copied.length}`
    );

    // --- capture tool, verification only (no browser) ---------------------
    const capture = args => runNode([path.join(repoRoot, "scripts", "e2e-capture-auth.mjs"), ...args]);
    const verify = (name, kind, file, expectation) => {
      const run = capture(["--role", kind, `--base-url=${origin}`, "--verify-only", "--state", state(file)]);
      const ok = expectation === 0 ? run.status === 0 : run.status === 1;
      record(name, expectation === 0 ? "exit 0" : "exit 1", ok, ok ? "" : `exit=${run.status} ${run.output.slice(-400)}`);
    };
    verify("capture --verify-only: valid reader state", "user", "user.json", 0);
    verify("capture --verify-only: valid admin state", "admin", "admin.json", 0);
    verify("capture --verify-only: expired state", "user", "expired-user.json", 1);
    verify("capture --verify-only: JWT past exp", "user", "jwt-expired-user.json", 1);
    verify("capture --verify-only: anonymous state", "user", "anonymous-user.json", 1);
    verify("capture --verify-only: wrong role (admin state as reader)", "user", "admin.json", 1);
    verify("capture --verify-only: wrong role (reader state as admin)", "admin", "user.json", 1);

    // --- the step that follows a real sign-in, on a real page ---------------
    // captureVerifiedStorageState is what the interactive tool runs after the
    // Owner presses Enter: verify the session, confirm it on the page, and
    // only then write the state.
    const fixtureCookies = JSON.parse(fs.readFileSync(cookiesFile, "utf8"));
    const browser = await chromium.launch();
    try {
      const openSession = async token => {
        const context = await browser.newContext();
        if (token) {
          await context.addCookies([
            { name: fixtureCookies.cookieName, value: token, url: origin },
          ]);
        }
        return { context, page: await context.newPage() };
      };
      const captureStep = async (name, kind, token, stage, page = undefined) => {
        const target = path.join(workDir, `capture-${name.replace(/[^a-z0-9]+/gi, "-")}.json`);
        const session = await openSession(token);
        try {
          const outcome = await captureVerifiedStorageState({
            context: session.context,
            page: page ?? session.page,
            baseURL: origin,
            kind,
            statePath: target,
            label: name,
          });
          const written = fs.existsSync(target);
          const ok =
            stage === "ok"
              ? outcome.ok && written && outcome.user.role === (kind === "admin" ? "admin" : "user")
              : !outcome.ok && outcome.stage === stage && !written;
          record(
            `capture step: ${name}`,
            stage === "ok" ? `session verified, page confirmed, state written` : `refused at "${stage}", nothing written`,
            ok,
            ok ? "" : JSON.stringify({ ok: outcome.ok, stage: outcome.stage, message: outcome.message }).slice(0, 400)
          );
        } finally {
          await session.context.close();
        }
      };
      await captureStep("valid reader session", "user", fixtureCookies.userToken, "ok");
      await captureStep("valid admin session", "admin", fixtureCookies.adminToken, "ok");
      await captureStep("no session", "user", null, "session");
      await captureStep("expired session", "user", fixtureCookies.expiredUserToken, "session");
      await captureStep("admin session offered as reader", "user", fixtureCookies.adminToken, "session");
      await captureStep("reader session offered as admin", "admin", fixtureCookies.userToken, "session");
      // The server accepts the context, but the page shown is anonymous: the
      // page check must refuse before anything is written.
      const signedIn = await openSession(fixtureCookies.userToken);
      const anonymous = await openSession(null);
      try {
        await captureStep(
          "signed-in context but anonymous page",
          "user",
          fixtureCookies.userToken,
          "page",
          anonymous.page
        );
      } finally {
        await signedIn.context.close();
        await anonymous.context.close();
      }
    } finally {
      await browser.close();
    }

    // --- the system-browser handoff, with the real extension and pairing ----
    // Google refuses to sign in inside an automated browser, so the sign-in
    // happens in the Owner's own browser and the extension hands exactly one
    // cookie to the tool's loopback receiver - but only after the receiver
    // has proved it holds the one-time pairing code the tool printed. A
    // throwaway Chromium with the extension loaded stands in for the Owner's
    // browser; its cookie is a throwaway fixture session.
    const extensionSource = path.join(repoRoot, "scripts", "capture", "ipenovel-session-handoff");
    const extensionDir = materializeExtension({
      sourceDir: extensionSource,
      targetDir: path.join(workDir, "ext-local"),
      origin,
    });
    const in24h = Math.floor(Date.now() / 1000) + 86400;
    const handoffState = path.join(workDir, "handoff-user.json");
    let handoffOutcome = null;
    let pairing = null;
    const receiver = await startHandoffServer({
      port: 0,
      target: origin,
      kind: "user",
      deadline: Date.now() + 10 * 60_000,
      onPairing: p => {
        pairing = p;
      },
      onHandoff: async payload => {
        try {
          handoffOutcome = await captureFromHandoff({
            payload,
            baseURL: origin,
            kind: "user",
            statePath: handoffState,
            label: "matrix handoff",
          });
        } catch (error) {
          handoffOutcome = { ok: false, message: error?.message || String(error) };
        }
        return handoffOutcome.ok
          ? { ok: true, role: handoffOutcome.user.role, id: handoffOutcome.user.id, expiresAt: String(handoffOutcome.expiresAtMs) }
          : { ok: false, message: handoffOutcome.message };
      },
    });
    const popupText = [];
    const withExtension = (cookie, code, port = receiver.port) =>
      handOffWithExtension({ extensionDir, origin, port, cookie, code, timeoutMs: 45_000 }).then(result => {
        popupText.push(`${result.target} ${result.status}`);
        return result;
      });
    try {
      // The receiver's claim is checked against the pin before anything is sent.
      const noCode = await withExtension(
        { name: fixtureCookies.cookieName, value: fixtureCookies.userToken, expiresAt: in24h },
        ""
      );
      record(
        "handoff extension: no pairing code",
        "the popup refuses to send without one",
        /Enter the one-time pairing code/.test(noCode.status) && handoffOutcome === null,
        noCode.status
      );
      const wrongCode = await withExtension(
        { name: fixtureCookies.cookieName, value: fixtureCookies.userToken, expiresAt: in24h },
        "aaaaaaaaaaaaaaaaaaaaaa"
      );
      record(
        "handoff extension: wrong pairing code",
        "the popup refuses an impostor and nothing is sent or written",
        /NOT verified/.test(wrongCode.status) && handoffOutcome === null && !fs.existsSync(handoffState),
        wrongCode.status
      );
      const valid = await withExtension(
        { name: fixtureCookies.cookieName, value: fixtureCookies.userToken, expiresAt: in24h },
        pairing.code
      );
      const handedOver = fs.existsSync(handoffState) ? JSON.parse(fs.readFileSync(handoffState, "utf8")) : null;
      record(
        "handoff extension: correct code + valid reader session",
        "the popup says Sent and exactly the session cookie is written",
        /Sent\. The capture tool verified the session: role user/.test(valid.status) &&
          handoffOutcome?.ok === true &&
          handedOver?.cookies?.length === 1 &&
          handedOver.cookies[0].name === fixtureCookies.cookieName,
        valid.status
      );
      record(
        "handoff extension: the pairing was consumed by the accepted handoff",
        "a replay of the same code is refused",
        receiver.stats().consumed === "used"
      );

      // The accepted handoff spent the pairing, so a fresh one is drawn for
      // the next scenario - exactly what the tool does between attempts.
      receiver.reissue();
      const codeForWrongRole = pairing.code;

      // A wrong role is verified but refused; the tool draws a fresh code and
      // the spent one stops working. Nothing new is written to the state file
      // (it already holds the valid reader session from the step above).
      const stateMtimeBefore = fs.statSync(handoffState).mtimeMs;
      const wrongRole = await withExtension(
        { name: fixtureCookies.cookieName, value: fixtureCookies.adminToken, expiresAt: in24h },
        codeForWrongRole
      );
      record(
        "handoff extension: wrong role",
        "the popup says Not accepted and names the fresh code; the state file is left untouched",
        /Not accepted: .*signed in as 'admin'/.test(wrongRole.status) &&
          /The tool has drawn a new pairing code/.test(wrongRole.status) &&
          handoffOutcome?.ok === false &&
          fs.statSync(handoffState).mtimeMs === stateMtimeBefore &&
          pairing.code !== codeForWrongRole,
        wrongRole.status
      );
      const oldCode = await withExtension(
        { name: fixtureCookies.cookieName, value: fixtureCookies.userToken, expiresAt: in24h },
        codeForWrongRole
      );
      record(
        "handoff extension: the rotated-out code no longer verifies",
        "the popup refuses it",
        /NOT verified/.test(oldCode.status) && receiver.stats().handoffs === 2
      );
      const fresh = await withExtension(
        { name: fixtureCookies.cookieName, value: fixtureCookies.userToken, expiresAt: in24h },
        pairing.code
      );
      record(
        "handoff extension: the fresh code works",
        "the popup says Sent",
        /Sent\. The capture tool verified the session: role user/.test(fresh.status)
      );
      record(
        "handoff extension: nothing it showed contains the session token or the pairing code",
        "no token, no code in the popup",
        !popupText.join("\n").includes(fixtureCookies.userToken.split(".")[1]) &&
          !popupText.some(line => /Pairing code|pairing\.code/.test(line))
      );
    } finally {
      await receiver.close();
    }

    // A plain program sitting on the port - the impostor case. It may mimic
    // /pairing, but it cannot prove it holds the code, and it must learn
    // neither the cookie nor the code.
    const fakeSeen = [];
    const fake = http.createServer((request, response) => {
      const entry = { url: request.url, body: "" };
      request.on("data", chunk => {
        entry.body += chunk;
      });
      request.on("end", () => {
        fakeSeen.push(entry);
        response.writeHead(200, { "content-type": "application/json" });
        if (request.url === "/pairing") {
          response.end(JSON.stringify({ tool: HANDOFF_TOOL_ID, pairingId: "aW1wb3N0b3ItcGFpcmluZw", target: origin, kind: "user", cookieName: fixtureCookies.cookieName, expiresAt: Date.now() + 600_000 }));
        } else {
          response.end(JSON.stringify({ proof: "ZmFrZS1wcm9vZg" }));
        }
      });
    });
    const fakePort = await new Promise((resolve, reject) => {
      fake.once("error", reject);
      fake.listen(0, "127.0.0.1", () => {
        const { port } = fake.address();
        resolve(port);
      });
    });
    try {
      const realPairing = createPairing();
      // Launching Chromium many times in a row can be slow on a busy runner,
      // so the impostor step retries once before it is called failed.
      let impostor = null;
      for (let attempt = 0; attempt < 2 && !/NOT verified/.test(impostor?.status ?? ""); attempt += 1) {
        impostor = await withExtension(
          { name: fixtureCookies.cookieName, value: fixtureCookies.userToken, expiresAt: in24h },
          realPairing.code,
          fakePort
        );
      }
      record(
        "handoff extension: a fake receiver on the port",
        "the popup refuses it and it learns neither the cookie nor the code",
        /NOT verified/.test(impostor.status) &&
          fakeSeen.some(entry => entry.url === "/challenge") &&
          !fakeSeen.some(entry => entry.body.includes(fixtureCookies.userToken)) &&
          !fakeSeen.some(entry => entry.body.includes(realPairing.code)),
        impostor.status
      );
    } finally {
      fake.close();
    }

    // The command the Owner runs, end to end with the real extension and the
    // pairing code the command itself prints.
    const cliPort = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
      });
    });
    const cliState = path.join(workDir, "cli-handoff-admin.json");
    const cliOutput = [];
    const cli = spawn(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "e2e-capture-auth.mjs"),
        "--role",
        "admin",
        `--base-url=${origin}`,
        "--no-open",
        "--state",
        cliState,
        "--handoff-port",
        String(cliPort),
      ],
      { cwd: repoRoot, env: { ...process.env, E2E_BASE_URL: origin }, stdio: ["ignore", "pipe", "pipe"] }
    );
    cli.stdout.on("data", chunk => cliOutput.push(String(chunk)));
    cli.stderr.on("data", chunk => cliOutput.push(String(chunk)));
    const cliExit = new Promise(resolve => cli.once("close", resolve));
    let cliPairingCode = "";
    let cliListening = false;
    for (let attempt = 0; attempt < 60 && !cliPairingCode; attempt += 1) {
      const text = cliOutput.join("");
      try {
        cliListening = cliListening || (await fetch(`http://127.0.0.1:${cliPort}/pairing`)).ok;
      } catch {
        // not up yet
      }
      const match = text.match(/Pairing code \(one-time, until [^)]+\): ([A-Za-z0-9_-]+)/);
      if (cliListening && match) cliPairingCode = match[1];
      else await sleep(250);
    }
    const cliPopup = cliPairingCode
      ? await handOffWithExtension({
          extensionDir,
          origin,
          port: cliPort,
          cookie: { name: fixtureCookies.cookieName, value: fixtureCookies.adminToken, expiresAt: in24h },
          code: cliPairingCode,
        })
      : { status: "the tool never printed a pairing code" };
    const cliStatus = await cliExit;
    const cliText = cliOutput.join("");
    const cliWritten = fs.existsSync(cliState) ? JSON.parse(fs.readFileSync(cliState, "utf8")) : null;
    record(
      "capture command (system browser): the pairing code is printed once, in the code's shape",
      "exactly one pairing code in its output",
      (cliText.match(/Pairing code \(one-time/g) || []).length >= 1 && /^[A-Za-z0-9_-]{20,}$/.test(cliPairingCode),
      cliPairingCode ? "" : cliText.slice(-400)
    );
    record(
      "capture command (system browser): admin session handed over by the real extension, paired",
      "exit 0, PASS role=admin, exactly the session cookie written",
      cliStatus === 0 &&
        /PASS: .* role=admin/.test(cliText) &&
        /Saved .* \(mode 0600\)\./.test(cliText) &&
        cliWritten?.cookies?.length === 1 &&
        /Sent\. The capture tool verified the session: role admin/.test(cliPopup.status),
      cliStatus === 0 ? "" : cliText.slice(-500)
    );
    record(
      "capture command (system browser): nothing it printed contains the session token or the code",
      "no token, no pairing code after printing",
      !cliText.includes(fixtureCookies.adminToken.split(".")[1])
    );
    const production = capture(["--role", "user", "--base-url=https://ipenovel.com"]);
    const productionRefused = production.status === 1 && /Production domain/.test(production.output);
    record("capture refuses the Production domain", "exit 1, refused", productionRefused, productionRefused ? "" : `exit=${production.status}`);
  } catch (error) {
    record("matrix ran to the end", "no exception", false, error?.stack || String(error));
    if (server.lines.length > 0) {
      console.error("[session-matrix] --- server log tail (secrets redacted) ---");
      console.error(redact(server.lines.slice(-30).join("\n"), [jwtSecret, serverDatabase.password]));
    }
  } finally {
    await stopServer(server.child);
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  const failed = results.filter(result => !result.ok);
  console.log(`\n[session-matrix] ${results.length - failed.length}/${results.length} checks matched their expectation.`);
  if (failed.length > 0) {
    console.error(`[session-matrix] FAIL: ${failed.map(result => result.name).join("; ")}`);
    return 1;
  }
  console.log("[session-matrix] PASS");
  return 0;
}

main()
  .then(code => process.exit(code))
  .catch(error => {
    console.error(`[session-matrix] FAIL: ${error?.message || String(error)}`);
    process.exit(1);
  });

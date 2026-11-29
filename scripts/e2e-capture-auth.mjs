/**
 * Captures a Playwright storageState for the E2E gates, one session kind
 * per run (IPE-STAGING-AUTH-01, IPE-140-R03).
 *
 *   pnpm test:e2e:auth:capture   Preview, reader account (unchanged default)
 *   node scripts/e2e-capture-auth.mjs --role=user  --base-url=https://production-staging.ipenovel.com
 *   node scripts/e2e-capture-auth.mjs --role=admin --base-url=https://production-staging.ipenovel.com
 *
 * (package.json is under the repository's dependency-freeze policy, so the
 * staging commands are plain node invocations rather than pnpm scripts.)
 *
 * The sign-in happens in the Owner's OWN browser. Google refuses to sign in
 * inside a browser that automation controls ("Browser or app may not be
 * secure"), and this tool does not try to get around that: no stealth plugin,
 * no altered fingerprint, no debugging port. The unpacked extension in
 * scripts/capture/ipenovel-session-handoff - which can reach no site but the
 * staging host and loopback - hands exactly one cookie, the IpeNovel session
 * of the target, to this tool over 127.0.0.1. No credential passes through
 * this terminal and no cookie value is ever shown.
 *
 * Before anything is written the handed-over session is verified against the
 * target itself: auth.me must answer with a signed-in user whose role matches
 * the requested kind, the session cookie must have enough life left for a
 * gate run, and a page of the site must render signed in. The state is then
 * written with mode 0600 to a path git ignores.
 *
 * Targets are default-deny (scripts/lib/storageStateSession.mjs): the
 * Production domain is always refused, remote targets require HTTPS, and the
 * staging host must report environment "production-staging" on /readyz.
 *
 * Modes:
 *   (default)            sign in in the system browser, hand the session over
 *                        with the extension
 *   --playwright-window  legacy: sign in inside a Playwright-controlled
 *                        window (Google refuses this; kept for other targets)
 *   --verify-only        verify the state file instead of capturing; exit 0 valid, 1 invalid
 *   --preflight          check everything without opening a browser
 *   --set-github-secret  after a successful capture (or --verify-only), pipe
 *                        the base64 state to `gh secret set` over stdin - it
 *                        is never printed
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import net from "node:net";
import path from "node:path";
import { stdin as input, stdout as output } from "node:process";
import process from "node:process";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import {
  captureFromHandoff,
  createLatch,
  DEFAULT_HANDOFF_PORT,
  MAX_INVALID_HANDOFFS,
  openSystemBrowser,
  startHandoffServer,
} from "./lib/sessionHandoff.mjs";
import {
  captureVerifiedStorageState,
  defaultStatePathFor,
  githubSecretNameFor,
  isRepoSlug,
  publishStorageStateSecret,
  resolveCaptureTarget,
  sessionStatus,
  STORAGE_KINDS,
  verifyCaptureEnvironment,
  verifyStorageStateSession,
} from "./lib/storageStateSession.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extensionDir = path.join(repoRoot, "scripts", "capture", "ipenovel-session-handoff");
const DEFAULT_BASE_URL = "https://r2-preview.ipenovel.com";
// Same floor as the staging gate: a state that cannot survive one gate run
// (E2E_GATE_SESSION_MIN_REMAINING_MINUTES) is not worth capturing.
const MIN_REMAINING_MS = 30 * 60_000;
const MAX_HANDOFFS = 3;
const ACCOUNT_LABEL = {
  staging: "dedicated Production staging",
  preview: "dedicated Preview",
  local: "local",
};

const USAGE = `Usage: node scripts/e2e-capture-auth.mjs [options]

  --role=user|admin         session kind to capture (default: user)
  --base-url=<origin>       https://production-staging.ipenovel.com | https://r2-preview.ipenovel.com
                            | http(s)://localhost | http(s)://127.0.0.1 (default: Preview)
  --state=<path>            where to write the state (default: .playwright/.auth/<kind>.json,
                            or .playwright/.auth/staging-<kind>.json on the staging host)
  --handoff-port=<n>        loopback port the handoff extension posts to (default ${DEFAULT_HANDOFF_PORT})
  --no-open                 do not open the sign-in page in the system browser
  --browser-path=<exe>      open the sign-in page in this browser instead of the default one
  --handoff-timeout=<s>     how long to wait for the handoff (default 900 seconds)
  --playwright-window       legacy: sign in inside a Playwright-controlled window
                            (Google refuses automated browsers; for other targets only)
  --verify-only             verify the state file instead of capturing; exit 0 valid, 1 invalid
  --preflight               check everything the capture needs (target and environment,
                            Chromium, state path, existing state, handoff port and extension,
                            GitHub CLI) without opening a browser; exit 0 ready, 1 not
  --set-github-secret       pipe the base64 state to \`gh secret set\` (never printed);
                            needs --repo=<owner/repo>, GITHUB_REPOSITORY or a git remote
  --help                    show this text

Options take the form --name=value or --name value. Paths may be absolute.

The Production domain is always refused. Remote targets require HTTPS.`;

function parseArgs(argv) {
  const options = {
    role: "user",
    baseUrl: "",
    statePath: "",
    repo: "",
    handoffPort: "",
    handoffTimeout: "",
    browserPath: "",
    noOpen: false,
    playwrightWindow: false,
    verifyOnly: false,
    preflight: false,
    setGithubSecret: false,
    help: false,
  };
  // "--name=value" and "--name value" are both accepted: Git Bash (MSYS)
  // rewrites "--name=C:\\path" into two argv entries before node sees it.
  const valueAt = (index, name) => {
    if (argv[index] === name) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        console.error(`${name} needs a value.\n\n${USAGE}`);
        process.exit(2);
      }
      return { value: next.trim(), width: 2 };
    }
    return { value: argv[index].slice(name.length + 1).trim(), width: 1 };
  };
  const valued = {
    "--role": "role",
    "--base-url": "baseUrl",
    "--state": "statePath",
    "--repo": "repo",
    "--handoff-port": "handoffPort",
    "--handoff-timeout": "handoffTimeout",
    "--browser-path": "browserPath",
  };
  const flags = {
    "--verify-only": "verifyOnly",
    "--preflight": "preflight",
    "--set-github-secret": "setGithubSecret",
    "--no-open": "noOpen",
    "--playwright-window": "playwrightWindow",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (Object.hasOwn(flags, arg)) options[flags[arg]] = true;
    else {
      const name = Object.keys(valued).find(key => arg === key || arg.startsWith(`${key}=`));
      if (!name) {
        console.error(`Unknown argument: ${arg}\n\n${USAGE}`);
        process.exit(2);
      }
      const { value, width } = valueAt(index, name);
      if (name === "--role") options.role = value.toLowerCase();
      else options[valued[name]] = value;
      index += width - 1;
    }
  }
  return options;
}

function refuse(message) {
  console.error(`[auth-capture] REFUSED: ${message}`);
  return 1;
}

function fail(message) {
  console.error(`[auth-capture] FAIL: ${message}`);
  return 1;
}

function usageError(message) {
  console.error(`${message}\n\n${USAGE}`);
  return 2;
}

function formatExpiry(expiresAtMs) {
  return expiresAtMs === null
    ? "the end of the browser session (no recorded expiry)"
    : new Date(expiresAtMs).toISOString();
}

function humanDuration(ms) {
  return ms < 60_000
    ? `${Math.round(ms / 1_000)} seconds`
    : `${Math.ceil(ms / 60_000)} minutes`;
}

function handoffPortOf(options) {
  return options.handoffPort.trim() === "" ? DEFAULT_HANDOFF_PORT : Number(options.handoffPort);
}

function portIsFree(port) {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

/** owner/repo from GITHUB_REPOSITORY or the origin remote; never prints the remote URL. */
function resolveDefaultRepo() {
  const fromEnv = process.env.GITHUB_REPOSITORY?.trim() || "";
  if (isRepoSlug(fromEnv)) return fromEnv;
  const remote = spawnSync("git", ["remote", "get-url", "origin"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (remote.status !== 0) return "";
  const url = remote.stdout.trim();
  const scpStyle = url.match(/^[^@]+@[^:]+:([\w.-]+\/[\w.-]+?)(?:\.git)?$/);
  const httpsStyle = url.match(/^https?:\/\/(?:[^@/]+@)?[^/]+\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/);
  const slug = scpStyle?.[1] || httpsStyle?.[1] || "";
  return isRepoSlug(slug) ? slug : "";
}

/** Refuses to write a state anywhere git could track it (restriction: never commit a storage state). */
function statePathIsIgnored(statePath) {
  const relative = path.relative(repoRoot, statePath);
  const insideRepo = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  if (!insideRepo) return true;
  const check = spawnSync("git", ["check-ignore", "-q", "--", statePath], {
    cwd: repoRoot,
    stdio: "ignore",
  });
  if (check.status === 0) return true;
  if (check.status !== 1) {
    // git could not answer; fall back to the directory .gitignore reserves for this.
    return relative === ".playwright" || relative.startsWith(`.playwright${path.sep}`);
  }
  return false;
}

function printSecretCommands(statePath, secretName, repo) {
  const repoArg = repo ? ` --repo ${repo}` : " --repo <owner/repo>";
  console.log(`\n[auth-capture] Next: put the new state into GitHub secret ${secretName}.`);
  console.log("[auth-capture] The value is piped from the file - never pasted, never printed.");
  console.log(`  PowerShell:  [Convert]::ToBase64String([IO.File]::ReadAllBytes("${statePath}")) | gh secret set ${secretName}${repoArg}`);
  console.log(`  bash:        base64 -w 0 "${statePath}" | gh secret set ${secretName}${repoArg}`);
  console.log(
    "[auth-capture] Or add --set-github-secret to the capture command to do this step automatically."
  );
}

/** Pipes the new state to `gh secret set` (value never printed). Returns an error message or null. */
function publishSecret(statePath, secretName, repo) {
  return publishStorageStateSecret({ statePath, secretName, repo, cwd: repoRoot });
}

function ghJson(args) {
  const result = spawnSync("gh", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

/**
 * IPE-140-R02 Task 4 - everything the real capture needs, checked before a
 * browser is opened: target and environment, the managed browser, where the
 * state will go and whether a usable one is already there, the loopback port
 * and the handoff extension, and - for --set-github-secret - the GitHub CLI.
 * No credential is read or printed; the secret listing shows names and
 * update times only.
 */
async function runPreflight({ baseURL, kind, statePath, secretName, options, environment }) {
  const problems = [];
  const notes = [];
  const ok = message => console.log(`[auth-capture]   ok    ${message}`);
  const fix = message => problems.push(message);
  const note = message => notes.push(message);

  if (!environment.ok) {
    fix(`environment: ${baseURL} ${environment.reason}`);
  } else if (environment.warning) {
    note(`environment: ${environment.warning}`);
  } else if (environment.environment === null) {
    ok("environment: /readyz answers; it reports no environment (none is required for a local target)");
  } else {
    ok(`environment: /readyz reports '${environment.environment}'`);
  }

  const executable = chromium.executablePath();
  if (fsSync.existsSync(executable)) {
    ok(`browser: Chromium is installed (${path.basename(path.dirname(executable))})`);
  } else {
    fix("browser: Playwright Chromium is not installed - run `pnpm test:e2e:install`.");
  }

  if (!statePathIsIgnored(statePath)) {
    fix(
      `state path: git does not ignore ${statePath} - use the default path under .playwright or a path outside the repository.`
    );
  } else {
    try {
      await fs.mkdir(path.dirname(statePath), { recursive: true });
      ok(`state path: ${statePath} (git-ignored, directory writable)`);
    } catch (error) {
      fix(`state path: cannot create ${path.dirname(statePath)}: ${error.message}`);
    }
  }

  let existing = null;
  try {
    existing = JSON.parse(await fs.readFile(statePath, "utf8"));
  } catch {
    // no state at this path
  }
  if (existing === null) {
    note("existing state: none at this path - the next capture is a first capture.");
  } else {
    const status = sessionStatus(existing, new URL(baseURL));
    if (status.status !== "ok" && status.status !== "expiring") {
      note(
        `existing state: ${status.status}${status.expiresAtMs === null ? "" : ` at ${formatExpiry(status.expiresAtMs)}`} - a new capture is needed.`
      );
    } else {
      const verdict = await verifyStorageStateSession({
        storageState: existing,
        baseURL,
        kind,
        minRemainingMs: MIN_REMAINING_MS,
      });
      note(
        verdict.ok
          ? `existing state: already signed in as role=${verdict.user.role}, valid until ${formatExpiry(status.expiresAtMs)} - a new capture is optional.`
          : `existing state: ${verdict.message} - a new capture is needed.`
      );
    }
  }

  const port = handoffPortOf(options);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fix(`handoff port: '${options.handoffPort}' is not a port number.`);
  } else if (await portIsFree(port)) {
    ok(`handoff port: ${port} on 127.0.0.1 is free`);
  } else {
    fix(`handoff port: ${port} is already in use - close the other capture, or pass --handoff-port.`);
  }
  if (fsSync.existsSync(path.join(extensionDir, "manifest.json"))) {
    ok(`handoff extension: ${extensionDir} (load it unpacked in Edge or Chrome)`);
  } else {
    fix(`handoff extension: ${extensionDir} is missing its manifest.`);
  }

  const repo = options.repo || resolveDefaultRepo();
  const ghInstalled = !spawnSync("gh", ["--version"], { stdio: "ignore" }).error;
  if (!ghInstalled) {
    if (options.setGithubSecret) {
      fix("gh: the GitHub CLI is not installed or not on PATH (needed for --set-github-secret).");
    } else {
      note("gh: not found - set the GitHub secret with the printed manual command, or install the GitHub CLI.");
    }
  } else if (spawnSync("gh", ["auth", "status"], { stdio: "ignore" }).status !== 0) {
    if (options.setGithubSecret) {
      fix("gh: not logged in - run `gh auth login` (needed for --set-github-secret).");
    } else {
      note("gh: not logged in - run `gh auth login`, or set the GitHub secret with the printed manual command.");
    }
  } else if (!secretName) {
    ok("gh: installed and authenticated (a local target has no GitHub secret).");
  } else if (!isRepoSlug(repo)) {
    if (options.setGithubSecret) {
      fix("secret: no repository for `gh secret set` (pass --repo=<owner/repo> or set GITHUB_REPOSITORY).");
    } else {
      note("secret: pass --repo=<owner/repo> so the manual command names the repository.");
    }
  } else {
    const secrets = ghJson(["secret", "list", "--repo", repo, "--json", "name,updatedAt"]);
    const current = Array.isArray(secrets)
      ? secrets.find(secret => secret?.name === secretName)
      : undefined;
    if (!secrets) {
      if (options.setGithubSecret) {
        fix(`secret: cannot list the secrets of ${repo} - check the gh login and its repository access.`);
      } else {
        note(`secret: cannot list the secrets of ${repo}; the manual command will name ${secretName}.`);
      }
    } else if (current) {
      ok(
        `secret: ${secretName} in ${repo} was last updated ${current.updatedAt} (sessions live 30 days).`
      );
    } else {
      note(`secret: ${secretName} is not set in ${repo} yet.`);
    }
  }

  for (const message of notes) console.log(`[auth-capture]   note  ${message}`);
  if (problems.length === 0) {
    console.log("[auth-capture] PREFLIGHT OK - re-run without --preflight to capture.");
    return 0;
  }
  for (const message of problems) console.error(`[auth-capture]   FIX   ${message}`);
  console.error(`[auth-capture] PREFLIGHT FAILED (${problems.length}). Nothing was captured.`);
  return 1;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (!STORAGE_KINDS.includes(options.role)) {
    return usageError(`--role must be one of: ${STORAGE_KINDS.join(", ")}.`);
  }
  const kind = options.role;
  const baseURL =
    (options.baseUrl || process.env.E2E_BASE_URL || "").trim() || DEFAULT_BASE_URL;

  // Task 1: target policy - default-deny, HTTPS-only for remote hosts.
  const policy = resolveCaptureTarget(baseURL);
  if (!policy.allowed) {
    return refuse(`${policy.reason} Nothing was captured.`);
  }
  const target = policy.target;
  const stateEnv =
    process.env[kind === "admin" ? "E2E_ADMIN_STORAGE_STATE" : "E2E_STORAGE_STATE"]?.trim() || "";
  const statePath = path.resolve(
    repoRoot,
    options.statePath || stateEnv || defaultStatePathFor(target, kind)
  );
  const label = `${target} ${kind} storage state`;
  const secretName = githubSecretNameFor(target, kind);
  const capture = { baseURL, kind, statePath, label, target, options, secretName };

  console.log(
    `[auth-capture] target=${baseURL} role=${kind} state=${statePath}`
  );

  // Task 1: the environment behind the hostname must be the one it claims.
  const environment = await verifyCaptureEnvironment(policy, baseURL);
  if (!options.preflight) {
    if (!environment.ok) {
      return refuse(`${baseURL} ${environment.reason} Nothing was captured.`);
    }
    if (environment.warning) {
      console.warn(`[auth-capture] WARNING: ${baseURL} ${environment.warning}`);
    } else if (environment.environment) {
      console.log(`[auth-capture] /readyz environment=${environment.environment}`);
    }
  }

  async function verifyState(storageState) {
    const verdict = await verifyStorageStateSession({
      storageState,
      baseURL,
      kind,
      label,
      minRemainingMs: MIN_REMAINING_MS,
    });
    if (!verdict.ok) return verdict;
    const status = sessionStatus(storageState, new URL(baseURL));
    console.log(
      `[auth-capture] PASS: ${label} is signed in as role=${verdict.user.role} id=${verdict.user.id}; session cookie valid until ${formatExpiry(status.expiresAtMs)}.`
    );
    return verdict;
  }

  if (options.preflight) {
    return runPreflight({ baseURL, kind, statePath, secretName, options, environment });
  }

  if (options.verifyOnly) {
    let stored;
    try {
      stored = JSON.parse(await fs.readFile(statePath, "utf8"));
    } catch (error) {
      return fail(`could not read ${statePath}: ${error.message}`);
    }
    const verdict = await verifyState(stored);
    if (!verdict.ok) return fail(verdict.message);
    if (options.setGithubSecret) {
      const repo = options.repo || resolveDefaultRepo();
      const error = await publishSecret(statePath, secretName, repo);
      if (error) return fail(error);
      console.log(`[auth-capture] GitHub secret ${secretName} updated in ${repo}.`);
    }
    return 0;
  }

  if (!statePathIsIgnored(statePath)) {
    return refuse(
      `git does not ignore ${statePath}. Use the default path under ${path.join(
        repoRoot,
        ".playwright"
      )} or a path outside the repository. Nothing was captured.`
    );
  }
  await fs.mkdir(path.dirname(statePath), { recursive: true });

  if (options.playwrightWindow) {
    return captureInPlaywrightWindow(capture);
  }
  return captureViaSystemBrowser(capture);
}

/** What both capture modes print and do once a verified state has been written. */
function finishCapture(capture, outcome) {
  const { baseURL, label, statePath, options, secretName } = capture;
  const status = sessionStatus(outcome.storageState, new URL(baseURL));
  console.log(
    `[auth-capture] PASS: ${label} is signed in as role=${outcome.user.role} id=${outcome.user.id}; session cookie valid until ${formatExpiry(status.expiresAtMs)}.`
  );
  console.log(`[auth-capture] Saved ${label} to ${statePath} (mode 0600).`);
  if (!secretName) {
    // A local target has no GitHub secret to refresh.
    console.log("\n[auth-capture] A local target has no GitHub secret; the state file is the result.");
    return Promise.resolve(0);
  }
  if (options.setGithubSecret) {
    const repo = options.repo || resolveDefaultRepo();
    return publishSecret(statePath, secretName, repo).then(error => {
      if (error) {
        printSecretCommands(statePath, secretName, repo);
        return fail(error);
      }
      console.log(`[auth-capture] GitHub secret ${secretName} updated in ${repo}.`);
      return 0;
    });
  }
  printSecretCommands(statePath, secretName, resolveDefaultRepo());
  return Promise.resolve(0);
}

/**
 * IPE-140-R03 / R04 - the default. The Owner signs in in their own browser.
 * This tool draws a one-time pairing code and prints it; the extension only
 * sends the session - sealed - after this tool has proved it holds that
 * code, so a program merely sitting on the port never sees it. The tool then
 * verifies the handed-over session and writes the state. A handoff that does
 * not verify (wrong account, ...) is reported and a new code is drawn, up to
 * MAX_HANDOFFS times or until the timeout.
 */
async function captureViaSystemBrowser(capture) {
  const { baseURL, kind, statePath, label, target, options } = capture;
  const port = handoffPortOf(options);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return usageError("--handoff-port must be a port number between 1 and 65535.");
  }
  const timeoutMs = Number(options.handoffTimeout || 900) * 1000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1_000) {
    return usageError("--handoff-timeout must be a number of seconds (at least 1).");
  }

  const printPairing = pairing => {
    console.log("");
    console.log(
      `[auth-capture] Pairing code (one-time, until ${new Date(pairing.expiresAt).toLocaleTimeString()}): ${pairing.code}`
    );
    console.log(
      "[auth-capture] Paste it into the extension and press the button. Each code works once; a refused handoff draws a new one."
    );
  };
  // The receiver draws its first pairing while starting, before the
  // instructions are printed; that one is announced right after them.
  let firstPairing = null;
  const announcePairing = pairing => {
    if (firstPairing === null) firstPairing = pairing;
    else printPairing(pairing);
  };

  const latch = createLatch();
  let handoffs = 0;
  let outcome = null;
  let server;
  try {
    server = await startHandoffServer({
      port,
      target: new URL(baseURL).origin,
      kind,
      deadline: Date.now() + timeoutMs,
      onPairing: pairing => announcePairing(pairing),
      onRevoked: () =>
        latch.reject(
          new Error(`the pairing was withdrawn after ${MAX_INVALID_HANDOFFS} wrongly sealed handoffs.`)
        ),
      onHandoff: async payload => {
        handoffs += 1;
        try {
          outcome = await captureFromHandoff({
            payload,
            baseURL,
            kind,
            statePath,
            label,
            minRemainingMs: MIN_REMAINING_MS,
          });
        } catch (error) {
          outcome = { ok: false, message: error?.message || String(error) };
        }
        if (outcome.ok) {
          latch.resolve();
          return {
            ok: true,
            role: outcome.user.role,
            id: outcome.user.id,
            expiresAt:
              outcome.expiresAtMs === null ? null : new Date(outcome.expiresAtMs).toISOString(),
          };
        }
        console.error(`[auth-capture] Handoff ${handoffs} not accepted: ${outcome.message}`);
        if (handoffs >= MAX_HANDOFFS) {
          latch.reject(new Error(`${MAX_HANDOFFS} handoffs were not accepted.`));
        }
        return { ok: false, message: outcome.message };
      },
    });
  } catch (error) {
    return fail(`${error?.message || String(error)} Nothing was saved.`);
  }

  const loginUrl = new URL("/login", baseURL).toString();
  try {
    if (!options.noOpen) {
      openSystemBrowser(loginUrl, { browserPath: options.browserPath || undefined });
    }
    console.log("");
    console.log(
      "[auth-capture] The sign-in happens in YOUR OWN browser: Google refuses automated browsers, and this tool does not get around that."
    );
    console.log(
      `[auth-capture] 1. Sign in on ${loginUrl} with the ${ACCOUNT_LABEL[target]} ${kind} test account` +
        (options.noOpen ? "." : " (the page was just opened; if it was not, open it yourself).")
    );
    console.log(
      `[auth-capture] 2. In that same browser profile, open the "IpeNovel Session Handoff" extension (port ${server.port}), paste the pairing code printed below and press the button.`
    );
    console.log(
      "[auth-capture]    The extension first makes this tool prove it holds that code; only then is the session sent, sealed. Anything else on the port gets nothing."
    );
    console.log(
      "[auth-capture]    Extension not loaded yet? In Edge or Chrome open edge://extensions (chrome://extensions),"
    );
    console.log(
      '    switch on "Developer mode", choose "Load unpacked" and select this folder:'
    );
    console.log(`      ${extensionDir}`);
    console.log(
      "[auth-capture] Do not paste credentials, cookie values or the pairing code into any chat."
    );
    console.log(
      `[auth-capture] Waiting for the handoff - up to ${humanDuration(timeoutMs)}, Ctrl+C to stop...`
    );
    if (firstPairing) printPairing(firstPairing);
    await latch.wait(timeoutMs, `no session was handed over within ${humanDuration(timeoutMs)}.`);
  } catch (error) {
    return fail(`${error?.message || String(error)} Nothing was saved.`);
  } finally {
    await server.close();
  }
  return finishCapture(capture, outcome);
}

/**
 * The original mode: a Playwright-controlled window opens the login page and
 * the tool reads the browser context after the Owner confirms. Google does
 * not accept signing in there, so this is kept only for targets whose login
 * does not depend on it.
 */
async function captureInPlaywrightWindow(capture) {
  const { baseURL, kind, statePath, label, target, options } = capture;
  console.error(
    "[auth-capture] NOTE: Google refuses to sign in inside a Playwright-controlled browser; use the default mode (your own browser) for Google."
  );
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();
  let rl = null;
  try {
    await page.goto(new URL("/login", baseURL).toString(), {
      waitUntil: "domcontentloaded",
    });
    console.log(`[auth-capture] Opened ${baseURL}`);
    console.log(
      `[auth-capture] Sign in with the ${ACCOUNT_LABEL[target]} ${kind} test account in the browser.`
    );
    console.log(
      "[auth-capture] Do not paste credentials into this terminal or into any chat."
    );
    // The terminal interface is created only once the question is asked, so
    // input that arrives earlier cannot be consumed before it is listened for.
    rl = readline.createInterface({ input, output });

    // Tasks 2-3: verify the session (auth.me + real role + expiry) and the
    // page before anything is written (captureVerifiedStorageState). Pressing
    // Enter before the sign-in has completed, or with the wrong account, is
    // not fatal: the step simply runs again on the next Enter, up to three
    // times, and leaves no state file behind until it succeeds.
    let outcome = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      let answer;
      try {
        answer = await rl.question(
          attempt === 1
            ? "When login is complete, press Enter here to verify and save state... "
            : "Finish the sign-in in the browser, then press Enter to verify again (or type q to stop)... "
        );
      } catch {
        throw new Error("the terminal input was closed before login was confirmed.");
      }
      if (answer.trim().toLowerCase() === "q") {
        return fail("stopped at your request. Nothing was saved.");
      }
      outcome = await captureVerifiedStorageState({
        context,
        page,
        baseURL,
        kind,
        statePath,
        label,
        minRemainingMs: MIN_REMAINING_MS,
      });
      if (outcome.ok) break;
      console.error(`[auth-capture] Not saved: ${outcome.message}`);
      if (attempt < 3) {
        console.error(
          `[auth-capture] In the opened browser, sign out and sign in with the ${ACCOUNT_LABEL[target]} ${kind} test account.`
        );
      }
    }
    if (!outcome.ok) {
      return fail(`${outcome.message} Nothing was saved.`);
    }
    return await finishCapture(capture, outcome);
  } catch (error) {
    return fail(`${error?.message || String(error)} Nothing was saved.`);
  } finally {
    rl?.close();
    await browser.close();
  }
}

main()
  .then(code => process.exit(code))
  .catch(error => {
    console.error(`[auth-capture] FAIL: ${error?.stack || error?.message || String(error)}`);
    process.exit(1);
  });

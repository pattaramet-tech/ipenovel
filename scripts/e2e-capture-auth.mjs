/**
 * Captures a Playwright storageState for the E2E gates, one session kind
 * per run (IPE-STAGING-AUTH-01).
 *
 *   pnpm test:e2e:auth:capture   Preview, reader account (unchanged default)
 *   node scripts/e2e-capture-auth.mjs --role=user  --base-url=https://production-staging.ipenovel.com
 *   node scripts/e2e-capture-auth.mjs --role=admin --base-url=https://production-staging.ipenovel.com
 *
 * (package.json is under the repository's dependency-freeze policy, so the
 * staging commands are plain node invocations rather than pnpm scripts.)
 * The Owner signs in inside an opened browser; no credential ever passes
 * through this terminal. Before anything is written the captured session is
 * verified against the target itself: auth.me must answer with a signed-in
 * user whose role matches the requested kind, and the session cookie must
 * have enough life left for a gate run. The state is then written with mode
 * 0600 to a path git ignores.
 *
 * Targets are default-deny (scripts/lib/storageStateSession.mjs): the
 * Production domain is always refused, remote targets require HTTPS, and the
 * staging host must report environment "production-staging" on /readyz.
 *
 * Modes:
 *   (default)            interactive capture
 *   --verify-only        verify an existing state file; exit 0 valid, 1 not
 *   --set-github-secret  after a successful capture (or --verify-only), pipe
 *                        the base64 state to `gh secret set` over stdin - it
 *                        is never printed
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { stdin as input, stdout as output } from "node:process";
import process from "node:process";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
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
const DEFAULT_BASE_URL = "https://r2-preview.ipenovel.com";
// Same floor as the staging gate: a state that cannot survive one gate run
// (E2E_GATE_SESSION_MIN_REMAINING_MINUTES) is not worth capturing.
const MIN_REMAINING_MS = 30 * 60_000;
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
  --verify-only             verify the state file instead of capturing; exit 0 valid, 1 invalid
  --preflight               check everything the capture needs (target and environment,
                            Chromium, state path, existing state, GitHub CLI) without
                            opening a browser; exit 0 ready, 1 not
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
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const is = name => arg === name || arg.startsWith(`${name}=`);
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--verify-only") options.verifyOnly = true;
    else if (arg === "--preflight") options.preflight = true;
    else if (arg === "--set-github-secret") options.setGithubSecret = true;
    else if (is("--role")) {
      const { value, width } = valueAt(index, "--role");
      options.role = value.toLowerCase();
      index += width - 1;
    } else if (is("--base-url")) {
      const { value, width } = valueAt(index, "--base-url");
      options.baseUrl = value;
      index += width - 1;
    } else if (is("--state")) {
      const { value, width } = valueAt(index, "--state");
      options.statePath = value;
      index += width - 1;
    } else if (is("--repo")) {
      const { value, width } = valueAt(index, "--repo");
      options.repo = value;
      index += width - 1;
    } else {
      console.error(`Unknown argument: ${arg}\n\n${USAGE}`);
      process.exit(2);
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

function formatExpiry(expiresAtMs) {
  return expiresAtMs === null
    ? "the end of the browser session (no recorded expiry)"
    : new Date(expiresAtMs).toISOString();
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
 * state will go and whether a usable one is already there, and - for
 * --set-github-secret - the GitHub CLI. No credential is read or printed;
 * the secret listing shows names and update times only.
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
    console.error(`--role must be one of: ${STORAGE_KINDS.join(", ")}.\n\n${USAGE}`);
    return 2;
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
    const status = sessionStatus(outcome.storageState, new URL(baseURL));
    console.log(
      `[auth-capture] PASS: ${label} is signed in as role=${outcome.user.role} id=${outcome.user.id}; session cookie valid until ${formatExpiry(status.expiresAtMs)}.`
    );
    console.log(`[auth-capture] Saved ${label} to ${statePath} (mode 0600).`);

    if (options.setGithubSecret) {
      const repo = options.repo || resolveDefaultRepo();
      const error = await publishSecret(statePath, secretName, repo);
      if (error) {
        printSecretCommands(statePath, secretName, repo);
        return fail(error);
      }
      console.log(`[auth-capture] GitHub secret ${secretName} updated in ${repo}.`);
    } else {
      printSecretCommands(statePath, secretName, resolveDefaultRepo());
    }
    return 0;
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

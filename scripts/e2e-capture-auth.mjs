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
import path from "node:path";
import { stdin as input, stdout as output } from "node:process";
import process from "node:process";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import {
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

async function assertSignedInUi(page, baseURL, kind) {
  if (kind === "admin") {
    await page.goto(new URL("/admin", baseURL).toString(), { waitUntil: "domcontentloaded" });
    await page
      .locator('nav[aria-label="Admin navigation"]')
      .first()
      .waitFor({ state: "visible", timeout: 15_000 })
      .catch(() => {
        throw new Error(
          "Authentication verification failed: /admin did not render the admin layout."
        );
      });
    return;
  }
  await page.goto(new URL("/cart", baseURL).toString(), {
    waitUntil: "domcontentloaded",
  });
  await page
    .locator("h1")
    .first()
    .waitFor({ state: "visible", timeout: 15_000 })
    .catch(() => {
      throw new Error(
        "Authentication verification failed: /cart did not render its authenticated heading."
      );
    });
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
  if (!environment.ok) {
    return refuse(
      `${baseURL} ${environment.reason} Nothing was captured.`
    );
  }
  if (environment.warning) {
    console.warn(`[auth-capture] WARNING: ${baseURL} ${environment.warning}`);
  } else if (environment.environment) {
    console.log(`[auth-capture] /readyz environment=${environment.environment}`);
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
    try {
      await rl.question(
        "When login is complete, press Enter here to verify and save state... "
      );
    } catch {
      throw new Error("the terminal input was closed before login was confirmed.");
    }

    // Tasks 2-3: verify the session (auth.me + real role + expiry) before
    // anything is written. A wrong account, a signed-out or expired session
    // is reported as such and leaves no state file behind.
    const storageState = await context.storageState();
    const verdict = await verifyState(storageState);
    if (!verdict.ok) {
      return fail(`${verdict.message} Nothing was saved.`);
    }
    await assertSignedInUi(page, baseURL, kind);

    await fs.writeFile(statePath, `${JSON.stringify(storageState, null, 2)}\n`, {
      mode: 0o600,
    });
    await fs.chmod(statePath, 0o600).catch(() => {});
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

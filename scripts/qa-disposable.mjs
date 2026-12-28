// Fresh DB per engine and invocation. Never accept an existing database URL.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import mysql from "mysql2/promise";
import { financial, legacy, scratch } from "./lib/qaProjects.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const images = { mysql: "mysql:8.0", mariadb: "mariadb:11.4.10" };
const engine = process.argv[2];
const project = process.argv[3] ?? "financial";
if (!Object.hasOwn(images, engine) || process.argv.length > 4 || !["financial", "legacy", "scratch"].includes(project))
  throw new Error("Expected mysql or mariadb and optional financial, legacy or scratch");
if (process.env.DATABASE_URL || process.env.TEST_DATABASE_URL ||
    process.env.DOCKER_HOST || process.env.DOCKER_CONTEXT)
  throw new Error("Refusing external database or Docker overrides");
for (const file of [".env", ".env.local", ".env.test", ".env.test.local"]) {
  if (existsSync(root + file)) throw new Error("Use a clean worktree without dotenv files");
}
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|SystemRoot|ComSpec|WINDIR|TEMP|TMP|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramFiles|ProgramData|PATHEXT|OS|NUMBER_OF_PROCESSORS|HOMEDRIVE|HOMEPATH|LANG|LC_ALL)$/i.test(key)
));
const isolated = project === "scratch";
const db = isolated ? "ipe070_r4a_scratch" : "ipenovel_test";
const password = randomBytes(24).toString("hex");
const docker = (...args) => execFileSync("docker", args, {
  encoding: "utf8", timeout: 90000, stdio: ["ignore", "pipe", "pipe"],
  env: { ...clean, MYSQL_ROOT_PASSWORD: password },
}).trim();
const endpoint = docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}");
if (!/^(unix|npipe):\/\//.test(endpoint)) throw new Error("Requires local Docker");
const selected = { financial, legacy, scratch }[project];
const files = Object.keys(selected);
const minimum = { financial: 52, legacy: 17, scratch: 2 }[project];
if (files.length < minimum || Object.values(selected).some(n => !Number.isSafeInteger(n) || n < 1))
  throw Error("Incomplete disposable test inventory");

function run(url, args) {
  const testEnv = isolated ? {
    IPE070_R4A_TEST_DB_URL: url,
    IPE070_R4B_TEST_DB_URL: url.replace(/ipe070_r4a_scratch$/, "ipe070_r4b_scratch"),
  } : { TEST_DATABASE_URL: url };
  const result = spawnSync(process.execPath, args, {
    cwd: root, env: { ...clean, NODE_ENV: "test", CI: "true", ...testEnv },
    encoding: "utf8", timeout: 600000, maxBuffer: 24 * 1024 * 1024,
  });
  for (const out of [result.stdout, result.stderr])
    if (out) process.stdout.write(out.replaceAll(url, "[test database]").replaceAll(password, "***"));
  if (result.error || result.status !== 0) throw new Error("Failed " + args[0]);
}

function qualify(url) {
  if (files.some(file => !existsSync(join(root, file)))) throw new Error("Missing QA suite");
  const dir = mkdtempSync(join(tmpdir(), "ipe-qa-" + engine + "-"));
  const raw = join(dir, "raw.json");
  try {
    run(url, ["node_modules/vitest/vitest.mjs", "run", "-c", `vitest.qa-${project === "financial" ? "disposable" : project}.config.ts`,
      "--reporter=./scripts/lib/qaReporter.mjs", "--outputFile=" + raw, ...files]);
  } finally {
    if (existsSync(raw)) {
      const json = readFileSync(raw, "utf8");
      unlinkSync(raw);
      const report = JSON.parse(json);
      const results = report.testResults.map(suite => ({
        file: relative(root, suite.name).replaceAll("\\", "/"),
        status: suite.status, setupFailed: suite.qaSuiteError,
        cases: suite.assertionResults.map(test => ({
          name: test.fullName, status: test.status, assertions: test.meta?.qaAssertions,
        })),
      }));
      const target = join(dir, "cases.json");
      writeFileSync(target, JSON.stringify({ engine, project, success: report.success, unhandled: report.qaUnhandled, total: report.numTotalTests, results }, null, 2), { flag: "wx", mode: 0o600 });
      console.log("QA results:", target);
      for (const suite of results) {
        console.log(suite.file, suite.status, suite.cases.length);
        for (const test of suite.cases) {
          if (test.status !== "passed" || !test.assertions) console.log(test.status, test.name);
        }
      }
      const tests = results.flatMap(x => x.cases);
      if (!report.success || report.qaUnhandled !== 0 || (project === "financial" && tests.length < 718) ||
          results.some(s => !Object.hasOwn(selected, s.file) || s.cases.length < selected[s.file]) ||
          tests.length !== report.numTotalTests ||
          files.length !== results.length || files.some(f => !results.some(s => s.file === f)) ||
          results.some(s => s.status !== "passed" || s.setupFailed !== false || s.cases.length === 0) ||
          tests.some(t => t.status !== "passed" || !Number.isSafeInteger(t.assertions) || t.assertions < 1))
        throw new Error("Missing, failed, skipped or assertion-free database tests");
      console.log("Verified", tests.length, "tests in", results.length, "files");
    } else {
      throw new Error("No database test report");
    }
  }
}

async function main() {
  const id = docker("run", "-d", "--rm", "--pull=never", "--label", "ipe.qa=01c",
    "--tmpfs", "/var/lib/mysql:rw,size=1g", "-p", isolated ? "127.0.0.1:3337:3306" : "127.0.0.1::3306",
    "-e", "MYSQL_ROOT_PASSWORD", "-e", "MYSQL_DATABASE=" + db, images[engine]);
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Invalid container ID");
  try {
    const binding = docker("port", id, "3306/tcp").match(/^127\.0\.0\.1:(\d+)$/);
    if (!binding || (isolated && binding[1] !== "3337")) throw new Error("Loopback-only port required");
    const url = "mysql://root:" + password + "@127.0.0.1:" + binding[1] + "/" + db;
    let conn;
    for (let attempt = 0; attempt < 90; attempt++) {
      try {
        conn = await mysql.createConnection(url);
        break;
      } catch { await delay(1000); }
    }
    if (!conn) throw new Error("Ephemeral DB did not start");
    try {
      const [[row]] = await conn.query("SELECT DATABASE() AS db, VERSION() AS version");
      const [tables] = await conn.query("SHOW TABLES");
      if (row.db !== db || tables.length || /mariadb/i.test(row.version) !== (engine === "mariadb"))
        throw new Error("Expected empty test schema and requested engine");
      if (isolated) await conn.query("CREATE DATABASE ipe070_r4b_scratch");
      console.log("Verified empty", db, row.version);
    } finally { await conn.end(); }
    if (!isolated) run(url, ["node_modules/tsx/dist/cli.mjs", "scripts/test-db-prepare.ts"]);
    qualify(url);
  } finally {
    docker("stop", "-t", "15", id);
    console.log("Stopped disposable", engine);
  }
}
await main();

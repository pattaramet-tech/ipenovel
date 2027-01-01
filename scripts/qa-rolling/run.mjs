// Docker integration gate for the two supported local rehearsal profiles.
// Only generated fixtures enter the isolated network. No repo, credentials,
// Docker socket or published ports are mounted in the test containers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";

const images = {
  traefik:
    "traefik@sha256:31267173a15b4944e797a76ffd9c419707c8d8b32fe5b610f80cd0cfa05f372d",
  caddy:
    "caddy@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0",
  node: "node@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f",
};
const cmd = (tool, ...args) =>
  execFileSync(tool, args, {
    encoding: "utf8",
    timeout: 180000,
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
const docker = (...args) => cmd("docker", ...args);
const ci = process.env.GITHUB_ACTIONS === "true";
assert(!process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT);
assert(["default", "desktop-linux"].includes(docker("context", "show")));
assert.match(
  docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}"),
  /^(unix|npipe):/
);
assert(!process.env.DATABASE_URL && !process.env.TEST_DATABASE_URL);
const sha = cmd("git", "rev-parse", "HEAD");
if (ci) assert.equal(sha, process.env.QA_HEAD);
const dir = mkdtempSync(join(tmpdir(), "ipe-rolling-"));
const write = (file, src) =>
  writeFileSync(join(dir, file), src, { flag: "wx" });
// Freeze the last pre-withdrawal release. Full history is required in CI.
const baseline = "f47f08a07833cf9cbbae08321d12cb70cdf9f7ab";
write("old.ts", cmd("git", "show", baseline + ":server/_core/shutdown.ts"));
write("candidate.ts", readFileSync("server/_core/shutdown.ts"));
write("profile.mjs", readFileSync("scripts/lib/qaRollingProxy.mjs"));
for (const file of ["backend.mjs", "roll.mjs"])
  write(file, readFileSync(new URL(file, import.meta.url)));
const src = readFileSync("server/_core/healthReadiness.ts", "utf8");
const dbImport = 'import { getDb } from "../db";';
assert(src.includes(dbImport));
buildSync({
  stdin: {
    contents: src.replace(
      dbImport,
      'function getDb(){throw Error("unexpected DB access")}'
    ),
    resolveDir: resolve("server/_core"),
    loader: "ts",
  },
  platform: "node",
  bundle: true,
  format: "esm",
  outfile: join(dir, "health.mjs"),
});
if (ci) for (const image of Object.values(images)) docker("pull", image);

const token = randomUUID();
const limits = [
  "--cpus=1",
  "--memory=320m",
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--tmpfs=/tmp:rw,noexec,size=16m",
  "--label",
  "ipe-rolling=" + token,
];
const results = [];
for (const engine of ["traefik", "caddy"]) {
  const ids = [];
  function start(...args) {
    const id = docker("run", "-d", "--pull=never", ...limits, ...args);
    assert.match(id, /^[0-9a-f]{64}$/);
    ids.unshift(id);
    console.log("lab", id.slice(0, 12));
    return id;
  }
  try {
    const node = start(
      "--init",
      "--network=none",
      "--mount",
      "type=bind,src=" + dir + ",dst=/exp,readonly",
      images.node,
      "node",
      "-e",
      'const keep=setInterval(()=>{},90000);process.on("SIGTERM",()=>clearInterval(keep))'
    );
    const args =
      engine === "traefik"
        ? [
            "--entrypoints.lab.address=127.0.0.1:9000",
            "--entrypoints.traefik.address=127.0.0.1:8080",
            "--providers.http.endpoint=http://127.0.0.1:9200",
            "--providers.http.pollinterval=250ms",
            "--providers.providersThrottleDuration=100ms",
            "--api.insecure=true",
            "--global.checknewversion=false",
            "--global.sendanonymoususage=false",
          ]
        : ["caddy", "run"];
    const proxy = start(
      "--network=container:" + node,
      "--tmpfs=/config:rw,size=12m",
      "--tmpfs=/data:rw,size=12m",
      images[engine],
      ...args
    );
    const version = docker("exec", proxy, engine, "version").split("\n")[0];
    const output = docker(
      "exec",
      "-e",
      "IPE_QA_NET=isolated",
      node,
      "node",
      "/exp/roll.mjs",
      engine
    );
    const reports = output
      .split("\n")
      .filter(line => line.startsWith("REPORT "));
    assert.equal(reports.length, 1);
    const { engine: actual, report } = JSON.parse(reports[0].slice(7));
    assert.equal(engine, actual);
    assert.equal(report.length, 3);
    for (const [i, row] of report.entries()) {
      assert.equal(row.run, i + 1);
      assert.equal(row.lag, [0, 2400, 1200][i]);
      assert.equal(row.oldTx, i === 1 ? "commit" : "rollback");
      assert.equal(row.newTx, i === 1 ? "rollback" : "commit");
      assert(row.postRemoval >= 15);
      assert.deepEqual(
        row.slow.map(x => x.lag),
        i === 0 ? [1200, 2400] : []
      );
      for (const { lag, ...counts } of [row.counts, ...row.slow]) {
        assert.deepEqual(Object.keys(counts).sort(), ["candidate", "old"]);
        for (const n of Object.values(counts))
          assert(Number.isSafeInteger(n) && n > 0);
      }
    }
    results.push({ engine, version, report });
    console.log(engine, JSON.stringify(report));
  } finally {
    const failures = [];
    for (const id of ids) {
      try {
        assert.equal(
          docker(
            "inspect",
            "--format",
            '{{index .Config.Labels "ipe-rolling"}}',
            id
          ),
          token
        );
        docker("stop", "-t", "8", id);
        const info = docker(
          "inspect",
          "--format",
          "{{.State.ExitCode}} {{.State.OOMKilled}}",
          id
        );
        if (ci) docker("rm", "-v", id);
        assert.equal(info, "0 false");
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError(failures, "lab cleanup or exit status");
  }
}
assert.equal(results.length, 2);
const evidence = JSON.stringify({ sha, baseline, images, results }, null, 2);
if (ci)
  writeFileSync(join(process.env.RUNNER_TEMP, "rolling-proxy.json"), evidence, {
    flag: "wx",
  });
console.log("Rolling regression passed", sha);

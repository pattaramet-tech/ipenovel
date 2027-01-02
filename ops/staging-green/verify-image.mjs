// Check a local Green image before connecting it to any DB. No application code runs.
// Usage: node ops/staging-green/verify-image.mjs sha256:<image-id> <expected-git-sha>
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const [image, revision] = process.argv.slice(2);
assert.match(image ?? "", /^sha256:[0-9a-f]{64}$/);
assert.match(revision ?? "", /^[a-f0-9]{40}$/);
const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8", timeout: 30000 }).trim();
const endpoint = docker(
  "context",
  "inspect",
  "--format",
  "{{.Endpoints.docker.Host}}"
);
assert(
  !process.env.DOCKER_HOST && /^(unix|npipe):/.test(endpoint),
  "Local Docker only"
);
const inspect = key => docker("image", "inspect", "--format", key, image);
assert.equal(inspect("{{.Id}}"), image);
assert.equal(
  inspect('{{index .Config.Labels "org.opencontainers.image.revision"}}'),
  revision
);
assert.equal(inspect("{{.Config.WorkingDir}}"), "/app");
assert.equal(inspect("{{len .Config.Volumes}}"), "0");
assert.deepEqual(JSON.parse(inspect("{{json .Config.Entrypoint}}")), [
  "node",
  "--import",
  "/app/ops/staging-green/preflight.mjs",
]);
assert.deepEqual(JSON.parse(inspect("{{json .Config.Cmd}}")), [
  "dist/index.js",
]);
const options = [
  "run",
  "--pull=never",
  "--rm",
  "--network=none",
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--pids-limit=64",
  "--memory=256m",
  "--label=ipe.green.verify=" + image.slice(7, 19),
];
const check = String.raw`
 import {SourceTextModule} from "node:vm"
 import {existsSync,readFileSync} from "node:fs"
 import {createHash} from "node:crypto"
 import assert from "node:assert/strict"
 const read=f=>readFileSync(f,"utf8")
 assert.equal(process.versions.node.split(".")[0],"24")
 for (const p of [".git",".env","server","client","node_modules/vite"])assert(!existsSync(p),p)
 for (const p of ["dist/public/index.html","drizzle/meta/_journal.json","scripts/lib/databaseIdentity.mjs"])assert(existsSync(p),p)
 const guard="ops/staging-green/preflight.mjs"
 let total=0
 for(const p of ["dist/index.js","dist/migrate.mjs",guard]){
  const m=new SourceTextModule(read(p))
  for(const spec of new Set(m.dependencySpecifiers)){
   const url=spec.startsWith(".")?new URL(spec,"file:///app/"+p):new URL(import.meta.resolve(spec))
   assert(url.protocol==="node:"||(url.protocol==="file:"&&existsSync(url)),"Missing static import "+spec)
   total++
  }
 }
 console.log(JSON.stringify({revision:read("green.revision"),total,guard:createHash("sha256").update(readFileSync(guard)).digest("hex")}))
`;
const info = JSON.parse(
  docker(
    ...options,
    "--entrypoint",
    "node",
    image,
    "--experimental-vm-modules",
    "--input-type=module",
    "-e",
    check
  )
);
assert.equal(info.revision, revision);
assert(info.total > 0);
assert.equal(
  info.guard,
  createHash("sha256")
    .update(readFileSync(new URL("./preflight.mjs", import.meta.url)))
    .digest("hex")
);
// Deliberately supply no database, credentials, proof or storage. Even the
// valid staging runtime must stop at mounts before the application starts.
const switches = [
  "ENABLED",
  "SYNC_ENABLED",
  "MATCHDAY_ENABLED",
  "SETTLE_ENABLED",
  "POINTS_ENABLED",
  "COUPONS_ENABLED",
  "SHADOW",
].map(key => "SPORTS_AUTO_" + key);
const disabled = {
  DEPLOYMENT_ENVIRONMENT: "production-staging",
  SPORTS_SIM_STAGING: "1",
  SPORTS_SIM_LOCAL: "0",
  SPORTS_AUTO_STOP: "1",
  STAGING_PROXY_WITHDRAWAL_ENABLED: "0",
  ...Object.fromEntries(switches.map(key => [key, "0"])),
};
function blocked(env, phase) {
  const flags = Object.entries(env).flatMap(([k, v]) => ["--env", k + "=" + v]);
  const denied = spawnSync("docker", [...options, ...flags, image], {
    timeout: 20000,
    encoding: "utf8",
  });
  assert.equal(denied.status, 78, "Expected a blocked boot at " + phase);
  assert(denied.stderr.split(/\r?\n/).includes("[green-preflight] HOLD " + phase));
  assert(!/\[startup\]|\[green-preflight\] PASS/.test(denied.stdout + denied.stderr));
}
blocked({}, "runtime");
blocked(disabled, "mounts");
blocked({ ...disabled, SPORTS_AUTO_STOP: "0" }, "runtime");
for (const key of switches) blocked({ ...disabled, [key]: "1" }, "runtime");
console.log(
  JSON.stringify({
    image,
    revision,
    imports: info.total,
    guard: info.guard,
    missingConfiguration: "blocked",
    missingMounts: "blocked",
    stopReleased: "blocked",
    rejectedSwitches: switches,
  })
);

// Local structure check only. Supply synthetic bindings and render in memory.
// This test must not connect to Docker resources, start services or use a .env.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { devNull } from "node:os";

const file = fileURLToPath(new URL("./compose.yaml", import.meta.url));
function render(omit, audit = false) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(Path|SystemRoot|WINDIR|USERPROFILE|HOME|TEMP|TMP|ProgramFiles|LOCALAPPDATA|APPDATA)$/i.test(
        k
      )
    )
  );
  Object.assign(env, {
    COMPOSE_DISABLE_ENV_FILE: "1",
    GREEN_STAGING_NETWORK: "r29-isolated",
    GREEN_REPOSITORY: "example.invalid/green",
    GREEN_DIGEST: "a".repeat(64),
    GREEN_SHA: "b".repeat(40),
  });
  for (const k of [
    "DATABASE_URL",
    "JWT_SECRET",
    "VITE_APP_ID",
    "FOOTBALL_DATA_TOKEN",
    "SPORTS_SIM_SETTINGS",
    "PRODUCTION_DB_FINGERPRINT",
    "PRODUCTION_STAGING_DB_FINGERPRINT",
  ])
    env[k] = "dummy";
  if (omit) delete env[omit];
  return JSON.parse(
    execFileSync(
      "docker",
      [
        "compose",
        "--env-file",
        devNull,
        "-p",
        "greencheck",
        "-f",
        file,
        ...(audit
          ? [
              "-f",
              fileURLToPath(
                new URL("./compose.nqa-readonly.yaml", import.meta.url)
              ),
            ]
          : []),
        "config",
        "--format",
        "json",
      ],
      {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 15000,
      }
    )
  );
}
test("private, pinned Green and existing volumes only", () => {
  const spec = render(),
    g = spec.services.green;
  assert.deepEqual(Object.keys(spec.services), ["green"]);
  assert.equal(g.image, "example.invalid/green@sha256:" + "a".repeat(64));
  assert.equal(g.working_dir, "/app");
  assert.equal(g.restart, "no");
  assert.equal(g.pull_policy, "never");
  assert.equal(g.read_only, true);
  assert.equal(g.init, true);
  assert.equal(g.ports?.length ?? 0, 0);
  assert.equal(spec.networks.default.external, true);
  assert.equal(spec.networks.default.name, "r29-isolated");
  assert.deepEqual(g.entrypoint, [
    "node",
    "--import",
    "/app/ops/staging-green/preflight.mjs",
  ]);
  assert.deepEqual(g.command, ["dist/index.js"]);
  assert.equal(g.environment.SPORTS_AUTO_STOP, "1");
  assert.equal(g.environment.DEPLOYMENT_ENVIRONMENT, "production-staging");
  for (const [k, v] of Object.entries(g.environment))
    if (k.startsWith("SPORTS_AUTO_") && k !== "SPORTS_AUTO_STOP")
      assert.equal(v, "0");
  assert.equal(g.volumes.length, 3);
  for (const [key, path, ro] of [
    ["sports", "/root/.ipenovel-sport-sim", false],
    ["proof", "/run/ipenovel-sports", true],
    ["review", "/run/ipe-green-review", true],
  ]) {
    const v = g.volumes.find(x => x.target === path);
    assert.equal(v.type, "volume");
    assert.equal(v.source, key);
    assert.equal(!!v.read_only, ro);
    assert.equal(spec.volumes[key].external, true);
  }
  assert.equal(
    spec.volumes.sports.name,
    "kzrhcao7vn7fyzsddxieauxz-sports-sim-staging"
  );
  assert.equal(new Set(Object.values(spec.volumes).map(v => v.name)).size, 3);
  assert.match(g.healthcheck.test.at(-1), /readyz/);
  assert.match(g.healthcheck.test.at(-1), /SOURCE_COMMIT/);
});
for (const key of [
  "GREEN_DIGEST",
  "GREEN_SHA",
  "GREEN_STAGING_NETWORK",
  "DATABASE_URL",
  "SPORTS_SIM_SETTINGS",
]) {
  test("missing " + key + " blocks rendering", () =>
    assert.throws(
      () => render(key),
      err => err.status > 0 && String(err.stderr).includes(key)
    )
  );
}

test("optional NQA review exposes just existing admin runs read-only", () => {
  const base = render();
  const spec = render(undefined, true);
  const g = spec.services.green;
  const v = g.volumes.find(m => m.target === "/data/nqa/admin-runs");
  assert.equal(
    spec.volumes.audit.name,
    "kzrhcao7vn7fyzsddxieauxz-nqa-runtime-staging"
  );
  assert.equal(spec.volumes.audit.external, true);
  assert.equal(v.type, "volume");
  assert.equal(v.source, "audit");
  assert.equal(v.read_only, true);
  assert.equal(v.volume.nocopy, true);
  assert.equal(v.volume.subpath, "admin-runs");
  assert.equal(g.environment.NQA_AUTOLINK_AUDIT_DIR, "/data/nqa");
  assert.equal(g.environment.NQA_ADMIN_WRITEBACK_ENABLED, "false");
  assert.equal(g.environment.NQA_PRIVATE_INFERENCE_BRIDGE_ENABLED, "false");
  // The optional layer must leave all original controls and mounts intact.
  g.volumes = g.volumes.filter(m => m !== v);
  delete spec.volumes.audit;
  delete g.environment.NQA_AUTOLINK_AUDIT_DIR;
  delete g.environment.NQA_ADMIN_WRITEBACK_ENABLED;
  delete g.environment.NQA_PRIVATE_INFERENCE_BRIDGE_ENABLED;
  assert.deepEqual(spec, base);
});

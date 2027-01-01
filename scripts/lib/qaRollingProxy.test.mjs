import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { backendConfig, timeoutMs, intervalMs } from "./qaRollingProxy.mjs";

test("uses strict backend readiness with headroom for DB and worker checks", () => {
  const source = readFileSync(new URL("../../server/_core/healthReadiness.ts", import.meta.url), "utf8");
  const budget = Number(/export const READYZ_PING_TIMEOUT_MS = ([\d_]+);/.exec(source)?.[1].replaceAll("_", ""));
  assert(timeoutMs > budget && intervalMs > timeoutMs);
  const traefik = backendConfig("traefik", [9301, 9302]).http.services.lab.loadBalancer;
  const caddy = backendConfig("caddy", [9301, 9302]).apps.http.servers.lab.routes[0].handle[0];
  assert.deepEqual(traefik.healthCheck, {
    path: "/readyz", status: 200, followRedirects: false,
    interval: intervalMs + "ms", timeout: timeoutMs + "ms",
  });
  assert.deepEqual(caddy.health_checks.active, {
    uri: "/readyz", expect_status: 200, fails: 1, passes: 1,
    interval: intervalMs + "ms", timeout: timeoutMs + "ms",
  });
});

test("retiring the first backend removes only its address on either proxy", () => {
  for (const engine of ["traefik", "caddy"]) {
    for (const ports of [[9301, 9302], [9302], [9301]]) {
      const cfg = backendConfig(engine, ports);
      const targets = engine === "traefik"
        ? cfg.http.services.lab.loadBalancer.servers.map(s => new URL(s.url).host)
        : cfg.apps.http.servers.lab.routes[0].handle[0].upstreams.map(s => s.dial);
      assert.deepEqual(targets, ports.map(p => "127.0.0.1:" + p));
    }
    for (const invalid of [[], [9301, 9301], [443], ["9301"], [9302, 3000]]) {
      assert.throws(() => backendConfig(engine, invalid));
    }
  }
  assert.throws(() => backendConfig("other", [9301]));
});

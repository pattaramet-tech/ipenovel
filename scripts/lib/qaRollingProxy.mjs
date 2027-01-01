// Local rehearsal only. No Docker API, production labels, credentials or remote targets.
// A probe may spend 3 s on DB + worker readiness. Allow time for HTTP overhead.
// This profile requires explicit removal BEFORE SIGTERM. It cannot rely on the
// optional 3 s withdrawal window or a single successful liveness response.
export const intervalMs = 3500;
export const timeoutMs = 3200;

export function backendConfig(engine, ports) {
  if (!Array.isArray(ports) || !ports.length || new Set(ports).size !== ports.length ||
      ports.some(port => ![9301, 9302].includes(port))) throw Error("invalid lab backends");
  const targets = ports.map(port => "127.0.0.1:" + port);
  if (engine === "traefik") {
    return {
      http: {
        routers: { lab: { rule: "PathPrefix(`/`)", service: "lab", entryPoints: ["lab"] } },
        services: { lab: { loadBalancer: {
          servers: targets.map(dial => ({ url: "http://" + dial })),
          healthCheck: {
            path: "/readyz", status: 200, followRedirects: false,
            interval: intervalMs + "ms", timeout: timeoutMs + "ms",
          },
        } } },
      },
    };
  }
  if (engine !== "caddy") throw Error("invalid lab proxy");
  return {
    admin: { listen: "127.0.0.1:2019", config: { persist: false } },
    apps: {
      http: { servers: { lab: {
        listen: ["127.0.0.1:9000"],
        routes: [{ handle: [{
          handler: "reverse_proxy",
          upstreams: targets.map(dial => ({ dial })),
          load_balancing: { selection_policy: { policy: "round_robin" } },
          health_checks: { active: {
            uri: "/readyz", expect_status: 200, fails: 1, passes: 1,
            interval: intervalMs + "ms", timeout: timeoutMs + "ms",
          } },
        }] }],
      } } },
    },
  };
}

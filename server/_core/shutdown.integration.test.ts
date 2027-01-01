import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

for (const mode of ["commit", "rollback", "disconnect"]) {
  for (const withdrawal of [false, true]) {
    const scenario = mode + (withdrawal ? " after withdrawal" : "");
    it("graceful shutdown during SQL " + scenario, () => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(NODE_ENV|SYSTEMROOT|TEMP|TMP|PATH|TEST_DATABASE_URL|TEST_DATABASE_TRANSPORT)$/i.test(key)
      ));
      const child = spawnSync(process.execPath, [
        "--import", "tsx", "server/test-helpers/shutdownProcess.ts", mode,
        ...(withdrawal ? ["withdraw"] : []),
      ], {
        env, encoding: "utf8", timeout: 16000, killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "ignore"],
      });
      expect(child.status).toBe(0);
      // Completion of the probe and pool cleanup may log in either order.
      const lines = child.stdout.trim().split(/\r?\n/);
      for (const marker of [
        "[shutdown] Draining HTTP requests",
        "[shutdown] HTTP and database drained",
        "drain verified " + scenario,
      ]) expect(lines.filter(line => line === marker)).toHaveLength(1);
    });
  }
}

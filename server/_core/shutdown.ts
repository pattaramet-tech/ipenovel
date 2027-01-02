import type { Server } from "node:http";
import type { Socket } from "node:net";
import type { RequestHandler } from "express";

// A client disconnect can close the HTTP socket before its transaction ends.
export class PendingProcedures {
  private count = 0;
  private waiters = new Set<() => void>();

  async run<T>(next: () => Promise<T>): Promise<T> {
    this.count++;
    try {
      return await next();
    } finally {
      if (--this.count === 0) {
        this.waiters.forEach(wake => wake());
        this.waiters.clear();
      }
    }
  }

  async idle() {
    if (this.count) await new Promise<void>(resolve => { this.waiters.add(resolve); });
  }
}

export const pendingProcedures = new PendingProcedures();

export const backgroundWork = new PendingProcedures();

// Print counts only. Resource names from custom async providers may contain
// user data, so never log arbitrary names, arguments or handle contents.
function reportActiveResources() {
  const counts = { timers: 0, sockets: 0, listeners: 0, other: 0 };
  for (const type of process.getActiveResourcesInfo()) {
    if (type === "Timeout" || type === "Immediate") counts.timers++;
    else if (type === "TCPSocketWrap" || type === "TCPWrap") counts.sockets++;
    else if (type === "TCPServerWrap") counts.listeners++;
    else counts.other++;
  }
  console.warn("[shutdown] Active resources after cleanup", counts);
}

export function createShutdown(
  server: Server,
  closePool: () => Promise<void>,
  pending = pendingProcedures,
  stopScheduling: () => void = () => {},
  withdrawFromProxy = false,
) {
  let phase: "serving" | "withdrawing" | "closing" = "serving";
  // HTTP's idle sweep can miss TCP connections that never sent a request.
  // Observe sockets without consuming data or changing normal timeouts.
  const sockets = new Set<Socket>();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  let sweepQueued = false;
  function afterResponse() {
    if (phase !== "closing" || sweepQueued) return;
    sweepQueued = true;
    setImmediate(() => {
      sweepQueued = false;
      server.closeIdleConnections();
    });
  }

  const gate: RequestHandler = (req, res, next) => {
    if (phase === "serving") {
      // Requests admitted before close may become idle after its initial sweep.
      res.once("finish", afterResponse);
      return next();
    }
    res.setHeader("Connection", "close");
    if (phase === "withdrawing") {
      // Keep serving traffic already routed here, without replaying requests.
      if (!/^\/readyz\/?$/i.test(req.path)) return next();
      res.setHeader("Cache-Control", "no-store");
      res.status(503).json({ status: "not_ready" });
      return;
    }
    res.status(503).end();
  };

  function stop() {
    if (phase !== "serving") return;
    phase = "withdrawing";
    const started = performance.now();
    const log = (phase: string) => console.info(`[shutdown] +${Math.round(performance.now() - started)}ms ${phase}`);
    // Bound both phases, preserving the full 15s drain within the 25s
    // staging stop grace period. Set the deadline before touching producers.
    const withdrawalMs = withdrawFromProxy ? 3_000 : 0;
    const deadline = setTimeout(() => {
      console.error("[shutdown] Drain deadline exceeded; verify pending operations");
      process.exit(1);
    }, withdrawalMs + 15_000);

    // Quiesce producers immediately; the pool stays open through both phases.
    stopScheduling();
    if (withdrawFromProxy) {
      log("Withdrawing from proxy");
      setTimeout(() => close(log, deadline, started), withdrawalMs);
    } else {
      close(log, deadline, started);
    }
  }

  function close(log: (phase: string) => void, deadline: NodeJS.Timeout, started: number) {
    phase = "closing";
    console.info("[shutdown] Draining HTTP requests");
    // Give already accepted connections a turn to deliver their first bytes.
    // Never evict partial headers, uploads, or active responses on this path.
    const unused = setTimeout(() => {
      let retired = 0;
      sockets.forEach(socket => {
        if (!socket.destroyed && socket.bytesRead === 0 && socket.bytesWritten === 0) {
          socket.destroySoon();
          retired++;
        }
      });
      if (retired) log(`Retired unused connections: ${retired}`);
    }, 250);
    unused.unref();
    server.close(async error => {
      clearTimeout(unused);
      try {
        if (error) throw error;
        log("HTTP closed");
        await pending.idle();
        await backgroundWork.idle();
        log("Procedures and workers drained");
        await closePool();
        log("Pool closed");
        console.info("[shutdown] HTTP and database drained");
      } catch {
        console.error("[shutdown] Could not complete shutdown");
        process.exitCode = 1;
      } finally {
        // unref alone would still fire a false drain timeout if another
        // resource kept Node running. Keep a separate, bounded exit guard.
        clearTimeout(deadline);
        setTimeout(reportActiveResources, 1_000).unref();
        setTimeout(() => {
          console.error("[shutdown] Process still active after cleanup");
          process.exit(1);
        }, Math.max(1, 22_000 - (performance.now() - started))).unref();
      }
    });
  }

  function listenForSignals() {
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  }

  return { gate, stop, listenForSignals };
}

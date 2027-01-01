import type { Server } from "node:http";
import type { RequestHandler } from "express";

// A client disconnect can close the HTTP socket before its transaction ends.
export class PendingProcedures {
  private count = 0;
  private wake?: () => void;

  async run<T>(next: () => Promise<T>): Promise<T> {
    this.count++;
    try {
      return await next();
    } finally {
      if (--this.count === 0) this.wake?.();
    }
  }

  async idle() {
    if (this.count) await new Promise<void>(resolve => { this.wake = resolve; });
  }
}

export const pendingProcedures = new PendingProcedures();

export function createShutdown(
  server: Server,
  closePool: () => Promise<void>,
  pending = pendingProcedures,
) {
  let draining = false;
  const gate: RequestHandler = (_req, res, next) => {
    if (!draining) return next();
    res.setHeader("Connection", "close");
    res.status(503).end();
  };

  function stop() {
    if (draining) return;
    draining = true;
    console.info("[shutdown] Draining HTTP requests");
    // Allow the runtime to exit naturally once all handles have closed.
    // The container stop timeout must exceed this deadline.
    const deadline = setTimeout(() => {
      console.error("[shutdown] Drain deadline exceeded; verify pending operations");
      process.exit(1);
    }, 15_000);
    server.close(async error => {
      try {
        if (error) throw error;
        await pending.idle();
        await closePool();
        console.info("[shutdown] HTTP and database drained");
      } catch {
        console.error("[shutdown] Could not complete shutdown");
        process.exitCode = 1;
      } finally {
        deadline.unref();
      }
    });
  }

  function listenForSignals() {
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  }

  return { gate, stop, listenForSignals };
}

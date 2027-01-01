import { setTimeout as delay } from "node:timers/promises";

// Only the initial, read-only SQL probe may be replayed. The caller marks
// the end of SELECTs so a lost COMMIT response is never retried.
const transient = new Set([
  "ER_LOCK_WAIT_TIMEOUT",
  "ER_LOCK_DEADLOCK",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "PROTOCOL_CONNECTION_LOST",
  "ECONNRESET",
  "PROTOCOL_SEQUENCE_TIMEOUT",
]);

function transientCode(error: unknown) {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code) return transient.has(code) ? code : undefined;
    error = error.cause;
  }
}

export async function probeSimulationSource(
  read: (beforeCommit: () => void) => Promise<unknown>,
  signal: AbortSignal,
  pause = (ms: number) => delay(ms, undefined, { signal })
) {
  const waits = [500, 1000, 2000, 4000];
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let committing = false;
    try {
      await read(() => {
        committing = true;
      });
      signal.throwIfAborted();
      return;
    } catch (error) {
      signal.throwIfAborted();
      const code = transientCode(error);
      if (committing || !code || attempt >= waits.length) {
        const reason = committing
          ? "commit-unknown"
          : (code ?? "probe-rejected");
        console.warn(`[sports] Simulation startup stopped (${reason})`);
        throw Error("Simulation unavailable");
      }
      const ms = waits[attempt];
      console.warn(
        `[sports] Simulation startup ${code}, retry ${attempt + 1} in ${ms}ms`
      );
      await pause(ms);
    }
  }
}

function storeBusy(error: unknown) {
  const sqlite = error as { code?: string; errcode?: number } | null;
  return (
    sqlite?.code === "ERR_SQLITE_ERROR" &&
    (sqlite.errcode === 5 || sqlite.errcode === 6)
  );
}

// A retiring worker briefly holds an exclusive lock when it publishes its
// last sample. Never return a cached success or block the HTTP event loop.
export async function probeWorkerState(check: () => boolean) {
  for (const ms of [0, 15, 45]) {
    if (ms) await delay(ms);
    try {
      return check();
    } catch (error) {
      if (!storeBusy(error)) return false;
    }
  }
  return false;
}

// SQLite can be held briefly by the previous container. Retry only the
// idempotent bootstrap, never a poll, timer start, or business write.
export async function openSimulationStore<T>(
  open: () => T,
  signal: AbortSignal
): Promise<T> {
  const waits = [250, 500, 1000, 2000];
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return open();
    } catch (error) {
      if (!storeBusy(error) || attempt >= waits.length) {
        console.warn("[sports] Simulation store unavailable");
        throw Error("Simulation unavailable");
      }
      console.warn(`[sports] Simulation store busy, retry ${attempt + 1}`);
      await delay(waits[attempt], undefined, { signal });
    }
  }
}

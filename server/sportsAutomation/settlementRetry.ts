import { setTimeout as delay } from "node:timers/promises";

// A missing vote reward can take a gap lock that overlaps a different
// league's insert. Queue only the SQL transaction, before taking a pool
// connection. Cross-process conflicts still need the database safeguards.
let tail = Promise.resolve();

function deadlock(error: unknown): boolean {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++) {
    const e = error as Error & {
      code?: string;
      errno?: number;
      sqlState?: string;
      fatal?: boolean;
      cause?: unknown;
    };
    if (e.fatal) return false;
    if (
      e.code !== undefined ||
      e.errno !== undefined ||
      e.sqlState !== undefined
    )
      return (
        e.code === "ER_LOCK_DEADLOCK" &&
        e.errno === 1213 &&
        e.sqlState === "40001"
      );
    error = e.cause;
  }
  return false;
}

export async function runSettlementTransaction<Tx, T>(
  transaction: (body: (tx: Tx) => Promise<T>) => Promise<T>,
  check: (tx: Tx) => Promise<T>,
  guard: () => void
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const prior = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => {
      release = resolve;
    });
    await prior;
    let victim: Error | undefined;
    try {
      guard();
      return await transaction(async tx => {
        guard();
        try {
          return await check(tx);
        } catch (error) {
          if (error instanceof Error && deadlock(error)) victim = error;
          throw error;
        }
      });
    } catch (error) {
      // Drizzle rethrows the callback error after rollback. A failed
      // BEGIN, COMMIT or ROLLBACK must never be replayed.
      if (!victim || error !== victim || attempt >= 3) throw error;
    } finally {
      release();
    }
    const base = 25 * 2 ** attempt;
    await delay(base + Math.floor(Math.random() * base));
  }
}

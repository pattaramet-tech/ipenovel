import { describe, it, expect, vi, afterEach } from "vitest";
import { runSettlementTransaction as run } from "./settlementRetry";

const victim = () =>
  Object.assign(new Error("victim"), {
    code: "ER_LOCK_DEADLOCK",
    errno: 1213,
    sqlState: "40001",
  });
const tx = async (work: (id: number) => Promise<number>) => work(1);
afterEach(() => vi.useRealTimers());

describe("automatic settlement transaction admission", () => {
  it("queues six leagues before opening transactions and releases on failure", async () => {
    let active = 0,
      peak = 0;
    const order: number[] = [];
    const calls = Array.from({ length: 6 }, (_, i) =>
      run(
        async work => {
          peak = Math.max(peak, ++active);
          try {
            return await work(i);
          } finally {
            active--;
          }
        },
        async id => {
          order.push(id as number);
          await Promise.resolve();
          if (id === 1) throw Error("unsafe");
          return id;
        },
        () => {}
      )
    );
    const outcomes = await Promise.allSettled(calls);
    expect(peak).toBe(1);
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
    expect(outcomes.filter(x => x.status === "rejected")).toHaveLength(1);
  });
  it("re-enters with fresh transactions for wrapped deadlocks, at most four attempts", async () => {
    const work = vi.fn(async () => {
      throw new Error("query", { cause: victim() });
    });
    await expect(run(tx, work, () => {})).rejects.toThrow("query");
    expect(work).toHaveBeenCalledTimes(4);
  });
  it.each([
    new Error("timeout"),
    Object.assign(victim(), { errno: 1205 }),
    Object.assign(victim(), { sqlState: "HY000" }),
    Object.assign(victim(), { code: "ER_DUP_ENTRY" }),
    Object.assign(victim(), { fatal: true }),
  ])("does not retry uncertain or non-deadlock errors case %#", async error => {
    const work = vi.fn(async () => {
      throw error;
    });
    await expect(run(tx, work, () => {})).rejects.toBe(error);
    expect(work).toHaveBeenCalledTimes(1);
  });
  it.each(["begin", "commit", "rollback"])(
    "never retries a %s failure",
    async phase => {
      const error = victim();
      const transaction = vi.fn(
        async (work: (id: number) => Promise<number>) => {
          if (phase === "begin") throw error;
          try {
            await work(1);
          } finally {
            throw error;
          }
        }
      );
      await expect(
        run(
          transaction,
          async () => {
            if (phase === "rollback") throw victim();
            return 1;
          },
          () => {}
        )
      ).rejects.toBe(error);
      expect(transaction).toHaveBeenCalledTimes(1);
    }
  );
  it("rechecks emergency stop before retry", async () => {
    let stopped = false;
    const work = vi.fn(async () => {
      stopped = true;
      throw victim();
    });
    await expect(
      run(tx, work, () => {
        if (stopped) throw Error("stopped");
      })
    ).rejects.toThrow("stopped");
    expect(work).toHaveBeenCalledTimes(1);
  });
});

it("serializes retries", async () => {
  let active = 0,
    peak = 0,
    tries = 0;
  const dl = Object.assign(new Error("deadlock"), {
    code: "ER_LOCK_DEADLOCK",
    errno: 1213,
    sqlState: "40001",
  });
  const tx = async <T>(cb: (t: object) => Promise<T>) => {
    active++;
    peak = Math.max(peak, active);
    try {
      return await cb({});
    } finally {
      active--;
    }
  };
  const [a, b] = await Promise.all([
    run(
      tx,
      async () => {
        if (++tries === 1) throw dl;
        return "a";
      },
      () => {}
    ),
    run(
      tx,
      async () => "b",
      () => {}
    ),
  ]);
  expect([a, b]).toEqual(["a", "b"]);
  expect(tries).toBe(2);
  expect(peak).toBe(1);
});

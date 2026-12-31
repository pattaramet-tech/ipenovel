// Disposable SQL only. Separate process, pool and settlement queue per contender.
import { once } from "node:events";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { ensureVerifiedTestDb, closeTestDb } from "./testDb";
import { assertSettlementGate } from "../sportsAutomation/settlementGate";
import type { SettlementConfig } from "../sportsAutomation/settlementWorker";
import type { Fixture } from "../sportsAutomation/footballData";

type Task = { config: Omit<SettlementConfig, "read">; fixture: Fixture };
async function run() {
  const [{ tasks, now, mode }] = (await once(process, "message")) as [
    { tasks: Task[]; now: number; mode: string },
  ];
  for (const task of tasks)
    assertSettlementGate(process.env, task.config.bindings[0].kind);
  const db = await ensureVerifiedTestDb();
  const app = await import("../db");
  app.__setDbForTests(db);
  let clock = now;
  Date.now = () => clock;
  const polls = tasks.map(({ config, fixture }) =>
    app.createSportsSettlementWorker({ ...config, read: async () => [fixture] })
  );
  for (const poll of polls)
    if ((await poll())[0].state !== "observed")
      throw Error("first observation");
  clock += 900000;
  const barrier = async (type: string) => {
    const next = once(process, "message");
    process.send!({ type });
    if ((await next)[0] !== "go") throw Error("missing barrier");
  };
  const transaction = db.transaction.bind(db);
  let attempts = 0,
    victim = 0,
    rollbackAt = 0,
    backoff = 0,
    injected = false;
  const lost = Object.assign(Error("test interruption"), {
    code: "ECONNRESET",
    fatal: true,
  });
  db.transaction = async (body, options) => {
    attempts++;
    if (rollbackAt) backoff = performance.now() - rollbackAt;
    const value = await transaction(async tx => {
      const execute = tx.execute.bind(tx);
      tx.execute = async query => {
        const statement =
          typeof query === "string"
            ? query
            : new MySqlDialect().sqlToQuery(query.getSQL()).sql;
        // Destroy only this verified test transaction's own mysql2 session.
        const disconnect = () => {
          (
            tx as unknown as { session: { client: { destroy(): void } } }
          ).session.client.destroy();
          injected = true;
          throw lost;
        };
        if (mode === "disconnect-before" && /^commit$/i.test(statement))
          disconnect();
        const result = await execute(query);
        if (mode === "disconnect-after" && /^commit$/i.test(statement))
          disconnect();
        if (
          mode === "deadlock" &&
          attempts === 1 &&
          /^SELECT DATABASE/i.test(statement)
        ) {
          const id = tasks[0].config.bindings[0].matchId;
          await execute(
            sql`SELECT id FROM sportsMatches WHERE id=${id} FOR UPDATE`
          );
          await barrier("locked");
          // The worker itself requests the conflicting ballot locks.
        }
        if (
          mode === "stop" &&
          /^INSERT INTO sportsSettlementEvidence/i.test(statement)
        ) {
          process.env.SPORTS_AUTO_STOP = "1";
          injected = true;
        }
        return result;
      };
      const result = await body(tx);
      if (mode === "exit-before") process.exit(71);
      return result;
    }, options).catch(error => {
      const driver = error.cause ?? error;
      if (driver.code === "ER_LOCK_DEADLOCK" && driver.sqlState === "40001") {
        victim = driver.errno;
        rollbackAt = performance.now();
      }
      throw error;
    });
    if (mode === "exit-after") process.exit(72);

    return value;
  };
  await barrier("ready");
  const states: string[] = [];
  try {
    for (const poll of polls) {
      if (states.length) await barrier("shared");
      states.push((await poll())[0].state);
    }
  } catch (e) {
    if (!injected) throw e;
    states.push("interrupted");
  }
  await new Promise<void>((resolve, reject) =>
    process.send!(
      { type: "result", attempts, states, victim, backoff },
      (err: Error | null) => (err ? reject(err) : resolve())
    )
  );
}
run()
  .catch(() => {
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeTestDb();
    process.disconnect();
  });

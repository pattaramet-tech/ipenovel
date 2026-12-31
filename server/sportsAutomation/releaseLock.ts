import { sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/mysql2";
type DB = ReturnType<typeof drizzle>;
type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];

// Lock the singleton for the entire match transaction. Stopping waits for
// transactions that crossed their final check and fences every later one.
export async function lockPermit(tx: Tx, digest: string) {
  const [rows] = await tx.execute(
    sql`SELECT digest, stopped FROM sportsAutomationControl WHERE id=1 FOR UPDATE`
  );
  const [row] = rows as unknown as { digest: string; stopped: number }[];
  if (!row || row.stopped !== 0 || row.digest !== digest)
    throw Error("Sports write not authorized");
}
export async function stopPermit(db: DB, schema: string) {
  await db.transaction(async tx => {
    const [result] = await tx.execute(sql`SELECT DATABASE() AS dbname`);
    if ((result as unknown as { dbname: string }[])[0]?.dbname !== schema)
      throw Error("Wrong stop target");
    await tx.execute(
      sql`UPDATE sportsAutomationControl SET stopped=1 WHERE id=1`
    );
    const [rows] = await tx.execute(
      sql`SELECT stopped FROM sportsAutomationControl WHERE id=1 FOR UPDATE`
    );
    if ((rows as unknown as { stopped: number }[]).some(x => x.stopped !== 1))
      throw Error("Stop not confirmed");
  });
}

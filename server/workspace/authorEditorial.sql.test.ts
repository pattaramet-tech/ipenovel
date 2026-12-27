import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createPool } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { __setDbForTests } from "../db";
import { assertAuthorEditorialWrite } from "./authorEditorialGrant";

const fixture = process.env.IPE070_R4B_TEST_DB_URL;
const accepted = fixture && (() => {
  try {
    const url = new URL(fixture);
    return url.protocol === "mysql:" && url.hostname === "127.0.0.1" &&
      url.port === "3337" && url.pathname === "/ipe070_r4b_scratch";
  } catch {
    return false;
  }
})();
if (fixture && !accepted) throw new Error("REFUSED: unsafe integration database target");

const scope = { actorUserId: 101, workspaceId: 1, workItemId: 2001 };

async function seed(pool: Pool) {
  const drops = [
    "workspaceEditorialWorkItems",
    "workspaceNovels",
    "workspaceMembers",
    "novels",
    "workspaceWorkspaces",
    "users",
  ];
  for (const table of drops) await pool.query(`DROP TABLE IF EXISTS ${table}`);
  const ddl = [
    "CREATE TABLE users (id int PRIMARY KEY, role enum('user','author','admin') NOT NULL, name varchar(255) NULL, openId varchar(64) NOT NULL)",
    "CREATE TABLE workspaceWorkspaces (id int PRIMARY KEY, name varchar(160) NOT NULL, ownerUserId int NOT NULL, status enum('active','suspended','archived') NOT NULL, deletedAt datetime NULL)",
    "CREATE TABLE workspaceMembers (id int PRIMARY KEY, workspaceId int NOT NULL, userId int NOT NULL, role enum('owner','editor','reviewer','viewer') NOT NULL, status enum('active','invited','suspended','removed') NOT NULL)",
    "CREATE TABLE novels (id int PRIMARY KEY, authorUserId int NULL, title varchar(500) NOT NULL)",
    "CREATE TABLE workspaceNovels (id int PRIMARY KEY, workspaceId int NOT NULL, novelId int NOT NULL, status enum('active','paused','unlinked') NOT NULL)",
    "CREATE TABLE workspaceEditorialWorkItems (id int PRIMARY KEY, workspaceNovelId int NOT NULL)",
  ];
  for (const sql of ddl) await pool.query(sql);
  const rows = [
    "INSERT INTO users VALUES (101,'author','A','a'),(102,'author','B','b'),(103,'user','R','r'),(104,'admin','Admin','admin')",
    "INSERT INTO workspaceWorkspaces VALUES (1,'Shared',104,'active',NULL),(2,'Archived',104,'archived',NULL)",
    "INSERT INTO workspaceMembers VALUES (1,1,101,'editor','active'),(2,1,102,'editor','active'),(3,2,101,'owner','active')",
    "INSERT INTO novels VALUES (11,101,'A own'),(12,102,'B private')",
    "INSERT INTO workspaceNovels VALUES (1,1,11,'active'),(2,1,12,'active'),(3,2,11,'active')",
    "INSERT INTO workspaceEditorialWorkItems VALUES (2001,1),(2002,2),(2003,3)",
  ];
  for (const sql of rows) await pool.query(sql);
}

describe("IPE-070R4B author editorial SQL grant", () => {
  it.skipIf(!accepted)("allows only the owning editor and fails closed after revocation or transfer", async () => {
    const client = createPool(fixture!);
    const pool = client.promise();
    const db = drizzle<Record<string, unknown>>(client);
    __setDbForTests(db);
    try {
      await seed(pool);
      await expect(assertAuthorEditorialWrite(db, scope)).resolves.toBeUndefined();
      await expect(assertAuthorEditorialWrite(db, scope)).resolves.toBeUndefined();
      await expect(assertAuthorEditorialWrite(db, { actorUserId: 102, workspaceId: 1, workItemId: 2001 }))
        .rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(assertAuthorEditorialWrite(db, { actorUserId: 101, workspaceId: 1, workItemId: 2002 }))
        .rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(assertAuthorEditorialWrite(db, { actorUserId: 101, workspaceId: 2, workItemId: 2001 }))
        .rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(assertAuthorEditorialWrite(db, { actorUserId: 103, workspaceId: 1, workItemId: 2001 }))
        .rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(assertAuthorEditorialWrite(db, { actorUserId: 104, workspaceId: 1, workItemId: 2001 }))
        .rejects.toMatchObject({ code: "NOT_FOUND" });

      await pool.query("UPDATE workspaceMembers SET role='viewer' WHERE id=1");
      await expect(assertAuthorEditorialWrite(db, scope)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await pool.query("UPDATE workspaceMembers SET role='editor' WHERE id=1");

      await pool.query("UPDATE workspaceMembers SET status='removed' WHERE id=1");
      await expect(assertAuthorEditorialWrite(db, scope)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await pool.query("UPDATE workspaceMembers SET status='active' WHERE id=1");

      await pool.query("UPDATE users SET role='user' WHERE id=101");
      await expect(assertAuthorEditorialWrite(db, scope)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await pool.query("UPDATE users SET role='author' WHERE id=101");

      await pool.query("UPDATE workspaceNovels SET status='paused' WHERE id=1");
      await expect(assertAuthorEditorialWrite(db, scope)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await pool.query("UPDATE workspaceNovels SET status='active' WHERE id=1");

      await pool.query("UPDATE workspaceWorkspaces SET status='archived' WHERE id=1");
      await expect(assertAuthorEditorialWrite(db, scope)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await pool.query("UPDATE workspaceWorkspaces SET status='active' WHERE id=1");

      await pool.query("UPDATE novels SET authorUserId=102 WHERE id=11");
      await expect(assertAuthorEditorialWrite(db, scope)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await pool.query("UPDATE novels SET authorUserId=101 WHERE id=11");
      await expect(assertAuthorEditorialWrite(db, scope, { lock: true })).resolves.toBeUndefined();
    } finally {
      __setDbForTests(null);
      await pool.end();
    }
  }, 60000);

  it.skipIf(!accepted)("a transfer that commits under the novel lock rejects the waiting author write", async () => {
    const client = createPool(fixture!);
    const pool = client.promise();
    const db = drizzle<Record<string, unknown>>(client);
    __setDbForTests(db);
    let holder: PoolConnection | null = null;
    try {
      await seed(pool);
      holder = await pool.getConnection();
      await holder.beginTransaction();
      await holder.query("SELECT id FROM novels WHERE id=11 FOR UPDATE");
      await holder.query("UPDATE novels SET authorUserId=102 WHERE id=11");
      let finished = false;
      const pending = db.transaction(async (tx) => {
        await assertAuthorEditorialWrite(
          tx,
          scope,
          { lock: true },
        );
      }).finally(() => {
        finished = true;
      });
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(finished).toBe(false);
      await holder.commit();
      holder.release();
      holder = null;
      await expect(pending).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      if (holder) {
        await holder.rollback();
        holder.release();
      }
      __setDbForTests(null);
      await pool.end();
    }
  }, 60000);

  it.skipIf(!accepted)("an author write waits on the work item and then locks the user row", async () => {
    const client = createPool(fixture!);
    const pool = client.promise();
    const db = drizzle<Record<string, unknown>>(client);
    __setDbForTests(db);
    let holder: PoolConnection | null = null;
    let pending: Promise<void> | undefined;
    const started = Promise.withResolvers<number>();
    const acquired = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    try {
      await seed(pool);
      holder = await pool.getConnection();
      await holder.beginTransaction();
      await holder.query("SELECT id FROM workspaceEditorialWorkItems WHERE id=2001 FOR UPDATE");
      const [version] = await holder.query("SELECT VERSION() AS engine") as unknown as [Array<{ engine: string }>];
      const maria = /mariadb/i.test(version[0].engine);
      let failure: unknown = null;
      pending = db.transaction(async (tx) => {
        const [rows] = await tx.execute(sql`SELECT CONNECTION_ID() AS waiter`) as unknown as [Array<{ waiter: number }>];
        started.resolve(Number(rows[0].waiter));
        await assertAuthorEditorialWrite(tx, scope, { lock: true });
        acquired.resolve();
        await finish.promise;
      }).catch(error => {
        failure = error;
        started.resolve(0);
        acquired.resolve();
      });
      const waiter = await started.promise;
      expect(waiter).toBeGreaterThan(0);
      expect(waiter).not.toBe(holder.threadId);
      const waits = maria
        ? "SELECT COUNT(*) AS waiting FROM information_schema.INNODB_LOCK_WAITS w " +
          "JOIN information_schema.INNODB_TRX b ON b.trx_id=w.blocking_trx_id " +
          "JOIN information_schema.INNODB_TRX r ON r.trx_id=w.requesting_trx_id " +
          "WHERE b.trx_mysql_thread_id=? AND r.trx_mysql_thread_id=?"
        : "SELECT COUNT(*) AS waiting FROM performance_schema.data_lock_waits w " +
          "JOIN performance_schema.threads b ON b.THREAD_ID=w.BLOCKING_THREAD_ID " +
          "JOIN performance_schema.threads r ON r.THREAD_ID=w.REQUESTING_THREAD_ID " +
          "WHERE b.PROCESSLIST_ID=? AND r.PROCESSLIST_ID=?";
      // Read after the writer has started. Leave a gap between InnoDB
      // metadata snapshots instead of repeatedly querying a cached view.
      const deadline = Date.now() + 5000;
      let waiting = false;
      while (Date.now() < deadline && !failure) {
        await new Promise(resolve => setTimeout(resolve, 150));
        const [rows] = await pool.query(waits, [holder.threadId, waiter]) as unknown as [Array<{ waiting: number }>];
        if (Number(rows[0]?.waiting ?? 0) > 0) {
          waiting = true;
          break;
        }
      }
      expect(failure).toBeNull();
      expect(waiting).toBe(true);
      // The user must still be free while the writer waits for the item.
      const userLock = "SELECT id FROM users WHERE id=101 FOR UPDATE NOWAIT";
      const [users] = await holder.query(userLock);
      expect(users).toEqual([{ id: 101 }]);
      await holder.rollback();
      await acquired.promise;
      expect(failure).toBeNull();
      // Keep the writer's transaction open and prove it now holds the user.
      await holder.beginTransaction();
      await expect(holder.query(userLock)).rejects.toMatchObject({ errno: maria ? 1205 : 3572 });
      await holder.rollback();
      finish.resolve();
      await pending;
      expect(failure).toBeNull();
    } finally {
      finish.resolve();
      if (holder) {
        await holder.rollback();
        holder.release();
      }
      await pending;
      __setDbForTests(null);
      await pool.end();
    }
  }, 60000);
});

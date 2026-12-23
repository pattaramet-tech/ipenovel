import { getTableName, type SQL, type Table } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";

/**
 * A scripted stand-in for a Drizzle MySQL handle / transaction, for unit tests
 * that must exercise real query code without a database.
 *
 * Every SELECT is rendered through Drizzle's own MySQL dialect, so a test sees
 * the exact SQL text and bound parameters the production query would send -
 * `inArray(episodes.id, ids)` really arrives as `id in (?, ?)` with the ids as
 * params - and answers it from a per-table script. Every INSERT / UPDATE /
 * DELETE is recorded instead of executed. Nothing here interprets SQL: a
 * script decides rows from (columns, params, sql), so tests state what the
 * database would hold and assert what was asked of it.
 *
 * Not a database: conditions are not evaluated. Keep scripts honest by
 * branching on the params the query carries.
 */

type Rows = unknown[] | Promise<unknown[]>;
/** Answers one read of a table. `params` are the bound values, in SQL order. */
export interface ScriptContext {
  table: string;
  /** Joined keys of the projected columns, `*` for select(). */
  columns: string;
  /** The rendered WHERE clause, empty when the query has none. */
  sql: string;
  params: unknown[];
  lock: boolean;
}
export type TableScript = (context: ScriptContext) => Rows;

export interface ScriptedWrite {
  kind: "insert" | "update" | "delete";
  table: string;
  values: Record<string, unknown> | undefined;
  sql: string;
  params: unknown[];
}

export interface ScriptedRead {
  table: string;
  columns: string;
  sql: string;
  params: unknown[];
  lock: boolean;
}

export interface ScriptedDb {
  handle: any;
  reads: ScriptedRead[];
  writes: ScriptedWrite[];
  /** Reads and writes, in the order the code issued them. */
  journal: string[];
  /** Forgets every recorded read and write - the start of a new operation on the same database. */
  reset(): void;
}

export interface ScriptedDbOptions {
  tables: Record<string, TableScript | Rows>;
  /** affectedRows an update/delete reports; default 1. */
  affected?: (table: string, kind: "update" | "delete", params: unknown[]) => number;
  /** Lets one read throw a driver-shaped error before any script runs. */
  fail?: (read: { table: string; columns: string }) => unknown | undefined;
  /**
   * Called for every write as it is issued. A test that wants later reads to
   * reflect earlier ones applies the write to whatever its scripts read from.
   */
  onWrite?: (write: ScriptedWrite) => void;
}

const dialect = new MySqlDialect();

function render(condition: unknown): { sql: string; params: unknown[] } {
  if (condition === undefined || condition === null) return { sql: "", params: [] };
  return dialect.sqlToQuery(condition as SQL);
}

export function scriptedDb(options: ScriptedDbOptions): ScriptedDb {
  const state: ScriptedDb = {
    handle: undefined as any,
    reads: [],
    writes: [],
    journal: [],
    reset() {
      state.reads.length = 0;
      state.writes.length = 0;
      state.journal.length = 0;
    },
  };
  let nextInsertId = 1000;

  const rowsFor = (table: string, context: ScriptContext): Rows => {
    const failure = options.fail?.(context);
    if (failure) throw failure;
    const script = options.tables[table];
    if (script === undefined) return [];
    return typeof script === "function" ? (script as TableScript)(context) : script;
  };

  const select = (columns: unknown) => {
    const key = columns ? Object.keys(columns as object).join(",") : "*";
    const builder = (table: any) => {
      const ctx = { columns: key, params: [] as unknown[], sql: "", lock: false };
      const b: any = {
        from: () => b,
        innerJoin: () => b,
        leftJoin: () => b,
        where(condition: unknown) {
          const rendered = render(condition);
          ctx.sql = rendered.sql;
          ctx.params = rendered.params;
          return b;
        },
        orderBy: () => b,
        limit: () => b,
        offset: () => b,
        groupBy: () => b,
        for() {
          ctx.lock = true;
          return b;
        },
        then(resolve: any, reject: any) {
          // run() is async, so a script's throw is a real rejection; passing
          // resolve/reject straight through keeps it one (a thenable that
          // wraps them would settle with undefined instead).
          return run().then(resolve, reject);
        },
      };
      async function run() {
        const name = getTableName(table as Table);
        state.reads.push({ table: name, ...ctx });
        state.journal.push(`select ${name}`);
        return rowsFor(name, { table: name, ...ctx });
      }
      return b;
    };
    return { from: builder };
  };

  const write = (kind: "insert" | "update" | "delete") => {
    const builder = (table: any) => {
      const name = getTableName(table as Table);
      let values: Record<string, unknown> | undefined;
      let rendered = { sql: "", params: [] as unknown[] };
      const b: any = {
        values(input: Record<string, unknown>) {
          values = input;
          return b;
        },
        set(input: Record<string, unknown>) {
          values = input;
          return b;
        },
        where(condition: unknown) {
          rendered = render(condition);
          return b;
        },
        then(resolve: any, reject: any) {
          return run().then(resolve, reject);
        },
      };
      async function run() {
        const write: ScriptedWrite = { kind, table: name, values, sql: rendered.sql, params: rendered.params };
        state.writes.push(write);
        state.journal.push(`${kind} ${name}`);
        options.onWrite?.(write);
        if (kind === "insert") {
          nextInsertId += 1;
          return [{ insertId: nextInsertId, affectedRows: 1 }];
        }
        const affectedRows = options.affected?.(name, kind, rendered.params) ?? 1;
        return [{ insertId: 0, affectedRows }];
      }
      return b;
    };
    return builder;
  };

  state.handle = {
    select,
    insert: write("insert"),
    update: write("update"),
    delete: write("delete"),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(state.handle),
  };
  return state;
}

function getTable(table: any): string {
  // drizzle exposes the name both on the table object and its schema symbol.
  return table?._?.name ?? table?.[Symbol.for("drizzle:Name")] ?? "?";
}

/** The reads of one table, in order. */
export function readsOf(db: ScriptedDb, table: string): ScriptedRead[] {
  return db.reads.filter((read) => read.table === table);
}

/** The writes of one kind/table; empty means the code never wrote there. */
export function writesOf(db: ScriptedDb, kind: ScriptedWrite["kind"], table?: string): ScriptedWrite[] {
  return db.writes.filter((write) => write.kind === kind && (table === undefined || write.table === table));
}

/** [userId, episodeId] rows the real entitlement channels hold. */
export interface EntitlementRows {
  /** purchases - an approved order */
  order?: Array<[number, number]>;
  /** episodePurchases - a wallet purchase */
  wallet?: Array<[number, number]>;
  /** adminGiftEntitlements - an administrator grant */
  gift?: Array<[number, number]>;
  /** orderItems of a still-pending order - what a pay guard also counts */
  liveOrder?: Array<[number, number]>;
}

/**
 * Scripts for the entitlement tables. Every entitlement query binds the
 * reader's id first and the episode ids after it; a row is returned only when
 * BOTH match, exactly as `WHERE userId = ? AND episodeId IN (?)` would.
 */
export function entitlementTables(rows: EntitlementRows = {}): Record<string, TableScript> {
  const tableFor = (channel: keyof EntitlementRows, table: string): TableScript =>
    ({ params }) =>
      (rows[channel] ?? [])
        .filter(([userId, episodeId]) => params[0] === userId && params.includes(episodeId))
        .map(([, episodeId]) => ({ id: 1, episodeId }));
  return {
    purchases: tableFor("order", "purchases"),
    episodePurchases: tableFor("wallet", "episodePurchases"),
    adminGiftEntitlements: tableFor("gift", "adminGiftEntitlements"),
    orderItems: tableFor("liveOrder", "orderItems"),
  };
}

export type MergeLink = { id: number; sourceEpisodeId: number; targetEpisodeId: number };

/**
 * Scripts for "who holds this EPISODE" - the admin's view the merge preview
 * counts. Those queries bind the episode id alone, so a row is returned for
 * every user who holds the given episode through the channel.
 */
export function ownersByEpisodeTables(rows: EntitlementRows = {}): Record<string, TableScript> {
  const tableFor = (channel: keyof EntitlementRows): TableScript =>
    ({ params }) => (rows[channel] ?? []).filter(([, episodeId]) => params.includes(episodeId)).map(([userId]) => ({ userId }));
  return {
    purchases: tableFor("order"),
    episodePurchases: tableFor("wallet"),
    adminGiftEntitlements: tableFor("gift"),
  };
}

/**
 * Scripts for packageMergeRecords holding exactly these ACTIVE links. It
 * answers the shapes the code reads: the link projection
 * (`targetEpisodeId IN (...)`, or `novelId = ?` for a whole novel), the
 * participation projection (source or target among ids), and - through
 * `extra` - any other projection (a record by id, the latest record of a
 * source) for tests that hold a record of their own.
 */
export function mergeRecordTable(links: MergeLink[], extra?: (context: ScriptContext) => Rows): TableScript {
  return (context) => {
    const { columns, sql, params } = context;
    if (columns === "sourceEpisodeId,targetEpisodeId") {
      if (params[0] !== "active") return [];
      if (sql.includes("`novelId` = ?")) return links;
      return links.filter((link) => params.includes(link.targetEpisodeId));
    }
    if (columns === "id,sourceEpisodeId,targetEpisodeId") {
      if (params[0] !== "active") return [];
      return links.filter((link) => params.includes(link.sourceEpisodeId) || params.includes(link.targetEpisodeId));
    }
    return extra ? extra(context) : [];
  };
}

/** A driver-shaped "no such table" error, as mysql2 reports a missing table before its migration ran. */
export function missingTableError(): Error {
  return Object.assign(new Error("Table doesn't exist"), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
}

/** What mysql2 reports when InnoDB refuses a row because another table still references it (a real foreign key). */
export function foreignKeyRefusal(): Error {
  return Object.assign(new Error("Cannot delete or update a parent row: a foreign key constraint fails"), {
    code: "ER_ROW_IS_REFERENCED_2",
    errno: 1451,
  });
}

/** Everything a merge may write: its own record and audit, the snapshot and the transfer rights, and the catalog rows it removes or restores. */
export const MERGE_OWN_TABLES = [
  "packageMergeRecords",
  "packageMergeAuditLogs",
  "packageMergeSourceSnapshots",
  "packageMergeTransferGrants",
  "episodes",
  "packageChapterMappings",
];

export const FINANCIAL_AND_OWNERSHIP_TABLES = [
  "orders",
  "orderItems",
  "payments",
  "purchases",
  "episodePurchases",
  "adminGiftEntitlements",
  "walletAccounts",
  "walletTransactions",
  "authorEarningsLedger",
  "packageUpgrades",
  "packageUpgradeCreditItems",
  "packageChapterMappings",
  "readingProgress",
  "cartItems",
  "carts",
];

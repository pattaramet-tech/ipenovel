// IPE-APP-HEAP-01-R1 - real-database regression test for the pooled connection
// behind the streamed novel read (services/novelEpisodeCatalogService.ts).
//
// novels.episodes holds one pool connection for as long as its cursor runs.
// The candidate built the statement AFTER checking that connection out, so a
// failure before the cursor started kept it; the pool has a fixed size, so
// each one kept is one fewer for every request until the process restarts.
//
// The fake-pool unit tests (novelEpisodeCatalogService.test.ts) pin the order
// of the steps. These run against the real driver and server, where the
// consequences live: a connection returned while its aborted cursor is still
// receiving rows, a connection the server kills mid-cursor, and more readers
// than connections. After each, the pool must be whole again and the next
// read on it must return exactly the rows the database holds - a connection
// handed back in a broken state shows up as a hang, a protocol error or wrong
// rows, never as a call count.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2";
import { drizzle } from "drizzle-orm/mysql2";
import { eq } from "drizzle-orm";
import { getTestDb } from "./test-helpers/testDb";
import { createTestNovel, deleteFixtures } from "./test-helpers/fixtures";
import { buildTestDbConnectionOptions, parseTestDbTransportMode } from "./test-helpers/testDbConnectionOptions";
import { episodes } from "../drizzle/schema";
import { streamNovelEpisodeRows } from "./services/novelEpisodeCatalogService";

/** Small on purpose: a leak is visible after two kept connections, not ten. */
const POOL_SIZE = 2;
/** Enough text that the cursor is still receiving rows long after row ABORT_AT. */
const ROWS = 1500;
const ROW_BYTES = 32 * 1024;
/** The read fails here - with most of the ~48 MB still on its way from the server. */
const ABORT_AT = 6;
/** A read waiting for a connection that never comes fails here, not at the test timeout. */
const READ_TIMEOUT_MS = 15_000;

/** mysql2's own bookkeeping (lib/base/pool.js), read only. */
interface PoolQueue {
  length: number;
  get(index: number): unknown;
}
interface PoolInternals {
  _allConnections: PoolQueue;
  _freeConnections: PoolQueue;
  _connectionQueue: PoolQueue;
}
const poolInternals = (pool: mysql.Pool) => pool as unknown as PoolInternals;
const connectionsOf = (queue: PoolQueue) => Array.from({ length: queue.length }, (_, index) => queue.get(index));

/**
 * The connection count of a pool with nothing out, nothing broken and nobody
 * waiting. Fails with the thing that is wrong in the message.
 */
async function expectPoolWhole(pool: mysql.Pool): Promise<{ open: number; connections: unknown[] }> {
  // mysql2 hands a released connection back synchronously; one the server closed is removed on its 'end' event, a tick later.
  await new Promise((resolve) => setImmediate(resolve));
  const { _allConnections: all, _freeConnections: free, _connectionQueue: queued } = poolInternals(pool);
  expect(queued.length, "requests still waiting for a connection").toBe(0);
  expect(free.length, "connections back in the pool").toBe(all.length);
  expect(all.length, "connections ever open").toBeLessThanOrEqual(POOL_SIZE);
  return { open: all.length, connections: connectionsOf(all) };
}

/** A read that cannot get a connection would wait forever; make that a failure with a message. */
class ReadDidNotSettle extends Error {}
function withTimeout<T>(read: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ReadDidNotSettle(`${what} did not settle within ${READ_TIMEOUT_MS} ms - a connection it needed was never returned`)), READ_TIMEOUT_MS);
  });
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/**
 * Three ways a cursor's connection fails under it mid-result. mysql2 reports
 * only the first on the cursor: a query without a callback is skipped when a
 * FATAL error is raised (lib/base/connection.js, _notifyError) and the error
 * goes to the connection instead - which is where the read has to look.
 * `connectionSurvives` says whether the pool should still hold the connection
 * afterwards.
 */
const CONNECTION_FAILURES: Array<{
  label: string;
  interrupt: (connection: mysql.Connection) => Promise<unknown>;
  connectionSurvives: boolean;
}> = [
  {
    label: "the server interrupts the query but keeps the connection (KILL QUERY)",
    interrupt: (connection) => connectionKiller().promise().query(`KILL QUERY ${connection.threadId}`),
    connectionSurvives: true,
  },
  {
    label: "the server closes the connection (KILL)",
    interrupt: (connection) => connectionKiller().promise().query(`KILL ${connection.threadId}`),
    connectionSurvives: false,
  },
  {
    label: "the socket under the connection is destroyed (a reset)",
    interrupt: (connection) => {
      connection.stream.destroy();
      return Promise.resolve();
    },
    connectionSurvives: false,
  },
];
let killer: mysql.Connection;
function connectionKiller() {
  return killer;
}

describe("IPE-APP-HEAP-01-R1 the streamed novel read returns its pooled connection (integration)", () => {
  const db = getTestDb();
  let pool: mysql.Pool;
  let handle: ReturnType<typeof drizzle>;
  /** Every driver connection the handle handed out, oldest first. */
  let handedOut: mysql.Connection[] = [];
  let novelId = 0;

  beforeAll(async () => {
    const options = buildTestDbConnectionOptions(process.env.TEST_DATABASE_URL, parseTestDbTransportMode(process.env.TEST_DATABASE_TRANSPORT));
    pool = mysql.createPool({ ...options, connectionLimit: POOL_SIZE });
    // The handle the way production builds it (drizzle(url)): $client is a
    // callback-API pool used through .promise(). Recording the driver
    // connections lets a test act on the very one the cursor runs on.
    const trackedClient = {
      promise: () => ({
        getConnection: async () => {
          const pooled = await pool.promise().getConnection();
          handedOut.push(pooled.connection);
          return pooled;
        },
      }),
    };
    handle = drizzle({ client: trackedClient as unknown as mysql.Pool });
    killer = mysql.createConnection(options);

    novelId = (await createTestNovel({ title: "IPE-APP-HEAP-01-R1 cursor connection fixture" })).id;
    for (let first = 0; first < ROWS; first += 50) {
      await db.insert(episodes).values(
        Array.from({ length: Math.min(50, ROWS - first) }, (_, offset) => {
          const number = first + offset + 1;
          return {
            novelId,
            episodeNumber: String(number).padStart(4, "0"),
            title: `cursor row ${number}`,
            saleMode: "chapter" as const,
            isFree: false,
            // Never visible on the storefront: this fixture is only read through the cursor.
            isPublished: false,
            publishedAt: null,
            firstPublishedAt: null,
            price: "0.00",
            content: "x".repeat(ROW_BYTES - 12) + String(number).padStart(12, "0"),
            wordCount: ROW_BYTES,
          };
        })
      );
    }
    // The fixture's ids in cursor order, from the database itself.
    initialIds = await expectedIds();
    expect(initialIds).toHaveLength(ROWS);
  });

  afterAll(async () => {
    await db.delete(episodes).where(eq(episodes.novelId, novelId));
    await deleteFixtures({ novelIds: [novelId] });
    await pool.promise().end();
    await killer.promise().end();
  });

  /** Set in beforeAll: every id of the fixture in cursor order, from the database itself. */
  let initialIds: number[] = [];

  /** Every id of the fixture in cursor order, read through a plain query on the same pool. */
  async function expectedIds(): Promise<number[]> {
    const [rows] = await pool.promise().query<mysql.RowDataPacket[]>("SELECT id FROM episodes WHERE novelId = ? ORDER BY episodeNumber ASC", [novelId]);
    return rows.map((row) => row.id as number);
  }

  const idsOf = (row: typeof episodes.$inferSelect) => row.id;

  it("the fixture streams every row in order when nothing fails", async () => {
    expect(await withTimeout(streamNovelEpisodeRows(novelId, idsOf, handle), "a full read")).toEqual(initialIds);
    expect(await expectPoolWhole(pool)).toMatchObject({ open: 1 });
  });

  it("a failure while the statement is built takes no connection from the real pool", async () => {
    const boom = new Error("query builder failed");
    const realSelect = handle.select;
    handle.select = (() => {
      throw boom;
    }) as typeof realSelect;
    const checkoutCount = handedOut.length;

    try {
      for (let attempt = 0; attempt < 25; attempt += 1) {
        await expect(streamNovelEpisodeRows(novelId, idsOf, handle)).rejects.toBe(boom);
      }
    } finally {
      handle.select = realSelect;
    }

    expect(handedOut.length, "connections handed out").toBe(checkoutCount);
    expect(await expectPoolWhole(pool)).toMatchObject({ open: 1 });
    expect(await withTimeout(streamNovelEpisodeRows(novelId, idsOf, handle), "the read after the builder failures")).toEqual(initialIds);
  });

  it("a reducer that throws while rows are still arriving gives the connection back, and it is readable at once - repeated past the pool size", async () => {
    const boom = new Error("reducer failed");

    for (let attempt = 1; attempt <= 3 * POOL_SIZE; attempt += 1) {
      handedOut = [];
      let seen = 0;
      await expect(
        withTimeout(
          streamNovelEpisodeRows(
            novelId,
            (row) => {
              seen += 1;
              if (seen === ABORT_AT) throw boom;
              return row.id;
            },
            handle
          ),
          `aborted read #${attempt}`
        )
      ).rejects.toBe(boom);
      expect(seen, "rows delivered when the read failed").toBe(ABORT_AT);
      expect(handedOut).toHaveLength(1);

      // Back in the pool with nothing waiting, and still one connection in all.
      expect(await expectPoolWhole(pool)).toMatchObject({ open: 1 });
      // The very next read gets that same connection and sees every row, in order.
      const abortedConnection = handedOut[0];
      expect(await withTimeout(streamNovelEpisodeRows(novelId, idsOf, handle), `the read after abort #${attempt}`)).toEqual(initialIds);
      expect(handedOut.at(-1)).toBe(abortedConnection);
      expect(await expectPoolWhole(pool)).toMatchObject({ open: 1 });
    }
  });

  it.each(CONNECTION_FAILURES)(
    "$label: the read fails at once, the pool is whole again, and the next read is complete",
    async ({ label, interrupt, connectionSurvives }) => {
      handedOut = [];
      const before = await expectPoolWhole(pool);
      let seen = 0;
      let interruptError: unknown = null;

      const startedAt = Date.now();
      const failure: unknown = await withTimeout(
        streamNovelEpisodeRows(
          novelId,
          (row) => {
            seen += 1;
            if (seen === ABORT_AT) {
              // Act on the very driver connection this cursor runs on, while its rows are still arriving.
              void interrupt(handedOut.at(-1)!).catch((error: unknown) => {
                interruptError = error;
              });
            }
            return row.id;
          },
          handle
        ),
        "the read on the failing connection"
      ).then(
        () => null,
        (error: unknown) => error
      );
      const elapsedMs = Date.now() - startedAt;

      expect(interruptError, "the failure could not be injected").toBeNull();
      // The read failed by itself - not by the watchdog - and promptly: no timer or TCP timeout is involved.
      expect(failure, "the read resolved instead of failing").not.toBeNull();
      expect(failure).toBeInstanceOf(Error);
      expect(failure, "the read only ended because the watchdog fired").not.toBeInstanceOf(ReadDidNotSettle);
      expect(elapsedMs, "ms until the read failed").toBeLessThan(5_000);
      // It failed while rows were still on their way - not after the cursor had finished.
      expect(seen).toBeGreaterThanOrEqual(ABORT_AT);
      expect(seen).toBeLessThan(ROWS);

      const failing = handedOut.at(-1)!;
      const after = await expectPoolWhole(pool);
      expect(after.open).toBe(connectionSurvives ? before.open : Math.max(before.open - 1, 0));
      // A connection the server closed or whose socket is gone is not parked in the free list for the next reader.
      expect(after.connections.includes(failing)).toBe(connectionSurvives);

      expect(await withTimeout(streamNovelEpisodeRows(novelId, idsOf, handle), "the read after the failure")).toEqual(initialIds);
      expect(handedOut.at(-1) === failing).toBe(connectionSurvives);
      expect(await expectPoolWhole(pool)).toMatchObject({ open: before.open });
      console.log(`[heap01-r1] ${label}: failed after ${seen} rows in ${elapsedMs} ms (${(failure as Error).message})`);
    }
  );

  it("more concurrent readers than connections: every one completes, and the pool never grows past its size", async () => {
    handedOut = [];
    const reads = Array.from({ length: 3 * POOL_SIZE }, () => withTimeout(streamNovelEpisodeRows(novelId, idsOf, handle), "a concurrent read"));
    expect(await Promise.all(reads)).toEqual(Array.from({ length: 3 * POOL_SIZE }, () => initialIds));
    expect(handedOut.length, "checkouts").toBe(3 * POOL_SIZE);
    expect(new Set(handedOut).size, "distinct connections used").toBe(POOL_SIZE);
    expect(await expectPoolWhole(pool)).toMatchObject({ open: POOL_SIZE });
  });
});

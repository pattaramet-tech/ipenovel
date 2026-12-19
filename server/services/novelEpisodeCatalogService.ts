import { asc, eq } from "drizzle-orm";
import { getDb } from "../db";
import { episodes } from "../../drizzle/schema";
import { episodeRowFromDriverValues } from "./episodeColumns";

/**
 * Storefront table-of-contents data access (IPE-APP-HEAP-01).
 *
 * `novels.episodes` needs each episode's text exactly twice while building the
 * TOC - to know whether the row has any (hasContent) and to project a package's
 * heading lines (projectPackageToc) - and then must not return it. The base
 * commit ran `SELECT * FROM episodes WHERE novelId = ?` through the driver,
 * which buffers a whole result set in the Node heap before the promise
 * settles: every chapter and package of the novel at once, hundreds of MB for
 * one page view of a large novel, on a public route.
 *
 * streamNovelEpisodeRows runs the same statement as a cursor instead. Rows are
 * delivered one at a time straight from the socket, `reduce` sees each full
 * row and returns what to keep, and the row is garbage before the next one
 * arrives. The heap holds at most one episode's text (16 MB is the MEDIUMTEXT
 * ceiling) whatever the novel's size, and the database still reads the novel
 * once - the base commit's single pass, no more.
 */

type EpisodeRow = typeof episodes.$inferSelect;

/**
 * Where a connection comes from. drizzle exposes its mysql2 client as
 * `$client`: in production (drizzle(url)) that is a callback-API pool, so it
 * is used through `.promise()` - the same pool behind the promise API. The
 * cursor runs on one checked-out connection so it never shares one with the
 * request's other queries.
 *
 * Resolving this takes nothing from the pool and cannot fail asynchronously,
 * so it runs before the statement is built (see streamNovelEpisodeRows).
 */
function connectionSourceOf(db: any): { getConnection: () => Promise<any> } {
  const client = db?.$client;
  const promiseClient = typeof client?.promise === "function" ? client.promise() : client;
  if (typeof promiseClient?.getConnection === "function") {
    return { getConnection: () => promiseClient.getConnection() };
  }
  if (typeof promiseClient?.query === "function") {
    // A single connection (no pool): nothing to give back.
    return { getConnection: async () => ({ connection: promiseClient.connection ?? promiseClient, release: () => {} }) };
  }
  throw new Error("streamNovelEpisodeRows: the database handle exposes no mysql2 client ($client)");
}

/** Takes one connection from the pool; what it returns must be released on every path. */
async function checkoutConnection(source: { getConnection: () => Promise<any> }): Promise<{ connection: any; release: () => void }> {
  const pooled = await source.getConnection();
  // Promise-wrapped connections keep the driver's connection in .connection.
  const connection = pooled.connection ?? pooled;
  if (typeof connection?.query !== "function") {
    pooled.release();
    throw new Error("streamNovelEpisodeRows: the checked-out connection cannot run queries");
  }
  return { connection, release: () => pooled.release() };
}

/**
 * Every episode of one novel, in episodeNumber order - the rows and order of
 * getEpisodesByNovelId() - passed through `reduce` ONE ROW AT A TIME and never
 * held together. Only what `reduce` returns is collected.
 *
 * Nothing that can fail runs between taking the pooled connection and the
 * try/finally that returns it. The statement is built first: drizzle's builder
 * can throw like any code, and a connection held by a step that failed before
 * the cursor started would never come back. The pool has a fixed size, so
 * each one kept is one fewer for every other request until the process
 * restarts (IPE-APP-HEAP-01-R1).
 */
export async function streamNovelEpisodeRows<T>(
  novelId: number,
  reduce: (row: EpisodeRow) => T,
  handle?: any
): Promise<T[]> {
  const db = handle ?? (await getDb());
  if (!db) return [];
  const source = connectionSourceOf(db);
  // The base commit's statement, built by drizzle so the column list and its
  // order are the table definition's (episodeRowFromDriverValues relies on it).
  // It stays in this function on purpose: it is the one multi-row read of
  // every column that the static guard allows outside the export loader.
  const { sql, params } = db
    .select()
    .from(episodes)
    .where(eq(episodes.novelId, novelId))
    .orderBy(asc(episodes.episodeNumber))
    .toSQL();
  const { connection, release } = await checkoutConnection(source);

  const reduced: T[] = [];
  try {
    await runCursor(connection, sql, params, reduced, reduce);
  } finally {
    release();
  }
  return reduced;
}

const CONNECTION_CLOSED_UNDER_CURSOR = "streamNovelEpisodeRows: the database connection closed before the cursor finished";

/**
 * Drives the cursor to the end of its result, or ends it as soon as that
 * becomes impossible. Three things can stop it before the last row:
 *
 *   - the driver raises an error on the cursor (the query was interrupted,
 *     the server sent an error packet);
 *   - `reduce` throws on a row;
 *   - the CONNECTION goes away - the server closes it, the socket resets,
 *     the database restarts.
 *
 * The third is not reported on the cursor. mysql2 only hands a fatal error to
 * the running command when that command has a callback
 * (lib/base/connection.js, _notifyError); this query has none - that is what
 * keeps the rows from accumulating - so the error is raised on the connection
 * and the cursor is left waiting for rows that are never coming. The read
 * therefore watches the connection as well (IPE-APP-HEAP-01-R1): without
 * this, every table of contents being streamed when the database restarted
 * would have waited for ever, holding its rows and never answering.
 *
 * The listeners are removed as soon as the read settles, on every path: the
 * connection goes back to the pool and serves other queries, and each must
 * not carry the closures of a read that is over.
 */
function runCursor<T>(connection: any, sql: string, params: unknown[], reduced: T[], reduce: (row: EpisodeRow) => T): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const stream = connection.query({ sql, values: params, rowsAsArray: true }).stream({ highWaterMark: 1 });

    const watched: Array<{ target: any; event: string; handler: () => void }> = [];
    const watch = (target: any, event: string, handler: () => void) => {
      if (typeof target?.on !== "function" || typeof target?.off !== "function") return;
      target.on(event, handler);
      watched.push({ target, event, handler });
    };
    const unwatch = () => {
      for (let index = watched.length - 1; index >= 0; index -= 1) {
        const { target, event, handler } = watched[index];
        target.off(event, handler);
      }
      watched.length = 0;
    };
    const settle = (settleWith: (...args: any[]) => void) => (...args: any[]) => {
      unwatch();
      settleWith(...args);
    };

    const connectionLost = (error?: unknown) => {
      // Destroying twice is harmless: the first call decides what the read rejects with.
      stream.destroy(error instanceof Error ? error : new Error(CONNECTION_CLOSED_UNDER_CURSOR));
    };
    // A connection emits `end` when the server closes it and `error` for every
    // fatal condition; the socket under it closes in each of those and in the
    // ones the connection stays silent about (a reset while it is being shut down).
    watch(connection, "end", connectionLost);
    watch(connection, "error", connectionLost);
    watch(connection.stream, "close", connectionLost);

    stream.on("data", (values: unknown[]) => {
      try {
        reduced.push(reduce(episodeRowFromDriverValues(values)));
      } catch (error) {
        // A throwing reducer must not leave the cursor - and with it the
        // pooled connection - hanging.
        stream.destroy(error);
      }
    });
    stream.on("end", settle(resolve));
    stream.on("error", settle(reject));
  });
}

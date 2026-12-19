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
 * A checked-out driver connection. drizzle exposes its mysql2 client as
 * `$client`: in production (drizzle(url)) that is a callback-API pool, so it
 * is used through `.promise()` - the same pool behind the promise API. The
 * cursor runs on one checked-out connection so it never shares one with the
 * request's other queries.
 */
async function checkoutConnection(db: any): Promise<{ connection: any; release: () => void }> {
  const client = db?.$client;
  const promiseClient = typeof client?.promise === "function" ? client.promise() : client;
  if (typeof promiseClient?.getConnection === "function") {
    const pooled = await promiseClient.getConnection();
    // Promise-wrapped connections keep the driver's connection in .connection.
    const connection = pooled.connection ?? pooled;
    if (typeof connection?.query !== "function") {
      pooled.release();
      throw new Error("streamNovelEpisodeRows: the checked-out connection cannot run queries");
    }
    return { connection, release: () => pooled.release() };
  }
  if (typeof promiseClient?.query === "function") {
    // A single connection (no pool): nothing to give back.
    return { connection: promiseClient.connection ?? promiseClient, release: () => {} };
  }
  throw new Error("streamNovelEpisodeRows: the database handle exposes no mysql2 client ($client)");
}

/**
 * Every episode of one novel, in episodeNumber order - the rows and order of
 * getEpisodesByNovelId() - passed through `reduce` ONE ROW AT A TIME and never
 * held together. Only what `reduce` returns is collected.
 */
export async function streamNovelEpisodeRows<T>(
  novelId: number,
  reduce: (row: EpisodeRow) => T,
  handle?: any
): Promise<T[]> {
  const db = handle ?? (await getDb());
  if (!db) return [];
  const { connection, release } = await checkoutConnection(db);
  // The base commit's statement, built by drizzle so the column list and its
  // order are the table definition's (episodeRowFromDriverValues relies on it).
  const { sql, params } = db
    .select()
    .from(episodes)
    .where(eq(episodes.novelId, novelId))
    .orderBy(asc(episodes.episodeNumber))
    .toSQL();

  const reduced: T[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      const stream = connection.query({ sql, values: params, rowsAsArray: true }).stream({ highWaterMark: 1 });
      stream.on("data", (values: unknown[]) => {
        try {
          reduced.push(reduce(episodeRowFromDriverValues(values)));
        } catch (error) {
          // A throwing reducer must not leave the cursor - and with it the
          // pooled connection - hanging.
          stream.destroy(error);
        }
      });
      stream.on("end", () => resolve());
      stream.on("error", reject);
    });
  } finally {
    release();
  }
  return reduced;
}

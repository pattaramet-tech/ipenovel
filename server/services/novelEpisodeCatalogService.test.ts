import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/mysql2";
import { getTableColumns } from "drizzle-orm";
import { episodes } from "../../drizzle/schema";
import * as db from "../db";
import { omitEpisodeContent } from "./episodeColumns";
import { streamNovelEpisodeRows } from "./novelEpisodeCatalogService";

// A real drizzle handle over a fake mysql2 client: the statement is built by
// drizzle exactly as in production, and only the socket is simulated.
const COLUMN_KEYS = Object.keys(getTableColumns(episodes));

/** Raw driver values for one episode, in table-definition column order. */
function rawRow(overrides: Record<string, unknown> = {}): unknown[] {
  // Timestamps as text, so the decoder's result does not depend on the host time zone.
  const at = "2026-10-01 00:00:00";
  const values: Record<string, unknown> = {
    id: 7,
    novelId: 581,
    episodeNumber: "001",
    title: "ตอนที่ 1",
    description: null,
    isFree: 1, // TINYINT(1) reaches the driver as 0/1
    price: "25.00",
    fileUrl: null,
    fileSize: null,
    fileMimeType: null,
    content: "ข้อความ",
    contentFormat: "plain_text",
    saleMode: "chapter",
    isPublished: 1,
    publishedAt: at,
    firstPublishedAt: null,
    draftProvenance: "untracked",
    wordCount: 8,
    sortOrder: 1,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
  return COLUMN_KEYS.map((key) => values[key]);
}

/** Rows arrive on later ticks, like socket data. */
function cursorOver(rows: unknown[][], failWith?: Error): Readable {
  async function* generate() {
    for (const row of rows) {
      await new Promise((resolve) => setImmediate(resolve));
      yield row;
    }
    if (failWith) throw failWith;
  }
  return Readable.from(generate(), { objectMode: true, highWaterMark: 1 });
}

/**
 * A real drizzle handle over a fake mysql2 pool of ONE connection: like a
 * real pool, the connection is handed out only while it is free. A read that
 * keeps it therefore makes the next read fail to get one - a leak is visible
 * as "still checked out", not just as a call count.
 */
function fakeDatabase(
  rows: unknown[][],
  options: { failWith?: Error; queryThrows?: Error; streamThrows?: Error; cursor?: () => Readable } = {}
) {
  const queried: Array<{ sql: string; values: unknown[]; rowsAsArray?: boolean }> = [];
  /**
   * The pool's ONE driver connection - an EventEmitter carrying its socket on
   * .stream, like mysql2's - handed out again and again, so a read that leaves
   * something on it shows up on the next one.
   */
  const connection = Object.assign(new EventEmitter(), {
    stream: new EventEmitter(),
    query(queryOptions: { sql: string; values: unknown[]; rowsAsArray?: boolean }) {
      queried.push(queryOptions);
      if (options.queryThrows) throw options.queryThrows;
      return {
        stream: () => {
          if (options.streamThrows) throw options.streamThrows;
          // A connection failure happens to ONE cursor; the pool hands out a healthy one next time.
          const failWith = options.failWith;
          options.failWith = undefined;
          return options.cursor ? options.cursor() : cursorOver(rows, failWith);
        },
      };
    },
  });
  const connections = [connection];
  let checkedOut = 0;
  const release = vi.fn(() => {
    checkedOut -= 1;
  });
  const getConnection = vi.fn(async () => {
    if (checkedOut > 0) throw new Error("pool exhausted: its only connection is still checked out");
    checkedOut += 1;
    return { connection, release };
  });
  return {
    handle: drizzle({ client: { getConnection } as any }),
    queried,
    release,
    getConnection,
    connections,
    checkedOut: () => checkedOut,
  };
}

/**
 * A cursor that delivers its rows and then stays open - the server has not
 * sent the end of the result. Only the connection's own events can end it.
 */
function stalledCursor(rows: unknown[][]): Readable {
  const stream = new Readable({ objectMode: true, highWaterMark: 1, read() {} });
  setImmediate(() => {
    for (const row of rows) stream.push(row);
  });
  return stream;
}

/** Resolves once `read` has seen its first row: the point where its listeners are all in place. */
function firstRowOf(read: (row: typeof episodes.$inferSelect) => unknown) {
  let mark!: () => void;
  const seen = new Promise<void>((resolve) => {
    mark = resolve;
  });
  return {
    seen,
    reduce: (row: typeof episodes.$inferSelect) => {
      const kept = read(row);
      mark();
      return kept;
    },
  };
}

/**
 * mysql2's own cursor shape (lib/commands/query.js `stream()`): after the
 * stream is destroyed it still emits `end` once `close` fires, so a read that
 * fails sees the end event AFTER its error.
 */
function mysql2ShapedCursor(rows: unknown[][]) {
  const stream = new Readable({ objectMode: true, highWaterMark: 1, read() {} });
  stream.once("close", () => {
    if (!stream.readableEnded) stream.emit("end");
  });
  setImmediate(() => {
    for (const row of rows) stream.push(row);
    stream.push(null);
  });
  return stream;
}

describe("IPE-APP-HEAP-01 streamed novel episode read", () => {
  afterEach(() => vi.restoreAllMocks());

  it("runs the base-commit statement and hands the reducer one driver-mapped row at a time", async () => {
    const { handle, queried, release, getConnection } = fakeDatabase([
      rawRow(),
      rawRow({ id: 8, episodeNumber: "002", content: null, isFree: 0, isPublished: 0, firstPublishedAt: null }),
    ]);
    const seen: Array<{ id: number; isFree: boolean; isPublished: boolean; content: string | null; fileSize: null; price: string; publishedAt: unknown }> = [];

    const kept = await streamNovelEpisodeRows(
      581,
      (row) => {
        seen.push({ id: row.id, isFree: row.isFree, isPublished: row.isPublished, content: row.content, fileSize: row.fileSize, price: row.price, publishedAt: row.publishedAt });
        return omitEpisodeContent(row);
      },
      handle
    );

    // The exact statement getEpisodesByNovelId() ran - just not buffered.
    expect(getConnection).toHaveBeenCalledTimes(1);
    expect(queried).toHaveLength(1);
    expect(queried[0].sql).toMatch(/^select `id`, `novelId`, `episodeNumber`, `title`, `description`, `isFree`, `price`, `fileUrl`, `fileSize`, `fileMimeType`, `content`, /);
    expect(queried[0].sql).toContain("where `episodes`.`novelId` = ?");
    expect(queried[0].sql).toMatch(/order by `episodes`.`episodeNumber` asc$/);
    expect(queried[0].values).toEqual([581]);
    expect(queried[0].rowsAsArray).toBe(true);

    // Column order is the table definition's, and each value went through its
    // column's decoder: 0/1 became booleans, nulls stayed null, dates are dates.
    expect(seen).toEqual([
      { id: 7, isFree: true, isPublished: true, content: "ข้อความ", fileSize: null, price: "25.00", publishedAt: new Date("2026-10-01T00:00:00.000Z") },
      { id: 8, isFree: false, isPublished: false, content: null, fileSize: null, price: "25.00", publishedAt: new Date("2026-10-01T00:00:00.000Z") },
    ]);
    expect(seen[0].publishedAt instanceof Date).toBe(true);

    // Only what the reducer returned is collected, and the connection is released exactly once.
    expect(kept).toHaveLength(2);
    expect(Object.keys(kept[0])).toEqual(COLUMN_KEYS.filter((key) => key !== "content"));
    expect(kept[1]).not.toHaveProperty("content");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("omitting content keeps every other column, same keys, same order", () => {
    const { handle } = fakeDatabase([]);
    expect(handle).toBeDefined();
    const full = { id: 1, title: "t", content: "x", updatedAt: new Date() };
    expect(omitEpisodeContent(full)).toEqual({ id: 1, title: "t", updatedAt: full.updatedAt });
    expect(Object.keys(omitEpisodeContent(full))).toEqual(["id", "title", "updatedAt"]);
  });

  it("uses a callback-API pool through .promise(), the client drizzle(url) hands out in production", async () => {
    const release = vi.fn();
    const query = vi.fn(() => ({ stream: () => cursorOver([rawRow(), rawRow({ id: 8 })]) }));
    const getConnection = vi.fn(async () => ({ connection: { query }, release }));
    // drizzle({ client }) records the ORIGINAL client on $client; for drizzle(url) that is a callback pool.
    const handle = drizzle({ client: { promise: () => ({ getConnection }), query: vi.fn() } as any });

    const ids = await streamNovelEpisodeRows(581, (row) => row.id, handle);

    expect(handle.$client).toBeTypeOf("object");
    expect(ids).toEqual([7, 8]);
    expect(getConnection).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("a novel without episodes resolves to an empty list and still releases the connection", async () => {
    const { handle, release, queried } = fakeDatabase([]);
    const reduce = vi.fn((row: typeof episodes.$inferSelect) => row.id);
    expect(await streamNovelEpisodeRows(999, reduce, handle)).toEqual([]);
    expect(reduce).not.toHaveBeenCalled();
    expect(queried[0].values).toEqual([999]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("a throwing reducer rejects and still releases the connection", async () => {
    const boom = new Error("reducer failed");
    const { handle, release } = fakeDatabase([rawRow(), rawRow({ id: 8 })]);
    let reduced = 0;

    await expect(
      streamNovelEpisodeRows(
        581,
        (row) => {
          reduced += 1;
          if (row.id === 8) throw boom;
          return row.id;
        },
        handle
      )
    ).rejects.toBe(boom);

    expect(reduced).toBe(2);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("a failed cursor rejects and still releases the connection", async () => {
    const lost = new Error("Connection lost: The server closed the connection.");
    const { handle, release } = fakeDatabase([rawRow()], { failWith: lost });

    await expect(streamNovelEpisodeRows(581, (row) => row.id, handle)).rejects.toBe(lost);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("returns nothing without a database, and refuses a handle that has no mysql2 client", async () => {
    vi.spyOn(db, "getDb").mockResolvedValue(null as any);
    const reduce = vi.fn((row: typeof episodes.$inferSelect) => row.id);
    expect(await streamNovelEpisodeRows(581, reduce)).toEqual([]);
    expect(reduce).not.toHaveBeenCalled();

    await expect(streamNovelEpisodeRows(581, reduce, {} as any)).rejects.toThrow(/no mysql2 client/);
  });
});

// IPE-APP-HEAP-01-R1: the pool behind the cursor is shared by every request
// and has a fixed size, so a connection any failure path keeps is one fewer
// for everyone until the process restarts. The candidate built the statement
// AFTER checking the connection out, so a builder that threw kept one.
describe("IPE-APP-HEAP-01-R1 the pooled connection is returned on every path", () => {
  afterEach(() => vi.restoreAllMocks());

  it("builds the statement before taking a connection: a builder that throws never checks one out", async () => {
    const boom = new Error("query builder failed");
    const { handle, getConnection, release } = fakeDatabase([rawRow()]);
    const realSelect = handle.select;
    handle.select = (() => {
      throw boom;
    }) as typeof handle.select;
    const reduce = vi.fn((row: typeof episodes.$inferSelect) => row.id);

    await expect(streamNovelEpisodeRows(581, reduce, handle)).rejects.toBe(boom);

    expect(getConnection).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(reduce).not.toHaveBeenCalled();

    // Nothing was held back: the pool's only connection is still there for the next read.
    handle.select = realSelect;
    expect(await streamNovelEpisodeRows(581, reduce, handle)).toEqual([7]);
  });

  it("the same when the statement fails later, while it is being serialised", async () => {
    const boom = new Error("toSQL failed");
    const { handle, getConnection } = fakeDatabase([rawRow()]);
    handle.select = (() => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            toSQL: () => {
              throw boom;
            },
          }),
        }),
      }),
    })) as unknown as typeof handle.select;

    await expect(streamNovelEpisodeRows(581, (row) => row.id, handle)).rejects.toBe(boom);
    expect(getConnection).not.toHaveBeenCalled();
  });

  it("a failure while building the statement, repeated past the pool size, keeps no connection", async () => {
    const { handle, getConnection } = fakeDatabase([]);
    handle.select = (() => {
      throw new Error("builder down");
    }) as typeof handle.select;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await expect(streamNovelEpisodeRows(581, (row) => row.id, handle)).rejects.toThrow("builder down");
    }
    expect(getConnection).not.toHaveBeenCalled();
  });

  it("a cursor that cannot start - query() or stream() throws - gives the connection back", async () => {
    const queryBoom = new Error("cannot enqueue Query after fatal error");
    const failedQuery = fakeDatabase([], { queryThrows: queryBoom });
    await expect(streamNovelEpisodeRows(581, (row) => row.id, failedQuery.handle)).rejects.toBe(queryBoom);
    expect(failedQuery.release).toHaveBeenCalledTimes(1);
    expect(failedQuery.checkedOut()).toBe(0);

    const streamBoom = new Error("stream() failed");
    const failedStream = fakeDatabase([], { streamThrows: streamBoom });
    await expect(streamNovelEpisodeRows(581, (row) => row.id, failedStream.handle)).rejects.toBe(streamBoom);
    expect(failedStream.release).toHaveBeenCalledTimes(1);
    expect(failedStream.checkedOut()).toBe(0);
  });

  it.each([
    ["a throwing reducer", undefined, true],
    ["a failed cursor", new Error("Connection lost: The server closed the connection."), false],
  ] as const)("after %s the connection is back, and the next read gets it and reads every row", async (_label, failWith, reducerThrows) => {
    const boom = new Error("reducer failed");
    const { handle, release, getConnection, queried, checkedOut } = fakeDatabase([rawRow(), rawRow({ id: 8 }), rawRow({ id: 9 })], {
      failWith: failWith as Error | undefined,
    });
    let seen = 0;
    const failing = (row: typeof episodes.$inferSelect) => {
      seen += 1;
      if (reducerThrows && row.id === 8) throw boom;
      return row.id;
    };

    const expected = reducerThrows ? boom : failWith;
    await expect(streamNovelEpisodeRows(581, failing, handle)).rejects.toBe(expected);

    expect(seen).toBeGreaterThanOrEqual(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(checkedOut()).toBe(0);

    // Same pool, same single connection: nothing is queued behind the failed read.
    expect(await streamNovelEpisodeRows(581, (row: typeof episodes.$inferSelect) => row.id, handle)).toEqual([7, 8, 9]);
    expect(getConnection).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
    expect(queried.map((query) => query.values)).toEqual([[581], [581]]);
  });

  it("mysql2's end-after-close: the error settles the read and the late end event does nothing", async () => {
    const boom = new Error("reducer failed on the last row");
    const { handle, release } = fakeDatabase([rawRow(), rawRow({ id: 8 })], { cursor: () => mysql2ShapedCursor([rawRow(), rawRow({ id: 8 })]) });

    const settled: Array<"rejected" | "resolved"> = [];
    const read = streamNovelEpisodeRows(
      581,
      (row) => {
        if (row.id === 8) throw boom;
        return row.id;
      },
      handle
    ).then(
      () => settled.push("resolved"),
      () => settled.push("rejected")
    );
    await read;
    // Let the close -> end sequence run to completion before counting.
    await new Promise((resolve) => setImmediate(resolve));

    expect(settled).toEqual(["rejected"]);
    expect(release).toHaveBeenCalledTimes(1);
    await expect(streamNovelEpisodeRows(581, (row) => row.id, handle)).resolves.toEqual([7, 8]);
  });
});

// IPE-APP-HEAP-01-R1: mysql2 does not report a fatal connection error to a
// query that has no callback (lib/base/connection.js, _notifyError) - and this
// cursor is one, which is what keeps its rows from accumulating. The error is
// raised on the connection instead, so the cursor has to watch that too or it
// waits for rows that are never coming. Reproduced on MariaDB 11.4.10 with
// KILL <connection> mid-cursor: the cursor went silent for good (see
// novelEpisodeStreamConnectionSafety.integration.test.ts).
describe("IPE-APP-HEAP-01-R1 a connection that goes away under the cursor ends the read", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["emits `end` - the server closed it", (connection: EventEmitter, error: Error) => connection.emit("end", undefined as never) || error, "the database connection closed before the cursor finished"],
    ["emits `error` - the driver's fatal error", (connection: EventEmitter, error: Error) => connection.emit("error", error), "Connection lost: The server closed the connection."],
    ["has its socket closed - nothing else is reported", (connection: EventEmitter & { stream: EventEmitter }) => connection.stream.emit("close"), "the database connection closed before the cursor finished"],
  ] as const)("rejects when the connection %s, and returns it", async (_signal, happen, message) => {
    const driverError = new Error("Connection lost: The server closed the connection.");
    const { handle, release, connections, checkedOut } = fakeDatabase([rawRow()], { cursor: () => stalledCursor([rawRow()]) });
    const first = firstRowOf((row: typeof episodes.$inferSelect) => row.id);

    const read = streamNovelEpisodeRows(581, first.reduce, handle);
    await first.seen;
    happen(connections[0], driverError);

    await expect(read).rejects.toThrow(message);
    expect(release).toHaveBeenCalledTimes(1);
    expect(checkedOut()).toBe(0);
  });

  it.each(["end", "error"] as const)("a stalled read is ended by the connection's %s event within the same tick, not by a timeout", async (event) => {
    const { handle, connections } = fakeDatabase([rawRow()], { cursor: () => stalledCursor([rawRow()]) });
    const first = firstRowOf((row: typeof episodes.$inferSelect) => row.id);
    const read = streamNovelEpisodeRows(581, first.reduce, handle);
    await first.seen;

    connections[0].emit(event, event === "error" ? new Error("EPIPE") : undefined);
    // Settled by the time the next macrotask runs - no timer is involved.
    const outcome = await Promise.race([
      read.then(
        () => "resolved",
        () => "rejected"
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("still pending"), 50)),
    ]);
    expect(outcome).toBe("rejected");
  });

  it("leaves no listener on the connection or its socket once the read is over", async () => {
    const { handle, connections } = fakeDatabase([rawRow(), rawRow({ id: 8 })]);
    for (let read = 0; read < 25; read += 1) {
      expect(await streamNovelEpisodeRows(581, (row: typeof episodes.$inferSelect) => row.id, handle)).toEqual([7, 8]);
      // A tick later the cursor's own close -> end sequence has run as well.
      await new Promise((resolve) => setImmediate(resolve));
      expect(connections).toHaveLength(1);
      expect(connections[0].eventNames()).toEqual([]);
      expect(connections[0].stream.eventNames()).toEqual([]);
    }
  });

  it("the listeners come off a failed read as well", async () => {
    const boom = new Error("reducer failed");
    const { handle, connections } = fakeDatabase([rawRow(), rawRow({ id: 8 })], { cursor: () => stalledCursor([rawRow(), rawRow({ id: 8 })]) });
    const read = streamNovelEpisodeRows(
      581,
      (row) => {
        if (row.id === 8) throw boom;
        return row.id;
      },
      handle
    );
    await expect(read).rejects.toBe(boom);
    expect(connections[0].eventNames()).toEqual([]);
    expect(connections[0].stream.eventNames()).toEqual([]);
  });
});

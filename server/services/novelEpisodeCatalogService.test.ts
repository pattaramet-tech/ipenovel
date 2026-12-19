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

function fakeDatabase(rows: unknown[][], options: { failWith?: Error } = {}) {
  const queried: Array<{ sql: string; values: unknown[]; rowsAsArray?: boolean }> = [];
  const release = vi.fn();
  const getConnection = vi.fn(async () => ({
    connection: {
      query(queryOptions: { sql: string; values: unknown[]; rowsAsArray?: boolean }) {
        queried.push(queryOptions);
        return { stream: () => cursorOver(rows, options.failWith) };
      },
    },
    release,
  }));
  return { handle: drizzle({ client: { getConnection } as any }), queried, release, getConnection };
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

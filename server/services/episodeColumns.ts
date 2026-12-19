import { getTableColumns } from "drizzle-orm";
import { episodes } from "../../drizzle/schema";

/**
 * Every `episodes` column EXCEPT the MEDIUMTEXT `content` (IPE-APP-HEAP-01).
 *
 * `content` is the bulk of the database - about 7 GB of a 7.6 GB schema, up
 * to 16 MB in one package row - and most readers of `episodes` only need the
 * row's identity, number, sale mode or file reference. A bare
 * `db.select().from(episodes)` still transfers and materialises every row's
 * content in the Node heap before a caller can throw it away, so a reader
 * that does not need the text selects these columns instead. Same names, same
 * types, same order, one column short.
 *
 * Callers that DO need the text (the reader, the editor, exports, splits)
 * keep selecting `episodes.content` explicitly, one row or one bounded batch
 * at a time - see docs/IPE-APP-HEAP-01.md.
 */
const { content: _content, ...episodeMetadataColumns } = getTableColumns(episodes);
export const EPISODE_METADATA_COLUMNS = episodeMetadataColumns;

/** An `episodes` row as selected through EPISODE_METADATA_COLUMNS. */
export type EpisodeMetadataRow = Omit<typeof episodes.$inferSelect, "content">;

type EpisodeRow = typeof episodes.$inferSelect;

/** [object key, column] in table-definition order - the order `select().from(episodes)` lists them. */
const EPISODE_COLUMN_ENTRIES = Object.entries(getTableColumns(episodes));

/**
 * Maps one raw driver row (an array, because the query ran with rowsAsArray)
 * to the object drizzle returns for the same statement: each value goes
 * through its column's own decoder (booleans from 0/1, decimals as strings,
 * timestamps as dates), nulls stay null, keys keep the definition order.
 */
export function episodeRowFromDriverValues(values: readonly unknown[]): EpisodeRow {
  const row: Record<string, unknown> = {};
  EPISODE_COLUMN_ENTRIES.forEach(([key, column], index) => {
    const value = values[index];
    row[key] = value === null || value === undefined ? null : column.mapFromDriverValue(value);
  });
  return row as EpisodeRow;
}

/** The row without `content`: every other column, same keys, same order. */
export function omitEpisodeContent<T extends { content?: unknown }>(row: T): Omit<T, "content"> {
  const { content: _dropped, ...rest } = row;
  return rest;
}

// IPE-APP-HEAP-01 - static guard against unbounded `episodes.content` loads.
//
// `episodes.content` is ~7 GB of the production database (MEDIUMTEXT, up to
// 16 MB per row). mysql2 materialises a whole result set in the Node heap
// before the promise settles, so a bare `select().from(episodes)` over more
// than one row - the whole table, a whole novel - exhausts any default V8
// heap. This module is the single detector used by both the unit test
// (server/episodeContentLoading.static.test.ts) and the CLI evidence run
// (scripts/heap-oom/episode-content-guard.mjs), so the negative control
// against the base commit and the regression test cannot drift apart.
//
// Rules (non-test server/** sources only):
//   STAR_SELECT        `select().from(episodes)` (all columns) is allowed
//                      only in STAR_SELECT_FILES, and only as a single-row
//                      read: the statement must end in `.limit(1)`. The only
//                      exceptions are the two definitions in MULTI_ROW_READS -
//                      one loader that exists for the export path and is
//                      policed at its call sites by NOVEL_WIDE_LOADER, and one
//                      cursor that hands the caller a single row at a time.
//   RAW_CONTENT        a projection that selects `episodes.content` itself is
//                      allowed only in RAW_CONTENT_FILES, and the statement
//                      must be bounded by `.limit(` or `inArray(`.
//   NOVEL_WIDE_LOADER  getEpisodesByNovelId() (every row of a novel, content
//                      included) may be called only from NOVEL_WIDE_LOADER_FILES.
//   REMOVED            getAllEpisodes()/getEpisodesForAuthor() (whole table /
//                      an author's whole catalog, content included) must stay
//                      deleted.
// Mentions inside comments never count.

export const STAR_SELECT_FILES = new Map([
  ["server/db.ts", "getEpisodeById - one row by primary key; the reader, editor and exports need the text"],
  ["server/services/readerService.ts", "getReaderEpisode - one row by primary key"],
  ["server/services/episodePurchaseService.ts", "purchase pre-check - one row by primary key (financial path, deliberately untouched)"],
  ["server/services/packageChapterSplit.service.ts", "loadPackage - one package row by primary key, locked"],
  ["server/plugin/store.ts", "lockPluginCatalogEpisode - one row by primary key, FOR UPDATE"],
  ["server/routes/downloadRoute.ts", "existence/publication check - one row by primary key"],
  ["server/workspace/editorialApproval.service.ts", "per-stage episode reads - one row by primary key each"],
  ["server/workspace/editorialPublish.service.ts", "staged-episode state hash - one row by primary key"],
  ["server/workspace/publishLockOrder.ts", "publish lock - one row by primary key, FOR UPDATE"],
  ["server/services/novelEpisodeCatalogService.ts", "streamNovelEpisodeRows - a cursor: the caller reduces one row before the next is delivered"],
]);

/** [file, top-level function name] of the only definitions that may select every column of several rows. */
export const MULTI_ROW_READS = new Map([
  ["server/db.ts", "getEpisodesByNovelId"],
  ["server/services/novelEpisodeCatalogService.ts", "streamNovelEpisodeRows"],
]);

export const RAW_CONTENT_FILES = new Map([
  ["server/services/packageChapterSplit.service.ts", "content of exactly the chapter ids being compared"],
  ["server/services/packageRepackService.ts", "One pack by novel and episode ID per query, limit(1), for headings and digest"],
  ["server/services/packageMergeService.ts", "IPE-PACK-MERGE-01 - content of exactly the two packages being compared (one, on undo), locked: real headings and sha256 decide equivalence"],
  ["server/workspace/editorialHistoricalPackRepair.service.ts", "content of exactly the chapters being repaired, locked"],
]);

export const NOVEL_WIDE_LOADER_FILES = new Map([
  ["server/db.ts", "definition"],
  ["server/services/novelExport.service.ts", "export needs every chapter's text; capped fail-closed by MAX_EXPORT_*"],
]);

const TEST_LIKE = /(\.test\.ts$|\.spec\.ts$|[/\\]tests[/\\]|[/\\]fixtures[/\\]|[/\\]test-helpers[/\\])/;
const STATEMENT_MAX = 600;

/** Text of the statement a match belongs to: from the match to the next `;`, blank line or STATEMENT_MAX chars. */
function statementAt(text, index) {
  const rest = text.slice(index, index + STATEMENT_MAX);
  const stop = rest.search(/;\s*$|\n\s*\n/m);
  return stop === -1 ? rest : rest.slice(0, stop);
}

/** True when the line holding `index` is a comment (`//`, `*` or `/*` before it). */
function onCommentLine(text, index) {
  const lineStart = text.lastIndexOf("\n", index) + 1;
  return /^\s*(\/\/|\*|\/\*)/.test(text.slice(lineStart, index));
}

/** True when `index` sits inside the top-level body of `export async function <name>`. */
function insideTopLevelFunction(text, index, name) {
  const signature = text.indexOf(`export async function ${name}`);
  if (signature === -1 || index < signature) return false;
  const end = text.indexOf("\n}", text.indexOf("{", signature));
  return end === -1 || index < end;
}

/** True when `index` sits inside the one multi-row read this file is allowed to define. */
function insideAllowedMultiRowRead(file, text, index) {
  const name = MULTI_ROW_READS.get(file);
  return name !== undefined && insideTopLevelFunction(text, index, name);
}

export function scanEpisodeContentLoading(sources) {
  const violations = [];
  const sites = { starSelect: 0, rawContent: 0, novelWideLoader: 0 };
  const push = (rule, file, index, detail) => {
    const line = sources.find((s) => s.file === file).text.slice(0, index).split("\n").length;
    violations.push({ rule, file, line, detail });
  };
  for (const { file, text } of sources) {
    if (TEST_LIKE.test(file)) continue;
    for (const match of text.matchAll(/\bselect\(\)\s*\.from\(episodes\)/g)) {
      if (onCommentLine(text, match.index)) continue;
      sites.starSelect += 1;
      const statement = statementAt(text, match.index);
      if (!STAR_SELECT_FILES.has(file)) {
        push("STAR_SELECT", file, match.index, "select().from(episodes) outside the single-row allowlist");
      } else if (!/\.limit\(1\)/.test(statement) && !insideAllowedMultiRowRead(file, text, match.index)) {
        push("STAR_SELECT", file, match.index, "select().from(episodes) without .limit(1) - this reads every row's content");
      }
    }
    for (const match of text.matchAll(/\bcontent:\s*episodes\.content\b/g)) {
      if (onCommentLine(text, match.index)) continue;
      sites.rawContent += 1;
      const statement = statementAt(text, match.index);
      if (!RAW_CONTENT_FILES.has(file)) {
        push("RAW_CONTENT", file, match.index, "selects episodes.content outside the bounded allowlist");
      } else if (!/\.limit\(|inArray\(/.test(statement)) {
        push("RAW_CONTENT", file, match.index, "selects episodes.content without a .limit( or inArray( bound");
      }
    }
    for (const match of text.matchAll(/\bgetEpisodesByNovelId\b/g)) {
      if (onCommentLine(text, match.index)) continue;
      sites.novelWideLoader += 1;
      if (!NOVEL_WIDE_LOADER_FILES.has(file)) {
        push("NOVEL_WIDE_LOADER", file, match.index, "getEpisodesByNovelId loads every episode of a novel with its content");
      }
    }
    for (const match of text.matchAll(/\b(getAllEpisodes|getEpisodesForAuthor)\s*\(/g)) {
      if (onCommentLine(text, match.index)) continue;
      push("REMOVED", file, match.index, `${match[1]}() materialises the whole episodes table with content and was removed by IPE-APP-HEAP-01`);
    }
  }
  return { violations, sites, scanned: sources.length };
}

// IPE-APP-HEAP-01 - regression guard against unbounded `episodes.content`
// loads (the defect class behind the 2026-12-19 production heap OOM).
//
// The detector lives in scripts/lib/episodeContentGuard.mjs and is shared
// with the CLI evidence run, so the negative control below and the real tree
// scan can never drift apart.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanEpisodeContentLoading } from "../scripts/lib/episodeContentGuard.mjs";

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (/(^|[/\\])(node_modules|dist|build)[/\\]$/.test(path + "/")) continue;
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|mts|mjs|js)$/.test(name)) out.push(path);
  }
  return out;
}

function productionSources(): { file: string; text: string }[] {
  return walk("server")
    .sort()
    .map((path) => ({ file: path.replace(/\\/g, "/"), text: readFileSync(path, "utf8") }));
}

describe("IPE-APP-HEAP-01 episode content loading guard", () => {
  it("no production server source can materialise more than one row's content at a time", () => {
    const result = scanEpisodeContentLoading(productionSources());
    // Every hit is reported with its file:line so a regression names the culprit.
    expect(result.violations.map((v) => `${v.rule} ${v.file}:${v.line} ${v.detail}`)).toEqual([]);
    // The guard must actually be looking at the tree (not silently scanning nothing).
    expect(result.scanned).toBeGreaterThan(500);
    expect(result.sites.starSelect).toBeGreaterThan(0);
  });

  it("NEGATIVE CONTROL: every base-commit shape that caused the incident is flagged", () => {
    // server/db.ts at 8ae8a49: getAllEpisodes() - the whole table, content included.
    const wholeTable = {
      file: "server/db.ts",
      text: "export async function getAllEpisodes() {\n  const db = await getDb();\n  if (!db) return [];\n  return db.select().from(episodes).orderBy(desc(episodes.createdAt));\n}\n",
    };
    // server/routers.ts at 8ae8a49: novels.episodes - every row of one novel, content included.
    const novelWide = {
      file: "server/routers.ts",
      text: "      .query(async ({ input, ctx }) => {\n        const allEpisodes = await db.getEpisodesByNovelId(input.novelId);\n",
    };
    // server/workspace/editorialApproval.service.ts at 8ae8a49: whole novel, locked, for an episodeNumber match.
    const lockedNovelWide = {
      file: "server/workspace/editorialApproval.service.ts",
      text: '  const candidateRows = await tx\n    .select()\n    .from(episodes)\n    .where(eq(episodes.novelId, novelId))\n    .orderBy(asc(episodes.id))\n    .for("update");\n',
    };
    // A new file selecting the raw text without any bound.
    const rawContent = {
      file: "server/services/newThing.ts",
      text: "  const rows = await db.select({ id: episodes.id, content: episodes.content }).from(episodes).where(eq(episodes.novelId, novelId));\n",
    };
    const result = scanEpisodeContentLoading([wholeTable, novelWide, lockedNovelWide, rawContent]);
    const rules = (file: string) => result.violations.filter((v) => v.file === file).map((v) => v.rule).sort();
    expect(rules("server/db.ts")).toEqual(["REMOVED", "STAR_SELECT"]);
    expect(rules("server/routers.ts")).toEqual(["NOVEL_WIDE_LOADER"]);
    expect(rules("server/workspace/editorialApproval.service.ts")).toEqual(["STAR_SELECT"]);
    expect(rules("server/services/newThing.ts")).toEqual(["RAW_CONTENT"]);

    // The loader's own definition is not a defect - an unbounded read that
    // merely sits in the same file still is.
    const misplaced = {
      file: "server/db.ts",
      text: [
        "export async function getEpisodesByNovelId(novelId: number) {",
        "  return db.select().from(episodes).where(eq(episodes.novelId, novelId));",
        "}",
        "export async function other() {",
        "  return db.select().from(episodes);",
        "}",
        "",
      ].join("\n"),
    };
    expect(scanEpisodeContentLoading([misplaced]).violations.map((v) => `${v.rule} line ${v.line}`)).toEqual(["STAR_SELECT line 5"]);

    // The streaming cursor's definition is not a defect either - an unbounded
    // read elsewhere in the same file still is.
    const misplacedCursor = {
      file: "server/services/novelEpisodeCatalogService.ts",
      text: [
        "export async function streamNovelEpisodeRows<T>(novelId: number, reduce: (row: unknown) => T): Promise<T[]> {",
        "  const query = db.select().from(episodes).where(eq(episodes.novelId, novelId));",
        "}",
        "export async function other() {",
        "  return db.select().from(episodes);",
        "}",
        "",
      ].join("\n"),
    };
    expect(scanEpisodeContentLoading([misplacedCursor]).violations.map((v) => `${v.rule} line ${v.line}`)).toEqual(["STAR_SELECT line 5"]);
  });

  it("allowlisted single-row readers, the two multi-row definitions, bounded content batches, comments and test files pass", () => {
    const sources = [
      {
        file: "server/db.ts",
        text: [
          "// one row by primary key, like getEpisodeById",
          "  const result = await db.select().from(episodes).where(eq(episodes.id, episodeId)).limit(1);",
          "  // getEpisodesByNovelId is mentioned in a comment only",
          "/**",
          " * A bare `db.select().from(episodes)` in a docstring is only a mention.",
          " */",
          "export async function getEpisodesByNovelId(novelId: number) {",
          "  return db.select().from(episodes).where(eq(episodes.novelId, novelId)).orderBy(asc(episodes.episodeNumber));",
          "}",
        ].join("\n"),
      },
      {
        file: "server/services/novelEpisodeCatalogService.ts",
        text: [
          "export async function streamNovelEpisodeRows<T>(",
          "  novelId: number,",
          "  reduce: (row: typeof episodes.$inferSelect) => T,",
          "  handle?: any",
          "): Promise<T[]> {",
          "  const { sql, params } = db.select().from(episodes).where(eq(episodes.novelId, novelId)).orderBy(asc(episodes.episodeNumber)).toSQL();",
          "  return stream(sql, params, reduce);",
          "}",
        ].join("\n"),
      },
      {
        file: "server/services/packageChapterSplit.service.ts",
        text: "  const batch = await db.select({ id: episodes.id, content: episodes.content }).from(episodes).where(inArray(episodes.id, ids));",
      },
      {
        file: "server/services/novelExport.service.ts",
        text: "  const allEpisodes = await db.getEpisodesByNovelId(novelId);",
      },
      {
        file: "server/legacy.test.ts",
        text: "  return db.select().from(episodes).orderBy(desc(episodes.createdAt));",
      },
    ];
    const result = scanEpisodeContentLoading(sources);
    expect(result.violations).toEqual([]);
    // starSelect: the limited read, the loader definition, the cursor definition;
    // novelWideLoader: the definition + the export call.
    expect(result.sites).toEqual({ starSelect: 3, rawContent: 1, novelWideLoader: 2 });
  });
});

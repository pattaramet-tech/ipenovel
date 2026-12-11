import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../..", import.meta.url);
/** LF-normalized, so multi-line assertions do not depend on the checkout's line endings. */
const source = (path: string) => readFileSync(new URL(path, root), "utf8").replace(/\r\n/g, "\n");

// IPE-PLUGIN-001E (AI Editorial Intelligence) static boundaries: the
// migration is purely additive, persistence is one row per stable identity,
// the knowledge services write only their own tables, and the continuity
// scan is a pure read that reuses the existing engines.

const TABLES = [
  "workspaceNovelStoryDocuments",
  "workspaceNovelStoryEntries",
  "workspaceEditorialReviewIssues",
  "workspaceEditorialReviewCheckpoints",
] as const;

const MANUSCRIPT_TABLES =
  /workspaceEditorialDrafts|workspaceEditorialDraftParagraphs|workspaceEditorialDraftTabs|workspaceEditorialSources|workspaceKanbanCards|workspaceKanbanTransitions|workspaceEditorialCheckerRuns|workspaceEditorialEpisodeStages|\bepisodes\b/;

/** Column names of one CREATE TABLE statement in the hand-written SQL. */
function sqlColumns(migration: string, table: string): string[] {
  const start = migration.indexOf(`CREATE TABLE IF NOT EXISTS \`${table}\``);
  expect(start, table).toBeGreaterThanOrEqual(0);
  const body = migration.slice(start, migration.indexOf(");", start));
  return Array.from(body.matchAll(/^\s{2}`(\w+)` /gm), match => match[1]!).sort();
}

/** Column names of one mysqlTable definition in drizzle/schema.ts. */
function schemaColumns(schema: string, table: string): string[] {
  const start = schema.indexOf(`export const ${table} = mysqlTable(`);
  expect(start, table).toBeGreaterThanOrEqual(0);
  const body = schema.slice(start, schema.indexOf("\n);", start));
  return Array.from(
    body.matchAll(/^\s{4}(\w+): (?:int|varchar|text|mediumtext|timestamp|mysqlEnum)\("\1"/gm),
    match => match[1]!
  ).sort();
}

function uniqueIndexOn(schema: string, name: string, columns: string[]): boolean {
  const pattern = new RegExp(
    `uniqueIndex\\("${name}"\\)\\.on\\(\\s*${columns.map(column => `table\\.${column}`).join(",\\s*")}\\s*\\)`
  );
  return pattern.test(schema);
}

describe("IPE-PLUGIN-001E migration 0083", () => {
  const migration = source("drizzle/0083_plugin_editorial_intelligence.sql");
  const schema = source("drizzle/schema.ts");

  it("is purely additive: four new tables, no change to anything that already exists", () => {
    expect(migration.match(/^CREATE TABLE IF NOT EXISTS/gm)).toHaveLength(TABLES.length);
    for (const table of TABLES) expect(migration).toContain(`CREATE TABLE IF NOT EXISTS \`${table}\``);
    // (Comment lines, the ON UPDATE column default and the ON DELETE foreign
    // key actions are definitions, not changes to stored data.)
    const statements = migration
      .replace(/^--.*$/gm, "")
      .replace(/ON UPDATE CURRENT_TIMESTAMP/g, "")
      .replace(/ON DELETE (CASCADE|SET NULL)/g, "");
    expect(statements).not.toMatch(/\b(?:ALTER|DROP|TRUNCATE|UPDATE|DELETE|INSERT|REPLACE|RENAME)\b/i);
    expect(statements).not.toMatch(/\b(?:payment|wallet|purchase|order|payout|episodeContent)\b/i);
  });

  it("is idempotent and portable (no CHECK constraint, no engine-specific collation or JSON type)", () => {
    expect(migration).not.toMatch(/\bCHECK\s*\(|\bCOLLATE\b|\bjson\b|ENGINE\s*=|GENERATED\s+ALWAYS/i);
    for (const table of TABLES) {
      expect(migration).toContain(`REFERENCES \`workspaceNovels\`(\`id\`) ON DELETE CASCADE`);
    }
    // Every statement of the file is a breakpoint-separated CREATE TABLE.
    const parts = migration.split("--> statement-breakpoint").map(part => part.trim()).filter(Boolean);
    expect(parts).toHaveLength(TABLES.length);
    for (const part of parts) expect(part.replace(/^--[^\n]*\n/gm, "").trimStart().startsWith("CREATE TABLE IF NOT EXISTS")).toBe(true);
  });

  it("declares exactly the columns drizzle/schema.ts declares for each table", () => {
    for (const table of TABLES) {
      expect(sqlColumns(migration, table), table).toEqual(schemaColumns(schema, table));
    }
  });

  it("stores the key widths the schemas allow (no valid write can overflow a column)", () => {
    // StoryKeySchema allows 100 characters; checker finding keys and paragraph digests are sha256 hex.
    expect(migration).toContain("`standardRuleId` varchar(100)");
    expect(migration).toContain("`entryKey` varchar(100) NOT NULL");
    expect(migration).toContain("`checkpointKey` varchar(100) NOT NULL");
    expect(migration).toContain("`dedupeKey` varchar(100)");
    expect(migration).toContain("`paragraphKey` varchar(64)");
    expect(migration).toContain("`checkerFindingKey` varchar(64)");
    expect(migration).toContain("`idempotencyKey` varchar(255) NOT NULL");
  });

  it("is entry 83 of the migration journal, once, after every earlier one", () => {
    const journal = JSON.parse(source("drizzle/meta/_journal.json")) as {
      entries: Array<{ idx: number; when: number; tag: string }>;
    };
    const tags = journal.entries.map(entry => entry.tag);
    expect(tags.filter(tag => tag === "0083_plugin_editorial_intelligence")).toHaveLength(1);
    // It was the last entry when 001E landed; IPE-PLUGIN-002C appended 0084,
    // so what stays pinned is its place in the journal, not the journal's end.
    expect(tags[83]).toBe("0083_plugin_editorial_intelligence");
    for (let index = 1; index < journal.entries.length; index += 1) {
      expect(journal.entries[index]!.when, journal.entries[index]!.tag).toBeGreaterThan(
        journal.entries[index - 1]!.when
      );
    }
    expect(journal.entries[83]?.idx).toBe(83);
  });

  it("lists the four tables and their identity indexes in the migration runner's verification", () => {
    const runner = source("scripts/migrate.mjs");
    for (const table of TABLES) expect(runner).toContain(table);
    for (const index of [
      "wnsd_novel_kind_unique",
      "wnse_novel_kind_key_unique",
      "weri_novel_idempotency_unique",
      "werc_novel_key_unique",
    ]) {
      expect(runner).toContain(index);
    }
  });
});

describe("IPE-PLUGIN-001E persistence identity", () => {
  const schema = source("drizzle/schema.ts");

  it("one Story Standards / Novel Memory document per novel binding and kind", () => {
    expect(uniqueIndexOn(schema, "wnsd_novel_kind_unique", ["workspaceNovelId", "docKind"])).toBe(true);
  });

  it("one story data entry per novel binding, kind and key", () => {
    expect(uniqueIndexOn(schema, "wnse_novel_kind_key_unique", ["workspaceNovelId", "entryKind", "entryKey"])).toBe(true);
  });

  it("one Editorial Issue per novel binding and idempotency key", () => {
    expect(uniqueIndexOn(schema, "weri_novel_idempotency_unique", ["workspaceNovelId", "idempotencyKey"])).toBe(true);
  });

  it("one review Checkpoint per novel binding and checkpoint key", () => {
    expect(uniqueIndexOn(schema, "werc_novel_key_unique", ["workspaceNovelId", "checkpointKey"])).toBe(true);
  });

  it("every row hangs off the novel binding, so it is removed with it", () => {
    const start = schema.indexOf("export const workspaceNovelStoryDocuments = mysqlTable(");
    expect(start).toBeGreaterThanOrEqual(0);
    // Only the four 001E tables: from the first one to the next table defined after the last.
    const checkpointsAt = schema.indexOf("export const workspaceEditorialReviewCheckpoints = mysqlTable(", start);
    const end = schema.indexOf("\nexport const ", checkpointsAt + 10);
    const tables = schema.slice(start, end < 0 ? undefined : end);
    for (const fk of ["wnsd_novel_fk", "wnse_novel_fk", "weri_novel_fk", "werc_novel_fk"]) {
      const at = tables.indexOf(`name: "${fk}"`);
      expect(at, fk).toBeGreaterThanOrEqual(0);
      const definition = tables.slice(at, tables.indexOf("}),", at));
      expect(definition, fk).toContain("foreignColumns: [workspaceNovels.id]");
      expect(definition, fk).toContain('onDelete("cascade")');
    }
    // The only other foreign key out of these tables is the issue's optional pack.
    const foreignKeys = Array.from(tables.matchAll(/name: "(\w+_fk)"/g), match => match[1]!);
    expect(foreignKeys).toEqual([
      "wnsd_novel_fk",
      "wnsd_updated_by_fk",
      "wnse_novel_fk",
      "wnse_created_by_fk",
      "wnse_updated_by_fk",
      "weri_novel_fk",
      "weri_work_item_fk",
      "weri_created_by_fk",
      "weri_updated_by_fk",
      "werc_novel_fk",
      "werc_updated_by_fk",
    ]);
  });
});

describe("IPE-PLUGIN-001E workspace services", () => {
  const OWNED: Record<string, readonly string[]> = {
    "storyContext.service.ts": ["workspaceNovelStoryDocuments", "workspaceNovelStoryEntries"],
    "editorialReview.service.ts": ["workspaceEditorialReviewIssues", "workspaceEditorialReviewCheckpoints"],
  };

  it("the knowledge services write ONLY the 001E tables - never a draft, an episode, a card or a checker run", () => {
    for (const [file, owned] of Object.entries(OWNED)) {
      const service = source(`server/workspace/${file}`);
      const writes = Array.from(service.matchAll(/\.(insert|update|delete|replace)\((\w+)\)/g), match => match[2]!);
      expect(writes.length, file).toBeGreaterThan(0);
      for (const table of writes) expect(owned, `${file} writes ${table}`).toContain(table);
      expect(service, file).not.toMatch(MANUSCRIPT_TABLES);
    }
  });

  it("every write runs inside a transaction that first locks the novel binding", () => {
    for (const file of Object.keys(OWNED)) {
      const service = source(`server/workspace/${file}`);
      const transactions = service.match(/db\.transaction\(/g)?.length ?? 0;
      expect(transactions, file).toBeGreaterThan(0);
      expect(service.match(/lockActiveNovelBinding\(tx, bindingId\)/g)?.length, file).toBe(transactions);
      // The tenant proof precedes every transaction.
      expect(service.match(/requireBoundWorkspaceNovel\(db, input\)/g)?.length, file).toBeGreaterThanOrEqual(transactions);
    }
  });

  it("every write re-validates its input with the domain schemas before touching the database", () => {
    const story = source("server/workspace/storyContext.service.ts");
    for (const schema of ["StoryStandardsDocumentSchema", "NovelMemoryDeltaSchema", "StoryEntryUpsertSchema"]) {
      expect(story, schema).toMatch(new RegExp(`parseWith\\(\\s*${schema}`));
    }
    const review = source("server/workspace/editorialReview.service.ts");
    for (const schema of ["ReviewIssueInputSchema", "ReviewIssueStatusUpdateSchema", "ReviewCheckpointInputSchema"]) {
      expect(review, schema).toMatch(new RegExp(`parseWith\\(\\s*${schema}`));
    }
    expect(story).not.toMatch(/JSON\.parse\(input\./);
    expect(review).not.toMatch(/JSON\.parse\(input\./);
  });

  it("the continuity scan is a pure read: it persists nothing, re-runs no checker and moves no card", () => {
    const service = source("server/workspace/continuityScan.service.ts");
    // A drizzle write is `.insert(table)` / `.update(table)` / `.delete(table)`.
    expect(service.match(/\.(insert|update|delete|replace)\(\s*\w+\s*\)/g) ?? []).toEqual([]);
    expect(service).not.toMatch(/db\.transaction\(|FOR UPDATE|runEditorialForeignChecker|recordKanban|applyEditorialEditorEdit/);
  });

  it("the continuity scan reuses the existing text engines instead of re-implementing them", () => {
    const service = source("server/workspace/continuityScan.service.ts");
    expect(service).toContain("getEditorialDraftReadModel(");
    expect(service).toContain("evaluateEditorialStructuralAnomalies(");
    expect(service).toContain("headingAndSequenceFindings(");
    // The full checker's helper was only EXPORTED for this reuse - its body is the 001D one.
    const fullChecker = source("server/workspace/editorialFullChecker.domain.ts");
    expect(fullChecker).toContain("export function headingAndSequenceFindings(");
  });

  it("chapter numbers and pack ranges are classified by the repo's identity primitives, never parsed here", () => {
    const domain = source("server/workspace/continuityScan.domain.ts");
    expect(domain).toContain("classifyEditorialChapterNumber(");
    expect(domain).toContain("parseEditorialEpisodeRange(");
    expect(domain).not.toMatch(/parseInt\(|parseFloat\(/);
  });

  it("a foreign pack, a foreign issue and a foreign entry are all scoped by the novel binding inside the WHERE", () => {
    const review = source("server/workspace/editorialReview.service.ts");
    const scopes = Array.from(review.matchAll(/\.where\(\s*and\(([\s\S]*?\)\s*)\)/g), match => match[1]!);
    const scopeOf = (predicate: string) => scopes.find(scope => scope.includes(predicate));
    for (const [predicate, binding, label] of [
      ["eq(workspaceEditorialReviewIssues.id, input.issueId)", "workspaceEditorialReviewIssues", "an issue by id"],
      ["eq(workspaceEditorialReviewIssues.idempotencyKey, idempotencyKey)", "workspaceEditorialReviewIssues", "an issue by idempotency key"],
      ["eq(workspaceEditorialReviewIssues.dedupeKey, normalized.dedupeKey)", "workspaceEditorialReviewIssues", "an issue by dedupe key"],
      ["eq(workspaceEditorialReviewCheckpoints.checkpointKey, checkpointKey)", "workspaceEditorialReviewCheckpoints", "a checkpoint by key"],
    ] as const) {
      const scope = scopeOf(predicate);
      expect(scope, label).toBeDefined();
      expect(scope, label).toContain(`eq(${binding}.workspaceNovelId, bindingId)`);
    }
    // The pack an issue is anchored to must belong to the binding as well.
    const story = source("server/workspace/storyContext.service.ts");
    expect(review).toMatch(
      /eq\(workspaceEditorialWorkItems\.id, normalized\.anchor\.packId\),\s*eq\(workspaceEditorialWorkItems\.workspaceNovelId, bindingId\)/
    );
    expect(story).toContain("eq(workspaceNovelStoryEntries.workspaceNovelId, bindingId)");
    expect(story).toContain("eq(workspaceNovelStoryDocuments.workspaceNovelId, bindingId)");
  });
});

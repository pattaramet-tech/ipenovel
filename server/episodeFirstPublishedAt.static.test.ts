import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const serverRoot = path.resolve(import.meta.dirname);

/**
 * IPE-PLUGIN-002C: episodes.firstPublishedAt is the durable "this episode has
 * been published" marker the plugin draft tools refuse on. It is written at
 * the moment of publishing, not reconstructed from history, so the proof that
 * a publish path cannot forget it is structural:
 *
 *   1. the production files that write the episodes table directly are a
 *      pinned set - a new one fails here until it is reviewed and added;
 *   2. a file of that set that can publish an episode names the marker;
 *   3. the two shared helpers every router and import goes through
 *      (db.createEpisode / db.updateEpisode) stamp it themselves;
 *   4. nothing clears it - an unpublish only flips isPublished;
 *   5. the migration that adds it (and the write tools' ledger) is the
 *      journal's one guarded, portable entry for either (second describe).
 */

/** Every production .ts file under server/ (tests, specs, mocks and test helpers excluded). */
function productionServerFiles(): string[] {
  const collected: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "test-helpers") continue;
        walk(full);
      } else if (entry.name.endsWith(".ts") && !/\.(test|spec)\.ts$/.test(entry.name) && !entry.name.endsWith(".mock.ts")) {
        collected.push(full);
      }
    }
  };
  walk(serverRoot);
  return collected;
}

const relative = (file: string) => path.relative(serverRoot, file).replace(/\\/g, "/");

/** Inserts and updates of the episodes table through drizzle (an alias would be a new entry to review). */
const DIRECT_EPISODE_WRITE = /\.(insert|update)\(\s*episodes\s*\)/;

/** An `isPublished:` property whose value is anything but the literal `false` - i.e. a write that can publish. */
const PUBLISHING_WRITE = /isPublished:\s*(?!false\b)\S+/;

const DIRECT_EPISODE_WRITERS = [
  "db.ts",
  "services/adminBulkEpisodePublish.ts",
  "services/packageChapterPublish.service.ts",
  "services/packageChapterSplit.service.ts",
  "workspace/editorialApproval.service.ts",
  "workspace/editorialHistoricalPackRepair.service.ts",
  "workspace/ipenovelPublish.provider.ts",
];

describe("episodes.firstPublishedAt is stamped by every publish path (IPE-PLUGIN-002C)", () => {
  const sources = productionServerFiles().map(file => ({ file, source: fs.readFileSync(file, "utf8") }));

  it("the production files that write the episodes table directly are exactly the reviewed set", () => {
    const writers = sources.filter(entry => DIRECT_EPISODE_WRITE.test(entry.source)).map(entry => relative(entry.file));
    expect(writers.sort()).toEqual(DIRECT_EPISODE_WRITERS);
  });

  it("a direct writer that can publish an episode names the marker", () => {
    for (const entry of sources) {
      if (!DIRECT_EPISODE_WRITE.test(entry.source)) continue;
      const rel = relative(entry.file);
      if (!PUBLISHING_WRITE.test(entry.source)) continue;
      expect(entry.source, `${rel} can publish an episode without naming firstPublishedAt`).toContain("firstPublishedAt");
    }
  });

  it("db.createEpisode stamps the marker for a row that is born published, and only for one", () => {
    const db = sources.find(entry => relative(entry.file) === "db.ts")!.source;
    const start = db.indexOf("export async function createEpisode(");
    const end = db.indexOf("export async function updateEpisode(");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = db.slice(start, end);
    // The column default publishes a row whose flag is omitted, so that case counts as published too.
    expect(body).toContain("data.isPublished !== false ? new Date() : null");
    expect(body).toMatch(/\n\s*firstPublishedAt,\r?\n/);
  });

  it("db.updateEpisode keeps the first value and stamps a publish or a publishedAt write", () => {
    const db = sources.find(entry => relative(entry.file) === "db.ts")!.source;
    const start = db.indexOf("export async function updateEpisode(");
    const end = db.indexOf("export async function deleteEpisode(");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = db.slice(start, end);
    expect(body).toContain("data.isPublished === true || data.publishedAt instanceof Date");
    // From the database clock: a JS Date inside a raw SQL fragment is formatted in the host's time zone.
    expect(body).toContain("sql`coalesce(${episodes.firstPublishedAt}, NOW())`");
    expect(body).not.toContain("${new Date()}");
  });

  it("nothing clears the marker: no production write sets it to null outside a draft insert", () => {
    const clearsToNull = sources
      .filter(entry => /firstPublishedAt\s*:\s*null\b/.test(entry.source) || /firstPublishedAt\s*=\s*(null|NULL)\b/.test(entry.source))
      .map(entry => relative(entry.file));
    // editorialApproval.service inserts its staged episodes as never-published drafts (isPublished: false).
    expect(clearsToNull).toEqual(["workspace/editorialApproval.service.ts"]);
  });
});

/**
 * The column and the write ledger arrive through one migration. Its behaviour
 * is proven on a real engine (server/plugin/catalogDraftMarker.integration.test.ts);
 * what a file check adds is the journal discipline a later migration could
 * break, and the portability rules a later edit could break.
 */
describe("the migration that adds the marker and the ledger (IPE-PLUGIN-002C)", () => {
  const repoRoot = path.resolve(serverRoot, "..");
  const read = (file: string) => fs.readFileSync(path.join(repoRoot, file), "utf8");
  const journal = JSON.parse(read("drizzle/meta/_journal.json")) as {
    entries: Array<{ idx: number; when: number; tag: string }>;
  };
  const migration = read("drizzle/0084_plugin_catalog_draft.sql");
  const statements = migration.replace(/^--[^\n]*\n/gm, "");

  it("0084 is the journal's last entry, right after 0083, on a contiguous index and a rising clock", () => {
    const tags = journal.entries.map(entry => entry.tag);
    const last = journal.entries.length - 1;
    expect(tags.filter(tag => tag === "0084_plugin_catalog_draft")).toHaveLength(1);
    expect(tags[last]).toBe("0084_plugin_catalog_draft");
    expect(tags[last - 1]).toBe("0083_plugin_editorial_intelligence");
    // The index is the file number and the file number is the position: no gap, nothing after.
    journal.entries.forEach((entry, index) => {
      expect(entry.idx, entry.tag).toBe(index);
      expect(entry.tag, entry.tag).toMatch(new RegExp(`^${String(index).padStart(4, "0")}_`));
    });
    for (let index = 1; index < journal.entries.length; index += 1) {
      expect(journal.entries[index]!.when, journal.entries[index]!.tag).toBeGreaterThan(
        journal.entries[index - 1]!.when
      );
    }
    expect(journal.entries[last]!.when).toBe(journal.entries[last - 1]!.when + 1000);
  });

  it("is the only migration that names the ledger table or adds the column", () => {
    const naming = (pattern: RegExp) =>
      fs
        .readdirSync(path.join(repoRoot, "drizzle"))
        .filter(name => name.endsWith(".sql"))
        .filter(name => pattern.test(read(`drizzle/${name}`)));
    expect(naming(/pluginCatalogWriteRequests/)).toEqual(["0084_plugin_catalog_draft.sql"]);
    expect(naming(/ADD `firstPublishedAt`/)).toEqual(["0084_plugin_catalog_draft.sql"]);
  });

  it("adds the column behind the information_schema guard, so a partial application can be re-run", () => {
    expect(statements).toContain("table_name = 'episodes' AND column_name = 'firstPublishedAt'");
    expect(statements).toContain("'ALTER TABLE `episodes` ADD `firstPublishedAt` timestamp NULL'");
    expect(statements).toContain("'DO 0'");
    expect(statements).toContain("PREPARE ipenovel_0084_col_stmt FROM @ipenovel_0084_col_sql;");
    // Portable: no CHECK constraint, no explicit collation, no engine clause.
    expect(statements).not.toMatch(/\bCHECK\s*\(|\bCOLLATE\b|ENGINE\s*=/i);
  });

  it("changes stored rows in exactly two statements - the backfill - which only fill NULLs and keep updatedAt", () => {
    // (The foreign key's ON DELETE action is a definition, not a change to stored rows.)
    const changes = statements.replace(/ON DELETE CASCADE/g, "");
    expect(statements.match(/^UPDATE\b/gm)).toHaveLength(2);
    expect(changes).not.toMatch(/\b(?:DELETE|DROP|TRUNCATE|INSERT|RENAME)\b/i);
    // episodes.updatedAt carries ON UPDATE CURRENT_TIMESTAMP: each pass assigns it its own value, so no row's timestamp moves.
    expect(statements.match(/`(?:e`\.`)?updatedAt` = `(?:e`\.`)?updatedAt`/g)).toHaveLength(2);
    expect(statements).toMatch(
      /SET `firstPublishedAt` = COALESCE\(`publishedAt`, `updatedAt`\), `updatedAt` = `updatedAt`\r?\nWHERE `firstPublishedAt` IS NULL AND \(`isPublished` = 1 OR `publishedAt` IS NOT NULL\);/
    );
  });

  it("the second pass fails closed over the legacy publication history the mutation guard reads", () => {
    const legacyPass = statements.slice(statements.indexOf("UPDATE `episodes` AS `e`"));
    expect(legacyPass).toMatch(/WHERE `e`\.`firstPublishedAt` IS NULL/);
    // A package by any definition, and a legacy file.
    expect(legacyPass).toContain("`e`.`saleMode` = 'package'");
    expect(legacyPass).toContain("TRIM(`e`.`fileUrl`) <> ''");
    expect(legacyPass).toContain("`e`.`episodeNumber` LIKE '%-%'");
    // Every table the guard reads by episode id is named here too: what the guard refuses today was marked at deploy.
    const guard = fs.readFileSync(path.join(serverRoot, "services/episodeDraftMutationGuard.ts"), "utf8");
    const guardTables = Array.from(new Set(Array.from(guard.matchAll(/\.from\(([A-Za-z]+)\)/g)).map(match => match[1]))).sort();
    expect(guardTables.length).toBeGreaterThan(5);
    for (const table of guardTables) expect(legacyPass, table).toContain("FROM `" + table + "`");
    const migrationTables = Array.from(new Set(Array.from(legacyPass.matchAll(/FROM `([A-Za-z]+)`/g)).map(match => match[1]))).sort();
    expect(migrationTables).toEqual(guardTables);
  });

  it("gives the ledger its namespace as a real UNIQUE key, and is re-runnable", () => {
    expect(statements).toContain("CREATE TABLE IF NOT EXISTS `pluginCatalogWriteRequests`");
    expect(statements).toContain("UNIQUE(`actorUserId`,`clientId`,`capability`,`idempotencyKey`)");
    expect(statements).toContain("REFERENCES `users`(`id`) ON DELETE CASCADE");
  });
});

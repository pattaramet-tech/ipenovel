import fs from "node:fs";
import path from "node:path";
import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  assertEpisodeMutableAsDraft,
  EpisodeDraftMutationGuardError,
  episodeDraftMutationBlocks,
  episodeRowDraftBlocks,
  type EpisodeDraftGuardRow,
} from "./episodeDraftMutationGuard";

// IPE-PLUGIN-002C-R1 - the transactional mutation guard of episode drafts.
// What the guard decides on real rows, under real concurrency, is proven
// against a real database by server/plugin/catalogDraftGuard.integration.test.ts
// (and the migration it works with, by the catalogDraftMarker suite). This
// file pins what a file check can:
//
//   1. the row rules are total - every flag, date, file column and number form;
//   2. every table read is a LOCKING read, and stops at the first reason;
//   3. the guard reads every table the reader's own entitlement check reads
//      (financial and entitlement parity) - and is a row-level check, never
//      a financial checksum.

const DRAFT: EpisodeDraftGuardRow = {
  id: 41,
  novelId: 9,
  episodeNumber: "12",
  isPublished: false,
  publishedAt: null,
  firstPublishedAt: null,
  saleMode: "chapter",
  fileUrl: null,
  fileMimeType: null,
  fileSize: null,
};

describe("the row rules of the episode draft mutation guard", () => {
  it("a plain draft blocks nothing", () => {
    expect(episodeRowDraftBlocks(DRAFT)).toEqual([]);
  });

  it("published by any of the three columns is EPISODE_NOT_DRAFT - the flag in either form, a date, or the marker", () => {
    for (const change of [
      { isPublished: true },
      { isPublished: 1 as unknown as boolean },
      { publishedAt: new Date("2026-12-12T00:00:00Z") },
      { firstPublishedAt: new Date("2026-12-12T00:00:00Z") },
    ]) {
      expect(episodeRowDraftBlocks({ ...DRAFT, ...change })).toEqual(["EPISODE_NOT_DRAFT"]);
    }
    // Unpublished, its date cleared, and still remembered by the marker.
    expect(episodeRowDraftBlocks({ ...DRAFT, firstPublishedAt: new Date("2026-01-01T00:00:00Z") })).toEqual(["EPISODE_NOT_DRAFT"]);
  });

  it("a legacy file by any of its three columns is EPISODE_LEGACY_FILE", () => {
    for (const change of [{ fileUrl: "https://files.example/ep.pdf" }, { fileUrl: "  " }, { fileMimeType: "application/pdf" }, { fileSize: 1 }]) {
      const blocks = episodeRowDraftBlocks({ ...DRAFT, ...change });
      if (change.fileUrl === "  ") expect(blocks).toEqual([]);
      else expect(blocks, JSON.stringify(change)).toEqual(["EPISODE_LEGACY_FILE"]);
    }
    expect(episodeRowDraftBlocks({ ...DRAFT, fileUrl: "" })).toEqual([]);
  });

  it("a package by its column or by its legacy range number is EPISODE_PACKAGE; a hyphen that is no range is not", () => {
    expect(episodeRowDraftBlocks({ ...DRAFT, saleMode: "package" })).toEqual(["EPISODE_PACKAGE"]);
    for (const episodeNumber of ["436 - 508", "581-619", " 3 - 4 ", "1.2 - 1.5"]) {
      expect(episodeRowDraftBlocks({ ...DRAFT, episodeNumber }), episodeNumber).toEqual(["EPISODE_PACKAGE"]);
    }
    for (const episodeNumber of ["12", "1.5", "SP-1", "ตอนพิเศษ", "1 - ตอน"]) {
      expect(episodeRowDraftBlocks({ ...DRAFT, episodeNumber }), episodeNumber).toEqual([]);
    }
  });

  it("the row rules name every reason at once, in a fixed order", () => {
    expect(episodeRowDraftBlocks({ ...DRAFT, isPublished: true, fileUrl: "https://files.example/ep.pdf", saleMode: "package" })).toEqual([
      "EPISODE_NOT_DRAFT",
      "EPISODE_LEGACY_FILE",
      "EPISODE_PACKAGE",
    ]);
  });
});

/**
 * A transaction whose every read answers from `hits` (table name -> rows) and
 * records the tables it was asked for. A read that is not `for update` throws:
 * the guard has no business taking a plain read.
 */
function fakeTransaction(hits: Record<string, number> = {}) {
  const readTables: string[] = [];
  let requested = "";
  const chain: {
    from: (table: unknown) => typeof chain;
    where: () => typeof chain;
    limit: () => typeof chain;
    for: (mode: string) => Promise<Array<{ one: number }>>;
  } = {
    from: table => {
      requested = getTableName(table as never);
      readTables.push(requested);
      return chain;
    },
    where: () => chain,
    limit: () => chain,
    for: mode => {
      if (mode !== "update") throw new Error(`a read of ${requested} is not a locking read`);
      return Promise.resolve(hits[requested] ? Array.from({ length: hits[requested]! }, () => ({ one: 1 })) : []);
    },
  };
  return { tx: { select: () => chain }, readTables };
}

describe("the table reads of the episode draft mutation guard", () => {
  it("a plain draft nobody reached is mutable, after every table was read with a locking read", async () => {
    const { tx, readTables } = fakeTransaction();
    await expect(assertEpisodeMutableAsDraft(tx, DRAFT)).resolves.toBeUndefined();
    expect(readTables.sort()).toEqual([
      "adminGiftEntitlements",
      "cartItems",
      "episodePurchases",
      "orderItems",
      "packageChapterMappings",
      "packageChapterMappings",
      "packageUpgradeCreditItems",
      "purchases",
      "readingProgress",
      "workspaceEditorialEpisodeStages",
    ]);
  });

  it("every table the guard reads refuses the write by its own code", async () => {
    const expected: Record<string, string> = {
      episodePurchases: "EPISODE_PURCHASED",
      purchases: "EPISODE_PURCHASED",
      orderItems: "EPISODE_PURCHASED",
      cartItems: "EPISODE_PURCHASED",
      packageUpgradeCreditItems: "EPISODE_PURCHASED",
      adminGiftEntitlements: "EPISODE_ENTITLED",
      packageChapterMappings: "EPISODE_PACKAGE",
      readingProgress: "EPISODE_NOT_DRAFT",
      workspaceEditorialEpisodeStages: "EPISODE_IN_EDITORIAL_FLOW",
    };
    for (const [table, code] of Object.entries(expected)) {
      const { tx } = fakeTransaction({ [table]: 1 });
      await expect(assertEpisodeMutableAsDraft(tx, DRAFT), table).rejects.toMatchObject({ code, name: "EpisodeDraftMutationGuardError" });
      expect(await episodeDraftMutationBlocks(tx, DRAFT), table).toEqual([code]);
    }
  });

  it("the row decides before any table is read, and a refusal names one reason", async () => {
    const { tx, readTables } = fakeTransaction({ episodePurchases: 1 });
    await expect(assertEpisodeMutableAsDraft(tx, { ...DRAFT, isPublished: true })).rejects.toBeInstanceOf(EpisodeDraftMutationGuardError);
    expect(readTables).toEqual([]);
    await expect(assertEpisodeMutableAsDraft(tx, DRAFT)).rejects.toMatchObject({ code: "EPISODE_PURCHASED" });
    expect(await episodeDraftMutationBlocks(tx, DRAFT)).toEqual(["EPISODE_PURCHASED"]);
  });
});

// ---------------------------------------------------------------------------
// what a file check adds: the parity with the reader's own tables
// ---------------------------------------------------------------------------

const servicesRoot = import.meta.dirname;
const sourceOf = (file: string) => fs.readFileSync(path.join(servicesRoot, file), "utf8");
/** The source without its comments: what a rule about the CODE should look at. */
const codeOf = (source: string) => source.replace(/\/\*\*?[\s\S]*?\*\/\s*/g, "").replace(/^\s*\/\/.*$/gm, "");
/** The schema tables a module imports (its `import { ... } from ".../drizzle/schema"` blocks). */
const schemaTablesOf = (source: string) =>
  new Set(
    Array.from(source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"[^"]*drizzle\/schema";/g)).flatMap(match =>
      match[1]!
        .split(",")
        .map(name => name.replace(/\btype\b/, "").trim())
        .filter(name => /^[A-Za-z]+$/.test(name))
    )
  );
/** The schema tables a piece of source reads with drizzle's .from(table). */
const tablesReadIn = (source: string, schemaTables: Set<string>) =>
  Array.from(new Set(Array.from(source.matchAll(/\.from\(([A-Za-z]+)\)/g)).map(match => match[1]!)))
    .filter(name => schemaTables.has(name))
    .sort();
const tablesRead = (source: string) => tablesReadIn(source, schemaTablesOf(source));

describe("the guard and the reader's entitlement check read the same tables (IPE-PLUGIN-002C-R1)", () => {
  const guard = sourceOf("episodeDraftMutationGuard.ts");
  const guardCode = codeOf(guard);
  const guardTables = tablesRead(guard);

  it("every table read by readerService.hasPurchasedEpisode is read by the guard too", () => {
    const reader = sourceOf("readerService.ts");
    const start = reader.indexOf("export async function hasPurchasedEpisode(");
    expect(start).toBeGreaterThan(-1);
    const body = reader.slice(start, reader.indexOf("\nexport ", start));
    const readerTables = tablesReadIn(body, schemaTablesOf(reader));
    expect(readerTables.length).toBeGreaterThanOrEqual(3);
    for (const table of readerTables) expect(guardTables, table).toContain(table);
  });

  it("every entitlement table of packageOwnershipService is read by the guard too", () => {
    const ownership = sourceOf("packageOwnershipService.ts");
    // episodes is the catalogue row itself, not an entitlement source.
    const ownershipTables = tablesRead(ownership).filter(table => table !== "episodes");
    expect(ownershipTables.length).toBeGreaterThanOrEqual(4);
    for (const table of ownershipTables) expect(guardTables, table).toContain(table);
  });

  it("every read of the guard is a locking read", () => {
    const reads = guardCode.split(/tx\s*\.\s*select\(/).slice(1);
    expect(reads.length).toBe(10);
    for (const read of reads) {
      const statement = read.slice(0, read.indexOf(";"));
      expect(statement, statement.slice(0, 80)).toMatch(/\.for\("update"\)/);
    }
  });

  it("it is a row-level check, never a financial checksum", () => {
    expect(guardCode).not.toMatch(/checksum|fingerprint|createHash/i);
    expect(guardCode).not.toMatch(/sql\.raw/);
  });
});

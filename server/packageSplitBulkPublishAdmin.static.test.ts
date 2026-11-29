import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * IPE-138-FOLLOWUP-01 static authorization gate (house style - see
 * accountMergeGuardCoverage.static.test.ts): every package-split procedure
 * this feature touches or adds must be mounted on `adminProcedure`, so a
 * non-admin session can never preview, apply, or publish chapters through
 * them. Static analysis cannot prove runtime enforcement, but it pins the
 * registration site against silent regressions.
 */
const source = readFileSync(join(import.meta.dirname, "routers.ts"), "utf8");

function procedureBlock(name: string): string {
  const start = source.indexOf(`${name}: adminProcedure`);
  expect(start, `${name} must be registered on adminProcedure`).toBeGreaterThan(0);
  const next = source.indexOf("\n      packageSplit", start + 1);
  return source.slice(start, next > start ? next : undefined);
}

describe("IPE-138-FOLLOWUP-01 package-split bulk publish authorization (static)", () => {
  const adminProcedures = [
    "packageSplitScan",
    "packageSplitScanPage",
    "packageSplitBatchPreview",
    "packageSplitBatchApply",
    "packageSplitPublishPreview",
    "packageSplitPublishChapters",
    "packageSplitPreview",
    "packageSplitApply",
  ];

  for (const name of adminProcedures) {
    it(`${name} is mounted on adminProcedure`, () => {
      expect(source.includes(`${name}: adminProcedure`)).toBe(true);
    });
  }

  it("packageSplitPublishChapters requires the typed confirmation literal and a planHash", () => {
    const block = procedureBlock("packageSplitPublishChapters");
    expect(block).toContain('z.literal("PUBLISH_PACKAGE_CHAPTERS")');
    expect(block).toContain("planHash: z.string().regex(/^[0-9a-f]{64}$/)");
  });

  it("batch publish choice defaults to Draft (publish: z.boolean().default(false))", () => {
    expect(procedureBlock("packageSplitBatchPreview")).toContain("publish: z.boolean().default(false)");
    expect(procedureBlock("packageSplitBatchApply")).toContain("publish: z.boolean().default(false)");
  });
});

describe("IPE-139-R02 packageChapterPublish.service module safety (static)", () => {
  const publishSource = readFileSync(join(import.meta.dirname, "services", "packageChapterPublish.service.ts"), "utf8");

  it("never deletes, never drops/truncates, and never imports notification producers", () => {
    expect(publishSource).not.toMatch(/notifications\//);
    expect(publishSource).not.toMatch(/\b(?:db|tx|handle)\s*\.\s*delete\(|DELETE FROM|DROP TABLE|TRUNCATE/i);
  });

  it("never inserts episodes (UPDATE-only: chapters can never duplicate)", () => {
    expect(publishSource).not.toMatch(/\.insert\(\s*episodes\b/);
  });

  it("its only episodes write is the two Publishing-Contract fields", () => {
    expect(publishSource).toContain(".set({ isPublished: true, publishedAt: now })");
    const updateMatches = publishSource.match(/\.update\(\s*episodes\b/g) ?? [];
    expect(updateMatches.length).toBe(1);
  });

  it("writes are scoped to mapping ids and unpublished rows only", () => {
    expect(publishSource).toContain("inArray(episodes.id, publishable)");
    expect(publishSource).toContain("eq(episodes.isPublished, false)");
  });

  it("locks mappings FOR UPDATE inside the transaction (concurrent safety)", () => {
    expect(publishSource).toContain('.for("update")');
  });

  it("the planHash binds mapping IDs, chapter states and the count (same-count replacement changes it)", () => {
    expect(publishSource).toContain("mappingIds:");
    expect(publishSource).toContain("mappingChapterIds:");
    expect(publishSource).toContain("unpublishedCount:");
  });

  it("mapping integrity is enforced on BOTH sides (preview + apply)", () => {
    expect(publishSource).toContain("MAPPING_NOVEL_MISMATCH:");
    expect(publishSource).toContain("CHAPTER_NOVEL_MISMATCH:");
    expect(publishSource).toContain("CHAPTER_IS_PACKAGE:");
    expect(publishSource).toContain("PUBLISH_MAPPING_INTEGRITY");
  });

  it("novelId agreement is checked across Package, Mapping and Chapter", () => {
    expect(publishSource).toContain("m.novelId !== pkg.novelId");
    expect(publishSource).toContain("c.novelId !== pkg.novelId");
    expect(publishSource).toContain("c.saleMode === \"package\"");
  });

  it("F04: target episodes are locked FOR UPDATE in ascending ID order before the planHash check", () => {
    expect(publishSource).toContain("async function lockEpisodes");
    expect(publishSource).toContain("sortedIds(ids)"); // deterministic ascending order
    expect(publishSource).toContain('.for("update")');
  });

  it("F04: the UPDATE WHERE clause re-checks novelId, saleMode and isPublished (defense-in-depth)", () => {
    expect(publishSource).toContain("eq(episodes.novelId, pkg.novelId)");
    expect(publishSource).toContain('eq(episodes.saleMode, "chapter")');
    expect(publishSource).toContain("eq(episodes.isPublished, false)");
  });

  it("F05: the actor's admin role is re-verified inside the transaction (lockActor)", () => {
    expect(publishSource).toContain("async function lockActor");
    expect(publishSource).toContain('role !== "admin"');
    expect(publishSource).toContain("PUBLISH_NOT_ADMIN");
    expect(publishSource).toContain("LOCK IN SHARE MODE");
  });

  it("F05: the router passes the actor's user ID to the service", () => {
    expect(source).toContain("actorAdminId: ctx.user?.id");
  });
});

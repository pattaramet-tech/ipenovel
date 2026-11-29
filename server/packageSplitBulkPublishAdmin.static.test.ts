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

  it("packageSplitPublishChapters requires the typed confirmation literal", () => {
    expect(procedureBlock("packageSplitPublishChapters")).toContain('z.literal("PUBLISH_PACKAGE_CHAPTERS")');
  });

  it("batch publish choice defaults to Draft (publish: z.boolean().default(false))", () => {
    expect(procedureBlock("packageSplitBatchPreview")).toContain("publish: z.boolean().default(false)");
    expect(procedureBlock("packageSplitBatchApply")).toContain("publish: z.boolean().default(false)");
  });
});

describe("IPE-138-FOLLOWUP-01 packageChapterPublish.service module safety (static)", () => {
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
});

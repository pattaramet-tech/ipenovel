import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * IPE-138-FOLLOWUP-01 / IPE-139-R02..R04 static authorization and safety
 * gate (house style - see accountMergeGuardCoverage.static.test.ts).
 *
 * Static analysis cannot prove runtime enforcement; the integration suite
 * (packageChapterSplitBulkPublish.integration.test.ts) does that with real
 * transactions. What this file pins is the SHAPE of the code, so a later
 * edit cannot silently reintroduce:
 *  - a package-split procedure that is not on `adminProcedure`,
 *  - an optional / optional-chained actor (the R03 fail-open shape),
 *  - an admin decision taken outside the Catalog Write Safety transaction,
 *  - a destructive or duplicating write in the publish module.
 */
const readLf = (relativePath: string) => readFileSync(join(import.meta.dirname, relativePath), "utf8").replace(/\r\n/g, "\n");
const source = readLf("routers.ts");
const publishSource = readLf(join("services", "packageChapterPublish.service.ts"));
const splitSource = readLf(join("services", "packageChapterSplit.service.ts"));

function procedureBlock(name: string): string {
  const start = source.indexOf(`${name}: adminProcedure`);
  expect(start, `${name} must be registered on adminProcedure`).toBeGreaterThan(0);
  const next = source.indexOf("\n      packageSplit", start + 1);
  const end = next > start ? next : source.indexOf("\n      importPackageZip", start + 1);
  return source.slice(start, end > start ? end : undefined);
}

/** Source text of one top-level `export async function name[<T>](...)`. */
function functionBody(name: string, text: string): string {
  const declaration = new RegExp(`export async function ${name}(?:<[^>]*>)?\\(`).exec(text);
  expect(declaration, `${name} must exist`).not.toBeNull();
  const start = declaration!.index;
  const next = text.indexOf("\nexport ", start + 1);
  return text.slice(start, next > start ? next : undefined);
}

/** Drops `//` line comments so an assertion sees CODE, not prose about it. */
function codeOnly(text: string): string {
  return text.replace(/^\s*\/\/.*$/gm, "");
}

describe("package-split procedures are mounted on adminProcedure (static)", () => {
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

describe("IPE-139-R04 F05A/F05B — the actor is the session's user id, never optional (static)", () => {
  const writingProcedures = ["packageSplitBatchApply", "packageSplitPublishChapters", "packageSplitApply"];

  for (const name of writingProcedures) {
    it(`${name} derives the actor from ctx.user.id`, () => {
      const block = procedureBlock(name);
      expect(block).toContain("actorAdminId: ctx.user.id");
    });

    it(`${name} never uses optional chaining on the session user`, () => {
      expect(procedureBlock(name)).not.toContain("ctx.user?.id");
      expect(procedureBlock(name)).not.toContain("ctx.user?.");
    });
  }

  it("the input schemas do not accept a client-supplied actorAdminId (zod strips it; the router sets it after validation)", () => {
    for (const name of writingProcedures) {
      const block = codeOnly(procedureBlock(name));
      const schemaPart = block.slice(0, block.indexOf(".mutation("));
      expect(schemaPart, `${name} input schema`).not.toContain("actorAdminId");
    }
  });

  it("ACTOR_NOT_ADMIN and PUBLISH_NOT_ADMIN both map to FORBIDDEN", () => {
    const start = source.indexOf("function mapPackageSplitError");
    expect(start).toBeGreaterThan(-1);
    const mapperText = source.slice(start, source.indexOf("\n}\n", start));
    expect(mapperText).toContain('case "ACTOR_NOT_ADMIN":');
    expect(mapperText).toContain('case "PUBLISH_NOT_ADMIN":');
    expect(mapperText).toMatch(/case "(ACTOR_NOT_ADMIN|PUBLISH_NOT_ADMIN)":\s*\n\s*case "(PUBLISH_NOT_ADMIN|ACTOR_NOT_ADMIN)":\s*\n\s*return new TRPCError\(\{ code: "FORBIDDEN"/);
  });
});

describe("IPE-139-R04 — fail-closed actor on the publish path (static)", () => {
  const publish = functionBody("publishPackageSplitChapters", publishSource);

  it("actorAdminId is a REQUIRED number in the publish input type", () => {
    expect(publish).toMatch(/actorAdminId:\s*number;/);
    expect(publish).not.toMatch(/actorAdminId\?:/);
  });

  it("the publish has NO optional-actor escape hatch (the R03 fail-open shape is gone)", () => {
    expect(publishSource).not.toMatch(/typeof\s+\w*\.?actorAdminId\s*===\s*["']number["']/);
    expect(publishSource).not.toMatch(/actorAdminId\s*\?\?/);
    expect(publishSource).not.toMatch(/actorAdminId\s*===\s*undefined/);
  });

  it("the write runs inside withAdminPackageSplitWrite with the required actor", () => {
    expect(publish).toContain("withAdminPackageSplitWrite(");
    expect(publish).toMatch(/withAdminPackageSplitWrite\(\s*input\.actorAdminId,\s*input\.packageEpisodeId,\s*"PUBLISH_NOT_ADMIN",/);
    // No transaction of its own: the lock order belongs to the shared helper.
    expect(publishSource).not.toContain(".transaction(");
    expect(publishSource).not.toContain("async function lockActor");
    expect(publishSource).not.toContain("LOCK IN SHARE MODE");
  });

  it("the preview stays read-only (no transaction, no lock, no actor needed)", () => {
    const preview = functionBody("previewPackageSplitPublish", publishSource);
    expect(preview).not.toContain(".transaction(");
    expect(preview).not.toContain(".for(");
    expect(preview).not.toContain(".update(");
    expect(preview).not.toContain(".insert(");
  });
});

describe("IPE-139-R04 — the shared admin transaction (static)", () => {
  const helper = functionBody("withAdminPackageSplitWrite", splitSource);

  it("reuses the existing Catalog Write Safety helper (actor -> novel -> package lock order by construction)", () => {
    expect(splitSource).toContain("import { CatalogAccessError, withCatalogEpisodeWrite } from \"../authz/catalogAccess\";");
    expect(helper).toContain("return await withCatalogEpisodeWrite(");
    expect(helper).toContain("await lockUserRowForUpdate(actorAdminId, tx)");
  });

  it("is fail-closed: a missing or invalid actor id is refused BEFORE the helper runs a statement", () => {
    const guard = helper.indexOf("!Number.isSafeInteger(actorAdminId) || actorAdminId <= 0");
    const helperCall = helper.indexOf("withCatalogEpisodeWrite(");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(helperCall);
    expect(helper).toContain("throw new PackageSplitError(errorCode)");
  });

  it("decides on the LOCKED actor row, admin-only", () => {
    expect(helper).toContain('if (!actor || actor.role !== "admin") throw new PackageSplitError(errorCode);');
  });

  it("never leaks CatalogAccessError out of a package-split call", () => {
    expect(helper).toContain("error instanceof CatalogAccessError");
    expect(helper).toContain('error.code === "NOT_FOUND" ? "PACKAGE_NOT_FOUND" : errorCode');
  });

  it("is used by BOTH admin write paths (single Apply - and Batch Apply through it - and publish)", () => {
    const apply = functionBody("applyPackageSplit", splitSource);
    expect(apply).toMatch(/actorAdminId:\s*number;/);
    expect(apply).toContain('withAdminPackageSplitWrite(\n      actorAdminId,\n      plan.packageEpisodeId,\n      "ACTOR_NOT_ADMIN",');
    const batch = functionBody("applyLegacyPackageBatch", splitSource);
    expect(batch).toMatch(/actorAdminId:\s*number;/);
    expect(batch).toContain("actorAdminId: input.actorAdminId,");
    expect(publishSource).toContain("withAdminPackageSplitWrite(");
  });

  it("leaves the author ZIP-import path untouched (applyPackageSplitInTx takes no actor)", () => {
    const inTx = codeOnly(functionBody("applyPackageSplitInTx", splitSource));
    expect(inTx).not.toContain("actorAdminId");
    expect(inTx).not.toContain("withAdminPackageSplitWrite");
    expect(inTx).not.toContain("lockUserRowForUpdate");
  });
});

describe("IPE-139-R02/R03 publish module safety (static)", () => {
  it("never deletes, never drops/truncates, and never imports notification producers", () => {
    expect(publishSource).not.toMatch(/notifications\//);
    expect(publishSource).not.toMatch(/\b(?:db|tx|handle)\s*\.\s*delete\(|DELETE FROM|DROP TABLE|TRUNCATE/i);
  });

  it("never inserts episodes (UPDATE-only: chapters can never duplicate)", () => {
    expect(publishSource).not.toMatch(/\.insert\(\s*episodes\b/);
  });

  it("its only episodes write is the two Publishing-Contract fields and the first-publication marker", () => {
    // IPE-PLUGIN-002C: publishing is the moment the never-cleared marker
    // (episodes.firstPublishedAt) is stamped. It is derived on the spot and
    // keeps its first value, so this is still a write of publication facts only.
    expect(publishSource).toContain(
      ".set({ isPublished: true, publishedAt: now, firstPublishedAt: sql`coalesce(${episodes.firstPublishedAt}, NOW())` })"
    );
    const updateMatches = publishSource.match(/\.update\(\s*episodes\b/g) ?? [];
    expect(updateMatches.length).toBe(1);
  });

  it("the UPDATE WHERE clause re-checks novelId, saleMode and isPublished", () => {
    expect(publishSource).toContain("eq(episodes.novelId, pkg.novelId)");
    expect(publishSource).toContain('eq(episodes.saleMode, "chapter")');
    expect(publishSource).toContain("eq(episodes.isPublished, false)");
    expect(publishSource).toContain("inArray(episodes.id, publishable)");
  });

  it("locks package, then mappings, then chapters - all before the planHash is computed", () => {
    const publish = functionBody("publishPackageSplitChapters", publishSource);
    const lockPackage = publish.indexOf("await loadPackage(tx, lockedPackage.id, true)");
    const lockMappings = publish.indexOf("await readMappings(tx, pkg.id, true)");
    const lockChapters = publish.indexOf("await readChapters(tx, mappings.map((m) => m.chapterEpisodeId), true)");
    const hash = publish.indexOf("await computePublishPlanHash(tx, pkg, mappings, chapters)");
    expect(lockPackage).toBeGreaterThan(-1);
    expect(lockMappings).toBeGreaterThan(lockPackage);
    expect(lockChapters).toBeGreaterThan(lockMappings);
    expect(hash).toBeGreaterThan(lockChapters);
    expect(publishSource).toContain("return lock ? await query.for(\"update\") : await query;");
    expect(publishSource).toContain(".orderBy(asc(episodes.id))"); // deterministic chapter order
  });

  it("the planHash binds mapping IDs, chapter states and the count", () => {
    expect(publishSource).toContain("mappingIds:");
    expect(publishSource).toContain("mappingChapterIds:");
    expect(publishSource).toContain("unpublishedCount:");
  });

  it("mapping integrity is ALL-OR-NOTHING and shared by preview + apply", () => {
    expect(publishSource).toContain("MAPPING_NOVEL_MISMATCH:");
    expect(publishSource).toContain("CHAPTER_NOVEL_MISMATCH:");
    expect(publishSource).toContain("CHAPTER_IS_PACKAGE:");
    expect(publishSource).toContain("MAPPING_TARGET_MISSING:");
    expect(publishSource).toContain("PUBLISH_MAPPING_INTEGRITY");
    const preview = functionBody("previewPackageSplitPublish", publishSource);
    const publish = functionBody("publishPackageSplitChapters", publishSource);
    expect(preview).toContain("integrityErrors: integrityErrorsOf(");
    expect(publish).toContain("integrityErrorsOf(pkg, mappings, chapters, missing)");
  });
});

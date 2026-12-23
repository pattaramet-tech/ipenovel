import { describe, expect, it } from "vitest";
import { EPISODE_METADATA_COLUMNS } from "./episodeColumns";
import {
  EMPTY_DEPENDENTS,
  EPISODE_METADATA_KEYS,
  EPISODE_TIMESTAMP_KEYS,
  PackageMergeError,
  buildConversionFingerprint,
  buildMergeFingerprint,
  evaluateConversion,
  evaluatePackageMerge,
  evaluatePackageTexts,
  parseDependents,
  serializeDependents,
  serializeEpisodeMetadata,
  sha256Text,
  transferRightUserIds,
  verifySourceSnapshot,
  type ArchiveDependents,
  type ConversionEvaluationInput,
  type MergeEvaluationInput,
  type PackageRowInput,
} from "./packageMerge.domain";

/**
 * IPE-PACK-MERGE-03 - the pure decisions behind the physical archive.
 *
 *   evaluatePackageMerge / evaluatePackageTexts - the Writer Studio blocker,
 *     and that the text rules a conversion re-runs are the merge's own.
 *   evaluateConversion - may a soft merge be archived, on the rows as they are.
 *   serializeEpisodeMetadata / verifySourceSnapshot - a snapshot is whole, and
 *     is the snapshot of THIS record, or nothing is restored from it.
 *   serializeDependents / parseDependents - the removed mappings come back.
 *   transferRightUserIds - who is written a right, and who is not (twice).
 *   the two fingerprints - what each binds.
 */

const NOVEL = 7;
const SOURCE = 10;
const TARGET = 20;

function pack(id: number, episodeNumber: string, numbers: number[], overrides: Partial<PackageRowInput> = {}): PackageRowInput {
  return {
    id,
    novelId: NOVEL,
    episodeNumber,
    title: id === SOURCE ? "แพ็กเก่า" : "แพ็กใหม่",
    price: id === SOURCE ? "9999.00" : "30.00",
    isFree: false,
    isPublished: true,
    saleMode: "package",
    fileUrl: null,
    updatedAt: null,
    content: numbers.map((n) => `บทที่ ${n} ทดสอบ\nเนื้อหา ${n}`).join("\n"),
    ...overrides,
  };
}

const FIFTY = Array.from({ length: 50 }, (_, i) => 451 + i);
const source = () => pack(SOURCE, "9451 - 9500", FIFTY);
const target = () => pack(TARGET, "451 - 500", FIFTY);

const NOBODY = { order: [], wallet: [], gift: [] };
const NO_MAPPINGS = { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false };
const NO_COMMERCE = { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 };
const NO_EDITORIAL = { stages: 0, publishItems: 0 };

function mergeInput(overrides: Partial<MergeEvaluationInput> = {}): MergeEvaluationInput {
  return {
    source: source(),
    target: target(),
    mappings: NO_MAPPINGS,
    owners: { source: NOBODY, target: NOBODY },
    commerce: NO_COMMERCE,
    merges: { sourceActive: false, targetActive: false },
    editorial: NO_EDITORIAL,
    otherPacks: [],
    ...overrides,
  };
}

/** A soft-merged source: still in the catalog, unpublished, exactly what its record says. */
function softSource(): PackageRowInput {
  return { ...source(), isPublished: false };
}

function record(): ConversionEvaluationInput["record"] {
  return {
    id: 900,
    novelId: NOVEL,
    sourceEpisodeId: SOURCE,
    targetEpisodeId: TARGET,
    sourceEpisodeNumber: "9451 - 9500",
    sourceContentSha256: sha256Text(source().content ?? ""),
  };
}

function conversionInput(overrides: Partial<ConversionEvaluationInput> = {}): ConversionEvaluationInput {
  return {
    record: record(),
    source: softSource(),
    target: target(),
    mappings: NO_MAPPINGS,
    owners: { source: NOBODY, target: NOBODY },
    commerce: NO_COMMERCE,
    editorial: NO_EDITORIAL,
    chained: false,
    ...overrides,
  };
}

const codes = (blockers: Array<{ code: string }>) => blockers.map((blocker) => blocker.code);

describe("the Writer Studio blocker - a package the studio still names cannot be removed", () => {
  it.each([
    ["an editorial stage row", { stages: 1, publishItems: 0 }],
    ["a publish-run item", { stages: 0, publishItems: 1 }],
    ["both", { stages: 2, publishItems: 1 }],
  ])("blocks a merge whose source is named by %s", (_, editorial) => {
    const evaluation = evaluatePackageMerge(mergeInput({ editorial }));
    expect(codes(evaluation.blockers)).toEqual(["SOURCE_IN_EDITORIAL_FLOW"]);
    expect(evaluation.blockers[0].detail).toEqual(editorial);
  });

  it("is not raised when the studio names nothing, and needs no `editorial` at all", () => {
    expect(evaluatePackageMerge(mergeInput()).blockers).toEqual([]);
    const { editorial: _dropped, ...withoutEditorial } = mergeInput();
    expect(evaluatePackageMerge(withoutEditorial as MergeEvaluationInput).blockers).toEqual([]);
  });

  it("is bound into the preview fingerprint: a stage row appearing after the preview makes it stale", () => {
    const input = {
      actorAdminId: 99,
      novelId: NOVEL,
      source: { id: SOURCE, episodeNumber: "9451 - 9500", title: "t", price: "1.00", isFree: false, isPublished: true, saleMode: "package", updatedAt: null, contentSha256: "a" },
      target: { id: TARGET, episodeNumber: "451 - 500", title: "t", price: "1.00", isFree: false, isPublished: true, saleMode: "package", updatedAt: null, contentSha256: "b" },
      mappings: { source: [], target: [] },
      owners: { source: NOBODY, target: NOBODY, overlap: [] },
      commerce: NO_COMMERCE,
      coverage: null,
    };
    const clean = buildMergeFingerprint({ ...input, editorial: NO_EDITORIAL });
    const staged = buildMergeFingerprint({ ...input, editorial: { stages: 1, publishItems: 0 } });
    const published = buildMergeFingerprint({ ...input, editorial: { stages: 0, publishItems: 1 } });
    expect(new Set([clean, staged, published]).size).toBe(3);
  });
});

describe("the text rules a conversion re-runs are the merge's own", () => {
  it("evaluates the same texts to the same blockers, warnings and coverage as the merge does", () => {
    // The same price on both sides, so the merge's PRICE_DIFFERS note stays out of the comparison.
    const same = [
      [pack(SOURCE, "9451 - 9500", FIFTY), target()],
      [pack(SOURCE, "451 - 485", FIFTY.slice(0, 35)), target()],
      [source(), pack(TARGET, "451 - 500", FIFTY, { content: target().content?.replace("เนื้อหา 455", "เนื้อหาที่แก้ 455") })],
      [source(), pack(TARGET, "451 - 500", FIFTY.slice(0, 49))],
      [source(), pack(TARGET, "1 - 50", FIFTY)],
    ] as Array<[PackageRowInput, PackageRowInput]>;
    for (const [plainLeft, plainRight] of same) {
      const left = { ...plainLeft, price: "30.00" };
      const right = { ...plainRight, price: "30.00" };
      const whole = evaluatePackageMerge(mergeInput({ source: left, target: right }));
      const texts = evaluatePackageTexts(left, right);
      expect(texts.blockers).toEqual(whole.blockers);
      expect(texts.warnings).toEqual(whole.warnings);
      expect(texts.comparison).toEqual(whole.comparison);
      expect(texts.coverage).toEqual(whole.coverage);
    }
    // The set really does cover a clean pair, an expansion, an edit and two refusals.
    const outcomes = same.map(([left, right]) => {
      const texts = evaluatePackageTexts({ ...left, price: "30.00" }, { ...right, price: "30.00" });
      return [texts.coverage.mode, codes(texts.blockers)].join(":");
    });
    // A target short of chapter 500 is both unproven and mislabelled ("451 - 500" over 49 chapters).
    expect(outcomes).toEqual([
      "same:",
      "expanded:",
      "same:",
      "unverified:HEADING_MISMATCH,TARGET_LABEL_MISMATCH",
      "same:TARGET_LABEL_MISMATCH",
    ]);
    expect(evaluatePackageTexts({ ...same[2][0], price: "30.00" }, { ...same[2][1], price: "30.00" }).coverage.requiresContentConfirmation).toBe(true);
    expect(codes(evaluatePackageTexts({ ...same[4][0], price: "30.00" }, { ...same[4][1], price: "30.00" }).blockers)).toEqual(["TARGET_LABEL_MISMATCH"]);
  });
});

describe("transferRightUserIds - one right per source owner the target does not already cover", () => {
  it("is every distinct source owner who holds no real entitlement to the target, sorted, and nobody twice", () => {
    expect(
      transferRightUserIds(
        { order: [53, 50, 50], wallet: [51, 53], gift: [52] },
        { order: [53, 55], wallet: [], gift: [56] }
      )
    ).toEqual([50, 51, 52]);
  });

  it("is empty when every source owner already holds the target, or when nobody owns the source", () => {
    expect(transferRightUserIds({ order: [53], wallet: [55], gift: [56] }, { order: [53], wallet: [55], gift: [56] })).toEqual([]);
    expect(transferRightUserIds(NOBODY, NOBODY)).toEqual([]);
  });
});

describe("the snapshot of a removed row", () => {
  const EPOCH = 1795000000;

  /** A full source row as the driver returns it, every column present. */
  function row(): Record<string, unknown> {
    const value: Record<string, unknown> = {
      id: SOURCE,
      novelId: NOVEL,
      episodeNumber: "9451 - 9500",
      title: "แพ็กเก่า",
      description: "รายละเอียด",
      isFree: false,
      price: "9999.00",
      fileUrl: "r2p:episodes/10/old.pdf",
      fileSize: 2048,
      fileMimeType: "application/pdf",
      contentFormat: "plain_text",
      saleMode: "package",
      isPublished: true,
      publishedAt: new Date(EPOCH * 1000),
      firstPublishedAt: new Date(EPOCH * 1000),
      draftProvenance: "untracked",
      wordCount: 5000,
      sortOrder: 3,
      createdAt: new Date(EPOCH * 1000),
      updatedAt: new Date(EPOCH * 1000),
    };
    for (const key of EPISODE_METADATA_KEYS) if (value[key] === undefined) value[key] = null;
    return value;
  }
  const epochs = () => ({ publishedAt: EPOCH, firstPublishedAt: null, createdAt: EPOCH, updatedAt: EPOCH });
  const facts = () => ({
    id: 900,
    novelId: NOVEL,
    sourceEpisodeId: SOURCE,
    sourceEpisodeNumber: "9451 - 9500",
    sourceContentSha256: sha256Text("บทที่ 451\nเนื้อหา"),
  });

  function whole() {
    const metadataJson = serializeEpisodeMetadata(row(), epochs());
    const content = "บทที่ 451\nเนื้อหา";
    const dependentsJson = serializeDependents(EMPTY_DEPENDENTS);
    return {
      sourceEpisodeId: SOURCE,
      metadataJson,
      metadataSha256: sha256Text(metadataJson),
      content,
      contentSha256: sha256Text(content),
      dependentsJson,
      dependentsSha256: sha256Text(dependentsJson),
    };
  }

  it("carries every column of the table but the text, in table order, with each timestamp as the database's epoch", () => {
    const metadata = JSON.parse(whole().metadataJson);
    expect(Object.keys(metadata)).toEqual(Object.keys(EPISODE_METADATA_COLUMNS));
    expect(metadata).toMatchObject({
      id: SOURCE,
      price: "9999.00",
      // The flag is the number the row holds, not how a driver maps it.
      isFree: 0,
      isPublished: 1,
      publishedAt: { epoch: EPOCH, iso: new Date(EPOCH * 1000).toISOString() },
      // NULL stays NULL: a legacy row with no marker is restored with no marker.
      firstPublishedAt: null,
    });
    for (const key of EPISODE_TIMESTAMP_KEYS) expect(metadata[key] === null || typeof metadata[key].epoch === "number", key).toBe(true);
  });

  it("is the same bytes for the same row, whatever order the caller built the row in", () => {
    const reversed = Object.fromEntries(Object.entries(row()).reverse());
    expect(serializeEpisodeMetadata(reversed, epochs())).toBe(serializeEpisodeMetadata(row(), epochs()));
  });

  it("verifies whole, and hands back the metadata and the text to restore", () => {
    const snapshot = whole();
    const verified = verifySourceSnapshot(snapshot, facts());
    expect(verified).toEqual({
      sourceEpisodeId: SOURCE,
      novelId: NOVEL,
      episodeNumber: "9451 - 9500",
      metadata: JSON.parse(snapshot.metadataJson),
      content: "บทที่ 451\nเนื้อหา",
    });
  });

  it.each([
    ["the metadata was edited", (s: ReturnType<typeof whole>) => { s.metadataJson = s.metadataJson.replace("แพ็กเก่า", "แพ็กใหม่"); }],
    ["the text was edited", (s: ReturnType<typeof whole>) => { s.content = `${s.content} `; }],
    ["the dependents were edited", (s: ReturnType<typeof whole>) => { s.dependentsJson = s.dependentsJson.replace("1", "2"); }],
    ["the metadata is not JSON", (s: ReturnType<typeof whole>) => { s.metadataJson = "{"; }],
    ["the metadata is an array", (s: ReturnType<typeof whole>) => { s.metadataJson = "[]"; s.metadataSha256 = sha256Text("[]"); }],
    ["a column the table has is missing", (s: ReturnType<typeof whole>) => {
      const parsed = JSON.parse(s.metadataJson);
      delete parsed.sortOrder;
      s.metadataJson = JSON.stringify(parsed);
      s.metadataSha256 = sha256Text(s.metadataJson);
    }],
    ["a timestamp is not a whole epoch", (s: ReturnType<typeof whole>) => {
      const parsed = JSON.parse(s.metadataJson);
      parsed.createdAt = { epoch: 1.5, iso: "x" };
      s.metadataJson = JSON.stringify(parsed);
      s.metadataSha256 = sha256Text(s.metadataJson);
    }],
    ["a timestamp is a bare string", (s: ReturnType<typeof whole>) => {
      const parsed = JSON.parse(s.metadataJson);
      parsed.updatedAt = "2026-12-22T10:00:00.000Z";
      s.metadataJson = JSON.stringify(parsed);
      s.metadataSha256 = sha256Text(s.metadataJson);
    }],
    ["the row's id disagrees with the record", (s: ReturnType<typeof whole>) => {
      const parsed = JSON.parse(s.metadataJson);
      parsed.id = SOURCE + 1;
      s.metadataJson = JSON.stringify(parsed);
      s.metadataSha256 = sha256Text(s.metadataJson);
    }],
    ["the snapshot's own id column disagrees", (s: ReturnType<typeof whole>) => { s.sourceEpisodeId = SOURCE + 1; }],
    ["the row's label disagrees with the record", (s: ReturnType<typeof whole>) => {
      const parsed = JSON.parse(s.metadataJson);
      parsed.episodeNumber = "451 - 500";
      s.metadataJson = JSON.stringify(parsed);
      s.metadataSha256 = sha256Text(s.metadataJson);
    }],
    ["the text disagrees with the record's own hash", (s: ReturnType<typeof whole>) => { s.content = "บทที่ 451\nเนื้อหาอื่น"; s.contentSha256 = sha256Text(s.content); }],
  ])("is refused as damaged when %s - even when the hashes were recomputed to agree with the edit", (_, damage) => {
    const snapshot = whole();
    damage(snapshot);
    expect(() => verifySourceSnapshot(snapshot, facts())).toThrow(PackageMergeError);
    expect(() => verifySourceSnapshot(snapshot, facts())).toThrow("UNDO_SNAPSHOT_DAMAGED");
  });

  it("is refused as damaged when it belongs to another record's novel", () => {
    expect(() => verifySourceSnapshot(whole(), { ...facts(), novelId: NOVEL + 1 })).toThrow("UNDO_SNAPSHOT_DAMAGED");
  });

  it("round-trips the removed mappings, by id, in a fixed order", () => {
    const dependents: ArchiveDependents = {
      version: 1,
      mappings: [
        { id: 502, novelId: NOVEL, packageEpisodeId: SOURCE, chapterEpisodeId: 63, sortOrder: 63, derivation: "episode_number_range", createdAt: { epoch: EPOCH, iso: new Date(EPOCH * 1000).toISOString() } },
        { id: 501, novelId: NOVEL, packageEpisodeId: SOURCE, chapterEpisodeId: 62, sortOrder: 62, derivation: "manual", createdAt: null },
      ],
    };
    const dependentsJson = serializeDependents(dependents);
    // The order of the store never depends on the order of the read.
    expect(serializeDependents({ ...dependents, mappings: [...dependents.mappings].reverse() })).toBe(dependentsJson);
    const parsed = parseDependents({ dependentsJson, dependentsSha256: sha256Text(dependentsJson) });
    expect(parsed.mappings.map((row) => row.id)).toEqual([501, 502]);
    expect(parsed.mappings[0]).toEqual({ id: 501, novelId: NOVEL, packageEpisodeId: SOURCE, chapterEpisodeId: 62, sortOrder: 62, derivation: "manual", createdAt: null });
    expect(parsed.mappings[1].createdAt).toEqual({ epoch: EPOCH, iso: new Date(EPOCH * 1000).toISOString() });
  });

  it.each([
    ["the hash does not match", "x", "{\"version\":1,\"mappings\":[]}"],
    ["it is not JSON", sha256Text("{"), "{"],
    ["it carries an unknown version", sha256Text("{\"version\":2,\"mappings\":[]}"), "{\"version\":2,\"mappings\":[]}"],
    ["a mapping row is short", sha256Text("{\"version\":1,\"mappings\":[[1,2,3]]}"), "{\"version\":1,\"mappings\":[[1,2,3]]}"],
    ["a mapping id is not a whole number", sha256Text("{\"version\":1,\"mappings\":[[1.5,7,10,61,61,\"d\",null]]}"), "{\"version\":1,\"mappings\":[[1.5,7,10,61,61,\"d\",null]]}"],
  ])("refuses dependents when %s", (_, dependentsSha256, dependentsJson) => {
    expect(() => parseDependents({ dependentsJson, dependentsSha256 })).toThrow("UNDO_SNAPSHOT_DAMAGED");
  });
});

describe("evaluateConversion - may a soft merge be archived on the rows as they are now", () => {
  it("allows a sound soft merge: the source is exactly what was merged, unpublished, and still covered", () => {
    const evaluation = evaluateConversion(conversionInput());
    expect(evaluation.blockers).toEqual([]);
    expect(evaluation.coverage).toMatchObject({ mode: "same", requiresExpansionConfirmation: false, requiresContentConfirmation: false });
  });

  it.each([
    ["its text was edited", { source: { ...softSource(), content: `${softSource().content} ` } }],
    ["it was relabelled", { source: { ...softSource(), episodeNumber: "451 - 500" } }],
    ["it was republished", { source: source() }],
    ["it is another row", { source: { ...softSource(), id: SOURCE + 1 } }],
    ["it moved to another novel", { source: { ...softSource(), novelId: NOVEL + 1 } }],
  ])("refuses a source whose %s since the merge", (_, override) => {
    expect(codes(evaluateConversion(conversionInput(override)).blockers)).toEqual(["SOURCE_CHANGED_SINCE_MERGE"]);
  });

  it.each([
    ["is gone", { source: null }, "SOURCE_MISSING"],
    ["is not a package", { source: { ...softSource(), saleMode: "chapter" } }, "SOURCE_NOT_PACKAGE"],
  ])("refuses a source that %s", (_, override, code) => {
    expect(codes(evaluateConversion(conversionInput(override)).blockers)).toContain(code);
  });

  it.each([
    ["unpublished", { target: { ...target(), isPublished: false } }, "TARGET_NOT_PUBLISHED"],
    ["gone", { target: null }, "TARGET_MISSING"],
    ["another row", { target: { ...target(), id: TARGET + 1 } }, "NOVEL_MISMATCH"],
  ])("refuses a target that was %s since the merge", (_, override, code) => {
    expect(codes(evaluateConversion(conversionInput(override)).blockers)).toContain(code);
  });

  it("refuses a target that no longer holds every source chapter - the proof is made again, never inherited", () => {
    const evaluation = evaluateConversion(conversionInput({ target: pack(TARGET, "451 - 500", FIFTY.slice(0, 49)) }));
    expect(codes(evaluation.blockers)).toContain("HEADING_MISMATCH");
    expect(evaluation.coverage).toMatchObject({ mode: "unverified", missing: ["500"] });
  });

  it("asks again for an affirmation an expansion calls for", () => {
    const expansion = pack(SOURCE, "451 - 485", FIFTY.slice(0, 35));
    const evaluation = evaluateConversion(
      conversionInput({
        source: { ...expansion, isPublished: false },
        // The record says what was merged: the thirty-five chapters, under their own label.
        record: { ...record(), sourceEpisodeNumber: "451 - 485", sourceContentSha256: sha256Text(expansion.content ?? "") },
      })
    );
    expect(evaluation.blockers).toEqual([]);
    expect(evaluation.coverage).toMatchObject({ mode: "expanded", requiresExpansionConfirmation: true });
  });

  it("refuses a target whose label no longer agrees with its own headings", () => {
    expect(codes(evaluateConversion(conversionInput({ target: pack(TARGET, "1 - 50", FIFTY) })).blockers)).toContain("TARGET_LABEL_MISMATCH");
  });

  it.each([
    ["a still-pending order", { commerce: { ...NO_COMMERCE, pendingOrders: 1 } }, "PENDING_ORDERS"],
    ["an open upgrade quote", { commerce: { ...NO_COMMERCE, pendingUpgrades: 1 } }, "PENDING_UPGRADES"],
    ["a Writer Studio stage row", { editorial: { stages: 1, publishItems: 0 } }, "SOURCE_IN_EDITORIAL_FLOW"],
    ["a publish-run item", { editorial: { stages: 0, publishItems: 1 } }, "SOURCE_IN_EDITORIAL_FLOW"],
    ["mappings that no longer match", { mappings: { source: [61], target: [61, 62], sourceMappedAsChapter: false, targetMappedAsChapter: false } }, "UNSAFE_MAPPINGS"],
    ["another active merge on either package", { chained: true }, "SOURCE_ALREADY_MERGED"],
  ])("refuses to archive the soft record during %s", (_, override, code) => {
    expect(codes(evaluateConversion(conversionInput(override)).blockers)).toContain(code);
  });

  it("counts who would be granted a right, and warns about cart lines and a price difference without deciding on them", () => {
    const evaluation = evaluateConversion(
      conversionInput({
        source: { ...softSource(), price: "9999.00" },
        owners: { source: { order: [50], wallet: [51], gift: [52] }, target: { order: [52], wallet: [], gift: [] } },
        commerce: { ...NO_COMMERCE, cartLines: 2 },
      })
    );
    expect(evaluation.blockers).toEqual([]);
    expect(evaluation.effect).toMatchObject({ overlap: 1, newRights: 2 });
    expect(evaluation.warnings.map((warning) => warning.code)).toEqual(["SOURCE_LABEL_MISMATCH", "PRICE_DIFFERS", "CART_LINES"]);
  });
});

describe("the conversion fingerprint", () => {
  const input = () => ({
    recordId: 900,
    actorAdminId: 99,
    novelId: NOVEL,
    source: { id: SOURCE, episodeNumber: "9451 - 9500", title: "t", price: "1.00", isFree: false, isPublished: false, saleMode: "package", updatedAt: null, contentSha256: "a" },
    target: { id: TARGET, episodeNumber: "451 - 500", title: "t", price: "1.00", isFree: false, isPublished: true, saleMode: "package", updatedAt: null, contentSha256: "b" },
    mappings: { source: [], target: [] },
    owners: { source: NOBODY, target: NOBODY, overlap: [] },
    commerce: NO_COMMERCE,
    editorial: NO_EDITORIAL,
    coverage: null,
  });

  it("binds the record, the actor, the rows and the studio rows - and is never a merge fingerprint", () => {
    const base = buildConversionFingerprint(input());
    expect(base).toMatch(/^[a-f0-9]{64}$/);
    expect(buildConversionFingerprint({ ...input(), recordId: 901 })).not.toBe(base);
    expect(buildConversionFingerprint({ ...input(), actorAdminId: 100 })).not.toBe(base);
    expect(buildConversionFingerprint({ ...input(), source: { ...input().source, contentSha256: "c" } })).not.toBe(base);
    expect(buildConversionFingerprint({ ...input(), target: { ...input().target, contentSha256: "c" } })).not.toBe(base);
    expect(buildConversionFingerprint({ ...input(), editorial: { stages: 1, publishItems: 0 } })).not.toBe(base);
    expect(buildConversionFingerprint({ ...input(), owners: { ...input().owners, overlap: [5] } })).not.toBe(base);
    expect(buildConversionFingerprint(input())).toBe(base);
    // The same rows as a MERGE preview hash to something else: a conversion is not a merge.
    const { recordId, actorAdminId, novelId, source, target, mappings, owners, commerce, editorial, coverage } = input();
    expect(buildMergeFingerprint({ latestMergeId: recordId, actorAdminId, novelId, source, target, mappings, owners, commerce, editorial, coverage })).not.toBe(base);
  });
});

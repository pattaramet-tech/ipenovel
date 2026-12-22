import { describe, expect, it } from "vitest";
import {
  buildMergeFingerprint,
  comparePackages,
  decideMergeProtection,
  evaluatePackageMerge,
  extractHeadings,
  labelBounds,
  labelMatchesHeadings,
  ownershipEffect,
  sha256Text,
  type MergeEvaluationInput,
  type PackageRowInput,
} from "./packageMerge.domain";

/**
 * IPE-PACK-MERGE-01 - the decision layer, with no database. The fixture is
 * the real case: OLD "9451 - 9500" whose text really holds headings 451..500,
 * and NEW "451 - 500" holding the same fifty chapters.
 */

function packContent(from = 451, count = 50): string {
  return Array.from({ length: count }, (_, i) => `บทที่ ${from + i} การทดสอบ\nเนื้อหาสำหรับการทดสอบ ${from + i}`).join("\n\n");
}

const NOW = new Date("2026-12-22T10:00:00.000Z");

function pack(overrides: Partial<PackageRowInput> = {}): PackageRowInput {
  return {
    id: 1,
    novelId: 7,
    episodeNumber: "451 - 500",
    title: "แพ็ก 451 - 500",
    price: "30.00",
    isFree: false,
    isPublished: true,
    saleMode: "package",
    fileUrl: null,
    content: packContent(),
    updatedAt: NOW,
    ...overrides,
  };
}

function input(overrides: Partial<MergeEvaluationInput> = {}): MergeEvaluationInput {
  return {
    source: pack({ id: 10, episodeNumber: "9451 - 9500", title: "แพ็กเก่า", price: "9999.00" }),
    target: pack({ id: 20 }),
    mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
    owners: { source: { order: [1, 2], wallet: [3], gift: [4] }, target: { order: [2, 5], wallet: [], gift: [] } },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
    merges: { sourceActive: false, targetActive: false },
    otherPacks: [],
    ...overrides,
  };
}

const codes = (issues: Array<{ code: string }>) => issues.map((issue) => issue.code);

describe("extractHeadings - the real headings of a package text", () => {
  it("reads the fifty Thai headings the way the reader TOC does, in order", () => {
    const headings = extractHeadings(packContent());
    expect(headings.numbers).toHaveLength(50);
    expect(headings.first).toBe("451");
    expect(headings.last).toBe("500");
    expect(headings.min).toBe(451);
    expect(headings.max).toBe(500);
    expect(headings.allIntegers).toBe(true);
  });

  it("tolerates a byte-order mark and zero padding; a text without headings has none", () => {
    expect(extractHeadings("\uFEFFบทที่ 0451 แรก\nเนื้อเรื่อง").numbers).toEqual(["451"]);
    expect(extractHeadings("เนื้อเรื่องล้วน ๆ ไม่มีหัวบท").numbers).toEqual([]);
    expect(extractHeadings(null).numbers).toEqual([]);
  });
});

describe("labelBounds / labelMatchesHeadings", () => {
  it("parses a numeric range and nothing else", () => {
    expect(labelBounds("451 - 500")).toEqual({ start: 451, end: 500 });
    expect(labelBounds("บทที่ 0451 - 500")).toEqual({ start: 451, end: 500 });
    expect(labelBounds("451")).toBeNull();
    expect(labelBounds("แพ็กพิเศษ")).toBeNull();
    expect(labelBounds("500 - 451")).toBeNull();
  });

  it("a label agrees with its text only when the range and the chapter count both match", () => {
    expect(labelMatchesHeadings(labelBounds("451 - 500"), extractHeadings(packContent()))).toBe(true);
    // The retired duplicate: the label says something else than the text holds.
    expect(labelMatchesHeadings(labelBounds("9451 - 9500"), extractHeadings(packContent()))).toBe(false);
    // "451 - 500" over 49 chapters announces a chapter that is not there.
    expect(labelMatchesHeadings(labelBounds("451 - 500"), extractHeadings(packContent(451, 49)))).toBe(false);
    expect(labelMatchesHeadings(null, extractHeadings(packContent()))).toBe(false);
  });
});

describe("comparePackages", () => {
  it("the renamed duplicate compares as the same package", () => {
    const comparison = comparePackages(pack({ id: 10, episodeNumber: "9451 - 9500" }), pack({ id: 20 }));
    expect(comparison.headingSetsIdentical).toBe(true);
    expect(comparison.headingOrderIdentical).toBe(true);
    expect(comparison.contentIdentical).toBe(true);
    expect(comparison.missingInTarget).toEqual([]);
    expect(comparison.extraInTarget).toEqual([]);
    expect(comparison.sourceLabelMatchesHeadings).toBe(false);
    expect(comparison.targetLabelMatchesHeadings).toBe(true);
    expect(comparison.sourceContentSha256).toBe(comparison.targetContentSha256);
  });

  it("same headings with corrected prose is reported, not confused with a different package", () => {
    const corrected = pack({ id: 20, content: packContent().replace("การทดสอบ 455", "การทดสอบที่แก้แล้ว") });
    const comparison = comparePackages(pack({ id: 10 }), corrected);
    expect(comparison.headingSetsIdentical).toBe(true);
    expect(comparison.contentIdentical).toBe(false);
    expect(comparison.contentIdenticalIgnoringWhitespace).toBe(false);
  });

  it("whitespace-only differences are not content differences", () => {
    const reflowed = pack({ id: 20, content: packContent().replace(/\n/g, "\r\n") + "\n\n" });
    const comparison = comparePackages(pack({ id: 10 }), reflowed);
    expect(comparison.contentIdentical).toBe(false);
    expect(comparison.contentIdenticalIgnoringWhitespace).toBe(true);
  });

  it("a package with other chapters is a different package", () => {
    const comparison = comparePackages(pack({ id: 10 }), pack({ id: 20, content: packContent(452, 50) }));
    expect(comparison.headingSetsIdentical).toBe(false);
    expect(comparison.missingInTarget).toEqual(["451"]);
    expect(comparison.extraInTarget).toEqual(["501"]);
  });
});

describe("evaluatePackageMerge - the renamed duplicate", () => {
  const evaluation = evaluatePackageMerge(input());

  it("may be merged: the fifty real headings decide, the wrong label on the way out is only reported", () => {
    expect(evaluation.blockers).toEqual([]);
    expect(evaluation.warnings.map((warning) => warning.code)).toEqual(["SOURCE_LABEL_MISMATCH", "PRICE_DIFFERS"]);
    expect(evaluation.comparison?.headingCount).toEqual({ source: 50, target: 50 });
  });

  it("counts who gains what without granting anybody twice", () => {
    // Source owners 1,2,3,4; 2 already owns the target as well.
    expect(evaluation.effect).toMatchObject({
      source: { orders: 2, wallet: 1, gifts: 1, totalOwners: 4 },
      target: { orders: 2, wallet: 0, gifts: 0, totalOwners: 2 },
      overlap: 1,
      newRights: 3,
    });
    expect(evaluation.effect?.overlapIds).toEqual([2]);
  });

  it("a reader holding the source through two channels is one owner, and so is the overlap", () => {
    const effect = ownershipEffect({ order: [1, 1, 2], wallet: [2], gift: [1] }, { order: [1], wallet: [1], gift: [] });
    expect(effect.source.totalOwners).toBe(2);
    expect(effect.overlap).toBe(1);
    expect(effect.newRights).toBe(1);
  });
});

describe("evaluatePackageMerge - fails closed", () => {
  const blockedWith = (overrides: Partial<MergeEvaluationInput>, ...expected: string[]) => {
    const evaluation = evaluatePackageMerge(input(overrides));
    for (const code of expected) expect(evaluation.blockers.map((b) => b.code), code).toContain(code);
    return evaluation;
  };

  it("a draft on either side", () => {
    blockedWith({ source: pack({ id: 10, episodeNumber: "9451 - 9500", isPublished: false }) }, "SOURCE_NOT_PUBLISHED");
    blockedWith({ target: pack({ id: 20, isPublished: false }) }, "TARGET_NOT_PUBLISHED");
  });

  it("missing or blank content on either side", () => {
    blockedWith({ source: pack({ id: 10, episodeNumber: "9451 - 9500", content: null }) }, "SOURCE_MISSING_CONTENT");
    blockedWith({ target: pack({ id: 20, content: "  \n " }) }, "TARGET_MISSING_CONTENT");
  });

  it("a text without parseable headings proves nothing", () => {
    blockedWith({ source: pack({ id: 10, episodeNumber: "9451 - 9500", content: "เนื้อเรื่องไม่มีหัวบท" }) }, "SOURCE_NO_HEADINGS");
    blockedWith({ target: pack({ id: 20, content: "เนื้อเรื่องไม่มีหัวบท" }) }, "TARGET_NO_HEADINGS");
  });

  it("any heading mismatch, including a target that is merely a superset", () => {
    blockedWith({ target: pack({ id: 20, content: packContent(451, 51) }) }, "HEADING_MISMATCH");
    blockedWith({ source: pack({ id: 10, episodeNumber: "9451 - 9500", content: packContent(451, 49) }) }, "HEADING_MISMATCH");
  });

  it("a target whose own label disagrees with its real headings", () => {
    blockedWith({ target: pack({ id: 20, episodeNumber: "450 - 500" }) }, "TARGET_LABEL_MISMATCH");
    blockedWith({ target: pack({ id: 20, episodeNumber: "แพ็กพิเศษ" }) }, "TARGET_LABEL_MISMATCH");
    // But the identical wrong label on the source stays a warning.
    const sourceMislabeled = evaluatePackageMerge(input({ source: pack({ id: 10, episodeNumber: "9450 - 9500" }) }));
    expect(sourceMislabeled.blockers).toEqual([]);
    expect(codes(sourceMislabeled.warnings)).toContain("SOURCE_LABEL_MISMATCH");
  });

  it("same episode, other novel, or not a package", () => {
    expect(codes(evaluatePackageMerge(input({ target: pack({ id: 10 }) })).blockers)).toContain("SAME_EPISODE");
    blockedWith({ target: pack({ id: 20, novelId: 8 }) }, "NOVEL_MISMATCH");
    blockedWith({ source: pack({ id: 10, episodeNumber: "9451 - 9500", saleMode: "chapter" }) }, "SOURCE_NOT_PACKAGE");
    blockedWith({ target: pack({ id: 20, saleMode: "chapter" }) }, "TARGET_NOT_PACKAGE");
    blockedWith({ source: null }, "SOURCE_MISSING");
    blockedWith({ target: null }, "TARGET_MISSING");
  });

  it("chapter mappings that would take chapters away from source owners", () => {
    blockedWith({ mappings: { source: [101, 102], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false } }, "UNSAFE_MAPPINGS");
    blockedWith({ mappings: { source: [101], target: [103], sourceMappedAsChapter: false, targetMappedAsChapter: false } }, "UNSAFE_MAPPINGS");
    blockedWith({ mappings: { source: [], target: [], sourceMappedAsChapter: true, targetMappedAsChapter: false } }, "UNSAFE_MAPPINGS");
    // The same chapter rows on both sides keep every right.
    expect(
      evaluatePackageMerge(input({ mappings: { source: [102, 101], target: [101, 102], sourceMappedAsChapter: false, targetMappedAsChapter: false } })).blockers
    ).toEqual([]);
  });

  it("commerce still in flight on the source", () => {
    blockedWith({ commerce: { pendingOrders: 1, pendingUpgrades: 0, cartLines: 0 } }, "PENDING_ORDERS");
    blockedWith({ commerce: { pendingOrders: 0, pendingUpgrades: 2, cartLines: 0 } }, "PENDING_UPGRADES");
    // A stale cart line is not money in flight: reported, never a blocker.
    const cart = evaluatePackageMerge(input({ commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 3 } }));
    expect(cart.blockers).toEqual([]);
    expect(codes(cart.warnings)).toContain("CART_LINES");
  });

  it("chains and cycles: neither package may already take part in an active merge", () => {
    blockedWith({ merges: { sourceActive: true, targetActive: false } }, "SOURCE_ALREADY_MERGED");
    blockedWith({ merges: { sourceActive: false, targetActive: true } }, "TARGET_ALREADY_MERGED");
  });

  it("another package with an overlapping label is reported and left alone", () => {
    const evaluation = evaluatePackageMerge(input({ otherPacks: [{ id: 30, episodeNumber: "491 - 540" }, { id: 40, episodeNumber: "501 - 550" }] }));
    expect(evaluation.blockers).toEqual([]);
    const warning = evaluation.warnings.find((w) => w.code === "OTHER_PACKS_OVERLAP");
    expect(warning?.detail).toMatchObject({ episodeIds: [30], count: 1 });
  });

  it("warnings carry no package text", () => {
    const { warnings, blockers } = evaluatePackageMerge(input());
    for (const issue of [...warnings, ...blockers]) {
      expect(JSON.stringify(issue)).not.toContain("เนื้อหาสำหรับการทดสอบ");
    }
  });
});

describe("buildMergeFingerprint - binds exactly what was confirmed", () => {
  const row = (id: number) => ({
    id,
    episodeNumber: id === 10 ? "9451 - 9500" : "451 - 500",
    title: `แพ็ก ${id}`,
    price: id === 10 ? "9999.00" : "30.00",
    isFree: false,
    isPublished: true,
    saleMode: "package",
    updatedAt: NOW.getTime(),
    contentSha256: sha256Text(packContent()),
  });
  const base = () => ({
    actorAdminId: 99,
    novelId: 7,
    source: row(10),
    target: row(20),
    mappings: { source: [5, 6], target: [6, 5] },
    owners: {
      source: { order: [2, 1], wallet: [3], gift: [] },
      target: { order: [2, 5], wallet: [], gift: [] },
      overlap: [2],
    },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
  });

  it("is stable across input order and 64 hex characters", () => {
    const a = buildMergeFingerprint(base());
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    const reordered = base();
    reordered.owners.source.order = [1, 2];
    reordered.owners.target.order = [5, 2];
    reordered.mappings.source = [6, 5];
    expect(buildMergeFingerprint(reordered)).toBe(a);
  });

  it("moves with anything the administrator saw or confirmed", () => {
    const a = buildMergeFingerprint(base());
    const changed = (patch: (b: ReturnType<typeof base>) => void) => {
      const next = base();
      patch(next);
      expect(buildMergeFingerprint(next), "fingerprint must change").not.toBe(a);
    };
    changed((b) => { b.actorAdminId = 100; });
    changed((b) => { b.source.contentSha256 = "0".repeat(64); });
    changed((b) => { b.source.updatedAt = NOW.getTime() + 1; });
    changed((b) => { b.target.price = "25.00"; });
    changed((b) => { b.owners.source.order.push(7); });
    // A reader who buys the target after the preview changes the overlap picture.
    changed((b) => { b.owners.target.order.push(8); });
    changed((b) => { b.owners.overlap = [2, 3]; });
    changed((b) => { b.mappings.source = [5]; });
    changed((b) => { b.commerce.pendingUpgrades = 1; });
  });
});

describe("decideMergeProtection - what later catalog writes may do", () => {
  const asSource = { recordId: 1, role: "source" as const, otherEpisodeId: 20 };
  const asTarget = { recordId: 1, role: "target" as const, otherEpisodeId: 10 };

  it("an episode outside every merge is free to change", () => {
    expect(decideMergeProtection(undefined, { kind: "delete" })).toBe("allow");
    expect(decideMergeProtection(undefined, { kind: "update", data: { isPublished: false } })).toBe("allow");
  });

  it("the archived source can never be edited, republished or deleted", () => {
    expect(decideMergeProtection(asSource, { kind: "delete" })).toBe("blocked_source");
    expect(decideMergeProtection(asSource, { kind: "update", data: { isPublished: true } })).toBe("blocked_source");
    expect(decideMergeProtection(asSource, { kind: "update", data: { content: "x" } })).toBe("blocked_source");
    expect(decideMergeProtection(asSource, { kind: "update", data: {} })).toBe("blocked_source");
  });

  it("the target may not be deleted, hidden or turned into another package", () => {
    expect(decideMergeProtection(asTarget, { kind: "delete" })).toBe("blocked_target");
    expect(decideMergeProtection(asTarget, { kind: "update", data: { isPublished: false } })).toBe("blocked_target");
    expect(decideMergeProtection(asTarget, { kind: "update", data: { episodeNumber: "451 - 501" } })).toBe("blocked_target");
    expect(decideMergeProtection(asTarget, { kind: "update", data: { saleMode: "chapter" } })).toBe("blocked_target");
    expect(decideMergeProtection(asTarget, { kind: "update", data: { novelId: 8 } })).toBe("blocked_target");
  });

  it("the target may be corrected: text, title, price, and an identity column that does not change", () => {
    expect(decideMergeProtection(asTarget, { kind: "update", data: { content: packContent() + "\nfixed", price: "25.00", title: "t" } }, { episodeNumber: "451 - 500" })).toBe("allow");
    for (const content of ["", null, "fixed", packContent(452, 49), packContent(451, 49), packContent() + "\nบทที่ 500 ซ้ำ\ntext"]) {
      expect(decideMergeProtection(asTarget, { kind: "update", data: { content } }, { episodeNumber: "451 - 500" })).toBe("blocked_target");
    }
    expect(decideMergeProtection(asTarget, { kind: "update", data: { saleMode: "package" } }, { saleMode: "package" })).toBe("allow");
    // Without the current row the helper cannot tell a change from a no-op.
    expect(decideMergeProtection(asTarget, { kind: "update", data: { saleMode: "package" } })).toBe("blocked_target");
  });
});

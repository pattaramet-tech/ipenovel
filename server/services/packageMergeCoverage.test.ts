import { describe, expect, it } from "vitest";
import {
  assertCoverageConfirmations,
  evaluatePackageMerge,
  judgeCoverage,
  type PackageChapter,
  type PackageRowInput,
} from "./packageMerge.domain";

/**
 * IPE-PACK-MERGE-02 - the chapter coverage: how the source's chapters are
 * proven present in the target, and what may be affirmed about them.
 *
 * judgeCoverage is driven with plain chapter lists, so each proof is seen on
 * its own; the whole evaluation is driven with package rows where the text
 * decides (the inline "#N" marker, empty chapters, what the blocker says).
 * Chapter numbers only ever travel - never package text.
 */

/** What execute is handed when the administrator affirmed nothing. */
const NO_AFFIRMATION = { expansion: false, contentChange: false };
/** What a coverage that calls for no affirmation reports. */
const AFFIRMS_NOTHING = { requiresExpansionConfirmation: false, requiresContentConfirmation: false };

/** The code a refusal names, or null when nothing was thrown. */
function refusal(run: () => void): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

/** What the retired duplicate is usually called - a label that agrees with nothing. */
const OLD_LABEL = "9451 - 9500";

function chapters(...entries: ReadonlyArray<readonly [number, string]>): PackageChapter[] {
  return entries.map(([number, body]) => ({ number: String(number), body }));
}

const text = (entries: ReadonlyArray<readonly [number, string]>): string =>
  entries.map(([number, body]) => `บทที่ ${number} ทดสอบ\n${body}`).join("\n\n");

const range = (from: number, to: number): Array<[number, string]> =>
  Array.from({ length: to - from + 1 }, (_, i) => [from + i, `เนื้อหา ของบท ${from + i}`] as [number, string]);

/** `count` chapters numbered from `first`, carrying the text of chapters `bodyFirst..` - the same text, renumbered. */
const renumbered = (count: number, first: number, bodyFirst: number): PackageChapter[] =>
  Array.from({ length: count }, (_, i) => ({ number: String(first + i), body: `เนื้อหา ของบท ${bodyFirst + i}` }));

const codes = (issues: Array<{ code: string }>) => issues.map((issue) => issue.code);

describe("judgeCoverage - the same chapter numbers", () => {
  it("every chapter is paired with its own number, and nothing is asked for", () => {
    const { coverage, unverified, edited } = judgeCoverage(chapters(...range(451, 500)), chapters(...range(451, 500)));
    expect(coverage).toMatchObject({ mode: "same", requiresExpansionConfirmation: false, requiresContentConfirmation: false, missing: [], extra: [] });
    expect(coverage.matches).toHaveLength(50);
    expect(coverage.matches.every((match) => match.source === match.target && match.bodyEqual)).toBe(true);
    expect(unverified).toBeNull();
    expect(edited).toEqual([]);
  });

  it("edited prose under the same number is listed and is the one thing the content affirmation is about", () => {
    const target = chapters(...range(451, 500));
    target[4].body = "เนื้อหา บท 455 ฉบับแก้ไข";
    const { coverage, edited } = judgeCoverage(chapters(...range(451, 500)), target);
    expect(coverage).toMatchObject({ mode: "same", requiresContentConfirmation: true, requiresExpansionConfirmation: false });
    expect(edited).toEqual(["455"]);
    expect(coverage.matches.filter((match) => !match.bodyEqual)).toEqual([{ source: "455", target: "455", bodyEqual: false }]);
  });

  it.each([
    ["two chapters trade places", [[451, "เนื้อหา ของบท 452"], [452, "เนื้อหา ของบท 451"], [453, "เนื้อหา ของบท 453"]]],
    ["a chapter gone and the rest shifted up", [[451, "เนื้อหา ของบท 451"], [452, "เนื้อหา ของบท 453"], [453, "เนื้อหาใหม่"]]],
    ["shifted down", [[451, "เนื้อหาใหม่"], [452, "เนื้อหา ของบท 451"], [453, "เนื้อหา ของบท 452"]]],
    ["a chapter replaced by a copy of its neighbour", [[451, "เนื้อหา ของบท 451"], [452, "เนื้อหา ของบท 451"], [453, "เนื้อหา ของบท 453"]]],
    ["a copy pasted twice over other chapters", [[451, "เนื้อหา ของบท 451"], [452, "ฉบับใหม่"], [453, "ฉบับใหม่"]]],
  ] as const)("is not an edit to affirm when %s", (_, entries) => {
    const { coverage, unverified, edited } = judgeCoverage(chapters(...range(451, 453)), chapters(...entries));
    expect(coverage.mode).toBe("unverified");
    expect(coverage).toMatchObject(AFFIRMS_NOTHING);
    expect(unverified?.reason).toBe("swapped");
    expect(edited).toEqual([]);
    // The pairing is still reported, so the list of what differs is complete.
    expect(coverage.matches).toHaveLength(3);
  });

  it("an empty target chapter has no prose to differ and is never something to affirm", () => {
    const target = chapters(...range(451, 500));
    target[9].body = "";
    const { coverage, edited } = judgeCoverage(chapters(...range(451, 500)), target);
    expect(coverage).toMatchObject({ mode: "same", requiresContentConfirmation: false });
    expect(edited).toEqual([]);
    expect(coverage.matches[9]).toEqual({ source: "460", target: "460", bodyEqual: false });
  });
});

describe("judgeCoverage - the source's numbers are all among the target's", () => {
  it("is an expansion while every original is proven under its own number; the rest is extra", () => {
    const { coverage, unverified } = judgeCoverage(chapters(...range(451, 485)), chapters(...range(451, 500)));
    expect(coverage).toMatchObject({ mode: "expanded", requiresExpansionConfirmation: true, requiresContentConfirmation: false, missing: [] });
    expect(coverage.matches).toHaveLength(35);
    expect(coverage.extra).toEqual(range(486, 500).map(([number]) => String(number)));
    expect(unverified).toBeNull();
  });

  it("the original chapters need not come first", () => {
    const { coverage } = judgeCoverage(chapters(...range(476, 500)), chapters(...range(451, 510)));
    expect(coverage.mode).toBe("expanded");
    expect(coverage.matches.every((match) => match.source === match.target && match.bodyEqual)).toBe(true);
    expect(coverage.extra).toEqual([...range(451, 475), ...range(501, 510)].map(([number]) => String(number)));
  });

  it("every original body is proven on its own: one unproven chapter is not carried by the other forty-nine", () => {
    const target = chapters(...range(451, 500));
    target[11].body = "เนื้อหาอื่นแทนที่บท 462";
    const { coverage, unverified } = judgeCoverage(chapters(...range(451, 485)), target);
    expect(coverage.mode).toBe("unverified");
    expect(coverage).toMatchObject({ ...AFFIRMS_NOTHING, missing: [] });
    expect(unverified).toEqual({ reason: "body_differs", changed: ["462"], ambiguous: [], reordered: [], swapped: [] });
  });

  it("proves an overlapping shift only by unique ordered bodies and requires confirmation for the extra chapter", () => {
    const source = chapters([451, "ก"], [452, "ข"], [453, "ค"]);
    const target = chapters([451, "ง"], [452, "ก"], [453, "ข"], [454, "ค"]);
    const { coverage, unverified } = judgeCoverage(source, target);
    expect(unverified).toBeNull();
    expect(coverage).toMatchObject({
      mode: "renumbered", extra: ["451"], missing: [], requiresExpansionConfirmation: true,
      requiresContentConfirmation: false,
    });
    expect(coverage.matches.map(m => [m.source, m.target, m.bodyEqual])).toEqual([
      ["451", "452", true], ["452", "453", true], ["453", "454", true],
    ]);
  });

  it("rejects an overlapping shift with an absent, edited, ambiguous or reordered chapter", () => {
    const source = chapters([451, "ก"], [452, "ข"], [453, "ค"]);
    for (const target of [
      chapters([451, "ง"], [452, "ก"], [453, "ข"], [454, "จ"]),
      chapters([451, "ง"], [452, "ก"], [453, "ข เปลี่ยน"], [454, "ค"]),
      chapters([451, "ค"], [452, "ก"], [453, "ข"], [454, "ค"]),
      chapters([451, "ง"], [452, "ข"], [453, "ก"], [454, "ค"]),
    ]) {
      const result = judgeCoverage(source, target);
      expect(result.coverage.mode).toBe("unverified");
      expect(result.unverified?.reason).toBe("body_differs");
    }
  });

  it("refuses a number printed twice on either side, and a reorder", () => {
    const twice = judgeCoverage(chapters([451, "ก"], [452, "ข"], [453, "ค"]), chapters([451, "ก"], [451, "ง"], [452, "ข"], [453, "ค"]));
    expect(twice.coverage.mode).toBe("unverified");
    expect(twice.unverified).toMatchObject({ reason: "ambiguous", ambiguous: ["451"] });

    const reordered = judgeCoverage(chapters([452, "ข"], [451, "ก"]), chapters([451, "ก"], [452, "ข"]));
    expect(reordered.coverage.mode).toBe("unverified");
    expect(reordered.unverified).toMatchObject({ reason: "reordered", reordered: ["451"] });
  });
});

describe("judgeCoverage - the numbers do not line up", () => {
  it("is renumbered when every source body is found exactly once, in order", () => {
    const { coverage, unverified } = judgeCoverage(renumbered(50, 9451, 451), chapters(...range(451, 500)));
    expect(coverage).toMatchObject({ mode: "renumbered", requiresExpansionConfirmation: false, requiresContentConfirmation: false, missing: [], extra: [] });
    expect(coverage.matches).toHaveLength(50);
    expect(coverage.matches[0]).toEqual({ source: "9451", target: "451", bodyEqual: true });
    expect(coverage.matches[49]).toEqual({ source: "9500", target: "500", bodyEqual: true });
    expect(unverified).toBeNull();
  });

  it("extra target chapters are listed and call for the expansion affirmation", () => {
    const source = chapters([1, "ก"], [2, "ข"]);
    const target = chapters([451, "หน้า"], [452, "ก"], [453, "คั่น"], [454, "ข"], [455, "ท้าย"]);
    const { coverage, unverified } = judgeCoverage(source, target);
    expect(coverage).toMatchObject({ mode: "renumbered", requiresExpansionConfirmation: true, requiresContentConfirmation: false, missing: [] });
    expect(coverage.matches).toEqual([
      { source: "1", target: "452", bodyEqual: true },
      { source: "2", target: "454", bodyEqual: true },
    ]);
    expect(coverage.extra).toEqual(["451", "453", "455"]);
    expect(unverified).toBeNull();
  });

  it("a source chapter whose text is nowhere in the target is missing, however the rest lines up", () => {
    const source = chapters([9451, "ก"], [9452, "หาย"], [9453, "ค"]);
    const target = chapters([451, "ก"], [452, "ค"], [453, "เกิน"]);
    const { coverage, unverified } = judgeCoverage(source, target);
    expect(coverage.mode).toBe("unverified");
    expect(coverage).toMatchObject({ ...AFFIRMS_NOTHING, missing: ["9452"] });
    // What WAS found is still reported, each by the number it was found under.
    expect(coverage.matches).toEqual([
      { source: "9451", target: "451", bodyEqual: true },
      { source: "9453", target: "452", bodyEqual: true },
    ]);
    expect(coverage.extra).toEqual(["453"]);
    expect(unverified).toMatchObject({ reason: "missing" });
  });

  it("the same text in another order is not renumbered", () => {
    const { coverage, unverified } = judgeCoverage(chapters([1, "ก"], [2, "ข"], [3, "ค"]), chapters([451, "ค"], [452, "ก"], [453, "ข"]));
    expect(coverage.mode).toBe("unverified");
    expect(coverage).toMatchObject({ ...AFFIRMS_NOTHING, missing: [] });
    expect(unverified).toMatchObject({ reason: "reordered", reordered: ["3"] });
  });

  it("a body that is not unique on both sides pairs with no single chapter", () => {
    const targetTwice = judgeCoverage(chapters([1, "ก"], [2, "ข"]), chapters([451, "ก"], [452, "ก"], [453, "ข"]));
    expect(targetTwice.unverified).toMatchObject({ reason: "ambiguous", ambiguous: ["1"] });

    const sourceTwice = judgeCoverage(chapters([1, "ก"], [2, "ก"], [3, "ข"]), chapters([451, "ก"], [452, "ข"]));
    expect(sourceTwice.unverified).toMatchObject({ reason: "ambiguous", ambiguous: ["1", "2"] });

    // The degenerate case: a one-word chapter repeated everywhere proves nothing.
    const trivial = judgeCoverage(chapters([1, "จบ"], [2, "จบ"], [3, "จบ"]), chapters([451, "จบ"], [452, "จบ"], [453, "จบ"]));
    expect(trivial.coverage.mode).toBe("unverified");
    expect(trivial.unverified?.reason).toBe("ambiguous");
  });

  it("a text with no chapters on either side is never covered", () => {
    const noSource = judgeCoverage([], chapters(...range(451, 500))).coverage;
    expect(noSource).toMatchObject({ mode: "unverified", missing: [] });
    expect(noSource.extra).toEqual(range(451, 500).map(([number]) => String(number)));

    const noTarget = judgeCoverage(chapters(...range(451, 500)), []).coverage;
    expect(noTarget).toMatchObject({ mode: "unverified", extra: [] });
    expect(noTarget.missing).toEqual(range(451, 500).map(([number]) => String(number)));
  });
});

describe("assertCoverageConfirmations - what execute insists on", () => {
  const same = judgeCoverage(chapters(...range(451, 500)), chapters(...range(451, 500))).coverage;
  const editedTarget = chapters(...range(451, 500));
  editedTarget[0].body = "เนื้อหา ฉบับก่อนเกลา";
  const edited = judgeCoverage(chapters(...range(451, 500)), editedTarget).coverage;
  const expanded = judgeCoverage(chapters(...range(451, 485)), chapters(...range(451, 500))).coverage;

  it("a merge that changes nothing beyond the package is asked for nothing", () => {
    expect(() => assertCoverageConfirmations(same, NO_AFFIRMATION)).not.toThrow();
    expect(() => assertCoverageConfirmations(null, NO_AFFIRMATION)).not.toThrow();
  });

  it("each affirmation is asked for by name, and only that one", () => {
    expect(refusal(() => assertCoverageConfirmations(edited, NO_AFFIRMATION))).toBe("CONTENT_CONFIRMATION_REQUIRED");
    expect(refusal(() => assertCoverageConfirmations(edited, { expansion: true, contentChange: false }))).toBe("CONTENT_CONFIRMATION_REQUIRED");
    expect(refusal(() => assertCoverageConfirmations(edited, { expansion: false, contentChange: true }))).toBeNull();

    expect(refusal(() => assertCoverageConfirmations(expanded, NO_AFFIRMATION))).toBe("EXPANSION_CONFIRMATION_REQUIRED");
    expect(refusal(() => assertCoverageConfirmations(expanded, { expansion: false, contentChange: true }))).toBe("EXPANSION_CONFIRMATION_REQUIRED");
    expect(refusal(() => assertCoverageConfirmations(expanded, { expansion: true, contentChange: false }))).toBeNull();
  });

  it("an unverified coverage affirms nothing - such a merge is refused by its blocker before any affirmation counts", () => {
    const { blockers, coverage } = evaluate(
      pack({ id: 10, episodeNumber: "1 - 1", content: text([[1, "ก"]]) }),
      pack({ id: 20, episodeNumber: "451 - 451", content: text([[451, "ค"]]) })
    );
    expect(coverage).toMatchObject({ mode: "unverified", ...AFFIRMS_NOTHING });
    expect(codes(blockers)).toEqual(["HEADING_MISMATCH"]);
    // The gate itself has nothing to insist on; assertMergeAllowed throws first (see packageMergeService).
    expect(() => assertCoverageConfirmations(coverage, { expansion: true, contentChange: true })).not.toThrow();
  });
});

function pack(overrides: Partial<PackageRowInput> = {}): PackageRowInput {
  return {
    id: 1,
    novelId: 7,
    episodeNumber: "451 - 500",
    title: "แพ็ก",
    price: "30.00",
    isFree: false,
    isPublished: true,
    saleMode: "package",
    fileUrl: null,
    content: text(range(451, 500)),
    updatedAt: null,
    ...overrides,
  };
}

function evaluate(source: PackageRowInput, target: PackageRowInput) {
  return evaluatePackageMerge({
    source,
    target,
    mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
    owners: { source: { order: [], wallet: [], gift: [] }, target: { order: [], wallet: [], gift: [] } },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
    merges: { sourceActive: false, targetActive: false },
    otherPacks: [],
  });
}

describe("evaluatePackageMerge - the whole evaluation over the three cases the rounds named", () => {
  /** The package on its way out: the legacy price, its own title, and no label anyone has to match. */
  const old = (overrides: Partial<PackageRowInput> = {}) => pack({ id: 10, price: "9999.00", title: "ฉบับเก่า", ...overrides });
  const full = text(range(451, 500));

  it("an old pack of the first 35 chapters into the full pack: an expansion", () => {
    const { blockers, coverage, warnings } = evaluate(old({ episodeNumber: "451 - 485", content: text(range(451, 485)) }), pack({ id: 20 }));
    expect(blockers).toEqual([]);
    expect(coverage).toMatchObject({ mode: "expanded", missing: [], requiresExpansionConfirmation: true, requiresContentConfirmation: false });
    expect(coverage?.matches).toHaveLength(35);
    expect(coverage?.extra).toHaveLength(15);
    expect(codes(warnings)).toEqual(["PRICE_DIFFERS"]);
  });

  it("the same fifty chapters numbered 9451-9500: renumbered, nothing to affirm", () => {
    const shiftedHeadings = full.replace(/^บทที่ (\d+)/gm, (_, number) => `บทที่ ${Number(number) + 9000}`);
    expect(shiftedHeadings).toContain("บทที่ 9451 ทดสอบ\nเนื้อหา ของบท 451");
    const { blockers, coverage, warnings } = evaluate(old({ episodeNumber: OLD_LABEL, content: shiftedHeadings }), pack({ id: 20 }));
    expect(blockers).toEqual([]);
    expect(coverage).toMatchObject({ mode: "renumbered", requiresExpansionConfirmation: false, requiresContentConfirmation: false, missing: [], extra: [] });
    expect(coverage?.matches).toHaveLength(50);
    expect(codes(warnings)).toEqual(["PRICE_DIFFERS"]);
  });

  it("the same chapters with chapter 451 polished: the same, and the content affirmation", () => {
    const { blockers, coverage, warnings } = evaluate(
      old({ episodeNumber: "x451 - x500", content: full.replace("เนื้อหา ของบท 451", "เนื้อหาฉบับก่อนเกลา 451") }),
      pack({ id: 20 })
    );
    expect(blockers).toEqual([]);
    expect(coverage).toMatchObject({ mode: "same", requiresContentConfirmation: true, requiresExpansionConfirmation: false });
    expect(coverage?.matches).toHaveLength(50);
    expect(coverage?.extra).toEqual([]);
    expect(warnings.find((warning) => warning.code === "CONTENT_DIFFERS")?.detail).toMatchObject({ chapters: ["451"], count: 1 });
  });

  it("what a blocker says names chapters, never their text - and its lists are complete", () => {
    const secret = "เนื้อหา ของบท 451";
    const oneMissing = evaluate(old({ content: text(range(451, 500)) }), pack({ id: 20, episodeNumber: "452 - 500", content: text(range(452, 500)) }));
    expect(codes(oneMissing.blockers)).toEqual(["HEADING_MISMATCH"]);
    expect(oneMissing.blockers[0].message).toContain("451");
    expect(oneMissing.blockers[0].message).not.toContain(secret);
    expect(oneMissing.coverage?.missing).toEqual(["451"]);

    // Fifty chapters nowhere in the target: the sentence names the first dozen and the count, the detail every one.
    const allMissing = evaluate(old({ content: text(range(451, 500)) }), pack({ id: 20, episodeNumber: "600 - 649", content: text(range(600, 649)) }));
    expect(codes(allMissing.blockers)).toEqual(["HEADING_MISMATCH"]);
    expect(allMissing.blockers[0].message).toContain("และอีก 38 บท");
    expect(allMissing.blockers[0].detail).toMatchObject({ reason: "missing", missingInTarget: range(451, 500).map(([number]) => String(number)) });
    expect(allMissing.coverage?.missing).toHaveLength(50);
    for (const issue of [...allMissing.blockers, ...allMissing.warnings]) {
      expect(JSON.stringify(issue)).not.toContain(secret);
    }
    expect(JSON.stringify(allMissing.coverage)).not.toContain(secret);
  });
});

describe("evaluatePackageMerge - an inline \"#N\" line between chapters", () => {
  const full = text(range(451, 500));
  /** What an old file looks like: a "#26" line and a line of prose between chapters 473 and 474. */
  const withMarker = full.replace("บทที่ 474 ทดสอบ", "#26\nข้อความต่อจากบทเดิม\n\nบทที่ 474 ทดสอบ");

  it("is read as prose, and the chapters are the same fifty, when the two texts are the same to the byte", () => {
    const { blockers, comparison, coverage, warnings } = evaluate(pack({ id: 10, episodeNumber: OLD_LABEL, content: withMarker }), pack({ id: 20, content: withMarker }));
    expect(blockers).toEqual([]);
    // The reader's TOC would count "#26" as a 51st chapter; this comparison does not.
    expect(comparison?.headingCount).toEqual({ source: 50, target: 50 });
    expect(comparison?.sourceHeadings).not.toContain("26");
    expect(coverage).toMatchObject({ mode: "same", requiresContentConfirmation: false, requiresExpansionConfirmation: false, missing: [], extra: [] });
    expect(coverage?.matches).toHaveLength(50);
    // The marker line stays inside chapter 473, which is why 473 and 474 are still equal.
    expect(coverage?.matches.every((match) => match.bodyEqual)).toBe(true);
    const marker = warnings.find((warning) => warning.code === "INLINE_HASH_MARKER");
    expect(marker?.detail).toEqual({ count: 1, lines: [expect.any(Number)] });
    expect(JSON.stringify(marker)).not.toContain("ข้อความต่อจากบทเดิม");
  });

  it.each([
    ["the texts differ by one character", (t: string) => t + "different", true],
    ["the marker is in range (#473)", (t: string) => t.replace("#26", "#473"), false],
    ["the marker is a Thai heading (บทที่ 26)", (t: string) => t.replace("#26", "บทที่ 26"), false],
    ["a heading is dropped (474 removed)", (t: string) => t.replace("บทที่ 474 ทดสอบ", "ไม่มีบทนี้"), false],
    ["a heading is duplicated (474 -> 475)", (t: string) => t.replace("บทที่ 474 ทดสอบ", "บทที่ 475 ทดสอบ"), false],
    ["two markers in a row", (t: string) => t.replace("#26", "#26\n#27"), false],
    ["a decimal marker", (t: string) => t.replace("#26", "#26.5"), false],
    ["a marker before the first chapter", (t: string) => "#26\n" + t, false],
    ["a marker after the last chapter", (t: string) => t + "\n#26", false],
  ] as const)("is a heading again, and the merge is refused, when %s", (_, change, targetOnly) => {
    const source = targetOnly ? withMarker : change(withMarker);
    const target = change(withMarker);
    const { blockers, comparison, warnings } = evaluate(pack({ id: 10, episodeNumber: OLD_LABEL, content: source }), pack({ id: 20, content: target }));
    expect(blockers.length).toBeGreaterThan(0);
    // The marker line is back among the chapters this comparison counts: no longer the clean run of fifty.
    expect(comparison?.targetHeadings).not.toEqual(range(451, 500).map(([number]) => String(number)));
    expect(codes(warnings)).not.toContain("INLINE_HASH_MARKER");
  });

  it("is read as prose only over the range the surviving package's label announces", () => {
    const mislabeled = evaluate(pack({ id: 10, content: withMarker }), pack({ id: 20, episodeNumber: "450 - 500", content: withMarker }));
    expect(codes(mislabeled.blockers)).toContain("TARGET_LABEL_MISMATCH");
    expect(codes(mislabeled.blockers)).toContain("INVALID_SEQUENCE");
    expect(codes(mislabeled.warnings)).not.toContain("INLINE_HASH_MARKER");
  });
});

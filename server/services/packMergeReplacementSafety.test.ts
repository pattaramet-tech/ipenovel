import { describe, expect, it } from "vitest";
import { evaluatePackageMerge, type PackageRowInput } from "./packageMerge.domain";

function pack(id: number, numbers: number[], overrides: Partial<PackageRowInput> = {}): PackageRowInput {
  return {
    id, novelId: 7, episodeNumber: id === 1 ? "9451 - 9453" : "451 - 453",
    title: "Example", price: "30.00", isFree: false, isPublished: true, saleMode: "package", fileUrl: null,
    updatedAt: null,
    content: numbers.map(n => "บทที่ " + n + " ทดสอบ\nเนื้อหา " + n).join("\n"),
    ...overrides,
  };
}

function blockers(source: PackageRowInput, target: PackageRowInput) {
  const nobody = { order: [], gift: [], wallet: [] };
  return evaluatePackageMerge({
    source, target,
    mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
    owners: { source: nobody, target: nobody },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
    merges: { sourceActive: false, targetActive: false },
    otherPacks: [],
  }).blockers;
}

describe("An archived package must not leave readers with an incomplete replacement", () => {
  const valid = [451, 452, 453];
  it("allows a renamed duplicate with complete content", () => {
    expect(blockers(pack(1, valid), pack(2, valid))).toEqual([]);
  });
  it.each([
    ["gap in both packs", [451, 453], [451, 453]],
    ["unordered replacement", valid, [451, 453, 452]],
    ["extra duplicate in the retired pack", [451, 451, 452, 453], valid],
    ["duplicate in both packs", [451, 451, 453], [451, 451, 453]],
  ] as const)("blocks %s", (_, left, right) => {
    expect(blockers(pack(1, [...left]), pack(2, [...right])).length).toBeGreaterThan(0);
  });
  it("rejects an empty replacement chapter despite all three headings", () => {
    const incomplete = pack(2, valid);
    incomplete.content = incomplete.content!.replace("เนื้อหา 452", "");
    expect(blockers(pack(1, valid), incomplete).length).toBeGreaterThan(0);
  });
  it("does not silently convert free public reading to paid access", () => {
    expect(blockers(pack(1, valid, { isFree: true, price: "0.00" }), pack(2, valid)).length).toBeGreaterThan(0);
  });
});

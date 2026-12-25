import { describe, expect, it } from "vitest";
import { evaluateRepack, readNewPack, readOldPack, type RepackFacts } from "./packageRepack.domain";

function contents(...ids: number[]) {
  return ids.map(id => `บทที่ ${id} ทดสอบ\nเนื้อหาทดสอบของบทที่ ${id}`).join("\n\n");
}

function plan(): RepackFacts {
  return {
    oldPacks: [{ episodeId: 10, label: "1-2", kind: "retire", isFree: false, contentSha256: "a".repeat(64),
      price: "4", registeredSpan: null, reading: readOldPack(contents(1, 2)) }],
    newPacks: [{ row: 2, label: "1-3", targetEpisodeId: null, isFree: false, isPublished: true,
      price: "6", content: contents(1, 2, 3) }],
    owners: {10: {order: [42], wallet: [], gift: [], derived: []}},
    existingGrants: [], mergedEpisodeIds: [], unsafeMappingEpisodeIds: [], editorialEpisodeIds: [],
    pendingOrders: 0, pendingUpgrades: 0, cartLines: 0, parseErrorCount: 0, batchErrorCount: 0,
    invalidRowCount: 0, previouslyAvailable: [],
  };
}

describe("Repack — whole-novel safety", () => {
  it("reports a gap in the text with its chapter number", () => {
    expect(readNewPack({row: 2, episodeNumber: "1-3", content: contents(1, 3)}))
      .toMatchObject({ok: false, message: expect.stringContaining("ขาดบทที่ 2")});
  });
  it("rejects an uncovered chapter between an old layout and a new extension", () => {
    const f = plan();
    f.newPacks.push({...f.newPacks[0], row: 3, label: "5-6", content: contents(5, 6)});
    expect(evaluateRepack(f).issues.join(" ")).toContain("4");
  });
  it("rejects two overlapping active sources even if both labels agree with their own text", () => {
    const f = plan();
    f.oldPacks.push({...f.oldPacks[0], episodeId: 11, label: "2-3", reading: readOldPack(contents(2, 3))});
    expect(evaluateRepack(f).issues.length).toBeGreaterThan(0);
  });
  it("does not grant a permanent right to an unrelated free extension", () => {
    const f = plan();
    f.newPacks.push({...f.newPacks[0], isFree: true, price: "0", row: 3, label: "4-5", content: contents(4, 5)});
    const p = evaluateRepack(f);
    expect(p.issues).toEqual([]);
    expect(p.grants).toEqual([]);
  });
  it("blocks a free-to-paid edit on a reused range", () => {
    const f = plan();
    f.oldPacks.push({...f.oldPacks[0], episodeId: 12, kind: "target", isFree: true, price: "0",
      label: "4-5", reading: readOldPack(contents(4, 5))});
    f.newPacks.push({...f.newPacks[0], targetEpisodeId: 12, row: 3, label: "4-5", content: contents(4, 5)});
    expect(evaluateRepack(f).issues.length).toBeGreaterThan(0);
  });
});

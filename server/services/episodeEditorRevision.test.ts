import { describe, expect, it } from "vitest";
import { catalogNovelRevision, episodeEditorRevision, validateWriterEpisode } from "./episodeEditorRevision";
describe("writer editor revisions", () => {
  it("binds a revision to content, pricing, state and timestamps", () => {
    const row = { id: 1, content: "หนึ่ง", price: "2.00", isPublished: false, updatedAt: new Date("2026-01-01") };
    expect(episodeEditorRevision(row)).toMatch(/^[a-f0-9]{64}$/);
    expect(episodeEditorRevision({ ...row })).toBe(episodeEditorRevision(row));
    // The same row with its keys in another order (Object.assign, not a literal: a literal names content twice).
    expect(episodeEditorRevision(Object.assign({ content: row.content }, row))).toBe(episodeEditorRevision(row));
    for (const change of [{ content: "สอง" }, { price: "3.00" }, { isPublished: true }]) {
      expect(episodeEditorRevision({ ...row, ...change })).not.toBe(episodeEditorRevision(row));
    }
  });
  it("rejects invalid paid price and empty publication but permits a draft", () => {
    const row = { episodeNumber: "1", title: "ไทย", price: "2.00", isFree: false, content: "" };
    expect(validateWriterEpisode(row, false)).toBeNull();
    expect(validateWriterEpisode(row, true)).not.toBeNull();
    expect(validateWriterEpisode({ ...row, price: "1e2" }, false)).not.toBeNull();
    expect(validateWriterEpisode({ ...row, content: "เนื้อหา" }, true)).toBeNull();
  });
});

// IPE-PLUGIN-002C-R1: the novel revision of the catalog tools.
describe("catalog novel revision", () => {
  const row = { id: 9, title: "นิยาย", updatedAt: new Date("2026-12-12T00:00:00Z") };
  it("covers the row and the categories: either one moving moves it", () => {
    expect(catalogNovelRevision(row, [3])).toMatch(/^[a-f0-9]{64}$/);
    expect(catalogNovelRevision({ ...row }, [3])).toBe(catalogNovelRevision(row, [3]));
    expect(catalogNovelRevision({ ...row, title: "อื่น" }, [3])).not.toBe(catalogNovelRevision(row, [3]));
    expect(catalogNovelRevision(row, [3, 5])).not.toBe(catalogNovelRevision(row, [3]));
    expect(catalogNovelRevision(row, [])).not.toBe(catalogNovelRevision(row, [3]));
  });
  it("is a set: the order of the ids does not matter", () => {
    expect(catalogNovelRevision(row, [5, 3])).toBe(catalogNovelRevision(row, [3, 5]));
  });
});

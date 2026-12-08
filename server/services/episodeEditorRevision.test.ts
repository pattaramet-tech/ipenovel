import { describe, expect, it } from "vitest";
import { episodeEditorRevision, validateWriterEpisode } from "./episodeEditorRevision";
describe("writer editor revisions", () => {
  it("binds a revision to content, pricing, state and timestamps", () => {
    const row = { id: 1, content: "หนึ่ง", price: "2.00", isPublished: false, updatedAt: new Date("2026-01-01") };
    expect(episodeEditorRevision(row)).toMatch(/^[a-f0-9]{64}$/);
    expect(episodeEditorRevision({ ...row })).toBe(episodeEditorRevision(row));
    expect(episodeEditorRevision({ content: row.content, ...row })).toBe(episodeEditorRevision(row));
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

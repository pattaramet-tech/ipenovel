import { describe, expect, it } from "vitest";
import { editorStorageKey, episodeEditorPatch, episodeFormChanged, episodeTextStats, newEpisodeForm, nextEpisodeNumber, parseEditorRecovery, validateEpisodeForm } from "./episodeEditorModel";

describe("Writer Studio form model", () => {
  it("defaults to draft, no publication timestamp, and requires valid sale settings", () => {
    const initial = newEpisodeForm(7);
    expect(initial.isPublished).toBe(false);
    expect(initial).not.toHaveProperty("publishedAt");
    const form = { ...initial, episodeNumber: "351", title: "บททดสอบ" };
    expect(validateEpisodeForm(form, false)).not.toBeNull();
    expect(validateEpisodeForm({ ...form, price: "2.00" }, false)).toBeNull();
    expect(validateEpisodeForm({ ...form, price: "1e2" }, false)).not.toBeNull();
    expect(validateEpisodeForm({ ...form, isFree: true }, true)).not.toBeNull();
    expect(validateEpisodeForm({ ...form, isFree: true, content: "ภาษาไทย" }, true)).toBeNull();
  });
  it("patches only changed fields and preserves empty text, zero order, and legacy format", () => {
    const base = { ...newEpisodeForm(7), contentFormat: "html" as const, content: "old", sortOrder: 3, price: "2.00", isPublished: true };
    const edited = { ...base, content: "", sortOrder: 0 };
    expect(episodeFormChanged(edited, base)).toBe(true);
    expect(episodeEditorPatch(edited, base)).toEqual({ content: "", sortOrder: 0 });
    expect(episodeFormChanged({ ...base }, base)).toBe(false);
  });
  it("suggests a safe next integer without guessing ranges", () => {
    expect(nextEpisodeNumber("000351")).toBe("352");
    expect(nextEpisodeNumber("351.5")).toBe("352");
    expect(nextEpisodeNumber("351 - 400")).toBeNull();
    expect(nextEpisodeNumber("99999999999999")).toBeNull();
  });
  it("counts Thai words and handles over 100k characters", () => {
    expect(episodeTextStats("ภาษาไทยดีมาก").words).toBeGreaterThan(1);
    const text = "ภาษาไทย\nบรรทัดที่สอง\n".repeat(6000);
    const stats = episodeTextStats(text);
    expect(stats.chars).toBe(text.length);
    expect(stats.chars).toBeGreaterThan(100000);
    expect(stats.words).toBeGreaterThan(10000);
    expect(episodeTextStats("").words).toBe(0);
  });
  it("scopes browser recovery by account and editor session, and rejects malformed records", () => {
    const a = editorStorageKey(1, 7, 22);
    expect(a).not.toBe(editorStorageKey(2, 7, 22));
    expect(a).not.toBe(editorStorageKey(1, 7, null));
    const form = { ...newEpisodeForm(7), content: "ไทย\n\nรักษาย่อหน้า" };
    expect(parseEditorRecovery(JSON.stringify({ form, revision: null, savedAt: 1 }))?.form).toEqual(form);
    expect(parseEditorRecovery(JSON.stringify({ form: { ...form, saleMode: "bad" }, revision: null, savedAt: 1 }))).toBeNull();
    expect(parseEditorRecovery("invalid")).toBeNull();
  });
});

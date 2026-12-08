export type EpisodeEditorMode = "studio" | "quick";
export type EditorAction = "save" | "publish" | "next";
export type EpisodeForm = {
  novelId: number;
  episodeNumber: string;
  title: string;
  description: string;
  price: string;
  isFree: boolean;
  fileUrl: string;
  content: string;
  contentFormat: "plain_text" | "markdown" | "html";
  saleMode: "chapter" | "package";
  isPublished: boolean;
  sortOrder: number;
};
export function newEpisodeForm(novelId = 0): EpisodeForm {
  return { novelId, episodeNumber: "", title: "", description: "", price: "0",
    isFree: false, fileUrl: "", content: "", contentFormat: "plain_text",
    saleMode: "chapter", isPublished: false, sortOrder: 0 };
}
export function validateEpisodeForm(form: EpisodeForm, publishing: boolean): string | null {
  if (!Number.isSafeInteger(form.novelId) || form.novelId <= 0) return "กรุณาเลือกนิยาย";
  if (!form.episodeNumber.trim() || form.episodeNumber.trim().length > 100) return "กรุณาระบุเลขตอน (ไม่เกิน 100 ตัวอักษร)";
  if (!form.title.trim() || form.title.length > 500) return "กรุณาระบุชื่อตอน (ไม่เกิน 500 ตัวอักษร)";
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(form.price.trim()) || (!form.isFree && Number(form.price) <= 0)) return "กรุณาระบุราคาที่ถูกต้อง หรือเลือกตอนฟรี";
  if (publishing && !form.content.trim() && !(form.saleMode === "package" && form.fileUrl.trim())) return "กรุณาใส่เนื้อหาก่อนเผยแพร่";
  if (!Number.isInteger(form.sortOrder) || Math.abs(form.sortOrder) > 2147483647) return "ลำดับการแสดงผลไม่ถูกต้อง";
  return null;
}
export function nextEpisodeNumber(number: string | undefined): string | null {
  if (!number) return null;
  if (!/^\d{1,14}(\.\d{1,6})?$/.test(number)) return null;
  const next = Math.floor(Number(number)) + 1;
  return Number.isSafeInteger(next) && next <= 99999999999999 ? String(next) : null;
}
export function episodeTextStats(content: string) {
  let chars = content.length;
  for (let i = 0; i + 1 < content.length; i++) {
    const a = content.charCodeAt(i), b = content.charCodeAt(i + 1);
    if (a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff) { chars--; i++; }
  }
  // Estimate word count for multi-megabyte packs instead of blocking the UI.
  const sample = content.length > 300000 ? content.slice(0, 300000) : content;
  const ratio = sample.length ? content.length / sample.length : 1;
  // Keep segmentation bounded even for legacy package-sized input. Paragraph
  // breaks and very long chunks make the displayed count an estimate.
  if (typeof Intl.Segmenter !== "function") return { chars, words: sample.trim() ? Math.round(sample.trim().split(/\s+/).length * ratio) : 0 };
  const segmenter = new Intl.Segmenter("th", { granularity: "word" });
  let words = 0;
  for (let start = 0; start < sample.length;) {
    let end = Math.min(start + 4096, sample.length);
    if (end < sample.length) {
      const boundary = sample.lastIndexOf("\n", end);
      if (boundary > start + 2048) end = boundary + 1;
      else if (sample.charCodeAt(end - 1) >= 0xd800 && sample.charCodeAt(end - 1) <= 0xdbff) end--;
    }
    words += Array.from(segmenter.segment(sample.slice(start, end))).filter(s => s.isWordLike).length;
    start = end;
  }
  return { chars, words: Math.round(words * ratio) };
}
export function episodeFormChanged(form: EpisodeForm, baseline: EpisodeForm | null) {
  return baseline !== null && Object.keys(baseline).some(key => form[key as keyof EpisodeForm] !== baseline[key as keyof EpisodeForm]);
}
export function episodeEditorPatch(form: EpisodeForm, baseline: EpisodeForm) {
  const { novelId: _novelId, ...rest } = form;
  const changed: Partial<Omit<EpisodeForm, "novelId">> = {};
  for (const key of Object.keys(rest) as (keyof typeof rest)[]) {
    if (rest[key] !== baseline[key]) Object.assign(changed, { [key]: rest[key] });
  }
  return changed;
}
export function editorStorageKey(userId: number, novelId: number, episodeId: number | null) {
  return "ipe:episode-editor:v1:" + userId + ":" + (episodeId ? "episode:" + episodeId : "new:" + novelId);
}
export type EditorRecovery = { form: EpisodeForm; revision: string | null; savedAt: number };
export function parseEditorRecovery(raw: string | null): EditorRecovery | null {
  try {
    const v = JSON.parse(raw || "null");
    if (!v || !v.form || !Number.isFinite(v.savedAt) || (v.revision !== null && typeof v.revision !== "string")) return null;
    const f = v.form;
    if (!Number.isSafeInteger(f.novelId) || !Number.isInteger(f.sortOrder) ||
        !["chapter", "package"].includes(f.saleMode) ||
        !["plain_text", "markdown", "html"].includes(f.contentFormat) ||
        typeof f.isFree !== "boolean" || typeof f.isPublished !== "boolean" ||
        !["episodeNumber", "title", "description", "price", "fileUrl", "content"].every(k => typeof f[k] === "string")) return null;
    return { form: f as EpisodeForm, revision: v.revision, savedAt: v.savedAt };
  } catch { return null; }
}

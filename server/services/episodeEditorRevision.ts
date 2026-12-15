import { createHash } from "node:crypto";

// A content-bound revision, not a timestamp with second-level precision.
// Include all persisted fields so updates through legacy endpoints invalidate
// the editor snapshot too. Only compute for single-episode detail or writes.
export function episodeEditorRevision(row: Record<string, unknown>): string {
  const ordered = Object.keys(row).sort().map(key => [key, row[key]]);
  return createHash("sha256").update(JSON.stringify(ordered), "utf8").digest("hex");
}

/**
 * IPE-PLUGIN-002C-R1: the revision of a NOVEL for the catalog tools - its row
 * plus the ids of its categories, ascending. Categories are joined rows, not
 * columns, so a change of them alone leaves the row untouched; hashing them
 * with the row moves the revision on every change of the novel's editable
 * state without writing to the row. (Touching updatedAt instead would be a
 * timestamp with second-level precision: two changes inside one second would
 * share a revision.)
 */
export function catalogNovelRevision(row: Record<string, unknown>, categoryIds: readonly number[]): string {
  const ordered = categoryIds.slice().sort((a, b) => a - b).join(",");
  return createHash("sha256").update(`${episodeEditorRevision(row)}|categories:${ordered}`, "utf8").digest("hex");
}

// Only the new, explicitly revision-guarded editor requests opt into these
// stricter checks. Existing integrations and package import keep their contracts.
export function validateWriterEpisode(data: {
  episodeNumber: string; title: string; price: string; isFree?: boolean;
  content?: string | null; saleMode?: string; fileUrl?: string | null;
}, publishing: boolean): string | null {
  if (!data.episodeNumber.trim() || data.episodeNumber.trim().length > 100) return "เลขตอนไม่ถูกต้อง";
  if (!data.title.trim() || data.title.length > 500) return "ชื่อตอนไม่ถูกต้อง";
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(data.price.trim()) || (!data.isFree && Number(data.price) <= 0)) return "ราคาไม่ถูกต้อง";
  if (publishing && !data.content?.trim() && !(data.saleMode === "package" && data.fileUrl?.trim())) return "กรุณาใส่เนื้อหาก่อนเผยแพร่";
  return null;
}

// Include recognizable legacy package endpoints, but do not infer arbitrary labels.
export function suggestWriterEpisodeNumber(numbers: string[]): string | null {
  let max = 0;
  for (const raw of numbers) {
    const value = raw.trim();
    const match = /^(\d{1,14}(?:\.\d{1,6})?)(?:\s*[-–—]\s*(\d{1,14}(?:\.\d{1,6})?))?$/.exec(value);
    if (match) max = Math.max(max, Number(match[1]), Number(match[2] ?? match[1]));
  }
  const next = Math.floor(max) + 1;
  return Number.isSafeInteger(next) && next <= 99999999999999 ? String(next) : null;
}

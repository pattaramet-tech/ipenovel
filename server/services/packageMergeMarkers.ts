import { projectPackageToc } from "./packageTocProjectionService";

/**
 * An old file can contain a line like "#26" between Thai chapters 723 and 724.
 * Only reconcile a parser artefact when the complete text is byte-for-byte
 * identical. Keep every line in its original chapter, including the marker.
 * This is a merge-only view, never a change to the reader, export or storage.
 */
export function identicalPackMarkerLines(
  source: string,
  target: string,
  range: { start: number; end: number } | null,
): Set<number> {
  const none = new Set<number>();
  if (!range || source !== target || !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) || range.end <= range.start ||
      !/^\s*#\s*\d/m.test(target)) return none;
  const toc = projectPackageToc(target);
  const skip = new Set<number>();
  let expected = range.start;
  for (let index = 0; index < toc.length; index++) {
    const entry = toc[index];
    const n = Number(entry.chapterNumber);
    if (entry.title.startsWith("#")) {
      // An in-range heading, a mixed numbering scheme, or an unanchored
      // leading/trailing marker must never excuse an irregular sequence.
      if (index === 0 || index === toc.length - 1 ||
          toc[index - 1].title.startsWith("#") || toc[index + 1].title.startsWith("#") ||
          (n >= range.start && n <= range.end) || !Number.isSafeInteger(n)) return none;
      skip.add(entry.lineIndex);
    } else {
      if (n !== expected || n > range.end) return none;
      expected++;
    }
  }
  return expected === range.end + 1 ? skip : none;
}

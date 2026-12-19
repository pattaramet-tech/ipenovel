export type PackageTocProjectionEntry = {
  chapterNumber: string;
  title: string;
  lineIndex: number;
};

const HEADING_PATTERNS: RegExp[] = [
  /^บทที่\s*(\d+(?:\.\d+)?)/,
  /^ตอนที่\s*(\d+(?:\.\d+)?)/,
  /^chapter\s*(\d+(?:\.\d+)?)/i,
  /^#\s*(\d+(?:\.\d+)?)/,
];

/**
 * An independent copy of a title. `line.trim()` over a line of a multi-megabyte
 * package returns a V8 SlicedString that references the WHOLE package text,
 * which then stays reachable for as long as the title does: one table of
 * contents would pin every package's content for the life of the response
 * (measured on a 438 MB novel: 219 MB live instead of 25 MB - IPE-APP-HEAP-01).
 * Re-encoding through bytes yields a string of the same characters with no
 * parent.
 */
function detachedCopy(text: string): string {
  return Buffer.from(text, "utf8").toString("utf8");
}

/** Project only chapter headings from a package blob. Never returns prose. */
export function projectPackageToc(content: string | null | undefined): PackageTocProjectionEntry[] {
  if (!content) return [];
  const projected: PackageTocProjectionEntry[] = [];
  content.split("\n").forEach((line, lineIndex) => {
    const title = line.trim();
    if (!title) return;
    for (const pattern of HEADING_PATTERNS) {
      const match = title.match(pattern);
      if (!match) continue;
      projected.push({ chapterNumber: match[1], title: detachedCopy(title), lineIndex });
      break;
    }
  });
  return projected;
}

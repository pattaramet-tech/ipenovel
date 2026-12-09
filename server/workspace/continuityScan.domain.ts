import { createHash } from "node:crypto";
import type { EditorialFullCheckerFinding } from "./editorialFullChecker.domain";
import { classifyEditorialChapterNumber } from "./editorialIdentityContract.domain";
import {
  parseEditorialEpisodeRange,
  type EditorialStructuralAnomaly,
} from "./editorialStructuralAnomaly.domain";

// IPE-PLUGIN-001E continuity scan domain - pure, text-free analysis of the
// chapter sequence of one pack or a whole novel: duplicate / missing /
// out-of-order (บทสลับ) chapter numbers, packs whose ranges overlap or leave
// a gap, chapters with identical content, and chapters that look truncated.
//
// It deliberately does NOT re-implement the text-based checks: inside one
// pack those come from the existing structural engine
// (evaluateEditorialStructuralAnomalies) and the full checker's heading
// findings, converted here into the same finding shape so a scan result is one
// merged, de-duplicated list. Everything here reuses the repo's own chapter
// identity primitives (classifyEditorialChapterNumber,
// parseEditorialEpisodeRange) - see editorialIdentityContract.domain.ts for
// why a tab's chapterNumber is parsed-heading metadata and a work item's
// episodeNumber is the pack/commerce range.

export const EDITORIAL_CONTINUITY_SCAN_VERSION =
  "workspace-editorial-continuity-scan-v1" as const;

/** One chapter tab of the LATEST draft of a visible pack. */
export type ContinuityChapterInput = {
  /** Draft tab id - what the plugin calls chapterId. */
  chapterId: number;
  packId: number;
  tabOrder: number;
  sourceTabId: string;
  title: string;
  chapterNumber: string | null;
  chapterTitle: string | null;
  paragraphCount: number;
  /** sha256 of the ordered paragraph fingerprints - equal means identical text. */
  structuralSha256: string;
};

export type ContinuityPackInput = {
  packId: number;
  /** The pack's episode range ("001-030") or single number. */
  episodeNumber: string | null;
  draftId: number | null;
  version: number | null;
  draftSha256: string | null;
};

export type ContinuityFindingKind =
  | "duplicate_chapter_number"
  | "missing_chapter"
  /** A chapter numbered lower than the one before it (บทสลับ / ลำดับย้อน). */
  | "out_of_order_chapter"
  | "unnumbered_chapter"
  | "range_shaped_chapter"
  | "malformed_chapter_heading"
  | "duplicate_content"
  | "near_duplicate_content"
  | "short_chapter"
  | "empty_tab"
  | "end_only_tab"
  | "heading_only_tab"
  | "source_note_only"
  | "tab_count_mismatch"
  | "pack_range_overlap"
  | "pack_range_gap"
  | "pack_range_unparsed";

export type ContinuityFinding = {
  /**
   * Stable identity of this finding - usable as an issue dedupeKey. Derived
   * from the kind and the STABLE identities involved (sourceTabIds, packIds,
   * or the missing chapter numbers), so it survives a draft edit.
   */
  findingKey: string;
  kind: ContinuityFindingKind;
  severity: "info" | "warning" | "error";
  message: string;
  /** Chapter numbers involved (missing numbers for missing_chapter). */
  chapterNumbers: string[];
  /** chapterIds involved, in reading order; empty for pack-level findings. */
  chapterIds: number[];
  sourceTabIds: string[];
  packIds: number[];
  details: Record<string, unknown>;
  /** The structural anomalyKey / checker findingId when a checker engine produced this finding. */
  evidenceKey: string | null;
  /** True when an editor confirmed this source-note tab as intentional. */
  confirmedSourceNote: boolean;
};

const ENGINE_KIND_BY_ANOMALY: Record<EditorialStructuralAnomaly["anomalyType"], ContinuityFindingKind> = {
  empty_tab: "empty_tab",
  end_only_tab: "end_only_tab",
  heading_only_tab: "heading_only_tab",
  source_note_only: "source_note_only",
  missing_expected_chapter: "missing_chapter",
  duplicate_chapter_number: "duplicate_chapter_number",
  tab_count_mismatch: "tab_count_mismatch",
  duplicate_content_exact: "duplicate_content",
  duplicate_content_near: "near_duplicate_content",
};

function sha256(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** A pack's coverage: its episode range, or a single number as a one-wide range. */
export function continuityPackRange(value: string | null) {
  const range = parseEditorialEpisodeRange(value);
  if (range) return range;
  const single = classifyEditorialChapterNumber(value);
  if (single.kind === "single") {
    const start = Number(single.singleNumber);
    if (Number.isSafeInteger(start) && start > 0) return { start, end: start, count: 1 };
  }
  return null;
}

/** Reading order of packs: by the start of their range, unparseable ranges last. */
export function orderContinuityPacks(packs: readonly ContinuityPackInput[]) {
  return [...packs].sort((left, right) => {
    const leftStart = continuityPackRange(left.episodeNumber)?.start ?? Number.MAX_SAFE_INTEGER;
    const rightStart = continuityPackRange(right.episodeNumber)?.start ?? Number.MAX_SAFE_INTEGER;
    return leftStart - rightStart || left.packId - right.packId;
  });
}

/**
 * WHAT this finding is about - the identity behind findingKey and the merge.
 * A missing chapter is identified by its number(s); everything else by the
 * tabs involved, as sourceTabIds: the tab identity that survives draft edits
 * (chapter ids are re-minted on every draft version, see
 * editorialIdentityContract.domain.ts). Pack-level findings have no tab and
 * are identified by their packs.
 */
function findingIdentity(finding: Pick<ContinuityFinding, "kind" | "sourceTabIds" | "packIds" | "chapterNumbers">): string {
  if (finding.kind === "missing_chapter") {
    return `missing_chapter|${[...finding.chapterNumbers].sort().join(",")}`;
  }
  if (finding.sourceTabIds.length > 0) {
    return `${finding.kind}|tabs|${[...finding.sourceTabIds].sort().join("\u0000")}`;
  }
  return `${finding.kind}|packs|${[...finding.packIds].sort((a, b) => a - b).join(",")}`;
}

/** The first and last number of a span; a one-chapter span is one number. */
function spanNumbers(start: number, end: number): string[] {
  return start === end ? [String(start)] : [String(start), String(end)];
}

function buildFinding(input: {
  kind: ContinuityFindingKind;
  severity: "info" | "warning" | "error";
  message: string;
  chapterNumbers?: string[];
  chapterIds?: number[];
  sourceTabIds?: string[];
  packIds?: number[];
  details?: Record<string, unknown>;
  evidenceKey?: string | null;
  confirmedSourceNote?: boolean;
}): ContinuityFinding {
  const sourceTabIds = input.sourceTabIds ?? [];
  const packIds = Array.from(new Set(input.packIds ?? []));
  const chapterNumbers = input.chapterNumbers ?? [];
  const identity = findingIdentity({
    kind: input.kind,
    sourceTabIds,
    packIds,
    chapterNumbers,
  });
  return {
    findingKey: sha256(
      JSON.stringify({ version: EDITORIAL_CONTINUITY_SCAN_VERSION, identity })
    ),
    kind: input.kind,
    severity: input.severity,
    message: input.message,
    chapterNumbers,
    chapterIds: input.chapterIds ?? [],
    sourceTabIds,
    packIds,
    details: input.details ?? {},
    evidenceKey: input.evidenceKey ?? null,
    confirmedSourceNote: input.confirmedSourceNote === true,
  };
}

function median(values: number[]) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.floor((sorted[middle - 1] + sorted[middle]) / 2);
}

/**
 * The text-free analysis. `includeInPackDuplicateContent` is false in pack
 * scope, where the structural engine reports in-pack duplicate content with
 * the evidence the Editorial Workspace already shows.
 */
export function analyzeChapterContinuity(input: {
  chapters: readonly ContinuityChapterInput[];
  packs: readonly ContinuityPackInput[];
  includeInPackDuplicateContent: boolean;
}): ContinuityFinding[] {
  const orderedPacks = orderContinuityPacks(input.packs);
  const packIndex = new Map(orderedPacks.map((pack, index) => [pack.packId, index] as const));
  const chapters = [...input.chapters].sort(
    (left, right) =>
      (packIndex.get(left.packId) ?? 0) - (packIndex.get(right.packId) ?? 0) ||
      left.tabOrder - right.tabOrder ||
      left.chapterId - right.chapterId
  );
  const findings: ContinuityFinding[] = [];

  const classified = chapters.map(chapter => ({
    chapter,
    number: classifyEditorialChapterNumber(chapter.chapterNumber),
  }));

  for (const { chapter, number } of classified) {
    if (number.rangeShaped) {
      findings.push(
        buildFinding({
          kind: "range_shaped_chapter",
          severity: "error",
          message: `Chapter tab "${chapter.title}" carries a range-shaped heading ("${number.raw}") instead of a single chapter number.`,
          chapterNumbers: [number.raw ?? ""],
          chapterIds: [chapter.chapterId],
          sourceTabIds: [chapter.sourceTabId],
          packIds: [chapter.packId],
          details: { tabOrder: chapter.tabOrder, chapterNumber: number.raw },
        })
      );
    } else if (number.kind !== "single") {
      findings.push(
        buildFinding({
          kind: "unnumbered_chapter",
          severity: "info",
          message: `Chapter tab "${chapter.title}" has no chapter number, so it cannot be placed in the chapter sequence.`,
          chapterIds: [chapter.chapterId],
          sourceTabIds: [chapter.sourceTabId],
          packIds: [chapter.packId],
          details: { tabOrder: chapter.tabOrder },
        })
      );
    }
  }

  const singles: Array<{ chapter: ContinuityChapterInput; number: number }> = [];
  for (const { chapter, number } of classified) {
    if (number.kind === "single" && number.singleNumber !== null) {
      // A single number may be decimal ("12.5"); arithmetic below tolerates it.
      const value = Number(number.singleNumber);
      if (Number.isFinite(value)) {
        singles.push({ chapter, number: value });
      }
    }
  }

  // --- pack ranges: overlaps and gaps between the packs of the novel ------
  const missingReported = new Set<number>();
  const rangedPacks = orderedPacks
    .map(pack => ({ pack, range: continuityPackRange(pack.episodeNumber) }))
    .filter((row): row is { pack: ContinuityPackInput; range: { start: number; end: number; count: number } } => row.range !== null);
  for (const pack of orderedPacks) {
    if (pack.episodeNumber && !rangedPacks.some(row => row.pack.packId === pack.packId)) {
      findings.push(
        buildFinding({
          kind: "pack_range_unparsed",
          severity: "info",
          message: `Episode number "${pack.episodeNumber}" of a pack is not a single number or a range, so its coverage cannot be checked.`,
          packIds: [pack.packId],
          details: { episodeNumber: pack.episodeNumber },
        })
      );
    }
  }
  for (let index = 1; index < rangedPacks.length; index += 1) {
    const previous = rangedPacks[index - 1]!;
    const current = rangedPacks[index]!;
    if (current.range.start <= previous.range.end) {
      const overlapStart = current.range.start;
      const overlapEnd = Math.min(current.range.end, previous.range.end);
      findings.push(
        buildFinding({
          kind: "pack_range_overlap",
          severity: "error",
          message:
            overlapStart === overlapEnd
              ? `Two episode packs both cover chapter ${overlapStart}; it is at risk of being published twice.`
              : `Two episode packs both cover chapters ${overlapStart}-${overlapEnd}; every chapter in the overlap is at risk of being published twice.`,
          chapterNumbers: spanNumbers(overlapStart, overlapEnd),
          packIds: [previous.pack.packId, current.pack.packId],
          details: {
            overlapStart,
            overlapEnd,
            ranges: [previous.pack.episodeNumber, current.pack.episodeNumber],
          },
        })
      );
      continue;
    }
    if (current.range.start > previous.range.end + 1) {
      const gapStart = previous.range.end + 1;
      const gapEnd = current.range.start - 1;
      for (let value = gapStart; value <= gapEnd; value += 1) missingReported.add(value);
      findings.push(
        buildFinding({
          kind: "pack_range_gap",
          severity: "warning",
          message:
            gapStart === gapEnd
              ? `No episode pack covers chapter ${gapStart}.`
              : `No episode pack covers chapters ${gapStart}-${gapEnd}.`,
          chapterNumbers: spanNumbers(gapStart, gapEnd),
          packIds: [previous.pack.packId, current.pack.packId],
          details: { gapStart, gapEnd },
        })
      );
    }
  }

  // --- duplicate chapter numbers -------------------------------------------
  const byNumber = new Map<number, typeof singles>();
  for (const single of singles) {
    const bucket = byNumber.get(single.number) ?? [];
    bucket.push(single);
    byNumber.set(single.number, bucket);
  }
  for (const [number, group] of Array.from(byNumber.entries())) {
    if (group.length <= 1) continue;
    findings.push(
      buildFinding({
        kind: "duplicate_chapter_number",
        severity: "error",
        message: `Chapter number ${number} appears in ${group.length} chapter tabs.`,
        chapterNumbers: [String(number)],
        chapterIds: group.map(row => row.chapter.chapterId),
        sourceTabIds: group.map(row => row.chapter.sourceTabId),
        packIds: group.map(row => row.chapter.packId),
        details: {
          tabs: group.map(row => ({ packId: row.chapter.packId, tabOrder: row.chapter.tabOrder })),
        },
      })
    );
  }

  // --- chapters missing inside their own pack's range -----------------------
  const present = new Set(singles.map(single => single.number));
  for (const { pack, range } of rangedPacks) {
    for (let value = range.start; value <= range.end; value += 1) {
      // Present anywhere in the novel is present: a number another pack also
      // covers is an overlap (reported above), not a missing chapter.
      if (present.has(value) || missingReported.has(value)) continue;
      missingReported.add(value);
      findings.push(
        buildFinding({
          kind: "missing_chapter",
          severity: "error",
          message: `Chapter ${value} is inside the pack's range "${pack.episodeNumber}" but has no chapter tab.`,
          chapterNumbers: [String(value)],
          packIds: [pack.packId],
          details: { expectedInRange: { start: range.start, end: range.end } },
        })
      );
    }
  }

  // --- reading-order walk: out-of-order and missing between neighbours ------
  for (let index = 1; index < singles.length; index += 1) {
    const previous = singles[index - 1]!;
    const current = singles[index]!;
    const pair = {
      chapterIds: [previous.chapter.chapterId, current.chapter.chapterId],
      sourceTabIds: [previous.chapter.sourceTabId, current.chapter.sourceTabId],
      packIds: [previous.chapter.packId, current.chapter.packId],
    };
    if (current.number < previous.number) {
      findings.push(
        buildFinding({
          ...pair,
          kind: "out_of_order_chapter",
          severity: "error",
          message: `Chapter ${current.number} comes after chapter ${previous.number} in reading order.`,
          chapterNumbers: [String(previous.number), String(current.number)],
          details: { from: previous.number, to: current.number },
        })
      );
      continue;
    }
    for (let value = Math.floor(previous.number) + 1; value < current.number; value += 1) {
      if (present.has(value) || missingReported.has(value)) continue;
      missingReported.add(value);
      findings.push(
        buildFinding({
          ...pair,
          kind: "missing_chapter",
          severity: "error",
          message: `Chapter ${value} is missing between chapter ${previous.number} and chapter ${current.number}.`,
          chapterNumbers: [String(value)],
          details: { between: { from: previous.number, to: current.number } },
        })
      );
    }
  }

  // --- identical content, empty and unusually short chapters ---------------
  const byStructure = new Map<string, ContinuityChapterInput[]>();
  for (const chapter of chapters) {
    if (chapter.paragraphCount <= 0) continue;
    const bucket = byStructure.get(chapter.structuralSha256) ?? [];
    bucket.push(chapter);
    byStructure.set(chapter.structuralSha256, bucket);
  }
  for (const group of Array.from(byStructure.values())) {
    if (group.length <= 1) continue;
    const crossPack = new Set(group.map(chapter => chapter.packId)).size > 1;
    if (!crossPack && !input.includeInPackDuplicateContent) continue;
    findings.push(
      buildFinding({
        kind: "duplicate_content",
        severity: "error",
        message: `${group.length} chapter tabs contain exactly the same text.`,
        chapterNumbers: group.map(chapter => chapter.chapterNumber ?? ""),
        chapterIds: group.map(chapter => chapter.chapterId),
        sourceTabIds: group.map(chapter => chapter.sourceTabId),
        packIds: group.map(chapter => chapter.packId),
        details: { contentSha256: group[0]!.structuralSha256 },
      })
    );
  }

  const counts = chapters.filter(chapter => chapter.paragraphCount > 0).map(chapter => chapter.paragraphCount);
  const medianParagraphs = median(counts);
  const shortThreshold = medianParagraphs >= 20 ? Math.max(1, Math.floor(medianParagraphs * 0.2)) : 0;
  for (const chapter of chapters) {
    if (chapter.paragraphCount === 0) {
      findings.push(
        buildFinding({
          kind: "empty_tab",
          severity: "error",
          message: `Chapter tab "${chapter.title}" has no paragraphs.`,
          chapterIds: [chapter.chapterId],
          sourceTabIds: [chapter.sourceTabId],
          packIds: [chapter.packId],
          details: { tabOrder: chapter.tabOrder, paragraphCount: 0 },
        })
      );
    } else if (shortThreshold > 0 && chapter.paragraphCount < shortThreshold) {
      findings.push(
        buildFinding({
          kind: "short_chapter",
          severity: "info",
          message: `Chapter tab "${chapter.title}" has only ${chapter.paragraphCount} paragraphs (the median chapter has ${medianParagraphs}) - it may be truncated or incomplete.`,
          chapterNumbers: chapter.chapterNumber ? [chapter.chapterNumber] : [],
          chapterIds: [chapter.chapterId],
          sourceTabIds: [chapter.sourceTabId],
          packIds: [chapter.packId],
          details: {
            paragraphCount: chapter.paragraphCount,
            medianParagraphCount: medianParagraphs,
          },
        })
      );
    }
  }

  return sortFindings(findings, chapters);
}

/**
 * Converts what the existing checkers found in one pack's text into the same
 * finding shape: every structural anomaly, plus the full checker's
 * malformed-heading finding (the only heading/sequence check that needs the
 * text - numbering, order and jumps are computed from metadata above).
 */
export function continuityFindingsFromEngine(input: {
  structuralAnomalies: readonly EditorialStructuralAnomaly[];
  headingFindings: readonly EditorialFullCheckerFinding[];
  chapters: readonly ContinuityChapterInput[];
  /** anomalyKeys an editor confirmed as intentional source notes on this draft. */
  confirmedSourceNoteKeys: ReadonlySet<string>;
}): ContinuityFinding[] {
  const ordered = [...input.chapters].sort(
    (left, right) => left.tabOrder - right.tabOrder || left.chapterId - right.chapterId
  );
  const bySourceTab = new Map(ordered.map(chapter => [chapter.sourceTabId, chapter] as const));
  const resolve = (sourceTabId: string | null) =>
    sourceTabId === null ? undefined : bySourceTab.get(sourceTabId);
  const findings: ContinuityFinding[] = [];

  for (const anomaly of input.structuralAnomalies) {
    const kind = ENGINE_KIND_BY_ANOMALY[anomaly.anomalyType];
    const anchor = resolve(anomaly.sourceTabId);
    const related = anomaly.relatedSourceTabIds.map(resolve).filter((row): row is ContinuityChapterInput => row !== undefined);
    const involved = [anchor, ...related].filter((row): row is ContinuityChapterInput => row !== undefined);
    const chapterIds = involved.map(chapter => chapter.chapterId);
    findings.push(
      buildFinding({
        kind,
        severity: anomaly.severity,
        message: anomaly.message,
        // A missing chapter is identified by its number; it has no tab of its own.
        chapterNumbers:
          anomaly.anomalyType === "missing_expected_chapter"
            ? [anomaly.chapterNumber ?? ""]
            : Array.from(new Set(involved.map(chapter => chapter.chapterNumber ?? "").filter(Boolean))),
        chapterIds: anomaly.anomalyType === "missing_expected_chapter" ? [] : chapterIds,
        sourceTabIds: involved.map(chapter => chapter.sourceTabId),
        packIds: involved.length > 0 ? involved.map(chapter => chapter.packId) : input.chapters.map(chapter => chapter.packId),
        details: { ...anomaly.details, tabTitle: anomaly.tabTitle },
        evidenceKey: anomaly.anomalyKey,
        confirmedSourceNote:
          anomaly.anomalyType === "source_note_only" &&
          input.confirmedSourceNoteKeys.has(anomaly.anomalyKey),
      })
    );
  }

  for (const finding of input.headingFindings) {
    if (finding.code !== "malformed_chapter_heading") continue;
    const chapter = resolve(finding.sourceTabId);
    findings.push(
      buildFinding({
        kind: "malformed_chapter_heading",
        severity: finding.severity,
        message: `Chapter tab "${chapter?.title ?? finding.sourceTabId ?? ""}" has a heading that could not be parsed into a chapter number: ${finding.evidence}`,
        chapterIds: chapter ? [chapter.chapterId] : [],
        sourceTabIds: chapter ? [chapter.sourceTabId] : [],
        packIds: chapter ? [chapter.packId] : [],
        details: { paragraphKey: finding.paragraphKey, heading: finding.evidence },
        evidenceKey: finding.findingId,
      })
    );
  }

  return sortFindings(findings, ordered);
}

/**
 * One merged list: engine findings first (they carry the evidence keys the
 * Editorial Workspace shows), then every metadata finding whose identity the
 * engine did not already report.
 */
export function mergeContinuityFindings(
  engine: readonly ContinuityFinding[],
  metadata: readonly ContinuityFinding[]
): ContinuityFinding[] {
  const seen = new Set<string>();
  const merged: ContinuityFinding[] = [];
  for (const finding of [...engine, ...metadata]) {
    const identity = findingIdentity(finding);
    if (seen.has(identity)) continue;
    seen.add(identity);
    merged.push(finding);
  }
  return merged;
}

function sortFindings(findings: ContinuityFinding[], orderedChapters: ContinuityChapterInput[]) {
  const position = new Map(orderedChapters.map((chapter, index) => [chapter.chapterId, index] as const));
  const rank = (finding: ContinuityFinding) => {
    const first = finding.chapterIds.length > 0 ? Math.min(...finding.chapterIds.map(id => position.get(id) ?? 0)) : Number.MAX_SAFE_INTEGER;
    return { first, kind: finding.kind, numbers: finding.chapterNumbers.join(","), ids: finding.chapterIds.join(",") };
  };
  return [...findings]
    .map(finding => ({ finding, key: rank(finding) }))
    .sort((left, right) => {
      const order = ["error", "warning", "info"];
      return (
        left.key.first - right.key.first ||
        order.indexOf(left.finding.severity) - order.indexOf(right.finding.severity) ||
        left.key.kind.localeCompare(right.key.kind) ||
        left.key.numbers.localeCompare(right.key.numbers, "en", { numeric: true }) ||
        left.key.ids.localeCompare(right.key.ids, "en", { numeric: true })
      );
    })
    .map(entry => entry.finding);
}

export function summarizeContinuityFindings(findings: readonly ContinuityFinding[]) {
  const counts: Record<ContinuityFindingKind, number> = {
    duplicate_chapter_number: 0,
    missing_chapter: 0,
    out_of_order_chapter: 0,
    unnumbered_chapter: 0,
    range_shaped_chapter: 0,
    malformed_chapter_heading: 0,
    duplicate_content: 0,
    near_duplicate_content: 0,
    short_chapter: 0,
    empty_tab: 0,
    end_only_tab: 0,
    heading_only_tab: 0,
    source_note_only: 0,
    tab_count_mismatch: 0,
    pack_range_overlap: 0,
    pack_range_gap: 0,
    pack_range_unparsed: 0,
  };
  for (const finding of findings) counts[finding.kind] += 1;
  return {
    findingCount: findings.length,
    errorCount: findings.filter(finding => finding.severity === "error").length,
    warningCount: findings.filter(finding => finding.severity === "warning").length,
    infoCount: findings.filter(finding => finding.severity === "info").length,
    counts,
  };
}

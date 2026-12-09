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

/**
 * Consecutive missing chapter numbers get one finding each up to this many; a
 * longer run becomes ONE range finding. The distance between two chapter
 * numbers comes from user-controlled metadata (a pack's episode range, a
 * chapter heading) and has no upper bound, so a run is never walked number by
 * number beyond this size.
 */
export const CONTINUITY_MISSING_RUN_MAX = 50;

/**
 * A scan answer carries at most this many findings. The summary always counts
 * every finding of the scan, so a truncated answer still tells how much is
 * wrong and where to drill down.
 */
export const CONTINUITY_FINDINGS_MAX = 100;

/**
/**
 * Comparing chapter tabs for near-identical text looks at every PAIR of
 * them, so its work grows with the square of the tab count and with the
 * length of the tabs - and it runs synchronously on the server's event loop
 * (measured: 300 tabs -> 28 s). One call does it while
 * `continuityEnginePairChars` stays within this budget (a 50-chapter pack of
 * 10,000-character chapters, about two seconds on a small runner); a bigger
 * pack is compared in `continuityWindows`, one per call, until every pair
 * was compared once. Every other check of a pack scan runs over the whole
 * pack whatever its size.
 */
export const CONTINUITY_ENGINE_MAX_PAIR_CHARS = 50 * 50 * 10_000;

/**
 * What a tab counts for in the pairwise budget: its text length when the
 * engines would pair it up, else nothing. The engines only pair up tabs
 * whose body is at least 500 characters, and strip less text than that.
 */
export function continuityComparedLength(tab: { paragraphs: ReadonlyArray<{ text: string }> }): number {
  const length = tab.paragraphs.reduce((sum, paragraph) => sum + paragraph.text.length, 0);
  return length >= 500 ? length : 0;
}

/**
 * The text the engines read to compare every pair of these tabs once: each
 * pair reads both bodies.
 */
export function continuityEnginePairChars(
  tabs: ReadonlyArray<{ paragraphs: ReadonlyArray<{ text: string }> }>
): number {
  const lengths = tabs.map(continuityComparedLength).filter(length => length > 0);
  // Each tab is compared with every other tab once: n - 1 pairs per tab.
  return Math.max(lengths.length - 1, 0) * lengths.reduce((sum, length) => sum + length, 0);
}

// ---------------------------------------------------------------------------
// Windows - how a pack above the budget is compared until every pair was
// ---------------------------------------------------------------------------

export type ContinuityWindowTab = { tabOrder: number; paragraphs: ReadonlyArray<{ text: string }> };

/** A run of chapter tabs, named by the tabOrder of its first and last tab. */
export type ContinuityWindowSpan = { fromTabOrder: number; toTabOrder: number };

/**
 * One window of a pack too large for one call, as indexes into the tabs the
 * chain was cut for (reading order): every tab of `rows` is compared with
 * the tabs after it, from `first` through `last`. The windows of a pack are
 * numbered from 0 and never overlap: together they compare every pair of
 * chapter tabs exactly once.
 */
export type ContinuityWindowPlan = {
  index: number;
  /** How many windows the pack has. */
  count: number;
  /** Consecutive tab indexes: the tabs compared with the tabs after them. */
  rows: ReadonlyArray<number>;
  /** First and last tab index any of them is compared with. */
  first: number;
  last: number;
};

/**
 * Cuts the pairwise comparison of a reading-ordered pack into windows that
 * each stay within `budgetPairChars`: first one tab against as many tabs
 * after it as fit (a very long chapter against a big pack needs more than
 * one window for its own row), then - once that reaches the end of the pack
 * - as many tabs behind it as fit too. A pack that fits one call gets at
 * most one window; a pack with nothing to compare gets none.
 */
export function continuityWindows(
  orderedTabs: readonly ContinuityWindowTab[],
  input: { budgetPairChars: number }
): ContinuityWindowPlan[] {
  const tabCount = orderedTabs.length;
  const lengths = orderedTabs.map(continuityComparedLength);
  const prefix = [0];
  for (const length of lengths) prefix.push(prefix[prefix.length - 1]! + length);
  /** Text read to compare tabs `a`..`b` with the tabs after each of them, from `first` through `last`. */
  const cost = (a: number, b: number, first: number, last: number) => {
    let total = 0;
    for (let row = a; row <= b; row += 1) {
      const from = Math.max(first, row + 1);
      if (from > last) continue;
      total += (last - from + 1) * lengths[row]! + (prefix[last + 1]! - prefix[from]!);
    }
    return total;
  };

  const plans: Array<Omit<ContinuityWindowPlan, "count">> = [];
  let a = 0;
  let first = 1;
  while (a < tabCount - 1 && first < tabCount) {
    let last = first;
    while (last + 1 < tabCount && cost(a, a, first, last + 1) <= input.budgetPairChars) last += 1;
    // Tabs behind the first one only while each one's whole row lies inside
    // this window's columns - a tab joined in the middle would lose pairs.
    let b = a;
    while (
      last === tabCount - 1 &&
      first <= b + 2 &&
      b + 1 < tabCount - 1 &&
      cost(a, b + 1, first, last) <= input.budgetPairChars
    ) {
      b += 1;
    }
    plans.push({
      index: plans.length,
      rows: Array.from({ length: b - a + 1 }, (_, offset) => a + offset),
      first,
      last,
    });
    if (last < tabCount - 1) {
      first = last + 1;
    } else {
      a = b + 1;
      first = a + 1;
    }
  }
  return plans.map(plan => ({ ...plan, count: plans.length }));
}

// ---------------------------------------------------------------------------
// Coverage - what an answer says about its own completeness
// ---------------------------------------------------------------------------

/** The checks a continuity answer is made of, and what each one looks at. */
export const CONTINUITY_CHECKS = {
  chapter_tab_shape:
    "empty, end-only, heading-only and source-note-only chapter tabs",
  pack_structure:
    "duplicate chapter numbers, chapters missing from the pack's range, tab count against the range",
  heading_sequence:
    "headings that do not parse into a chapter number, and the chapter order and jumps",
  duplicate_content:
    "chapters whose text is identical or near-identical, compared pair by pair",
  metadata_sequence:
    "numbering and reading order, pack ranges, chapters with identical text by digest, empty and unusually short chapters - without reading the text",
} as const;
export type ContinuityCheckName = keyof typeof CONTINUITY_CHECKS;

export type ContinuityCheckStatus = {
  name: ContinuityCheckName;
  /** ran: over everything in scope. partial: over part of it. skipped: in scope but not run. not_in_scope: this kind of scan never runs it. */
  status: "ran" | "partial" | "skipped" | "not_in_scope";
  /** Why a check is partial, skipped or out of scope; null when it ran. */
  reason: string | null;
};

export type ContinuityCoverage = {
  /**
   * "complete": every check of this scan's kind ran over everything in
   * scope. "partial": this answer covers part of a pack - `scope` says which
   * window, `nextWindow` says what to ask for next.
   */
  status: "complete" | "partial";
  /** What the answer covers: the whole pack, one window of a pack, or - novel scope - no text at all. */
  scope:
    | { kind: "pack"; tabCount: number }
    | {
        kind: "window";
        /** Position of this window among the pack's windows, from 0. */
        index: number;
        /** How many windows the pack has. */
        count: number;
        /** The chapters compared with the chapters after them, and up to which chapter (tabOrder as chapter.list shows it). */
        chapters: ContinuityWindowSpan;
        comparedWith: ContinuityWindowSpan;
        /** How many chapters of the pack this window read. */
        tabCount: number;
        packTabCount: number;
      }
    | { kind: "novel"; packCount: number };
  checks: ContinuityCheckStatus[];
  /**
   * What the agent should ask for next, and the draft it belongs to: the rest
   * of this answer's findings (`offset` > 0, same window, with `tag` - the
   * list of findings the page was cut from), the next window, or null when
   * neither is left.
   */
  nextWindow: { index: number; draftId: number; offset: number; tag?: string } | null;
};

/** How far the pairwise duplicate-content comparison got in a pack-scope scan. */
export type ContinuityDuplicateCoverage =
  /** Compared every chapter tab of the pack with every other one: identical and near-identical text. */
  | { kind: "pack" }
  /**
   * One window of a pack above the budget: the answer that starts the scan
   * reports the pack's identical text with it, and this window's
   * near-identical pairs.
   */
  | {
      kind: "window";
      index: number;
      count: number;
      chapters: ContinuityWindowSpan;
      comparedWith: ContinuityWindowSpan;
      tabCount: number;
    };

const spanText = (span: ContinuityWindowSpan) =>
  span.fromTabOrder === span.toTabOrder ? String(span.fromTabOrder) : `${span.fromTabOrder}..${span.toTabOrder}`;

export function buildContinuityCoverage(input: {
  kind: "novel" | "pack";
  tabCount: number;
  packCount: number;
  duplicateContent: ContinuityDuplicateCoverage;
  nextWindow: ContinuityCoverage["nextWindow"];
}): ContinuityCoverage {
  const textCheck = (
    name: ContinuityCheckName,
    status: ContinuityCheckStatus["status"],
    reason: string | null = null
  ): ContinuityCheckStatus => ({
    name,
    status,
    reason,
  });
  if (input.kind === "novel") {
    return {
      status: "complete",
      scope: { kind: "novel", packCount: input.packCount },
      checks: [
        textCheck("metadata_sequence", "ran"),
        ...(["chapter_tab_shape", "pack_structure", "heading_sequence", "duplicate_content"] as ContinuityCheckName[]).map(
          name => textCheck(name, "not_in_scope", "A novel scan does not read the text. Scan a packId for the text checks.")
        ),
      ],
      nextWindow: null,
    };
  }
  const compared = input.duplicateContent;
  const duplicate =
    compared.kind === "pack"
      ? textCheck("duplicate_content", "ran")
      : textCheck(
          "duplicate_content",
          "partial",
          `Near-identical text was compared for chapters tabOrder ${spanText(compared.chapters)} against the chapters after them, up to tabOrder ${compared.comparedWith.toTabOrder} - window ${compared.index + 1} of ${compared.count}. ${
            input.nextWindow
              ? "Continue with the next window: the windows together compare every pair of chapter tabs once."
              : "This is the last window: with the windows before it, every pair of chapter tabs has been compared."
          } ${
            compared.index === 0
              ? "Every other check ran over the whole pack in this answer."
              : "Every other check ran over the whole pack in the answer that started this scan; this answer carries only what its window adds."
          }`
        );
  return {
    status: compared.kind === "pack" ? "complete" : "partial",
    scope:
      compared.kind === "window"
        ? {
            kind: "window",
            index: compared.index,
            count: compared.count,
            chapters: compared.chapters,
            comparedWith: compared.comparedWith,
            tabCount: compared.tabCount,
            packTabCount: input.tabCount,
          }
        : { kind: "pack", tabCount: input.tabCount },
    checks: [
      textCheck("chapter_tab_shape", "ran"),
      textCheck("pack_structure", "ran"),
      textCheck("heading_sequence", "ran"),
      duplicate,
      textCheck("metadata_sequence", "ran"),
    ],
    nextWindow: input.nextWindow,
  };
}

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

type NumberRange = { start: number; end: number };

/**
 * Chapter numbers already reported as missing, kept as sorted disjoint
 * RANGES rather than a Set of numbers: two pack ranges or two chapter
 * headings can be billions of numbers apart, so a gap is recorded as one
 * interval instead of being enumerated.
 */
function addReportedRange(reported: NumberRange[], range: NumberRange): void {
  let start = range.start;
  let end = range.end;
  const merged: NumberRange[] = [];
  for (const known of reported) {
    // Overlapping and touching ranges become one.
    if (known.end < start - 1 || known.start > end + 1) {
      merged.push(known);
      continue;
    }
    start = Math.min(start, known.start);
    end = Math.max(end, known.end);
  }
  merged.push({ start, end });
  merged.sort((left, right) => left.start - right.start);
  reported.length = 0;
  reported.push(...merged);
}

/** The parts of `span` the sorted disjoint `reported` ranges do not cover. */
function subtractRanges(span: NumberRange, reported: readonly NumberRange[]): NumberRange[] {
  const out: NumberRange[] = [];
  let cursor = span.start;
  for (const range of reported) {
    if (range.end < cursor) continue;
    if (range.start > span.end) break;
    if (range.start > cursor) out.push({ start: cursor, end: range.start - 1 });
    cursor = range.end + 1;
    if (cursor > span.end) return out;
  }
  if (cursor <= span.end) out.push({ start: cursor, end: span.end });
  return out;
}

/**
 * Runs of consecutive numbers of a BOUNDED range that `isMissing` accepts.
 * Only used where the range width is already capped (a pack's own range), so
 * the walk is always short.
 */
function missingRuns(
  range: NumberRange,
  isMissing: (value: number) => boolean
): NumberRange[] {
  const runs: NumberRange[] = [];
  let start: number | null = null;
  for (let value = range.start; value <= range.end; value += 1) {
    if (isMissing(value)) {
      if (start === null) start = value;
    } else if (start !== null) {
      runs.push({ start, end: value - 1 });
      start = null;
    }
  }
  if (start !== null) runs.push({ start, end: range.end });
  return runs;
}

/** First index in the ascending `values` whose entry is >= `target`. */
function lowerBound(values: readonly number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle]! < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * `range` split at the integers of the ascending `present` list inside it -
 * without ever walking the range: the span between two chapter numbers can be
 * billions wide, only the present numbers inside it are visited.
 */
function excludePresent(range: NumberRange, present: readonly number[]): NumberRange[] {
  const out: NumberRange[] = [];
  let cursor = range.start;
  for (let index = lowerBound(present, cursor); index < present.length; index += 1) {
    const value = present[index]!;
    if (value > range.end) break;
    if (value === cursor) {
      cursor += 1;
      continue;
    }
    out.push({ start: cursor, end: value - 1 });
    cursor = value + 1;
  }
  if (cursor <= range.end) out.push({ start: cursor, end: range.end });
  return out;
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
  const reported: NumberRange[] = [];
  const rangedPacks = orderedPacks
    .map(pack => ({ pack, range: continuityPackRange(pack.episodeNumber) }))
    .filter((row): row is { pack: ContinuityPackInput; range: { start: number; end: number; count: number } } => row.range !== null);
  const rangedPackIds = new Set(rangedPacks.map(row => row.pack.packId));
  for (const pack of orderedPacks) {
    if (pack.episodeNumber && !rangedPackIds.has(pack.packId)) {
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
      // Recorded as one interval: two far-apart ranges must never be walked.
      addReportedRange(reported, { start: gapStart, end: gapEnd });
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
          // The chapterIds / sourceTabIds of the finding stay complete; this
          // per-tab breakdown is capped so one finding cannot fill the answer.
          tabs: group.slice(0, CONTINUITY_FINDINGS_MAX).map(row => ({
            packId: row.chapter.packId,
            tabOrder: row.chapter.tabOrder,
          })),
          ...(group.length > CONTINUITY_FINDINGS_MAX ? { tabsTruncated: true } : {}),
        },
      })
    );
  }

  // --- chapters missing inside their own pack's range -----------------------
  const present = new Set(singles.map(single => single.number));
  const presentIntegers = Array.from(present)
    .filter(value => Number.isInteger(value))
    .sort((left, right) => left - right);

  /**
   * Reports a run of missing numbers and marks it reported. A short run is
   * one finding per number; a long run is ONE finding for the whole range.
   */
  const reportMissing = (
    run: NumberRange,
    origin: {
      message: (count: number, first: number, last: number | null) => string;
      chapterIds?: number[];
      sourceTabIds?: string[];
      packIds?: number[];
      details: (count: number) => Record<string, unknown>;
    }
  ) => {
    const count = run.end - run.start + 1;
    addReportedRange(reported, run);
    const finding = (first: number, last: number | null) =>
      buildFinding({
        kind: "missing_chapter",
        severity: "error",
        message: origin.message(last === null ? 1 : count, first, last),
        chapterNumbers: last === null ? [String(first)] : spanNumbers(first, last),
        chapterIds: origin.chapterIds,
        sourceTabIds: origin.sourceTabIds,
        packIds: origin.packIds,
        details: origin.details(last === null ? 1 : count),
      });
    if (count > CONTINUITY_MISSING_RUN_MAX) {
      findings.push(finding(run.start, run.end));
      return;
    }
    for (let value = run.start; value <= run.end; value += 1) {
      findings.push(finding(value, null));
    }
  };

  for (const { pack, range } of rangedPacks) {
    // Present anywhere in the novel is present: a number another pack also
    // covers is an overlap (reported above), not a missing chapter. The walk
    // is bounded by the pack range width itself.
    for (const missing of missingRuns(range, value => !present.has(value))) {
      for (const run of subtractRanges(missing, reported)) {
        reportMissing(run, {
          packIds: [pack.packId],
          message: (count, first, last) =>
            last === null
              ? `Chapter ${first} is inside the pack's range "${pack.episodeNumber}" but has no chapter tab.`
              : `Chapters ${first}-${last} are inside the pack's range "${pack.episodeNumber}" but have no chapter tab (${count} numbers in a row).`,
          details: count => ({
            expectedInRange: { start: range.start, end: range.end },
            ...(count > 1 ? { missingCount: count } : {}),
          }),
        });
      }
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
    // The span between two chapter numbers is subtracted and split by the
    // chapters that exist - never walked number by number, because a mistyped
    // heading can put it billions of numbers away.
    const span = { start: Math.floor(previous.number) + 1, end: Math.ceil(current.number) - 1 };
    for (const uncovered of subtractRanges(span, reported)) {
      for (const run of excludePresent(uncovered, presentIntegers)) {
        reportMissing(run, {
          chapterIds: pair.chapterIds,
          sourceTabIds: pair.sourceTabIds,
          packIds: pair.packIds,
          message: (count, first, last) =>
            last === null
              ? `Chapter ${first} is missing between chapter ${previous.number} and chapter ${current.number}.`
              : `Chapters ${first}-${last} are missing between chapter ${previous.number} and chapter ${current.number} (${count} numbers in a row).`,
          details: count => ({
            between: { from: previous.number, to: current.number },
            ...(count > 1 ? { missingCount: count } : {}),
          }),
        });
      }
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

/**
 * The one order the pages of an answer are cut from: `lead` findings before
 * all others (what a window adds to what the pack's other answers already
 * said, so a flood of errors cannot hide it), every error before any warning
 * and every warning before any info, and among equals the order the scan
 * produced. It is the same for every page, so following `nextOffset` reaches
 * every finding exactly once.
 */
function findingsPageOrder(findings: readonly ContinuityFinding[], lead: ReadonlySet<ContinuityFinding>) {
  const rank = { error: 0, warning: 1, info: 2 } as const;
  return findings
    .map((finding, index) => ({ finding, index }))
    .sort(
      (left, right) =>
        Number(lead.has(right.finding)) - Number(lead.has(left.finding)) ||
        rank[left.finding.severity] - rank[right.finding.severity] ||
        left.index - right.index
    );
}

/**
 * Keeps a scan answer usable by an agent: at most CONTINUITY_FINDINGS_MAX
 * findings - one page of the whole list in the order above. A page keeps the
 * order the scan produced. `truncated` says the list goes on past this page
 * and `nextOffset` is where the next one starts, null after the last.
 *
 * `tag` identifies the whole ordered list a page was cut from, for a list
 * longer than one page. The scan runs again for every page (nothing is
 * stored), so the caller hands the tag on with the page and refuses a request
 * whose tag is not the list the scan produces now: a page is only ever a
 * slice of the list it was asked from, whatever made the list change.
 *
 * The summary is always taken over the untruncated list.
 */
export function limitContinuityFindings(
  findings: readonly ContinuityFinding[],
  lead: ReadonlySet<ContinuityFinding> = new Set(),
  offset = 0
): { findings: ContinuityFinding[]; truncated: boolean; nextOffset: number | null; tag: string | null } {
  if (offset === 0 && findings.length <= CONTINUITY_FINDINGS_MAX) {
    return { findings: [...findings], truncated: false, nextOffset: null, tag: null };
  }
  const order = findingsPageOrder(findings, lead);
  const page = order.slice(offset, offset + CONTINUITY_FINDINGS_MAX);
  const nextOffset = offset + page.length < findings.length ? offset + page.length : null;
  return {
    findings: page.sort((left, right) => left.index - right.index).map(entry => entry.finding),
    truncated: nextOffset !== null,
    nextOffset,
    tag: sha256(order.map(entry => entry.finding.findingKey).join("\n")).slice(0, 16),
  };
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

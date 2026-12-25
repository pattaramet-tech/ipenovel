import { createHash } from "node:crypto";
import { EPISODE_METADATA_COLUMNS } from "./episodeColumns";
import { identicalPackMarkerLines } from "./packageMergeMarkers";
import { projectPackageToc } from "./packageTocProjectionService";
import { normalizeEpisodeRange } from "./readerService";

/**
 * IPE-PACK-MERGE-02 - the pure decision layer of the admin-only package merge.
 *
 * A "package" is an episodes row of saleMode "package" whose content bundles
 * many chapters behind headings ("บทที่ 451 ..."). Retiring one package into
 * another moves every reader of the first onto the second, so the second must
 * be PROVEN to hold every chapter the first held. Nothing about the package
 * on its way out has to match - not its price, title or label (OLD "9451 -
 * 9500" is the normal case: a wrong label over the same fifty chapters). The
 * label of the surviving package does have to be right: a target that
 * disagrees with its own headings is a mislabeled package, and is fixed before
 * anything is merged into it.
 *
 * Coverage - how the source's chapters are proven present in the target
 * (judgeCoverage). Exactly one of these proofs holds:
 *
 *   same        - both hold the same chapter numbers. Bodies that differ are
 *                 listed chapter by chapter and need an explicit content
 *                 confirmation. A target chapter demonstrably holding
 *                 ANOTHER chapter's text - swapped, shifted, duplicated - is a
 *                 blocker: no confirmation accepts it.
 *   expanded    - the target holds every source chapter under the same number
 *                 with an equal body, plus more. Every original body is proven
 *                 on its own, never inferred from its position, and the extra
 *                 chapters need an explicit expansion confirmation.
 *   renumbered  - the numbers differ and every source body is found exactly
 *                 once in the target, in the source's order: unique, one-to-
 *                 one, order preserving, covering the whole source. Extra
 *                 target chapters need the expansion confirmation.
 *   unverified  - none of the above. Always a blocker: a chapter a reader paid
 *                 for is never waived through by a confirmation.
 *
 * Bodies are compared after whitespace normalization with the heading line
 * excluded: a reflowed or re-padded text is the same chapter, and a renumbered
 * or retitled heading is not a content change.
 *
 * Nothing here reads or writes a database. The service
 * (packageMergeService.ts) loads facts under lock and hands them in, so every
 * rule below is unit-testable and identical between preview and execute.
 *
 * IPE-PACK-MERGE-03 - the source is REMOVED from `episodes`, not hidden. What
 * makes that safe is decided here too: the source must not be named by Writer
 * Studio (SOURCE_IN_EDITORIAL_FLOW - two real foreign keys point at it), every
 * column of the row is archived in a snapshot whose hashes undo recomputes
 * (verifySourceSnapshot), and a soft merge made before is converted into a
 * physical archive only on a fresh proof (evaluateConversion).
 */

export type PackageMergeBlockerCode =
  | "SOURCE_MISSING"
  | "TARGET_MISSING"
  | "SAME_EPISODE"
  | "SOURCE_NOT_PACKAGE"
  | "TARGET_NOT_PACKAGE"
  | "NOVEL_MISMATCH"
  | "SOURCE_NOT_PUBLISHED"
  | "TARGET_NOT_PUBLISHED"
  | "SOURCE_MISSING_CONTENT"
  | "TARGET_MISSING_CONTENT"
  | "SOURCE_NO_HEADINGS"
  | "TARGET_NO_HEADINGS"
  /** The target cannot be proven to hold every source chapter - see the detail's `reason`. */
  | "HEADING_MISMATCH"
  | "TARGET_LABEL_MISMATCH"
  | "FREE_ACCESS_LOST"
  | "INVALID_SEQUENCE"
  | "EMPTY_SOURCE_CHAPTER"
  | "EMPTY_TARGET_CHAPTER"
  | "UNSAFE_MAPPINGS"
  | "PENDING_ORDERS"
  | "PENDING_UPGRADES"
  | "SOURCE_ALREADY_MERGED"
  | "TARGET_ALREADY_MERGED"
  /**
   * IPE-PACK-MERGE-03 - Writer Studio still names the source: an editorial
   * stage row or a publish-run item holds a real foreign key onto it
   * (wees_episode_fk ON DELETE NO ACTION would refuse the removal outright;
   * wpi_episode_fk ON DELETE SET NULL would silently orphan the link).
   */
  | "SOURCE_IN_EDITORIAL_FLOW"
  /** IPE-PACK-MERGE-03 conversion - the soft-merged source row is no longer exactly what its record says was merged. */
  | "SOURCE_CHANGED_SINCE_MERGE"
  /** IPE-REPACK-01 - the source package takes part in a realignment that is still in effect: buyers read it, or were transferred from it. */
  | "SOURCE_IN_REPACK"
  /** IPE-REPACK-01 - the target package takes part in a realignment that is still in effect. */
  | "TARGET_IN_REPACK";

export type PackageMergeWarningCode =
  | "SOURCE_LABEL_MISMATCH"
  /** Chapters under the same number whose prose differs - what the content confirmation is about. */
  | "CONTENT_DIFFERS"
  | "PRICE_DIFFERS"
  | "CART_LINES"
  | "OTHER_PACKS_OVERLAP"
  /** An inline "#N" line between two chapters, read as prose (see packageMergeMarkers.ts). */
  | "INLINE_HASH_MARKER";

export interface PackageMergeIssue<Code extends string> {
  code: Code;
  /** Thai, administrator-facing. Never carries package text. */
  message: string;
  detail: Record<string, unknown>;
}

export type PackageMergeBlocker = PackageMergeIssue<PackageMergeBlockerCode>;
export type PackageMergeWarning = PackageMergeIssue<PackageMergeWarningCode>;

export type PackageMergeErrorCode =
  | PackageMergeBlockerCode
  | "INVALID_INPUT"
  | "PREVIEW_STALE"
  | "ACTOR_NOT_ADMIN"
  | "RECORD_NOT_FOUND"
  | "RECORD_NOT_ACTIVE"
  | "UNDO_UNSAFE"
  /** IPE-PACK-MERGE-03 - the stored snapshot of the removed source no longer hashes to itself, or no longer describes the record it belongs to. */
  | "UNDO_SNAPSHOT_DAMAGED"
  /** IPE-PACK-MERGE-03 - another episodes row has taken the removed source's exact id; restoring would collide. */
  | "UNDO_ID_REUSED"
  /** IPE-PACK-MERGE-03 - another episode of the novel now carries the removed source's label; unique_novel_episode would refuse the restore. */
  | "UNDO_LABEL_REUSED"
  /** IPE-PACK-MERGE-03 - a chapter mapping the archive removed has been recreated in the meantime. */
  | "UNDO_DEPENDENTS_REUSED"
  /** IPE-PACK-MERGE-03 - the source row holds a time the database could not state as a whole second. Archiving it would store "no time" and lose that date, so nothing is removed. */
  | "SOURCE_SNAPSHOT_UNAVAILABLE"
  | "CONFIRMATION_REQUIRED"
  /** The target holds chapters beyond the source and the administrator did not affirm that. */
  | "EXPANSION_CONFIRMATION_REQUIRED"
  /** Same-numbered chapters differ in prose and the administrator did not affirm that. */
  | "CONTENT_CONFIRMATION_REQUIRED"
  | "DATABASE_UNAVAILABLE";

export class PackageMergeError extends Error {
  constructor(readonly code: PackageMergeErrorCode) {
    super(code);
    this.name = "PackageMergeError";
  }
}

/** The columns of an episodes row the merge decides on. */
export interface PackageRowInput {
  id: number;
  novelId: number;
  episodeNumber: string;
  title: string;
  price: string | number | null;
  isFree: boolean | number | null;
  isPublished: boolean | number | null;
  saleMode: string | null;
  fileUrl: string | null;
  content: string | null;
  updatedAt: Date | string | null;
}

export interface HeadingFacts {
  /** Chapter numbers in the order the text holds them, normalized ("0451" -> "451"). */
  numbers: string[];
  first: string | null;
  last: string | null;
  min: number | null;
  max: number | null;
  allIntegers: boolean;
}

/** One chapter of a package text: its heading number and its body. */
export interface PackageChapter {
  /** Chapter number as the heading prints it, normalized ("0451" -> "451"). */
  number: string;
  /** Everything after the heading line up to the next heading, whitespace-normalized. */
  body: string;
}

export interface PackageText {
  headings: HeadingFacts;
  chapters: PackageChapter[];
}

export const MAX_LISTED_HEADINGS = 200;
export const MAX_LISTED_IDS = 20;

function normalizeHeadingNumber(raw: string): string {
  const value = Number(raw);
  return Number.isFinite(value) ? String(value) : raw;
}

/** Order- and whitespace-insensitive text identity. */
function looseText(text: string): string {
  return text.replace(/[\s\uFEFF]+/g, " ").trim();
}

const NO_SKIPPED_LINES: ReadonlySet<number> = new Set();

/**
 * The chapters of a package text, read the way the reader's TOC reads the
 * headings. `skipLines` are heading-shaped lines to read as prose instead (an
 * inline "#N" marker); the line then stays in the chapter it sits in.
 */
export function readChapters(content: string | null | undefined, skipLines: ReadonlySet<number> = NO_SKIPPED_LINES): PackageText {
  const text = content ?? "";
  const entries = projectPackageToc(text).filter((entry) => !skipLines.has(entry.lineIndex));
  const numbers = entries.map((entry) => normalizeHeadingNumber(entry.chapterNumber));
  const numeric = numbers.map(Number).filter((value) => Number.isFinite(value));
  const headings: HeadingFacts = {
    numbers,
    first: numbers[0] ?? null,
    last: numbers[numbers.length - 1] ?? null,
    min: numeric.length ? Math.min(...numeric) : null,
    max: numeric.length ? Math.max(...numeric) : null,
    allIntegers: numeric.length === numbers.length && numbers.every((value) => /^\d+$/.test(value)),
  };
  if (entries.length === 0) return { headings, chapters: [] };
  const lines = text.split("\n");
  const chapters = entries.map((entry, index) => ({
    number: numbers[index],
    body: looseText(lines.slice(entry.lineIndex + 1, entries[index + 1]?.lineIndex ?? lines.length).join("\n")),
  }));
  return { headings, chapters };
}

/** The real chapter headings of a package text, read the way the reader's TOC reads them. */
export function extractHeadings(content: string | null | undefined, skipLines?: ReadonlySet<number>): HeadingFacts {
  return readChapters(content, skipLines).headings;
}

/** "451 - 500" -> { start: 451, end: 500 }. Anything that is not a numeric range is null. */
export function labelBounds(episodeNumber: unknown): { start: number; end: number } | null {
  const match = normalizeEpisodeRange(episodeNumber).match(/^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end < start) return null;
  return { start, end };
}

/**
 * A label agrees with its text when its range is exactly the range of the real
 * headings and, for whole-number chapters, the text holds every chapter the
 * range announces - "451 - 500" over 49 distinct headings announces a chapter
 * that is not there. A heading printed twice does not count twice.
 */
export function labelMatchesHeadings(bounds: { start: number; end: number } | null, headings: HeadingFacts): boolean {
  if (!bounds || headings.min === null || headings.max === null) return false;
  if (headings.min !== bounds.start || headings.max !== bounds.end) return false;
  if (headings.allIntegers) {
    return new Set(headings.numbers).size === bounds.end - bounds.start + 1;
  }
  return true;
}

function consecutive(headings: HeadingFacts): boolean {
  return headings.allIntegers && headings.numbers.every((value, index) =>
    Number.isSafeInteger(Number(value)) && Number(value) === Number(headings.first) + index
  );
}

/** A heading alone cannot replace the chapter a reader paid for. */
function firstEmptyChapter(chapters: PackageChapter[]): string | null {
  return chapters.find((chapter) => chapter.body === "")?.number ?? null;
}

function contentOf(row: PackageRowInput): string {
  return row.content ?? "";
}

export function isPackageRow(row: PackageRowInput): boolean {
  if (row.saleMode === "package") return true;
  if (row.saleMode === "chapter") return false;
  // Legacy fallback, same priority as readerService.resolveSaleMode.
  if (row.fileUrl && row.fileUrl.trim().length > 0) return true;
  return labelBounds(row.episodeNumber) !== null;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function priceText(price: string | number | null): string {
  return price === null || price === undefined ? "" : String(price);
}

export interface OwnershipChannel {
  order: number[];
  wallet: number[];
  gift: number[];
}

export interface OwnershipSummary {
  orders: number;
  wallet: number;
  gifts: number;
  /** Distinct readers across the three channels. */
  totalOwners: number;
}

export function summarizeOwnership(channel: OwnershipChannel): OwnershipSummary {
  return {
    orders: new Set(channel.order).size,
    wallet: new Set(channel.wallet).size,
    gifts: new Set(channel.gift).size,
    totalOwners: distinctOwners(channel).size,
  };
}

function distinctOwners(channel: OwnershipChannel): Set<number> {
  return new Set([...channel.order, ...channel.wallet, ...channel.gift]);
}

/**
 * Who gains what. `overlap` are the readers who already own the target as
 * well - they gain nothing and are never granted anything twice; `newRights`
 * are the source owners who do not. Derived rights are computed per reader
 * from real entitlement rows at read time, so these are counts of people, not
 * of grants to write.
 */
export function ownershipEffect(source: OwnershipChannel, target: OwnershipChannel) {
  const sourceOwners = distinctOwners(source);
  const targetOwners = distinctOwners(target);
  const overlapIds = Array.from(sourceOwners).filter((id) => targetOwners.has(id)).sort((a, b) => a - b);
  return {
    source: summarizeOwnership(source),
    target: summarizeOwnership(target),
    overlap: overlapIds.length,
    newRights: sourceOwners.size - overlapIds.length,
    overlapIds,
  };
}

export interface PackageComparison {
  sourceHeadings: string[];
  targetHeadings: string[];
  headingCount: { source: number; target: number };
  headingSetsIdentical: boolean;
  headingOrderIdentical: boolean;
  missingInTarget: string[];
  extraInTarget: string[];
  contentIdentical: boolean;
  contentIdenticalIgnoringWhitespace: boolean;
  contentLength: { source: number; target: number };
  sourceContentSha256: string;
  targetContentSha256: string;
  sourceLabelMatchesHeadings: boolean;
  targetLabelMatchesHeadings: boolean;
}

export function comparePackages(source: PackageRowInput, target: PackageRowInput): PackageComparison {
  return comparePackagesWithHeadings(source, target, extractHeadings(contentOf(source)), extractHeadings(contentOf(target)));
}

function comparePackagesWithHeadings(
  source: PackageRowInput,
  target: PackageRowInput,
  sourceHeadings: HeadingFacts,
  targetHeadings: HeadingFacts
): PackageComparison {
  const sourceSet = new Set(sourceHeadings.numbers);
  const targetSet = new Set(targetHeadings.numbers);
  const sameSize = sourceSet.size === targetSet.size;
  const headingSetsIdentical = sameSize && sourceHeadings.numbers.every((value) => targetSet.has(value));
  const sourceText = contentOf(source);
  const targetText = contentOf(target);
  return {
    sourceHeadings: sourceHeadings.numbers.slice(0, MAX_LISTED_HEADINGS),
    targetHeadings: targetHeadings.numbers.slice(0, MAX_LISTED_HEADINGS),
    headingCount: { source: sourceHeadings.numbers.length, target: targetHeadings.numbers.length },
    headingSetsIdentical,
    headingOrderIdentical: headingSetsIdentical && sourceHeadings.numbers.join("|") === targetHeadings.numbers.join("|"),
    missingInTarget: sourceHeadings.numbers.filter((value) => !targetSet.has(value)).slice(0, MAX_LISTED_IDS),
    extraInTarget: targetHeadings.numbers.filter((value) => !sourceSet.has(value)).slice(0, MAX_LISTED_IDS),
    contentIdentical: sourceText === targetText,
    contentIdenticalIgnoringWhitespace: looseText(sourceText) === looseText(targetText),
    contentLength: { source: sourceText.length, target: targetText.length },
    sourceContentSha256: sha256Text(sourceText),
    targetContentSha256: sha256Text(targetText),
    sourceLabelMatchesHeadings: labelMatchesHeadings(labelBounds(source.episodeNumber), sourceHeadings),
    targetLabelMatchesHeadings: labelMatchesHeadings(labelBounds(target.episodeNumber), targetHeadings),
  };
}

// ---------------------------------------------------------------------------
// Coverage: how the source's chapters are proven present in the target
// ---------------------------------------------------------------------------

export type PackageCoverageMode = "same" | "renumbered" | "expanded" | "unverified";

export interface PackageCoverageMatch {
  /** The chapter's number in the source. */
  source: string;
  /** The number of the target chapter it is paired with. */
  target: string;
  /** The two chapter bodies are equal once whitespace is normalized, heading line excluded. */
  bodyEqual: boolean;
}

/**
 * What was proven about the chapters. Every list is complete - never
 * truncated, never package text - and says what the administrator will
 * affirm; the service returns it as the preview's `coverage` as it is.
 */
export interface PackageCoverage {
  mode: PackageCoverageMode;
  /** The target holds chapters no source chapter is; source owners would read them too. */
  requiresExpansionConfirmation: boolean;
  /** Same-numbered chapters differ in prose; source owners would read the target's text instead. */
  requiresContentConfirmation: boolean;
  /** Every source chapter paired with a target chapter, in the source's order. */
  matches: PackageCoverageMatch[];
  /** Source chapters the target does not hold. Always empty on a merge that is allowed. */
  missing: string[];
  /** Target chapters no source chapter is. */
  extra: string[];
}

export type CoverageUnverifiedReason = "missing" | "body_differs" | "ambiguous" | "reordered" | "swapped";

/** Why a coverage could not be proven. Chapter numbers only, for the blocker. */
export interface CoverageUnverified {
  reason: CoverageUnverifiedReason;
  /** body_differs: source chapters paired by number whose body differs. */
  changed: string[];
  /** ambiguous: source chapters whose body does not pair with exactly one target chapter. */
  ambiguous: string[];
  /** reordered: source chapters whose counterpart lies before an earlier pair. */
  reordered: string[];
  /** swapped: target chapters that hold another chapter's text. */
  swapped: string[];
}

export interface CoverageJudgement {
  coverage: PackageCoverage;
  /** Present only for mode "unverified". */
  unverified: CoverageUnverified | null;
  /** The chapters the content confirmation is about: same number, different prose. Empty unless it is called for. */
  edited: string[];
}

function push(map: Map<string, number[]>, key: string, index: number): void {
  const list = map.get(key);
  if (list) list.push(index);
  else map.set(key, [index]);
}

function emptyUnverified(reason: CoverageUnverifiedReason): CoverageUnverified {
  return { reason, changed: [], ambiguous: [], reordered: [], swapped: [] };
}

/** An unverified coverage affirms nothing, whatever it lists. */
function notProven(coverage: Omit<PackageCoverage, "mode" | "requiresExpansionConfirmation" | "requiresContentConfirmation">, failure: CoverageUnverified): CoverageJudgement {
  return {
    coverage: { ...coverage, mode: "unverified", requiresExpansionConfirmation: false, requiresContentConfirmation: false },
    unverified: failure,
    edited: [],
  };
}

/**
 * Equal ranges are compared chapter by chapter. With a wider target we
 * first check for an exact number and body match. Renumbering (including
 * a shift within overlapping ranges) requires unique, ordered body matches
 * across the entire source, with explicit confirmation for extra chapters.
 *
 * A chapter is never paired by its position in the text, and nothing is
 * assumed from a prefix lining up: a proof that fails anywhere is
 * "unverified" as a whole.
 */
export function judgeCoverage(source: PackageChapter[], target: PackageChapter[]): CoverageJudgement {
  if (source.length === 0 || target.length === 0) {
    return notProven(
      { matches: [], missing: source.map((chapter) => chapter.number), extra: target.map((chapter) => chapter.number) },
      emptyUnverified("missing")
    );
  }
  if (source.length === target.length && source.every((chapter, index) => chapter.number === target[index].number)) {
    return pairedByPosition(source, target);
  }
  const targetNumbers = new Set(target.map((chapter) => chapter.number));
  if (source.every((chapter) => targetNumbers.has(chapter.number))) {
    const numbered = pairedByNumber(source, target);
    if (numbered.unverified?.reason !== "body_differs" || target.length <= source.length) return numbered;
    // A newly inserted chapter can shift every heading, even when all old
    // numbers still exist. Never combine partial number and text matches.
    const shifted = pairedByBody(source, target);
    return shifted.unverified ? numbered : shifted;
  }
  return pairedByBody(source, target);
}

/** Both texts hold the same chapter numbers: every chapter is compared with its own number. */
function pairedByPosition(source: PackageChapter[], target: PackageChapter[]): CoverageJudgement {
  const matches = source.map((chapter, index) => ({
    source: chapter.number,
    target: target[index].number,
    bodyEqual: chapter.body === target[index].body,
  }));
  const base = {
    matches,
    missing: [] as string[],
    extra: [] as string[],
  };

  // A chapter with no text at all has no prose to differ: it is the empty
  // chapter's blocker (EMPTY_TARGET_CHAPTER), never a difference to affirm.
  const edited = source.flatMap((chapter, index) =>
    chapter.body === target[index].body || target[index].body === "" ? [] : [index]
  );

  // A changed target chapter whose text is another chapter's - of the source
  // (it displaced that chapter) or of the target itself (it duplicates it) -
  // is not an edit of the chapter a reader paid for, and is not reviewable as
  // one: it is a chapter sitting in the wrong place.
  const sourceBodies = new Map<string, number[]>();
  const targetBodies = new Map<string, number[]>();
  source.forEach((chapter, index) => push(sourceBodies, chapter.body, index));
  target.forEach((chapter, index) => push(targetBodies, chapter.body, index));
  const swapped = edited.filter((index) => {
    const body = target[index].body;
    return (sourceBodies.get(body) ?? []).some((other) => other !== index) ||
      (targetBodies.get(body) ?? []).some((other) => other !== index);
  });
  if (swapped.length > 0) return notProven(base, { ...emptyUnverified("swapped"), swapped: swapped.map((index) => source[index].number) });

  // Only a difference of PROSE is left, and only that may be affirmed. A
  // missing chapter cannot occur here: the numbers are the same.
  return {
    coverage: { ...base, mode: "same", requiresExpansionConfirmation: false, requiresContentConfirmation: edited.length > 0 },
    unverified: null,
    edited: edited.map((index) => source[index].number),
  };
}

/** Every source number is among the target's: each chapter is proven against the chapter of its own number. */
function pairedByNumber(source: PackageChapter[], target: PackageChapter[]): CoverageJudgement {
  const targetIndexes = new Map<string, number[]>();
  target.forEach((chapter, index) => push(targetIndexes, chapter.number, index));
  const matches: PackageCoverageMatch[] = [];
  const positions: number[] = [];
  const missing: string[] = [];
  const ambiguous: string[] = [];
  const changed: string[] = [];
  const paired = new Set<number>();
  for (const chapter of source) {
    const candidates = targetIndexes.get(chapter.number) ?? [];
    if (candidates.length === 0) {
      missing.push(chapter.number);
      continue;
    }
    // A number printed twice on either side pairs with no single chapter.
    if (candidates.length !== 1 || paired.has(candidates[0])) {
      ambiguous.push(chapter.number);
      continue;
    }
    const position = candidates[0];
    paired.add(position);
    positions.push(position);
    const bodyEqual = chapter.body === target[position].body;
    matches.push({ source: chapter.number, target: target[position].number, bodyEqual });
    if (!bodyEqual) changed.push(chapter.number);
  }
  const extra = target.filter((_, index) => !paired.has(index)).map((chapter) => chapter.number);
  const base = { matches, missing, extra };
  if (missing.length > 0) return notProven(base, emptyUnverified("missing"));
  if (ambiguous.length > 0) return notProven(base, { ...emptyUnverified("ambiguous"), ambiguous });
  // The pairs must run in the source's order: a number found out of place is a reorder, not coverage.
  const reordered = matches.filter((_, index) => index > 0 && positions[index] <= positions[index - 1]).map((match) => match.source);
  if (reordered.length > 0) return notProven(base, { ...emptyUnverified("reordered"), reordered });
  // An original chapter whose text differs is not present however near it is. There is no
  // content confirmation outside the same range: "the same number, edited" is the one difference
  // an affirmation may accept, and this target does not hold the same range.
  if (changed.length > 0) return notProven(base, { ...emptyUnverified("body_differs"), changed });

  // Unreachable with nothing extra unless the numbers were the same, which was decided first.
  const expanded = extra.length > 0;
  return {
    coverage: { ...base, mode: expanded ? "expanded" : "same", requiresExpansionConfirmation: expanded, requiresContentConfirmation: false },
    unverified: null,
    edited: [],
  };
}

/** The numbers do not line up: each source body must be found exactly once in the target, in order. */
function pairedByBody(source: PackageChapter[], target: PackageChapter[]): CoverageJudgement {
  const targetIndexes = new Map<string, number[]>();
  target.forEach((chapter, index) => push(targetIndexes, chapter.body, index));
  const sourceOccurrences = new Map<string, number>();
  source.forEach((chapter) => sourceOccurrences.set(chapter.body, (sourceOccurrences.get(chapter.body) ?? 0) + 1));

  const matches: PackageCoverageMatch[] = [];
  const missing: string[] = [];
  const ambiguous: string[] = [];
  const reordered: string[] = [];
  const paired = new Set<number>();
  let cursor = 0;
  for (const chapter of source) {
    const candidates = targetIndexes.get(chapter.body) ?? [];
    if (candidates.length === 0) {
      missing.push(chapter.number);
      continue;
    }
    // A body that appears more than once on either side proves no single pair.
    if (candidates.length > 1 || (sourceOccurrences.get(chapter.body) ?? 0) > 1) {
      ambiguous.push(chapter.number);
      continue;
    }
    const position = candidates[0];
    if (position < cursor) {
      reordered.push(chapter.number);
      continue;
    }
    cursor = position + 1;
    paired.add(position);
    matches.push({ source: chapter.number, target: target[position].number, bodyEqual: true });
  }
  const extra = target.filter((_, index) => !paired.has(index)).map((chapter) => chapter.number);
  const base = { matches, missing, extra };
  if (missing.length > 0) return notProven(base, emptyUnverified("missing"));
  if (reordered.length > 0) return notProven(base, { ...emptyUnverified("reordered"), reordered });
  if (ambiguous.length > 0) return notProven(base, { ...emptyUnverified("ambiguous"), ambiguous });
  return {
    coverage: { ...base, mode: "renumbered", requiresExpansionConfirmation: extra.length > 0, requiresContentConfirmation: false },
    unverified: null,
    edited: [],
  };
}

/** The confirmations a coverage calls for, as the preview reports them and execute requires them. */
export interface CoverageConfirmations {
  expansion: boolean;
  contentChange: boolean;
}

/**
 * Execute's gate, decided from the coverage recomputed under lock: a merge
 * that gives source owners extra chapters, or the target's prose instead of
 * the text they bought, runs only when the administrator affirmed exactly that.
 * An affirmation nothing asked for is harmless and changes nothing.
 */
export function assertCoverageConfirmations(coverage: PackageCoverage | null, confirmations: CoverageConfirmations): void {
  if (!coverage) return;
  if (coverage.requiresExpansionConfirmation && !confirmations.expansion) throw new PackageMergeError("EXPANSION_CONFIRMATION_REQUIRED");
  if (coverage.requiresContentConfirmation && !confirmations.contentChange) throw new PackageMergeError("CONTENT_CONFIRMATION_REQUIRED");
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/** The first numbers for a sentence; the detail beside it carries every one. */
function chapterList(numbers: string[], max = 12): string {
  const shown = numbers.slice(0, max).join(", ");
  const rest = numbers.length - Math.min(numbers.length, max);
  return rest > 0 ? `${shown} และอีก ${rest} บท` : shown;
}

function unverifiedMessage(failure: CoverageUnverified, missing: string[]): string {
  switch (failure.reason) {
    case "missing":
      return `แพ็กปลายทางไม่มีบทที่ ${chapterList(missing)} ของแพ็กต้นทาง - ไม่พบเนื้อหาของบทเหล่านี้ในปลายทางเลย ผู้ซื้อต้นทางจะสูญเสียบทเหล่านี้ จึงรวมไม่ได้`;
    case "body_differs":
      return `เนื้อหาบทที่ ${chapterList(failure.changed)} ของแพ็กต้นทางไม่ตรงกับบทเดียวกันในแพ็กปลายทาง - เมื่อปลายทางมีบทเพิ่ม ทุกบทเดิมต้องมีเนื้อหาตรงกันเป๊ะ จึงยืนยันข้อแตกต่างแทนไม่ได้`;
    case "ambiguous":
      return `บทที่ ${chapterList(failure.ambiguous)} ของแพ็กต้นทางมีเนื้อหาเหมือนบทอื่นมากกว่าหนึ่งบท จับคู่บทกับแพ็กปลายทางได้ไม่ชัดเจน จึงพิสูจน์ไม่ได้ว่าปลายทางมีบทเดิมครบทุกบท`;
    case "reordered":
      return `บทที่ ${chapterList(failure.reordered)} ของแพ็กต้นทางอยู่คนละลำดับกับแพ็กปลายทาง - บทถูกสลับหรือเลื่อนตำแหน่ง จึงจับคู่บทแทนกันไม่ได้`;
    case "swapped":
      return `แพ็กปลายทางมีบทที่ ${chapterList(failure.swapped)} ที่เนื้อหาเป็นของบทอื่น (บทถูกสลับ เลื่อนตำแหน่ง หรือซ้ำกับบทข้างเคียง) - ผู้ซื้อต้นทางจะอ่านบทผิด จึงยืนยันแทนไม่ได้ กรุณาแก้ไขเนื้อหาของแพ็กปลายทางก่อน`;
  }
}

/**
 * Everything that depends on the two TEXTS: the chapter comparison, the
 * coverage proof and the rules about headings, labels and empty chapters.
 * Shared by the merge (IPE-PACK-MERGE-02) and by the conversion of a soft
 * merge into a physical archive (IPE-PACK-MERGE-03), so a source is never
 * removed on a weaker proof than the one that let it be merged.
 *
 * Both rows are present and neither text is empty - the callers see to that.
 */
export function evaluatePackageTexts(source: PackageRowInput, target: PackageRowInput): {
  blockers: PackageMergeBlocker[];
  warnings: PackageMergeWarning[];
  comparison: PackageComparison;
  coverage: PackageCoverage;
} {
  const blockers: PackageMergeBlocker[] = [];
  const warnings: PackageMergeWarning[] = [];
  const block = (code: PackageMergeBlockerCode, message: string, detail: Record<string, unknown> = {}) => {
    if (!blockers.some((existing) => existing.code === code)) blockers.push({ code, message, detail });
  };
  const warn = (code: PackageMergeWarningCode, message: string, detail: Record<string, unknown> = {}) => {
    warnings.push({ code, message, detail });
  };

  const sourceText = contentOf(source);
  const targetText = contentOf(target);
  // The reader's TOC reads a line like "#26" between two chapters as a
  // heading. This merge reads it as prose, and only where that cannot hide
  // anything: between two texts that are the same to the byte, over the range
  // the surviving package's label announces (packageMergeMarkers.ts).
  const markerLines = identicalPackMarkerLines(sourceText, targetText, labelBounds(target.episodeNumber));
  const sourcePack = readChapters(sourceText, markerLines);
  const targetPack = readChapters(targetText, markerLines);
  const comparison = comparePackagesWithHeadings(source, target, sourcePack.headings, targetPack.headings);
  const judged = judgeCoverage(sourcePack.chapters, targetPack.chapters);
  const coverage = judged.coverage;

  if (markerLines.size > 0) {
    warn("INLINE_HASH_MARKER", "เนื้อหาของสองแพ็กมีบรรทัดที่ขึ้นต้นด้วย \"#\" อยู่ระหว่างบท (เช่น \"#26\") ซึ่งไม่ใช่หัวบท - การตรวจนี้อ่านบรรทัดนั้นเป็นส่วนหนึ่งของบท และไม่ได้แก้ไขเนื้อหาของแพ็ก", {
      count: markerLines.size,
      lines: Array.from(markerLines).sort((a, b) => a - b),
    });
  }

  if (sourcePack.headings.numbers.length === 0) {
    block("SOURCE_NO_HEADINGS", "ไม่พบหัวบท (เช่น \"บทที่ 451\") ในเนื้อหาของแพ็กต้นทาง จึงพิสูจน์ว่าเป็นบทเดียวกันไม่ได้", { episodeId: source.id });
  }
  if (targetPack.headings.numbers.length === 0) {
    block("TARGET_NO_HEADINGS", "ไม่พบหัวบท (เช่น \"บทที่ 451\") ในเนื้อหาของแพ็กปลายทาง จึงพิสูจน์ว่าเป็นบทเดียวกันไม่ได้", { episodeId: target.id });
  }
  // A source with no chapters at all has none to miss: its NO_HEADINGS
  // blocker above is the whole of it, and would only be repeated here.
  const nothingToMiss = judged.unverified?.reason === "missing" && coverage.missing.length === 0;
  if (judged.unverified && !nothingToMiss) {
    block("HEADING_MISMATCH", unverifiedMessage(judged.unverified, coverage.missing), {
      ...judged.unverified,
      sourceCount: comparison.headingCount.source,
      targetCount: comparison.headingCount.target,
      missingInTarget: coverage.missing,
      extraInTarget: coverage.extra,
    });
  }
  if (source.isFree && !target.isFree) {
    block("FREE_ACCESS_LOST", "แพ็กต้นทางเปิดให้อ่านฟรี เลือกปลายทางที่เปิดให้อ่านฟรีด้วย");
  }

  // "Consecutive distinct heads" on both sides: every chapter number once, in
  // order, with no gap. A duplicate, a gap or a reorder is never paired around.
  const sourceSequence = consecutive(sourcePack.headings);
  const targetSequence = consecutive(targetPack.headings);
  if (!sourceSequence || !targetSequence) {
    const side = sourceSequence ? "แพ็กปลายทาง" : targetSequence ? "แพ็กต้นทาง" : "ทั้งสองแพ็ก";
    block("INVALID_SEQUENCE", `พบเลขบทซ้ำ ขาด หรือเรียงผิดในเนื้อหาของ${side} กรุณาตรวจลำดับหัวบทก่อนรวมแพ็ก`, {
      source: !sourceSequence,
      target: !targetSequence,
      episodeIds: [sourceSequence ? null : source.id, targetSequence ? null : target.id].filter((id): id is number => id !== null),
    });
  }

  // A heading alone cannot replace the chapter a reader paid for - on either side.
  const emptySourceChapter = firstEmptyChapter(sourcePack.chapters);
  if (emptySourceChapter !== null) {
    block("EMPTY_SOURCE_CHAPTER", `แพ็กต้นทางมีหัวบทแต่ไม่มีเนื้อหาในบทที่ ${emptySourceChapter} - บทว่างพิสูจน์ว่าเป็นบทเดียวกับปลายทางไม่ได้`, {
      chapter: emptySourceChapter,
    });
  }
  const emptyTargetChapter = firstEmptyChapter(targetPack.chapters);
  if (emptyTargetChapter !== null) {
    block("EMPTY_TARGET_CHAPTER", `ปลายทางมีหัวบทแต่ไม่มีเนื้อหาในบทที่ ${emptyTargetChapter}`, { chapter: emptyTargetChapter });
  }
  if (!comparison.targetLabelMatchesHeadings) {
    block("TARGET_LABEL_MISMATCH", "เลขตอนของแพ็กปลายทางไม่ตรงกับหัวบทจริงในเนื้อหา - แพ็กที่จะเหลือไว้ต้องมีเลขตอนถูกต้องก่อน", {
      label: target.episodeNumber,
      firstHeading: comparison.targetHeadings[0] ?? null,
      lastHeading: targetPack.headings.last,
      headingCount: comparison.headingCount.target,
    });
  }

  // The retired duplicate's label is exactly what this feature tolerates: the
  // real headings and bodies decide, and nothing on the way out has to be fixed.
  if (!comparison.sourceLabelMatchesHeadings) {
    warn("SOURCE_LABEL_MISMATCH", "เลขตอนของแพ็กต้นทางไม่ตรงกับหัวบทจริงในเนื้อหา - อาการปกติของแพ็กซ้ำที่กำลังจะปลด การเทียบใช้หัวบทและเนื้อหาจริง ไม่ต้องแก้ไขเลขตอนนี้", {
      label: source.episodeNumber,
      firstHeading: comparison.sourceHeadings[0] ?? null,
      lastHeading: sourcePack.headings.last,
      headingCount: comparison.headingCount.source,
    });
  }

  // Only a difference of PROSE is reported here, and only where the
  // administrator can do something about it. A text that merely reflows its
  // whitespace is the same content and is not called different.
  if (coverage?.requiresContentConfirmation) {
    warn("CONTENT_DIFFERS", `เนื้อหาของบทที่ ${chapterList(judged.edited)} ในแพ็กปลายทางแตกต่างจากต้นทาง (เลขบทเดียวกัน) - ผู้ซื้อต้นทางจะอ่านเนื้อหาของแพ็กปลายทางแทน ต้องยืนยันว่าทราบข้อแตกต่างนี้ก่อนรวม`, {
      chapters: judged.edited,
      count: judged.edited.length,
      identicalIgnoringWhitespace: comparison.contentIdenticalIgnoringWhitespace,
      sourceLength: comparison.contentLength.source,
      targetLength: comparison.contentLength.target,
    });
  }

  return { blockers, warnings, comparison, coverage };
}

export interface MergeEvaluationInput {
  source: PackageRowInput | null;
  target: PackageRowInput | null;
  /** chapterEpisodeIds mapped into each package (packageChapterMappings). */
  mappings: { source: number[]; target: number[]; sourceMappedAsChapter: boolean; targetMappedAsChapter: boolean; invalidChapters?: boolean };
  owners: { source: OwnershipChannel; target: OwnershipChannel };
  commerce: { pendingOrders: number; pendingUpgrades: number; cartLines: number };
  merges: {
    sourceActive: boolean;
    targetActive: boolean;
    /**
     * IPE-REPACK-01 - the source / the target takes part in a realignment that
     * is still in effect (off sale, or a new-layout package buyers were
     * transferred to). A merge never layers on top of a realignment.
     */
    sourceInRepack?: boolean;
    targetInRepack?: boolean;
  };
  /**
   * IPE-PACK-MERGE-03 - Writer Studio rows that name the SOURCE: editorial
   * stage rows and publish-run items. Either one holds a real foreign key
   * onto the episode row the archive removes.
   */
  editorial?: { stages: number; publishItems: number };
  /** Other packages of the novel whose LABEL range overlaps the target's label - ids and labels only. */
  otherPacks: Array<{ id: number; episodeNumber: string }>;
}

export interface MergeEvaluation {
  blockers: PackageMergeBlocker[];
  warnings: PackageMergeWarning[];
  comparison: PackageComparison | null;
  /** How the source's chapters are proven present in the target; null when the two texts could not be compared. */
  coverage: PackageCoverage | null;
  effect: ReturnType<typeof ownershipEffect> | null;
}

/**
 * Every reason the merge must not run (blockers) and everything the
 * administrator should know before confirming it (warnings). A merge is
 * allowed only with zero blockers; warnings never decide, they inform - and
 * what an affirmation may accept is decided here (PackageCoverage), not by
 * the caller. The rules fail closed: anything that cannot be PROVEN is refused.
 */
export function evaluatePackageMerge(input: MergeEvaluationInput): MergeEvaluation {
  const blockers: PackageMergeBlocker[] = [];
  const warnings: PackageMergeWarning[] = [];
  const { source, target } = input;

  const block = (code: PackageMergeBlockerCode, message: string, detail: Record<string, unknown> = {}) => {
    if (!blockers.some((existing) => existing.code === code)) blockers.push({ code, message, detail });
  };
  const warn = (code: PackageMergeWarningCode, message: string, detail: Record<string, unknown> = {}) => {
    warnings.push({ code, message, detail });
  };

  if (!source) block("SOURCE_MISSING", "ไม่พบแพ็กต้นทาง (sourceEpisodeId)");
  if (!target) block("TARGET_MISSING", "ไม่พบแพ็กปลายทาง (targetEpisodeId)");
  if (source && target && source.id === target.id) {
    block("SAME_EPISODE", "แพ็กต้นทางและแพ็กปลายทางต้องเป็นคนละแพ็กกัน");
  }

  // Structural checks do not need the text, so they run even when one row is missing.
  if (source && target && source.id !== target.id) {
    if (source.novelId !== target.novelId) {
      block("NOVEL_MISMATCH", "ทั้งสองแพ็กต้องอยู่ในนิยายเรื่องเดียวกัน", {
        sourceNovelId: source.novelId,
        targetNovelId: target.novelId,
      });
    }
    if (!isPackageRow(source)) block("SOURCE_NOT_PACKAGE", "ตอนที่เลือกเป็นต้นทางไม่ใช่แพ็ก", { episodeId: source.id });
    if (!isPackageRow(target)) block("TARGET_NOT_PACKAGE", "ตอนที่เลือกเป็นปลายทางไม่ใช่แพ็ก", { episodeId: target.id });
  }
  if (source && source.isPublished !== true) {
    block("SOURCE_NOT_PUBLISHED", "แพ็กต้นทางไม่ได้เผยแพร่อยู่ (Draft) - รวมได้เฉพาะแพ็กที่เผยแพร่แล้ว", { episodeId: source.id });
  }
  if (target && target.isPublished !== true) {
    block("TARGET_NOT_PUBLISHED", "แพ็กปลายทางไม่ได้เผยแพร่อยู่ (Draft) - รวมได้เฉพาะแพ็กที่เผยแพร่แล้ว", { episodeId: target.id });
  }
  if (source && contentOf(source).trim().length === 0) {
    block("SOURCE_MISSING_CONTENT", "แพ็กต้นทางไม่มีเนื้อหา จึงพิสูจน์ว่าเป็นแพ็กเดียวกันไม่ได้", { episodeId: source.id });
  }
  if (target && contentOf(target).trim().length === 0) {
    block("TARGET_MISSING_CONTENT", "แพ็กปลายทางไม่มีเนื้อหา", { episodeId: target.id });
  }

  // Chains and cycles: neither package may already take part in an active merge.
  if (input.merges.sourceActive) {
    block("SOURCE_ALREADY_MERGED", "แพ็กต้นทางอยู่ในการรวมที่ยังมีผลอยู่แล้ว - ต้องยกเลิกการรวมนั้นก่อน");
  }
  if (input.merges.targetActive) {
    block("TARGET_ALREADY_MERGED", "แพ็กปลายทางอยู่ในการรวมที่ยังมีผลอยู่แล้ว - ไม่สามารถต่อทอดหรือสร้างวงจรการรวมได้");
  }
  // IPE-REPACK-01: a realignment keeps its old packages for their buyers and
  // transfers readers to its new ones. Removing either, or sending more
  // readers on from either, would strand a right the realignment holds.
  if (input.merges.sourceInRepack) {
    block("SOURCE_IN_REPACK", "แพ็กต้นทางถูกปิดจำหน่ายหรือเป็นแพ็กใหม่จากการจัดช่วงบท (Repack) ที่ยังมีผลอยู่ - ผู้ซื้อเดิมถูกโอนสิทธิ์ไว้กับแพ็กนี้ จึงนำไปรวมกับแพ็กอื่นไม่ได้");
  }
  if (input.merges.targetInRepack) {
    block("TARGET_IN_REPACK", "แพ็กปลายทางถูกปิดจำหน่ายหรือเป็นแพ็กใหม่จากการจัดช่วงบท (Repack) ที่ยังมีผลอยู่ - ผู้ซื้อเดิมอ่านแพ็กนี้ผ่านสิทธิ์ที่โอนไว้ จึงใช้เป็นปลายทางของการรวมไม่ได้");
  }

  // Chapter mappings: a reader of a package also reads the chapters mapped into
  // it. The merge keeps that right only when both packages map the SAME chapter
  // rows; any other shape would silently take chapters away from source owners.
  const sourceMapping = Array.from(new Set(input.mappings.source)).sort((a, b) => a - b);
  const targetMapping = Array.from(new Set(input.mappings.target)).sort((a, b) => a - b);
  const mappingsIdentical = sourceMapping.join(",") === targetMapping.join(",");
  if (!mappingsIdentical || input.mappings.sourceMappedAsChapter || input.mappings.targetMappedAsChapter || input.mappings.invalidChapters) {
    block("UNSAFE_MAPPINGS", "การผูกบทของสองแพ็กไม่ตรงกัน หรือมีบทที่หายไปหรืออยู่ผิดเรื่อง - ผู้ซื้อต้นทางอาจสูญเสียสิทธิ์อ่านบทที่แยกไว้", {
      sourceMappedChapters: sourceMapping.length,
      targetMappedChapters: targetMapping.length,
    });
  }

  // IPE-PACK-MERGE-03: the source row is REMOVED, and two tables hold real
  // foreign keys onto it. A stage row would make the removal fail (NO
  // ACTION); a publish-run item would lose its episode (SET NULL). Neither
  // is ever let to fire: Writer Studio owns the episode, exactly as the draft
  // mutation guard decides (EPISODE_IN_EDITORIAL_FLOW).
  const editorial = input.editorial ?? { stages: 0, publishItems: 0 };
  if (editorial.stages > 0 || editorial.publishItems > 0) {
    block("SOURCE_IN_EDITORIAL_FLOW", "แพ็กต้นทางยังถูกอ้างถึงโดย Writer Studio (รายการเวทีบรรณาธิการหรือรายการในรอบเผยแพร่) - การรวมจะลบแถวแพ็กนี้ออกจากรายการตอน ซึ่งทำไม่ได้ขณะที่ Writer Studio ยังอ้างถึงอยู่", {
      stages: editorial.stages,
      publishItems: editorial.publishItems,
    });
  }

  // Commerce still in flight on either package: an order that could still be
  // approved, or an upgrade quote that could still be executed, would grant an
  // archived package to a reader after the merge decided nobody else would get one.
  if (input.commerce.pendingOrders > 0) {
    block("PENDING_ORDERS", "มีคำสั่งซื้อของแพ็กที่เลือกยังรอชำระหรือรอตรวจสอบ - ต้องอนุมัติหรือยกเลิกให้เสร็จก่อน", {
      count: input.commerce.pendingOrders,
    });
  }
  if (input.commerce.pendingUpgrades > 0) {
    block("PENDING_UPGRADES", "มีรายการอัปเกรดแพ็กที่อ้างถึงแพ็กที่เลือกและยังไม่เสร็จ - ต้องให้รายการนั้นปิดหรือหมดอายุก่อน", {
      count: input.commerce.pendingUpgrades,
    });
  }

  let comparison: PackageComparison | null = null;
  let coverage: PackageCoverage | null = null;
  const textComparable =
    source && target && source.id !== target.id &&
    !blockers.some((b) => b.code === "SOURCE_MISSING_CONTENT" || b.code === "TARGET_MISSING_CONTENT");
  if (source && target && textComparable) {
    const texts = evaluatePackageTexts(source, target);
    for (const blocker of texts.blockers) block(blocker.code, blocker.message, blocker.detail);
    warnings.push(...texts.warnings);
    comparison = texts.comparison;
    coverage = texts.coverage;
  }

  if (source && target && source.id !== target.id && priceText(source.price) !== priceText(target.price)) {
    warn("PRICE_DIFFERS", "ราคาของสองแพ็กต่างกัน - แพ็กปลายทางคือราคาที่จะใช้ขายต่อไป", {
      sourcePrice: priceText(source.price),
      targetPrice: priceText(target.price),
    });
  }

  if (input.commerce.cartLines > 0) {
    warn("CART_LINES", "มีสินค้าในตะกร้าที่อ้างถึงแพ็กต้นทาง - ตะกร้าเหล่านั้นจะชำระเงินไม่ได้ ผู้ที่ยังไม่ได้ซื้อต้องเลือกแพ็กปลายทางแทน ส่วนผู้ที่ซื้อต้นทางแล้วอ่านแพ็กปลายทางได้ทันที ไม่ต้องซื้อซ้ำ", {
      count: input.commerce.cartLines,
    });
  }

  if (target && input.otherPacks.length > 0) {
    const targetBounds = labelBounds(target.episodeNumber);
    const overlapping = targetBounds
      ? input.otherPacks.filter((pack) => {
          const bounds = labelBounds(pack.episodeNumber);
          return bounds !== null && bounds.start <= targetBounds.end && bounds.end >= targetBounds.start;
        })
      : [];
    if (overlapping.length > 0) {
      warn("OTHER_PACKS_OVERLAP", "มีแพ็กอื่นในเรื่องนี้ที่เลขตอนทับซ้อนกับแพ็กปลายทาง - การรวมครั้งนี้ไม่กระทบแพ็กเหล่านั้น กรุณาตรวจสอบแยกต่างหาก", {
        episodeIds: overlapping.slice(0, MAX_LISTED_IDS).map((pack) => pack.id),
        count: overlapping.length,
      });
    }
  }

  const effect = ownershipEffect(input.owners.source, input.owners.target);

  return { blockers, warnings, comparison, coverage, effect };
}

/** Row identity that the preview fingerprint binds: anything here changing invalidates the preview. */
export interface FingerprintRow {
  id: number;
  episodeNumber: string;
  title: string;
  price: string;
  isFree: boolean;
  isPublished: boolean;
  saleMode: string | null;
  updatedAt: number | null;
  contentSha256: string;
}

export interface MergeFingerprintInput {
  latestMergeId?: number;
  actorAdminId: number;
  novelId: number;
  source: FingerprintRow;
  target: FingerprintRow;
  mappings: { source: number[]; target: number[] };
  /** Who holds the source (who gains a transfer right), the target, and the overlap (who must not be granted twice). */
  owners: { source: OwnershipChannel; target: OwnershipChannel; overlap: number[] };
  commerce: { pendingOrders: number; pendingUpgrades: number; cartLines: number };
  /** The coverage the administrator was shown and may have affirmed; null when the texts could not be compared. */
  coverage: PackageCoverage | null;
  /** IPE-PACK-MERGE-03 - Writer Studio rows naming the source; a merge is refused while any exists. */
  editorial: { stages: number; publishItems: number };
}

/**
 * sha256 over the canonical JSON of everything the administrator saw and
 * confirmed. Execute recomputes it under lock with the SAME actor: a preview
 * made by one administrator cannot be executed by another, and any change to
 * either package, its mappings, whoever holds either package, or the live
 * commerce on them - however small - rejects the execute (PREVIEW_STALE).
 *
 * The coverage is bound with them (v3): which chapters paired with which and
 * whose prose differed is what the two affirmations are about, so a preview
 * of one coverage is never executed against another. Both texts' hashes are
 * bound as well; the coverage is spelled out so the binding does not depend
 * on the proof being recomputed the same way by an older build.
 *
 * v4 (IPE-PACK-MERGE-03) binds the Writer Studio rows naming the source with
 * everything else: a stage row or publish-run item that appears after the
 * preview makes the archive impossible, so it makes the preview stale too.
 */
export function buildMergeFingerprint(input: MergeFingerprintInput): string {
  const { coverage } = input;
  const canonical = {
    v: 4,
    latestMergeId: input.latestMergeId ?? 0,
    actorAdminId: input.actorAdminId,
    novelId: input.novelId,
    source: input.source,
    target: input.target,
    mappings: {
      source: Array.from(new Set(input.mappings.source)).sort((a, b) => a - b),
      target: Array.from(new Set(input.mappings.target)).sort((a, b) => a - b),
    },
    owners: {
      order: Array.from(new Set(input.owners.source.order)).sort((a, b) => a - b),
      wallet: Array.from(new Set(input.owners.source.wallet)).sort((a, b) => a - b),
      gift: Array.from(new Set(input.owners.source.gift)).sort((a, b) => a - b),
      targetOrder: Array.from(new Set(input.owners.target.order)).sort((a,b) => a-b),
      targetWallet: Array.from(new Set(input.owners.target.wallet)).sort((a,b) => a-b),
      targetGift: Array.from(new Set(input.owners.target.gift)).sort((a,b) => a-b),
      overlap: Array.from(new Set(input.owners.overlap)).sort((a, b) => a - b),
    },
    commerce: input.commerce,
    editorial: { stages: input.editorial.stages, publishItems: input.editorial.publishItems },
    coverage: coverage === null
      ? null
      : {
          mode: coverage.mode,
          requiresExpansionConfirmation: coverage.requiresExpansionConfirmation,
          requiresContentConfirmation: coverage.requiresContentConfirmation,
          matches: coverage.matches.map((match) => [match.source, match.target, match.bodyEqual]),
          missing: coverage.missing,
          extra: coverage.extra,
        },
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

/** Throws the first blocker; execute calls it only after the fingerprint matched. */
export function assertMergeAllowed(evaluation: MergeEvaluation): void {
  if (evaluation.blockers.length > 0) throw new PackageMergeError(evaluation.blockers[0].code);
}

// ---------------------------------------------------------------------------
// IPE-PACK-MERGE-03: the snapshot of a removed source row
// ---------------------------------------------------------------------------

/**
 * The `episodes` columns a snapshot keeps as JSON, in table order - every
 * column of the row except `content`, which is kept as the text itself. The
 * list is read off the table, so a column added to `episodes` later is
 * archived and restored with the row without this being touched.
 */
export const EPISODE_METADATA_KEYS: readonly string[] = Object.keys(EPISODE_METADATA_COLUMNS);

/** The TIMESTAMP columns of `episodes`. They are archived as the database's own epoch seconds, never as a wall-clock string. */
export const EPISODE_TIMESTAMP_KEYS = ["publishedAt", "firstPublishedAt", "createdAt", "updatedAt"] as const;

/** One timestamp as the snapshot stores it: the database's epoch seconds, with the ISO instant beside it to be read by a person. */
export interface SnapshotTimestamp {
  epoch: number;
  iso: string;
}

/** The row without its text, as the snapshot's JSON holds it: timestamps as SnapshotTimestamp, everything else as the driver returned it. */
export type SnapshotMetadata = Record<string, unknown>;

function isEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Canonical JSON of a source row's metadata. The keys are written in table
 * order and nowhere else, so the same row always serializes to the same
 * bytes and sha256 over it is a real integrity check. `epochs` carries, per
 * timestamp column, the UNIX_TIMESTAMP the database itself answered for the
 * locked row - a restore writes it back with FROM_UNIXTIME and so does not
 * depend on the time zone of the process or session performing it.
 */
export function serializeEpisodeMetadata(row: Record<string, unknown>, epochs: Record<string, number | null>): string {
  const metadata: SnapshotMetadata = {};
  for (const key of EPISODE_METADATA_KEYS) {
    if (EPISODE_TIMESTAMP_KEYS.some((timestamp) => timestamp === key)) {
      const epoch = epochs[key] ?? null;
      metadata[key] = epoch === null ? null : { epoch, iso: new Date(epoch * 1000).toISOString() };
      continue;
    }
    const value = row[key];
    // The driver maps TINYINT(1) to a boolean; the snapshot keeps the number
    // the row holds so nothing depends on how a future driver maps it.
    metadata[key] = typeof value === "boolean" ? (value ? 1 : 0) : (value instanceof Date ? value.toISOString() : value);
  }
  return JSON.stringify(metadata);
}

/** A timestamp of a snapshot as { epoch, iso }; null for NULL, for anything else. */
export function snapshotTimestamp(value: unknown): SnapshotTimestamp | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") return null;
  const epoch = (value as Record<string, unknown>).epoch;
  const iso = (value as Record<string, unknown>).iso;
  if (!isEpoch(epoch) || typeof iso !== "string") return null;
  return { epoch, iso };
}

/** What a verified snapshot lets undo put back: the id, the label, the text and the metadata. */
export interface VerifiedSnapshot {
  sourceEpisodeId: number;
  novelId: number;
  episodeNumber: string;
  metadata: SnapshotMetadata;
  content: string;
}

/** The facts of the merge record a snapshot must agree with. */
export interface SnapshotRecordFacts {
  id: number;
  novelId: number;
  sourceEpisodeId: number;
  sourceEpisodeNumber: string;
  sourceContentSha256: string;
}

/**
 * Proof that a stored snapshot is exactly what was archived, and that it is
 * the snapshot of THIS record. Every check recomputes from the stored bytes:
 *
 *   UNDO_SNAPSHOT_DAMAGED  metadataJson no longer hashes to metadataSha256,
 *                          content no longer hashes to contentSha256, a
 *                          timestamp is not a whole epoch, or the row's id,
 *                          novel, label or text disagrees with the record.
 *
 * The proof fails closed: a snapshot that cannot be parsed, or that is short
 * of a column the table has today, is damaged too. Nothing is restored from a
 * snapshot that did not pass all of this.
 */
export function verifySourceSnapshot(
  snapshot: {
    sourceEpisodeId: number;
    metadataJson: string;
    metadataSha256: string;
    content: string;
    contentSha256: string;
    dependentsJson: string;
    dependentsSha256: string;
  },
  record: SnapshotRecordFacts
): VerifiedSnapshot {
  const damaged = () => new PackageMergeError("UNDO_SNAPSHOT_DAMAGED");
  if (sha256Text(snapshot.metadataJson) !== snapshot.metadataSha256) throw damaged();
  if (sha256Text(snapshot.content) !== snapshot.contentSha256) throw damaged();
  if (sha256Text(snapshot.dependentsJson) !== snapshot.dependentsSha256) throw damaged();
  if (sha256Text(snapshot.content) !== record.sourceContentSha256) throw damaged();

  let metadata: unknown;
  try {
    metadata = JSON.parse(snapshot.metadataJson);
  } catch {
    throw damaged();
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw damaged();
  const row = metadata as SnapshotMetadata;
  for (const key of EPISODE_METADATA_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(row, key)) throw damaged();
  }
  for (const key of EPISODE_TIMESTAMP_KEYS) {
    const value = row[key];
    if (value !== null && snapshotTimestamp(value) === null) throw damaged();
  }
  if (
    row.id !== record.sourceEpisodeId ||
    snapshot.sourceEpisodeId !== record.sourceEpisodeId ||
    row.novelId !== record.novelId ||
    row.episodeNumber !== record.sourceEpisodeNumber
  ) {
    throw damaged();
  }
  return {
    sourceEpisodeId: record.sourceEpisodeId,
    novelId: record.novelId,
    episodeNumber: record.sourceEpisodeNumber,
    metadata: row,
    content: snapshot.content,
  };
}

/** One chapter-mapping row removed with the package, as the snapshot keeps it for undo. */
export interface ArchivedMappingRow {
  id: number;
  novelId: number;
  packageEpisodeId: number;
  chapterEpisodeId: number;
  sortOrder: number;
  derivation: string;
  createdAt: SnapshotTimestamp | null;
}

/** What the archive removed besides the row itself. Only chapter mappings today; the shape allows more. */
export interface ArchiveDependents {
  version: 1;
  mappings: ArchivedMappingRow[];
}

export const EMPTY_DEPENDENTS: ArchiveDependents = { version: 1, mappings: [] };

export function serializeDependents(dependents: ArchiveDependents): string {
  return JSON.stringify({
    version: 1,
    mappings: dependents.mappings
      .map((row) => [row.id, row.novelId, row.packageEpisodeId, row.chapterEpisodeId, row.sortOrder, row.derivation, row.createdAt?.epoch ?? null] as const)
      .sort((a, b) => a[0] - b[0]),
  });
}

/** The dependents of a snapshot, or UNDO_SNAPSHOT_DAMAGED when they are not what was written. */
export function parseDependents(snapshot: { dependentsJson: string; dependentsSha256: string }): ArchiveDependents {
  const damaged = () => new PackageMergeError("UNDO_SNAPSHOT_DAMAGED");
  if (sha256Text(snapshot.dependentsJson) !== snapshot.dependentsSha256) throw damaged();
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot.dependentsJson);
  } catch {
    throw damaged();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw damaged();
  const value = parsed as { version?: unknown; mappings?: unknown };
  if (value.version !== 1 || !Array.isArray(value.mappings)) throw damaged();
  const mappings = value.mappings.map((entry): ArchivedMappingRow => {
    if (!Array.isArray(entry) || entry.length !== 7) throw damaged();
    const [id, novelId, packageEpisodeId, chapterEpisodeId, sortOrder, derivation, epoch] = entry as unknown[];
    if (
      !isEpoch(id) || !isEpoch(novelId) || !isEpoch(packageEpisodeId) || !isEpoch(chapterEpisodeId) ||
      !isEpoch(sortOrder) || typeof derivation !== "string" || (epoch !== null && !isEpoch(epoch))
    ) {
      throw damaged();
    }
    return {
      id, novelId, packageEpisodeId, chapterEpisodeId, sortOrder, derivation,
      createdAt: epoch === null ? null : { epoch, iso: new Date(epoch * 1000).toISOString() },
    };
  });
  return { version: 1, mappings };
}

// ---------------------------------------------------------------------------
// IPE-PACK-MERGE-03: conversion of a soft merge into a physical archive
// ---------------------------------------------------------------------------

export interface ConversionFingerprintInput {
  recordId: number;
  actorAdminId: number;
  novelId: number;
  source: FingerprintRow;
  target: FingerprintRow;
  mappings: { source: number[]; target: number[] };
  owners: { source: OwnershipChannel; target: OwnershipChannel; overlap: number[] };
  commerce: { pendingOrders: number; pendingUpgrades: number; cartLines: number };
  editorial: { stages: number; publishItems: number };
  coverage: PackageCoverage | null;
}

/**
 * sha256 over everything the conversion preview showed, bound to the record
 * and the administrator who saw it. The same rule as the merge fingerprint: a
 * source edited, a reader who bought the target, a stage row that appeared -
 * any of it makes the conversion preview stale.
 */
export function buildConversionFingerprint(input: ConversionFingerprintInput): string {
  const merge = buildMergeFingerprint({
    latestMergeId: input.recordId,
    actorAdminId: input.actorAdminId,
    novelId: input.novelId,
    source: input.source,
    target: input.target,
    mappings: input.mappings,
    owners: input.owners,
    commerce: input.commerce,
    editorial: input.editorial,
    coverage: input.coverage,
  });
  return createHash("sha256").update(`convert:${input.recordId}:${merge}`, "utf8").digest("hex");
}

export interface ConversionEvaluationInput {
  /** The soft-merge record being converted. */
  record: SnapshotRecordFacts & { targetEpisodeId: number };
  /** The soft-merged source row as it is now: unpublished, still in `episodes`. */
  source: PackageRowInput | null;
  target: PackageRowInput | null;
  mappings: { source: number[]; target: number[]; sourceMappedAsChapter: boolean; targetMappedAsChapter: boolean; invalidChapters?: boolean };
  owners: { source: OwnershipChannel; target: OwnershipChannel };
  commerce: { pendingOrders: number; pendingUpgrades: number; cartLines: number };
  editorial: { stages: number; publishItems: number };
  /** Another ACTIVE merge record involves the source or the target besides the one being converted. */
  chained: boolean;
  /** IPE-REPACK-01 - the source or the target takes part in a realignment still in effect; the archive would remove what the realignment keeps. */
  repack?: boolean;
}

export interface ConversionEvaluation {
  blockers: PackageMergeBlocker[];
  warnings: PackageMergeWarning[];
  comparison: PackageComparison | null;
  coverage: PackageCoverage | null;
  effect: ReturnType<typeof ownershipEffect> | null;
}

/**
 * IPE-PACK-MERGE-03 - may this soft merge be converted into a physical
 * archive? The same rules as a merge, on the rows as they are NOW, plus the
 * proof that the archived package is still what was merged (the proof undo
 * has always made): same id, novel, label and text as the record says, and
 * still unpublished. The chapters are proven again between the two texts -
 * the target may have been corrected since the merge - and a difference that
 * needs an affirmation is asked for again, never inherited.
 *
 * Fail closed like the merge: a row that cannot be compared is not converted.
 */
export function evaluateConversion(input: ConversionEvaluationInput): ConversionEvaluation {
  const { record, source, target } = input;
  const blockers: PackageMergeBlocker[] = [];
  const warnings: PackageMergeWarning[] = [];
  const warn = (code: PackageMergeWarningCode, message: string, detail: Record<string, unknown> = {}) => {
    warnings.push({ code, message, detail });
  };
  const block = (code: PackageMergeBlockerCode, message: string, detail: Record<string, unknown> = {}) => {
    if (!blockers.some((existing) => existing.code === code)) blockers.push({ code, message, detail });
  };

  if (!source) {
    block("SOURCE_MISSING", "แถวของแพ็กต้นทางไม่มีอยู่แล้ว - การรวมนี้ถูกเก็บถาวรไปแล้ว หรือแพ็กถูกลบนอกระบบ จึงแปลงไม่ได้", { episodeId: record.sourceEpisodeId });
  }
  if (!target) block("TARGET_MISSING", "ไม่พบแพ็กปลายทางของการรวมนี้", { episodeId: record.targetEpisodeId });
  if (source) {
    if (
      source.id !== record.sourceEpisodeId ||
      source.novelId !== record.novelId ||
      source.episodeNumber !== record.sourceEpisodeNumber ||
      sha256Text(source.content ?? "") !== record.sourceContentSha256 ||
      source.isPublished !== false
    ) {
      block("SOURCE_CHANGED_SINCE_MERGE", "แพ็กต้นทางเปลี่ยนไปจากตอนที่รวม (ถูกแก้ไข เปลี่ยนเลขตอน หรือเผยแพร่ใหม่) - ต้องยกเลิกการรวมนี้แล้วรวมใหม่ จึงจะเก็บถาวรได้", {
        episodeId: source.id,
      });
    }
    if (!isPackageRow(source)) block("SOURCE_NOT_PACKAGE", "ตอนที่เป็นต้นทางไม่ใช่แพ็ก", { episodeId: source.id });
    if ((source.content ?? "").trim().length === 0) block("SOURCE_MISSING_CONTENT", "แพ็กต้นทางไม่มีเนื้อหา จึงพิสูจน์ว่าเป็นแพ็กเดียวกันไม่ได้", { episodeId: source.id });
  }
  if (target) {
    if (target.id !== record.targetEpisodeId || target.novelId !== record.novelId) {
      block("NOVEL_MISMATCH", "แพ็กปลายทางของการรวมนี้ไม่ตรงกับบันทึก หรืออยู่คนละนิยาย", { episodeId: target.id });
    }
    if (!isPackageRow(target)) block("TARGET_NOT_PACKAGE", "ตอนที่เป็นปลายทางไม่ใช่แพ็ก", { episodeId: target.id });
    if (target.isPublished !== true) {
      block("TARGET_NOT_PUBLISHED", "แพ็กปลายทางไม่ได้เผยแพร่อยู่ (Draft) - ผู้อ่านต้องมีแพ็กปลายทางที่อ่านได้ก่อนเก็บถาวร", { episodeId: target.id });
    }
    if ((target.content ?? "").trim().length === 0) block("TARGET_MISSING_CONTENT", "แพ็กปลายทางไม่มีเนื้อหา", { episodeId: target.id });
  }
  if (input.chained) {
    block("SOURCE_ALREADY_MERGED", "แพ็กใดแพ็กหนึ่งของการรวมนี้อยู่ในการรวมอื่นที่ยังมีผลอยู่ - ต้องยกเลิกการรวมนั้นก่อน");
  }
  // IPE-REPACK-01: the archive removes the source row; a realignment keeps it for its buyers.
  if (input.repack) {
    block("SOURCE_IN_REPACK", "แพ็กใดแพ็กหนึ่งของการรวมนี้ถูกปิดจำหน่ายหรือเป็นแพ็กใหม่จากการจัดช่วงบท (Repack) ที่ยังมีผลอยู่ - ผู้ซื้อเดิมถูกโอนสิทธิ์ไว้กับแพ็กนี้ จึงเก็บถาวรไม่ได้");
  }

  const sourceMapping = Array.from(new Set(input.mappings.source)).sort((a, b) => a - b);
  const targetMapping = Array.from(new Set(input.mappings.target)).sort((a, b) => a - b);
  if (sourceMapping.join(",") !== targetMapping.join(",") || input.mappings.sourceMappedAsChapter || input.mappings.targetMappedAsChapter || input.mappings.invalidChapters) {
    block("UNSAFE_MAPPINGS", "การผูกบทของสองแพ็กไม่ตรงกัน หรือมีบทที่หายไปหรืออยู่ผิดเรื่อง - ผู้ซื้อต้นทางอาจสูญเสียสิทธิ์อ่านบทที่แยกไว้", {
      sourceMappedChapters: sourceMapping.length,
      targetMappedChapters: targetMapping.length,
    });
  }
  if (input.editorial.stages > 0 || input.editorial.publishItems > 0) {
    block("SOURCE_IN_EDITORIAL_FLOW", "แพ็กต้นทางยังถูกอ้างถึงโดย Writer Studio (รายการเวทีบรรณาธิการหรือรายการในรอบเผยแพร่) - การเก็บถาวรจะลบแถวแพ็กนี้ออกจากรายการตอน ซึ่งทำไม่ได้ขณะที่ Writer Studio ยังอ้างถึงอยู่", {
      stages: input.editorial.stages,
      publishItems: input.editorial.publishItems,
    });
  }
  if (input.commerce.pendingOrders > 0) {
    block("PENDING_ORDERS", "มีคำสั่งซื้อของแพ็กที่เลือกยังรอชำระหรือรอตรวจสอบ - ต้องอนุมัติหรือยกเลิกให้เสร็จก่อน", { count: input.commerce.pendingOrders });
  }
  if (input.commerce.pendingUpgrades > 0) {
    block("PENDING_UPGRADES", "มีรายการอัปเกรดแพ็กที่อ้างถึงแพ็กที่เลือกและยังไม่เสร็จ - ต้องให้รายการนั้นปิดหรือหมดอายุก่อน", { count: input.commerce.pendingUpgrades });
  }

  let comparison: PackageComparison | null = null;
  let coverage: PackageCoverage | null = null;
  if (
    source && target && source.id !== target.id &&
    !blockers.some((b) => b.code === "SOURCE_MISSING_CONTENT" || b.code === "TARGET_MISSING_CONTENT")
  ) {
    const texts = evaluatePackageTexts(source, target);
    for (const blocker of texts.blockers) block(blocker.code, blocker.message, blocker.detail);
    warnings.push(...texts.warnings);
    comparison = texts.comparison;
    coverage = texts.coverage;
  }

  if (source && target && source.id !== target.id && priceText(source.price) !== priceText(target.price)) {
    warn("PRICE_DIFFERS", "ราคาของสองแพ็กต่างกัน - แพ็กปลายทางคือราคาที่จะใช้ขายต่อไป", {
      sourcePrice: priceText(source.price),
      targetPrice: priceText(target.price),
    });
  }
  if (input.commerce.cartLines > 0) {
    warn("CART_LINES", "มีสินค้าในตะกร้าที่อ้างถึงแพ็กต้นทาง - ตะกร้าเหล่านั้นจะชำระเงินไม่ได้ ผู้ที่ยังไม่ได้ซื้อต้องเลือกแพ็กปลายทางแทน ส่วนผู้ที่ซื้อต้นทางแล้วอ่านแพ็กปลายทางได้ทันที ไม่ต้องซื้อซ้ำ", {
      count: input.commerce.cartLines,
    });
  }

  return { blockers, warnings, comparison, coverage, effect: ownershipEffect(input.owners.source, input.owners.target) };
}

/** Who must be written a transfer right: the source owners who hold no real entitlement to the target. */
export function transferRightUserIds(source: OwnershipChannel, target: OwnershipChannel): number[] {
  const targetOwners = distinctOwners(target);
  return Array.from(distinctOwners(source)).filter((id) => !targetOwners.has(id)).sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Protection of merged packages against later catalog writes
// ---------------------------------------------------------------------------

export interface MergeParticipation {
  recordId: number;
  role: "source" | "target";
  otherEpisodeId: number;
  /**
   * IPE-REPACK-01 - present only for a package a realignment took off sale
   * ("source") or registered as a new-layout package ("target"). `recordId` is
   * then the id of a packageRepackRecords row, not of a merge; the rules
   * below are applied to it unchanged, and a merge refuses it outright.
   */
  origin?: "repack";
}

export type EpisodeChange =
  | { kind: "delete" }
  | { kind: "update"; data: Record<string, unknown> };

export type MergeProtectionVerdict = "allow" | "blocked_source" | "blocked_target";

/** Target columns whose change would strand the readers whose right is derived from the link. */
export const TARGET_IDENTITY_COLUMNS = ["novelId", "episodeNumber", "saleMode"] as const;

/** The current row, when the caller already holds it - lets a no-op identity write through. */
export interface MergeProtectionCurrent {
  novelId?: unknown;
  episodeNumber?: unknown;
  saleMode?: unknown;
}

const has = (object: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * May a catalog writer change this episode while it takes part in an active merge?
 *
 *  - the archived SOURCE: never. It is retired - republishing it would put the
 *    duplicate back on sale, and editing it would break what undo restores;
 *  - the TARGET: any change except the destructive ones - deleting it,
 *    unpublishing it, or changing which package it is (novel, label, sale
 *    mode). Correcting its text or price is an ordinary editorial change that
 *    serves every owner alike.
 *
 * Callers pass the participation of THIS episode; a verdict other than
 * "allow" must stop the write. Without `current`, a write that merely names
 * an identity column is refused (the helper cannot tell a change from a no-op);
 * a caller that holds the row passes it so an unchanged value goes through.
 *
 * IPE-REPACK-01: a realignment's packages take part the same way (see
 * MergeParticipation.origin) - a package it took off sale is never changed, a
 * new-layout package keeps every rule that keeps its chapters whole.
 */
export function decideMergeProtection(
  participation: MergeParticipation | undefined,
  change: EpisodeChange,
  current?: MergeProtectionCurrent
): MergeProtectionVerdict {
  if (!participation) return "allow";
  if (participation.role === "source") return "blocked_source";
  if (change.kind === "delete") return "blocked_target";
  for (const column of TARGET_IDENTITY_COLUMNS) {
    if (!has(change.data, column)) continue;
    const currentIdentity = current as Record<string, unknown> | undefined;
    if (!currentIdentity || currentIdentity[column] !== change.data[column]) return "blocked_target";
  }
  // Keep the same coverage rules on later corrections as on the initial merge.
  // Use the locked row's label, never a range supplied by the editor.
  if (has(change.data, "content")) {
    const content = change.data.content;
    if (typeof content !== "string") return "blocked_target";
    const { headings, chapters } = readChapters(content);
    if (!consecutive(headings) || !labelMatchesHeadings(labelBounds(current?.episodeNumber), headings) ||
        firstEmptyChapter(chapters) !== null) return "blocked_target";
  }
  if (has(change.data, "isPublished") && change.data.isPublished !== true) {
    return "blocked_target";
  }
  return "allow";
}

export const MERGED_SOURCE_MUTATION_MESSAGE =
  "แพ็กนี้ถูกรวมเข้ากับแพ็กอื่นแล้วและไม่ได้จำหน่ายอีก - แก้ไข เผยแพร่ หรือลบไม่ได้ หากต้องการใช้แพ็กนี้อีกให้ยกเลิกการรวมก่อน";
export const MERGED_TARGET_MUTATION_MESSAGE =
  "แพ็กนี้เป็นปลายทางของการรวมแพ็กที่ยังมีผลอยู่ - ห้ามลบ ซ่อน เปลี่ยนหัวแพ็ก หรือแก้เนื้อหาจนบทขาด ว่าง หรือผิดลำดับ หากต้องดำเนินการให้ยกเลิกการรวมก่อน";

// IPE-REPACK-01: the same two verdicts for a package a realignment registered.
export const REPACK_RETIRED_MUTATION_MESSAGE =
  "แพ็กนี้ปิดจำหน่ายแล้วจากการจัดช่วงบทใหม่ (Repack) - เก็บไว้ให้ผู้ซื้อเดิมอ่านเท่านั้น แก้ไข เผยแพร่ หรือลบไม่ได้";
export const REPACK_TARGET_MUTATION_MESSAGE =
  "แพ็กนี้เป็นแพ็กใหม่จากการจัดช่วงบท (Repack) ที่ผู้ซื้อเดิมถูกโอนสิทธิ์มา - ห้ามลบ ซ่อน เปลี่ยนหัวแพ็ก หรือแก้เนื้อหาจนบทขาด ว่าง หรือผิดลำดับ";

import { createHash } from "node:crypto";
import { projectPackageToc } from "./packageTocProjectionService";
import { normalizeEpisodeRange } from "./readerService";

/**
 * IPE-PACK-MERGE-01 - the pure decision layer of the admin-only package merge.
 *
 * A "package" is an episodes row of saleMode "package" whose content bundles
 * many chapters behind headings ("บทที่ 451 ..."). Two such rows of one novel
 * can be the SAME package under different labels - the case this feature
 * exists for: OLD "9451 - 9500" whose text really holds headings 451..500,
 * and NEW "451 - 500" holding the same fifty. So equivalence is decided on the
 * REAL headings of the text, never on the label. The labels are only reported:
 * a source label that disagrees with its own headings is the normal symptom of
 * the duplicate being retired (a warning), while a target label that
 * disagrees with its headings means the surviving package is itself mislabeled
 * and must be fixed first (a blocker).
 *
 * Nothing here reads or writes a database. The service
 * (packageMergeService.ts) loads facts under lock and hands them in, so every
 * rule below is unit-testable and identical between preview and execute.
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
  | "HEADING_MISMATCH"
  | "TARGET_LABEL_MISMATCH"
  | "FREE_ACCESS_LOST"
  | "INVALID_SEQUENCE"
  | "EMPTY_TARGET_CHAPTER"
  | "UNSAFE_MAPPINGS"
  | "PENDING_ORDERS"
  | "PENDING_UPGRADES"
  | "SOURCE_ALREADY_MERGED"
  | "TARGET_ALREADY_MERGED";

export type PackageMergeWarningCode =
  | "SOURCE_LABEL_MISMATCH"
  | "CONTENT_DIFFERS"
  | "HEADING_ORDER_DIFFERS"
  | "PRICE_DIFFERS"
  | "CART_LINES"
  | "OTHER_PACKS_OVERLAP";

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
  | "CONFIRMATION_REQUIRED"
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

export const MAX_LISTED_HEADINGS = 200;
export const MAX_LISTED_IDS = 20;

function normalizeHeadingNumber(raw: string): string {
  const value = Number(raw);
  return Number.isFinite(value) ? String(value) : raw;
}

/** The real chapter headings of a package text, read the way the reader's TOC reads them. */
export function extractHeadings(content: string | null | undefined): HeadingFacts {
  const numbers = projectPackageToc(content ?? "").map((entry) => normalizeHeadingNumber(entry.chapterNumber));
  const numeric = numbers.map(Number).filter((value) => Number.isFinite(value));
  return {
    numbers,
    first: numbers[0] ?? null,
    last: numbers[numbers.length - 1] ?? null,
    min: numeric.length ? Math.min(...numeric) : null,
    max: numeric.length ? Math.max(...numeric) : null,
    allIntegers: numeric.length === numbers.length && numbers.every((value) => /^\d+$/.test(value)),
  };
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
function firstEmptyChapter(content: string): string | null {
  const lines = content.split("\n");
  const headings = projectPackageToc(content);
  for (let i = 0; i < headings.length; i++) {
    const entry = headings[i];
    const end = headings[i + 1]?.lineIndex ?? lines.length;
    let line = entry.lineIndex + 1;
    while (line < end && !lines[line].trim()) line++;
    if (line === end) return entry.chapterNumber;
  }
  return null;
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

/** Order- and whitespace-insensitive text identity, for the report only - never for the decision. */
function looseText(text: string): string {
  return text.replace(/[\s\uFEFF]+/g, " ").trim();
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

export interface MergeEvaluationInput {
  source: PackageRowInput | null;
  target: PackageRowInput | null;
  /** chapterEpisodeIds mapped into each package (packageChapterMappings). */
  mappings: { source: number[]; target: number[]; sourceMappedAsChapter: boolean; targetMappedAsChapter: boolean };
  owners: { source: OwnershipChannel; target: OwnershipChannel };
  commerce: { pendingOrders: number; pendingUpgrades: number; cartLines: number };
  merges: { sourceActive: boolean; targetActive: boolean };
  /** Other packages of the novel whose LABEL range overlaps the target's label - ids and labels only. */
  otherPacks: Array<{ id: number; episodeNumber: string }>;
}

export interface MergeEvaluation {
  blockers: PackageMergeBlocker[];
  warnings: PackageMergeWarning[];
  comparison: PackageComparison | null;
  effect: ReturnType<typeof ownershipEffect> | null;
}

/**
 * Every reason the merge must not run (blockers) and everything the
 * administrator should know before confirming it (warnings). A merge is
 * allowed only with zero blockers; warnings never decide, they inform.
 * The rules fail closed: anything that cannot be PROVEN equivalent is refused.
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

  // Chapter mappings: a reader of a package also reads the chapters mapped into
  // it. The merge keeps that right only when both packages map the SAME chapter
  // rows; any other shape would silently take chapters away from source owners.
  const sourceMapping = Array.from(new Set(input.mappings.source)).sort((a, b) => a - b);
  const targetMapping = Array.from(new Set(input.mappings.target)).sort((a, b) => a - b);
  const mappingsIdentical = sourceMapping.join(",") === targetMapping.join(",");
  if (!mappingsIdentical || input.mappings.sourceMappedAsChapter || input.mappings.targetMappedAsChapter) {
    block("UNSAFE_MAPPINGS", "การผูกบทเข้ากับแพ็ก (chapter mapping) ของสองแพ็กไม่ตรงกัน - ผู้ซื้อต้นทางอาจสูญเสียสิทธิ์อ่านบทที่แยกไว้", {
      sourceMappedChapters: sourceMapping.length,
      targetMappedChapters: targetMapping.length,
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
  const textComparable =
    source && target && source.id !== target.id &&
    !blockers.some((b) => b.code === "SOURCE_MISSING_CONTENT" || b.code === "TARGET_MISSING_CONTENT");
  if (source && target && textComparable) {
    const sourceHeadings = extractHeadings(contentOf(source));
    const targetHeadings = extractHeadings(contentOf(target));
    comparison = comparePackagesWithHeadings(source, target, sourceHeadings, targetHeadings);

    if (sourceHeadings.numbers.length === 0) {
      block("SOURCE_NO_HEADINGS", "ไม่พบหัวบท (เช่น \"บทที่ 451\") ในเนื้อหาของแพ็กต้นทาง จึงพิสูจน์ว่าเป็นบทเดียวกันไม่ได้", { episodeId: source.id });
    }
    if (targetHeadings.numbers.length === 0) {
      block("TARGET_NO_HEADINGS", "ไม่พบหัวบท (เช่น \"บทที่ 451\") ในเนื้อหาของแพ็กปลายทาง จึงพิสูจน์ว่าเป็นบทเดียวกันไม่ได้", { episodeId: target.id });
    }
    if (sourceHeadings.numbers.length > 0 && targetHeadings.numbers.length > 0 && !comparison.headingSetsIdentical) {
      block("HEADING_MISMATCH", "หัวบทจริงในเนื้อหาไม่ตรงกัน - ต้นทางและปลายทางต้องมีบทชุดเดียวกันเป๊ะ", {
        sourceCount: comparison.headingCount.source,
        targetCount: comparison.headingCount.target,
        missingInTarget: comparison.missingInTarget,
        extraInTarget: comparison.extraInTarget,
      });
    }
    if (source.isFree && !target.isFree) {
      block("FREE_ACCESS_LOST", "แพ็กต้นทางเปิดให้อ่านฟรี เลือกปลายทางที่เปิดให้อ่านฟรีด้วย");
    }
    if (!consecutive(sourceHeadings) || !consecutive(targetHeadings)) {
      block("INVALID_SEQUENCE", "พบเลขบทซ้ำ ขาด หรือเรียงผิด กรุณาตรวจลำดับหัวบทก่อนรวมแพ็ก");
    }
    const emptyChapter = firstEmptyChapter(contentOf(target));
    if (emptyChapter !== null) {
      block("EMPTY_TARGET_CHAPTER", "ปลายทางมีหัวบทแต่ไม่มีเนื้อหาในบทที่ " + emptyChapter);
    }
    if (!comparison.targetLabelMatchesHeadings) {
      block("TARGET_LABEL_MISMATCH", "เลขตอนของแพ็กปลายทางไม่ตรงกับหัวบทจริงในเนื้อหา - แพ็กที่จะเหลือไว้ต้องมีเลขตอนถูกต้องก่อน", {
        label: target.episodeNumber,
        firstHeading: comparison.targetHeadings[0] ?? null,
        lastHeading: targetHeadings.last,
        headingCount: comparison.headingCount.target,
      });
    }

    // The retired duplicate's label is exactly what this feature tolerates: the
    // fifty real headings decide, a wrong label on the way out is only reported.
    if (!comparison.sourceLabelMatchesHeadings) {
      warn("SOURCE_LABEL_MISMATCH", "เลขตอนของแพ็กต้นทางไม่ตรงกับหัวบทจริง - ใช้หัวบทจริงในการเทียบ", {
        label: source.episodeNumber,
        firstHeading: comparison.sourceHeadings[0] ?? null,
        lastHeading: sourceHeadings.last,
        headingCount: comparison.headingCount.source,
      });
    }
    if (!comparison.contentIdentical) {
      warn("CONTENT_DIFFERS", "เนื้อหาไม่ได้เหมือนกันทุกตัวอักษร แต่หัวบทตรงกันทั้งหมด - ผู้ซื้อต้นทางจะอ่านเนื้อหาของแพ็กปลายทางแทน", {
        identicalIgnoringWhitespace: comparison.contentIdenticalIgnoringWhitespace,
        sourceLength: comparison.contentLength.source,
        targetLength: comparison.contentLength.target,
      });
    }
    if (!comparison.headingOrderIdentical) {
      warn("HEADING_ORDER_DIFFERS", "ลำดับหัวบทในเนื้อหาต่างกัน แต่มีบทชุดเดียวกัน");
    }
  }

  if (source && target && source.id !== target.id && priceText(source.price) !== priceText(target.price)) {
    warn("PRICE_DIFFERS", "ราคาของสองแพ็กต่างกัน - แพ็กปลายทางคือราคาที่จะใช้ขายต่อไป", {
      sourcePrice: priceText(source.price),
      targetPrice: priceText(target.price),
    });
  }

  if (input.commerce.cartLines > 0) {
    warn("CART_LINES", "มีสินค้าในตะกร้าที่อ้างถึงแพ็กต้นทาง - ตะกร้าเหล่านั้นจะชำระเงินไม่ได้ ผู้ซื้อต้องเลือกแพ็กปลายทางแทน", {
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

  return { blockers, warnings, comparison, effect };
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
  /** Who holds the source (who gains a derived right), the target, and the overlap (who must not gain twice). */
  owners: { source: OwnershipChannel; target: OwnershipChannel; overlap: number[] };
  commerce: { pendingOrders: number; pendingUpgrades: number; cartLines: number };
}

/**
 * sha256 over the canonical JSON of everything the administrator saw and
 * confirmed. Execute recomputes it under lock with the SAME actor: a preview
 * made by one administrator cannot be executed by another, and any change to
 * either package, its mappings, whoever holds either package, or the live
 * commerce on them - however small - rejects the execute (PREVIEW_STALE).
 */
export function buildMergeFingerprint(input: MergeFingerprintInput): string {
  const canonical = {
    v: 2,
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
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

/** Throws the first blocker; execute calls it only after the fingerprint matched. */
export function assertMergeAllowed(evaluation: MergeEvaluation): void {
  if (evaluation.blockers.length > 0) throw new PackageMergeError(evaluation.blockers[0].code);
}

// ---------------------------------------------------------------------------
// Protection of merged packages against later catalog writes
// ---------------------------------------------------------------------------

export interface MergeParticipation {
  recordId: number;
  role: "source" | "target";
  otherEpisodeId: number;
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
    const headings = extractHeadings(content);
    if (!consecutive(headings) || !labelMatchesHeadings(labelBounds(current?.episodeNumber), headings) ||
        firstEmptyChapter(content) !== null) return "blocked_target";
  }
  if (has(change.data, "isPublished") && change.data.isPublished !== true) {
    return "blocked_target";
  }
  return "allow";
}

export const MERGED_SOURCE_MUTATION_MESSAGE =
  "แพ็กนี้ถูกรวมเข้ากับแพ็กอื่นแล้วและไม่ได้จำหน่ายอีก - แก้ไข เผยแพร่ หรือลบไม่ได้ หากต้องการใช้แพ็กนี้อีกให้ยกเลิกการรวมก่อน";
export const MERGED_TARGET_MUTATION_MESSAGE =
  "แพ็กนี้เป็นปลายทางของการรวมแพ็กที่ยังมีผลอยู่ - ห้ามลบ ซ่อน เปลี่ยนหัวแพ็ก หรือแก้เนื้อหาจนบทขาด ว่าง หรือผิดลำดับ หากต้องการดำเนินการให้ยกเลิกการรวมก่อน";

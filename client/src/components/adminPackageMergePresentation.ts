/**
 * IPE-PACK-MERGE-01/02 - everything the admin merge UI decides or formats,
 * kept out of React so it is unit-testable: parsing the two explicit ids,
 * which package may be kept, whether a confirm may be sent, and the Thai text
 * for what the server said.
 *
 * Nothing here is a safety net. The server re-derives every fact under lock
 * and binds the confirm to the preview's fingerprint (PREVIEW_STALE on any
 * drift); this only keeps the administrator from an obvious mistake. Where
 * the preview contradicts itself the client still fails closed.
 */

export const MERGE_CONFIRMATION = "MERGE_PACKAGE";
export const UNDO_CONFIRMATION = "UNDO_PACKAGE_MERGE";

export const REASON_MAX_LENGTH = 1000;

/** Structural view of what server/services/packageMergeService.ts returns. */
export interface MergeIssueView {
  code: string;
  message: string;
  detail?: Record<string, unknown>;
}

export interface PackageFactsView {
  id: number;
  novelId: number;
  episodeNumber: string;
  title: string;
  price: string;
  isFree: boolean;
  isPublished: boolean;
  contentLength: number;
}

export interface OwnershipSummaryView {
  orders: number;
  wallet: number;
  gifts: number;
  totalOwners: number;
}

/** One source chapter paired with the chapter of the primary that replaces it. Numbers only, never text. */
export interface PackageCoverageMatchView {
  source: string;
  target: string;
  /** The two chapter bodies are identical once whitespace is normalized, heading line excluded. */
  bodyEqual: boolean;
}

export type PackageCoverageMode = "same" | "renumbered" | "expanded" | "unverified";

/**
 * IPE-PACK-MERGE-02 - what the server verified about the chapters, one
 * complete list per fact. `missing` is never populated on a merge the server
 * allows; `extra` are chapters the primary holds beyond the source.
 */
export interface PackageCoverageView {
  mode: PackageCoverageMode;
  requiresExpansionConfirmation: boolean;
  requiresContentConfirmation: boolean;
  matches: PackageCoverageMatchView[];
  missing: string[];
  extra: string[];
}

export interface PackageMergePreviewView {
  fingerprint: string | null;
  canMerge: boolean;
  confirmation: string;
  blockers: MergeIssueView[];
  warnings: MergeIssueView[];
  source: PackageFactsView | null;
  target: PackageFactsView | null;
  coverage: PackageCoverageView | null;
  comparison: {
    sourceHeadings: Array<string | number>;
    targetHeadings: Array<string | number>;
    headingCount: { source: number; target: number };
    headingSetsIdentical: boolean;
    headingOrderIdentical: boolean;
    missingInTarget: Array<string | number>;
    extraInTarget: Array<string | number>;
    contentIdentical: boolean;
    contentIdenticalIgnoringWhitespace: boolean;
    contentLength: { source: number; target: number };
    sourceLabelMatchesHeadings: boolean;
    targetLabelMatchesHeadings: boolean;
  } | null;
  ownership: {
    source: OwnershipSummaryView;
    target: OwnershipSummaryView;
    overlap: number;
    newRights: number;
  } | null;
  mappings: { source: number[]; target: number[]; sourceMappedAsChapter: boolean; targetMappedAsChapter: boolean };
  commerce: { pendingOrders: number; pendingUpgrades: number; cartLines: number };
  merges: { sourceActive: boolean; targetActive: boolean };
}

export interface PackageMergeRecordView {
  id: number;
  novelId: number;
  sourceEpisodeId: number;
  targetEpisodeId: number;
  status: "active" | "undone";
  sourceEpisodeNumber: string;
  executedAt: Date | string;
  undoneAt: Date | string | null;
  mergedBy: { actorAdminId: number; reason: string; at: Date | string } | null;
  undoneBy: { actorAdminId: number; reason: string; at: Date | string } | null;
  /** What execute recorded: the ids, the chapter coverage and the affirmations given about it. */
  executedSummary?: Record<string, unknown>;
}

/** What a record kept of the chapters (IPE-PACK-MERGE-02); records merged before carry none. */
export interface MergeCoverageSummaryView {
  mode: PackageCoverageMode;
  pairedChapters: number;
  extraChapters: number;
  changedChapters: string[];
  changedCount: number;
}

/** The chapter coverage of a record, read tolerantly: anything not shaped as expected reads as none. */
export function mergeCoverageSummaryOf(record: PackageMergeRecordView): MergeCoverageSummaryView | null {
  const summary = record.executedSummary?.coverage;
  if (!summary || typeof summary !== "object") return null;
  const value = summary as Record<string, unknown>;
  if (typeof value.mode !== "string" || !(value.mode in COVERAGE_MODE_TEXT)) return null;
  return {
    mode: value.mode as PackageCoverageMode,
    pairedChapters: Number(value.pairedChapters) || 0,
    extraChapters: Number(value.extraChapters) || 0,
    changedChapters: Array.isArray(value.changedChapters) ? value.changedChapters.map(String) : [],
    changedCount: Number(value.changedCount) || 0,
  };
}

/** One line for the history: how the chapters were proven, and what was affirmed about them. */
export function mergeCoverageSummaryText(
  summary: MergeCoverageSummaryView,
  confirmations: unknown
): string {
  const given = confirmations && typeof confirmations === "object" ? (confirmations as Record<string, unknown>) : {};
  const affirmed = [
    ...(given.expansion === true ? ["สิทธิ์อ่านบทเพิ่ม"] : []),
    ...(given.contentChange === true ? ["เนื้อหาบทถูกแก้ไข"] : []),
  ];
  const facts = [
    COVERAGE_MODE_TEXT[summary.mode],
    `จับคู่ ${summary.pairedChapters} บท`,
    `บทเพิ่ม ${summary.extraChapters} บท`,
    `เนื้อหาแก้ไข ${summary.changedCount} บท`,
  ].join(" · ");
  return affirmed.length > 0 ? `${facts} · ยืนยันเพิ่ม: ${affirmed.join(", ")}` : facts;
}

/** A positive int id, as MySQL stores it; anything else is a typo. */
export function parseEpisodeId(text: string): number | null {
  const value = text.trim();
  if (!/^[1-9]\d{0,9}$/.test(value)) return null;
  const id = Number(value);
  return id <= 2147483647 ? id : null;
}

/**
 * Why the two typed ids cannot be previewed yet; null when both are usable.
 * The two inputs are a PAIR: which one is kept is chosen separately, on its
 * card, so neither input is "the source".
 */
export function mergeSelectionError(firstText: string, secondText: string): string | null {
  if (!firstText.trim()) return "กรอก ID ตอนของแพ็กแรก";
  if (!secondText.trim()) return "กรอก ID ตอนของแพ็กที่สอง";
  const first = parseEpisodeId(firstText);
  const second = parseEpisodeId(secondText);
  if (first === null) return "ID ตอนของแพ็กแรกไม่ถูกต้อง (ต้องเป็นจำนวนเต็มบวก)";
  if (second === null) return "ID ตอนของแพ็กที่สองไม่ถูกต้อง (ต้องเป็นจำนวนเต็มบวก)";
  if (first === second) return "สองแพ็กต้องเป็นคนละแพ็กกัน";
  return null;
}

/** The chapter coverage of a preview; a server that sends none leaves nothing to confirm against. */
export function coverageOf(preview: PackageMergePreviewView | null | undefined): PackageCoverageView | null {
  const coverage = preview?.coverage;
  return coverage && typeof coverage === "object" ? coverage : null;
}

export type CoverageMatchKind = "identical" | "renumbered" | "edited" | "unproven";

/** Chapter numbers as the server normalizes them ("0451" -> "451"); decimals compare as numbers. */
function chapterNumber(value: string): number {
  return Number(value);
}

/**
 * identical - same number, same body;
 * renumbered - another number, but the body proves it is the same chapter;
 * edited    - same number, the prose differs (the administrator may affirm this);
 * unproven  - another number AND another body: not the same chapter by any proof.
 */
export function coverageMatchKind(match: PackageCoverageMatchView): CoverageMatchKind {
  const sameNumber = chapterNumber(match.source) === chapterNumber(match.target) || match.source === match.target;
  if (sameNumber) return match.bodyEqual ? "identical" : "edited";
  return match.bodyEqual ? "renumbered" : "unproven";
}

/**
 * Unique, one-to-one and order preserving, the way the server proves a
 * pairing: read in source order, no chapter appears twice and the targets
 * advance with the sources. The list is read by chapter number, whatever
 * order it arrives in.
 */
function pairingIsMonotonic(matches: PackageCoverageMatchView[]): boolean {
  const sorted = [...matches].sort((a, b) => chapterNumber(a.source) - chapterNumber(b.source));
  return sorted.every((match, index) => {
    if (index === 0) return true;
    const previous = sorted[index - 1];
    return chapterNumber(previous.source) < chapterNumber(match.source) && chapterNumber(previous.target) < chapterNumber(match.target);
  });
}

/** Client-side code for a preview whose coverage cannot support a merge, whoever allowed it. */
export const COVERAGE_UNVERIFIED = "COVERAGE_UNVERIFIED";

export interface CoverageVerdict {
  coverage: PackageCoverageView | null;
  matches: PackageCoverageMatchView[];
  identical: PackageCoverageMatchView[];
  renumbered: PackageCoverageMatchView[];
  edited: PackageCoverageMatchView[];
  unproven: PackageCoverageMatchView[];
  missing: string[];
  extra: string[];
  /** Why nothing may be confirmed for this preview; null when the coverage supports a merge. */
  blocker: string | null;
}

const NO_COVERAGE: CoverageVerdict = {
  coverage: null, matches: [], identical: [], renumbered: [], edited: [], unproven: [], missing: [], extra: [],
  blocker: "ยังไม่มีผลการตรวจเทียบบทของสองแพ็ก จึงยืนยันการรวมไม่ได้ กรุณาตรวจใหม่",
};

function list(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

/**
 * What the coverage of one direction means for the readers of the source.
 * Fails closed on a self-contradicting preview: every source chapter must be
 * covered (an affirmation is never a way past a MISSING chapter), a chapter
 * carried under another number must be proven the same chapter, and the
 * pairing must be one-to-one in order. Edited prose under the same number is
 * the one difference an explicit affirmation may accept.
 */
export function judgeCoverage(preview: PackageMergePreviewView | null | undefined): CoverageVerdict {
  const coverage = coverageOf(preview);
  if (!coverage) return NO_COVERAGE;
  const matches = Array.isArray(coverage.matches) ? coverage.matches : [];
  const missing = list(coverage.missing);
  const extra = list(coverage.extra);
  const byKind = (kind: CoverageMatchKind) => matches.filter((match) => coverageMatchKind(match) === kind);
  const identical = byKind("identical");
  const renumbered = byKind("renumbered");
  const edited = byKind("edited");
  const unproven = byKind("unproven");

  let blocker: string | null = null;
  if (coverage.mode === "unverified") {
    blocker = "ตรวจเทียบบทของสองแพ็กไม่ได้ จึงพิสูจน์ไม่ได้ว่าผู้อ่านจะได้อ่านบทเดิมครบทุกบท";
  } else if (missing.length > 0) {
    blocker = `แพ็กหลักไม่มี ${missing.length} บทที่มีในแพ็กต้นทาง (บทที่ ${compactList(missing)}) ผู้อ่านจะสูญเสียบทเหล่านี้ จึงรวมไม่ได้`;
  } else if (unproven.length > 0) {
    blocker = `บทที่ ${compactList(unproven.map((match) => match.source))} ของแพ็กต้นทางถูกจับคู่กับคนละเลขบทโดยเนื้อหาไม่ตรงกัน จึงพิสูจน์ไม่ได้ว่าเป็นบทเดียวกัน`;
  } else if (!pairingIsMonotonic(matches)) {
    blocker = "การจับคู่บทไม่เรียงตามลำดับ หรือจับคู่บทเดียวกันซ้ำ จึงยืนยันไม่ได้ว่าผู้อ่านจะได้อ่านครบทุกบทตามลำดับ";
  }
  return { coverage, matches, identical, renumbered, edited, unproven, missing, extra, blocker };
}

export interface ConfirmationNeeds {
  /** The primary holds chapters beyond the source; source owners will read them too. */
  expansion: boolean;
  /** Chapters under the same number whose prose differs; source owners will read the primary's text instead. */
  content: boolean;
}

/** What the administrator must affirm beyond the general acknowledgement. Nothing, for a direction that cannot run at all. */
export function confirmationNeeds(verdict: CoverageVerdict): ConfirmationNeeds {
  if (verdict.blocker) return { expansion: false, content: false };
  const coverage = verdict.coverage;
  return {
    expansion: coverage?.requiresExpansionConfirmation === true || verdict.extra.length > 0,
    content: coverage?.requiresContentConfirmation === true || verdict.edited.length > 0,
  };
}

/** The server's own code for a target it could not prove to hold every source chapter. */
const SERVER_COVERAGE_BLOCKER = "HEADING_MISMATCH";

/**
 * Why the client ALONE refuses this preview's coverage: null when the coverage
 * supports a merge, and also when the server already refused it in so many
 * words - its message is the precise one, and it is shown as it is.
 */
function clientCoverageBlocker(preview: PackageMergePreviewView): string | null {
  if (preview.blockers.some((blocker) => blocker.code === SERVER_COVERAGE_BLOCKER)) return null;
  return judgeCoverage(preview).blocker;
}

export interface ConfirmMergeGate {
  preview: PackageMergePreviewView | null | undefined;
  /** The ids the preview on screen was computed for must be the ones on screen, in that direction. */
  previewMatchesInputs: boolean;
  /** The administrator explicitly chose the package to keep; nothing pre-selects it. */
  primarySelected: boolean;
  reason: string;
  acknowledged: boolean;
  confirmExpansion: boolean;
  confirmContentChange: boolean;
  pending: boolean;
}

/**
 * Everything still missing before the confirm may be sent, in Thai, in the
 * order it is asked of the administrator. Empty means the merge may run.
 */
export function unmetConfirmRequirements(gate: ConfirmMergeGate): string[] {
  const { preview } = gate;
  if (!preview) return ["ยังไม่มีผลการตรวจแพ็ก"];
  const unmet: string[] = [];
  if (!gate.previewMatchesInputs) unmet.push("ผลการตรวจยังไม่ตรงกับแพ็กที่เลือก");
  if (!gate.primarySelected) unmet.push("ยังไม่ได้เลือกแพ็กหลัก");
  if (preview.canMerge !== true || preview.blockers.length > 0) unmet.push("ยังมีเหตุที่รวมไม่ได้ (ดูด้านบน)");
  if (!preview.fingerprint || !/^[a-f0-9]{64}$/.test(preview.fingerprint)) unmet.push("ผลการตรวจไม่สมบูรณ์ กรุณาตรวจใหม่");
  const coverageBlocker = clientCoverageBlocker(preview);
  if (coverageBlocker) unmet.push(coverageBlocker);
  const needs = confirmationNeeds(judgeCoverage(preview));
  if (needs.expansion && !gate.confirmExpansion) unmet.push("ยังไม่ได้ยืนยันสิทธิ์อ่านบทเพิ่ม");
  if (needs.content && !gate.confirmContentChange) unmet.push("ยังไม่ได้ยืนยันว่าทราบว่าเนื้อหาบทถูกแก้ไข");
  if (!gate.acknowledged) unmet.push("ยังไม่ได้ติ๊กยืนยันว่าเข้าใจผลของการรวม");
  if (!reasonIsValid(gate.reason)) unmet.push("ยังไม่ได้กรอกเหตุผล");
  if (gate.pending) unmet.push("กำลังดำเนินการ…");
  return unmet;
}

/**
 * The confirm button is live only for a mergeable preview of exactly the
 * direction chosen on screen, with a reason, the acknowledgement and every
 * affirmation the coverage calls for. Anything that changes an input drops
 * the preview, so a stale fingerprint is never sent.
 */
export function canConfirmMerge(gate: ConfirmMergeGate): boolean {
  return unmetConfirmRequirements(gate).length === 0;
}

export type DirectionStatus = "loading" | "error" | "blocked" | "mergeable";

export interface DirectionVerdict {
  status: DirectionStatus;
  /** Every reason this direction cannot run: the server's, then the client's own coverage check. */
  blockers: MergeIssueView[];
}

/**
 * The verdict of one direction of a pair. `preview` is the preview in which
 * the package on the card is the TARGET, i.e. the one that would be kept.
 */
export function judgeDirection(
  preview: PackageMergePreviewView | null | undefined,
  state: { loading: boolean; error: boolean } = { loading: false, error: false }
): DirectionVerdict {
  if (state.error) return { status: "error", blockers: [] };
  if (!preview || state.loading) return { status: "loading", blockers: [] };
  const blockers = [...preview.blockers];
  const blocker = clientCoverageBlocker(preview);
  if (blocker) blockers.push({ code: COVERAGE_UNVERIFIED, message: blocker });
  if (blockers.length > 0 || preview.canMerge !== true) return { status: "blocked", blockers };
  return { status: "mergeable", blockers: [] };
}

/** The price the old duplicate packages were published under; a hint for the recommendation, never a rule. */
export const LEGACY_PACKAGE_PRICE = 9999;

export function isLegacyPrice(price: string, isFree: boolean): boolean {
  if (isFree) return false;
  const value = String(price).replace(/[฿,\s]/g, "");
  // The legacy catalog also uses 99999 and 99999999. Do not flag arbitrary high prices.
  return /^9{4,}(?:\.0+)?$/.test(value) && Number(value) >= LEGACY_PACKAGE_PRICE;
}

/** In what ways a package looks like the old duplicate that is normally retired. */
export function oldPackSignals(pack: PackageFactsView, labelMatches: boolean | null): string[] {
  const signals: string[] = [];
  if (isLegacyPrice(pack.price, pack.isFree)) signals.push(`ราคา ฿${pack.price} อาจเป็นราคาแพ็กเก่า`);
  if (labelMatches === false) signals.push("เลขตอนไม่ตรงกับบทจริงในเนื้อหา");
  return signals;
}

export interface PrimaryCandidate {
  id: number | null;
  /** The verdict of keeping this package. */
  verdict: DirectionVerdict;
  /** The package that would be retired if this one is kept. */
  counterpart: PackageFactsView | null;
  /** Whether the counterpart's label agrees with its own real headings - the usual symptom of the old duplicate. */
  counterpartLabelMatches: boolean | null;
}

export interface PrimaryRecommendation {
  primaryId: number;
  /** Why this package, in Thai. */
  reasons: string[];
}

/**
 * Which of the two packages to HIGHLIGHT as the one to keep. A hint only:
 * the administrator still chooses. A direction the server would refuse is
 * never recommended; of two that run, the one whose counterpart looks like
 * the old duplicate (legacy price, mislabelled) is preferred; when nothing
 * tells them apart, neither is highlighted.
 */
export function recommendPrimary(a: PrimaryCandidate, b: PrimaryCandidate): PrimaryRecommendation | null {
  const aRuns = a.verdict.status === "mergeable";
  const bRuns = b.verdict.status === "mergeable";
  if (!aRuns && !bRuns) return null;
  // A wider legacy pack may be the only technically valid destination.
  // Let the administrator inspect it without recommending retirement of the live pack.
  if (!a.counterpart || !b.counterpart) return null;
  const aLegacy = isLegacyPrice(b.counterpart.price, b.counterpart.isFree);
  const bLegacy = isLegacyPrice(a.counterpart.price, a.counterpart.isFree);
  if ((aLegacy && !bLegacy && !bRuns) || (bLegacy && !aLegacy && !aRuns)) return null;
  if (aRuns && !bRuns) return { primaryId: a.id as number, reasons: [`เป็นทิศทางเดียวที่รวมได้ (แพ็ก #${b.id} เป็นแพ็กหลักไม่ได้)`] };
  if (bRuns && !aRuns) return { primaryId: b.id as number, reasons: [`เป็นทิศทางเดียวที่รวมได้ (แพ็ก #${a.id} เป็นแพ็กหลักไม่ได้)`] };
  const aSignals = a.counterpart ? oldPackSignals(a.counterpart, a.counterpartLabelMatches) : [];
  const bSignals = b.counterpart ? oldPackSignals(b.counterpart, b.counterpartLabelMatches) : [];
  if (aSignals.length !== bSignals.length) {
    return aSignals.length > bSignals.length
      ? { primaryId: a.id as number, reasons: aSignals.map((signal) => `แพ็ก #${a.counterpart?.id} ${signal}`) }
      : { primaryId: b.id as number, reasons: bSignals.map((signal) => `แพ็ก #${b.counterpart?.id} ${signal}`) };
  }
  return null;
}

const BLOCKER_SUGGESTION: Record<string, string> = {
  PENDING_ORDERS: "อนุมัติหรือยกเลิกคำสั่งซื้อที่ยังค้างอยู่ของสองแพ็กให้เสร็จก่อน แล้วกด \"ตรวจใหม่\"",
  PENDING_UPGRADES: "ให้รายการอัปเกรดแพ็กที่ค้างอยู่ปิดหรือหมดอายุก่อน แล้วกด \"ตรวจใหม่\"",
  TARGET_LABEL_MISMATCH: "แก้เลขตอนของแพ็กนี้ให้ตรงกับหัวบทจริงก่อน หรือเลือกอีกแพ็กเป็นแพ็กหลัก",
  SOURCE_NOT_PUBLISHED: "แพ็กที่จะปลดต้องเผยแพร่อยู่ หรือเลือกอีกแพ็กเป็นแพ็กหลัก",
  TARGET_NOT_PUBLISHED: "แพ็กที่จะเก็บไว้ต้องเผยแพร่อยู่ก่อน",
  SOURCE_ALREADY_MERGED: "แพ็กนี้ถูกรวมไปแล้ว ยกเลิกการรวมเดิมจาก \"ประวัติการรวมแพ็ก\" ก่อน",
  TARGET_ALREADY_MERGED: "แพ็กนี้เป็นปลายทางของการรวมที่ยังมีผล ยกเลิกการรวมนั้นจาก \"ประวัติการรวมแพ็ก\" ก่อน",
  UNSAFE_MAPPINGS: "ตรวจการผูกบทเข้ากับแพ็กของทั้งสองแพ็กให้เหมือนกันก่อน มิฉะนั้นผู้ซื้อต้นทางจะเสียสิทธิ์อ่านบทที่แยกไว้",
  FREE_ACCESS_LOST: "แพ็กต้นทางเปิดให้อ่านฟรี ต้องเลือกแพ็กที่เปิดให้อ่านฟรีเป็นแพ็กหลัก",
  SOURCE_NO_HEADINGS: "เนื้อหาของแพ็กต้นทางต้องมีหัวบท (เช่น \"บทที่ 451\") จึงจะเทียบบทได้",
  TARGET_NO_HEADINGS: "เนื้อหาของแพ็กหลักต้องมีหัวบท (เช่น \"บทที่ 451\") จึงจะเทียบบทได้",
  SOURCE_MISSING_CONTENT: "เพิ่มเนื้อหาให้แพ็กต้นทางก่อน",
  TARGET_MISSING_CONTENT: "เพิ่มเนื้อหาให้แพ็กที่จะเก็บไว้ก่อน",
  EMPTY_TARGET_CHAPTER: "เพิ่มเนื้อหาให้บทที่ว่างในแพ็กที่จะเก็บไว้ก่อน",
  EMPTY_SOURCE_CHAPTER: "เพิ่มเนื้อหาให้บทที่ว่างในแพ็กต้นทางก่อน หรือเลือกอีกแพ็กเป็นแพ็กหลัก",
  INVALID_SEQUENCE: "แก้ลำดับหัวบทให้เรียงต่อเนื่อง ไม่ซ้ำ ไม่ขาด ก่อน",
  SOURCE_NOT_PACKAGE: "รวมได้เฉพาะแพ็ก (ตอนที่รวมหลายบทไว้ในเนื้อหา) เท่านั้น",
  TARGET_NOT_PACKAGE: "รวมได้เฉพาะแพ็ก (ตอนที่รวมหลายบทไว้ในเนื้อหา) เท่านั้น",
  NOVEL_MISMATCH: "ทั้งสองแพ็กต้องอยู่ในนิยายเรื่องเดียวกัน",
  HEADING_MISMATCH: "แก้ไขแพ็กที่จะเก็บไว้ให้มีครบทุกบทของแพ็กต้นทางตามลำดับ (บทหาย ถูกสลับ หรือเนื้อหาต่างกัน) หรือเลือกอีกแพ็กเป็นแพ็กหลัก",
  [COVERAGE_UNVERIFIED]: "เลือกอีกแพ็กเป็นแพ็กหลัก หรือแก้ไขแพ็กหลักให้มีครบทุกบทของแพ็กต้นทางก่อน",
};

/** What the administrator can do about a blocker; null when the code is not known here. */
export function blockerSuggestion(code: string): string | null {
  return BLOCKER_SUGGESTION[code] ?? null;
}

export const COVERAGE_MODE_TEXT: Record<PackageCoverageMode, string> = {
  same: "เลขบทตรงกันทั้งหมด",
  renumbered: "เลขบทต่างกันแต่เนื้อหาบทเหมือนกันทุกบท",
  expanded: "มีบทครบทุกบทของต้นทาง และแพ็กหลักมีบทเพิ่ม",
  unverified: "ตรวจเทียบบทไม่ได้",
};

export const MATCH_STATUS_TEXT: Record<CoverageMatchKind, string> = {
  identical: "ตรงกัน",
  renumbered: "เลขบทเปลี่ยน แต่เนื้อหาบทเหมือนเดิม",
  edited: "เลขบทเดียวกัน แต่เนื้อหาบทถูกแก้ไข",
  unproven: "คนละเลขบทและเนื้อหาไม่ตรงกัน พิสูจน์ไม่ได้",
};

export function reasonIsValid(reason: string): boolean {
  const length = reason.trim().length;
  return length > 0 && length <= REASON_MAX_LENGTH;
}

const ERROR_TEXT: Record<string, string> = {
  PREVIEW_STALE: "ข้อมูลของแพ็ก ผู้อ่าน หรือคำสั่งซื้อเปลี่ยนไปหลังตรวจตัวอย่าง กรุณาตรวจใหม่ก่อนยืนยัน",
  SOURCE_ALREADY_MERGED: "แพ็กต้นทางอยู่ในการรวมอื่นอยู่แล้ว",
  TARGET_ALREADY_MERGED: "แพ็กปลายทางอยู่ในการรวมอื่นอยู่แล้ว",
  RECORD_NOT_FOUND: "ไม่พบบันทึกการรวมนี้",
  RECORD_NOT_ACTIVE: "การรวมนี้ถูกยกเลิกไปแล้ว",
  UNDO_UNSAFE: "ยกเลิกการรวมไม่ได้: แพ็กต้นทางเปลี่ยนไปจากตอนที่รวม หรือมีการรวมอื่นเกี่ยวข้องอยู่",
  ACTOR_NOT_ADMIN: "เฉพาะผู้ดูแลระบบเท่านั้นที่ทำรายการนี้ได้",
  DATABASE_UNAVAILABLE: "ระบบไม่พร้อมให้บริการ กรุณาลองใหม่",
  SOURCE_MISSING: "ไม่พบแพ็กต้นทาง",
  TARGET_MISSING: "ไม่พบแพ็กปลายทาง",
  CONFIRMATION_REQUIRED: "ต้องยืนยันรายการก่อนดำเนินการ",
  EXPANSION_CONFIRMATION_REQUIRED: "ต้องยืนยันก่อนว่าผู้อ่านจะได้สิทธิ์อ่านบทเพิ่มในแพ็กหลัก กรุณาติ๊กยืนยันแล้วลองใหม่",
  CONTENT_CONFIRMATION_REQUIRED: "ต้องยืนยันก่อนว่าทราบว่าเนื้อหาบทถูกแก้ไข กรุณาติ๊กยืนยันแล้วลองใหม่",
  INVALID_INPUT: "ข้อมูลที่ส่งไม่ถูกต้อง",
};

/**
 * The server answers with the reason code as the message. Known codes get
 * a Thai explanation; anything else is shown as-is so nothing is hidden.
 */
export function mergeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return ERROR_TEXT[message] ?? (message ? `ดำเนินการไม่สำเร็จ (${message})` : "ดำเนินการไม่สำเร็จ กรุณาลองใหม่");
}

/** "451–500 (50 บท)" for a consecutive run; the first and last listed otherwise. */
export function headingRangeLabel(count: number, headings: Array<string | number>): string {
  if (count === 0 || headings.length === 0) return "ไม่พบหัวบท";
  const first = headings[0];
  const last = headings.length >= count ? headings[headings.length - 1] : null;
  return last === null ? `${count} บท เริ่มจากบทที่ ${first}` : `บทที่ ${first}–${last} (${count} บท)`;
}

/** Up to `max` numbers, then how many more are not shown. */
export function compactList(values: Array<string | number>, max = 12): string {
  const shown = values.slice(0, max).join(", ");
  const rest = values.length - Math.min(values.length, max);
  return rest > 0 ? `${shown} และอีก ${rest} บท` : shown;
}

export function priceLabel(price: string, isFree: boolean): string {
  return isFree ? "ฟรี" : `฿${price}`;
}

export type MergeParticipationKind = "archived_source" | "target";

/** Which merge links are live for the rows on screen. Undone links are history only. */
export function buildMergeIndex(records: PackageMergeRecordView[] | undefined) {
  const archivedSources = new Map<number, PackageMergeRecordView>();
  const targets = new Map<number, PackageMergeRecordView>();
  for (const record of records ?? []) {
    if (record.status !== "active") continue;
    archivedSources.set(record.sourceEpisodeId, record);
    targets.set(record.targetEpisodeId, record);
  }
  return { archivedSources, targets };
}

/** How a row takes part in a live merge, for its badge and disabled actions. */
export function mergeParticipationOf(
  index: ReturnType<typeof buildMergeIndex>,
  episodeId: number
): { kind: MergeParticipationKind; record: PackageMergeRecordView } | null {
  const archived = index.archivedSources.get(episodeId);
  if (archived) return { kind: "archived_source", record: archived };
  const target = index.targets.get(episodeId);
  return target ? { kind: "target", record: target } : null;
}

export const ARCHIVED_SOURCE_EDIT_HINT = "แพ็กนี้ถูกรวมไปแล้ว แก้ไขหรือลบไม่ได้";
export const MERGE_TARGET_DELETE_HINT = "แพ็กนี้เป็นปลายทางของการรวม ผู้อ่านที่ถือสิทธิ์แพ็กเดิมต้องใช้แพ็กนี้ ลบไม่ได้";

export function mergeBadgeText(participation: { kind: MergeParticipationKind; record: PackageMergeRecordView }): string {
  return participation.kind === "archived_source"
    ? `รวมเข้า #${participation.record.targetEpisodeId} แล้ว (ปลดจากการขาย)`
    : `ปลายทางของการรวมจาก #${participation.record.sourceEpisodeId}`;
}

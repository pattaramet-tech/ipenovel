/**
 * IPE-PACK-MERGE-01 - everything the admin merge UI decides or formats,
 * kept out of React so it is unit-testable: parsing the two explicit ids,
 * whether a confirm may be sent, and the Thai text for what the server said.
 *
 * Nothing here is a safety net. The server re-derives every fact under lock
 * and binds the confirm to the preview's fingerprint (PREVIEW_STALE on any
 * drift); this only keeps the administrator from an obvious mistake.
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

export interface PackageMergePreviewView {
  fingerprint: string | null;
  canMerge: boolean;
  confirmation: string;
  blockers: MergeIssueView[];
  warnings: MergeIssueView[];
  source: PackageFactsView | null;
  target: PackageFactsView | null;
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
}

/** A positive int id, as MySQL stores it; anything else is a typo. */
export function parseEpisodeId(text: string): number | null {
  const value = text.trim();
  if (!/^[1-9]\d{0,9}$/.test(value)) return null;
  const id = Number(value);
  return id <= 2147483647 ? id : null;
}

/** Why the two typed ids cannot be previewed yet; null when both are usable. */
export function mergeSelectionError(sourceText: string, targetText: string): string | null {
  if (!sourceText.trim()) return "กรอก ID ตอนของแพ็กต้นทาง (แพ็กเก่าที่จะยกเลิก)";
  if (!targetText.trim()) return "กรอก ID ตอนของแพ็กปลายทาง (แพ็กที่จะเก็บไว้)";
  const source = parseEpisodeId(sourceText);
  const target = parseEpisodeId(targetText);
  if (source === null) return "ID ตอนต้นทางไม่ถูกต้อง (ต้องเป็นจำนวนเต็มบวก)";
  if (target === null) return "ID ตอนปลายทางไม่ถูกต้อง (ต้องเป็นจำนวนเต็มบวก)";
  if (source === target) return "แพ็กต้นทางและปลายทางต้องเป็นคนละตอนกัน";
  return null;
}

export interface ConfirmMergeGate {
  preview: PackageMergePreviewView | null | undefined;
  /** The ids the preview on screen was computed for must be the ones on screen. */
  previewMatchesInputs: boolean;
  reason: string;
  acknowledged: boolean;
  pending: boolean;
}

/**
 * The confirm button is live only for a mergeable preview of exactly the
 * ids on screen, with a reason and the acknowledgement. Anything that
 * changes an input drops the preview, so a stale fingerprint is never sent.
 */
export function canConfirmMerge(gate: ConfirmMergeGate): boolean {
  const { preview } = gate;
  if (!preview || !gate.previewMatchesInputs || gate.pending || !gate.acknowledged) return false;
  if (preview.canMerge !== true || preview.blockers.length > 0) return false;
  if (!preview.fingerprint || !/^[a-f0-9]{64}$/.test(preview.fingerprint)) return false;
  return reasonIsValid(gate.reason);
}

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

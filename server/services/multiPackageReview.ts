import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { adminGiftEntitlements, episodePurchases, episodes, orderItems, packageChapterMappings, purchases } from "../../drizzle/schema";
import type { getDb } from "../db";
import type { MultiNovelPackageImportRow } from "./packageZipImportService";
import { normalizeEpisodeRange } from "./readerService";
import { repackVersionFacts, type RepackPlan } from "./packageRepack.domain";
import { reviewRepack } from "./packageRepackService";

type Database = NonNullable<Awaited<ReturnType<typeof getDb>>>;
type Handle = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

export interface PackEdit {
  novelId: number;
  episodeId?: number;
  title?: string;
}

export interface PackReview {
  edits?: Record<string, PackEdit>;
  versions?: Record<string, string>;
  /**
   * IPE-REPACK-01 - the novels whose old packages this import realigns to the
   * ZIP's boundaries. Admin only, upsert only; validated by the service
   * (packageRepack.domain.normalizeRepackNovelIds) before a row is read.
   */
  repackNovelIds?: number[];
}

/** What a review of an opted-in novel must know about the whole request. */
export interface RepackRequest {
  /** Rows of the whole ZIP the parser could not read - a realignment needs every row valid. */
  parseErrorCount: number;
  /** Rows of this novel dropped as a duplicate range before the review. */
  batchErrorCount: number;
}

// No chapter text or legacy URLs in the response. Read the same projection
// inside the novel write lock before applying any operator decisions.
async function readPackages(db: Handle, novelId: number, lock = false) {
  const query = db.select({
    id: episodes.id, episodeNumber: episodes.episodeNumber, title: episodes.title,
    price: episodes.price, isPublished: episodes.isPublished, isFree: episodes.isFree,
    updatedAt: episodes.updatedAt,
    hasFile: sql<number>`LENGTH(TRIM(COALESCE(${episodes.fileUrl}, ''))) > 0`.mapWith(Boolean),
  }).from(episodes).where(and(eq(episodes.novelId, novelId), eq(episodes.saleMode, "package")))
    .orderBy(asc(episodes.id));
  const packs = await (lock ? query.for("update") : query);
  // Deliberately overpriced legacy packs are for previous buyers only.
  return packs.map(p => ({ ...p, archived: Number(p.price) >= 9999 }));
}

type Pack = Awaited<ReturnType<typeof readPackages>>[number];
type Row = MultiNovelPackageImportRow;
type Span = [number, number];

function span(raw: string): Span | null {
  const parts = normalizeEpisodeRange(raw).split(" - ").map(Number);
  const [start, end = start] = parts;
  return raw.match(/\d/) && Number.isFinite(start) && Number.isFinite(end) && start <= end
    ? [start, end] : null;
}

const overlaps = (a: Span, b: Span) => a[0] <= b[1] && b[0] <= a[1];

// The `extra` binds what only a realignment decides on (who holds which
// package, what is in flight on it - packageRepack.domain.repackVersionFacts);
// without it the hash is exactly what it always was.
export function reviewVersion(packs: Pack[], rows: Row[], mode: string, edits: PackReview["edits"], extra?: unknown) {
  const hash = createHash("sha256").update(JSON.stringify([mode, packs]));
  for (const row of rows) {
    const edit = edits?.[row.row];
    const { content, ...metadata } = row;
    hash.update(JSON.stringify([metadata, edit?.novelId, edit?.episodeId, edit?.title, content.length]));
    hash.update(content);
  }
  if (extra !== undefined) hash.update(JSON.stringify(["repack", extra]));
  return hash.digest("hex");
}

// A shifted range can remove chapters for an existing buyer even if the
// episode ID is unchanged. Only do these indexed reads for such remaps.
async function protectedPackage(db: Handle, novelId: number, id: number, lock: boolean) {
  const one = sql<number>`1`;
  const checks = [
    db.select({ one }).from(purchases).where(eq(purchases.episodeId, id)),
    db.select({ one }).from(episodePurchases).where(eq(episodePurchases.episodeId, id)),
    db.select({ one }).from(orderItems).where(eq(orderItems.episodeId, id)),
    db.select({ one }).from(adminGiftEntitlements).where(and(eq(adminGiftEntitlements.novelId, novelId), eq(adminGiftEntitlements.episodeId, id))),
    db.select({ one }).from(packageChapterMappings).where(eq(packageChapterMappings.packageEpisodeId, id)),
  ];
  for (const check of checks) {
    const query = check.limit(1);
    if ((await (lock ? query.for("update") : query)).length) return true;
  }
  return false;
}

export function planPackages(rows: Row[], packs: Pack[], mode: "upsert" | "create_only", edits?: PackReview["edits"]) {
  const ranges = packs.map(pack => ({ pack, range: span(pack.episodeNumber) }));
  const plan = rows.map(row => {
    const edit = edits?.[row.row];
    const title = (edit?.title ?? row.episodeTitle).trim();
    const range = span(row.episodeNumber);
    const matches = ranges.filter(p => range && p.range && overlaps(range, p.range));
    const active = matches.filter(p => !p.pack.archived);
    const exact = matches.filter(p => normalizeEpisodeRange(p.pack.episodeNumber) === normalizeEpisodeRange(row.episodeNumber));
    const same = exact.filter(p => !p.pack.archived);
    const selected = edit?.episodeId == null
      ? (same.length === 1 ? same[0] : undefined)
      : active.find(p => p.pack.id === edit.episodeId);
    const target = selected?.pack;
    let error = "";
    if (edit && edit.novelId !== row.matchedNovelId) error = "นิยายเปลี่ยน กรุณาเลือกแพ็กอีกครั้ง";
    else if (!range || row.episodeNumber.length > 100) error = "ช่วงบทไม่ถูกต้อง";
    else if (!title || title.length > 500) error = "กรอกชื่อแพ็ก 1–500 ตัวอักษร";
    else if (edit?.episodeId != null && !target) error = "เลือกได้เฉพาะแพ็กที่มีช่วงทับกันในเรื่องนี้และไม่ได้เก็บไว้ให้ผู้ซื้อเดิม";
    else if (mode === "create_only" && active.length) error = "ช่วงชนแพ็กเดิม เปลี่ยนเป็น Sync/Upsert เพื่อเลือกแพ็ก";
    else if (same.length && (!target || !same.some(p => p.pack.id === target.id))) error = "เลือกแพ็กที่ตรงช่วงจากรายการ";
    else if (!same.length && exact.length) error = "ช่วงตรงกับแพ็กเก็บสิทธิ์ ห้ามเขียนทับ";
    else if (!target && active.length) error = "ช่วงทับกับแพ็กเดิม กรุณาเลือกแพ็กที่จะอัปเดต";
    else if (target?.isPublished && !row.isPublished) error = "ไฟล์จะเปลี่ยนแพ็กที่เผยแพร่เป็นฉบับร่าง โปรดตรวจสอบสถานะ";
    const losesChapters = !!(range && selected?.range &&
      (range[0] > selected.range[0] || range[1] < selected.range[1]));
    return { row, range, target, title, error, losesChapters, ambiguous: same.length > 1 && !target,
      candidates: active.map(p => p.pack.id), archivedMatches: matches.length - active.length };
  });

  // Evaluate the final ranges together. A neighbour may itself move in
  // this batch, but two rows can never consume the same old ID.
  const moved = new Set(plan.map(p => p.target?.id));
  const ordered = plan.filter(p => p.range).sort((a, b) => a.range![0] - b.range![0]);
  let last: typeof ordered[number] | undefined;
  const used = new Map<number, typeof ordered[number]>();
  for (const item of ordered) {
    if (last && overlaps(last.range!, item.range!)) {
      item.error ||= "ช่วงทับกันภายใน ZIP เดียวกัน";
      last.error ||= "ช่วงทับกันภายใน ZIP เดียวกัน";
    }
    if (!last || item.range![1] > last.range![1]) last = item;
    if (!item.target) continue;
    const previous = used.get(item.target.id);
    if (previous) previous.error = item.error = "เลือกแพ็กเดิมซ้ำหลายแถว";
    used.set(item.target.id, item);
    const unchanged = normalizeEpisodeRange(item.target.episodeNumber) === normalizeEpisodeRange(item.row.episodeNumber);
    if (!unchanged && item.candidates.some(id => !moved.has(id))) {
      item.error ||= "ช่วงใหม่ยังทับแพ็กอื่น โปรดจัดช่วงแพ็กข้างเคียงในชุดเดียวกัน";
    }
  }
  return plan;
}

/**
 * IPE-REPACK-01 - for a novel opted into a realignment, an old PUBLISHED
 * package that overlaps the new layout and that no row updates by its own
 * label is about to be taken off sale, so it must not stand in the rows' way:
 * the planner is handed it as what it will be - an archive. Everything else is
 * left exactly as the planner sees it: an archive (by price) still may not be
 * written over, a draft still blocks a row that overlaps it.
 */
function retiringForPlanner(packs: Pack[], rows: Row[]): Pack[] {
  const labels = rows.map((row) => span(row.episodeNumber)).filter((range): range is Span => range !== null);
  const updated = new Set(rows.map((row) => normalizeEpisodeRange(row.episodeNumber)));
  return packs.map((pack) => {
    if (pack.archived || !pack.isPublished || updated.has(normalizeEpisodeRange(pack.episodeNumber))) return pack;
    const range = span(pack.episodeNumber);
    return range && labels.some((label) => overlaps(label, range)) ? { ...pack, archived: true } : pack;
  });
}

export async function reviewPackages(
  db: Handle,
  novelId: number,
  rows: Row[],
  mode: "upsert" | "create_only",
  edits?: PackReview["edits"],
  lock = false,
  repack?: RepackRequest
) {
  const packs = await readPackages(db, novelId, lock);
  const planned = repack ? retiringForPlanner(packs, rows) : packs;
  const plan = planPackages(rows, planned, mode, edits);
  for (const item of plan) {
    if (!item.error && item.losesChapters && item.target && await protectedPackage(db, novelId, item.target.id, lock)) {
      item.error = "ช่วงใหม่ตัดบทจากแพ็กที่มีคำสั่งซื้อ สิทธิ์เดิม หรือรายบทที่ผูกไว้";
    }
  }
  // IPE-REPACK-01: the same facts on the preview and under lock on the commit.
  const review = repack
    ? await reviewRepack(db, { novelId, packs, plan, lock, parseErrorCount: repack.parseErrorCount, batchErrorCount: repack.batchErrorCount })
    : undefined;
  const version = reviewVersion(planned, rows, mode, edits, review ? repackVersionFacts(review.facts) : undefined);
  return { packs, plan, version, repack: review?.evaluation };
}

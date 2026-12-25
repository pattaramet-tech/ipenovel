import { labelBounds, labelMatchesHeadings, readChapters, sha256Text, type HeadingFacts, type PackageChapter } from "./packageMerge.domain";

/**
 * IPE-REPACK-01 - the pure decision layer of the admin-only package realignment.
 *
 * A "package" is an episodes row of saleMode "package" whose text bundles many
 * chapters behind headings ("บทที่ 451 ..."). An administrator moves a novel
 * from one set of package boundaries to another - OLD 1-30 free / 31-80 /
 * 81-130 -> NEW 1-50 free / 51-100 / 101-130 - by importing the NEW packages
 * through the multi-novel ZIP and opting the novel in. What makes that safe
 * is decided here, twice, from the same facts: on the preview and again under
 * lock on the commit.
 *
 *   coverage    every chapter an old package holds (by its REAL headings, read
 *               with the reader's own parser - never by its label) exists in
 *               the new packages. A chapter that would be in no package
 *               afterwards is a blocker: "#67 ends at 543, the ZIP at 542".
 *   free rights a chapter that was free stays free.
 *   labels      the label of every pack in scope agrees with its real
 *               headings. A label edited beforehand to a new boundary - "1-50"
 *               over chapters 1-30 - cannot be told from the package it
 *               pretends to be, so nothing is decided about it.
 *   transfers   a buyer is given a new package ONLY when all of its chapters
 *               are covered by packages the buyer already holds plus the free
 *               chapters. A buyer whose old packages cover part of a paid new
 *               package keeps reading the old ones and is granted nothing:
 *               extra paid content is never given away.
 *
 * Nothing here reads or writes a database. The service
 * (packageRepackService.ts) loads the facts, with or without locks, and hands
 * them in, so every rule is unit-testable and identical in both phases.
 *
 * An old package is never deleted or rewritten: it is taken off sale and kept
 * for its buyers (see packageRepackService.ts). The realignment is
 * many-to-many - two old packages can together cover one new one - which a
 * per-pair link cannot express, so the right is MATERIALIZED per (reader, new
 * package) in packageRepackTransferGrants.
 */

/** At most this many novels may be opted into one commit; the rest of the ZIP imports ordinarily. */
export const REPACK_MAX_NOVELS = 20;

export type RepackErrorCode = "INVALID_INPUT" | "MODE_NOT_UPSERT" | "NOT_ADMIN" | "BLOCKED";

export class RepackError extends Error {
  readonly code: RepackErrorCode;

  constructor(code: RepackErrorCode, message: string) {
    super(message);
    this.name = "RepackError";
    this.code = code;
  }
}

/**
 * `packReview.repackNovelIds` as the server accepts it: positive integers,
 * each once, at most REPACK_MAX_NOVELS of them. Anything else is refused
 * before a row is read - a duplicate would evaluate one novel twice and a
 * non-integer is no novel id.
 */
export function normalizeRepackNovelIds(input: unknown): number[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    throw new RepackError("INVALID_INPUT", "repackNovelIds ต้องเป็นรายการหมายเลขนิยาย");
  }
  if (input.length > REPACK_MAX_NOVELS) {
    throw new RepackError("INVALID_INPUT", `จัดช่วงบทใหม่ได้ครั้งละไม่เกิน ${REPACK_MAX_NOVELS} นิยาย`);
  }
  const ids: number[] = [];
  for (const value of input) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      throw new RepackError("INVALID_INPUT", "repackNovelIds ต้องเป็นหมายเลขนิยายที่เป็นจำนวนเต็มบวก");
    }
    if (ids.includes(value)) {
      throw new RepackError("INVALID_INPUT", `repackNovelIds ซ้ำ (นิยาย #${value})`);
    }
    ids.push(value);
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Chapters, read the way the reader's TOC reads them
// ---------------------------------------------------------------------------

/** A closed range of consecutive integer chapters. */
export type ChapterSpan = [number, number];

export interface PackReading {
  ok: true;
  span: ChapterSpan;
  count: number;
}

export interface PackUnreadable {
  ok: false;
  /** Thai, administrator-facing. Never carries package text. */
  message: string;
  /** The row holds no web text at all - a legacy file-only package. */
  noText: boolean;
}

export type PackText = PackReading | PackUnreadable;

const NO_TEXT: PackUnreadable = { ok: false, message: "ไม่มีเนื้อหาบนเว็บ", noText: true };

export function sameSpan(bounds: { start: number; end: number } | null | undefined, span: ChapterSpan): boolean {
  return !!bounds && bounds.start === span[0] && bounds.end === span[1];
}

const spanOf = (bounds: { start: number; end: number }): ChapterSpan => [bounds.start, bounds.end];

/** "543", "51–80" */
const rangeText = ([start, end]: ChapterSpan) => (start === end ? `${start}` : `${start}–${end}`);

interface HeadingRun {
  span: ChapterSpan;
  count: number;
  /** Chapters missing between two headings, in order. */
  gaps: ChapterSpan[];
  /** A heading printed at or before the one before it: a duplicate or a reorder. */
  repeated: boolean;
}

/**
 * The real chapters of a package text. Only when every heading is a positive
 * integer, printed once, in order, with no gap - the rule the merge applies
 * to both of its packages - do the headings state a range. The caller decides
 * what a run that is not does.
 */
function headingRun(headings: HeadingFacts): HeadingRun | null {
  if (headings.numbers.length === 0 || !headings.allIntegers || headings.first === null) return null;
  const span: ChapterSpan = [Number(headings.first), Number(headings.last)];
  const numbers = headings.numbers.map(Number);
  if (numbers.some((number) => !Number.isSafeInteger(number) || number <= 0 || number > 2147483647)) return null;
  const gaps: ChapterSpan[] = [];
  let repeated = false;
  for (let index = 1; index < numbers.length; index++) {
    const previous = numbers[index - 1];
    const current = numbers[index];
    if (current <= previous) repeated = true;
    else if (current > previous + 1) gaps.push([previous + 1, current - 1]);
  }
  return { span, count: numbers.length, gaps, repeated };
}

/** The first heading with no text after it, as its number. */
function emptyChapter(chapters: PackageChapter[]): string | null {
  return chapters.find((chapter) => chapter.body === "")?.number ?? null;
}

/**
 * A NEW package (a ZIP row). Its text must prove what its label says:
 * headings present, consecutive, none empty, and exactly the label's range -
 * the same rules the merge keeps on a target it leaves in the catalog.
 */
export function readNewPack(row: { row: number; episodeNumber: string; content: string }): PackText {
  const who = `แถว ${row.row} ("${row.episodeNumber}")`;
  const fail = (message: string): PackUnreadable => ({ ok: false, message: `${who}: ${message}`, noText: false });
  if (!row.content || !row.content.trim()) return fail("ไม่มีเนื้อหา จึงตรวจช่วงบทไม่ได้");
  const { headings, chapters } = readChapters(row.content);
  const run = headingRun(headings);
  if (!run) return fail('ไม่พบหัวบท (เช่น "บทที่ 1") ที่เป็นเลขบทเรียงกันในเนื้อหา จึงตรวจช่วงบทไม่ได้');
  if (run.repeated) {
    return fail(`พบเลขบทซ้ำหรือเรียงผิดในเนื้อหา - บทต้องเรียงจากบทที่ ${run.span[0]} ถึงบทที่ ${run.span[1]} โดยไม่ซ้ำ`);
  }
  if (run.gaps.length > 0) {
    const expected = run.span[1] - run.span[0] + 1;
    return fail(`เนื้อหาขาดบทที่ ${formatChapters(run.gaps)} - พบ ${run.count} บท แต่ช่วงบทที่ ${rangeText(run.span)} ต้องมี ${expected} บทติดกัน`);
  }
  const bounds = labelBounds(row.episodeNumber);
  if (!bounds) return fail('เลขตอนต้องเป็นช่วงบท เช่น "51-100"');
  if (!labelMatchesHeadings(bounds, headings)) {
    return fail(`เลขตอนไม่ตรงกับหัวบทจริงในเนื้อหา (พบบทที่ ${rangeText(run.span)}) - แพ็กใหม่ต้องมีเลขตอนตรงกับเนื้อหา`);
  }
  const empty = emptyChapter(chapters);
  if (empty !== null) return fail(`มีหัวบทแต่ไม่มีเนื้อหาในบทที่ ${empty}`);
  return { ok: true, span: spanOf(bounds), count: run.count };
}

/**
 * The real chapters of an EXISTING package. Only the headings have to form a
 * run; an empty chapter is nothing a repack decides about (a reader had no
 * text there before either), and the label is judged by the caller.
 */
export function readOldPack(content: string | null | undefined): PackText {
  if (!content || !content.trim()) return NO_TEXT;
  const run = headingRun(readChapters(content).headings);
  if (!run || run.repeated || run.gaps.length > 0) {
    return { ok: false, message: "พบเลขบทซ้ำ ขาด หรือเรียงผิดในเนื้อหา หรือไม่มีหัวบท", noText: false };
  }
  return { ok: true, span: run.span, count: run.count };
}

// ---------------------------------------------------------------------------
// Spans
// ---------------------------------------------------------------------------

const overlaps = (a: ChapterSpan, b: ChapterSpan) => a[0] <= b[1] && b[0] <= a[1];

/** Sorted, disjoint, merged; touching spans are joined. */
export function mergeSpans(spans: ChapterSpan[]): ChapterSpan[] {
  const merged: ChapterSpan[] = [];
  for (const span of [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1] + 1) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  return merged;
}

/** Whether one span of a merged `cover` holds the whole of `need`. */
export function covers(cover: ChapterSpan[], need: ChapterSpan): boolean {
  return cover.some(([start, end]) => start <= need[0] && need[1] <= end);
}

/** The chapters of `need` that no span of a merged `cover` holds. */
export function uncovered(cover: ChapterSpan[], need: ChapterSpan[]): ChapterSpan[] {
  const missing: ChapterSpan[] = [];
  for (const [start, end] of need) {
    let cursor = start;
    for (const [from, to] of cover) {
      if (to < cursor) continue;
      if (from > end) break;
      if (from > cursor) missing.push([cursor, from - 1]);
      cursor = Math.max(cursor, to + 1);
      if (cursor > end) break;
    }
    if (cursor <= end) missing.push([cursor, end]);
  }
  return missing;
}

/** The first spans by name, the rest as a count: "543", "51–80, 101", "1–30 และอีก 3 ช่วง". */
export function formatChapters(spans: ChapterSpan[], limit = 8): string {
  const shown = spans.slice(0, limit).map(rangeText);
  const rest = spans.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} และอีก ${rest} ช่วง` : shown.join(", ");
}

/** Whether two range labels share a chapter ("31-80" and "51-100" do). */
export function labelsOverlap(a: string, b: string): boolean {
  const first = labelBounds(a);
  const second = labelBounds(b);
  return !!first && !!second && overlaps(spanOf(first), spanOf(second));
}

// ---------------------------------------------------------------------------
// Facts, as the service loads them
// ---------------------------------------------------------------------------

/** A valid ZIP row of the opted-in novel, after the ordinary plan. */
export interface RepackNewPackInput {
  /** The ZIP row - the key a transfer right is written under until the pack has an id. */
  row: number;
  label: string;
  /** Set when the row updates a package already in the catalog. */
  targetEpisodeId: number | null;
  isFree: boolean;
  isPublished: boolean;
  price: string;
  content: string;
}

/**
 * An existing package of the novel.
 *
 *   retire           on sale, its label overlaps the new layout, and no row
 *                    updates it: this commit takes it off sale.
 *   target           a row updates it in place (its label equals the row's).
 *   retired_earlier  an earlier realignment of this novel took it off sale;
 *                    its chapters are the registered ones.
 *   legacy_archive   a package the catalog already keeps for previous buyers
 *                    by its own buyer-only price convention.
 */
export type RepackOldKind = "retire" | "retired_earlier" | "legacy_archive" | "target";

export interface RepackOldPackInput {
  episodeId: number;
  label: string;
  kind: RepackOldKind;
  isFree: boolean;
  price: string;
  /** kind "retired_earlier": the span its realignment registered; null for every other kind. */
  registeredSpan: ChapterSpan | null;
  /** Its text as readOldPack read it; null when the text was not read (kind "retired_earlier"). */
  reading: PackText | null;
  contentSha256: string | null;
}

/** Who holds a package: an approved order, a wallet purchase, an administrator gift - or a merge that made it readable. */
export interface RepackOwners {
  order: number[];
  wallet: number[];
  gift: number[];
  /** Readers who read the pack through an active merge (they own a package merged into it). */
  derived: number[];
}

export interface RepackFacts {
  newPacks: RepackNewPackInput[];
  oldPacks: RepackOldPackInput[];
  /** Holders per EXISTING episode id: every old pack, and a new pack that updates a row in place. */
  owners: Record<number, RepackOwners>;
  /** Transfer rights that already exist, as [userId, targetEpisodeId] - for a new pack already in the catalog. */
  existingGrants: Array<[number, number]>;
  /** Episode ids among the old packs and the existing new packs that take part in an active merge. */
  mergedEpisodeIds: number[];
  /** Episode ids whose chapter mappings are incomplete, or that are themselves mapped as a chapter. */
  unsafeMappingEpisodeIds: number[];
  /** Episode ids of old packages still named by Writer Studio. */
  editorialEpisodeIds: number[];
  pendingOrders: number;
  pendingUpgrades: number;
  cartLines: number;
  /** Rows of the whole ZIP the parser could not read. A repack needs a ZIP in which every row is valid. */
  parseErrorCount: number;
  /** Rows of this novel dropped as a duplicate range before the review. */
  batchErrorCount: number;
  /** Rows of this novel the ordinary plan refuses. */
  invalidRowCount: number;
  /** Chapters the novel offered before, in packages outside the realignment and in single chapters (by label). */
  previouslyAvailable: ChapterSpan[];
}

/**
 * Everything the preview showed that the commit must find unchanged: who
 * holds which pack, what is still in flight, and what each text really holds.
 * Bound into the review version, so a buyer, an order or an edit that lands
 * between the preview and the commit makes the preview stale.
 */
export function repackVersionFacts(facts: RepackFacts): unknown {
  const sorted = (ids: number[]) => Array.from(new Set(ids)).sort((a, b) => a - b);
  return {
    v: 1,
    old: facts.oldPacks.map((pack) => [
      pack.episodeId, pack.kind, pack.label, pack.isFree, pack.price, pack.registeredSpan,
      pack.reading?.ok ? pack.reading.span : null, pack.contentSha256,
    ]),
    owners: Object.keys(facts.owners).map(Number).sort((a, b) => a - b).map((episodeId) => {
      const owners = facts.owners[episodeId];
      return [episodeId, sorted(owners.order), sorted(owners.wallet), sorted(owners.gift), sorted(owners.derived)];
    }),
    existingGrants: facts.existingGrants.map(([userId, targetEpisodeId]) => [userId, targetEpisodeId]).sort((a, b) => a[0] - b[0] || a[1] - b[1]),
    merged: sorted(facts.mergedEpisodeIds),
    unsafeMappings: sorted(facts.unsafeMappingEpisodeIds),
    editorial: sorted(facts.editorialEpisodeIds),
    commerce: [facts.pendingOrders, facts.pendingUpgrades, facts.cartLines],
    counts: [facts.parseErrorCount, facts.batchErrorCount, facts.invalidRowCount],
    previouslyAvailable: facts.previouslyAvailable,
  };
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

export interface RepackRetirement {
  episodeId: number;
  label: string;
  span: ChapterSpan;
  isFree: boolean;
  originalPrice: string;
  contentSha256: string;
}

export interface RepackTarget {
  row: number;
  label: string;
  span: ChapterSpan;
  isFree: boolean;
  contentSha256: string;
  /** Set when the row updates a package already in the catalog. */
  targetEpisodeId: number | null;
}

export interface RepackGrant {
  userId: number;
  /** The ZIP row of the new package; resolved to its episode id after the pack is written. */
  row: number;
}

export interface RepackPlan {
  /** Every reason the realignment must not run. Empty means it may. */
  issues: string[];
  warnings: string[];
  /** Packages this commit takes off sale. */
  oldCount: number;
  /** Valid new packages of the ZIP. */
  newCount: number;
  /** Distinct readers whose rights were evaluated: everyone holding a package that is off sale or going off sale. */
  affectedBuyers: number;
  /** Transfer rights this commit will write. */
  transfers: number;
  retire: RepackRetirement[];
  targets: RepackTarget[];
  grants: RepackGrant[];
  /** ZIP rows whose package holds chapters the novel did not offer before - the only ones the wishlist digest is released for. */
  digestRows: number[];
}

function holders(owners: RepackOwners | undefined): number[] {
  if (!owners) return [];
  return Array.from(new Set([...owners.order, ...owners.wallet, ...owners.gift, ...owners.derived])).sort((a, b) => a - b);
}

/**
 * Everything the administrator is told and everything the commit will write,
 * decided from the facts. Fail closed: a fact that cannot be proven - a text
 * that does not read, a label that disagrees with its text, a chapter nobody
 * would offer afterwards - is an issue, never a guess. Existing buyers are
 * never a reason to refuse: only what is still in flight (orders, upgrades,
 * merges) and what cannot be proven.
 */
export function evaluateRepack(facts: RepackFacts): RepackPlan {
  const issues: string[] = [];
  const warnings: string[] = [];
  const issue = (message: string) => {
    if (!issues.includes(message)) issues.push(message);
  };
  const warn = (message: string) => {
    if (!warnings.includes(message)) warnings.push(message);
  };

  if (facts.parseErrorCount > 0) {
    issue(`Repack ต้องใช้ ZIP ที่ทุกแถวอ่านได้ - พบ ${facts.parseErrorCount} แถวที่อ่านไม่ได้ (เช่น ไม่มีไฟล์เนื้อหาใน ZIP) กรุณาแก้ไขหรือนำแถวเหล่านั้นออกก่อน`);
  }
  if (facts.batchErrorCount > 0) {
    issue(`พบช่วงบทซ้ำใน ZIP ของนิยายนี้ ${facts.batchErrorCount} แถว - Repack ต้องใช้ ZIP ที่ไม่มีแถวซ้ำ`);
  }
  if (facts.invalidRowCount > 0) {
    issue(`มี ${facts.invalidRowCount} แถวของนิยายนี้ที่ยังไม่ถูกต้อง (ดูสถานะของแต่ละแถว) - Repack ต้องใช้ ZIP ที่ทุกแถวถูกต้องก่อน`);
  }

  // The new packages: each proven on its own text, then together.
  const newPacks: RepackTarget[] = [];
  for (const pack of facts.newPacks) {
    const reading = readNewPack({ row: pack.row, episodeNumber: pack.label, content: pack.content });
    if (!reading.ok) {
      issue(reading.message);
      continue;
    }
    if (!pack.isPublished) {
      issue(`แถว ${pack.row} ("${pack.label}"): แพ็กใหม่ต้องเผยแพร่ - แถวนี้ตั้งเป็นร่าง (ยังไม่เผยแพร่) ผู้อ่านจะเปิดอ่านไม่ได้`);
      continue;
    }
    if (Number(pack.price) >= 9999) {
      issue(`แถว ${pack.row} ("${pack.label}"): ราคา ${pack.price} เป็นราคาสำหรับแพ็กที่เก็บไว้ให้ผู้ซื้อเดิม - แพ็กใหม่ต้องใช้ราคาปกติ หรือใช้ราคา 0 สำหรับแพ็กฟรี`);
      continue;
    }
    newPacks.push({ row: pack.row, label: pack.label, span: reading.span, isFree: pack.isFree, targetEpisodeId: pack.targetEpisodeId, contentSha256: sha256Text(pack.content) });
  }
  for (let i = 0; i < newPacks.length; i++) {
    for (let j = i + 1; j < newPacks.length; j++) {
      if (overlaps(newPacks[i].span, newPacks[j].span) || labelsOverlap(newPacks[i].label, newPacks[j].label)) {
        issue(`ช่วงบทของแพ็กใหม่ทับกัน: "${newPacks[i].label}" (แถว ${newPacks[i].row}) กับ "${newPacks[j].label}" (แถว ${newPacks[j].row}) - แพ็กใหม่แต่ละใบต้องมีช่วงบทไม่ซ้ำกัน`);
      }
    }
  }
  if (facts.newPacks.length === 0) {
    issue("ไม่มีแถวของนิยายนี้ใน ZIP ที่ใช้ได้ - Repack ต้องมีแถวแพ็กใหม่ของนิยายนี้อย่างน้อย 1 แถว");
  }
  const newAll = mergeSpans(newPacks.map((pack) => pack.span));
  if (newAll.length) {
    const gaps = uncovered(newAll, [[1, newAll[newAll.length - 1][1]]]);
    if (gaps.length) issue(`แพ็กใน ZIP ขาดบทที่ ${formatChapters(gaps)} กรุณาใส่ให้ครบทั้งเรื่อง`);
  }
  const newFree = mergeSpans(newPacks.filter((pack) => pack.isFree).map((pack) => pack.span));

  // The old packages: what each really holds, and whether it may be judged.
  const retire: RepackRetirement[] = [];
  /** A right a reader may already hold: the span of every package that is off sale or going off sale. */
  const sourceSpans = new Map<number, ChapterSpan>();
  const sourceLabels: Array<{ label: string; span: ChapterSpan }> = [];
  const oldFree: ChapterSpan[] = [];
  const active: Array<{id: number; span: ChapterSpan}> = [];
  for (const pack of facts.oldPacks) {
    const name = `#${pack.episodeId} ("${pack.label}")`;
    if (pack.kind === "retired_earlier") {
      if (!pack.registeredSpan) continue;
      sourceSpans.set(pack.episodeId, pack.registeredSpan);
      sourceLabels.push({ label: pack.label, span: pack.registeredSpan });
      if (pack.isFree) oldFree.push(pack.registeredSpan);
      continue;
    }
    const bounds = labelBounds(pack.label);
    const reading = pack.reading ?? NO_TEXT;

    // A package the catalog already keeps for previous buyers is never
    // touched here. It lends its buyers a right only when its own text
    // proves what it holds; otherwise it is left out and said so.
    if (pack.kind === "legacy_archive") {
      if (!reading.ok || !sameSpan(bounds, reading.span)) {
        warn(`แพ็กเก็บสิทธิ์ ${name} อ่านหัวบทไม่ได้ หรือเลขตอนไม่ตรงกับเนื้อหา - ไม่ได้ถูกแตะ ผู้ซื้อยังอ่านแพ็กเดิมได้ตามปกติ แต่จะไม่ได้สิทธิ์แพ็กใหม่จากการจัดช่วงครั้งนี้`);
        continue;
      }
      sourceSpans.set(pack.episodeId, reading.span);
      sourceLabels.push({ label: pack.label, span: reading.span });
      continue;
    }

    if (!reading.ok && !reading.noText) {
      issue(`แพ็กเดิม ${name} อ่านหัวบทไม่ได้ (${reading.message}) จึงพิสูจน์ไม่ได้ว่าแพ็กใหม่มีบทครบ - กรุณาแก้ไขเนื้อหาของแพ็กเดิมก่อน`);
      continue;
    }
    // A label that disagrees with the text was edited beforehand: the package
    // cannot be told from the new-boundary package its label claims it is.
    if (reading.ok && !sameSpan(bounds, reading.span)) {
      issue(`แพ็กเดิม ${name} ไม่ตรงกับหัวบทจริงในเนื้อหา (พบบทที่ ${rangeText(reading.span)}) - เลขตอนถูกแก้ไว้ก่อนแล้ว จึงระบุไม่ได้ว่าเป็นแพ็กเดิมหรือแพ็กใหม่ กรุณาให้เลขตอนตรงกับเนื้อหาก่อน`);
      continue;
    }
    if (bounds && [bounds.start, bounds.end].every(n => Number.isInteger(n) && n <= 2147483647)) {
      const span = spanOf(bounds);
      active.push({id: pack.episodeId, span});
      if (pack.kind === "target") {
        const target = newPacks.find(row => row.targetEpisodeId === pack.episodeId);
        if (!target || !sameSpan(bounds, target.span)) issue(`ช่วงบทที่ใช้ ID เดิมของแพ็ก ${name} ต้องตรงกัน`);
        if (pack.isFree && !target?.isFree) issue(`แพ็กเดิม ${name} เคยอ่านฟรี ต้องคงสิทธิ์อ่านฟรีไว้`);
        continue;
      }
    } else {
      issue(`ช่วงบทของแพ็กเดิม ${name} ไม่ถูกต้อง`);
      continue;
    }

    // retire - from here on the package is proven to hold what its label says.
    let span: ChapterSpan;
    if (reading.ok) span = reading.span;
    else if (bounds) {
      span = spanOf(bounds);
      warn(`แพ็กเดิม ${name} ไม่มีเนื้อหาบนเว็บ (ไฟล์เดิม) - ใช้ช่วงเลขตอน ${rangeText(span)} แทนหัวบทจริง ผู้ซื้อยังเปิดไฟล์เดิมได้ตามปกติ`);
    } else {
      issue(`แพ็กเดิม ${name} ไม่มีเนื้อหาบนเว็บและเลขตอนไม่ใช่ช่วงบท จึงระบุช่วงบทไม่ได้`);
      continue;
    }
    sourceSpans.set(pack.episodeId, span);
    sourceLabels.push({ label: pack.label, span });
    if (pack.isFree) oldFree.push(span);
    retire.push({ episodeId: pack.episodeId, label: pack.label, span, isFree: pack.isFree, originalPrice: pack.price, contentSha256: pack.contentSha256 ?? "" });
  }

  // Coverage: no chapter a reader has today may be in no package tomorrow.
  active.sort((a, b) => a.span[0] - b.span[0]);
  for (let i = 1; i < active.length; i++) {
    const left = active[i - 1], right = active[i];
    if (overlaps(left.span, right.span)) {
      issue(`แพ็กเดิม #${left.id} และ #${right.id} มีช่วงบททับกัน กรุณาตรวจสอบสิทธิ์เดิมก่อนจัดช่วงใหม่`);
    }
  }
  const lost = uncovered(newAll, mergeSpans(Array.from(sourceSpans.values())));
  if (lost.length > 0) {
    const holdersOfLost = Array.from(new Set(sourceLabels.filter((source) => uncovered(newAll, [source.span]).length > 0).map((source) => source.label)));
    issue(
      `แพ็กใหม่ไม่ครอบคลุมบทที่ ${formatChapters(lost)} ของแพ็กเดิม (${holdersOfLost.join(", ")}) - ` +
        "บทเหล่านี้จะไม่มีแพ็กไหนขายหลังจัดช่วงใหม่ กรุณาแก้ไขช่วงบทใน ZIP ให้ครบทุกบทของแพ็กเดิม"
    );
  }
  const freeLost = uncovered(newFree, mergeSpans(oldFree));
  if (freeLost.length > 0) {
    const wasFree = Array.from(new Set(sourceLabels.filter((source) => uncovered(newFree, [source.span]).length > 0).map((source) => source.label)));
    issue(
      `บทที่ ${formatChapters(freeLost)} เคยอ่านได้ฟรีในแพ็กเดิม (${wasFree.join(", ")}) แต่ในแพ็กใหม่อยู่ในแพ็กที่ต้องซื้อ - ` +
        "สิทธิ์อ่านฟรีจะหายไป กรุณาตั้งแพ็กใหม่ที่ครอบคลุมบทเหล่านี้เป็นแพ็กฟรี"
    );
  }

  // Merges and mappings on a package the realignment takes off sale or hands
  // to transferred readers; editorial work still naming one it would freeze.
  const labelOf = (episodeId: number) =>
    facts.oldPacks.find((pack) => pack.episodeId === episodeId)?.label ?? newPacks.find((pack) => pack.targetEpisodeId === episodeId)?.label ?? null;
  const involved = new Set([...facts.oldPacks.map((pack) => pack.episodeId), ...newPacks.flatMap((pack) => (pack.targetEpisodeId === null ? [] : [pack.targetEpisodeId]))]);
  const named = (episodeId: number) => `แพ็ก #${episodeId}${labelOf(episodeId) === null ? "" : ` ("${labelOf(episodeId)}")`}`;
  for (const episodeId of facts.mergedEpisodeIds) {
    if (involved.has(episodeId)) issue(`${named(episodeId)} อยู่ในการรวมแพ็กที่ยังมีผลอยู่ - ต้องยกเลิกการรวมนั้นก่อน จึงจัดช่วงบทใหม่ได้`);
  }
  for (const episodeId of facts.unsafeMappingEpisodeIds) {
    if (involved.has(episodeId)) issue(`${named(episodeId)} มีการผูกบทที่ไม่สมบูรณ์ (บทที่แยกไว้หายไปหรืออยู่ผิดเรื่อง หรือแพ็กนี้ถูกผูกเป็นบท) - ผู้ซื้ออาจสูญเสียสิทธิ์อ่านบทที่แยกไว้`);
  }
  for (const episodeId of facts.editorialEpisodeIds) {
    if (retire.some((pack) => pack.episodeId === episodeId)) issue(`${named(episodeId)} ยังถูกอ้างถึงโดย Writer Studio - แพ็กที่ปิดจำหน่ายแล้วแก้ไขไม่ได้ กรุณาปิดรายการนั้นก่อน`);
  }
  if (facts.pendingOrders > 0) {
    issue(`มีคำสั่งซื้อของแพ็กที่เกี่ยวข้อง ${facts.pendingOrders} รายการยังรอชำระหรือรอตรวจสอบ - ต้องอนุมัติหรือยกเลิกให้เสร็จก่อน`);
  }
  if (facts.pendingUpgrades > 0) {
    issue(`มีรายการอัปเกรดแพ็กที่อ้างถึงแพ็กที่เกี่ยวข้อง ${facts.pendingUpgrades} รายการและยังไม่เสร็จ - ต้องให้รายการนั้นปิดหรือหมดอายุก่อน`);
  }
  if (facts.cartLines > 0) {
    warn(`มีสินค้าในตะกร้า ${facts.cartLines} รายการที่อ้างถึงแพ็กเดิม - ตะกร้าเหล่านั้นจะชำระเงินไม่ได้ ส่วนผู้ซื้อเดิมยังอ่านแพ็กเดิมได้ตามปกติ`);
  }
  if (retire.length === 0) {
    issue("ไม่พบแพ็กเดิมที่ทับช่วงบทใหม่ - ไม่มีแพ็กให้ปิดจำหน่าย (ถ้าต้องการนำเข้าตามปกติ ให้เอานิยายนี้ออกจากรายการ Repack)");
  }

  // Transfers. A reader's right is the union of what the reader holds; a new
  // package is granted when that union plus the free chapters covers all of it.
  const grantedBefore = new Set(facts.existingGrants.map(([userId, targetEpisodeId]) => `${userId}:${targetEpisodeId}`));
  const rights = new Map<number, ChapterSpan[]>();
  const candidates = new Set<number>();
  const addRight = (userId: number, span: ChapterSpan) => rights.set(userId, [...(rights.get(userId) ?? []), span]);
  for (const [episodeId, span] of Array.from(sourceSpans)) {
    for (const userId of holders(facts.owners[episodeId])) {
      candidates.add(userId);
      addRight(userId, span);
    }
  }
  // A new package already in the catalog: whoever owns it holds its NEW chapters.
  for (const pack of newPacks) {
    if (pack.targetEpisodeId === null) continue;
    for (const userId of holders(facts.owners[pack.targetEpisodeId])) addRight(userId, pack.span);
  }
  const grants: RepackGrant[] = [];
  const partial = new Map<number, number[]>();
  for (const userId of Array.from(candidates).sort((a, b) => a - b)) {
    const own = mergeSpans(rights.get(userId) ?? []);
    const entitled = mergeSpans([...own, ...newFree]);
    for (const pack of newPacks) {
      if (pack.targetEpisodeId !== null) {
        // Already owned outright, or transferred by an earlier realignment.
        if (holders(facts.owners[pack.targetEpisodeId]).includes(userId)) continue;
        if (grantedBefore.has(`${userId}:${pack.targetEpisodeId}`)) continue;
      }
      // A free offer does not confer a permanent paid entitlement.
      if (pack.isFree) continue;
      if (covers(entitled, pack.span)) grants.push({ userId, row: pack.row });
      else if (!pack.isFree && own.some((span) => overlaps(span, pack.span))) partial.set(pack.row, [...(partial.get(pack.row) ?? []), userId]);
    }
  }
  for (const pack of newPacks) {
    const readers = partial.get(pack.row);
    if (readers && readers.length > 0) {
      warn(
        `ผู้ซื้อเดิม ${readers.length} คนถือสิทธิ์เพียงบางส่วนของแพ็กใหม่ "${pack.label}" - ผู้ซื้อเหล่านี้ยังอ่านแพ็กเดิมของตนได้ตามปกติ ` +
          "แต่จะไม่ได้สิทธิ์แพ็กใหม่นี้โดยอัตโนมัติ (มอบให้เฉพาะเมื่อสิทธิ์เดิมครอบคลุมแพ็กใหม่ทั้งใบ)"
      );
    }
  }
  if (retire.length > 0) {
    warn(
      `แพ็กเดิม ${retire.length} ใบจะปิดจำหน่าย (ตั้งเป็นราคาสำหรับผู้ซื้อเดิมตามธรรมเนียมของระบบ ราคาเดิมเก็บไว้ในบันทึกการจัดช่วง) - ` +
        "ผู้ซื้อเดิมยังเปิดอ่านได้เหมือนเดิม ผู้ซื้อใหม่จะซื้อไม่ได้"
    );
  }

  // Only a package holding chapters the novel never offered is news.
  const offeredBefore = mergeSpans([...Array.from(sourceSpans.values()), ...facts.previouslyAvailable]);
  const digestRows = newPacks.filter((pack) => uncovered(offeredBefore, [pack.span]).length > 0).map((pack) => pack.row);
  const added = uncovered(offeredBefore, newPacks.filter((pack) => digestRows.includes(pack.row)).map((pack) => pack.span));
  if (added.length > 0) {
    warn(`แพ็กใหม่มีบทที่ไม่เคยมีในนิยายนี้ (บทที่ ${formatChapters(added)}) - ระบบจะแจ้งเตือนผู้ที่บันทึกนิยายไว้สำหรับบทใหม่เหล่านี้ตามปกติ`);
  }

  return {
    issues,
    warnings,
    oldCount: retire.length,
    newCount: newPacks.length,
    affectedBuyers: candidates.size,
    transfers: grants.length,
    retire,
    targets: newPacks,
    grants,
    digestRows,
  };
}

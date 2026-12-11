import { and, asc, eq, gt, gte, lt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { packageScanDateBounds } from "../../shared/packageSplitScanDates";
import { getDb, lockUserRowForUpdate } from "../db";
import { CatalogAccessError, withCatalogEpisodeWrite } from "../authz/catalogAccess";
import {
  adminGiftEntitlements,
  episodePurchases,
  episodes,
  novels,
  packageChapterMappings,
  purchases,
} from "../../drizzle/schema";
import { normalizeEpisodeRange, resolveSaleMode } from "./readerService";
import {
  type SplitChapter,
  type SplitIssue,
  type SplitPlan,
  parseSplitRange,
  sha256Hex,
  splitPackageContent,
} from "./packageChapterSplit.domain";

/**
 * Legacy package -> chapter backfill (scan / preview / apply).
 *
 * Invariants:
 *  - The package row itself is NEVER modified or deleted: same id, content,
 *    price, fileUrl, saleMode - every existing purchase/gift/order keeps
 *    reading it exactly as before.
 *  - Chapters are ADDITIVE rows. An existing chapter row whose content AND
 *    price/free flag equal the plan is kept (idempotent re-run) and shown
 *    with its STORED price; any difference is a conflict that blocks the
 *    apply - it is never overwritten (buyers' rows are never repriced).
 *  - apply recomputes the plan inside one transaction (package row locked
 *    FOR UPDATE) and refuses with STALE_PLAN unless it equals the previewed
 *    planHash. The hash binds the package identity, its source content and
 *    price, the pricing options, publish, and the id/state/price of every
 *    related existing chapter.
 *  - IPE-139-R04: the admin Apply paths run on the existing Catalog Write
 *    Safety transaction (withAdminPackageSplitWrite below): the actor's
 *    CURRENT admin role is decided on the locked users row inside the same
 *    transaction as the writes - never on the session's role claim.
 *  - No notification is produced: chapters are inserted directly, never via
 *    the admin create-episode route that wires the publication producer.
 */

export type DbHandle = any;

import { SPLIT_MAPPING_DERIVATION } from "../../shared/packageSplitMapping";
export { SPLIT_MAPPING_DERIVATION } from "../../shared/packageSplitMapping";
const PRICE_RE = /^\d{1,8}(\.\d{1,2})?$/;

export type PackageSplitErrorCode =
  | "DATABASE_UNAVAILABLE"
  | "PACKAGE_NOT_FOUND"
  | "NOT_A_PACKAGE"
  | "INVALID_PRICING"
  | "PUBLISH_COUNT_MISMATCH"
  | "ACTOR_NOT_ADMIN"
  | "PUBLISH_NOT_ADMIN"
  | "PUBLISH_STALE_PLAN"
  | "PUBLISH_MAPPING_INTEGRITY"
  | "PLAN_NOT_APPLICABLE"
  | "STALE_PLAN";

export class PackageSplitError extends Error {
  readonly code: PackageSplitErrorCode;
  readonly issues: PreviewIssue[];
  /** IPE-139-R02: machine-readable detail lines (e.g. mapping integrity violations). */
  readonly detail: string[];
  constructor(code: PackageSplitErrorCode, issues: PreviewIssue[] = [], detail: string[] = []) {
    super(code);
    this.name = "PackageSplitError";
    this.code = code;
    this.issues = issues;
    this.detail = detail;
  }
}

export type PreviewIssueCode =
  | SplitIssue["code"]
  | "OVERLAPPING_PACKAGE"
  | "EXISTING_CHAPTER_CONFLICT"
  | "EXISTING_CHAPTER_PRICE_CONFLICT"
  | "EXISTING_NOT_CHAPTER"
  | "AMBIGUOUS_EXISTING_CHAPTER"
  | "INVALID_PRICE";

export interface PreviewIssue {
  code: PreviewIssueCode;
  message: string;
  chapterNumber?: number;
  lineNumber?: number;
}

export interface SplitPricingInput {
  /** Default price for every chapter ("0" = free). */
  chapterPrice: string;
  /** Optional per-chapter price overrides keyed by chapter number. */
  overrides?: Record<string, string>;
}

export type SplitRowAction = "create" | "keep" | "conflict";

export interface SplitPreviewRow {
  chapterNumber: number;
  title: string;
  action: SplitRowAction;
  existingEpisodeId: number | null;
  existingHasBuyers: boolean;
  /** Stored state of the existing chapter row (null for create). */
  existingPrice: string | null;
  existingIsFree: boolean | null;
  existingIsPublished: boolean | null;
  /** create: the price that WILL be written. keep: the STORED price (unchanged). conflict: the requested price. */
  price: string;
  isFree: boolean;
  partCount: number;
  bodyCharCount: number;
  sourceStart: number;
  sourceEnd: number;
  contentSha256: string;
}

export interface SplitPreview {
  packageEpisodeId: number;
  novelId: number;
  episodeNumber: string;
  packageTitle: string;
  packagePrice: string;
  publish: boolean;
  split: Pick<SplitPlan, "ok" | "range" | "planHash" | "sourceSha256" | "sourceLength"> & {
    preambleKind: SplitPlan["preamble"]["kind"];
    chapterCount: number;
  };
  rows: SplitPreviewRow[];
  issues: PreviewIssue[];
  warnings: string[];
  counts: { create: number; keep: number; conflict: number };
  applicable: boolean;
  /** Binds preview to apply. Null unless applicable. */
  planHash: string | null;
}

export interface SplitApplyResult {
  packageEpisodeId: number;
  createdEpisodeIds: number[];
  keptEpisodeIds: number[];
  mappingsInserted: number;
  planHash: string;
}

export type ScanStatus = "no_content" | "source_required" | "needs_attention" | "conflict" | "splittable" | "already_split";

export interface ScanRow {
  packageEpisodeId: number;
  novelId: number;
  episodeNumber: string;
  title: string;
  novelTitle: string;
  createdAt: Date;
  updatedAt: Date;
  status: ScanStatus;
  chapterCount: number;
  createCount: number;
  keepCount: number;
  conflictCount: number;
  issueCodes: string[];
}

export async function requireHandle(tx?: DbHandle): Promise<DbHandle> {
  if (tx) return tx;
  const db = await getDb();
  if (!db) throw new PackageSplitError("DATABASE_UNAVAILABLE");
  return db;
}

function priceToCents(value: string): number {
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) * 100 + Number((fraction + "00").slice(0, 2));
}

function formatCents(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

function normalizePrice(value: string): string {
  return formatCents(priceToCents(value));
}

function rangesOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start <= b.end && b.start <= a.end;
}

export async function loadPackage(handle: DbHandle, packageEpisodeId: number, lock: boolean) {
  const query = handle.select().from(episodes).where(eq(episodes.id, packageEpisodeId)).limit(1);
  const [row] = lock ? await query.for("update") : await query;
  if (!row) throw new PackageSplitError("PACKAGE_NOT_FOUND");
  if (resolveSaleMode(row) !== "package") throw new PackageSplitError("NOT_A_PACKAGE");
  return row;
}

async function episodesWithBuyers(handle: DbHandle, episodeIds: number[]): Promise<Set<number>> {
  const out = new Set<number>();
  if (episodeIds.length === 0) return out;
  const sources: Array<[any, any]> = [
    [episodePurchases, episodePurchases.episodeId],
    [purchases, purchases.episodeId],
    [adminGiftEntitlements, adminGiftEntitlements.episodeId],
  ];
  for (const [table, column] of sources) {
    const rows: Array<{ episodeId: number }> = await handle
      .select({ episodeId: column })
      .from(table)
      .where(inArray(column, episodeIds));
    rows.forEach((r) => out.add(r.episodeId));
  }
  return out;
}

interface ChapterClassification {
  chapter: SplitChapter;
  action: SplitRowAction;
  existingEpisodeId: number | null;
  existingHasBuyers: boolean;
  existing: { price: string; isFree: boolean; isPublished: boolean } | null;
}

/**
 * Classify the split against the novel's existing episodes. `prices` (the
 * requested price per chapter) is optional: scan classifies on content only;
 * preview/apply also require an existing chapter's stored price/free flag to
 * match, otherwise it is a conflict (never repriced automatically).
 */
type EpisodeClassificationMeta = {
  id: number;
  episodeNumber: string;
  saleMode: string | null;
  fileUrl: string | null;
};

type EpisodeClassificationIndex = {
  novelId: number;
  /**
   * Existing episodes grouped by normalizeEpisodeRange key. COMPLETE for
   * every key in `loadedKeys`; may also hold partial buckets over-fetched
   * for other keys (harmless - completeness is tracked per key and any
   * later use of such a key re-queries and merges by id).
   */
  byNumber: Map<string, EpisodeClassificationMeta[]>;
  /** EVERY package-mode episode of the novel with a parseable range. */
  rangePackages: Array<{ id: number; episodeNumber: string; range: { start: number; end: number } }>;
  /** Episode-number keys whose byNumber bucket is complete for the novel. */
  loadedKeys: Set<string>;
};

/**
 * SQL REGEXP matching every raw episodeNumber string whose numeric token
 * has FEWER THAN 16 significant digits and could canonicalize to the
 * canonical numeric token `token` ("5", "5.5"): the same digits as a
 * standalone numeric token, optionally zero-padded, optionally with an
 * all-zero fraction ("05", "5.0") - exactly what normalizeEpisodeRange's
 * `\d+(?:\.\d+)?` tokenizer plus Number() canonicalization can turn into
 * the token. Deliberately a SUPERSET ("15" is rejected; "1.5" is fetched
 * and refined away in JS) because SQL cannot run the real normalizer:
 * false positives are harmless, a false negative would silently miss a
 * conflict. Plain ASCII digit classes and simple groups only, so the same
 * string is a valid JS RegExp (unit-tested) and a valid MySQL 8 REGEXP.
 * Exhaustiveness bound: IEEE-754 doubles round-trip up to 15 significant
 * digits, so tokens shorter than that canonicalize to their own digits -
 * tokens with 16+ digits can ROUND to a different digit string and are
 * covered by EPISODE_NUMBER_LONG_TOKEN_SQL_PATTERN instead.
 * Returns null for canonical exponential forms ("1e+21", "1e-7") no raw
 * digit string can supersede safely - callers fall back to the novel-wide
 * read rather than risk a missed conflict.
 */
export function episodeNumberTokenSqlPattern(token: string): string | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(token);
  if (!match) return null;
  const [, int, frac] = match;
  const head = `(^|[^0-9])0*${int}`;
  return frac === undefined ? `${head}(\\.0+)?([^0-9]|$)` : `${head}\\.${frac}0*([^0-9]|$)`;
}

/**
 * The rounding net (IPE-R4R3R2): matches every numeric token whose
 * integer or fractional digit runs TOGETHER total 16+ digits, regardless
 * of the key. IEEE-754 doubles round-trip only up to 15 significant
 * digits, so a longer token can canonicalize to a DIFFERENT digit string
 * than its own ("0.99999999999999999" -> Number 1 -> key "1";
 * "0.50000000000000001" -> "0.5"; "123456789012345.6" -> "123456789012345.59")
 * - no exact-digit pattern can enumerate those forms, so every such row of
 * the novel is fetched unconditionally and refined in JS. The enumeration
 * covers each integer-part length 1..15 with the complementary minimum
 * fraction length, plus the long-integer-part arm; runs are >= significant
 * digits, so run-total >= 16 implies possible rounding. Key-independent:
 * hoisted to at most ONE copy per keyset query via
 * episodeNumberKeysetSqlCondition (IPE-R4R3R6) - previously it shipped
 * once per key.
 */
export const EPISODE_NUMBER_LONG_TOKEN_SQL_PATTERN = [
  "(^|[^0-9])[0-9]{16,}(\\.[0-9]+)?([^0-9]|$)",
  ...Array.from({ length: 15 }, (_, i) => `(^|[^0-9])[0-9]{${i + 1}}\\.[0-9]{${15 - i},}([^0-9]|$)`),
].join("|");

interface EpisodeNumberExactSqlCondition {
  condition: any;
  /** True when EVERY endpoint produced an exact-digit pattern (no digit-free arm). */
  numeric: boolean;
}

/**
 * The exact-digit arm of the bounded-inventory candidate condition for one
 * key, WITHOUT the rounding net: the exact-digit patterns of every
 * endpoint (a range key "51 - 100" requires BOTH tokens, ANDed - their
 * relative order cannot be expressed in SQL and is refined in JS).
 * Returns null when no safe bounded superset exists for the key
 * (exponential-form canonical values) - callers fall back to the
 * novel-wide read, which keeps conflict detection complete.
 * (IPE-R4R3R6: split out of episodeNumberKeySqlCondition so the rounding
 * net can be hoisted to once per keyset query.)
 */
function episodeNumberExactSqlCondition(key: string): EpisodeNumberExactSqlCondition | null {
  const parts = key.includes(" - ") ? key.split(" - ") : [key];
  const exactConditions: any[] = [];
  let allNumeric = true;
  for (const part of parts) {
    const token = episodeNumberTokenSqlPattern(part);
    if (token) {
      exactConditions.push(sql`${episodes.episodeNumber} REGEXP ${token}`);
    } else if (/\d/.test(part)) {
      return null; // exponential-form numeric value - unboundable safely
    } else {
      // Digit-free key or endpoint ("" or a bare label): candidates are
      // exactly the digit-free episodeNumber strings; rounding cannot
      // produce digits from nowhere, so no net arm is needed.
      allNumeric = false;
      exactConditions.push(sql`${episodes.episodeNumber} NOT REGEXP ${"[0-9]"}`);
    }
  }
  const condition = exactConditions.length === 1 ? exactConditions[0] : and(...exactConditions);
  return { condition, numeric: allNumeric };
}

/**
 * Single-key candidate condition: exact-digit arm OR the rounding net for
 * 16+-digit tokens (the net appears once by definition here). Returns null
 * when no safe bounded superset exists for the key (exponential-form
 * canonical values) - callers fall back to the novel-wide read, which
 * keeps conflict detection complete.
 */
function episodeNumberKeySqlCondition(key: string): any | null {
  const exact = episodeNumberExactSqlCondition(key);
  if (!exact) return null;
  if (!exact.numeric) return exact.condition;
  return or(exact.condition, sql`${episodes.episodeNumber} REGEXP ${EPISODE_NUMBER_LONG_TOKEN_SQL_PATTERN}`)!;
}

/**
 * Keyset candidate condition for ensureEpisodeClassificationKeys with the
 * rounding net HOISTED (IPE-R4R3R6): the per-key composition
 * (E1 OR NET) OR ... OR (EN OR NET) is logically identical to
 * NET OR E1 OR ... OR EN - pure OR associativity/commutativity, same
 * pattern on the same column, so the result set (and therefore conflict
 * detection) cannot change - but the 653-char net previously shipped as N
 * bound parameters for N keys. Hoisted: at most ONE copy per query.
 * The net is added iff at least one key is fully numeric; a pure
 * digit-free keyset keeps its digit-free-only arms (no net), and ANY key
 * without a safe superset (exponential-form canonical value) still falls
 * back to the novel-wide read via fallbackToNovelWide. Exported for the
 * shape/equivalence regression tests.
 */
export function episodeNumberKeysetSqlCondition(
  keys: Iterable<string>
): { condition: any; fallbackToNovelWide: boolean } {
  const conditions: any[] = [];
  let anyNumeric = false;
  for (const key of Array.from(keys)) {
    const exact = episodeNumberExactSqlCondition(key);
    if (!exact) {
      return { condition: null, fallbackToNovelWide: true };
    }
    conditions.push(exact.condition);
    anyNumeric = anyNumeric || exact.numeric;
  }
  const arms = anyNumeric
    ? [sql`${episodes.episodeNumber} REGEXP ${EPISODE_NUMBER_LONG_TOKEN_SQL_PATTERN}`, ...conditions]
    : conditions;
  return { condition: or(...arms)!, fallbackToNovelWide: false };
}

/**
 * Character class EQUAL-OR-WIDER than ECMAScript \s, expressible in JS
 * RegExp, MySQL 8 ICU REGEXP and MariaDB PCRE2 REGEXP. The legacy-range
 * predicate below must never REJECT a string resolveSaleMode() accepts
 * (that would silently hide an overlapping legacy package), so it
 * enumerates the exact JS \s set (ECMA-262 WhiteSpace + LineTerminators)
 * instead of ICU's [[:space:]]: the two DIVERGE on U+FEFF (BOM/ZWNBSP),
 * which JS \s matches but Unicode White_Space does not - a "\uFEFF1 - 5"
 * episodeNumber is a legacy package to resolveSaleMode() and was
 * invisible to [[:space:]]. U+0085 is added as a margin (White_Space=yes
 * for ICU, no for JS \s) - the extra match is harmless over-fetch refined
 * in JS. Other Unicode spaces (NBSP, U+202F, U+3000, U+2000-200A,
 * line/paragraph separators) agree in both engines and are listed
 * explicitly anyway.
 *
 * IPE-138-R15 (MariaDB qualification): the class members above U+007F are
 * written as REAL characters (JS-unescaped \uXXXX literals), not as
 * backslash-u ESCAPE TEXT. Escape text "\u00a0" is ICU-only syntax that
 * MariaDB PCRE2 rejects with ER_REGEXP_ERROR 1139 ("PCRE2 does not
 * support ... \u"); a real U+00A0 character inside the class is one code
 * point in every engine (ICU, PCRE2 UTF mode under utf8mb4, JS RegExp),
 * so semantics are identical everywhere. \t \n \v \f \r stay as escape
 * text because all three engines accept those escapes natively.
 */
const LEGACY_RANGE_SQL_WHITESPACE =
  "[\\t\\n\\v\\f\\r \u00a0\u0085\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\uFEFF]";

/**
 * The legacy fallback arm of resolveSaleMode() (its
 * RANGE_EPISODE_NUMBER_PATTERN, spaced decimal endpoints) as SQL, for rows
 * where the saleMode column is somehow missing (episodes.saleMode is NOT
 * NULL enum('chapter','package'), so this arm is defensive - but it must
 * stay a TRUE superset of the JS regex while it exists). Exported for the
 * superset property tests.
 */
export const SALE_MODE_RANGE_SQL_PATTERN = `^${LEGACY_RANGE_SQL_WHITESPACE}*[0-9]+([.][0-9]+)?${LEGACY_RANGE_SQL_WHITESPACE}*-${LEGACY_RANGE_SQL_WHITESPACE}*[0-9]+([.][0-9]+)?${LEGACY_RANGE_SQL_WHITESPACE}*$`;

/**
 * Bounded novel inventory for classification. Two targeted reads replace
 * the old novel-wide fetch:
 *  1. every PACKAGE-mode row of the novel - inherently few (bundles, not
 *     chapters) and complete by necessity: OVERLAPPING_PACKAGE detection
 *     must see all of them, and
 *  2. only rows whose episodeNumber could normalize to one of
 *     `neededNumbers` (the split plan's chapter numbers), so duplicate or
 *     conflicting chapters are found wherever they sit in the novel -
 *     never via a positional LIMIT that could miss one.
 * Neither read loads content or price. Scans pass [] here and complete
 * keys lazily per plan via ensureEpisodeClassificationKeys on the shared
 * index; Preview/Apply call it with the plan's own numbers.
 */
async function loadEpisodeClassificationIndex(
  handle: DbHandle,
  novelId: number,
  neededNumbers: Iterable<number>
): Promise<EpisodeClassificationIndex> {
  const index: EpisodeClassificationIndex = {
    novelId,
    byNumber: new Map(),
    rangePackages: [],
    loadedKeys: new Set(),
  };
  // Explicit package saleMode is authoritative; the NULL arm carries the
  // legacy fileUrl / range-number fallbacks exactly like resolveSaleMode,
  // and "chapter" rows are excluded even with a legacy fileUrl.
  const packageRows: EpisodeClassificationMeta[] = await handle
    .select({
      id: episodes.id,
      episodeNumber: episodes.episodeNumber,
      saleMode: episodes.saleMode,
      fileUrl: episodes.fileUrl,
    })
    .from(episodes)
    .where(
      and(
        eq(episodes.novelId, novelId),
        or(
          eq(episodes.saleMode, "package"),
          and(
            isNull(episodes.saleMode),
            or(
              and(isNotNull(episodes.fileUrl), ne(episodes.fileUrl, "")),
              sql`${episodes.episodeNumber} REGEXP ${SALE_MODE_RANGE_SQL_PATTERN}`
            )
          )
        )
      )!
    );
  for (const row of packageRows) {
    if (resolveSaleMode(row) !== "package") continue;
    const range = parseSplitRange(row.episodeNumber);
    if (range) index.rangePackages.push({ id: row.id, episodeNumber: row.episodeNumber, range });
  }
  await ensureEpisodeClassificationKeys(handle, index, neededNumbers);
  return index;
}

/** Merge fetched candidate rows into the index, completing exactly `keys`. */
function absorbClassificationRows(
  index: EpisodeClassificationIndex,
  rows: EpisodeClassificationMeta[],
  keys: Set<string>
): void {
  for (const row of rows) {
    const key = normalizeEpisodeRange(row.episodeNumber);
    if (!keys.has(key)) continue; // superset over-fetch for another key
    const bucket = index.byNumber.get(key) ?? [];
    if (!bucket.some((e) => e.id === row.id)) bucket.push(row);
    index.byNumber.set(key, bucket);
  }
  keys.forEach((key) => index.loadedKeys.add(key));
}

/**
 * Complete the index's byNumber buckets for the given plan chapter
 * numbers, fetching only keys not already complete. Each completion is one
 * bounded query whose predicate is a safe superset refined to exact keys
 * in JS - a duplicate/conflict at the very end of a 10k-chapter novel is
 * detected exactly like one on row 1, without ever paging through the
 * inventory. Re-enters nothing: a scan page sharing one index per novel
 * pays only for NEW chapter numbers.
 */
async function ensureEpisodeClassificationKeys(
  handle: DbHandle,
  index: EpisodeClassificationIndex,
  numbers: Iterable<number>
): Promise<void> {
  const keys = new Set<string>();
  for (const number of Array.from(numbers)) {
    const key = String(number);
    if (!index.loadedKeys.has(key)) keys.add(key);
  }
  if (keys.size === 0) return;
  // IPE-R4R3R6: keyset-level composition with the rounding net hoisted to
  // at most ONE copy (see episodeNumberKeysetSqlCondition - logically
  // identical result set to the previous per-key composition).
  const keyset = episodeNumberKeysetSqlCondition(keys);
  if (keyset.fallbackToNovelWide) {
    // No safe SQL superset for this key set (exponential-form canonical
    // values such as "1e+21" or "1e-7" from absurd heading digits): fall
    // back to the novel-wide read for exactly this completion -
    // correctness over the bounded fast path, never a missed conflict.
    const rows: EpisodeClassificationMeta[] = await handle
      .select({
        id: episodes.id,
        episodeNumber: episodes.episodeNumber,
        saleMode: episodes.saleMode,
        fileUrl: episodes.fileUrl,
      })
      .from(episodes)
      .where(eq(episodes.novelId, index.novelId));
    absorbClassificationRows(index, rows, keys);
    return;
  }
  const rows: EpisodeClassificationMeta[] = await handle
    .select({
      id: episodes.id,
      episodeNumber: episodes.episodeNumber,
      saleMode: episodes.saleMode,
      fileUrl: episodes.fileUrl,
    })
    .from(episodes)
    .where(and(eq(episodes.novelId, index.novelId), keyset.condition));
  absorbClassificationRows(index, rows, keys);
}

async function classifySplit(
  handle: DbHandle,
  pkg: any,
  plan: SplitPlan,
  prices?: Map<number, string>,
  suppliedIndex?: EpisodeClassificationIndex
) {
  const issues: PreviewIssue[] = plan.issues.map((i) => ({ ...i }));
  let index = suppliedIndex;
  if (index) {
    // Complete only the buckets this plan needs; a shared scan index skips
    // numbers an earlier package in the same request already loaded.
    await ensureEpisodeClassificationKeys(handle, index, plan.chapters.map((c) => c.chapterNumber));
  } else {
    index = await loadEpisodeClassificationIndex(handle, pkg.novelId, plan.chapters.map((c) => c.chapterNumber));
  }

  // Another package covering any of these chapter numbers.
  if (plan.range) {
    for (const other of index.rangePackages) {
      if (other.id !== pkg.id && rangesOverlap(plan.range, other.range)) {
        issues.push({
          code: "OVERLAPPING_PACKAGE",
          message: `ช่วงแพ็กซ้อนกับแพ็ก "${other.episodeNumber}" (episodeId ${other.id})`,
        });
      }
    }
  }

  const matchedIds: number[] = [];
  const pending: Array<{ chapter: SplitChapter; existing: any | null }> = [];
  for (const chapter of plan.chapters) {
    const matches = (index.byNumber.get(String(chapter.chapterNumber)) ?? []).filter((e) => e.id !== pkg.id);
    if (matches.length > 1) {
      issues.push({
        code: "AMBIGUOUS_EXISTING_CHAPTER",
        message: `มีตอนเลข ${chapter.chapterNumber} อยู่แล้วมากกว่าหนึ่งแถว (episodeId ${matches.map((m) => m.id).join(", ")})`,
        chapterNumber: chapter.chapterNumber,
      });
      continue;
    }
    const existing = matches[0] ?? null;
    if (existing && resolveSaleMode(existing) !== "chapter") {
      issues.push({
        code: "EXISTING_NOT_CHAPTER",
        message: `ตอนเลข ${chapter.chapterNumber} ที่มีอยู่ (episodeId ${existing.id}) ไม่ใช่ตอนรายบท`,
        chapterNumber: chapter.chapterNumber,
      });
      continue;
    }
    if (existing) matchedIds.push(existing.id);
    pending.push({ chapter, existing });
  }

  // MEDIUMTEXT is fetched only for the exact chapter IDs being compared,
  // never for all episodes of the novel or for unrelated packages.
  const details: any[] = matchedIds.length > 0
    ? await handle
      .select({
        id: episodes.id,
        content: episodes.content,
        price: episodes.price,
        isFree: episodes.isFree,
        isPublished: episodes.isPublished,
      })
      .from(episodes)
      .where(inArray(episodes.id, matchedIds))
    : [];
  const detailById = new Map<number, any>(details.map((row) => [row.id, row]));
  const withBuyers = await episodesWithBuyers(handle, matchedIds);
  const classified: ChapterClassification[] = pending.map(({ chapter, existing: meta }) => {
    // If a chapter vanished between metadata/detail reads, treat it as
    // a conflict (never as absent or safe to overwrite/create).
    const existing = meta
      ? detailById.get(meta.id) ?? { id: meta.id, content: null, price: null, isFree: false, isPublished: false }
      : null;
    if (!existing) {
      return { chapter, action: "create", existingEpisodeId: null, existingHasBuyers: false, existing: null };
    }
    const stored = {
      price: normalizePrice(PRICE_RE.test(String(existing.price ?? "")) ? String(existing.price) : "0"),
      isFree: existing.isFree === true,
      isPublished: existing.isPublished === true,
    };
    const buyersNote = withBuyers.has(existing.id) ? " (มีผู้ซื้อแล้ว)" : "";
    // Byte-exact: an existing row is "the same chapter" only if it already
    // holds exactly the slice that would be written.
    const sameContent = String(existing.content ?? "") === chapter.content;
    if (!sameContent) {
      issues.push({
        code: "EXISTING_CHAPTER_CONFLICT",
        message: `ตอนเลข ${chapter.chapterNumber} ที่มีอยู่ (episodeId ${existing.id}) มีเนื้อหาต่างจากที่แบ่งได้ - จะไม่เขียนทับ${buyersNote}`,
        chapterNumber: chapter.chapterNumber,
      });
    }
    let samePrice = true;
    const requested = prices?.get(chapter.chapterNumber);
    if (sameContent && requested != null) {
      const requestedFree = priceToCents(requested) === 0;
      samePrice = requested === stored.price && requestedFree === stored.isFree;
      if (!samePrice) {
        issues.push({
          code: "EXISTING_CHAPTER_PRICE_CONFLICT",
          message: `ตอนเลข ${chapter.chapterNumber} ที่มีอยู่ (episodeId ${existing.id}) ราคาเดิม ${stored.isFree ? "ฟรี" : `฿${stored.price}`} ไม่ตรงกับราคาที่ขอ ${requestedFree ? "ฟรี" : `฿${requested}`} - จะไม่แก้ราคาให้อัตโนมัติ${buyersNote}`,
          chapterNumber: chapter.chapterNumber,
        });
      }
    }
    return {
      chapter,
      action: sameContent && samePrice ? "keep" : "conflict",
      existingEpisodeId: existing.id,
      existingHasBuyers: withBuyers.has(existing.id),
      existing: stored,
    };
  });
  return { issues, classified };
}

function resolvePricing(
  pricing: SplitPricingInput,
  plan: SplitPlan,
  issues: PreviewIssue[]
): Map<number, string> {
  const prices = new Map<number, string>();
  const base = String(pricing?.chapterPrice ?? "").trim();
  if (!PRICE_RE.test(base)) {
    issues.push({ code: "INVALID_PRICE", message: `ราคาต่อบท "${base}" ไม่ถูกต้อง (ตัวเลข ทศนิยมไม่เกิน 2 ตำแหน่ง)` });
    return prices;
  }
  const overrides = pricing.overrides ?? {};
  const chapterNumbers = new Set(plan.chapters.map((c) => c.chapterNumber));
  for (const [key, raw] of Object.entries(overrides)) {
    const number = Number(key);
    const value = String(raw ?? "").trim();
    if (!Number.isSafeInteger(number) || !chapterNumbers.has(number)) {
      issues.push({ code: "INVALID_PRICE", message: `กำหนดราคาให้บทที่ ${key} ซึ่งไม่อยู่ในแพ็กนี้`, chapterNumber: Number.isSafeInteger(number) ? number : undefined });
      continue;
    }
    if (!PRICE_RE.test(value)) {
      issues.push({ code: "INVALID_PRICE", message: `ราคาบทที่ ${key} "${value}" ไม่ถูกต้อง`, chapterNumber: number });
    }
  }
  for (const chapter of plan.chapters) {
    const override = overrides[String(chapter.chapterNumber)];
    const value = override != null && PRICE_RE.test(String(override).trim()) ? String(override).trim() : base;
    prices.set(chapter.chapterNumber, normalizePrice(value));
  }
  return prices;
}

function canonicalPricing(pricing: SplitPricingInput): { chapterPrice: string; overrides: Array<[string, string]> } {
  const base = String(pricing?.chapterPrice ?? "").trim();
  const overrides = Object.entries(pricing?.overrides ?? {})
    .map(([k, v]) => [String(Number(k)), String(v ?? "").trim()] as [string, string])
    .map(([k, v]) => [k, PRICE_RE.test(v) ? normalizePrice(v) : v] as [string, string])
    .sort((a, b) => Number(a[0]) - Number(b[0]));
  return { chapterPrice: PRICE_RE.test(base) ? normalizePrice(base) : base, overrides };
}

/**
 * R3: the plan fingerprint that binds preview to apply. Any change to the
 * package identity, its source content (domain hash covers episodeNumber +
 * source sha256), the package price, the pricing options, publish, or the
 * id / state / price / buyers of ANY related existing chapter changes it.
 */
function previewHash(input: {
  pkg: { id: number; novelId: number; episodeNumber: string; price: unknown };
  domainPlanHash: string;
  pricing: SplitPricingInput;
  publish: boolean;
  rows: SplitPreviewRow[];
}): string {
  return sha256Hex(
    JSON.stringify({
      package: [input.pkg.id, input.pkg.novelId, input.pkg.episodeNumber, String(input.pkg.price ?? "")],
      domainPlanHash: input.domainPlanHash,
      pricing: canonicalPricing(input.pricing),
      publish: input.publish,
      rows: input.rows.map((r) => [
        r.chapterNumber,
        r.action,
        r.existingEpisodeId,
        r.price,
        r.isFree,
        r.existingPrice,
        r.existingIsFree,
        r.existingIsPublished,
        r.existingHasBuyers,
      ]),
    })
  );
}

async function buildPreview(
  handle: DbHandle,
  pkg: any,
  pricing: SplitPricingInput,
  publish: boolean
): Promise<SplitPreview> {
  const plan = splitPackageContent({ episodeNumber: pkg.episodeNumber, content: pkg.content });
  const pricingIssues: PreviewIssue[] = [];
  const prices = resolvePricing(pricing, plan, pricingIssues);
  const { issues, classified } = await classifySplit(handle, pkg, plan, prices.size > 0 ? prices : undefined);
  issues.push(...pricingIssues);
  const warnings: string[] = [];

  const rows: SplitPreviewRow[] = classified.map(({ chapter, action, existingEpisodeId, existingHasBuyers, existing }) => {
    // keep -> the STORED price is what stays (never show an unsaved price).
    const price = action === "keep" && existing ? existing.price : prices.get(chapter.chapterNumber) ?? "0.00";
    const isFree = action === "keep" && existing ? existing.isFree : priceToCents(price) === 0;
    return {
      chapterNumber: chapter.chapterNumber,
      title: chapter.title,
      action,
      existingEpisodeId,
      existingHasBuyers,
      existingPrice: existing?.price ?? null,
      existingIsFree: existing ? existing.isFree : null,
      existingIsPublished: existing ? existing.isPublished : null,
      price,
      isFree,
      partCount: chapter.partCount,
      bodyCharCount: chapter.bodyCharCount,
      sourceStart: chapter.sourceStart,
      sourceEnd: chapter.sourceEnd,
      contentSha256: chapter.contentSha256,
    };
  });

  const packagePrice = String(pkg.price ?? "0.00");
  if (rows.length > 0 && prices.size > 0) {
    const sum = rows.reduce((total, r) => total + priceToCents(r.price), 0);
    if (sum < priceToCents(normalizePrice(PRICE_RE.test(packagePrice) ? packagePrice : "0"))) {
      warnings.push(`ราคารวมรายบท (฿${formatCents(sum)}) ต่ำกว่าราคาแพ็ก (฿${packagePrice})`);
    }
  }

  const counts = {
    create: rows.filter((r) => r.action === "create").length,
    keep: rows.filter((r) => r.action === "keep").length,
    conflict: rows.filter((r) => r.action === "conflict").length,
  };
  const applicable = plan.ok && issues.length === 0 && counts.conflict === 0 && rows.length === plan.chapters.length;
  return {
    packageEpisodeId: pkg.id,
    novelId: pkg.novelId,
    episodeNumber: pkg.episodeNumber,
    packageTitle: pkg.title,
    packagePrice,
    publish,
    split: {
      ok: plan.ok,
      range: plan.range,
      planHash: plan.planHash,
      sourceSha256: plan.sourceSha256,
      sourceLength: plan.sourceLength,
      preambleKind: plan.preamble.kind,
      chapterCount: plan.chapters.length,
    },
    rows,
    issues,
    warnings,
    counts,
    applicable,
    planHash:
      applicable && plan.planHash
        ? previewHash({ pkg, domainPlanHash: plan.planHash, pricing, publish, rows })
        : null,
  };
}

/**
 * Read-only preview of splitting package CONTENT that is not (yet) stored -
 * the ZIP import dry run. The existing package row with the same normalized
 * range (if any) is treated as the package itself, exactly like the upsert.
 */
export async function previewPackageSplitForContent(input: {
  novelId: number;
  episodeNumber: string;
  title: string;
  price: string;
  content: string;
  contentFormat?: string;
  pricing: SplitPricingInput;
  publish?: boolean;
}): Promise<SplitPreview> {
  const handle = await requireHandle();
  const target = normalizeEpisodeRange(input.episodeNumber);
  // Bounded to rows whose episodeNumber could normalize to the target key
  // (same superset/refine contract as the classification index); falls
  // back to the novel-wide scan only for keys with no safe SQL superset.
  const condition = episodeNumberKeySqlCondition(target);
  const novelEpisodes: Array<{ id: number; episodeNumber: string }> = await handle
    .select({ id: episodes.id, episodeNumber: episodes.episodeNumber })
    .from(episodes)
    .where(condition ? and(eq(episodes.novelId, input.novelId), condition) : eq(episodes.novelId, input.novelId));
  const existing = novelEpisodes.find((e) => normalizeEpisodeRange(e.episodeNumber) === target);
  const pkg = {
    id: existing?.id ?? -1,
    novelId: input.novelId,
    episodeNumber: input.episodeNumber,
    title: input.title,
    price: input.price,
    content: input.content,
    contentFormat: input.contentFormat ?? "plain_text",
  };
  return buildPreview(handle, pkg, input.pricing, input.publish === true);
}

/** Read-only preview of splitting one package. Never writes. */
export async function previewPackageSplit(input: {
  packageEpisodeId: number;
  pricing: SplitPricingInput;
  publish?: boolean;
}): Promise<SplitPreview> {
  const handle = await requireHandle();
  const pkg = await loadPackage(handle, input.packageEpisodeId, false);
  return buildPreview(handle, pkg, input.pricing, input.publish === true);
}

/**
 * IPE-139-R04 (F05A/F05B): run an ADMIN-only package-split write on the
 * existing Catalog Write Safety transaction. This reuses the exact helper
 * every other catalog mutation uses (withCatalogEpisodeWrite ->
 * withCatalogNovelWrite), so lock order and lock modes are compatible with
 * the rest of the system BY CONSTRUCTION:
 *
 *   actor row FOR UPDATE -> novel row FOR UPDATE -> package row FOR UPDATE
 *   -> mapping rows FOR UPDATE -> chapter rows FOR UPDATE
 *
 * The admin decision is taken on the LOCKED actor row. The role on the
 * caller's session (ctx.user.role, which adminProcedure already checked) is
 * not what counts - a role downgrade that committed before this lock is.
 *
 * Fail-closed: an actor id that is missing or not a positive safe integer
 * is refused before ANY statement runs (a JS caller that bypasses the
 * required type is still refused). Catalog Write Safety's own refusal
 * (non-admin role, unknown actor, package missing or moved to another
 * novel) surfaces as the caller's package-split error code instead of
 * leaking out as an unhandled CatalogAccessError.
 */
export async function withAdminPackageSplitWrite<T>(
  actorAdminId: number,
  packageEpisodeId: number,
  errorCode: "ACTOR_NOT_ADMIN" | "PUBLISH_NOT_ADMIN",
  fn: (tx: DbHandle, lockedPackage: { id: number; novelId: number }) => Promise<T>
): Promise<T> {
  if (!Number.isSafeInteger(actorAdminId) || actorAdminId <= 0) {
    throw new PackageSplitError(errorCode);
  }
  try {
    return await withCatalogEpisodeWrite(actorAdminId, packageEpisodeId, async (tx, lockedPackage) => {
      // The helper already holds the actor row FOR UPDATE in THIS
      // transaction (its first statement), so this re-read takes no new
      // lock. Its decision admits authors for their own novels; these flows
      // are admin-only, so decide again on the locked row.
      const actor = await lockUserRowForUpdate(actorAdminId, tx);
      if (!actor || actor.role !== "admin") throw new PackageSplitError(errorCode);
      return fn(tx, lockedPackage);
    });
  } catch (error) {
    if (error instanceof CatalogAccessError) {
      throw new PackageSplitError(error.code === "NOT_FOUND" ? "PACKAGE_NOT_FOUND" : errorCode);
    }
    throw error;
  }
}

/**
 * Apply a previewed split in ONE transaction. Refuses with STALE_PLAN if the
 * recomputed plan differs from `planHash`, with PLAN_NOT_APPLICABLE on any
 * issue/conflict, and with ACTOR_NOT_ADMIN unless `actorAdminId` is a
 * CURRENT admin (decided on the locked users row inside the transaction).
 * Re-applying an already-applied plan is a no-op apart from creating any
 * still-missing mapping rows.
 */
export async function applyPackageSplit(input: {
  packageEpisodeId: number;
  planHash: string;
  pricing: SplitPricingInput;
  publish?: boolean;
  /** IPE-139-R04: required - verified as a current admin inside the transaction. */
  actorAdminId: number;
}): Promise<SplitApplyResult> {
  const { actorAdminId, ...plan } = input;
  try {
    return await withAdminPackageSplitWrite(
      actorAdminId,
      plan.packageEpisodeId,
      "ACTOR_NOT_ADMIN",
      (tx, lockedPackage) => applyPackageSplitInTx(tx, { ...plan, packageEpisodeId: lockedPackage.id })
    );
  } catch (error) {
    throw mapApplyError(error);
  }
}

function mapApplyError(error: unknown): unknown {
  if (error instanceof PackageSplitError) return error;
  // A concurrent writer created the same canonical chapter row between our
  // read and insert (unique_novel_episode) or the same mapping row: the plan
  // is stale - the caller must re-preview.
  const code = (error as any)?.code ?? (error as any)?.cause?.code;
  if (code === "ER_DUP_ENTRY") return new PackageSplitError("STALE_PLAN");
  return error;
}

/**
 * The split write path on an EXISTING transaction (the ZIP import runs it
 * inside its single all-or-nothing transaction). `planHash: null` means the
 * caller recomputed and validated the plan inside this very transaction
 * (no preview/apply window to bind); otherwise it must match.
 */
export async function applyPackageSplitInTx(
  tx: DbHandle,
  input: { packageEpisodeId: number; planHash: string | null; pricing: SplitPricingInput; publish?: boolean }
): Promise<SplitApplyResult> {
  const publish = input.publish === true;
  // Lock the package row FOR UPDATE - concurrent applies of the same
  // package serialize here, and every read below happens after the
  // competing transaction committed. On both callers this is already the
  // third lock of the transaction, after actor and novel: the admin path
  // (withAdminPackageSplitWrite) and the ZIP import (withCatalogNovelWrite)
  // each lock those first, so the order is always
  // actor -> novel -> package -> mappings -> chapters.
  const pkg = await loadPackage(tx, input.packageEpisodeId, true);
  const preview = await buildPreview(tx, pkg, input.pricing, publish);
  if (!preview.applicable || !preview.planHash) {
    throw new PackageSplitError("PLAN_NOT_APPLICABLE", preview.issues);
  }
  if (input.planHash !== null && preview.planHash !== input.planHash) {
    throw new PackageSplitError("STALE_PLAN");
  }

  const plan = splitPackageContent({ episodeNumber: pkg.episodeNumber, content: pkg.content });
  const chapterByNumber = new Map(plan.chapters.map((c) => [c.chapterNumber, c]));
  const createdEpisodeIds: number[] = [];
  const keptEpisodeIds: number[] = [];
  const mappingTargets: Array<{ chapterEpisodeId: number; sortOrder: number }> = [];
  const now = new Date();

  for (const row of preview.rows) {
    if (row.action === "keep" && row.existingEpisodeId) {
      keptEpisodeIds.push(row.existingEpisodeId);
      mappingTargets.push({ chapterEpisodeId: row.existingEpisodeId, sortOrder: row.chapterNumber });
      continue;
    }
    const chapter = chapterByNumber.get(row.chapterNumber)!;
    const result: any = await tx.insert(episodes).values({
      novelId: pkg.novelId,
      episodeNumber: String(row.chapterNumber),
      title: chapter.title,
      isFree: row.isFree,
      price: row.price,
      content: chapter.content,
      contentFormat: pkg.contentFormat || "plain_text",
      saleMode: "chapter",
      isPublished: publish,
      publishedAt: publish ? now : null,
      firstPublishedAt: publish ? now : null,
      sortOrder: row.chapterNumber,
    });
    const insertId = Number((Array.isArray(result) ? result[0] : result)?.insertId);
    if (!Number.isSafeInteger(insertId) || insertId <= 0) throw new Error("CHAPTER_INSERT_FAILED");
    createdEpisodeIds.push(insertId);
    mappingTargets.push({ chapterEpisodeId: insertId, sortOrder: row.chapterNumber });
  }

  const existingMappings: Array<{ chapterEpisodeId: number }> = await tx
    .select({ chapterEpisodeId: packageChapterMappings.chapterEpisodeId })
    .from(packageChapterMappings)
    .where(eq(packageChapterMappings.packageEpisodeId, pkg.id));
  const mapped = new Set(existingMappings.map((m) => m.chapterEpisodeId));
  const missing = mappingTargets.filter((m) => !mapped.has(m.chapterEpisodeId));
  if (missing.length > 0) {
    await tx.insert(packageChapterMappings).values(
      missing.map((m) => ({
        novelId: pkg.novelId,
        packageEpisodeId: pkg.id,
        chapterEpisodeId: m.chapterEpisodeId,
        sortOrder: m.sortOrder,
        derivation: SPLIT_MAPPING_DERIVATION,
      }))
    );
  }

  return {
    packageEpisodeId: pkg.id,
    createdEpisodeIds,
    keptEpisodeIds,
    mappingsInserted: missing.length,
    planHash: preview.planHash,
  };
}

/** Read-only preview on an existing transaction (ZIP import validation). */
export async function previewPackageSplitInTx(
  tx: DbHandle,
  input: { packageEpisodeId: number; pricing: SplitPricingInput; publish?: boolean }
): Promise<SplitPreview> {
  const pkg = await loadPackage(tx, input.packageEpisodeId, true);
  return buildPreview(tx, pkg, input.pricing, input.publish === true);
}

/**
 * Scan range packages (optionally of one novel) and report their split
 * status. Read-only.
 */
/**
 * Classify ONE legacy package using the same rules as the single-package
 * admin workflow. No writes or guessed chapters.
 */
async function inspectLegacyPackage(handle: DbHandle, pkg: any, index?: EpisodeClassificationIndex, novelTitle = `#${pkg.novelId}`): Promise<ScanRow> {
  const base = {
    packageEpisodeId: pkg.id as number,
    novelId: pkg.novelId as number,
    episodeNumber: String(pkg.episodeNumber),
    title: String(pkg.title),
    novelTitle,
    createdAt: pkg.createdAt,
    updatedAt: pkg.updatedAt,
  };
  if (!String(pkg.content ?? "").trim()) {
    const sourceRequired = Boolean(String(pkg.fileUrl ?? "").trim());
    return {
      ...base,
      status: sourceRequired ? "source_required" : "no_content",
      chapterCount: 0,
      createCount: 0,
      keepCount: 0,
      conflictCount: 0,
      issueCodes: sourceRequired ? ["SOURCE_REQUIRED"] : ["EMPTY_CONTENT"],
    };
  }

  const plan = splitPackageContent({ episodeNumber: pkg.episodeNumber, content: pkg.content });
  const { issues, classified } = await classifySplit(handle, pkg, plan, undefined, index);
  const createCount = classified.filter((c) => c.action === "create").length;
  const keepCount = classified.filter((c) => c.action === "keep").length;
  const conflictCount = classified.filter((c) => c.action === "conflict").length;
  const blocking = issues.filter((i) => i.code !== "EXISTING_CHAPTER_CONFLICT");
  let status: ScanStatus;
  if (blocking.length > 0) status = "needs_attention";
  else if (conflictCount > 0) status = "conflict";
  else if (createCount === 0) {
    const mapped: Array<{ chapterEpisodeId: number }> = await handle
      .select({ chapterEpisodeId: packageChapterMappings.chapterEpisodeId })
      .from(packageChapterMappings)
      .where(
        and(
          eq(packageChapterMappings.packageEpisodeId, pkg.id),
          inArray(
            packageChapterMappings.chapterEpisodeId,
            classified.map((c) => c.existingEpisodeId!).filter(Boolean).concat([-1])
          )
        )
      );
    status = mapped.length === keepCount ? "already_split" : "splittable";
  } else status = "splittable";

  return {
    ...base,
    status,
    chapterCount: plan.chapters.length,
    createCount,
    keepCount,
    conflictCount,
    issueCodes: Array.from(new Set(issues.map((i) => i.code))),
  };
}

export const MIGRATION_SCAN_MAX_INSPECTED = 200;
export type LegacyScanStatusFilter = ScanStatus | "all" | "pending";
export interface LegacyScanPage {
  rows: ScanRow[];
  nextCursor: number | null;
  hasMore: boolean;
  inspected: number;
}

/**
 * Keyset-scanned global inventory. The DB fetches at most 25 candidate rows
 * per query and this request inspects at most 200, including rows hidden by
 * a status filter. Cursor is the LAST INSPECTED episode ID, not the last
 * visible row; this prevents infinite loops and skipped candidates when the
 * filter excludes many rows. A full last chunk can yield one empty final page.
 */
export async function scanLegacyPackagesPage(input: {
  novelId?: number;
  cursor?: number;
  limit?: number;
  status?: LegacyScanStatusFilter;
  attentionOnly?: boolean;
  dateFrom?: string;
  dateTo?: string;
  dateField?: "created" | "updated";
} = {}): Promise<LegacyScanPage> {
  const { start, endExclusive } = packageScanDateBounds(input.dateFrom, input.dateTo);
  const dateColumn = input.dateField === "created" ? episodes.createdAt : episodes.updatedAt;
  const handle = await requireHandle();
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 200);
  const out: ScanRow[] = [];
  let cursor = input.cursor ?? 0;
  let inspected = 0;
  let exhausted = false;
  // Per-request cache: package rows per novel (complete, for overlap
  // detection) plus lazily completed chapter-number buckets - see
  // ensureEpisodeClassificationKeys.
  const indexByNovel = new Map<number, EpisodeClassificationIndex>();

  while (out.length < limit && inspected < MIGRATION_SCAN_MAX_INSPECTED) {
    const take = Math.min(25, MIGRATION_SCAN_MAX_INSPECTED - inspected);
    // Explicit package saleMode is authoritative. Do not filter by a single
    // range separator: parseSplitRange also accepts en-dash, slash and ถึง.
    // Preserve NULL saleMode for legacy fallback if encountered.
    const conditions = [
      gt(episodes.id, cursor),
      or(eq(episodes.saleMode, "package"), isNull(episodes.saleMode))!,
    ];
    if (input.novelId) conditions.push(eq(episodes.novelId, input.novelId));
    if (start) conditions.push(gte(dateColumn, start));
    if (endExclusive) conditions.push(lt(dateColumn, endExclusive));
    const candidates: any[] = await handle
      // Only small metadata is fetched for each window. The large MEDIUMTEXT
      // body is loaded one package at a time AFTER range classification.
      .select({
        id: episodes.id,
        novelId: episodes.novelId,
        episodeNumber: episodes.episodeNumber,
        saleMode: episodes.saleMode,
        fileUrl: episodes.fileUrl,
        novelTitle: novels.title,
      })
      .from(episodes)
      .leftJoin(novels, eq(episodes.novelId, novels.id))
      .where(and(...conditions))
      .orderBy(asc(episodes.id))
      .limit(take);

    if (candidates.length === 0) {
      exhausted = true;
      break;
    }
    let consumedAll = true;
    for (const candidate of candidates) {
      cursor = candidate.id;
      inspected += 1;
      if (resolveSaleMode(candidate) !== "package" || !parseSplitRange(candidate.episodeNumber)) continue;
      const pkg = await loadPackage(handle, candidate.id, false);
      let index = indexByNovel.get(candidate.novelId);
      if (!index) {
        // Package rows only; each package's chapter-number buckets load on
        // demand inside classifySplit, bounded to that plan's numbers.
        index = await loadEpisodeClassificationIndex(handle, candidate.novelId, []);
        indexByNovel.set(candidate.novelId, index);
      }
      // Recheck the loaded row in case the package changed between reads.
      const packageDate = input.dateField === "created" ? pkg.createdAt : pkg.updatedAt;
      if ((start && packageDate < start) || (endExclusive && packageDate >= endExclusive)) continue;
      const row = await inspectLegacyPackage(handle, pkg, index, candidate.novelTitle ?? `#${candidate.novelId}`);
      if (input.attentionOnly && !["needs_attention", "conflict", "no_content", "source_required"].includes(row.status)) {
        continue;
      }
      if (input.status === "pending" && row.status === "already_split") continue;
      if (input.status && input.status !== "all" && input.status !== "pending" && row.status !== input.status) continue;
      out.push(row);
      if (out.length >= limit) {
        consumedAll = false;
        break;
      }
    }
    if (consumedAll && candidates.length < take) {
      exhausted = true;
      break;
    }
  }
  const hasMore = !exhausted;
  return { rows: out, nextCursor: hasMore ? cursor : null, hasMore, inspected };
}

/** Legacy caller: first bounded page for one novel. New global UI uses the cursor API. */
export async function scanLegacyPackages(input: { novelId?: number; limit?: number } = {}): Promise<ScanRow[]> {
  const page = await scanLegacyPackagesPage({ novelId: input.novelId, limit: input.limit ?? 200 });
  return page.rows;
}

/**
 * Dry run of an explicit 1..10 package selection. Price must be supplied:
 * the server never infers it from the package price. `publish` (default
 * false = Draft) is bound into each preview's planHash via previewHash, so
 * an Apply must send the SAME publish choice or be refused with STALE_PLAN.
 */
export async function previewLegacyPackageBatch(input: {
  packageEpisodeIds: number[];
  pricing: SplitPricingInput;
  publish?: boolean;
}) {
  const handle = await requireHandle();
  const results: Array<{
    packageEpisodeId: number;
    status: "ready" | "skipped" | "blocked";
    planHash: string | null;
    createCount: number;
    keepCount: number;
    conflictCount: number;
    warnings: string[];
    issues: string[];
  }> = [];

  for (const id of input.packageEpisodeIds) {
    try {
      const pkg = await loadPackage(handle, id, false);
      if (!parseSplitRange(pkg.episodeNumber)) {
        results.push({ packageEpisodeId: id, status: "blocked", planHash: null, createCount: 0, keepCount: 0, conflictCount: 0, warnings: [], issues: ["NOT_RANGE"] });
        continue;
      }
      const scan = await inspectLegacyPackage(handle, pkg);
      if (scan.status === "already_split") {
        results.push({ packageEpisodeId: id, status: "skipped", planHash: null, createCount: 0, keepCount: scan.keepCount, conflictCount: 0, warnings: [], issues: [] });
        continue;
      }
      if (scan.status === "source_required" || scan.status === "no_content") {
        results.push({ packageEpisodeId: id, status: "blocked", planHash: null, createCount: 0, keepCount: 0, conflictCount: 0, warnings: [], issues: scan.issueCodes });
        continue;
      }
      const preview = await buildPreview(handle, pkg, input.pricing, input.publish === true);
      results.push({
        packageEpisodeId: id,
        status: preview.applicable ? "ready" : "blocked",
        planHash: preview.planHash,
        createCount: preview.counts.create,
        keepCount: preview.counts.keep,
        conflictCount: preview.counts.conflict,
        warnings: preview.warnings,
        issues: preview.issues.map((issue) => issue.code),
      });
    } catch (error) {
      // Never echo raw SQL or connection strings to the UI.
      const code = error instanceof PackageSplitError ? error.code : "PREVIEW_FAILED";
      results.push({ packageEpisodeId: id, status: "blocked", planHash: null, createCount: 0, keepCount: 0, conflictCount: 0, warnings: [], issues: [code] });
    }
  }
  return {
    results,
    ready: results.filter((row) => row.status === "ready").length,
    skipped: results.filter((row) => row.status === "skipped").length,
    blocked: results.filter((row) => row.status === "blocked").length,
  };
}

/**
 * Per-package atomic execution: one failed package cannot partially write
 * its chapters or roll back an unrelated successful package. Same planHash
 * and FOR UPDATE lock as the original single-package Apply path.
 *
 * IPE-139-R04 (F05B): `actorAdminId` is REQUIRED. Each package's
 * transaction re-verifies the actor's current admin role (inside the
 * transaction, before any write), so a downgrade that lands after the
 * tRPC gate refuses every item with ACTOR_NOT_ADMIN instead of applying -
 * including the publish=true variant, which makes chapters readable.
 */
export async function applyLegacyPackageBatch(input: {
  items: Array<{ packageEpisodeId: number; planHash: string }>;
  pricing: SplitPricingInput;
  publish?: boolean;
  /** Required - verified as a current admin inside each package's transaction. */
  actorAdminId: number;
}) {
  const results: Array<{
    packageEpisodeId: number;
    outcome: "migrated" | "skipped" | "failed";
    createdCount: number;
    keptCount: number;
    errorCode?: string;
  }> = [];
  for (const item of input.items) {
    try {
      const applied = await applyPackageSplit({
        packageEpisodeId: item.packageEpisodeId,
        planHash: item.planHash,
        pricing: input.pricing,
        publish: input.publish === true,
        actorAdminId: input.actorAdminId,
      });
      results.push({
        packageEpisodeId: item.packageEpisodeId,
        outcome: applied.createdEpisodeIds.length || applied.mappingsInserted ? "migrated" : "skipped",
        createdCount: applied.createdEpisodeIds.length,
        keptCount: applied.keptEpisodeIds.length,
      });
    } catch (error) {
      results.push({
        packageEpisodeId: item.packageEpisodeId,
        outcome: "failed",
        createdCount: 0,
        keptCount: 0,
        errorCode: error instanceof PackageSplitError ? error.code : "APPLY_FAILED",
      });
    }
  }
  return {
    results,
    migrated: results.filter((row) => row.outcome === "migrated").length,
    skipped: results.filter((row) => row.outcome === "skipped").length,
    failed: results.filter((row) => row.outcome === "failed").length,
  };
}

import { captureWishlist, isReaderOffer, lockedDrafts, publishImportDigest } from "../notifications/wishlistPublication";
import { reviewPackages, type PackReview, type RepackRequest } from "./multiPackageReview";
import { RepackError, normalizeRepackNovelIds } from "./packageRepack.domain";
import { applyRepack, assertRepackActor, assertRepackActorLocked, repackSummary, type RepackSummary } from "./packageRepackService";
import { retryEarningsDeadlock } from "./earningsDeadlockRetry";
import AdmZip from "adm-zip";
import * as XLSX from "xlsx";
import * as db from "../db";
import { assertCatalogNovelsVisible, withCatalogEpisodeWrite, withCatalogNovelWrite } from "../authz/catalogAccess";
import { normalizeEpisodeRange } from "./readerService";

// ============ LIMITS (configurable via env, sane defaults) ============
// Note: the express JSON body limit (server/_core/index.ts) is 50mb, and the
// zip travels as a base64 string (~33% larger than raw bytes) inside that
// JSON body - keep MAX_ZIP_SIZE_BYTES comfortably under ~37MB raw to avoid
// hitting the body parser limit before our own check even runs.
export const MAX_ZIP_SIZE_BYTES = Number(process.env.PACKAGE_IMPORT_MAX_ZIP_MB || 30) * 1024 * 1024;
export const MAX_TXT_SIZE_BYTES = Number(process.env.PACKAGE_IMPORT_MAX_TXT_MB || 8) * 1024 * 1024;

const ALLOWED_CONTENT_FORMATS = new Set(["plain_text", "markdown", "html"]);

const SALE_MODE_VALUE_ALIASES: Record<string, "chapter" | "package"> = {
  chapter: "chapter",
  "รายบท": "chapter",
  package: "package",
  "แพ็ก": "package",
  "แพ็กอ่านบนเว็บ": "package",
};

// Manifest header aliases (English and Thai), mirrors the client-side XLSX
// importer's convention so admins can reuse familiar column names.
const HEADER_ALIASES: Record<string, string> = {
  episodenumber: "episodeNumber",
  episode_number: "episodeNumber",
  episodeno: "episodeNumber",
  "ตอนที่": "episodeNumber",

  episodetitle: "episodeTitle",
  title: "episodeTitle",
  episode_title: "episodeTitle",
  "ชื่อตอน": "episodeTitle",

  price: "price",
  "ราคา": "price",

  isfree: "isFree",
  "ฟรี": "isFree",

  ispublished: "isPublished",
  "เผยแพร่": "isPublished",

  salemode: "saleMode",
  sale_mode: "saleMode",
  "ประเภทการขาย": "saleMode",
  "ประเภท": "saleMode",

  contentfile: "contentFile",
  content_file: "contentFile",
  "ไฟล์เนื้อหา": "contentFile",

  contentformat: "contentFormat",
  "รูปแบบเนื้อหา": "contentFormat",

  sortorder: "sortOrder",
  "ลำดับ": "sortOrder",

  description: "description",
  "คำอธิบาย": "description",

  // Package + chapters mode only (parsePackageZip with packageWithChapters).
  splitchapters: "splitChapters",
  split_chapters: "splitChapters",
  "แตกบท": "splitChapters",

  chapterprice: "chapterPrice",
  chapter_price: "chapterPrice",
  "ราคารายบท": "chapterPrice",

  publishchapters: "publishChapters",
  publish_chapters: "publishChapters",
  "เผยแพร่รายบท": "publishChapters",

  // Multi-novel manifest only (parseMultiNovelPackageZip) - harmless no-ops
  // for the single-novel parser above, which never reads these fields.
  novelid: "novelId",
  novel_id: "novelId",

  noveltitle: "novelTitle",
  novel_title: "novelTitle",
  "ชื่อนิยาย": "novelTitle",
  "ชื่อเรื่อง": "novelTitle",

  novelmatchtitle: "novelMatchTitle",
  novel_match_title: "novelMatchTitle",
  "คำค้นชื่อนิยาย": "novelMatchTitle",
};

function normalizeHeader(header: string): string {
  const cleaned = header.toLowerCase().trim();
  return HEADER_ALIASES[cleaned] || cleaned;
}

function parseBoolean(value: unknown, defaultValue: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === null || value === undefined || value === "") return defaultValue;

  const str = String(value).toLowerCase().trim();
  return ["true", "yes", "y", "1", "ฟรี", "เผยแพร่", "published", "enable", "enabled"].includes(str);
}

/**
 * Reject any zip entry path that could escape the extraction target
 * ("zip slip"): parent-directory segments, absolute paths (unix or Windows
 * drive-letter), or embedded null bytes. Returns the normalized
 * forward-slash path, or null if the entry must be rejected.
 */
function sanitizeZipEntryPath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes("\0")) return null;

  const normalized = rawPath.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return null;
  if (/^[a-zA-Z]:/.test(normalized)) return null;

  const parts = normalized.split("/");
  if (parts.some((part) => part === "..")) return null;

  return normalized;
}

function basename(p: string): string {
  const parts = p.split("/");
  return parts[parts.length - 1] || "";
}

function extname(p: string): string {
  const base = basename(p);
  const dotIndex = base.lastIndexOf(".");
  return dotIndex === -1 ? "" : base.slice(dotIndex).toLowerCase();
}

export interface PackageImportRow {
  row: number;
  episodeNumber: string;
  episodeTitle: string;
  price: string;
  isFree: boolean;
  isPublished: boolean;
  saleMode: "package";
  contentFile: string;
  contentFormat: "plain_text" | "markdown" | "html";
  sortOrder?: number;
  description?: string;
  content: string;
  contentLength: number;
  /** Package + chapters mode: split this package into chapter rows after import. */
  splitChapters?: boolean;
  /** Package + chapters mode: default price for every split chapter. */
  chapterPrice?: string;
  /** Package + chapters mode: publish the created chapters (default false). */
  publishChapters?: boolean;
}

/** A saleMode=chapter manifest row (package + chapters mode only). */
export interface PackageImportChapterRow {
  row: number;
  episodeNumber: string;
  episodeTitle: string;
  price: string;
  isFree: boolean;
  contentFile: string;
  content: string;
}

export interface PackageImportRowError {
  row: number;
  field: string;
  message: string;
  /** Machine-readable error code, set only for a few well-known cases the
   *  preview/summary needs to bucket precisely (e.g. missing content file,
   *  duplicate range within the same zip). Undefined for generic validation
   *  errors - those are still human-readable via `message`. */
  code?: "MISSING_CONTENT_FILE" | "DUPLICATE_IN_BATCH" | "MISSING_NOVEL_IDENTIFIER";
  /** Raw (pre-validation) episodeNumber/episodeTitle values, when available
   *  at the point the error was raised - lets the preview table show what
   *  the admin actually typed even for rows that never became a full
   *  PackageImportRow. */
  episodeNumberRaw?: string;
  episodeTitleRaw?: string;
}

export interface PackageImportParseResult {
  manifestFileName: string;
  rows: PackageImportRow[];
  errors: PackageImportRowError[];
  /** Only populated with { packageWithChapters: true }. */
  chapterRows?: PackageImportChapterRow[];
}

/**
 * Extract and validate a package-import ZIP: locate the manifest
 * (manifest.xlsx or manifest.csv), read every referenced .txt content file,
 * and return fully-validated rows ready to insert/update - or a list of
 * per-row errors. Never touches the database; used for both dry-run preview
 * and as the first step of a real import.
 *
 * Security:
 * - Every zip entry path is sanitized against zip-slip (path traversal).
 * - Only .txt, .xlsx, .csv extensions are ever read; everything else in the
 *   zip is ignored.
 * - Per-file and total zip size are capped (MAX_ZIP_SIZE_BYTES / MAX_TXT_SIZE_BYTES).
 * - fileUrl is never read from the manifest and never written - packages are
 *   web-read only.
 */
export function parsePackageZip(
  zipBuffer: Buffer,
  options: { packageWithChapters?: boolean } = {}
): PackageImportParseResult {
  const chapterRows: PackageImportChapterRow[] = [];
  if (zipBuffer.length > MAX_ZIP_SIZE_BYTES) {
    throw new Error(
      `ไฟล์ zip ใหญ่เกินไป (${(zipBuffer.length / 1024 / 1024).toFixed(1)}MB) จำกัดไว้ที่ ${(MAX_ZIP_SIZE_BYTES / 1024 / 1024).toFixed(0)}MB`
    );
  }

  let zip: AdmZip;
  try {
    zip = new AdmZip(zipBuffer);
  } catch (error) {
    throw new Error("ไม่สามารถเปิดไฟล์ zip ได้ กรุณาตรวจสอบว่าไฟล์ไม่เสียหาย");
  }

  const entries = zip.getEntries();

  // Map of sanitized path -> entry, for .txt/.xlsx/.csv files only. Any
  // entry whose path fails sanitization is a zip-slip attempt - reject the
  // whole archive rather than silently skipping it.
  const fileEntries = new Map<string, AdmZip.IZipEntry>();

  for (const entry of entries) {
    if (entry.isDirectory) continue;

    const sanitized = sanitizeZipEntryPath(entry.entryName);
    if (sanitized === null) {
      throw new Error(`พบ path ที่ไม่ปลอดภัยใน zip: "${entry.entryName}"`);
    }

    const ext = extname(sanitized);
    if (ext !== ".txt" && ext !== ".xlsx" && ext !== ".csv") {
      // Ignore unrelated files (e.g. .DS_Store, folder metadata) rather than
      // failing the whole import - only .txt/.xlsx/.csv are ever read.
      continue;
    }

    fileEntries.set(sanitized, entry);
  }

  // Locate manifest.xlsx or manifest.csv (case-insensitive basename match,
  // any folder depth - but the documented convention is zip root).
  let manifestPath: string | null = null;
  let manifestExt: "xlsx" | "csv" | null = null;
  for (const path of Array.from(fileEntries.keys())) {
    const base = basename(path).toLowerCase();
    if (base === "manifest.xlsx" || base === "manifest.csv") {
      manifestPath = path;
      manifestExt = base.endsWith(".xlsx") ? "xlsx" : "csv";
      break;
    }
  }

  if (!manifestPath || !manifestExt) {
    throw new Error("ไม่พบ manifest.xlsx หรือ manifest.csv ใน zip");
  }

  const manifestEntry = fileEntries.get(manifestPath)!;
  const manifestBuffer = manifestEntry.getData();

  const rawRows = manifestExt === "xlsx" ? parseXlsxManifest(manifestBuffer) : parseCsvManifest(manifestBuffer);

  const rows: PackageImportRow[] = [];
  const errors: PackageImportRowError[] = [];
  const seenNumbers = new Set<string>();

  for (let i = 0; i < rawRows.length; i++) {
    const rowNum = i + 2; // +1 header, +1 for 1-based
    const data = rawRows[i];

    const episodeNumber = (data.episodeNumber || "").trim();
    const episodeTitle = (data.episodeTitle || "").trim();
    const contentFileRaw = (data.contentFile || "").trim();
    const isFree = parseBoolean(data.isFree, false);
    const isPublished = parseBoolean(data.isPublished, true);
    const priceStr = data.price || "0";
    const description = (data.description || "").trim();

    if (!episodeNumber) {
      errors.push({ row: rowNum, field: "episodeNumber", message: "ต้องระบุ episodeNumber", episodeNumberRaw: episodeNumber, episodeTitleRaw: episodeTitle });
      continue;
    }
    if (!episodeTitle) {
      errors.push({ row: rowNum, field: "episodeTitle", message: "ต้องระบุ episodeTitle", episodeNumberRaw: episodeNumber, episodeTitleRaw: episodeTitle });
      continue;
    }
    const normalizedEpisodeNumber = normalizeEpisodeRange(episodeNumber);
    if (seenNumbers.has(normalizedEpisodeNumber)) {
      errors.push({
        row: rowNum,
        field: "episodeNumber",
        message: `episodeNumber "${episodeNumber}" ซ้ำในไฟล์เดียวกัน (normalized: "${normalizedEpisodeNumber}")`,
        code: "DUPLICATE_IN_BATCH",
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    // This import path is package-only. If saleMode is provided and resolves
    // to "chapter", reject the row rather than silently importing a single
    // chapter through the bulk package flow.
    const saleModeRaw = (data.saleMode || "").toLowerCase().trim();
    const resolvedSaleMode = saleModeRaw ? SALE_MODE_VALUE_ALIASES[saleModeRaw] : "package";
    // Package + chapters mode: chapter rows are collected (validated against
    // their package's split later), never imported on their own.
    const isChapterRow = options.packageWithChapters === true && resolvedSaleMode === "chapter";
    if (resolvedSaleMode !== "package" && !isChapterRow) {
      errors.push({
        row: rowNum,
        field: "saleMode",
        message: `Import นี้รองรับเฉพาะ saleMode = package เท่านั้น (พบค่า "${data.saleMode}")`,
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    const price = isNaN(parseFloat(priceStr)) ? "0" : priceStr;
    if (!isFree && (!price || parseFloat(price) <= 0)) {
      errors.push({ row: rowNum, field: "price", message: "แพ็กที่ไม่ฟรีต้องมีราคามากกว่า 0", episodeNumberRaw: episodeNumber, episodeTitleRaw: episodeTitle });
      continue;
    }

    if (!contentFileRaw) {
      errors.push({
        row: rowNum,
        field: "contentFile",
        message: "ต้องระบุ contentFile",
        code: "MISSING_CONTENT_FILE",
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }
    if (extname(contentFileRaw) !== ".txt") {
      errors.push({
        row: rowNum,
        field: "contentFile",
        message: `contentFile ต้องเป็นไฟล์ .txt เท่านั้น (พบ "${contentFileRaw}")`,
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    const sanitizedContentFile = sanitizeZipEntryPath(contentFileRaw);
    const contentEntry = sanitizedContentFile ? fileEntries.get(sanitizedContentFile) : undefined;
    if (!sanitizedContentFile || !contentEntry) {
      errors.push({
        row: rowNum,
        field: "contentFile",
        message: `ไม่พบไฟล์ "${contentFileRaw}" ใน zip`,
        code: "MISSING_CONTENT_FILE",
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    const rawContentBuffer = contentEntry.getData();
    if (rawContentBuffer.length > MAX_TXT_SIZE_BYTES) {
      errors.push({
        row: rowNum,
        field: "contentFile",
        message: `ไฟล์ "${contentFileRaw}" ใหญ่เกินไป (${(rawContentBuffer.length / 1024 / 1024).toFixed(1)}MB) จำกัดไว้ที่ ${(MAX_TXT_SIZE_BYTES / 1024 / 1024).toFixed(0)}MB`,
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    // Decode as UTF-8 and strip a leading BOM if present. Interior line
    // breaks are preserved exactly as authored in the .txt file.
    let content = rawContentBuffer.toString("utf-8");
    if (content.charCodeAt(0) === 0xfeff) {
      content = content.slice(1);
    }

    if (!content.trim()) {
      errors.push({
        row: rowNum,
        field: "contentFile",
        message: `ไฟล์ "${contentFileRaw}" ไม่มีเนื้อหา`,
        code: "MISSING_CONTENT_FILE",
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    const contentFormatRaw = (data.contentFormat || "").toLowerCase().trim();
    const contentFormat = (ALLOWED_CONTENT_FORMATS.has(contentFormatRaw) ? contentFormatRaw : "plain_text") as
      | "plain_text"
      | "markdown"
      | "html";

    let sortOrder: number | undefined;
    const sortOrderStr = (data.sortOrder || "").trim();
    if (sortOrderStr) {
      const parsed = parseInt(sortOrderStr, 10);
      if (!isNaN(parsed)) sortOrder = parsed;
    } else {
      const numericMatch = episodeNumber.match(/\d+/);
      if (numericMatch) {
        const parsed = parseInt(numericMatch[0], 10);
        if (!isNaN(parsed)) sortOrder = parsed;
      }
    }

    seenNumbers.add(normalizedEpisodeNumber);
    if (isChapterRow) {
      chapterRows.push({
        row: rowNum,
        episodeNumber,
        episodeTitle,
        price,
        isFree,
        contentFile: contentFileRaw,
        content,
      });
      continue;
    }
    const chapterPriceRaw = (data.chapterPrice || "").trim();
    rows.push({
      ...(options.packageWithChapters === true
        ? {
            splitChapters: parseBoolean(data.splitChapters, false),
            chapterPrice: chapterPriceRaw || undefined,
            publishChapters: parseBoolean(data.publishChapters, false),
          }
        : {}),
      row: rowNum,
      episodeNumber,
      episodeTitle,
      price,
      isFree,
      isPublished,
      saleMode: "package",
      contentFile: contentFileRaw,
      contentFormat,
      sortOrder,
      description: description || undefined,
      content,
      contentLength: content.length,
    });
  }

  return options.packageWithChapters === true
    ? { manifestFileName: basename(manifestPath), rows, errors, chapterRows }
    : { manifestFileName: basename(manifestPath), rows, errors };
}

function parseXlsxManifest(buffer: Buffer): Array<Record<string, string>> {
  const workbook = XLSX.read(buffer, { type: "buffer" });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new Error("manifest.xlsx ไม่มีชีตข้อมูล");
  }

  const worksheet = workbook.Sheets[firstSheetName];
  const jsonData = XLSX.utils.sheet_to_json(worksheet, { header: 1, blankrows: false }) as (
    | string
    | number
    | boolean
  )[][];

  if (jsonData.length < 2) {
    throw new Error("manifest.xlsx ต้องมี header และอย่างน้อย 1 แถวข้อมูล");
  }

  const headerRow = jsonData[0].map((h) => normalizeHeader(String(h ?? "")));
  const result: Array<Record<string, string>> = [];

  for (let i = 1; i < jsonData.length; i++) {
    const rowData = jsonData[i];
    const row: Record<string, string> = {};
    for (let j = 0; j < headerRow.length; j++) {
      if (headerRow[j] && rowData[j] != null && rowData[j] !== "") {
        row[headerRow[j]] = String(rowData[j]);
      }
    }
    if (Object.keys(row).length > 0) result.push(row);
  }

  return result;
}

function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const nextChar = line[i + 1];

    if (char === '"') {
      if (inQuotes && nextChar === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }

  result.push(current.trim());
  return result;
}

function parseCsvManifest(buffer: Buffer): Array<Record<string, string>> {
  let text = buffer.toString("utf-8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const lines = text.split("\n").filter((line) => line.trim());
  if (lines.length < 2) {
    throw new Error("manifest.csv ต้องมี header และอย่างน้อย 1 แถวข้อมูล");
  }

  const headerLine = parseCsvLine(lines[0]);
  const normalizedHeaders = headerLine.map(normalizeHeader);

  const result: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const row: Record<string, string> = {};
    for (let j = 0; j < normalizedHeaders.length; j++) {
      if (normalizedHeaders[j] && cols[j]) {
        row[normalizedHeaders[j]] = cols[j];
      }
    }
    if (Object.keys(row).length > 0) result.push(row);
  }

  return result;
}

export interface PackageImportRowResult {
  row: number;
  episodeNumber: string;
  action: "created" | "updated";
  episodeId: number;
  preservedFileUrl: boolean;
  message: string;
}

export interface PackageImportSummary {
  manifestFileName: string;
  totalRows: number;
  successCount: number;
  errorCount: number;
  createdCount: number;
  updatedCount: number;
  preservedFileUrlCount: number;
  errors: PackageImportRowError[];
  results: PackageImportRowResult[];
}

/**
 * Find every existing episode in a novel whose normalized episodeNumber
 * matches the given (already-normalized) range. Matching considers all
 * existing episodes, not just saleMode="package" ones, since legacy
 * file-only packages predate the saleMode column and must still be found
 * by a plaintext-content import so they get synced instead of duplicated.
 */
function findMatchingExistingEpisodes(existingEpisodes: any[], normalizedTarget: string): any[] {
  return existingEpisodes.filter((e: any) => normalizeEpisodeRange(e.episodeNumber) === normalizedTarget);
}

function isValidNormalizedRange(normalized: string): boolean {
  return normalized.length > 0 && /\d/.test(normalized);
}

export interface RowClassification {
  action: "update_existing" | "create_new" | "error_ambiguous_match" | "error_invalid_range";
  matchedEpisode: any | null;
  ambiguousMatches: any[];
  normalizedRange: string;
  message: string;
}

/**
 * Classify a single parsed row against a novel's existing episodes - the one
 * function both the dry-run preview (buildImportPreview) and the real write
 * path (importPackageRows) call, so the preview can never show something
 * different from what actually happens on import.
 *
 * Matching is done via normalizeEpisodeRange() rather than raw string
 * equality, so "51-100", "51 - 100", "051 - 100" etc. are all recognized as
 * the same package. If more than one existing episode normalizes to the same
 * range, the row is classified as an ambiguous match rather than guessed -
 * callers must block the write and report it for manual admin review.
 */
export function classifyImportRow(existingEpisodes: any[], row: PackageImportRow): RowClassification {
  const normalizedRange = normalizeEpisodeRange(row.episodeNumber);

  if (!isValidNormalizedRange(normalizedRange)) {
    return {
      action: "error_invalid_range",
      matchedEpisode: null,
      ambiguousMatches: [],
      normalizedRange,
      message: `episodeNumber "${row.episodeNumber}" ไม่สามารถแปลงเป็นเลขตอน/ช่วงที่ถูกต้องได้`,
    };
  }

  const matches = findMatchingExistingEpisodes(existingEpisodes, normalizedRange);

  if (matches.length > 1) {
    return {
      action: "error_ambiguous_match",
      matchedEpisode: null,
      ambiguousMatches: matches,
      normalizedRange,
      message: `episodeNumber "${row.episodeNumber}" ตรงกับตอนที่มีอยู่แล้วมากกว่า 1 รายการ (episodeId: ${matches.map((m: any) => m.id).join(", ")}) กรุณาตรวจสอบและแก้ไขด้วยตนเอง`,
    };
  }

  if (matches.length === 1) {
    return {
      action: "update_existing",
      matchedEpisode: matches[0],
      ambiguousMatches: [],
      normalizedRange,
      message: `${row.episodeNumber}: จะอัปเดต episodeId ${matches[0].id}`,
    };
  }

  return {
    action: "create_new",
    matchedEpisode: null,
    ambiguousMatches: [],
    normalizedRange,
    message: `${row.episodeNumber}: จะสร้างตอนใหม่`,
  };
}

/**
 * Import already-parsed, validated rows into a novel's episodes.
 *
 * mode "create_only": a normalized-duplicate episodeNumber is an error.
 * mode "upsert" (recommended default): a normalized-duplicate episodeNumber
 * updates the existing row in place, preserving its episodeId and any
 * legacy fileUrl - this is what keeps a customer's past Docs/PDF purchase
 * valid after the admin later syncs plaintext content into the same package.
 *
 * fileUrl is never written by this function - the update payload simply
 * omits the fileUrl key entirely, so Drizzle's partial `.set()` leaves any
 * existing legacy file link untouched. Never pass `fileUrl: null` here.
 */
export async function importPackageRows(
  novelId: number,
  rows: PackageImportRow[],
  mode: "create_only" | "upsert",
  actorUserId?: number
): Promise<PackageImportSummary> {
  const existingEpisodes = await db.getEpisodeMetadataByNovelId(novelId);
  const errors: PackageImportRowError[] = [];
  const results: PackageImportRowResult[] = [];
  let successCount = 0;
  let createdCount = 0;
  let updatedCount = 0;
  let preservedFileUrlCount = 0;

  for (const row of rows) {
    const classification = classifyImportRow(existingEpisodes, row);

    try {
      if (classification.action === "error_ambiguous_match" || classification.action === "error_invalid_range") {
        errors.push({ row: row.row, field: "episodeNumber", message: classification.message });
        continue;
      }

      if (classification.action === "update_existing") {
        const existing = classification.matchedEpisode;

        if (mode === "create_only") {
          errors.push({
            row: row.row,
            field: "episodeNumber",
            message: `episodeNumber "${row.episodeNumber}" มีอยู่แล้วในนิยายนี้ (episodeId ${existing.id}, โหมด create only)`,
          });
          continue;
        }

        const hadFileUrl = Boolean(existing.fileUrl && String(existing.fileUrl).trim().length > 0);

        // Never include `fileUrl` in this payload - omitting the key (not
        // setting it to null) is what preserves any existing legacy file
        // link during a plaintext sync.
        const updatePayload = {
          title: row.episodeTitle,
          price: row.price,
          isFree: row.isFree,
          isPublished: row.isPublished,
          saleMode: "package" as const,
          content: row.content,
          contentFormat: row.contentFormat,
          description: row.description,
          sortOrder: row.sortOrder,
        };
        if (actorUserId == null) {
          await db.updateEpisode(existing.id, updatePayload);
        } else {
          await withCatalogEpisodeWrite(actorUserId, existing.id, async (tx) => {
            await db.updateEpisode(existing.id, updatePayload, tx);
          });
        }
        successCount++;
        updatedCount++;
        if (hadFileUrl) preservedFileUrlCount++;
        results.push({
          row: row.row,
          episodeNumber: row.episodeNumber,
          action: "updated",
          episodeId: existing.id,
          preservedFileUrl: hadFileUrl,
          message: hadFileUrl
            ? `${row.episodeNumber}: updated existing episodeId ${existing.id}, preserved legacy fileUrl`
            : `${row.episodeNumber}: updated existing episodeId ${existing.id}, added plaintext content`,
        });
        continue;
      }

      // action === "create_new"
      const createPayload = {
        novelId,
        episodeNumber: row.episodeNumber,
        title: row.episodeTitle,
        price: row.price,
        isFree: row.isFree,
        isPublished: row.isPublished,
        saleMode: "package" as const,
        content: row.content,
        contentFormat: row.contentFormat,
        description: row.description,
        sortOrder: row.sortOrder,
      };
      const created = actorUserId == null
        ? await db.createEpisode(createPayload)
        : await withCatalogNovelWrite(actorUserId, novelId, async (tx) => db.createEpisode(createPayload, tx));
      successCount++;
      createdCount++;
      results.push({
        row: row.row,
        episodeNumber: row.episodeNumber,
        action: "created",
        episodeId: created.id,
        preservedFileUrl: false,
        message: `${row.episodeNumber}: created new episodeId ${created.id}`,
      });
    } catch (error) {
      errors.push({
        row: row.row,
        field: "database",
        message: (error as Error).message || "Import row failed",
      });
    }
  }

  return {
    manifestFileName: "",
    totalRows: rows.length,
    successCount,
    errorCount: errors.length,
    createdCount,
    updatedCount,
    preservedFileUrlCount,
    errors,
    results,
  };
}

export type ImportRowAction =
  | "update_existing"
  | "create_new"
  | "error_ambiguous_match"
  | "error_invalid_range"
  | "error_existing_conflict"
  | "error_missing_content_file"
  | "error_duplicate_range"
  | "error_invalid_row"
  // Multi-novel import only (buildMultiNovelImportPreview) - the row-level
  // episode classification never succeeded because its target novel itself
  // couldn't be resolved.
  | "error_novel_not_found"
  | "error_novel_ambiguous"
  // Multi-novel import only (IPE-REPACK-01) - the row is valid on its own, but
  // the novel is opted into a realignment that must not run; the reason is in
  // preview.repacks[novelId].issues.
  | "error_repack_blocked";

export interface PackageImportPreviewRow {
  row: number;
  rawEpisodeNumber: string;
  normalizedRange: string | null;
  episodeTitle: string;
  matchedEpisodeId: number | null;
  currentFileUrlExists: boolean;
  incomingContentExists: boolean;
  action: ImportRowAction;
  preserveFileUrl: boolean;
  message: string;
}

export interface PackageImportPreviewSummary {
  totalRows: number;
  createCount: number;
  updateCount: number;
  errorCount: number;
  preservedFileUrlCount: number;
  duplicateRangeCount: number;
  ambiguousMatchCount: number;
  missingContentFileCount: number;
}

export interface PackageImportPreview {
  manifestFileName: string;
  mode: "create_only" | "upsert";
  rows: PackageImportPreviewRow[];
  summary: PackageImportPreviewSummary;
}

/**
 * Read-only dry-run diff: shows exactly what importPackageRows() would do,
 * without writing to the database. Built on the same classifyImportRow()
 * used by the real import, so this can never drift from actual behavior.
 *
 * Merges in parse-time errors (missing content file, duplicate range within
 * the same zip, etc.) alongside classify-time errors (ambiguous match,
 * invalid range) so the admin sees one unified table covering every row in
 * the manifest, sorted back into original row order.
 */
export async function buildImportPreview(
  novelId: number,
  parsed: PackageImportParseResult,
  mode: "create_only" | "upsert"
): Promise<PackageImportPreview> {
  const existingEpisodes = await db.getEpisodeMetadataByNovelId(novelId);
  const previewRows: PackageImportPreviewRow[] = [];

  for (const row of parsed.rows) {
    const classification = classifyImportRow(existingEpisodes, row);
    const currentFileUrlExists = Boolean(
      classification.matchedEpisode?.fileUrl && String(classification.matchedEpisode.fileUrl).trim().length > 0
    );
    const incomingContentExists = Boolean(row.content && row.content.trim().length > 0);

    let action: ImportRowAction = classification.action;
    let message = classification.message;
    let preserveFileUrl = false;

    if (classification.action === "update_existing" && mode === "create_only") {
      action = "error_existing_conflict";
      message = `episodeNumber "${row.episodeNumber}" มีอยู่แล้ว (episodeId ${classification.matchedEpisode.id}) - โหมด create only จะไม่ import แถวนี้ แนะนำสลับเป็น Sync/Upsert`;
    } else if (classification.action === "update_existing") {
      preserveFileUrl = currentFileUrlExists;
    }

    previewRows.push({
      row: row.row,
      rawEpisodeNumber: row.episodeNumber,
      normalizedRange: classification.normalizedRange || null,
      episodeTitle: row.episodeTitle,
      matchedEpisodeId: classification.matchedEpisode?.id ?? null,
      currentFileUrlExists,
      incomingContentExists,
      action,
      preserveFileUrl,
      message,
    });
  }

  for (const err of parsed.errors) {
    let action: ImportRowAction = "error_invalid_row";
    if (err.code === "MISSING_CONTENT_FILE") action = "error_missing_content_file";
    else if (err.code === "DUPLICATE_IN_BATCH") action = "error_duplicate_range";

    const rawEpisodeNumber = err.episodeNumberRaw ?? "";
    previewRows.push({
      row: err.row,
      rawEpisodeNumber,
      normalizedRange: rawEpisodeNumber ? normalizeEpisodeRange(rawEpisodeNumber) || null : null,
      episodeTitle: err.episodeTitleRaw ?? "",
      matchedEpisodeId: null,
      currentFileUrlExists: false,
      incomingContentExists: false,
      action,
      preserveFileUrl: false,
      message: err.message,
    });
  }

  previewRows.sort((a, b) => a.row - b.row);

  const summary: PackageImportPreviewSummary = {
    totalRows: previewRows.length,
    createCount: previewRows.filter((r) => r.action === "create_new").length,
    updateCount: previewRows.filter((r) => r.action === "update_existing").length,
    errorCount: previewRows.filter((r) => r.action.startsWith("error_")).length,
    preservedFileUrlCount: previewRows.filter((r) => r.preserveFileUrl).length,
    duplicateRangeCount: previewRows.filter((r) => r.action === "error_duplicate_range").length,
    ambiguousMatchCount: previewRows.filter((r) => r.action === "error_ambiguous_match").length,
    missingContentFileCount: previewRows.filter((r) => r.action === "error_missing_content_file").length,
  };

  return {
    manifestFileName: parsed.manifestFileName,
    mode,
    rows: previewRows,
    summary,
  };
}

// ============================================================================
// MULTI-NOVEL PACKAGE ZIP IMPORT
//
// A second, independent import path for a single ZIP that contains packages
// for MANY novels at once (matched per-row via novelId or novel title,
// instead of one novelId supplied up front for the whole ZIP). This is
// intentionally NOT built by refactoring parsePackageZip/importPackageZip
// above - those must keep their exact existing behavior for the 1 ZIP = 1
// novel flow, so the per-row validation logic here is duplicated rather than
// shared. See parseMultiNovelPackageZip for the specific differences.
// ============================================================================

const THAI_DIGIT_MAP: Record<string, string> = {
  "๐": "0",
  "๑": "1",
  "๒": "2",
  "๓": "3",
  "๔": "4",
  "๕": "5",
  "๖": "6",
  "๗": "7",
  "๘": "8",
  "๙": "9",
};

function convertThaiDigitsToArabic(text: string): string {
  return text
    .split("")
    .map((c) => THAI_DIGIT_MAP[c] ?? c)
    .join("");
}

// Trailing chapter/episode-range label at the END of a title string, e.g.
// "001 - 080", "001-080", "ตอนที่ 001 - 080", "บทที่ 001 - 080".
const TRAILING_RANGE_LABEL_PATTERN = /(?:(?:ตอนที่|บทที่)\s*)?\d+\s*-\s*\d+\s*$/;

// Decorative bracket characters that commonly wrap a subtitle/promo tag in a
// novel title and shouldn't affect identity matching (contents are kept).
const DECORATIVE_SYMBOL_PATTERN = /[\[\]()（）【】{}]/g;

/**
 * Normalize a novel title string into a canonical form for exact (never
 * fuzzy) matching against titles already in the DB during multi-novel ZIP
 * import. Converts Thai digits to Arabic, lowercases, strips decorative
 * bracket symbols and a trailing chapter-range label, and collapses
 * whitespace. Matching-only - never used to rewrite a novel's real title.
 */
export function normalizeNovelTitleForMatching(title: string): string {
  let s = String(title ?? "");
  s = convertThaiDigitsToArabic(s);
  s = s.toLowerCase();
  s = s.replace(DECORATIVE_SYMBOL_PATTERN, " ");
  s = s.replace(TRAILING_RANGE_LABEL_PATTERN, " ");
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

/**
 * Build the ordered list of normalized match candidates for a novel title
 * given in a multi-novel manifest row. Titles that combine a fandom/series
 * prefix with the actual novel title via a colon (e.g. "วันพีซ:
 * กองเรือโจรสลัดหญิงที่แข็งแกร่งที่สุด") get extra candidates - the full
 * title with the colon dropped, and the text after the colon alone - since
 * the DB title is often just that suffix. The prefix is only ever dropped
 * for this candidate list, never written back to the DB. Callers try
 * candidates in order and only accept an EXACT normalized match; no fuzzy
 * matching is ever auto-applied.
 */
export function buildNovelTitleMatchCandidates(title: string): string[] {
  const raw = String(title ?? "").trim();
  if (!raw) return [];

  const candidates: string[] = [];
  const full = normalizeNovelTitleForMatching(raw);
  if (full) candidates.push(full);

  const colonMatch = raw.match(/^(.*?)[:：](.*)$/);
  if (colonMatch) {
    const [, before, after] = colonMatch;
    const withoutColon = normalizeNovelTitleForMatching(`${before} ${after}`);
    if (withoutColon && !candidates.includes(withoutColon)) candidates.push(withoutColon);

    const suffixOnly = normalizeNovelTitleForMatching(after);
    if (suffixOnly && !candidates.includes(suffixOnly)) candidates.push(suffixOnly);
  }

  return candidates;
}

export interface MultiNovelPackageImportRow extends PackageImportRow {
  novelId?: number;
  novelTitle?: string;
  novelMatchTitle?: string;
  matchedNovelId?: number;
  matchedNovelTitle?: string;
  novelMatchStatus: "matched" | "ambiguous" | "not_found" | "invalid";
  novelMatchMessage?: string;
}

export interface MultiNovelPackageImportParseResult {
  manifestFileName: string;
  rows: MultiNovelPackageImportRow[];
  errors: PackageImportRowError[];
}

/**
 * Extract and validate a multi-novel package-import ZIP: same manifest
 * location, content-file reading, zip-slip protection, and per-row
 * episodeNumber/episodeTitle/price/contentFile validation as parsePackageZip,
 * but:
 * - does NOT require a novelId to be supplied for the whole ZIP - instead
 *   requires each row to carry a novelId OR a novelTitle/novelMatchTitle to
 *   resolve later (see resolveNovelMatchForRows).
 * - does NOT dedupe episodeNumber across the whole file - two different
 *   novels legitimately reuse the same range (e.g. both "001-050"). Duplicate
 *   detection is deferred to buildMultiNovelImportPreview /
 *   importMultiNovelPackageRows, scoped per resolved novelId, since the
 *   parser itself never touches the DB.
 */
export function parseMultiNovelPackageZip(zipBuffer: Buffer): MultiNovelPackageImportParseResult {
  if (zipBuffer.length > MAX_ZIP_SIZE_BYTES) {
    throw new Error(
      `ไฟล์ zip ใหญ่เกินไป (${(zipBuffer.length / 1024 / 1024).toFixed(1)}MB) จำกัดไว้ที่ ${(MAX_ZIP_SIZE_BYTES / 1024 / 1024).toFixed(0)}MB`
    );
  }

  let zip: AdmZip;
  try {
    zip = new AdmZip(zipBuffer);
  } catch (error) {
    throw new Error("ไม่สามารถเปิดไฟล์ zip ได้ กรุณาตรวจสอบว่าไฟล์ไม่เสียหาย");
  }

  const entries = zip.getEntries();
  const fileEntries = new Map<string, AdmZip.IZipEntry>();

  for (const entry of entries) {
    if (entry.isDirectory) continue;

    const sanitized = sanitizeZipEntryPath(entry.entryName);
    if (sanitized === null) {
      throw new Error(`พบ path ที่ไม่ปลอดภัยใน zip: "${entry.entryName}"`);
    }

    const ext = extname(sanitized);
    if (ext !== ".txt" && ext !== ".xlsx" && ext !== ".csv") continue;

    fileEntries.set(sanitized, entry);
  }

  let manifestPath: string | null = null;
  let manifestExt: "xlsx" | "csv" | null = null;
  for (const path of Array.from(fileEntries.keys())) {
    const base = basename(path).toLowerCase();
    if (base === "manifest.xlsx" || base === "manifest.csv") {
      manifestPath = path;
      manifestExt = base.endsWith(".xlsx") ? "xlsx" : "csv";
      break;
    }
  }

  if (!manifestPath || !manifestExt) {
    throw new Error("ไม่พบ manifest.xlsx หรือ manifest.csv ใน zip");
  }

  const manifestEntry = fileEntries.get(manifestPath)!;
  const manifestBuffer = manifestEntry.getData();

  const rawRows = manifestExt === "xlsx" ? parseXlsxManifest(manifestBuffer) : parseCsvManifest(manifestBuffer);

  const rows: MultiNovelPackageImportRow[] = [];
  const errors: PackageImportRowError[] = [];

  for (let i = 0; i < rawRows.length; i++) {
    const rowNum = i + 2;
    const data = rawRows[i];

    const episodeNumber = (data.episodeNumber || "").trim();
    const episodeTitle = (data.episodeTitle || "").trim();
    const contentFileRaw = (data.contentFile || "").trim();
    const isFree = parseBoolean(data.isFree, false);
    const isPublished = parseBoolean(data.isPublished, true);
    const priceStr = data.price || "0";
    const description = (data.description || "").trim();

    const novelIdRaw = (data.novelId || "").trim();
    const novelTitleRaw = (data.novelTitle || "").trim();
    const novelMatchTitleRaw = (data.novelMatchTitle || "").trim();

    if (!episodeNumber) {
      errors.push({ row: rowNum, field: "episodeNumber", message: "ต้องระบุ episodeNumber", episodeNumberRaw: episodeNumber, episodeTitleRaw: episodeTitle });
      continue;
    }
    if (!episodeTitle) {
      errors.push({ row: rowNum, field: "episodeTitle", message: "ต้องระบุ episodeTitle", episodeNumberRaw: episodeNumber, episodeTitleRaw: episodeTitle });
      continue;
    }

    let novelId: number | undefined;
    if (novelIdRaw) {
      const parsedId = parseInt(novelIdRaw, 10);
      if (!isNaN(parsedId)) novelId = parsedId;
    }
    if (!novelId && !novelTitleRaw && !novelMatchTitleRaw) {
      errors.push({
        row: rowNum,
        field: "novelId",
        message: "ต้องระบุ novelId หรือ novelTitle/novelMatchTitle เพื่อระบุนิยายเป้าหมาย",
        code: "MISSING_NOVEL_IDENTIFIER",
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    const saleModeRaw = (data.saleMode || "").toLowerCase().trim();
    const resolvedSaleMode = saleModeRaw ? SALE_MODE_VALUE_ALIASES[saleModeRaw] : "package";
    if (resolvedSaleMode !== "package") {
      errors.push({
        row: rowNum,
        field: "saleMode",
        message: `Import นี้รองรับเฉพาะ saleMode = package เท่านั้น (พบค่า "${data.saleMode}")`,
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    const price = isNaN(parseFloat(priceStr)) ? "0" : priceStr;
    if (!isFree && (!price || parseFloat(price) <= 0)) {
      errors.push({ row: rowNum, field: "price", message: "แพ็กที่ไม่ฟรีต้องมีราคามากกว่า 0", episodeNumberRaw: episodeNumber, episodeTitleRaw: episodeTitle });
      continue;
    }

    if (!contentFileRaw) {
      errors.push({
        row: rowNum,
        field: "contentFile",
        message: "ต้องระบุ contentFile",
        code: "MISSING_CONTENT_FILE",
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }
    if (extname(contentFileRaw) !== ".txt") {
      errors.push({
        row: rowNum,
        field: "contentFile",
        message: `contentFile ต้องเป็นไฟล์ .txt เท่านั้น (พบ "${contentFileRaw}")`,
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    const sanitizedContentFile = sanitizeZipEntryPath(contentFileRaw);
    const contentEntry = sanitizedContentFile ? fileEntries.get(sanitizedContentFile) : undefined;
    if (!sanitizedContentFile || !contentEntry) {
      errors.push({
        row: rowNum,
        field: "contentFile",
        message: `ไม่พบไฟล์ "${contentFileRaw}" ใน zip`,
        code: "MISSING_CONTENT_FILE",
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    const rawContentBuffer = contentEntry.getData();
    if (rawContentBuffer.length > MAX_TXT_SIZE_BYTES) {
      errors.push({
        row: rowNum,
        field: "contentFile",
        message: `ไฟล์ "${contentFileRaw}" ใหญ่เกินไป (${(rawContentBuffer.length / 1024 / 1024).toFixed(1)}MB) จำกัดไว้ที่ ${(MAX_TXT_SIZE_BYTES / 1024 / 1024).toFixed(0)}MB`,
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    let content = rawContentBuffer.toString("utf-8");
    if (content.charCodeAt(0) === 0xfeff) {
      content = content.slice(1);
    }

    if (!content.trim()) {
      errors.push({
        row: rowNum,
        field: "contentFile",
        message: `ไฟล์ "${contentFileRaw}" ไม่มีเนื้อหา`,
        code: "MISSING_CONTENT_FILE",
        episodeNumberRaw: episodeNumber,
        episodeTitleRaw: episodeTitle,
      });
      continue;
    }

    const contentFormatRaw = (data.contentFormat || "").toLowerCase().trim();
    const contentFormat = (ALLOWED_CONTENT_FORMATS.has(contentFormatRaw) ? contentFormatRaw : "plain_text") as
      | "plain_text"
      | "markdown"
      | "html";

    let sortOrder: number | undefined;
    const sortOrderStr = (data.sortOrder || "").trim();
    if (sortOrderStr) {
      const parsed = parseInt(sortOrderStr, 10);
      if (!isNaN(parsed)) sortOrder = parsed;
    } else {
      const numericMatch = episodeNumber.match(/\d+/);
      if (numericMatch) {
        const parsed = parseInt(numericMatch[0], 10);
        if (!isNaN(parsed)) sortOrder = parsed;
      }
    }

    rows.push({
      row: rowNum,
      episodeNumber,
      episodeTitle,
      price,
      isFree,
      isPublished,
      saleMode: "package",
      contentFile: contentFileRaw,
      contentFormat,
      sortOrder,
      description: description || undefined,
      content,
      contentLength: content.length,
      novelId,
      novelTitle: novelTitleRaw || undefined,
      novelMatchTitle: novelMatchTitleRaw || undefined,
      matchedNovelId: undefined,
      matchedNovelTitle: undefined,
      // Unresolved placeholder - always overwritten by resolveNovelMatchForRows
      // before a row is ever surfaced in a preview or written to the DB.
      // Defaults to the most restrictive ("not_found") state so a row can
      // never accidentally look matched before resolution actually runs.
      novelMatchStatus: "not_found",
      novelMatchMessage: undefined,
    });
  }

  return { manifestFileName: basename(manifestPath), rows, errors };
}

export interface AdminNovelForMatching {
  id: number;
  title: string;
}

/**
 * Resolve each parsed multi-novel row's target novel: by novelId (validated
 * to exist) if given, otherwise by exact normalized-title candidate match
 * against every admin novel (see normalizeNovelTitleForMatching /
 * buildNovelTitleMatchCandidates). More than one exact match for a candidate
 * blocks the row as "ambiguous" rather than guessing; zero matches across all
 * candidates blocks it as "not_found". Never fuzzy-matches.
 *
 * `titleOverrideMap`, keyed by the exact raw title text the row used for
 * matching (novelMatchTitle || novelTitle, trimmed), lets an admin manually
 * resolve a not_found/ambiguous title group from the preview UI without
 * editing the ZIP - see PART "Optional manual mapping" in the multi-novel
 * import spec.
 *
 * Pure function - callers fetch `adminNovels` from the DB once and reuse it
 * across every row in a single import, so this needs no DB access itself and
 * can be unit tested without a live database.
 */
export function resolveNovelMatchForRows(
  rows: MultiNovelPackageImportRow[],
  adminNovels: AdminNovelForMatching[],
  titleOverrideMap?: Record<string, number>
): MultiNovelPackageImportRow[] {
  const novelById = new Map<number, string>(adminNovels.map((n) => [n.id, n.title]));

  const titleIndex = new Map<string, AdminNovelForMatching[]>();
  for (const novel of adminNovels) {
    const key = normalizeNovelTitleForMatching(novel.title);
    if (!key) continue;
    const bucket = titleIndex.get(key);
    if (bucket) bucket.push(novel);
    else titleIndex.set(key, [novel]);
  }

  return rows.map((row) => {
    if (row.novelId) {
      const title = novelById.get(row.novelId);
      if (title !== undefined) {
        return {
          ...row,
          matchedNovelId: row.novelId,
          matchedNovelTitle: title,
          novelMatchStatus: "matched",
          novelMatchMessage: `จับคู่ตาม novelId (${row.novelId})`,
        };
      }
      return {
        ...row,
        matchedNovelId: undefined,
        matchedNovelTitle: undefined,
        novelMatchStatus: "invalid",
        novelMatchMessage: `ไม่พบ novelId ${row.novelId} ในระบบ`,
      };
    }

    const titleToMatch = (row.novelMatchTitle || row.novelTitle || "").trim();

    const overrideId = titleOverrideMap?.[titleToMatch];
    if (overrideId !== undefined) {
      const overrideTitle = novelById.get(overrideId);
      if (overrideTitle !== undefined) {
        return {
          ...row,
          matchedNovelId: overrideId,
          matchedNovelTitle: overrideTitle,
          novelMatchStatus: "matched",
          novelMatchMessage: `จับคู่ด้วยตนเองโดยแอดมิน -> #${overrideId} ${overrideTitle}`,
        };
      }
    }

    const candidates = buildNovelTitleMatchCandidates(titleToMatch);

    for (const candidate of candidates) {
      const matches = titleIndex.get(candidate);
      if (!matches || matches.length === 0) continue;

      if (matches.length > 1) {
        return {
          ...row,
          matchedNovelId: undefined,
          matchedNovelTitle: undefined,
          novelMatchStatus: "ambiguous",
          novelMatchMessage: `ชื่อนิยาย "${titleToMatch}" ตรงกับนิยายมากกว่า 1 เรื่อง (${matches
            .map((m) => `#${m.id} ${m.title}`)
            .join(", ")}) กรุณาระบุ novelId แทน`,
        };
      }

      return {
        ...row,
        matchedNovelId: matches[0].id,
        matchedNovelTitle: matches[0].title,
        novelMatchStatus: "matched",
        novelMatchMessage: `จับคู่ชื่อนิยาย "${titleToMatch}" กับ #${matches[0].id} ${matches[0].title}`,
      };
    }

    return {
      ...row,
      matchedNovelId: undefined,
      matchedNovelTitle: undefined,
      novelMatchStatus: "not_found",
      novelMatchMessage:
        candidates.length > 0
          ? `ไม่พบนิยายที่ชื่อตรงกับ "${titleToMatch}" ในระบบ`
          : "ไม่มีข้อความชื่อนิยายให้จับคู่",
    };
  });
}

export interface MultiNovelImportPreviewRow {
  row: number;
  candidates?: number[];
  archivedMatches?: number;
  losesChapters?: boolean;
  novelIdRaw?: number;
  novelTitle?: string;
  novelMatchTitle?: string;
  matchedNovelId: number | null;
  matchedNovelTitle: string | null;
  novelMatchStatus: "matched" | "ambiguous" | "not_found" | "invalid";
  rawEpisodeNumber: string;
  normalizedRange: string | null;
  episodeTitle: string;
  price: string;
  isFree: boolean;
  matchedEpisodeId: number | null;
  currentFileUrlExists: boolean;
  incomingContentExists: boolean;
  action: ImportRowAction;
  preserveFileUrl: boolean;
  message: string;
}

export interface MultiNovelImportPreviewSummary {
  totalRows: number;
  novelCount: number;
  createCount: number;
  updateCount: number;
  errorCount: number;
  preservedFileUrlCount: number;
  duplicateRangeCount: number;
  ambiguousMatchCount: number;
  novelAmbiguousCount: number;
  novelNotFoundCount: number;
  missingContentFileCount: number;
}

export interface MultiNovelImportPreview {
  manifestFileName: string;
  mode: "create_only" | "upsert";
  rows: MultiNovelImportPreviewRow[];
  packages: Record<number, Awaited<ReturnType<typeof reviewPackages>>["packs"]>;
  versions: Record<number, string>;
  summary: MultiNovelImportPreviewSummary;
  /**
   * IPE-REPACK-01 - per opted-in novel (packReview.repackNovelIds), what the
   * realignment would do and every reason it must not. Absent when no novel
   * was opted in: an ordinary preview is exactly what it always was.
   */
  repacks?: Record<number, RepackSummary>;
}

/**
 * IPE-REPACK-01 - the novels opted into a realignment, validated before a row
 * is read: distinct positive ids, and never together with create-only (a
 * realignment is an upsert of new packages by construction).
 */
function repackNovelIdsOf(mode: "create_only" | "upsert", review?: PackReview): number[] {
  const ids = normalizeRepackNovelIds(review?.repackNovelIds);
  if (ids.length > 0 && mode !== "upsert") {
    throw new RepackError("MODE_NOT_UPSERT", "Repack ใช้ได้เฉพาะโหมด Sync/Upsert");
  }
  return ids;
}

/** The novels of a request that could not be reviewed at all - no row of theirs in the ZIP, or no such novel. */
function unrepackableNovel(novelId: number): RepackSummary {
  return {
    oldCount: 0,
    newCount: 0,
    issues: [`ไม่พบแถวแพ็กของนิยาย #${novelId} ใน ZIP ที่จับคู่ได้ - Repack ต้องมีแถวแพ็กใหม่ของนิยายนี้อย่างน้อย 1 แถว`],
    warnings: [],
    affectedBuyers: 0,
    transfers: 0,
  };
}

// Compare the complete set for each resolved novel, once per novel.
export async function buildMultiNovelImportPreview(
  parsed: MultiNovelPackageImportParseResult,
  mode: "create_only" | "upsert",
  novelIdOverrideMap?: Record<string, number>,
  ownerUserId?: number,
  review?: PackReview,
  actorUserId?: number
): Promise<MultiNovelImportPreview> {
  const repackNovelIds = repackNovelIdsOf(mode, review);
  if (repackNovelIds.length > 0) await assertRepackActor(actorUserId);

  const adminNovelsRaw = await db.getAllNovelsForAdmin(undefined, undefined, ownerUserId);
  const adminNovels: AdminNovelForMatching[] = (adminNovelsRaw as any[]).map((n) => ({ id: n.id, title: n.title }));

  const resolvedRows = resolveNovelMatchForRows(parsed.rows, adminNovels, novelIdOverrideMap);

  const previewRows: MultiNovelImportPreviewRow[] = [];
  const packages: MultiNovelImportPreview["packages"] = {};
  const versions: Record<number, string> = {};
  const groups = new Map<number, MultiNovelPackageImportRow[]>();
  for (const row of resolvedRows) {
    if (row.novelMatchStatus !== "matched" || row.matchedNovelId == null) continue;
    const id = row.matchedNovelId;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  const decisions = new Map<number, Awaited<ReturnType<typeof reviewPackages>>["plan"][number]>();
  const database = await db.getDb();
  if (!database && groups.size) throw new Error("Database not available");
  const repacks: Record<number, RepackSummary> = {};
  /** Opted-in novels whose realignment must not run, with their reasons - every row of theirs is refused. */
  const blockedRepacks = new Map<number, string[]>();
  for (const [id, group] of Array.from(groups)) {
    // A realignment needs every row of the ZIP valid: a duplicate range of this
    // novel is dropped before the commit's review, so it is counted here.
    const seen = new Set<string>();
    const batchErrorCount = group.filter((row) => {
      const normalized = normalizeEpisodeRange(row.episodeNumber);
      if (normalized && seen.has(normalized)) return true;
      if (normalized) seen.add(normalized);
      return false;
    }).length;
    const repack: RepackRequest | undefined = repackNovelIds.includes(id) ? { parseErrorCount: parsed.errors.length, batchErrorCount } : undefined;
    const result = await reviewPackages(database!, id, group, mode, review?.edits, false, repack);
    packages[id] = result.packs;
    versions[id] = result.version;
    for (const item of result.plan) decisions.set(item.row.row, item);
    if (result.repack) {
      repacks[id] = repackSummary(result.repack);
      if (result.repack.issues.length > 0) blockedRepacks.set(id, result.repack.issues);
    }
  }
  for (const novelId of repackNovelIds) {
    if (!repacks[novelId]) repacks[novelId] = unrepackableNovel(novelId);
  }
  const seenRangesByNovel = new Map<number, Set<string>>();

  for (const row of resolvedRows) {
    if (row.novelMatchStatus !== "matched" || row.matchedNovelId == null) {
      const action: ImportRowAction = row.novelMatchStatus === "ambiguous" ? "error_novel_ambiguous" : "error_novel_not_found";
      previewRows.push({
        row: row.row,
        novelIdRaw: row.novelId,
        novelTitle: row.novelTitle,
        novelMatchTitle: row.novelMatchTitle,
        matchedNovelId: null,
        matchedNovelTitle: null,
        novelMatchStatus: row.novelMatchStatus,
        rawEpisodeNumber: row.episodeNumber,
        normalizedRange: normalizeEpisodeRange(row.episodeNumber) || null,
        episodeTitle: row.episodeTitle,
        price: row.price,
        isFree: row.isFree,
        matchedEpisodeId: null,
        currentFileUrlExists: false,
        incomingContentExists: Boolean(row.content && row.content.trim().length > 0),
        action,
        preserveFileUrl: false,
        message: row.novelMatchMessage || "ไม่สามารถระบุนิยายเป้าหมายได้",
      });
      continue;
    }

    const novelId = row.matchedNovelId;
    if (!seenRangesByNovel.has(novelId)) seenRangesByNovel.set(novelId, new Set());
    const seenRanges = seenRangesByNovel.get(novelId)!;

    const normalizedRange = normalizeEpisodeRange(row.episodeNumber);
    if (normalizedRange && seenRanges.has(normalizedRange)) {
      previewRows.push({
        row: row.row,
        novelIdRaw: row.novelId,
        novelTitle: row.novelTitle,
        novelMatchTitle: row.novelMatchTitle,
        matchedNovelId: novelId,
        matchedNovelTitle: row.matchedNovelTitle ?? null,
        novelMatchStatus: "matched",
        rawEpisodeNumber: row.episodeNumber,
        normalizedRange,
        episodeTitle: row.episodeTitle,
        price: row.price,
        isFree: row.isFree,
        matchedEpisodeId: null,
        currentFileUrlExists: false,
        incomingContentExists: Boolean(row.content && row.content.trim().length > 0),
        action: "error_duplicate_range",
        preserveFileUrl: false,
        message: `episodeNumber "${row.episodeNumber}" ซ้ำกันภายในนิยาย #${novelId} ในไฟล์เดียวกัน (normalized: "${normalizedRange}")`,
      });
      continue;
    }
    if (normalizedRange) seenRanges.add(normalizedRange);

    const { target, error, title, candidates, archivedMatches, losesChapters, ambiguous } = decisions.get(row.row)!;
    // IPE-REPACK-01: a row of a novel whose realignment must not run is never
    // importable on its own - the old packages would be left half-realigned.
    const repackIssues = blockedRepacks.get(novelId);
    const action: ImportRowAction = error
      ? (ambiguous ? "error_ambiguous_match" : "error_existing_conflict")
      : repackIssues ? "error_repack_blocked"
      : target ? "update_existing" : "create_new";
    const message = error || (repackIssues
      ? `จัดช่วงบทใหม่ของนิยาย #${novelId} ไม่ได้ (${repackIssues.length} เหตุผล - ดูรายละเอียดที่ Repack) • ${repackIssues[0]}`
      : target
      ? `อัปเดต #${target.id} จาก ${target.episodeNumber} เป็น ${row.episodeNumber}`
      : "สร้างแพ็กใหม่");
    const currentFileUrlExists = Boolean(target?.hasFile);
    const preserveFileUrl = !error && currentFileUrlExists;

    previewRows.push({
      row: row.row,
      novelIdRaw: row.novelId,
      novelTitle: row.novelTitle,
      novelMatchTitle: row.novelMatchTitle,
      matchedNovelId: novelId,
      matchedNovelTitle: row.matchedNovelTitle ?? null,
      novelMatchStatus: "matched",
      rawEpisodeNumber: row.episodeNumber,
      normalizedRange: normalizedRange || null,
      candidates, archivedMatches, losesChapters,
      episodeTitle: title,
      price: row.price,
      isFree: row.isFree,
      matchedEpisodeId: target?.id ?? null,
      currentFileUrlExists,
      incomingContentExists: Boolean(row.content && row.content.trim().length > 0),
      action,
      preserveFileUrl,
      message,
    });
  }

  for (const err of parsed.errors) {
    let action: ImportRowAction = "error_invalid_row";
    if (err.code === "MISSING_CONTENT_FILE") action = "error_missing_content_file";
    else if (err.code === "MISSING_NOVEL_IDENTIFIER") action = "error_novel_not_found";

    const rawEpisodeNumber = err.episodeNumberRaw ?? "";
    previewRows.push({
      row: err.row,
      novelIdRaw: undefined,
      novelTitle: undefined,
      novelMatchTitle: undefined,
      matchedNovelId: null,
      matchedNovelTitle: null,
      novelMatchStatus: "invalid",
      rawEpisodeNumber,
      normalizedRange: rawEpisodeNumber ? normalizeEpisodeRange(rawEpisodeNumber) || null : null,
      episodeTitle: err.episodeTitleRaw ?? "",
      price: "0",
      isFree: false,
      matchedEpisodeId: null,
      currentFileUrlExists: false,
      incomingContentExists: false,
      action,
      preserveFileUrl: false,
      message: err.message,
    });
  }

  previewRows.sort((a, b) => a.row - b.row);

  const summary: MultiNovelImportPreviewSummary = {
    totalRows: previewRows.length,
    novelCount: new Set(previewRows.filter((r) => r.matchedNovelId != null).map((r) => r.matchedNovelId)).size,
    createCount: previewRows.filter((r) => r.action === "create_new").length,
    updateCount: previewRows.filter((r) => r.action === "update_existing").length,
    errorCount: previewRows.filter((r) => r.action.startsWith("error_")).length,
    preservedFileUrlCount: previewRows.filter((r) => r.preserveFileUrl).length,
    duplicateRangeCount: previewRows.filter((r) => r.action === "error_duplicate_range").length,
    ambiguousMatchCount: previewRows.filter((r) => r.action === "error_ambiguous_match").length,
    novelAmbiguousCount: previewRows.filter((r) => r.action === "error_novel_ambiguous").length,
    novelNotFoundCount: previewRows.filter((r) => r.action === "error_novel_not_found").length,
    missingContentFileCount: previewRows.filter((r) => r.action === "error_missing_content_file").length,
  };

  return {
    manifestFileName: parsed.manifestFileName,
    mode,
    rows: previewRows,
    packages, versions,
    summary,
    // Present only for a realignment: an ordinary preview is unchanged.
    ...(repackNovelIds.length > 0 ? { repacks } : {}),
  };
}

export interface MultiNovelImportSummary {
  manifestFileName: string;
  totalRows: number;
  successCount: number;
  errorCount: number;
  createdCount: number;
  updatedCount: number;
  preservedFileUrlCount: number;
  novelCount: number;
  errors: Array<PackageImportRowError & { novelId?: number; novelMatchStatus?: string }>;
  results: Array<PackageImportRowResult & { novelId: number }>;
}

// Commit each novel as a unit so that a failed boundary change cannot
// leave adjacent packs half moved. No new ID is allocated for a remap.
export async function importMultiNovelPackageRows(
  parsedRows: MultiNovelPackageImportRow[],
  mode: "create_only" | "upsert",
  novelIdOverrideMap?: Record<string, number>,
  ownerUserId?: number,
  actorUserId?: number,
  review?: PackReview,
  options?: {
    /** IPE-REPACK-01 - rows of the whole ZIP the parser could not read. A realignment refuses them all. */
    parseErrorCount?: number;
  }
): Promise<MultiNovelImportSummary> {
  const repackNovelIds = repackNovelIdsOf(mode, review);
  if (repackNovelIds.length > 0) await assertRepackActor(actorUserId);

  const adminNovelsRaw = await db.getAllNovelsForAdmin(undefined, undefined, ownerUserId);
  const adminNovels: AdminNovelForMatching[] = (adminNovelsRaw as any[]).map((n) => ({ id: n.id, title: n.title }));

  const resolvedRows = resolveNovelMatchForRows(parsedRows, adminNovels, novelIdOverrideMap);

  const errors: MultiNovelImportSummary["errors"] = [];
  const results: MultiNovelImportSummary["results"] = [];
  let successCount = 0;
  let createdCount = 0;
  let updatedCount = 0;
  let preservedFileUrlCount = 0;

  const matchedRows = resolvedRows.filter((row) => {
    if (row.novelMatchStatus === "matched" && row.matchedNovelId != null) return true;
    errors.push({
      row: row.row,
      field: "novelId",
      message: row.novelMatchMessage || "ไม่สามารถระบุนิยายเป้าหมายได้",
      novelId: row.matchedNovelId,
      novelMatchStatus: row.novelMatchStatus,
    });
    return false;
  });

  const rowsByNovel = new Map<number, MultiNovelPackageImportRow[]>();
  for (const row of matchedRows) {
    const novelId = row.matchedNovelId!;
    const bucket = rowsByNovel.get(novelId);
    if (bucket) bucket.push(row);
    else rowsByNovel.set(novelId, [row]);
  }

  if (ownerUserId != null) {
    await assertCatalogNovelsVisible(ownerUserId, Array.from(rowsByNovel.keys()));
  }

  // A missing selection must not turn a mixed Repack confirmation into an
  // ordinary import of whichever novels were still matched. Check the whole
  // batch before the first write, then re-check each novel under its lock.
  if (repackNovelIds.length > 0) {
    const missing = repackNovelIds.find(id => !rowsByNovel.has(id));
    let blocked = missing != null || errors.length > 0 || (options?.parseErrorCount ?? 0) > 0;
    if (!blocked && rowsByNovel.size > 1) {
      const check = await buildMultiNovelImportPreview(
        { manifestFileName: "", rows: parsedRows, errors: [] }, mode, novelIdOverrideMap, ownerUserId, review, actorUserId
      );
      blocked = check.summary.errorCount > 0 || Array.from(rowsByNovel.keys()).some(id =>
        !check.versions[id] || check.versions[id] !== review?.versions?.[id]);
    }
    if (blocked) {
      const message = missing != null ? unrepackableNovel(missing).issues[0]
        : "มีแถวที่ไม่ถูกต้องหรือผลตรวจเปลี่ยน กรุณาตรวจสอบ ZIP อีกครั้งก่อน Repack";
      for (const row of matchedRows) {
        errors.push({ novelId: row.matchedNovelId, row: row.row, field: "episodeNumber", message });
      }
      if (!errors.length) errors.push({ row: 0, field: "novelId", message });
      return { manifestFileName: "", totalRows: parsedRows.length, successCount, errorCount: errors.length,
        createdCount, updatedCount, preservedFileUrlCount, novelCount: rowsByNovel.size, errors, results };
    }
  }

  for (const [novelId, novelRows] of Array.from(rowsByNovel.entries())) {
    // Duplicate-range check scoped to this novel's rows in this batch,
    // mirroring parsePackageZip's seenNumbers guard but per-novel instead of
    // per-zip - two different novels legitimately reuse the same range.
    const seenRanges = new Set<string>();
    const dedupedRows: MultiNovelPackageImportRow[] = [];
    let batchErrorCount = 0;
    for (const row of novelRows) {
      const normalizedRange = normalizeEpisodeRange(row.episodeNumber);
      if (normalizedRange && seenRanges.has(normalizedRange)) {
        batchErrorCount++;
        errors.push({
          row: row.row,
          field: "episodeNumber",
          message: `episodeNumber "${row.episodeNumber}" ซ้ำกันภายในนิยาย #${novelId} ในไฟล์เดียวกัน (normalized: "${normalizedRange}")`,
          code: "DUPLICATE_IN_BATCH",
          novelId,
          episodeNumberRaw: row.episodeNumber,
          episodeTitleRaw: row.episodeTitle,
        });
        continue;
      }
      if (normalizedRange) seenRanges.add(normalizedRange);
      dedupedRows.push(row);
    }

    const repack: RepackRequest | undefined = repackNovelIds.includes(novelId)
      ? { parseErrorCount: options?.parseErrorCount ?? 0, batchErrorCount }
      : undefined;

    const apply = async (tx: Parameters<typeof reviewPackages>[0]) => {
      // IPE-REPACK-01: the actor's role is re-read under lock before anything is written.
      if (repack) await assertRepackActorLocked(tx, actorUserId as number);
      // An ordinary import reviews exactly as it always did; only an opted-in
      // novel loads the realignment's facts, under the same locks.
      const reviewed = repack
        ? await reviewPackages(tx, novelId, dedupedRows, mode, review?.edits, true, repack)
        : await reviewPackages(tx, novelId, dedupedRows, mode, review?.edits, true);
      const { plan, version } = reviewed;
      // A realignment is never confirmed blind: it binds the preview's version.
      if (repack && review?.versions?.[novelId] === undefined) {
        throw new Error(`แถว ${dedupedRows[0]?.row ?? "-"} • ต้องตรวจสอบ (Preview) ก่อนยืนยันการจัดช่วงบทใหม่ของนิยาย #${novelId}`);
      }
      if ((actorUserId != null || review?.versions) && version !== review?.versions?.[novelId]) {
        throw new Error("แพ็กหรือข้อมูลนำเข้าเปลี่ยน กรุณาตรวจสอบไฟล์ใหม่");
      }
      const invalid = plan.find(item => item.error);
      if (invalid) throw new Error(`แถว ${invalid.row.row} • ${invalid.error}`);
      // Re-proven under lock; what the preview refused, the commit refuses too.
      if (reviewed.repack?.issues.length) {
        throw new Error(`แถว ${dedupedRows[0]?.row ?? "-"} • จัดช่วงบทใหม่ของนิยาย #${novelId} ไม่ได้: ${reviewed.repack.issues.join(" | ")}`);
      }
      const written: MultiNovelImportSummary["results"] = [];
      const drafts = await lockedDrafts(tx, plan.flatMap(({ target, row }) =>
        target && row.isPublished && !target.isPublished ? [target.id] : []));
      const published: number[] = [];
      /** The ZIP row behind each id in `published`, in the same order. */
      const publishedRows: number[] = [];
      /** The episode id written for each ZIP row - a transfer right is bound to it. */
      const episodeIdByRow = new Map<number, number>();
      const startedAt = new Date();
      for (const { row, target, title } of plan) {
        const data = {
          title, price: row.price, isFree: row.isFree, isPublished: row.isPublished,
          saleMode: "package" as const, content: row.content, contentFormat: row.contentFormat,
          description: row.description, sortOrder: row.sortOrder,
        };
        // Keep the spelling of an equivalent range, and never set fileUrl.
        const episodeNumber = target && normalizeEpisodeRange(target.episodeNumber) === normalizeEpisodeRange(row.episodeNumber)
          ? target.episodeNumber : row.episodeNumber;
        let episodeId: number;
        const eligible = captureWishlist && row.isPublished && isReaderOffer("package", row.price);
        const first = eligible && (!target || drafts.has(target.id));
        if (target) {
          await db.updateEpisode(target.id, { ...data, episodeNumber }, tx);
          episodeId = target.id;
        } else {
          episodeId = (await db.createEpisode({ ...data, novelId, episodeNumber }, tx)).id;
        }
        if (first) {
          published.push(episodeId);
          publishedRows.push(row.row);
        }
        episodeIdByRow.set(row.row, episodeId);
        written.push({
          row: row.row, novelId, episodeNumber, episodeId, preservedFileUrl: Boolean(target?.hasFile),
          action: target ? "updated" : "created",
          message: `${target ? "อัปเดต" : "สร้าง"} #${episodeId} • ${episodeNumber} • ${title}`,
        });
      }
      if (reviewed.repack) {
        await applyRepack(tx, {
          novelId, actorAdminId: actorUserId as number, reviewVersion: version as string, evaluation: reviewed.repack, episodeIdByRow,
        });
        // A realignment of chapters the novel already offered is not news: only
        // a package that brings chapters the novel never had is released.
        const news = new Set(reviewed.repack.digestRows);
        for (let index = published.length - 1; index >= 0; index--) {
          if (!news.has(publishedRows[index])) published.splice(index, 1);
        }
      }
      await publishImportDigest(tx, novelId, published, startedAt);
      return written;
    };
    try {
      // A realignment writes more, under more locks; like a checkout or a merge
      // it is retried on a confirmed deadlock victim, on a fresh transaction.
      const written = actorUserId != null
        ? await (repack
          ? retryEarningsDeadlock(() => withCatalogNovelWrite(actorUserId, novelId, apply))
          : withCatalogNovelWrite(actorUserId, novelId, apply))
        : await (await db.getDb())!.transaction(apply);
      for (const result of written) {
        results.push(result);
        successCount++;
        if (result.action === "updated") updatedCount++;
        else createdCount++;
        if (result.preservedFileUrl) preservedFileUrlCount++;
      }
    } catch (err) {
      const detail = err instanceof Error && /^(แถว |แพ็กหรือข้อมูล)/.test(err.message)
        ? err.message : "บันทึกไม่ได้ โปรดตรวจสิทธิ์และข้อมูลแพ็ก";
      for (const row of dedupedRows) {
        errors.push({ novelId, row: row.row, field: "episodeNumber", message: `ไม่ได้บันทึกเรื่อง #${novelId} • ${detail}` });
      }
    }
  }

  return {
    manifestFileName: "",
    totalRows: parsedRows.length,
    successCount,
    errorCount: errors.length,
    createdCount,
    updatedCount,
    preservedFileUrlCount,
    novelCount: rowsByNovel.size,
    errors,
    results,
  };
}

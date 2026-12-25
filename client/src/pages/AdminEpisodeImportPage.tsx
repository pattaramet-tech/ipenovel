import AdminLayout from "@/components/AdminLayout";
import { RepackPanel, type RepackSummary } from "./RepackPanel";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { trpc } from "@/lib/trpc";
import { toast } from "sonner";
import { useEffect, useRef, useState } from "react";
import { Upload, Loader2, AlertCircle, Download, Search, X } from "lucide-react";
import * as XLSX from "xlsx";
import { useAuth } from "@/_core/hooks/useAuth";
import { AdminPackageChapterSplitPanel } from "@/components/AdminPackageChapterSplitPanel";
import {
  createFileSelection,
  describeExistingEpisodes,
  planSpreadsheetImport,
  resolveExistingEpisodes,
  type FileSelection,
  type ParsedEpisode,
  type SpreadsheetImportMode,
} from "./adminEpisodeImport";

/**
 * One file counter per import section, the same object on every render
 * (IPE-APP-HEAP-01-R2). See createFileSelection.
 */
function useFileSelection(): FileSelection {
  const selection = useRef<FileSelection | null>(null);
  if (selection.current === null) selection.current = createFileSelection();
  return selection.current;
}

interface ValidationError {
  row: number;
  field: string;
  message: string;
}

interface NovelSearchResult {
  id: number;
  title: string;
  slug?: string | null;
  publicationStatus?: string | null;
  episodeCount?: number;
}

// Header name aliases (English and Thai)
const HEADER_ALIASES: Record<string, string> = {
  // episodeNumber
  episodenumber: "episodeNumber",
  episode_number: "episodeNumber",
  episodeno: "episodeNumber",
  "ตอนที่": "episodeNumber",

  // episodeTitle
  episodetitle: "episodeTitle",
  title: "episodeTitle",
  episode_title: "episodeTitle",
  "ชื่อตอน": "episodeTitle",

  // price
  price: "price",
  "ราคา": "price",

  // isFree
  isfree: "isFree",
  "ฟรี": "isFree",

  // isPublished
  ispublished: "isPublished",
  "เผยแพร่": "isPublished",

  // content
  content: "content",
  "เนื้อหา": "content",

  // sortOrder
  sortorder: "sortOrder",
  "ลำดับ": "sortOrder",

  // contentFormat
  contentformat: "contentFormat",
  "รูปแบบเนื้อหา": "contentFormat",

  // description
  description: "description",
  "คำอธิบาย": "description",

  // fileUrl
  fileurl: "fileUrl",
  "ลิงก์ไฟล์": "fileUrl",

  // saleMode
  salemode: "saleMode",
  sale_mode: "saleMode",
  "ประเภทการขาย": "saleMode",
  "ประเภท": "saleMode",
};

// Range-style episodeNumber like "1 - 50" or "436 - 508" - matches the
// backend's legacy saleMode fallback (resolveSaleMode in readerService.ts)
// so imports without an explicit saleMode column classify consistently with
// how the reader/store already treat existing rows.
const RANGE_EPISODE_NUMBER_PATTERN = /^\s*\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*$/;

const SALE_MODE_VALUE_ALIASES: Record<string, "chapter" | "package"> = {
  chapter: "chapter",
  "รายบท": "chapter",
  package: "package",
  "แพ็ก": "package",
  "แพ็กอ่านบนเว็บ": "package",
};

// Resolve a row's saleMode: explicit column value first (accepts English or
// Thai labels), otherwise fall back to legacy detection - a fileUrl or a
// range-style episodeNumber implies "package", everything else is "chapter".
// This mirrors resolveSaleMode() on the backend so imported data and
// backend-computed fallbacks never disagree.
const resolveImportSaleMode = (
  rawValue: string | undefined,
  episodeNumber: string,
  fileUrl: string
): "chapter" | "package" => {
  const normalized = (rawValue || "").toLowerCase().trim();
  const aliased = SALE_MODE_VALUE_ALIASES[normalized];
  if (aliased) return aliased;

  if (fileUrl && fileUrl.trim().length > 0) return "package";
  if (RANGE_EPISODE_NUMBER_PATTERN.test(episodeNumber)) return "package";
  return "chapter";
};

// Parse boolean values from various formats
const parseBoolean = (value: string | boolean | undefined, defaultValue: boolean): boolean => {
  if (typeof value === "boolean") return value;
  if (!value) return defaultValue;

  const str = String(value).toLowerCase().trim();
  return [
    "true",
    "yes",
    "y",
    "1",
    "ฟรี",
    "เผยแพร่",
    "published",
    "enable",
    "enabled",
  ].includes(str);
};

// Normalize header name to match our field names
const normalizeHeader = (header: string): string => {
  const cleaned = header.toLowerCase().trim();
  return HEADER_ALIASES[cleaned] || cleaned;
};

// Parse CSV with quoted field support
const parseCSVLine = (line: string): string[] => {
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
};

// Parse CSV file
const parseCSVData = (csv: string): Array<Record<string, string>> => {
  const lines = csv.split("\n").filter((line) => line.trim());
  if (lines.length < 2) {
    toast.error("CSV must have header and at least one row");
    return [];
  }

  const headerLine = parseCSVLine(lines[0]);
  const normalizedHeaders = headerLine.map(normalizeHeader);

  const result: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCSVLine(lines[i]);
    const row: Record<string, string> = {};

    for (let j = 0; j < normalizedHeaders.length; j++) {
      if (normalizedHeaders[j] && cols[j]) {
        row[normalizedHeaders[j]] = cols[j];
      }
    }

    if (Object.keys(row).length > 0) {
      result.push(row);
    }
  }

  return result;
};

// Parse XLSX file
const parseXLSXData = (arrayBuffer: ArrayBuffer): Array<Record<string, string>> => {
  try {
    const workbook = XLSX.read(arrayBuffer, { type: "array" });
    const firstSheet = workbook.SheetNames[0];
    if (!firstSheet) {
      toast.error("XLSX file has no sheets");
      return [];
    }

    const worksheet = workbook.Sheets[firstSheet];
    const jsonData = XLSX.utils.sheet_to_json(worksheet, {
      header: 1,
      blankrows: false,
    }) as (string | number | boolean)[][];

    if (jsonData.length < 2) {
      toast.error("XLSX must have header and at least one row");
      return [];
    }

    const headerRow = jsonData[0].map((h) =>
      normalizeHeader(String(h || ""))
    );

    const result: Array<Record<string, string>> = [];
    for (let i = 1; i < jsonData.length; i++) {
      const row: Record<string, string> = {};
      const rowData = jsonData[i];

      for (let j = 0; j < headerRow.length; j++) {
        if (headerRow[j] && rowData[j] != null && rowData[j] !== "") {
          row[headerRow[j]] = String(rowData[j]);
        }
      }

      if (Object.keys(row).length > 0) {
        result.push(row);
      }
    }

    return result;
  } catch (error) {
    console.error("XLSX parse error:", error);
    toast.error("Failed to parse XLSX file");
    return [];
  }
};

// Convert raw data to ParsedEpisode with validation
const convertToParsedEpisodes = (
  rawData: Array<Record<string, string>>
): { episodes: ParsedEpisode[]; errors: ValidationError[] } => {
  const episodes: ParsedEpisode[] = [];
  const errors: ValidationError[] = [];
  const seenNumbers = new Set<string>();

  for (let i = 0; i < rawData.length; i++) {
    const row = i + 2; // +1 for header, +1 for 1-based indexing
    const data = rawData[i];

    const episodeNumber = data.episodeNumber || "";
    const episodeTitle = data.episodeTitle || "";
    const priceStr = data.price || "0";
    const isFree = parseBoolean(data.isFree, false);
    const isPublished = parseBoolean(data.isPublished, true);
    const content = data.content || "";
    // Validate contentFormat is one of allowed values
    const validFormats = ["plain_text", "markdown", "html"];
    const contentFormat = (
      validFormats.includes((data.contentFormat || "").toLowerCase())
        ? data.contentFormat
        : "plain_text"
    ) as "plain_text" | "markdown" | "html";
    const description = data.description || "";
    const fileUrl = data.fileUrl || "";
    const sortOrderStr = data.sortOrder || "";
    const saleMode = resolveImportSaleMode(data.saleMode, episodeNumber, fileUrl);

    // Validate required fields
    if (!episodeNumber) {
      errors.push({
        row,
        field: "episodeNumber",
        message: "Episode number is required",
      });
      continue;
    }

    if (!episodeTitle) {
      errors.push({
        row,
        field: "episodeTitle",
        message: "Episode title is required",
      });
      continue;
    }

    // Validate price
    const price = isNaN(parseFloat(priceStr)) ? "0" : priceStr;
    if (!isFree && (!price || parseFloat(price) <= 0)) {
      errors.push({
        row,
        field: "price",
        message: "Paid episodes must have a price > 0",
      });
      continue;
    }

    // Check for duplicates in file
    if (seenNumbers.has(episodeNumber)) {
      errors.push({
        row,
        field: "episodeNumber",
        message: `Duplicate episode number "${episodeNumber}" in file`,
      });
      continue;
    }
    seenNumbers.add(episodeNumber);

    // Parse sortOrder
    let sortOrder: number | undefined;
    if (sortOrderStr) {
      const parsed = parseInt(sortOrderStr, 10);
      if (!isNaN(parsed)) {
        sortOrder = parsed;
      }
    } else {
      // Auto-fill sortOrder from episodeNumber if it's numeric
      const numericEp = parseInt(episodeNumber, 10);
      if (!isNaN(numericEp) && numericEp > 0) {
        sortOrder = numericEp;
      }
    }

    episodes.push({
      episodeNumber,
      episodeTitle,
      price,
      isFree,
      isPublished,
      content,
      contentFormat,
      description,
      fileUrl,
      sortOrder,
      saleMode,
    });
  }

  return { episodes, errors };
};

// Generate XLSX template
const generateXLSXTemplate = () => {
  const templateData = [
    {
      episodeNumber: "001",
      episodeTitle: "ตอนที่ 1 เริ่มต้น",
      saleMode: "chapter",
      price: "0",
      isFree: "true",
      isPublished: "true",
      content: "เนื้อหาตอนที่ 1...",
      contentFormat: "plain_text",
      description: "ตอนเปิดฟรี",
      fileUrl: "",
    },
    {
      episodeNumber: "002",
      episodeTitle: "ตอนที่ 2 เงื่อนไข",
      saleMode: "chapter",
      price: "5",
      isFree: "false",
      isPublished: "true",
      content: "เนื้อหาตอนที่ 2...",
      contentFormat: "plain_text",
      description: "ตอนขาย",
      fileUrl: "",
    },
    {
      episodeNumber: "1 - 50",
      episodeTitle: "แพ็กบทที่ 1 - 50",
      saleMode: "package",
      price: "99",
      isFree: "false",
      isPublished: "true",
      content: "เนื้อหารวมบทที่ 1 ถึง 50...",
      contentFormat: "plain_text",
      description: "แพ็กอ่านบนเว็บ",
      fileUrl: "",
    },
  ];

  const worksheet = XLSX.utils.json_to_sheet(templateData);
  worksheet["!cols"] = [
    { wch: 12 },
    { wch: 25 },
    { wch: 12 },
    { wch: 10 },
    { wch: 10 },
    { wch: 12 },
    { wch: 30 },
    { wch: 15 },
    { wch: 20 },
    { wch: 25 },
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Episodes");
  XLSX.writeFile(workbook, "episode_template.xlsx");
  toast.success("Template downloaded!");
};

// Read a File as a base64 data URL string (browser-side), for sending
// binary uploads (zip) through a tRPC mutation as a plain string - mirrors
// the fileBase64 pattern already used elsewhere in this project (e.g.
// payment slip uploads).
function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * After any import on this page, everything that shows the novel's episodes is
 * out of date - the spreadsheet tab's duplicate list first of all: it decides
 * whether a file row is new, so a list from before an import would send that
 * import's rows to create again (IPE-APP-HEAP-01-R1). Without a novelId (a
 * multi-novel ZIP) every table of contents is refreshed.
 */
async function invalidateEpisodeQueries(utils: ReturnType<typeof trpc.useUtils>, novelId?: number) {
  try {
    await Promise.all([
      utils.admin.getAllEpisodes.invalidate(),
      utils.admin.novels.list.invalidate(),
      utils.admin.novels.managementPage.invalidate(),
      utils.admin.episodes.list.invalidate(),
      utils.novels.episodes.invalidate(novelId === undefined ? undefined : { novelId }),
    ]);
  } catch (error) {
    // The import itself is done and was reported. If the refetch fails, the
    // spreadsheet list is left in its error state, which keeps its Import
    // closed until a retry succeeds - it can never fall back to an empty list.
    console.error("Import finished, but refreshing the episode lists failed:", error);
  }
}

// Import a large "package" (multi-chapter, web-read-only) episode set from a
// ZIP: manifest.xlsx/manifest.csv for metadata + separate .txt files for
// content, so a 50-100 chapter package never has to fit in a single xlsx
// cell. Validates via a dryRun call first (Step 2 preview) before the admin
// confirms the real import (Step 3).
function PackageZipImportSection({ novelId }: { novelId: number | undefined }) {
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [mode, setMode] = useState<"create_only" | "upsert">("upsert");
  // Package + chapters mode: split flagged packages into chapter rows.
  const [packageWithChapters, setPackageWithChapters] = useState(false);
  const [preview, setPreview] = useState<any>(null);
  const [result, setResult] = useState<any>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const files = useFileSelection();

  const importMutation = trpc.admin.episodes.importPackageZip.useMutation();
  const utils = trpc.useUtils();

  const handleZipUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".zip")) {
      toast.error("กรุณาอัปโหลดไฟล์ .zip เท่านั้น");
      return;
    }
    // From here on the screen shows this ZIP: a job still running for the
    // previous one must not write here when it finishes.
    files.select();
    setZipFile(file);
    setPreview(null);
    setResult(null);
  };

  const handleValidate = async () => {
    if (!novelId) {
      toast.error("กรุณาเลือกนิยายก่อน");
      return;
    }
    if (!zipFile) {
      toast.error("กรุณาอัปโหลดไฟล์ zip ก่อน");
      return;
    }

    const selection = files.current();
    setIsValidating(true);
    setResult(null);
    try {
      const zipBase64 = await readFileAsBase64(zipFile);
      const response = await importMutation.mutateAsync({ novelId, zipBase64, mode, dryRun: true, packageWithChapters });
      // Another ZIP was picked while this one was read and checked: this
      // preview is not what the screen shows now.
      if (!files.isCurrent(selection)) return;
      setPreview(response);
      if (response.errorCount > 0) {
        toast.error(`พบ ${response.errorCount} แถวที่มีปัญหา`);
      } else {
        toast.success(`ตรวจสอบผ่าน ${response.validRows} แพ็ก พร้อม import`);
      }
    } catch (error: any) {
      toast.error(error?.message || "ตรวจสอบไฟล์ล้มเหลว");
    } finally {
      setIsValidating(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!novelId || !zipFile) return;

    const selection = files.current();
    setIsImporting(true);
    try {
      const zipBase64 = await readFileAsBase64(zipFile);
      const response = await importMutation.mutateAsync({ novelId, zipBase64, mode, dryRun: false, packageWithChapters });
      // The import happened and is reported either way. The result card and
      // the cleared preview belong to this screen only while it still shows
      // this ZIP.
      if (files.isCurrent(selection)) {
        setResult(response);
        setPreview(null);
      }
      toast.success(`Import complete: ${response.successCount} สำเร็จ, ${response.errorCount} error`);
      await invalidateEpisodeQueries(utils, novelId);
    } catch (error: any) {
      toast.error(error?.message || "Import ล้มเหลว");
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <>
      <Card className="p-6">
        <h3 className="font-semibold mb-2">Step 1: Upload Package ZIP</h3>
        <p className="text-sm text-slate-600 mb-4">
          อัปโหลด zip ที่มี manifest.xlsx/manifest.csv และไฟล์ .txt แยกตามแพ็ก สำหรับนำเข้าแพ็กอ่านบนเว็บ
        </p>

        <div className="border-2 border-dashed rounded-lg p-6 text-center">
          <input
            type="file"
            accept=".zip"
            onChange={handleZipUpload}
            className="hidden"
            id="zip-upload"
          />
          <label htmlFor="zip-upload" className="cursor-pointer">
            <Upload className="w-8 h-8 mx-auto mb-2 text-muted-foreground" />
            <p className="text-sm text-slate-600">
              {zipFile ? zipFile.name : "คลิกเพื่ออัปโหลดไฟล์ .zip"}
            </p>
          </label>
        </div>

        <div className="mt-4 text-xs text-slate-500 space-y-2">
          <p className="font-semibold">โครงสร้าง zip ที่รองรับ:</p>
          <pre className="bg-slate-50 p-2 rounded border overflow-x-auto whitespace-pre">{`import_package.zip
├── manifest.xlsx (หรือ manifest.csv)
└── contents/
    ├── 001-050.txt
    └── 051-100.txt`}</pre>
          <p className="font-semibold">Manifest columns:</p>
          <p>
            episodeNumber, episodeTitle, price, isFree, isPublished, saleMode,
            contentFile, contentFormat, sortOrder, description
          </p>
          <p>
            {packageWithChapters
              ? "โหมดแพ็ก + รายบท: ใส่ splitChapters=true, chapterPrice, publishChapters ในแถวแพ็ก และแถว saleMode=chapter ต้องมีเนื้อหาตรงกับบทในไฟล์แพ็ก"
              : "saleMode ควรเป็น package เสมอ - import นี้รองรับเฉพาะแพ็กอ่านบนเว็บ ไม่รองรับรายบท"}
          </p>
        </div>

        <label className="mt-4 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={packageWithChapters}
            onChange={(e) => {
              setPackageWithChapters(e.target.checked);
              setPreview(null);
            }}
          />
          โหมดแพ็ก + รายบท (แบ่งแพ็กเป็นรายบทหลังนำเข้า)
        </label>

        <div className="mt-4">
          <Label className="mb-2 block">Import Mode</Label>
          <div className="space-y-2">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                checked={mode === "upsert"}
                onChange={() => setMode("upsert")}
              />
              <span className="text-sm">
                แนะนำ: Sync/Upsert - ถ้าแพ็กเลขเดิมมีอยู่แล้ว ระบบจะเติมเนื้อหาเข้าแพ็กเดิม
                เพื่อรักษาสิทธิ์ลูกค้าที่ซื้อไว้ (คงไฟล์เดิมและ episodeId เดิม)
              </span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                checked={mode === "create_only"}
                onChange={() => setMode("create_only")}
              />
              <span className="text-sm">Create only - ใช้เมื่อมั่นใจว่าไม่มีแพ็กเลขนี้อยู่แล้ว (ถ้าซ้ำ จะขึ้น error)</span>
            </label>
          </div>
        </div>

        <Button
          onClick={handleValidate}
          disabled={!novelId || !zipFile || isValidating}
          className="w-full mt-6"
        >
          {isValidating ? (
            <>
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              กำลังตรวจสอบ...
            </>
          ) : (
            "ตรวจสอบไฟล์ (Preview)"
          )}
        </Button>
      </Card>

      {preview && (
        <Card className="p-4">
          <h3 className="font-semibold mb-1">Step 2: Preview Diff</h3>
          <p className="text-xs text-muted-foreground mb-4">
            แสดงสิ่งที่จะเกิดขึ้นจริงถ้ากด Import (โหมด: {preview.mode === "upsert" ? "Sync/Upsert" : "Create only"}) - ยังไม่มีการเขียนข้อมูลใด ๆ ในขั้นตอนนี้
          </p>

          <div className="grid grid-cols-4 gap-3 mb-3 text-center">
            <div>
              <p className="text-2xl font-bold">{preview.totalRows}</p>
              <p className="text-xs text-muted-foreground">ทั้งหมด</p>
            </div>
            <div>
              <p className="text-2xl font-bold text-blue-600">{preview.updateCount}</p>
              <p className="text-xs text-muted-foreground">อัปเดตแพ็กเดิม</p>
            </div>
            <div>
              <p className="text-2xl font-bold text-green-600">{preview.createCount}</p>
              <p className="text-xs text-muted-foreground">สร้างใหม่</p>
            </div>
            <div>
              <p className="text-2xl font-bold text-red-600">{preview.errorCount}</p>
              <p className="text-xs text-muted-foreground">Error</p>
            </div>
          </div>

          <div className="grid grid-cols-4 gap-3 mb-4 text-center text-xs">
            <div className="p-2 rounded bg-slate-50">
              <p className="font-semibold">{preview.preservedFileUrlCount}</p>
              <p className="text-muted-foreground">คงไฟล์เดิมไว้</p>
            </div>
            <div className="p-2 rounded bg-slate-50">
              <p className="font-semibold">{preview.duplicateRangeCount}</p>
              <p className="text-muted-foreground">เลขตอนซ้ำในไฟล์</p>
            </div>
            <div className="p-2 rounded bg-slate-50">
              <p className="font-semibold">{preview.ambiguousMatchCount}</p>
              <p className="text-muted-foreground">Match ได้หลายรายการ</p>
            </div>
            <div className="p-2 rounded bg-slate-50">
              <p className="font-semibold">{preview.missingContentFileCount}</p>
              <p className="text-muted-foreground">ไม่พบไฟล์เนื้อหา</p>
            </div>
          </div>

          {preview.rows.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b bg-slate-50">
                    <th className="text-left py-2 px-2">Row</th>
                    <th className="text-left py-2 px-2">Episode #</th>
                    <th className="text-left py-2 px-2">Normalized</th>
                    <th className="text-left py-2 px-2">Title</th>
                    <th className="text-left py-2 px-2">Matched ID</th>
                    <th className="text-left py-2 px-2">fileUrl เดิม?</th>
                    <th className="text-left py-2 px-2">content ใหม่?</th>
                    <th className="text-left py-2 px-2">Action</th>
                    <th className="text-left py-2 px-2">คงไฟล์เดิม?</th>
                    <th className="text-left py-2 px-2">Message</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((row: any) => {
                    const isError = String(row.action).startsWith("error_");
                    const isUpdate = row.action === "update_existing";
                    return (
                      <tr
                        key={row.row}
                        className={`border-b hover:bg-slate-50 ${isError ? "bg-red-50/60" : isUpdate ? "bg-blue-50/60" : ""}`}
                      >
                        <td className="py-2 px-2 text-muted-foreground">{row.row}</td>
                        <td className="py-2 px-2 font-medium">{row.rawEpisodeNumber || "-"}</td>
                        <td className="py-2 px-2 text-muted-foreground">{row.normalizedRange || "-"}</td>
                        <td className="py-2 px-2">{row.episodeTitle || "-"}</td>
                        <td className="py-2 px-2">{row.matchedEpisodeId ?? "-"}</td>
                        <td className="py-2 px-2">{row.currentFileUrlExists ? "มี" : "-"}</td>
                        <td className="py-2 px-2">{row.incomingContentExists ? "มี" : "-"}</td>
                        <td className="py-2 px-2">
                          <span
                            className={`inline-block px-2 py-0.5 rounded font-medium ${
                              isError
                                ? "bg-red-100 text-red-800"
                                : isUpdate
                                  ? "bg-blue-100 text-blue-800"
                                  : "bg-green-100 text-green-800"
                            }`}
                          >
                            {row.action}
                          </span>
                        </td>
                        <td className="py-2 px-2">{row.preserveFileUrl ? "ใช่" : "-"}</td>
                        <td className="py-2 px-2 text-muted-foreground max-w-xs">{row.message}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <Button
            onClick={handleConfirmImport}
            disabled={preview.validRows === 0 || isImporting}
            className="w-full mt-6"
          >
            {isImporting ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                กำลัง Import...
              </>
            ) : (
              `Import (${preview.updateCount} update, ${preview.createCount} create)`
            )}
          </Button>
        </Card>
      )}

      {preview?.chapterSplit && (
        <Card className="p-4">
          <h3 className="font-semibold mb-2">การแบ่งรายบท</h3>
          {preview.chapterSplit.errors.length > 0 ? (
            <div className="p-3 bg-red-50 border border-red-200 rounded max-h-48 overflow-y-auto">
              {preview.chapterSplit.errors.map((err: any, idx: number) => (
                <p key={idx} className="text-sm text-red-800">
                  Row {err.row}: {err.message}
                </p>
              ))}
              <p className="text-xs text-red-700 mt-2">ต้องแก้ทุกข้อก่อน Import จึงจะทำงาน (ระบบจะไม่นำเข้าอะไรเลยถ้ามี error)</p>
            </div>
          ) : (
            preview.chapterSplit.previews.map((p: any) => (
              <p key={p.row} className="text-sm">
                Row {p.row} · แพ็ก {p.preview.episodeNumber}: {p.preview.split.chapterCount} บท · สร้างใหม่{" "}
                {p.preview.counts.create} · มีอยู่แล้ว {p.preview.counts.keep}
                {p.preview.issues.length > 0 ? ` · ปัญหา: ${p.preview.issues.map((i: any) => i.message).join("; ")}` : ""}
              </p>
            ))
          )}
        </Card>
      )}

      {result && (
        <Card className="p-4 bg-green-50 border-green-200">
          <h3 className="font-semibold mb-2">Import เสร็จสิ้น</h3>
          <p className="text-sm">
            ทั้งหมด {result.totalRows} แถว · สำเร็จ {result.successCount} · error {result.errorCount}
          </p>
          <p className="text-sm mt-1">
            สร้างใหม่ {result.createdCount ?? 0} · อัปเดตแพ็กเดิม {result.updatedCount ?? 0} ·
            คงไฟล์เดิมไว้ {result.preservedFileUrlCount ?? 0}
          </p>
          {result.results?.length > 0 && (
            <div className="mt-3 p-3 bg-white border rounded max-h-48 overflow-y-auto">
              {result.results.map((r: any, idx: number) => (
                <p key={idx} className="text-sm text-slate-700">
                  {r.message}
                </p>
              ))}
            </div>
          )}
          {result.errors.length > 0 && (
            <div className="mt-3 p-3 bg-red-50 border border-red-200 rounded max-h-40 overflow-y-auto">
              {result.errors.map((err: any, idx: number) => (
                <p key={idx} className="text-sm text-red-800">
                  Row {err.row}: {err.field} - {err.message}
                </p>
              ))}
            </div>
          )}
          {result.chapterSplitResults?.length > 0 && (
            <div className="mt-3 p-3 bg-white border rounded max-h-48 overflow-y-auto">
              {result.chapterSplitResults.map((r: any, idx: number) => (
                <p key={idx} className={`text-sm ${r.applied ? "text-slate-700" : "text-amber-700"}`}>
                  Row {r.row} · แพ็ก {r.episodeNumber}: {r.message}
                </p>
              ))}
            </div>
          )}
        </Card>
      )}
    </>
  );
}

// One row of the multi-novel preview table (mirrors the backend's
// MultiNovelImportPreviewRow shape from packageZipImportService.ts).
interface ExistingPack {
  id: number;
  episodeNumber: string;
  title: string;
  price: string;
  isFree: boolean;
  isPublished: boolean;
  archived: boolean;
}

type PackEdit = { novelId: number; episodeId?: number; title?: string };

interface MultiNovelPreviewRow {
  matchedEpisodeId?: number | null;
  candidates?: number[];
  archivedMatches?: number;
  losesChapters?: boolean;
  row: number;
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
  action: string;
  message: string;
}

// Small debounced novel-search dropdown used to manually resolve one
// not_found/ambiguous title group in the multi-novel preview, without
// editing the ZIP. Mirrors the top-level "เลือกนิยาย" search box's UX.
function NovelOverridePicker({
  initialQuery,
  onSelect,
}: {
  initialQuery: string;
  onSelect: (novel: { id: number; title: string }) => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [debounced, setDebounced] = useState(initialQuery);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const handle = setTimeout(() => setDebounced(query.trim()), 300);
    return () => clearTimeout(handle);
  }, [query]);

  const { data: results, isFetching } = trpc.admin.novels.list.useQuery(
    { q: debounced || undefined, limit: 20 },
    { enabled: open }
  );

  return (
    <div className="relative">
      <Input
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        placeholder="ค้นหานิยายเพื่อจับคู่เอง..."
        className="h-8 text-xs"
      />
      {open && (
        <div className="absolute z-10 mt-1 w-full max-w-xs border rounded-md bg-white shadow-lg max-h-56 overflow-y-auto">
          {isFetching ? (
            <div className="p-2 text-xs text-slate-500 flex items-center gap-1">
              <Loader2 className="w-3 h-3 animate-spin" /> กำลังค้นหา...
            </div>
          ) : (results?.length ?? 0) === 0 ? (
            <p className="p-2 text-xs text-slate-500">ไม่พบนิยาย</p>
          ) : (
            (results as NovelSearchResult[]).map((novel) => (
              <button
                type="button"
                key={novel.id}
                className="w-full text-left px-2 py-1.5 text-xs hover:bg-slate-50"
                onClick={() => {
                  onSelect({ id: novel.id, title: novel.title });
                  setOpen(false);
                  setQuery(novel.title);
                }}
              >
                <span className="font-medium">{novel.title}</span>{" "}
                <span className="text-slate-400">#{novel.id}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

// Import a single ZIP containing packages for MANY novels at once - each row
// declares its own novelId or novel title, matched server-side against the
// admin novel list (exact match only, no fuzzy auto-import). Does not
// require selecting a novel up front, unlike PackageZipImportSection above.
function MultiNovelPackageZipImportSection({ isAdmin }: { isAdmin: boolean }) {
  const [repackIds, setRepackIds] = useState<number[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const repack = repackIds.length > 0 ? { repackNovelIds: repackIds } : {};
  const resetRepack = () => {
    setRepackIds([]);
    setConfirmed(false);
  };
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [mode, setMode] = useState<"create_only" | "upsert">("upsert");
  const [preview, setPreview] = useState<any>(null);
  const [result, setResult] = useState<any>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [overrideMap, setOverrideMap] = useState<Record<string, number>>({});
  const files = useFileSelection();
  const [edits, setEdits] = useState<Record<number, PackEdit>>({});
  const [dirty, setDirty] = useState(false);

  const editPack = (row: MultiNovelPreviewRow, changes: Partial<PackEdit>) => {
    if (!row.matchedNovelId) return;
    setEdits(prev => ({
      ...prev, [row.row]: { ...prev[row.row], novelId: row.matchedNovelId!, ...changes },
    }));
    setDirty(true);
  };

  const changeMode = (value: typeof mode) => {
    setMode(value);
    setPreview(null);
    setEdits({});
    resetRepack();
    setDirty(false);
  };

  const importMutation = trpc.admin.episodes.importMultiNovelPackageZip.useMutation();
  const utils = trpc.useUtils();

  const handleZipUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Allow selecting the corrected ZIP again even if the filename is unchanged.
    e.target.value = "";
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".zip")) {
      toast.error("กรุณาอัปโหลดไฟล์ .zip เท่านั้น");
      return;
    }
    // From here on the screen shows this ZIP: a job still running for the
    // previous one must not write here when it finishes.
    files.select();
    setZipFile(file);
    setPreview(null);
    setResult(null);
    setOverrideMap({});
    setEdits({});
    resetRepack();
    setDirty(false);
  };

  const runPreview = async (currentOverrideMap: Record<string, number>) => {
    if (!zipFile) {
      toast.error("กรุณาอัปโหลดไฟล์ zip ก่อน");
      return;
    }

    const selection = files.current();
    if (Object.values(edits).some(edit => edit.title != null && !edit.title.trim())) {
      toast.error("กรอกชื่อแพ็กให้ครบก่อนตรวจสอบ");
      return;
    }
    setIsValidating(true);
    setConfirmed(false);
    setDirty(true);
    setResult(null);
    try {
      const zipBase64 = await readFileAsBase64(zipFile);
      const response = await importMutation.mutateAsync({
        zipBase64,
        mode,
        dryRun: true,
        packReview: { edits, ...repack },
        novelIdOverrideMap: Object.keys(currentOverrideMap).length > 0 ? currentOverrideMap : undefined,
      });
      // Another ZIP was picked while this one was read and checked: this
      // preview is not what the screen shows now.
      if (!files.isCurrent(selection)) return;
      setPreview(response);
      setDirty(false);
      if (response.errorCount > 0) {
        toast.error(`พบ ${response.errorCount} แถวที่มีปัญหา จาก ${response.novelCount} นิยาย`);
      } else {
        toast.success(`ตรวจสอบผ่าน ${response.validRows} แพ็ก จาก ${response.novelCount} นิยาย พร้อม import`);
      }
    } catch (error: any) {
      toast.error(error?.message || "ตรวจสอบไฟล์ล้มเหลว");
    } finally {
      setIsValidating(false);
    }
  };

  const handleValidate = () => runPreview(overrideMap);

  const handleSelectOverride = (title: string, novel: { id: number; title: string }) => {
    const next = { ...overrideMap, [title]: novel.id };
    setOverrideMap(next);
    runPreview(next);
  };

  const handleConfirmImport = async () => {
    if (!zipFile || !preview || dirty || isValidating || isImporting || hasBlockingErrors || needsConfirmation) return;

    const selection = files.current();
    setIsImporting(true);
    try {
      const zipBase64 = await readFileAsBase64(zipFile);
      const response = await importMutation.mutateAsync({
        zipBase64,
        mode,
        dryRun: false,
        packReview: { edits, versions: preview.versions, ...repack },
        novelIdOverrideMap: Object.keys(overrideMap).length > 0 ? overrideMap : undefined,
      });
      // The import happened and is reported either way. The result card and
      // the cleared preview belong to this screen only while it still shows
      // this ZIP.
      if (files.isCurrent(selection)) {
        setResult(response);
        setPreview(null);
        setEdits({});
        resetRepack();
      }
      const notify = response.errorCount ? toast.error : toast.success;
      notify(
        `Import complete: ${response.successCount} สำเร็จ จาก ${response.novelCount} นิยาย, ${response.errorCount} error`
      );
      await invalidateEpisodeQueries(utils);
    } catch (error: any) {
      if (files.isCurrent(selection) && repackIds.length) {
        setDirty(true);
        setConfirmed(false);
      }
      toast.error(error?.message || "Import ล้มเหลว");
    } finally {
      setIsImporting(false);
    }
  };

  const packages: Record<number, ExistingPack[]> = preview?.packages ?? {};
  const previewRows: MultiNovelPreviewRow[] = preview?.rows ?? [];
  // Distinct title text for rows that still need a manual mapping - grouped
  // so the admin resolves one dropdown per title, not one per row.
  const unresolvedTitles = Array.from(
    new Set(
      previewRows
        .filter((r) => r.novelMatchStatus === "ambiguous" || r.novelMatchStatus === "not_found")
        .map((r) => r.novelMatchTitle || r.novelTitle || "")
        .filter((t) => t.trim().length > 0)
    )
  );
  const reports: Record<number, RepackSummary> = preview?.repacks ?? {};
  const unavailable = repackIds.filter(id =>
    !packages[id]?.some(p => !p.archived) || !previewRows.some(r => r.matchedNovelId === id)
  );
  const hasBlockingErrors = unavailable.length > 0 || previewRows.some(r => String(r.action).startsWith("error_"))
    || preview?.errorCount > 0
    || repackIds.some(id => !isAdmin || mode !== "upsert" || !reports[id] || reports[id].issues.length > 0
      || !preview?.versions?.[id] || reports[id].newCount !== previewRows.filter(r => r.matchedNovelId === id).length);
  const needsConfirmation = repackIds.length > 0 && !confirmed;

  const toggleRepack = (id: number, checked: boolean) => {
    setRepackIds(prev => checked ? [...prev, id] : prev.filter(n => n !== id));
    // Repack plans the full novel. Per-row target choices cannot be carried across modes.
    setEdits(prev => Object.fromEntries(Object.entries(prev).flatMap(([row, edit]) => {
      if (edit.novelId !== id) return [[row, edit]];
      return edit.title == null ? [] : [[row, { novelId: id, title: edit.title }]];
    })));
    setConfirmed(false);
    setDirty(true);
  };

  return (
    <>
      <Card className="p-6">
        <h3 className="font-semibold mb-2">Step 1: Upload Multi-Novel Package ZIP</h3>
        <p className="text-sm text-slate-600 mb-4">
          อัปโหลด zip เดียวที่รวมแพ็กของหลายนิยาย ระบบจะจับคู่นิยายให้อัตโนมัติจาก novelId หรือชื่อเรื่องในแต่ละแถว
          ไม่ต้องเลือกนิยายก่อน
        </p>

        <div className="border-2 border-dashed rounded-lg p-6 text-center">
          <input
            type="file"
            accept=".zip"
            onChange={handleZipUpload}
            className="hidden"
            id="multi-zip-upload"
          />
          <label htmlFor="multi-zip-upload" className="cursor-pointer">
            <Upload className="w-8 h-8 mx-auto mb-2 text-muted-foreground" />
            <p className="text-sm text-slate-600">
              {zipFile ? zipFile.name : "คลิกเพื่ออัปโหลดไฟล์ .zip"}
            </p>
          </label>
        </div>

        <div className="mt-4 text-xs text-slate-500 space-y-2">
          <p className="font-semibold">โครงสร้าง zip ที่รองรับ:</p>
          <pre className="bg-slate-50 p-2 rounded border overflow-x-auto whitespace-pre">{`multi_import_package.zip
├── manifest.xlsx (หรือ manifest.csv)
└── contents/
    ├── onepiece-female/001-080.txt
    └── naruto-normal/001-050.txt`}</pre>
          <p className="font-semibold">Manifest columns:</p>
          <p>
            novelId / novelTitle / novelMatchTitle, episodeNumber, episodeTitle, price, isFree,
            isPublished, saleMode, contentFile, contentFormat, sortOrder, description
          </p>
          <p>
            แต่ละแถวต้องระบุ novelId หรือ novelTitle/novelMatchTitle อย่างน้อยหนึ่งอย่าง - ระบบจับคู่แบบ exact match
            เท่านั้น ไม่มีการเดา (fuzzy match) ให้ import อัตโนมัติ
          </p>
        </div>

        <div className="mt-4">
          <Label className="mb-2 block">Import Mode</Label>
          <div className="space-y-2">
            <label className="flex items-center gap-2">
              <input type="radio" checked={mode === "upsert"} disabled={isValidating || isImporting} onChange={() => changeMode("upsert")} />
              <span className="text-sm">
                แนะนำ: Sync/Upsert - ถ้าแพ็กเลขเดิมมีอยู่แล้วในนิยายนั้น ระบบจะเติมเนื้อหาเข้าแพ็กเดิม (คงไฟล์เดิมและ
                episodeId เดิม)
              </span>
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" checked={mode === "create_only"} disabled={isValidating || isImporting} onChange={() => changeMode("create_only")} />
              <span className="text-sm">Create only - ใช้เมื่อมั่นใจว่าไม่มีแพ็กเลขนี้อยู่แล้วในนิยายนั้น</span>
            </label>
          </div>
        </div>

        <Button onClick={handleValidate} disabled={!zipFile || isValidating || (isImporting && !!preview)} className="w-full mt-6">
          {isValidating ? (
            <>
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              กำลังตรวจสอบ...
            </>
          ) : (
            "ตรวจสอบไฟล์ (Preview)"
          )}
        </Button>
      </Card>

      {preview && (
        <Card className="p-4">
          <h3 className="font-semibold mb-1">Step 2: Preview Diff</h3>
          <p className="text-xs text-muted-foreground mb-4">
            แสดงสิ่งที่จะเกิดขึ้นจริงถ้ากด Import (โหมด: {preview.mode === "upsert" ? "Sync/Upsert" : "Create only"}) -
            ยังไม่มีการเขียนข้อมูลใด ๆ ในขั้นตอนนี้
          </p>

          <div className="grid grid-cols-3 sm:grid-cols-6 gap-3 mb-3 text-center">
            <div>
              <p className="text-2xl font-bold">{preview.totalRows}</p>
              <p className="text-xs text-muted-foreground">ทั้งหมด</p>
            </div>
            <div>
              <p className="text-2xl font-bold">{preview.novelCount}</p>
              <p className="text-xs text-muted-foreground">นิยาย</p>
            </div>
            <div>
              <p className="text-2xl font-bold text-blue-600">{preview.updateCount}</p>
              <p className="text-xs text-muted-foreground">อัปเดตแพ็กเดิม</p>
            </div>
            <div>
              <p className="text-2xl font-bold text-green-600">{preview.createCount}</p>
              <p className="text-xs text-muted-foreground">สร้างใหม่</p>
            </div>
            <div>
              <p className="text-2xl font-bold text-red-600">{preview.errorCount}</p>
              <p className="text-xs text-muted-foreground">Error</p>
            </div>
            <div>
              <p className="text-2xl font-bold">{preview.preservedFileUrlCount}</p>
              <p className="text-xs text-muted-foreground">คงไฟล์เดิมไว้</p>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4 text-center text-xs">
            <div className="p-2 rounded bg-slate-50">
              <p className="font-semibold">{preview.duplicateRangeCount}</p>
              <p className="text-muted-foreground">เลขตอนซ้ำในนิยายเดียวกัน</p>
            </div>
            <div className="p-2 rounded bg-slate-50">
              <p className="font-semibold">{preview.ambiguousMatchCount}</p>
              <p className="text-muted-foreground">แพ็กตรงกันหลายรายการ</p>
            </div>
            <div className="p-2 rounded bg-slate-50">
              <p className="font-semibold">{preview.novelAmbiguousCount}</p>
              <p className="text-muted-foreground">ชื่อนิยาย match หลายเรื่อง</p>
            </div>
            <div className="p-2 rounded bg-slate-50">
              <p className="font-semibold">{preview.novelNotFoundCount}</p>
              <p className="text-muted-foreground">ไม่พบนิยาย</p>
            </div>
          </div>

          {unavailable.map(id => (
            <div key={id} role="alert" className="mb-3 rounded border border-red-300 p-3 text-sm">
              ไม่พบแพ็กที่เลือกไว้สำหรับ Repack เรื่อง #{id} กรุณาตรวจการจับคู่เรื่องอีกครั้ง
              <Button variant="outline" className="ml-2" disabled={isValidating || isImporting}
                onClick={() => toggleRepack(id, false)}>ยกเลิก Repack เรื่องนี้</Button>
            </div>
          ))}
          {isAdmin && mode === "upsert" && Object.entries(packages).map(([key, packs]) => {
            const id = Number(key);
            const existing = packs.filter(p => !p.archived);
            const incoming = previewRows.filter(r => r.matchedNovelId === id);
            if (!existing.length || !incoming.length) return null;
            return (
              <RepackPanel
                key={key}
                id={id}
                title={incoming[0].matchedNovelTitle ?? ""}
                before={existing.map(p => p.episodeNumber)}
                after={incoming.map(r => r.rawEpisodeNumber || "—")}
                checked={repackIds.includes(id)}
                disabled={isValidating || isImporting}
                pending={dirty}
                summary={reports[id]}
                onChange={checked => toggleRepack(id, checked)}
              />
            );
          })}
          {Object.entries(packages).map(([id, packs]) => {
            if (!packs.length) return null;
            const novel = previewRows.find(row => row.matchedNovelId === Number(id));
            return (
              <details className="mb-2 rounded border bg-white text-sm" key={id}>
                <summary className="cursor-pointer px-3 py-2 font-medium">
                  {novel?.matchedNovelTitle} #{id} · แพ็กเดิม {packs.length} แพ็ก
                </summary>
                <ul className="max-h-52 overflow-y-auto divide-y px-3 text-xs">
                  {packs.slice().sort((a, b) => a.episodeNumber.localeCompare(b.episodeNumber, "th", { numeric: true })).map(p => (
                    <li key={p.id} className="flex flex-wrap gap-x-3 py-2">
                      <strong>{p.episodeNumber}</strong>
                      <span className="flex-1">{p.title}</span>
                      <span>{p.archived ? "เก็บสิทธิ์เดิม · ห้ามทับ" : p.isFree ? "ฟรี" : "฿" + p.price}</span>
                      <span>{p.isPublished ? "เผยแพร่" : "ฉบับร่าง"} · #{p.id}</span>
                    </li>
                  ))}
                </ul>
              </details>
            );
          })}
          <p className="my-3 text-xs text-slate-600">
            แก้ชื่อแพ็กในตารางได้ หากช่วงเปลี่ยนให้เลือกแพ็กเดิมที่จะรับเนื้อหาและช่วงบทใหม่ ระบบจะคง ID และไฟล์เดิม
          </p>

          {unresolvedTitles.length > 0 && !isValidating && !isImporting && (
            <div className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded">
              <div className="flex gap-2 mb-2">
                <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <p className="text-sm font-semibold text-amber-900">
                  พบชื่อนิยายที่จับคู่ไม่ได้ {unresolvedTitles.length} รายการ - เลือกนิยายด้วยตนเอง หรือแก้ไข
                  manifest แล้วอัปโหลดใหม่
                </p>
              </div>
              <div className="space-y-3">
                {unresolvedTitles.map((title) => (
                  <div key={title} className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <span className="text-xs font-medium text-slate-700 min-w-0 sm:w-64 truncate" title={title}>
                      {title}
                      {overrideMap[title] && (
                        <span className="ml-2 text-emerald-700">-&gt; #{overrideMap[title]}</span>
                      )}
                    </span>
                    <NovelOverridePicker
                      initialQuery={title}
                      onSelect={(novel) => handleSelectOverride(title, novel)}
                    />
                  </div>
                ))}
              </div>
            </div>
          )}

          {preview.rows.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b bg-slate-50">
                    <th className="text-left py-2 px-2">Row</th>
                    <th className="text-left py-2 px-2">novelTitle / novelMatchTitle</th>
                    <th className="text-left py-2 px-2">Matched Novel</th>
                    <th className="text-left py-2 px-2">ช่วงใน ZIP</th>
                    <th className="text-left py-2 px-2">แพ็กเดิมในเรื่องนี้ → ชื่อหลังนำเข้า</th>
                    <th className="text-left py-2 px-2">Price</th>
                    <th className="text-left py-2 px-2">Free</th>
                    <th className="text-left py-2 px-2">Action</th>
                    <th className="text-left py-2 px-2">Message</th>
                  </tr>
                </thead>
                <tbody>
                  {(preview.rows as MultiNovelPreviewRow[]).map((row) => {
                    const edit = edits[row.row];
                    const isRepack = repackIds.includes(row.matchedNovelId ?? 0);
                    const choices = (packages[row.matchedNovelId ?? 0] ?? []).filter(p => row.candidates?.includes(p.id));
                    const selectedId = edit && "episodeId" in edit ? edit.episodeId : row.matchedEpisodeId;
                    const selected = choices.find(p => p.id === selectedId);
                    const isError = String(row.action).startsWith("error_");
                    const isUpdate = row.action === "update_existing";
                    return (
                      <tr
                        key={row.row}
                        className={`border-b hover:bg-slate-50 ${isError ? "bg-red-50/60" : isUpdate ? "bg-blue-50/60" : ""}`}
                      >
                        <td className="py-2 px-2 text-muted-foreground">{row.row}</td>
                        <td className="py-2 px-2">{row.novelMatchTitle || row.novelTitle || "-"}</td>
                        <td className="py-2 px-2">
                          {row.matchedNovelTitle ? (
                            <>
                              {row.matchedNovelTitle} <span className="text-slate-400">#{row.matchedNovelId}</span>
                            </>
                          ) : (
                            "-"
                          )}
                        </td>
                        <td className="py-2 px-2 font-medium">{row.rawEpisodeNumber || "-"}</td>
                        <td className="min-w-72 max-w-md space-y-1 py-2 px-2">
                          {isRepack && row.matchedNovelId ? (
                            <div className="space-y-1">
                              <span className="text-blue-800">Repack ทั้งเรื่อง</span>
                              <Input aria-label={`ชื่อแพ็ก แถว ${row.row}`} maxLength={500} disabled={isValidating || isImporting}
                                value={edit?.title ?? row.episodeTitle} onChange={e => editPack(row, { title: e.target.value })} />
                            </div>
                          ) : row.matchedNovelId && row.candidates ? (
                            <>
                              {choices.length > 0 && (
                                <select
                                  className="w-full max-w-sm rounded border bg-white p-2"
                                  aria-label={`แพ็กเดิม แถว ${row.row}`}
                                  disabled={mode === "create_only" || isValidating || isImporting}
                                  value={selectedId ?? ""}
                                  onChange={e => editPack(row, { episodeId: Number(e.target.value) || undefined })}
                                >
                                  <option value="">เลือกแพ็กเดิมที่ทับช่วง ({choices.length})</option>
                                  {choices.map(p => (
                                    <option key={p.id} value={p.id}>
                                      {p.episodeNumber} · {p.title} · #{p.id} · {p.isFree ? "ฟรี" : "฿" + p.price}
                                    </option>
                                  ))}
                                </select>
                              )}
                              {selected && (
                                <div className="flex items-center justify-between gap-2 text-slate-600">
                                  <span>{selected.episodeNumber} → {row.rawEpisodeNumber} · #{selected.id}</span>
                                  <button type="button" className="text-blue-700 underline" disabled={isValidating || isImporting}
                                    onClick={() => editPack(row, { title: selected.title })}>ใช้ชื่อเดิม</button>
                                </div>
                              )}
                              <Input className="h-8 text-xs" maxLength={500} disabled={isValidating || isImporting}
                                aria-label={`ชื่อแพ็ก แถว ${row.row}`} value={edit?.title ?? row.episodeTitle}
                                onChange={e => editPack(row, { title: e.target.value })} />
                              {!!row.archivedMatches && <p>เว้นแพ็กเก็บสิทธิ์ {row.archivedMatches} แพ็ก</p>}
                              {choices.length > 1 && <p className="text-amber-800">ช่วงทับกับแพ็กเดิม {choices.length} แพ็ก</p>}
                              {!dirty && row.losesChapters && <p className="text-amber-800">เนื้อหาใหม่ไม่ครอบคลุมทุกบทในช่วงเดิม</p>}
                            </>
                          ) : row.episodeTitle || "-"}
                        </td>
                        <td className="py-2 px-2">฿{row.price || "0"}</td>
                        <td className="py-2 px-2">{row.isFree ? "Free" : "-"}</td>
                        <td className="py-2 px-2">
                          <span
                            className={`inline-block px-2 py-0.5 rounded font-medium ${
                              isError
                                ? "bg-red-100 text-red-800"
                                : isUpdate
                                  ? "bg-blue-100 text-blue-800"
                                  : "bg-green-100 text-green-800"
                            }`}
                          >
                            {dirty ? "รอตรวจใหม่" : row.action}
                          </span>
                        </td>
                        <td className="py-2 px-2 text-muted-foreground max-w-xs">{dirty ? "" : row.message}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {dirty && (
            <Button className="mt-4 w-full" disabled={isValidating || isImporting} onClick={handleValidate}>
              ตรวจสอบช่วงและชื่อที่แก้ไขอีกครั้ง
            </Button>
          )}
          {repackIds.length > 0 && !dirty && !hasBlockingErrors && (
            <label className="mt-4 flex items-start gap-2 rounded border border-blue-300 p-3 text-sm">
              <input type="checkbox" className="mt-1" checked={confirmed} disabled={isValidating || isImporting}
                onChange={e => setConfirmed(e.target.checked)} />
              ตรวจช่วงบท ราคา และผลต่อสิทธิ์เดิมแล้ว ยืนยัน Repack {repackIds.length} เรื่อง
            </label>
          )}
          <Button
            onClick={handleConfirmImport}
            disabled={dirty || isValidating || preview.validRows === 0 || isImporting || hasBlockingErrors || needsConfirmation}
            className="w-full mt-6"
          >
            {isImporting ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                กำลัง Import...
              </>
            ) : dirty ? "ตรวจสอบอีกครั้งก่อน Import" : hasBlockingErrors ? (
              "แก้ปัญหาที่พบก่อน จึงจะ Import ได้"
            ) : (
              `Import (${preview.updateCount} update, ${preview.createCount} create, ${preview.novelCount} นิยาย)`
            )}
          </Button>
        </Card>
      )}

      {result && (
        <Card className={result.errorCount ? "p-4 bg-amber-50 border-amber-200" : "p-4 bg-green-50 border-green-200"}>
          <h3 className="font-semibold mb-2">Import เสร็จสิ้น</h3>
          <p className="text-sm">
            ทั้งหมด {result.totalRows} แถว จาก {result.novelCount} นิยาย · สำเร็จ {result.successCount} · error{" "}
            {result.errorCount}
          </p>
          <p className="text-sm mt-1">
            สร้างใหม่ {result.createdCount ?? 0} · อัปเดตแพ็กเดิม {result.updatedCount ?? 0} · คงไฟล์เดิมไว้{" "}
            {result.preservedFileUrlCount ?? 0}
          </p>
          {result.results?.length > 0 && (
            <div className="mt-3 p-3 bg-white border rounded max-h-48 overflow-y-auto">
              {result.results.map((r: any, idx: number) => (
                <p key={idx} className="text-sm text-slate-700">
                  [novelId {r.novelId}] {r.message}
                </p>
              ))}
            </div>
          )}
          {result.errors.length > 0 && (
            <div className="mt-3 p-3 bg-red-50 border border-red-200 rounded max-h-40 overflow-y-auto">
              {result.errors.map((err: any, idx: number) => (
                <p key={idx} className="text-sm text-red-800">
                  Row {err.row}: {err.field} - {err.message}
                </p>
              ))}
            </div>
          )}
        </Card>
      )}
    </>
  );
}

export default function AdminEpisodeImportPage() {
  const { user } = useAuth();
  const [importSource, setImportSource] = useState<"spreadsheet" | "zip" | "multi-zip">("spreadsheet");
  const [novelId, setNovelId] = useState<number | undefined>();
  const [selectedNovel, setSelectedNovel] = useState<NovelSearchResult | null>(null);
  const [showNovelSearch, setShowNovelSearch] = useState(true);
  const [novelSearchInput, setNovelSearchInput] = useState("");
  const [debouncedNovelSearch, setDebouncedNovelSearch] = useState("");
  const [fileText, setFileText] = useState("");
  const [parsedEpisodes, setParsedEpisodes] = useState<ParsedEpisode[]>([]);
  const [validationErrors, setValidationErrors] = useState<ValidationError[]>(
    []
  );
  const [importMode, setImportMode] = useState<SpreadsheetImportMode>("skip_duplicates");
  const [allowBlankOverwrite, setAllowBlankOverwrite] = useState(false);
  const [importing, setImporting] = useState(false);
  const [fileType, setFileType] = useState<"csv" | "xlsx">("csv");
  const files = useFileSelection();

  // IPE-APP-HEAP-01: only the selected novel's episodes. Unscoped, this query
  // returned every episode of every novel; it stays disabled until a novel
  // is picked (the list is only used to match rows against that novel).
  const episodesQuery = trpc.admin.getAllEpisodes.useQuery(
    { novelId },
    { enabled: novelId !== undefined }
  );
  // IPE-APP-HEAP-01-R1: that list is what decides whether a row is a
  // duplicate, so "not loaded yet", "failed to load" and "this novel has no
  // episodes" must stay three different things. The page used to read a
  // missing list as an empty one, which sent every existing row of the file
  // to create again; it also kept a list from before the last import.
  const existing = resolveExistingEpisodes(novelId, episodesQuery);
  const canMatchDuplicates = existing.status === "ready";
  const utils = trpc.useUtils();

  const createMutation = trpc.admin.episodes.create.useMutation();
  const updateMutation = trpc.admin.episodes.update.useMutation();

  // Debounce the novel search box ~300ms so we don't hit the API on every keystroke.
  useEffect(() => {
    const handle = setTimeout(() => setDebouncedNovelSearch(novelSearchInput.trim()), 300);
    return () => clearTimeout(handle);
  }, [novelSearchInput]);

  const { data: novelResults, isFetching: novelSearchLoading } = trpc.admin.novels.list.useQuery(
    { q: debouncedNovelSearch || undefined, limit: 30 },
    { enabled: showNovelSearch }
  );

  const handleSelectNovel = (novel: NovelSearchResult) => {
    setNovelId(novel.id);
    setSelectedNovel(novel);
    setShowNovelSearch(false);
    setNovelSearchInput("");
  };

  const handleChangeNovel = () => {
    setShowNovelSearch(true);
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Allow selecting the corrected ZIP again even if the filename is unchanged.
    e.target.value = "";
    if (!file) return;

    const isCsv = file.name.endsWith(".csv");
    const isXlsx =
      file.name.endsWith(".xlsx") ||
      file.name.endsWith(".xls") ||
      file.type.includes("spreadsheet");

    if (isCsv) {
      setFileType("csv");
      const reader = new FileReader();
      reader.onload = (event) => {
        const csv = event.target?.result as string;
        setFileText(csv);
        parseFile(csv, "csv");
      };
      reader.readAsText(file);
    } else if (isXlsx) {
      setFileType("xlsx");
      const reader = new FileReader();
      reader.onload = (event) => {
        const buffer = event.target?.result as ArrayBuffer;
        parseFile(buffer, "xlsx");
      };
      reader.readAsArrayBuffer(file);
    } else {
      toast.error("Please upload a CSV or XLSX file");
    }
  };

  const parseFile = (data: string | ArrayBuffer, type: "csv" | "xlsx") => {
    let rawData: Array<Record<string, string>> = [];

    if (type === "csv") {
      rawData = parseCSVData(data as string);
    } else if (type === "xlsx") {
      rawData = parseXLSXData(data as ArrayBuffer);
    }

    // From here on the screen shows this file: an import still running for the
    // previous one must not clear it when it finishes (IPE-APP-HEAP-01-R2).
    files.select();

    if (rawData.length === 0) {
      setValidationErrors([]);
      setParsedEpisodes([]);
      return;
    }

    const { episodes: parsed, errors } = convertToParsedEpisodes(rawData);
    // Duplicates are resolved against the selected novel's episode list when
    // the import runs (handleImport), never against a list that is not loaded.
    setParsedEpisodes(parsed);
    setValidationErrors(errors);

    if (errors.length > 0) {
      toast.error(`Found ${errors.length} validation error(s)`);
    } else if (parsed.length > 0) {
      toast.success(`Parsed ${parsed.length} episodes`);
    }
  };

  /**
   * One spreadsheet import, start to finish (IPE-APP-HEAP-01-R2):
   *
   *   1. send the rows;
   *   2. clear THIS file's preview - now, while it can still be told apart from
   *      a file picked in the meantime;
   *   3. report, then refresh the episode lists, with Import closed until the
   *      refresh has finished.
   *
   * Nothing is written to the screen after step 3's await: by then the screen
   * may show the next file.
   */
  const handleImport = async () => {
    if (!novelId) {
      toast.error("Please select a novel");
      return;
    }

    // One place decides: the plan is refused unless the selected novel's
    // episode list is loaded, so no mode can run against a missing list.
    const plan = planSpreadsheetImport({
      novelId,
      existing,
      parsed: parsedEpisodes,
      mode: importMode,
      allowBlankOverwrite,
    });
    if (!plan.ok) {
      toast.error("รายการตอนของนิยายนี้ยังไม่พร้อม จึงยัง Import ไม่ได้ (ป้องกันการสร้างตอนซ้ำ)");
      return;
    }
    if (plan.steps.length === 0) {
      toast.error("No episodes to import");
      return;
    }

    const selection = files.current();
    setImporting(true);
    let successCount = 0;
    let skippedCount = 0;
    let errorCount = 0;

    try {
      for (const step of plan.steps) {
        try {
          if (step.action === "skip") {
            skippedCount++;
          } else if (step.action === "update") {
            await updateMutation.mutateAsync(step.data);
            successCount++;
          } else {
            await createMutation.mutateAsync(step.data);
            successCount++;
          }
        } catch (error) {
          console.error("Import error:", error);
          errorCount++;
        }
      }

      // The import is done, so its preview goes now, before anything is awaited
      // - but only while the screen still shows this file. A file picked while
      // the rows were being sent has replaced it, and has not been imported.
      if (files.isCurrent(selection)) {
        setParsedEpisodes([]);
        setValidationErrors([]);
      }

      toast.success(
        `Import complete: ${successCount} created/updated, ${skippedCount} skipped, ${errorCount} errors`
      );

      // The list the rows were matched against is now out of date: a second
      // import would not see what this one wrote. Import stays closed until the
      // refresh has finished, so the same rows cannot be sent again meanwhile,
      // and nothing is written to the screen after it.
      await invalidateEpisodeQueries(utils, novelId);
    } finally {
      setImporting(false);
    }
  };

  return (
    <AdminLayout>
      <div className="space-y-4 md:space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 sm:gap-0">
          <div className="flex-1 min-w-0">
            <h1 className="text-2xl sm:text-3xl font-bold text-slate-900">Import Episodes</h1>
            <p className="text-sm sm:text-base text-slate-600 mt-1 sm:mt-2">
              Upload CSV / XLSX episodes into a selected novel
            </p>
          </div>
          <Button
            onClick={generateXLSXTemplate}
            variant="outline"
            size="sm"
            className="gap-2 shrink-0"
          >
            <Download className="w-4 h-4" />
            <span className="hidden sm:inline">Download XLSX Template</span>
            <span className="sm:hidden">Template</span>
          </Button>
        </div>

        {/* Novel Selection - not needed for Multi-Novel ZIP, which matches
            a novel per row instead of one novel for the whole import. */}
        {importSource !== "multi-zip" && (
        <Card className="p-4">
          <Label>เลือกนิยาย (Select Novel)</Label>

          {selectedNovel && !showNovelSearch ? (
            <div className="mt-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-3 border rounded-md bg-blue-50 border-blue-200">
              <div className="min-w-0">
                <p className="text-xs text-blue-700 font-medium">นิยายที่เลือก:</p>
                <p className="font-semibold text-slate-900 truncate">
                  [{selectedNovel.id}] {selectedNovel.title}
                </p>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 mt-1">
                  {selectedNovel.slug && <span>Slug: {selectedNovel.slug}</span>}
                  <span>Episodes: {selectedNovel.episodeCount ?? 0}</span>
                  {selectedNovel.publicationStatus && (
                    <Badge
                      variant={selectedNovel.publicationStatus === "published" ? "default" : "outline"}
                      className="text-[10px]"
                    >
                      {selectedNovel.publicationStatus}
                    </Badge>
                  )}
                </div>
              </div>
              <Button variant="outline" size="sm" onClick={handleChangeNovel} className="shrink-0">
                เปลี่ยนนิยาย
              </Button>
            </div>
          ) : (
            <div className="mt-2 space-y-2">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
                <Input
                  value={novelSearchInput}
                  onChange={(e) => setNovelSearchInput(e.target.value)}
                  placeholder="ค้นหานิยายด้วยชื่อหรือ ID..."
                  className="pl-9 pr-9"
                  autoFocus={!!selectedNovel}
                />
                {novelSearchInput && (
                  <button
                    type="button"
                    onClick={() => setNovelSearchInput("")}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                    aria-label="ล้างการค้นหา"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              <div className="border rounded-md max-h-72 overflow-y-auto divide-y">
                {novelSearchLoading ? (
                  <div className="flex items-center justify-center gap-2 p-4 text-sm text-slate-500">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    กำลังค้นหา...
                  </div>
                ) : (novelResults?.length ?? 0) === 0 ? (
                  <p className="p-4 text-sm text-slate-500 text-center">
                    {debouncedNovelSearch ? "ไม่พบนิยายที่ค้นหา" : "ไม่มีนิยาย"}
                  </p>
                ) : (
                  <>
                    {!debouncedNovelSearch && (
                      <p className="px-3 py-1.5 text-xs font-medium text-slate-500 bg-slate-50">
                        นิยายล่าสุด
                      </p>
                    )}
                    {(novelResults as NovelSearchResult[]).map((novel) => (
                      <button
                        type="button"
                        key={novel.id}
                        onClick={() => handleSelectNovel(novel)}
                        className="w-full text-left px-3 py-2 hover:bg-slate-50 transition-colors"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-slate-900 truncate">{novel.title}</span>
                          <span className="text-xs text-slate-400 shrink-0">#{novel.id}</span>
                        </div>
                        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-slate-500 mt-0.5">
                          {novel.slug && <span>Slug: {novel.slug}</span>}
                          <span>Episodes: {novel.episodeCount ?? 0}</span>
                          {novel.publicationStatus && (
                            <span className="capitalize">{novel.publicationStatus}</span>
                          )}
                        </div>
                      </button>
                    ))}
                  </>
                )}
              </div>
            </div>
          )}
        </Card>
        )}

        {/* Import Source Tabs */}
        <div className="flex gap-2 border-b">
          <button
            onClick={() => setImportSource("spreadsheet")}
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              importSource === "spreadsheet"
                ? "border-blue-600 text-blue-600"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            XLSX / CSV Import
          </button>
          <button
            onClick={() => setImportSource("zip")}
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              importSource === "zip"
                ? "border-blue-600 text-blue-600"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            Import Package ZIP
          </button>
          <button
            onClick={() => setImportSource("multi-zip")}
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              importSource === "multi-zip"
                ? "border-blue-600 text-blue-600"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            Import Multi-Novel ZIP
          </button>
        </div>
        <p className="text-xs text-slate-500 -mt-4">
          {importSource === "spreadsheet"
            ? "เหมาะสำหรับรายบท หรือแพ็กที่เนื้อหาสั้น"
            : importSource === "zip"
              ? "เหมาะสำหรับแพ็กอ่านบนเว็บขนาดใหญ่ (หลายสิบ-ร้อยบท) ที่ยัดเนื้อหาลงช่อง xlsx ไม่ไหว"
              : "เหมาะสำหรับ import แพ็กของหลายนิยายพร้อมกันใน zip เดียว โดยระบบจับคู่นิยายจากชื่อเรื่องในแต่ละแถว"}
        </p>

        {importSource === "multi-zip" ? (
          <MultiNovelPackageZipImportSection isAdmin={user?.role === "admin"} />
        ) : importSource === "zip" ? (
          <>
            <PackageZipImportSection novelId={novelId} />
            {/* Legacy package -> chapter backfill (admin-only endpoints). */}
            {user?.role === "admin" && <AdminPackageChapterSplitPanel novelId={novelId} />}
          </>
        ) : (
          <>
        {/* File Upload & Template */}
        <Card className="p-6">
          <div className="flex items-center justify-between mb-4">
            <h3 className="font-semibold">Step 1: Upload File</h3>
            <Button
              onClick={generateXLSXTemplate}
              variant="outline"
              size="sm"
              className="gap-2"
            >
              <Download className="w-4 h-4" />
              Download XLSX Template
            </Button>
          </div>

          <div className="border-2 border-dashed rounded-lg p-6 text-center">
            <input
              type="file"
              accept=".csv,.xlsx,.xls"
              onChange={handleFileUpload}
              className="hidden"
              id="file-upload"
            />
            <label htmlFor="file-upload" className="cursor-pointer">
              <Upload className="w-8 h-8 mx-auto mb-2 text-muted-foreground" />
              <p className="text-sm text-slate-600">
                Click to upload CSV or XLSX file
              </p>
            </label>
          </div>

          <div className="mt-4 text-xs text-slate-500">
            <p className="font-semibold mb-2">Supported formats:</p>
            <ul className="list-disc list-inside space-y-1">
              <li>CSV (.csv) - standard comma-separated values</li>
              <li>XLSX (.xlsx) - Excel spreadsheet</li>
            </ul>
            <p className="font-semibold mt-3 mb-2">Required columns:</p>
            <ul className="list-disc list-inside space-y-1">
              <li>episodeNumber / episode_number / ตอนที่</li>
              <li>episodeTitle / title / ชื่อตอน</li>
            </ul>
            <p className="font-semibold mt-3 mb-2">Optional: saleMode / sale_mode / ประเภทการขาย</p>
            <ul className="list-disc list-inside space-y-1">
              <li>Accepts: chapter, package, รายบท, แพ็ก, แพ็กอ่านบนเว็บ</li>
              <li>
                If omitted: a fileUrl or a range episode number (e.g. "1 - 50")
                is imported as package, otherwise chapter.
              </li>
            </ul>
          </div>
        </Card>

        {/* Validation Errors */}
        {validationErrors.length > 0 && (
          <Card className="p-4 bg-red-50 border-red-200">
            <div className="flex gap-3">
              <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
              <div className="flex-1">
                <h4 className="font-semibold text-red-900 mb-2">
                  Validation Errors
                </h4>
                <div className="space-y-1 text-sm text-red-800 max-h-40 overflow-y-auto">
                  {validationErrors.map((err, idx) => (
                    <p key={idx}>
                      Row {err.row}: {err.field} - {err.message}
                    </p>
                  ))}
                </div>
              </div>
            </div>
          </Card>
        )}

        {/* Preview */}
        {parsedEpisodes.length > 0 && (
          <Card className="p-4">
            <h3 className="font-semibold mb-4">Step 2: Preview Episodes</h3>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b bg-slate-50">
                    <th className="text-left py-2 px-2">#</th>
                    <th className="text-left py-2 px-2">Episode #</th>
                    <th className="text-left py-2 px-2">Title</th>
                    <th className="text-left py-2 px-2">Sale Mode</th>
                    <th className="text-left py-2 px-2">Price</th>
                    <th className="text-left py-2 px-2">Free</th>
                    <th className="text-left py-2 px-2">Published</th>
                    <th className="text-left py-2 px-2">Content</th>
                    <th className="text-left py-2 px-2">Sort</th>
                  </tr>
                </thead>
                <tbody>
                  {parsedEpisodes.slice(0, 15).map((ep, idx) => (
                    <tr key={idx} className="border-b hover:bg-slate-50">
                      <td className="py-2 px-2 text-muted-foreground">{idx + 1}</td>
                      <td className="py-2 px-2 font-medium">{ep.episodeNumber}</td>
                      <td className="py-2 px-2">{ep.episodeTitle}</td>
                      <td className="py-2 px-2">
                        <Badge variant={ep.saleMode === "package" ? "outline" : "secondary"} className="text-xs">
                          {ep.saleMode === "package" ? "แพ็ก" : "รายบท"}
                        </Badge>
                      </td>
                      <td className="py-2 px-2">฿{ep.price || "0"}</td>
                      <td className="py-2 px-2">
                        {ep.isFree ? (
                          <Badge variant="secondary" className="text-xs">
                            Free
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="py-2 px-2">
                        {ep.isPublished ? (
                          <Badge variant="outline" className="text-xs">
                            Yes
                          </Badge>
                        ) : (
                          <Badge variant="destructive" className="text-xs">
                            Draft
                          </Badge>
                        )}
                      </td>
                      <td className="py-2 px-2">
                        {ep.content ? (
                          <Badge variant="outline" className="text-xs">
                            ✓ {ep.content.length} chars
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="py-2 px-2 text-muted-foreground">
                        {ep.sortOrder || "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {parsedEpisodes.length > 15 && (
                <p className="text-xs text-muted-foreground mt-2">
                  ... and {parsedEpisodes.length - 15} more episodes
                </p>
              )}
            </div>

            {/* Import Options */}
            <div className="mt-6 pt-6 border-t space-y-3">
              <h4 className="font-semibold text-sm">Step 3: Import Options</h4>

              <div className="space-y-2">
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    value="skip_duplicates"
                    checked={importMode === "skip_duplicates"}
                    onChange={(e) => setImportMode(e.target.value as any)}
                  />
                  <span className="text-sm">Skip duplicate episodes (recommended)</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    value="create_only"
                    checked={importMode === "create_only"}
                    onChange={(e) => setImportMode(e.target.value as any)}
                  />
                  <span className="text-sm">Create only new episodes</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    value="update_existing"
                    checked={importMode === "update_existing"}
                    onChange={(e) => setImportMode(e.target.value as any)}
                  />
                  <span className="text-sm">Update existing episodes</span>
                </label>
              </div>

              {importMode === "update_existing" && (
                <div className="p-3 bg-blue-50 rounded border border-blue-200">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={allowBlankOverwrite}
                      onChange={(e) =>
                        setAllowBlankOverwrite(e.target.checked)
                      }
                    />
                    <span className="text-sm">
                      Allow blank values to overwrite existing content
                    </span>
                  </label>
                  <p className="text-xs text-slate-600 mt-1">
                    If unchecked, blank cells will not update existing data
                  </p>
                </div>
              )}
            </div>

            {/* Import Button */}
            <p className="text-xs text-muted-foreground" role="status">
              {describeExistingEpisodes(existing)}
            </p>
            {existing.status === "error" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-2"
                onClick={() => episodesQuery.refetch()}
              >
                โหลดรายการตอนอีกครั้ง
              </Button>
            )}
            <Button
              onClick={handleImport}
              disabled={importing || !canMatchDuplicates || parsedEpisodes.length === 0}
              className="w-full mt-6"
            >
              {importing ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  Importing...
                </>
              ) : (
                `Import ${parsedEpisodes.length} Episodes`
              )}
            </Button>
          </Card>
        )}
          </>
        )}
      </div>
    </AdminLayout>
  );
}

/**
 * IPE-059-A — Novel export service.
 *
 * Source authority: canonical persisted/published content only —
 * `episodes.isPublished === true` and the same inline `episodes.content`
 * the web reader loads (`readerService.getReaderEpisode`). Never reads
 * Workspace Drafts, editor buffers, Checker/QC/Approval/Stage state.
 *
 * This layer owns: admin-facing novel/episode resolution, bounded
 * selection enforcement, DB-row → pure-domain mapping (sale metadata via
 * the repo's own `resolveSaleMode`), resource limits and audit logging.
 * All serialization lives in the pure `novelExport.domain` module.
 */

import * as db from "../db";
import { resolveSaleMode } from "./readerService";
import {
  MAX_EXPORT_ITEMS,
  MAX_EXPORT_PER_ITEM_BYTES,
  MAX_EXPORT_TOTAL_BYTES,
  ExportSaleMode,
  NovelExportError,
  NovelExportItem,
  NovelExportPackage,
  SerializedTxtExport,
  SerializedZipExport,
  buildNovelExportZip,
  normalizeExportText,
  parseExportEpisodeIdentity,
  serializeNovelExportTxt,
  sortExportItemsCanonical,
} from "./novelExport.domain";
import {
  assertNoCrossPackChapterCollisions,
  ThaiNovelExportEntry,
  ThaiNovelExportOptions,
  ThaiNovelPreviewEntry,
  buildThaiNovelExportEntries,
  buildThaiNovelExportZip,
  buildThaiNovelPreviewRows,
} from "./thaiNovelExport.domain";

export { MAX_EXPORT_ITEMS, MAX_EXPORT_PER_ITEM_BYTES, MAX_EXPORT_TOTAL_BYTES, NovelExportError };

export interface ExportSelection {
  novelId: number;
  /** Explicit bounded subset. Backup / TXT: omitted or empty = whole novel
   * (legacy shape). Thai-Novel upload: an empty array fails closed instead. */
  episodeIds?: number[];
}

/**
 * IPE-EXPORT-02: Thai-Novel upload selection. A Thai upload is always
 * single-mode - `saleMode` names the tab being exported (แพ็ก / รายบท).
 * Only legacy callers omit it; the mode is then inferred from what the
 * request resolves to, and a request spanning BOTH modes fails closed.
 */
export interface ThaiNovelExportSelection extends ExportSelection {
  saleMode?: ExportSaleMode;
}

export interface ExportSkippedItem {
  episodeId: number;
  episodeNumber: string;
  title: string;
  reason: "MISSING_CONTENT";
}

/** Bounded published-episode metadata for UI scope selectors (no content). */
export interface ExportPublishedEpisodeSummary {
  episodeId: number;
  episodeNumber: string;
  title: string;
}

/**
 * IPE-EXPORT-02: one published episode for the Thai tab picker, classified
 * by the repo's own `resolveSaleMode` (legacy fileUrl / range-number
 * fallback included) so the client never guesses a tab from the raw column.
 */
export interface ExportCatalogEpisodeSummary extends ExportPublishedEpisodeSummary {
  saleMode: ExportSaleMode;
}

/** IPE-EXPORT-02: content-free catalog behind the Thai tabs and the subset pickers. */
export interface ThaiNovelExportCatalog {
  novelId: number;
  novelTitle: string;
  /** Every published episode in storage order - the order the pickers always listed. */
  sourceEpisodes: ExportCatalogEpisodeSummary[];
}

export interface NovelExportPreview {
  novelId: number;
  novelTitle: string;
  mode: "whole_novel" | "explicit_subset";
  publishedEpisodeCount: number;
  exportItemCount: number;
  skippedItems: ExportSkippedItem[];
  estimatedPlaintextBytes: number;
  filenames: string[];
  limits: {
    maxItems: number;
    maxPerItemBytes: number;
    maxTotalBytes: number;
  };
}

/** DB episode row shape actually used by the export mapper. */
interface ExportableEpisodeRow {
  id: number;
  novelId: number;
  episodeNumber: string;
  title: string;
  content: string | null;
  price: string | number | null;
  isFree: boolean;
  isPublished: boolean | null;
  contentFormat: string | null;
  sortOrder: number | null;
  saleMode: string | null;
  fileUrl: string | null;
  description?: string | null;
}

function normalizePrice(price: string | number | null | undefined): string {
  if (price === null || price === undefined || price === "") return "0.00";
  return String(price);
}

function normalizeContentFormat(contentFormat: string | null | undefined): "plain_text" | "markdown" | "html" {
  return contentFormat === "markdown" || contentFormat === "html" ? contentFormat : "plain_text";
}

function mapEpisodeToExportItem(episode: ExportableEpisodeRow): NovelExportItem {
  return {
    episodeId: episode.id,
    episodeNumber: String(episode.episodeNumber ?? ""),
    episodeTitle: String(episode.title ?? ""),
    content: String(episode.content ?? ""),
    price: normalizePrice(episode.price),
    isFree: Boolean(episode.isFree),
    saleMode: resolveSaleMode(episode),
    contentFormat: normalizeContentFormat(episode.contentFormat),
    sortOrder: episode.sortOrder ?? null,
    description: episode.description ? String(episode.description) : null,
  };
}

/**
 * IPE-EXPORT-02: Thai-Novel upload semantics for buildNovelExportPackage.
 * Off for the Backup / Re-import and single-TXT paths, which stay
 * full-fidelity (both sale modes in one package, one manifest row each).
 */
const THAI_NOVEL_UPLOAD_BUILD = { thaiNovelUpload: true } as const;

interface ExportPackageBuildOptions {
  /** Single sale mode per package, resolved and enforced here. */
  thaiNovelUpload?: boolean;
}

const THAI_SALE_MODE_LABEL: Record<ExportSaleMode, string> = {
  package: "แพ็ก",
  chapter: "รายบท",
};

/** One novel's episodes as the export mapper reads them. */
interface ExportEpisodeSource {
  novelTitle: string;
  allEpisodes: ExportableEpisodeRow[];
  publishedEpisodes: ExportableEpisodeRow[];
  byId: Map<number, ExportableEpisodeRow>;
}

async function loadExportEpisodeSource(novelId: number): Promise<ExportEpisodeSource> {
  const novel = await db.getNovelById(novelId, false);
  if (!novel) {
    throw new NovelExportError("EXPORT_NOVEL_NOT_FOUND", `ไม่พบนิยาย id ${novelId}`, {
      novelId,
    });
  }

  const allEpisodes = (await db.getEpisodesByNovelId(novelId)) as ExportableEpisodeRow[];
  return {
    novelTitle: String(novel.title ?? ""),
    allEpisodes,
    publishedEpisodes: allEpisodes.filter((episode) => episode.isPublished === true),
    byId: new Map(allEpisodes.map((episode) => [episode.id, episode])),
  };
}

function toPublishedSummaries(episodes: ExportableEpisodeRow[]): ExportPublishedEpisodeSummary[] {
  return episodes.map((episode) => ({
    episodeId: episode.id,
    episodeNumber: String(episode.episodeNumber ?? ""),
    title: String(episode.title ?? ""),
  }));
}

/**
 * Explicit subset integrity: every requested id must exist, be unique and
 * belong to the requested novel. Returns the rows in REQUEST order.
 */
function resolveExplicitEpisodeRows(
  selection: ExportSelection,
  byId: Map<number, ExportableEpisodeRow>
): ExportableEpisodeRow[] {
  const requested = [...(selection.episodeIds ?? [])];

  const duplicates = requested.filter((id, index) => requested.indexOf(id) !== index);
  if (duplicates.length > 0) {
    throw new NovelExportError(
      "EXPORT_DUPLICATE_SELECTION",
      `ระบุ episodeId ซ้ำในคำขอเดียวกัน (${duplicates.slice(0, 5).join(", ")})`,
      { duplicateEpisodeIds: duplicates.slice(0, 5).join(",") }
    );
  }

  for (const id of requested) {
    const episode = byId.get(id);
    if (!episode) {
      throw new NovelExportError("EXPORT_UNKNOWN_EPISODE", `ไม่พบ episodeId ${id}`, { episodeId: id });
    }
    if (episode.novelId !== selection.novelId) {
      throw new NovelExportError(
        "EXPORT_EPISODE_NOT_IN_NOVEL",
        `episodeId ${id} ไม่ได้อยู่ในนิยาย id ${selection.novelId}`,
        { episodeId: id, novelId: selection.novelId }
      );
    }
  }

  return requested.map((id) => byId.get(id)!);
}

/**
 * IPE-EXPORT-02: the ONE sale mode a Thai upload exports.
 *  - `saleMode` given: every explicitly requested episode must belong to it,
 *    otherwise the request is ambiguous and fails closed.
 *  - omitted (legacy single-mode call): inferred from what the request
 *    resolves to - the requested rows for a subset, every published episode
 *    for a whole-tab request. Spanning both modes fails closed; a Thai
 *    upload never mixes packs and standalone chapters (a pack "1 - 50" and
 *    chapters "1", "2" are two separate uploads).
 * Returns null only when nothing resolves to a mode (no published episode).
 */
function resolveThaiUploadSaleMode(
  selection: ThaiNovelExportSelection,
  publishedEpisodes: ExportableEpisodeRow[],
  requestedRows: ExportableEpisodeRow[] | null
): ExportSaleMode | null {
  if (selection.saleMode) {
    const foreign = (requestedRows ?? []).filter(
      (row) => resolveSaleMode(row) !== selection.saleMode
    );
    if (foreign.length > 0) {
      throw new NovelExportError(
        "EXPORT_SALE_MODE_MISMATCH",
        `ส่งออก Thai-Novel ได้ทีละหมวดเท่านั้น - episodeId ${foreign
          .slice(0, 5)
          .map((row) => row.id)
          .join(", ")} ไม่ได้อยู่ในหมวด${THAI_SALE_MODE_LABEL[selection.saleMode]}ที่ขอ`,
        {
          saleMode: selection.saleMode,
          episodeIds: foreign.slice(0, 5).map((row) => row.id).join(","),
        }
      );
    }
    return selection.saleMode;
  }

  const rows = requestedRows ?? publishedEpisodes;
  const modes = new Set(rows.map((row) => resolveSaleMode(row)));
  if (modes.size > 1) {
    throw new NovelExportError(
      "EXPORT_MIXED_SALE_MODES",
      "ส่งออก Thai-Novel ได้ทีละหมวดเท่านั้น - คำขอนี้มีทั้งแพ็กและรายบท ต้องระบุ saleMode (package หรือ chapter) ให้ตรงกับหมวดที่จะส่งออก",
      { saleModes: Array.from(modes).join(",") }
    );
  }
  return modes.size === 1 ? (Array.from(modes)[0] as ExportSaleMode) : null;
}

/**
 * Resolve and validate the export selection against the DB and build the
 * pure-domain package. Enforces: single novel, published episodes only,
 * explicit-subset ownership/known-id/duplicate rules, and a documented
 * missing-content policy (whole-novel: skip + report; explicit subset:
 * fail closed).
 *
 * IPE-EXPORT-02 (Thai-Novel upload only): the selection is narrowed to ONE
 * sale mode BEFORE the missing-content policy, the collision set and every
 * size limit - so a pack's declared range never collides with a standalone
 * chapter of the other tab, an over-limit pack never flags the chapter
 * tab, and a contentless row of the other mode is never reported as skipped.
 */
export async function buildNovelExportPackage(
  selection: ExportSelection,
  options: ExportPackageBuildOptions = {}
): Promise<{
  pkg: NovelExportPackage;
  skippedItems: ExportSkippedItem[];
  publishedEpisodeSummaries: ExportPublishedEpisodeSummary[];
  /** IPE-064R4B: every published episode (subset collision validation must
   * see outside the selected subset). IPE-EXPORT-02: for a Thai upload,
   * every published episode of the upload's OWN sale mode. */
  allPublishedItems: NovelExportItem[];
  /**
   * IPE-EXPORT-02: the one sale mode a Thai upload exports - null when the
   * novel has no published episode to infer one from, undefined for the
   * full-fidelity Backup / TXT paths.
   */
  saleMode: ExportSaleMode | null | undefined;
}> {
  const thaiNovelUpload = options.thaiNovelUpload === true;
  const source = await loadExportEpisodeSource(selection.novelId);
  const { byId, publishedEpisodes } = source;

  // Backup / TXT keep their legacy request shape: an omitted OR empty
  // episodeIds array means the whole novel (preview.mode has always reported
  // it so). A Thai upload treats an explicitly EMPTY subset as exactly that
  // and fails closed - it is never widened into a whole-tab request.
  const explicitIds = Array.isArray(selection.episodeIds) ? selection.episodeIds : null;
  if (thaiNovelUpload && explicitIds && explicitIds.length === 0) {
    throw new NovelExportError(
      "EXPORT_EMPTY_SELECTION",
      `ไม่ได้เลือกตอนที่จะส่งออก (novelId ${selection.novelId})`,
      { novelId: selection.novelId }
    );
  }

  const requestedRows = explicitIds && explicitIds.length > 0
    ? resolveExplicitEpisodeRows(selection, byId)
    : null;

  let saleMode: ExportSaleMode | null | undefined;
  let modePublished = publishedEpisodes;
  if (thaiNovelUpload) {
    saleMode = resolveThaiUploadSaleMode(selection, publishedEpisodes, requestedRows);
    if (saleMode !== null) {
      // The mode filter runs first: everything below - publication, the
      // missing-content policy, the collision set - only ever sees this mode.
      modePublished = publishedEpisodes.filter((episode) => resolveSaleMode(episode) === saleMode);
    }
  }

  let selected: ExportableEpisodeRow[];
  if (requestedRows) {
    selected = requestedRows;

    // Preserve subset semantics exactly: unknown/unpublished/empty members
    // fail closed below instead of silently shrinking the subset.
    if (selected.some((row) => row.isPublished !== true)) {
      const unpublished = selected
        .filter((row) => row.isPublished !== true)
        .map((row) => row.id);
      throw new NovelExportError(
        "EXPORT_EPISODE_MISSING_CONTENT",
        `episodeId ที่เลือกไม่ใช่ตอนที่เผยแพร่ (${unpublished.slice(0, 5).join(", ")})`,
        { episodeIds: unpublished.slice(0, 5).join(",") }
      );
    }
  } else {
    selected = modePublished;
  }

  // Missing-content policy: whole-novel exports skip-and-report legacy
  // file-only / empty rows (historical data may legitimately lack inline
  // content); explicit subsets fail closed so a requested item never
  // silently disappears from the output.
  const skippedItems: ExportSkippedItem[] = [];
  const exportable: NovelExportItem[] = [];
  for (const episode of selected) {
    if (!episode.content || !String(episode.content).trim()) {
      if (requestedRows) {
        throw new NovelExportError(
          "EXPORT_EPISODE_MISSING_CONTENT",
          `episodeId ${episode.id} ไม่มีเนื้อหา canonical ให้ export`,
          { episodeId: episode.id }
        );
      }
      skippedItems.push({
        episodeId: episode.id,
        episodeNumber: String(episode.episodeNumber ?? ""),
        title: String(episode.title ?? ""),
        reason: "MISSING_CONTENT",
      });
      continue;
    }
    exportable.push(mapEpisodeToExportItem(episode));
  }

  // IPE-064R4B (P2): every published episode — content or not — the collision
  // identity for chapter exports is validated against the WHOLE novel, not
  // just the selected subset, so an overrunning pack cannot double-export
  // chapters of a following pack through a per-pack subset. A legacy
  // contentless row still occupies its DECLARED episodeNumber here (the
  // round-22 review): the MISSING_CONTENT skip policy keeps it out of the
  // ZIP output, but its declared identity must fence the collision check.
  // IPE-EXPORT-02: "the whole novel" is the whole TAB - same mode only,
  // unselected neighbors and contentless declared ranges included.
  const allPublishedItems = modePublished.map((episode) =>
    mapEpisodeToExportItem(episode)
  );

  return {
    pkg: {
      novelId: selection.novelId,
      novelTitle: source.novelTitle,
      items: exportable,
    },
    allPublishedItems,
    skippedItems,
    publishedEpisodeSummaries: toPublishedSummaries(modePublished),
    saleMode: thaiNovelUpload ? saleMode : undefined,
  };
}

function logExportAudit(action: string, novelId: number, itemCount: number, byteCount: number): void {
  // Bounded audit metadata only - never exported novel text.
  console.log(`[Admin] novelExport.${action} novelId=${novelId} items=${itemCount} bytes=${byteCount}`);
}

export async function buildNovelExportPreview(selection: ExportSelection): Promise<NovelExportPreview> {
  const { pkg, skippedItems } = await buildNovelExportPackage(selection);
  const items = sortExportItemsCanonical(pkg.items);

  return {
    novelId: pkg.novelId,
    novelTitle: pkg.novelTitle,
    mode: selection.episodeIds && selection.episodeIds.length > 0 ? "explicit_subset" : "whole_novel",
    publishedEpisodeCount: items.length + skippedItems.length,
    exportItemCount: items.length,
    skippedItems,
    estimatedPlaintextBytes: items.reduce((sum, item) => sum + Buffer.byteLength(normalizeExportText(item.content), "utf8"), 0),
    filenames: items
      .map((item) => {
        const identity = parseExportEpisodeIdentity(item.episodeNumber);
        if (!identity) return null;
        return identity.kind === "single"
          ? `${String(identity.start).padStart(3, "0")}.txt`
          : `${String(identity.start).padStart(3, "0")}-${String(identity.end).padStart(3, "0")}.txt`;
      })
      .filter((name): name is string => name !== null),
    limits: {
      maxItems: MAX_EXPORT_ITEMS,
      maxPerItemBytes: MAX_EXPORT_PER_ITEM_BYTES,
      maxTotalBytes: MAX_EXPORT_TOTAL_BYTES,
    },
  };
}

export async function buildNovelTxtExport(novelId: number, episodeId: number): Promise<SerializedTxtExport & { episodeTitle: string; novelTitle: string }> {
  const { pkg } = await buildNovelExportPackage({ novelId, episodeIds: [episodeId] });
  const item = pkg.items[0];
  const serialized = serializeNovelExportTxt(item);
  logExportAudit("txt", novelId, 1, serialized.content.length);
  return { ...serialized, episodeTitle: item.episodeTitle, novelTitle: pkg.novelTitle };
}

export async function buildNovelZipExport(
  selection: ExportSelection
): Promise<SerializedZipExport & { novelTitle: string; skippedItems: ExportSkippedItem[] }> {
  const { pkg, skippedItems } = await buildNovelExportPackage(selection);
  const serialized = buildNovelExportZip(pkg);
  logExportAudit("zip", selection.novelId, serialized.itemCount, serialized.content.length);
  return {
    ...serialized,
    novelTitle: pkg.novelTitle,
    skippedItems,
  };
}

// ============ IPE-059-B: Thai-Novel upload export ============
// Same canonical published source authority and selection semantics as A;
// only the serialization target differs (flat upload-ready TXT files).

export interface ThaiNovelExportPreview {
  novelId: number;
  novelTitle: string;
  mode: "whole_novel" | "explicit_subset";
  /**
   * IPE-EXPORT-02: the ONE sale mode this preview validated and would
   * export - the request's `saleMode`, or the mode inferred for a legacy
   * single-mode call. Null when the novel has no published episode to
   * resolve one from. A response therefore always self-describes its tab.
   */
  saleMode: ExportSaleMode | null;
  /** Published episodes of the preview's OWN sale mode only (IPE-EXPORT-02). */
  sourceEpisodes: ExportPublishedEpisodeSummary[];
  entries: ThaiNovelPreviewEntry[];
  skippedItems: ExportSkippedItem[];
  /**
   * IPE-064R3: set when a WHOLE-novel selection expands past
   * MAX_EXPORT_ITEMS. The preview still returns sourceEpisodes so the
   * operator can pick a per-pack subset (the old behavior threw and made
   * over-500-chapter novels un-exportable); the ZIP download keeps failing
   * closed for over-limit selections.
   */
  overLimit: { itemCount: number; maxItems: number } | null;
  validationError: { code: string; message: string } | null;
  limits: {
    maxItems: number;
    maxPerItemBytes: number;
    maxTotalBytes: number;
  };
}

// IPE-064R4B review round 26 (P2): picker-preserving metadata for an explicit
// preview that failed on its own selected defect — novel title + every
// published episode so the dialog can render the checkbox list and the
// operator can deselect the bad item.
// IPE-EXPORT-02: the picker stays scoped to the tab the request was about.
// An explicit saleMode decides it; a legacy subset is classified by the
// requested rows that still resolve (a hard-deleted id has no mode of its
// own). With nothing to resolve a mode from, the legacy whole catalog is
// returned unchanged - this path never exports anything either way.
async function loadExportPreviewFallback(
  selection: ThaiNovelExportSelection
): Promise<{
  novelTitle: string;
  saleMode: ExportSaleMode | null;
  sourceEpisodes: ExportPublishedEpisodeSummary[];
}> {
  const source = await loadExportEpisodeSource(selection.novelId);
  let saleMode: ExportSaleMode | null = selection.saleMode ?? null;
  if (!saleMode && Array.isArray(selection.episodeIds)) {
    const resolvableModes = new Set(
      selection.episodeIds
        .map((id) => source.byId.get(id))
        .filter((row): row is ExportableEpisodeRow => row !== undefined)
        .map((row) => resolveSaleMode(row))
    );
    if (resolvableModes.size === 1) saleMode = Array.from(resolvableModes)[0] as ExportSaleMode;
  }
  const published = saleMode
    ? source.publishedEpisodes.filter((row) => resolveSaleMode(row) === saleMode)
    : source.publishedEpisodes;
  return {
    novelTitle: source.novelTitle,
    saleMode,
    sourceEpisodes: toPublishedSummaries(published),
  };
}

export async function buildThaiNovelExportPreview(
  selection: ThaiNovelExportSelection,
  options?: ThaiNovelExportOptions
): Promise<ThaiNovelExportPreview> {
  let pkg: NovelExportPackage;
  let skippedItems: ExportSkippedItem[];
  let publishedEpisodeSummaries: ExportPublishedEpisodeSummary[];
  let allPublishedItems: NovelExportItem[];
  let saleMode: ExportSaleMode | null;
  try {
    ({ pkg, skippedItems, publishedEpisodeSummaries, allPublishedItems, saleMode = null } =
      await buildNovelExportPackage(selection, THAI_NOVEL_UPLOAD_BUILD));
  } catch (error) {
    // IPE-064R4B review round 26 (P2) + round 32 (P2): an explicit subset that
    // names a defective episode is the RECOVERY path after the whole-novel
    // guidance — the dialog renders its picker from sourceEpisodes, so
    // rejecting here leaves the operator stuck with a stale selection. This
    // branch is EXPLICIT-SUBSET ONLY (a whole-novel request has no selection
    // to reconcile): both a hard-DELETEd selected episode (EXPORT_UNKNOWN_EPISODE)
    // and an unpublished/contentless one (EXPORT_EPISODE_MISSING_CONTENT) are
    // reported as validationError with the current picker catalog intact —
    // the client's R28 pruning removes the stale ID; the ZIP download path
    // stays fail-closed.
    const isExplicitSubset =
      Array.isArray(selection.episodeIds) && selection.episodeIds.length > 0;
    const recoverable =
      error instanceof NovelExportError &&
      (error.code === "EXPORT_EPISODE_MISSING_CONTENT" ||
        error.code === "EXPORT_UNKNOWN_EPISODE");
    if (isExplicitSubset && recoverable) {
      const fallback = await loadExportPreviewFallback(selection);
      return {
        novelId: selection.novelId,
        novelTitle: fallback.novelTitle,
        mode: "explicit_subset",
        saleMode: fallback.saleMode,
        sourceEpisodes: fallback.sourceEpisodes,
        entries: [],
        skippedItems: [],
        overLimit: null,
        validationError: { code: error.code, message: error.message },
        limits: {
          maxItems: MAX_EXPORT_ITEMS,
          maxPerItemBytes: MAX_EXPORT_PER_ITEM_BYTES,
          maxTotalBytes: MAX_EXPORT_TOTAL_BYTES,
        },
      };
    }
    throw error;
  }
  const isWholeSelection = !selection.episodeIds || selection.episodeIds.length === 0;
  // IPE-064R4B (P2): validation scope — whole-novel requests fail closed on
  // ANY published defect (surfaced as flags so sourceEpisodes still loads);
  // explicit subsets are validated against their own selected items only,
  // so unrelated unselected defects never block a valid per-pack export.
  const selectedItemIds = isWholeSelection
    ? null
    : new Set(selection.episodeIds ?? []);
  let entries: ThaiNovelExportEntry[];
  let overLimit: { itemCount: number; maxItems: number } | null = null;
  let validationError: { code: string; message: string } | null = null;
  try {
    // IPE-064R4B (P2): the full-set collision check runs here (not just in
    // the ZIP) so the preview can SURFACE defects — and for a whole-novel
    // request it must NOT hard-fail the response, or the subset selector
    // (sourceEpisodes) never loads and the operator cannot export any
    // per-pack subset around the defect.
    assertNoCrossPackChapterCollisions(allPublishedItems, selectedItemIds);
    entries = buildThaiNovelExportEntries(pkg, options);
  } catch (error) {
    // IPE-064R4B review round 26 (P2): recovery is no longer whole-selection
    // only — an explicit subset whose OWN items carry an identity/sale/size
    // defect also returns validationError so the picker stays alive; unrelated
    // unselected defects still throw (the subset scope rule above).
    if (
      error instanceof NovelExportError &&
      (error.code === "EXPORT_LIMIT_ITEMS" ||
        error.code === "EXPORT_INVALID_EPISODE_IDENTITY" ||
        error.code === "EXPORT_INVALID_SALE_METADATA" ||
        error.code === "EXPORT_LIMIT_ENTRY_BYTES" ||
        error.code === "EXPORT_LIMIT_TOTAL_BYTES")
    ) {
      overLimit =
        error.code === "EXPORT_LIMIT_ITEMS"
          ? {
              itemCount: Number(error.details?.itemCount ?? 0),
              maxItems: Number(error.details?.maxItems ?? MAX_EXPORT_ITEMS),
            }
          : null;
      validationError = { code: error.code, message: error.message };
      entries = [];
    } else {
      throw error;
    }
  }

  return {
    novelId: pkg.novelId,
    novelTitle: pkg.novelTitle,
    mode: isWholeSelection ? "whole_novel" : "explicit_subset",
    saleMode,
    sourceEpisodes: publishedEpisodeSummaries,
    entries: overLimit ? [] : buildThaiNovelPreviewRows(entries),
    skippedItems,
    overLimit,
    validationError,
    limits: {
      maxItems: MAX_EXPORT_ITEMS,
      maxPerItemBytes: MAX_EXPORT_PER_ITEM_BYTES,
      maxTotalBytes: MAX_EXPORT_TOTAL_BYTES,
    },
  };
}

export async function buildThaiNovelZipExport(
  selection: ThaiNovelExportSelection,
  options?: ThaiNovelExportOptions
): Promise<ReturnType<typeof buildThaiNovelExportZip> & { novelTitle: string; skippedItems: ExportSkippedItem[] }> {
  // Single-mode resolution happens inside buildNovelExportPackage, BEFORE
  // the collision set and the ZIP: a mixed or foreign-mode request fails
  // closed here and nothing is ever uploaded across tabs.
  const { pkg, skippedItems, allPublishedItems } = await buildNovelExportPackage(
    selection,
    THAI_NOVEL_UPLOAD_BUILD
  );
  assertNoCrossPackChapterCollisions(
    allPublishedItems,
    selection.episodeIds && selection.episodeIds.length > 0 ? new Set(selection.episodeIds) : null
  );
  const serialized = buildThaiNovelExportZip(pkg, options);
  logExportAudit("thainovel-zip", selection.novelId, serialized.itemCount, serialized.content.length);
  return {
    ...serialized,
    // Preserve legacy ZIP names for callers that do not specify the export tab.
    filename: selection.saleMode
      ? serialized.filename.replace(/\.zip$/, `-${THAI_SALE_MODE_LABEL[selection.saleMode]}.zip`)
      : serialized.filename,
    novelTitle: pkg.novelTitle,
    skippedItems,
  };
}

/**
 * IPE-EXPORT-02: content-free catalog for the Thai tabs (แพ็ก / รายบท), their
 * counts and the subset pickers. Read WITHOUT episode text, and each
 * episode is classified by the repo's own `resolveSaleMode` so a legacy row
 * (no saleMode column value) lands on the same tab the export itself uses.
 */
export async function buildThaiNovelExportCatalog(novelId: number): Promise<ThaiNovelExportCatalog> {
  const novel = await db.getNovelById(novelId, false);
  if (!novel) {
    throw new NovelExportError("EXPORT_NOVEL_NOT_FOUND", `ไม่พบนิยาย id ${novelId}`, {
      novelId,
    });
  }
  const episodes = await db.getEpisodeMetadataByNovelId(novelId);
  return {
    novelId,
    novelTitle: String(novel.title ?? ""),
    sourceEpisodes: episodes
      .filter((episode) => episode.isPublished === true)
      .map((episode) => ({
        episodeId: episode.id,
        episodeNumber: String(episode.episodeNumber ?? ""),
        title: String(episode.title ?? ""),
        saleMode: resolveSaleMode(episode),
      })),
  };
}

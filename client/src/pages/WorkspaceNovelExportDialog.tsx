/**
 * IPE-059-B — Workspace novel export dialog.
 *
 * Compact utility dialog (NOT part of the Draft → Checker → QC → Confirm →
 * Stage → Publish progression) exposing two clearly separated export modes:
 *
 * 1. Thai-Novel Upload — flat upload-ready TXT files (001.txt, ...) for the
 *    Thai-Novel portal, with start-number/prefix/append-filename options.
 * 2. IpeNovel Backup / Re-import — manifest.csv + contents/*.txt package
 *    compatible with the existing ZIP import (IPE-059-A contract).
 *
 * Preview is served by the same server serializer used for the download —
 * this component formats rows only and contains no serialization logic.
 * Export reads published episodes only; it never triggers any editorial
 * workflow action.
 *
 * IPE-EXPORT-02 — the Thai-Novel upload is split into two tabs, แพ็ก first
 * then รายบท, each with its published-episode count. A Thai upload is
 * single-mode: the tab decides which published episodes the scope, the
 * preview and the ZIP apply to, so a pack "1 - 50" and the standalone
 * chapters "1", "2" are two separate uploads instead of one colliding file
 * set. The default tab is แพ็ก when the novel has any, รายบท otherwise.
 */

import { useEffect, useMemo, useState } from "react";
import { navigateSaleTabs } from "@/lib/navigateSaleTabs";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { trpc } from "@/lib/trpc";
import {
  THAI_SALE_TABS,
  THAI_SALE_TAB_LABEL,
  backupSelectionIds,
  emptyThaiTabSelection,
  partitionThaiCatalog,
  pruneEpisodeSelection,
  pruneThaiTabSelection,
  resolveActiveThaiTab,
  sameExportRequest,
  scopedSubsetIds,
  thaiOverLimitBlocksDownload,
  toggleThaiTabEpisode,
  type ThaiSaleTab,
  type ThaiTabSelection,
} from "./workspaceNovelExportSelection";

export interface ExportDialogNovel {
  novelId: number;
  novelTitle: string;
}

interface WorkspaceNovelExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  novels: ExportDialogNovel[];
}

type ExportMode = "thainovel" | "backup";
type ExportScope = "whole" | "subset";

/**
 * Input handed to a query while NOTHING may be requested (no novel yet, or
 * a subset with nothing checked). `novelId: 0` is never a valid request, so
 * this key can never hold a cached response: the disabled query reports no
 * data, no error and no loading - a whole-tab preview can never leak into
 * the empty-subset state through the cache.
 */
const DISABLED_THAI_PREVIEW_INPUT = { novelId: 0, saleMode: "package" as const };
const DISABLED_BACKUP_PREVIEW_INPUT = { novelId: 0 };

/** Decode a bounded base64 payload and trigger a browser download. */
export function downloadBase64AsFile(contentBase64: string, filename: string, mimeType: string): void {
  const binary = atob(contentBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Reclaim the object URL once the download has been kicked off.
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function useDebouncedValue<T>(value: T, delayMs = 250): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

export function WorkspaceNovelExportDialog({ open, onOpenChange, novels }: WorkspaceNovelExportDialogProps) {
  const [mode, setMode] = useState<ExportMode>("thainovel");
  const [scope, setScope] = useState<ExportScope>("whole");
  const [selectedNovelId, setSelectedNovelId] = useState<number | null>(novels.length === 1 ? novels[0].novelId : null);
  // IPE-EXPORT-02: the subset selection is partitioned by Thai tab - a pack
  // checked on แพ็ก is never submitted under รายบท. Backup / Re-import lists
  // every published episode of the novel and exports the union.
  const [thaiSelection, setThaiSelection] = useState<ThaiTabSelection>(emptyThaiTabSelection);
  // The operator's explicit tab choice for the current novel; null follows
  // the default (แพ็ก when available, else รายบท). Reset with the novel.
  const [thaiTabOverride, setThaiTabOverride] = useState<ThaiSaleTab | null>(null);
  const [startEpisodeNumber, setStartEpisodeNumber] = useState("");
  const [titlePrefix, setTitlePrefix] = useState("");
  const [appendFilenameToTitle, setAppendFilenameToTitle] = useState(false);
  // IPE-064R3: title/id search over the novel list — filtering only affects
  // what the selector shows, never the current selection or the export scope.
  const [novelSearch, setNovelSearch] = useState("");

  useEffect(() => {
    if (!open) setNovelSearch("");
  }, [open]);

  const novelId = selectedNovelId ?? (novels.length === 1 ? novels[0].novelId : null);
  const filteredNovels = useMemo(() => {
    const query = novelSearch.trim().toLocaleLowerCase("th");
    if (!query) return novels;
    return novels.filter(
      (novel) =>
        novel.novelTitle.toLocaleLowerCase("th").includes(query) ||
        String(novel.novelId).includes(query)
    );
  }, [novels, novelSearch]);
  // Keep the current selection visible even when the search filters it out.
  const selectableNovels = useMemo(() => {
    if (novelId && !filteredNovels.some((novel) => novel.novelId === novelId)) {
      const current = novels.find((novel) => novel.novelId === novelId);
      return current ? [current, ...filteredNovels] : filteredNovels;
    }
    return filteredNovels;
  }, [filteredNovels, novels, novelId]);
  const parsedStart = Number(startEpisodeNumber);
  const validStart = startEpisodeNumber.trim() === "" || (Number.isInteger(parsedStart) && parsedStart >= 1);

  const debouncedStart = useDebouncedValue(startEpisodeNumber);
  const debouncedPrefix = useDebouncedValue(titlePrefix);
  const debouncedParsedStart = Number(debouncedStart);

  const thaiOptions = useMemo(
    () => ({
      ...(debouncedStart.trim() !== "" && Number.isInteger(debouncedParsedStart) && debouncedParsedStart >= 1 ? { startEpisodeNumber: debouncedParsedStart } : {}),
      ...(debouncedPrefix.trim() ? { titlePrefix: debouncedPrefix } : {}),
      ...(appendFilenameToTitle ? { appendFilenameToTitle: true } : {}),
    }),
    [debouncedStart, debouncedParsedStart, debouncedPrefix, appendFilenameToTitle]
  );

  // IPE-EXPORT-02: content-free published-episode catalog behind the Thai
  // tabs, their counts and every subset picker (Backup's included). Each
  // episode is classified SERVER-side by the repo's resolveSaleMode - legacy
  // fileUrl / range-number fallback included - so the dialog never guesses a
  // tab from the raw saleMode column. It is keyed by novel only: it does not
  // depend on the scope or the selection, so the picker can never vanish
  // while the operator is unchecking the last episode.
  const thaiCatalog = trpc.admin.novelExport.thaiNovelCatalog.useQuery(
    { novelId: novelId ?? 0 },
    { enabled: open && Boolean(novelId), retry: false }
  );
  const pickerEpisodes = thaiCatalog.data?.sourceEpisodes;
  const catalogTabs = useMemo(() => partitionThaiCatalog(pickerEpisodes), [pickerEpisodes]);
  const activeTab = resolveActiveThaiTab(
    thaiTabOverride,
    thaiCatalog.data ? { package: catalogTabs.package.length, chapter: catalogTabs.chapter.length } : null
  );

  // IPE-064R4B review round 28 (P2) + IPE-EXPORT-02: the catalog is the
  // authoritative picker — checkboxes render only from it. A selected episode
  // that becomes unpublished / contentless is absent from it, and without
  // reconciliation the stale ID stays selected invisibly while every
  // subsequent preview resubmits it. Prune EACH tab against its OWN list on
  // every successful response; pruneThaiTabSelection returns the same
  // reference when nothing changed, so React bails out and this can never
  // loop or refetch on its own. While the response is absent (loading /
  // error) the selection is left untouched.
  useEffect(() => {
    if (!pickerEpisodes) return;
    setThaiSelection((current) => pruneThaiTabSelection(current, partitionThaiCatalog(pickerEpisodes)));
  }, [pickerEpisodes]);

  // The Thai request the preview AND the download share: one tab, and either
  // the whole tab or an explicit non-empty subset of it. `null` means nothing
  // may be requested - no tab yet, a tab with nothing published, or
  // "ตอนที่เลือก" with nothing checked. In that state no query runs and no ZIP
  // can be requested, so an empty selection is never widened into a
  // whole-tab export.
  const thaiRequest = useMemo(() => {
    if (!activeTab || catalogTabs[activeTab].length === 0) return null;
    const subset = scopedSubsetIds(scope, thaiSelection[activeTab]);
    if (subset === null) return null;
    return { novelId: novelId ?? 0, saleMode: activeTab, ...subset, ...thaiOptions };
  }, [activeTab, catalogTabs, scope, thaiSelection, novelId, thaiOptions]);

  // Serves the Thai preview table (same serializer as the download). The
  // disabled input is a key that can never carry data (see
  // DISABLED_THAI_PREVIEW_INPUT), so `data` below is always the answer to
  // exactly the request shown - never another tab's, novel's or scope's.
  const thaiPreview = trpc.admin.novelExport.thaiNovelPreview.useQuery(
    thaiRequest ?? DISABLED_THAI_PREVIEW_INPUT,
    { enabled: open && thaiRequest !== null && mode === "thainovel", retry: false }
  );

  // IPE-EXPORT-02: the preview's own picker is the freshest word on the tab
  // it was about (it self-describes its novel and sale mode). A selected ID
  // the server no longer lists for that tab - hard-deleted, unpublished since,
  // or moved to the other sale mode - is pruned from THAT tab only, so a
  // stale selection heals itself instead of dead-ending the preview.
  const previewPicker = thaiPreview.data;
  useEffect(() => {
    if (!previewPicker || previewPicker.saleMode === null || previewPicker.novelId !== novelId) return;
    const tab = previewPicker.saleMode;
    const pickerIds = previewPicker.sourceEpisodes.map((episode) => episode.episodeId);
    setThaiSelection((current) => {
      const pruned = pruneEpisodeSelection(current[tab], pickerIds);
      return pruned === current[tab] ? current : { ...current, [tab]: pruned };
    });
  }, [previewPicker, novelId]);

  // IPE-EXPORT-02: Backup / Re-import is full-fidelity and keeps both its
  // scopes - the whole novel, or an explicit non-empty subset drawn from every
  // published episode. Same null rule: an empty subset requests nothing.
  const backupRequest = useMemo(() => {
    if (!novelId) return null;
    const subset = scopedSubsetIds(scope, backupSelectionIds(thaiSelection));
    return subset === null ? null : { novelId, ...subset };
  }, [scope, thaiSelection, novelId]);
  const backupPreview = trpc.admin.novelExport.preview.useQuery(backupRequest ?? DISABLED_BACKUP_PREVIEW_INPUT, {
    enabled: open && backupRequest !== null && mode === "backup",
    retry: false,
  });

  const thaiDownload = trpc.admin.novelExport.thaiNovelDownloadZip.useMutation();
  const backupDownload = trpc.admin.novelExport.downloadZip.useMutation();

  // IPE-EXPORT-02: exactly one request is on the table. Everything the
  // operator sees below - rows, banners, the download button - is derived
  // from it, so an error or an over-limit flag raised on แพ็ก can never show
  // up on รายบท, on another novel, or under a different scope.
  const submittable = mode === "thainovel" ? thaiRequest !== null : backupRequest !== null;

  const downloadPending = thaiDownload.isPending || backupDownload.isPending;
  // A download error belongs to the request that raised it: React Query keeps
  // one mutation per hook, so the error is shown only while the current
  // request is that very same one - never on the other tab or another novel.
  const downloadError =
    mode === "thainovel"
      ? thaiRequest && sameExportRequest(thaiDownload.variables, thaiRequest)
        ? thaiDownload.error
        : null
      : backupRequest && sameExportRequest(backupDownload.variables, backupRequest)
        ? backupDownload.error
        : null;
  const previewError = mode === "thainovel" ? (thaiCatalog.error ?? thaiPreview.error) : backupPreview.error;
  const previewLoading = mode === "thainovel" ? thaiCatalog.isFetching || thaiPreview.isFetching : backupPreview.isFetching;
  const entryCount = mode === "thainovel" ? (thaiPreview.data?.entries.length ?? 0) : (backupPreview.data?.exportItemCount ?? 0);
  // IPE-064R3: whole-novel Thai export over MAX_EXPORT_ITEMS — the preview
  // still returns sourceEpisodes (per-pack subset is the way out), but the
  // whole-scope download stays disabled/fail-closed.
  const thaiOverLimit = thaiPreview.data?.overLimit ?? null;
  // IPE-064R4B (P2): a data defect (collision / malformed pack) surfaced by
  // the whole-novel request — per-pack subsets remain exportable.
  const thaiValidationError = thaiPreview.data?.validationError ?? null;
  // IPE-064R4B review round 30 (P2): the Thai chapter limit must gate ONLY
  // the Thai-Novel download — thaiPreview data stays cached when the
  // operator switches to Backup mode, and the previously unscoped flag kept
  // the independently valid Backup download disabled. Banners are likewise
  // Thai-mode scoped; Backup eligibility derives from Backup state alone.
  const wholeScopeOverLimit = thaiOverLimitBlocksDownload(mode, scope, thaiOverLimit);
  const downloadDisabled =
    !novelId ||
    (mode === "thainovel" && (!validStart || debouncedStart !== startEpisodeNumber || debouncedPrefix !== titlePrefix)) ||
    previewLoading ||
    Boolean(previewError) ||
    entryCount === 0 ||
    downloadPending ||
    !submittable ||
    wholeScopeOverLimit ||
    Boolean(mode === "thainovel" && thaiValidationError);

  const handleDownload = () => {
    if (!novelId) return;
    const onSuccess = (result: { contentBase64: string; filename: string; mimeType: string }) => {
      downloadBase64AsFile(result.contentBase64, result.filename, result.mimeType);
    };
    if (mode === "thainovel") {
      if (thaiRequest) thaiDownload.mutate(thaiRequest, { onSuccess });
    } else if (backupRequest) {
      backupDownload.mutate(backupRequest, { onSuccess });
    }
  };

  // IPE-EXPORT-02: the subset picker. Thai mode lists the ACTIVE tab only;
  // Backup lists every published episode. Each row toggles the selection of
  // its own tab, so checking a pack for a backup never drops it into the
  // รายบท request.
  const pickerRows = useMemo(() => {
    if (mode === "backup") {
      return (pickerEpisodes ?? []).map((episode) => ({ tab: episode.saleMode, episode }));
    }
    return activeTab ? catalogTabs[activeTab].map((episode) => ({ tab: activeTab, episode })) : [];
  }, [mode, pickerEpisodes, activeTab, catalogTabs]);
  // "ทั้งเรื่อง" would be a false promise on a Thai tab - whole means whole
  // TAB there; only the Backup really covers the whole novel.
  const wholeScopeLabel = mode === "thainovel" ? "ทั้งหมดในหมวดนี้" : "ทั้งเรื่อง";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto" data-testid="workspace-novel-export-dialog">
        <DialogHeader>
          <DialogTitle>ส่งออกนิยาย</DialogTitle>
          <DialogDescription>ส่งออกเฉพาะตอนที่เผยแพร่แล้ว (canonical published content)</DialogDescription>
        </DialogHeader>

        {novels.length === 0 ? (
          <p className="text-sm text-muted-foreground">Workspace นี้ยังไม่ได้ผูกนิยาย</p>
        ) : (
          <div className="space-y-4">
            {novels.length > 1 && (
              <div className="space-y-1">
                <label className="text-sm font-medium" htmlFor="workspace-export-novel">
                  นิยาย
                </label>
                <input
                  type="search"
                  data-testid="export-novel-search"
                  aria-label="ค้นหาชื่อเรื่อง / Novel ID"
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                  placeholder="พิมพ์ค้นหาชื่อเรื่อง / Novel ID"
                  value={novelSearch}
                  onChange={(event) => setNovelSearch(event.target.value)}
                />
                {selectableNovels.length === 0 ? (
                  <p className="rounded-md border border-dashed p-2 text-sm text-muted-foreground">
                    ไม่พบเรื่องที่ตรงกับการค้นหา
                  </p>
                ) : (
                  <select
                    id="workspace-export-novel"
                    className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                    value={novelId ?? ""}
                    onChange={(event) => {
                      // IPE-064R4B review round 30 (P2): episode IDs belong to
                      // ONE novel — carrying a subset selection across a novel
                      // switch submits foreign IDs with the new novelId and the
                      // preview rejects EXPORT_UNKNOWN_EPISODE before the R28
                      // pruning effect ever sees a successful response. Clear
                      // the subset selection atomically as part of the novel
                      // transition; scope/mode/Thai options/search stay as-is.
                      // IPE-EXPORT-02: both tabs' selections AND the tab choice
                      // are per novel — neither may leak into the next novel.
                      const nextNovelId = Number(event.target.value) || null;
                      if (nextNovelId !== novelId) {
                        setThaiSelection(emptyThaiTabSelection());
                        setThaiTabOverride(null);
                      }
                      setSelectedNovelId(nextNovelId);
                    }}
                  >
                    <option value="" disabled>เลือกนิยาย</option>
                    {selectableNovels.map((novel) => (
                      <option key={novel.novelId} value={novel.novelId}>
                        {novel.novelTitle}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}

            <fieldset className="space-y-1">
              <legend className="text-sm font-medium">รูปแบบการส่งออก</legend>
              <div className="flex flex-col gap-1">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="export-mode"
                    data-testid="export-mode-thainovel"
                    checked={mode === "thainovel"}
                    onChange={() => setMode("thainovel")}
                  />
                  Thai-Novel Upload (ไฟล์ TXT แบบแบนสำหรับอัปโหลด)
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="export-mode"
                    data-testid="export-mode-backup"
                    checked={mode === "backup"}
                    onChange={() => setMode("backup")}
                  />
                  IpeNovel Backup / Re-import (manifest.csv + contents/*.txt)
                </label>
              </div>
            </fieldset>

            {/* IPE-EXPORT-02: Thai tabs — แพ็ก first, then รายบท, each with its
                published-episode count. One tab is active at a time and the
                scope, preview and ZIP below apply to it alone. */}
            {mode === "thainovel" && (
              <div className="space-y-1" data-testid="export-thai-tabs">
                <p className="text-sm font-medium" id="workspace-export-thai-tab-label">
                  หมวด Thai-Novel
                </p>
                <div role="tablist" onKeyDown={navigateSaleTabs} aria-labelledby="workspace-export-thai-tab-label" className="flex gap-2 border-b">
                  {THAI_SALE_TABS.map((tab) => {
                    const count = thaiCatalog.data ? catalogTabs[tab].length : null;
                    const selected = activeTab === tab;
                    return (
                      <button
                        key={tab}
                        type="button"
                        role="tab"
                        id={`workspace-export-tab-${tab}`}
                        aria-controls="workspace-export-preview"
                        aria-selected={selected}
                        disabled={!count}
                        tabIndex={selected ? 0 : -1}
                        data-testid={`export-thai-tab-${tab}`}
                        onClick={() => setThaiTabOverride(tab)}
                        className={`disabled:opacity-50 disabled:cursor-not-allowed border-b-2 px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap ${
                          selected
                            ? "border-blue-600 text-blue-600"
                            : "border-transparent text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {THAI_SALE_TAB_LABEL[tab]}
                        {count === null ? "" : ` (${count})`}
                      </button>
                    );
                  })}
                </div>
                <p className="text-xs text-muted-foreground">
                  อัปโหลดได้ทีละหมวด — แพ็กและรายบทที่เลขบทซ้อนกันต้องแยกไฟล์กัน ขอบเขตด้านล่างใช้กับหมวดที่เลือกเท่านั้น
                </p>
              </div>
            )}

            <fieldset className="space-y-1">
              <legend className="text-sm font-medium">ขอบเขต</legend>
              <div className="flex flex-col gap-1">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="export-scope"
                    data-testid="export-scope-whole"
                    checked={scope === "whole"}
                    onChange={() => setScope("whole")}
                  />
                  {wholeScopeLabel}
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="export-scope"
                    data-testid="export-scope-subset"
                    checked={scope === "subset"}
                    onChange={() => setScope("subset")}
                  />
                  ตอนที่เลือก
                </label>
              </div>
              {scope === "subset" && (
                <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border p-2" data-testid="export-subset-picker">
                  {pickerRows.map(({ tab, episode }) => (
                    <label key={episode.episodeId} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={thaiSelection[tab].includes(episode.episodeId)}
                        onChange={() => setThaiSelection((current) => toggleThaiTabEpisode(current, tab, episode.episodeId))}
                      />
                      {episode.episodeNumber} · {episode.title}
                    </label>
                  ))}
                  {pickerRows.length === 0 && thaiCatalog.isError && (
                    <p className="text-sm text-destructive">โหลดรายการตอนไม่สำเร็จ — {thaiCatalog.error.message}</p>
                  )}
                  {pickerRows.length === 0 && !thaiCatalog.isError && thaiCatalog.isFetching && (
                    <p className="text-sm text-muted-foreground">กำลังโหลดรายการตอน…</p>
                  )}
                  {pickerRows.length === 0 && !thaiCatalog.isError && !thaiCatalog.isFetching && (
                    <p className="text-sm text-muted-foreground">
                      {mode === "thainovel" ? "ไม่มีตอนที่เผยแพร่แล้วในหมวดนี้" : "ไม่มีตอนที่เผยแพร่แล้ว"}
                    </p>
                  )}
                </div>
              )}
            </fieldset>

            {mode === "thainovel" && (
              <fieldset className="space-y-2" data-testid="export-thainovel-options">
                <legend className="text-sm font-medium">ตัวเลือก Thai-Novel</legend>
                <div className="flex items-center gap-2 text-sm">
                  <label htmlFor="workspace-export-start">เริ่มเลขบทใหม่</label>
                  <input
                    id="workspace-export-start"
                    type="number"
                    min={1}
                    className="h-9 w-24 rounded-md border bg-background px-3 text-sm"
                    data-testid="export-option-start-number"
                    value={startEpisodeNumber}
                    placeholder="ตามต้นฉบับ"
                    onChange={(event) => setStartEpisodeNumber(event.target.value)}
                  />
                  {!validStart && <span className="text-xs text-destructive">ต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป หรือเว้นว่างเพื่อใช้เลขบทต้นฉบับ</span>}
                </div>
                <div className="flex items-center gap-2 text-sm">
                  <label htmlFor="workspace-export-prefix">คำนำหน้าชื่อตอน</label>
                  <input
                    id="workspace-export-prefix"
                    type="text"
                    className="h-9 flex-1 rounded-md border bg-background px-3 text-sm"
                    placeholder="เช่น ตอนที่"
                    data-testid="export-option-title-prefix"
                    value={titlePrefix}
                    onChange={(event) => setTitlePrefix(event.target.value)}
                  />
                </div>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    data-testid="export-option-append-filename"
                    checked={appendFilenameToTitle}
                    onChange={(event) => setAppendFilenameToTitle(event.target.checked)}
                  />
                  เพิ่มชื่อไฟล์ต่อท้ายชื่อตอน
                </label>
                <p className="text-xs text-muted-foreground">
                  {activeTab === "chapter" ? "ส่งออกเฉพาะรายบทที่เลือกในหมวดนี้" : "ระบบจะแยกแพ็กเป็นบทและตัดบรรทัดชื่อแพ็กออก"} แต่ละบทจะบันทึกเป็นไฟล์ TXT (UTF-8) แยกกัน
                </p>
              </fieldset>
            )}

            {mode === "backup" && (
              <p className="text-xs text-muted-foreground" data-testid="export-backup-explanation">
                แพ็กสำรองประกอบด้วย manifest.csv และโฟลเดอร์ contents/*.txt ซึ่งนำกลับเข้าระบบผ่าน ZIP Import เดิมได้
              </p>
            )}

            {mode === "thainovel" && thaiValidationError && scope === "whole" && (
              <div className="space-y-1 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="export-validation-error-banner">
                <p className="font-medium">ตรวจพบปัญหาข้อมูลในหมวดนี้ — ส่งออกแบบ "{wholeScopeLabel}" ไม่ได้</p>
                <p className="text-xs">{thaiValidationError.message} — เลือกโหมด "เลือกบางตอน" แล้วติ๊กรายการในหมวดนี้ที่ถูกต้องเพื่อส่งออกเป็นชุด</p>
              </div>
            )}
            {/* IPE-064R4B review round 27 (P2): subset recovery must surface
                its OWN validation failure — the preview returns
                validationError with the picker intact, so hiding this banner
                left only the generic empty message and the operator could not
                tell which selected pack failed or why. */}
            {mode === "thainovel" && thaiValidationError && scope === "subset" && (
              <div className="space-y-1 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="export-subset-validation-error-banner">
                <p className="font-medium">ตรวจพบปัญหาข้อมูลในรายการที่เลือก — ส่งออกชุดนี้ไม่ได้</p>
                <p className="text-xs">{thaiValidationError.message} — ตรวจแพ็กที่เกี่ยวข้องใน Workspace หรือถอนติ๊กรายการที่มีปัญหาออก แล้วลองใหม่</p>
              </div>
            )}

            {mode === "thainovel" && thaiOverLimit && scope === "whole" && (
              <div className="space-y-1 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="export-over-limit-banner">
                <p className="font-medium">
                  หมวดนี้แยกออกมาได้ {thaiOverLimit.itemCount.toLocaleString()} บท — เกินลิมิตต่อไฟล์ ({thaiOverLimit.maxItems} บท)
                </p>
                <p className="text-xs">
                  ส่งออกแบบ "{wholeScopeLabel}" ไม่ได้ — เลือกโหมด "เลือกบางตอน" แล้วติ๊กเลือกรายการในหมวดนี้ (ต่อไฟล์ไม่เกิน {thaiOverLimit.maxItems} บท) แล้วส่งออกเป็นชุด
                </p>
              </div>
            )}
            {/* Round 27 (P2): same for an oversized subset selection. */}
            {mode === "thainovel" && thaiOverLimit && scope === "subset" && (
              <div className="space-y-1 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="export-subset-over-limit-banner">
                <p className="font-medium">
                  รายการที่เลือกแยกออกมาได้ {thaiOverLimit.itemCount.toLocaleString()} บท — เกินลิมิตต่อไฟล์ ({thaiOverLimit.maxItems} บท)
                </p>
                <p className="text-xs">
                  ถอนติ๊กรายการออกจนไม่เกิน {thaiOverLimit.maxItems} บท แล้วส่งออกเป็นชุด (ส่งออกหลายรอบได้)
                </p>
              </div>
            )}

            <div
              id="workspace-export-preview"
              role={mode === "thainovel" && activeTab ? "tabpanel" : undefined}
              aria-labelledby={mode === "thainovel" && activeTab ? `workspace-export-tab-${activeTab}` : undefined}
              className="space-y-1 [overflow-wrap:anywhere]"
              data-testid="export-preview-table"
            >
              <p className="text-sm font-medium">ตัวอย่างผลลัพธ์</p>
              {mode === "thainovel" ? (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      <th className="py-1 pr-2">ตอนต้นทาง</th>
                      <th className="py-1 pr-2">ชื่อไฟล์</th>
                      <th className="py-1">ชื่อในไฟล์</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(thaiPreview.data?.entries ?? []).map((entry) => (
                      <tr key={`${entry.episodeId}:${entry.sourceChapterNumber}:${entry.filename}`} className="border-t">
                        <td className="py-1 pr-2">
                          {entry.sourceEpisodeNumber === entry.sourceChapterNumber
                            ? entry.sourceChapterNumber
                            : `${entry.sourceEpisodeNumber} → ${entry.sourceChapterNumber}`}
                        </td>
                        <td className="py-1 pr-2">{entry.filename}</td>
                        <td className="py-1">{entry.title}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="text-sm text-muted-foreground">
                  <p>
                    ตอนที่จะส่งออก: {backupPreview.data?.exportItemCount ?? 0}
                    {(backupPreview.data?.skippedItems.length ?? 0) > 0 && ` (ข้าม ${backupPreview.data?.skippedItems.length} ตอนที่ไม่มีเนื้อหา)`}
                  </p>
                  <p className="truncate">{(backupPreview.data?.filenames ?? []).join(", ") || "-"}</p>
                </div>
              )}
              {previewLoading && <p className="text-xs text-muted-foreground">กำลังโหลดตัวอย่าง…</p>}
              {previewError && <p className="text-xs text-destructive">{previewError.message}</p>}
              {/* IPE-EXPORT-02: "ตอนที่เลือก" with nothing checked is a
                  complete, valid state of its own - it is NOT "nothing to
                  export", and it must never fall back to showing the whole
                  tab's preview. */}
              {!previewLoading && !previewError && !submittable && scope === "subset" && (
                <p className="text-xs text-muted-foreground" data-testid="export-empty-subset-hint">
                  ยังไม่ได้เลือกตอน — ติ๊กตอนในรายการเพื่อส่งออกเฉพาะที่เลือก
                </p>
              )}
              {/* A Thai tab with nothing published is a plain empty state,
                  not an error: no whole-tab request is made for it at all. */}
              {!previewLoading && !previewError && !submittable && scope === "whole" && mode === "thainovel" && (
                <p className="text-xs text-muted-foreground" data-testid="export-empty-tab-hint">
                  {novelId ? "ไม่มีตอนที่เผยแพร่แล้วในหมวดนี้" : "เลือกนิยายเพื่อดูตัวอย่าง"}
                </p>
              )}
              {!previewLoading && !previewError && submittable && entryCount === 0 && (
                <p className="text-xs text-muted-foreground">ไม่มีตอนที่เผยแพร่และมีเนื้อหาให้ส่งออก</p>
              )}
              {mode === "thainovel" && (thaiPreview.data?.skippedItems.length ?? 0) > 0 && (
                <p className="text-xs text-muted-foreground">ข้าม {thaiPreview.data?.skippedItems.length} ตอนที่ไม่มีเนื้อหา</p>
              )}
            </div>

            {downloadError && <p className="text-sm text-destructive">{downloadError.message}</p>}

            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                ปิด
              </Button>
              <Button
                type="button"
                data-testid="export-download-zip"
                disabled={downloadDisabled}
                onClick={handleDownload}
              >
                {downloadPending ? "กำลังสร้างไฟล์…" : "ดาวน์โหลด ZIP"}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// IPE-059-B - Static UI contract tests for the Workspace novel export
// dialog. Per repo convention (no jsdom/RTL), these read the component and
// page sources as text and pin the integration contract: two clearly
// separated export modes, preview-before-download, safe Blob download with
// object-URL revocation, and zero coupling to the editorial workflow.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../../", import.meta.url);
const source = (path: string) => readFileSync(new URL(path, root), "utf8");

describe("WorkspaceNovelExportDialog UI contract", () => {
  const dialog = source("client/src/pages/WorkspaceNovelExportDialog.tsx");

  it("exposes exactly two export modes with Thai-Novel Upload as default", () => {
    expect(dialog).toContain('data-testid="export-mode-thainovel"');
    expect(dialog).toContain('data-testid="export-mode-backup"');
    expect(dialog).toContain(`useState<ExportMode>("thainovel")`);
    expect(dialog).toContain("Thai-Novel Upload");
    expect(dialog).toContain("IpeNovel Backup / Re-import");
  });

  it("keeps mode settings separated (Thai-Novel options render only in thainovel mode)", () => {
    expect(dialog).toContain('{mode === "thainovel" && (');
    expect(dialog).toContain('data-testid="export-option-start-number"');
    expect(dialog).toContain('data-testid="export-option-title-prefix"');
    expect(dialog).toContain('data-testid="export-option-append-filename"');
    expect(dialog).toContain('data-testid="export-backup-explanation"');
    // Backup explanation is bound to backup mode, not rendered globally
    expect(dialog).toContain('{mode === "backup" && (');
  });

  it("renders a preview table derived from the server serializer before download", () => {
    expect(dialog).toContain('data-testid="export-preview-table"');
    expect(dialog).toContain("admin.novelExport.thaiNovelPreview.useQuery");
    expect(dialog).toContain("admin.novelExport.thaiNovelDownloadZip.useMutation");
    expect(dialog).toContain("admin.novelExport.preview.useQuery");
    expect(dialog).toContain("admin.novelExport.downloadZip.useMutation");
    // No serialization logic in the component - server owns entry building
    expect(dialog).not.toMatch(/padStart|manifest\.csv.*join|buildThaiNovel/);
  });

  it("supports whole-novel and selected-subset scopes", () => {
    expect(dialog).toContain('data-testid="export-scope-whole"');
    expect(dialog).toContain('data-testid="export-scope-subset"');
    expect(dialog).toContain("sourceEpisodes");
  });

  it("downloads via Blob with correct MIME and revokes the object URL", () => {
    expect(dialog).toContain("downloadBase64AsFile");
    expect(dialog).toContain("new Blob([bytes], { type: mimeType })");
    expect(dialog).toContain("URL.createObjectURL(blob)");
    expect(dialog).toContain("URL.revokeObjectURL(url)");
    expect(dialog).toContain("atob(contentBase64)");
  });

  it("disables download while invalid and shows bounded errors", () => {
    expect(dialog).toContain('data-testid="export-download-zip"');
    expect(dialog).toContain("disabled={downloadDisabled}");
    expect(dialog).toContain("const downloadDisabled =");
    expect(dialog).toContain("downloadError.message");
    expect(dialog).toContain("previewError.message");
  });

  it("documents the published-only boundary in the UI", () => {
    expect(dialog).toContain("ส่งออกเฉพาะตอนที่เผยแพร่แล้ว");
  });

  it("filters the novel list with a title/id search box (IPE-064R3)", () => {
    expect(dialog).toContain('data-testid="export-novel-search"');
    expect(dialog).toContain("ค้นหาชื่อเรื่อง / Novel ID");
    expect(dialog).toContain("filteredNovels");
    // Filtering is display-only: the current selection stays visible even
    // when the search excludes it.
    expect(dialog).toContain("const selectableNovels = useMemo(");
    expect(dialog).toContain("ไม่พบเรื่องที่ตรงกับการค้นหา");
  });

  it("surfaces an over-limit banner and blocks the whole-scope download (IPE-064R3)", () => {
    expect(dialog).toContain('data-testid="export-over-limit-banner"');
    expect(dialog).toContain("const thaiOverLimit = thaiPreview.data?.overLimit ?? null;");
    // The whole-scope ZIP stays fail-closed while the per-pack subset is the
    // advertised way out. IPE-064R4B R30 (P2): the limit gate is scoped to
    // THAI mode — the cached thaiPreview must not keep the independently
    // valid Backup download disabled after a mode switch.
    expect(dialog).toContain("thaiOverLimitBlocksDownload(mode, scope, thaiOverLimit)");
    expect(dialog).toContain("wholeScopeOverLimit ||");
    // IPE-064R4B (P2): a whole-scope data defect (collision / malformed pack)
    // is surfaced as a banner; per-pack subsets stay exportable around it.
    expect(dialog).toContain("const thaiValidationError = thaiPreview.data?.validationError ?? null;");
    expect(dialog).toContain('data-testid="export-validation-error-banner"');
    expect(dialog).toContain('Boolean(mode === "thainovel" && thaiValidationError)');
    expect(dialog).toContain("เลือกโหมด \"เลือกบางตอน\"");
  });

  it("prunes stale selected episodes against the recovery picker (IPE-064R4B R28)", () => {
    // The returned published-episode set is the authoritative picker — a
    // selected episode that becomes unpublished / contentless is absent from
    // it, and the stale ID must be pruned automatically instead of staying
    // selected invisibly (checkboxes render only from that set).
    // IPE-EXPORT-02: the picker is the content-free catalog, and EACH Thai
    // tab is pruned against its own list.
    expect(dialog).toContain('from "./workspaceNovelExportSelection"');
    expect(dialog).toContain("pruneEpisodeSelection");
    expect(dialog).toContain("const pickerEpisodes = thaiCatalog.data?.sourceEpisodes;");
    // Never prune while the response is absent (loading / error) — the
    // selection must not be blanket-cleared by a missing response.
    expect(dialog).toContain("if (!pickerEpisodes) return;");
    // Prune goes through the functional updater with the reference-stable
    // helpers, so it cannot loop or refetch on its own.
    expect(dialog).toContain(
      "setThaiSelection((current) => pruneThaiTabSelection(current, partitionThaiCatalog(pickerEpisodes)))"
    );
    expect(dialog).toContain("}, [pickerEpisodes]);");
    // The preview's own picker stays the freshest word on the tab it was
    // about: it self-describes its novel and sale mode, and only that tab is
    // healed.
    expect(dialog).toContain(
      "if (!previewPicker || previewPicker.saleMode === null || previewPicker.novelId !== novelId) return;"
    );
    expect(dialog).toContain("const pruned = pruneEpisodeSelection(current[tab], pickerIds);");
    expect(dialog).toContain("return pruned === current[tab] ? current : { ...current, [tab]: pruned };");
  });

  it("isolates the Thai over-limit to Thai mode and resets cross-novel subsets (IPE-064R4B R30)", () => {
    // P2 #1: the Thai expansion limit gates ONLY the Thai-Novel download —
    // the cached thaiPreview must not keep Backup disabled after a mode
    // switch (the helper pins Thai mode + whole scope + overLimit).
    expect(dialog).toContain('thaiOverLimitBlocksDownload(mode, scope, thaiOverLimit)');
    // Over-limit/limit banners stay Thai-mode scoped as well.
    expect(dialog).toContain('{mode === "thainovel" && thaiOverLimit && scope === "whole" && (');
    expect(dialog).toContain('{mode === "thainovel" && thaiOverLimit && scope === "subset" && (');

    // P2 #2: episode IDs belong to one novel — changing novels clears the
    // subset selection atomically inside the novel-select handler (the R28
    // pruning cannot recover a preview that fails with
    // EXPORT_UNKNOWN_EPISODE before a successful response).
    // IPE-EXPORT-02: BOTH tabs' selections and the tab choice are cleared,
    // and nothing selection-shaped survives the switch outside that block.
    const nextNovelId = dialog.indexOf("const nextNovelId = Number(event.target.value) || null;");
    const novelApplied = dialog.indexOf("setSelectedNovelId(nextNovelId);");
    expect(nextNovelId).toBeGreaterThan(-1);
    expect(novelApplied).toBeGreaterThan(nextNovelId);
    const novelSwitch = dialog.slice(nextNovelId, novelApplied);
    expect(novelSwitch).toContain("if (nextNovelId !== novelId) {");
    expect(novelSwitch).toContain("setThaiSelection(emptyThaiTabSelection());");
    expect(novelSwitch).toContain("setThaiTabOverride(null);");
    expect(dialog).not.toContain("setSelectedEpisodeIds(");

    // Search text stays display-only — the search input's onChange must
    // never touch the subset selection.
    expect(dialog).toContain("onChange={(event) => setNovelSearch(event.target.value)}");

    // R28 picker pruning remains intact.
    expect(dialog).toContain("pruneEpisodeSelection");
  });

  // ==========================================================================
  // IPE-EXPORT-02 — Thai tabs แพ็ก / รายบท.
  // ==========================================================================
  it("renders Thai tabs แพ็ก then รายบท with published counts, defaulting to แพ็ก when available (IPE-EXPORT-02)", () => {
    expect(dialog).toContain('data-testid="export-thai-tabs"');
    expect(dialog).toContain('role="tablist"');
    expect(dialog).toContain("{THAI_SALE_TABS.map((tab) => {");
    expect(dialog).toContain("data-testid={`export-thai-tab-${tab}`}");
    expect(dialog).toContain("aria-selected={selected}");
    expect(dialog).toContain("{THAI_SALE_TAB_LABEL[tab]}");
    // Counts come from the server catalog, and no count is shown before it loaded.
    expect(dialog).toContain("const count = thaiCatalog.data ? catalogTabs[tab].length : null;");
    // Default แพ็ก when available, else รายบท; no tab before the catalog loaded.
    expect(dialog).toContain("const activeTab = resolveActiveThaiTab(");
    // The tabs are Thai-mode only — Backup / Re-import exports everything.
    expect(dialog).toMatch(/\{mode === "thainovel" && \(\r?\n\s*<div className="space-y-1" data-testid="export-thai-tabs">/);
  });

  it("classifies the tabs with the server catalog, never by guessing from a raw column (IPE-EXPORT-02)", () => {
    expect(dialog).toContain("admin.novelExport.thaiNovelCatalog.useQuery");
    // Keyed by novel only — never by scope or selection, so the picker can
    // not vanish while the operator unchecks the last episode.
    expect(dialog).toMatch(/\{ novelId: novelId \?\? 0 \},\r?\n\s*\{ enabled: open && Boolean\(novelId\), retry: false \}/);
    expect(dialog).toContain("const catalogTabs = useMemo(() => partitionThaiCatalog(pickerEpisodes), [pickerEpisodes]);");
  });

  it("scopes every Thai request to ONE tab and never mixes selections across tabs (IPE-EXPORT-02)", () => {
    // The request is built from the active tab and THAT tab's selection only.
    expect(dialog).toContain("if (!activeTab || catalogTabs[activeTab].length === 0) return null;");
    expect(dialog).toContain("const subset = scopedSubsetIds(scope, thaiSelection[activeTab]);");
    expect(dialog).toContain("return { novelId: novelId ?? 0, saleMode: activeTab, ...subset, ...thaiOptions };");
    // saleMode is a Thai-upload concept only: its only two uses are the
    // never-enabled Thai key and the Thai request - never the Backup request.
    expect(dialog.match(/saleMode:.*/g)).toEqual([
      'saleMode: "package" as const };',
      "saleMode: activeTab, ...subset, ...thaiOptions };",
    ]);
    expect(dialog).toContain("return subset === null ? null : { novelId, ...subset };");
    // The subset picker lists the active tab only (Thai) or everything (Backup),
    // and each row toggles its own tab's selection.
    expect(dialog).toContain("return activeTab ? catalogTabs[activeTab].map((episode) => ({ tab: activeTab, episode })) : [];");
    expect(dialog).toContain("return (pickerEpisodes ?? []).map((episode) => ({ tab: episode.saleMode, episode }));");
    expect(dialog).toContain("toggleThaiTabEpisode(current, tab, episode.episodeId)");
    expect(dialog).toContain("checked={thaiSelection[tab].includes(episode.episodeId)}");
  });

  it("never broadens an empty subset selection into a whole-tab request (IPE-EXPORT-02)", () => {
    // null = nothing may be requested; the query then runs disabled against a
    // key that can never hold data.
    expect(dialog).toContain("if (subset === null) return null;");
    expect(dialog).toContain("thaiRequest ?? DISABLED_THAI_PREVIEW_INPUT");
    expect(dialog).toContain("backupRequest ?? DISABLED_BACKUP_PREVIEW_INPUT");
    expect(dialog).toContain("const DISABLED_THAI_PREVIEW_INPUT = { novelId: 0, saleMode: \"package\" as const };");
    expect(dialog).toContain("const DISABLED_BACKUP_PREVIEW_INPUT = { novelId: 0 };");
    expect(dialog).toContain("{ enabled: open && thaiRequest !== null && mode === \"thainovel\", retry: false }");
    expect(dialog).toContain("enabled: open && backupRequest !== null && mode === \"backup\",");
    // Download is gated on a submittable request, and so is the mutate call.
    expect(dialog).toContain("const submittable = mode === \"thainovel\" ? thaiRequest !== null : backupRequest !== null;");
    expect(dialog).toContain("!submittable ||");
    expect(dialog).toContain("if (thaiRequest) thaiDownload.mutate(thaiRequest, { onSuccess });");
    expect(dialog).toContain("} else if (backupRequest) {");
    // The empty-subset state says so instead of showing a whole-tab preview.
    expect(dialog).toContain('data-testid="export-empty-subset-hint"');
    expect(dialog).toContain("{!previewLoading && !previewError && !submittable && scope === \"subset\" && (");
    expect(dialog).toContain("{!previewLoading && !previewError && submittable && entryCount === 0 && (");
  });

  it("never shows another tab's rows, errors or limit flags (IPE-EXPORT-02)", () => {
    // A download error is attributed to the request that raised it.
    expect(dialog).toContain("sameExportRequest(thaiDownload.variables, thaiRequest)");
    expect(dialog).toContain("sameExportRequest(backupDownload.variables, backupRequest)");
    // The catalog is read for the active tab only; "whole" means the whole TAB.
    expect(dialog).toContain('const wholeScopeLabel = mode === "thainovel" ? "ทั้งหมดในหมวดนี้" : "ทั้งเรื่อง";');
  });

  it("keeps Backup / Re-import whole and subset over every published episode (IPE-EXPORT-02)", () => {
    expect(dialog).toContain("const subset = scopedSubsetIds(scope, backupSelectionIds(thaiSelection));");
    expect(dialog).toContain("admin.novelExport.preview.useQuery");
    expect(dialog).toContain("admin.novelExport.downloadZip.useMutation");
    expect(dialog).toContain("backupDownload.mutate(backupRequest, { onSuccess });");
  });
});

describe("WorkspacePage export integration contract", () => {
  const page = source("client/src/pages/WorkspacePage.tsx");
  const toolbar = source("client/src/pages/WorkspaceEditorialToolbar.tsx");

  it("mounts the export dialog and a compact trigger in the workspace utility row", () => {
    expect(page).toContain('from "./WorkspaceNovelExportDialog"');
    expect(page).toContain("WorkspaceNovelExportDialog");
    expect(page).toContain('data-testid="workspace-novel-export-trigger"');
    expect(page).toContain("ส่งออก");
  });

  it("keeps export out of the editorial primary progression", () => {
    // The editorial toolbar (Draft→Checker→QC→Confirm→Stage primary CTA)
    // must remain untouched by the export feature.
    expect(toolbar).not.toContain("Export");
    expect(toolbar).not.toContain("ส่งออก");
    expect(toolbar).not.toContain("novelExport");
  });

  it("does not trigger any editorial workflow action from the export wiring", () => {
    // Isolate the actual wiring block: from the trigger button to the end of
    // the dialog render - not the rest of the page.
    const triggerIndex = page.indexOf('data-testid="workspace-novel-export-trigger"');
    const dialogRenderIndex = page.indexOf("<WorkspaceNovelExportDialog");
    expect(triggerIndex).toBeGreaterThan(-1);
    expect(dialogRenderIndex).toBeGreaterThan(triggerIndex);
    const wiringBlock = page.slice(triggerIndex, dialogRenderIndex + 250);
    expect(wiringBlock).toContain("setExportDialogOpen(true)");
    expect(wiringBlock).not.toMatch(/saveDraft|runChecker|confirmChapter|stageChapter|publishChapter|\.mutate\(/);
  });

  it("derives the novel list from the full system catalog, not workspace bindings (IPE-064R3)", () => {
    // The exporter reads published episodes by novelId behind an admin gate —
    // the list must cover the ENTIRE catalog (same source as the intake
    // selector), never scoped to workspace bindings.
    expect(page).toContain("availablePublicationNovels.useQuery");
    expect(page).toContain("exportNovelOptions");
    expect(page).not.toContain("workspaceBoundNovels");
    expect(page).not.toContain("workspaceExportNovels");
    expect(page).not.toContain("bindings.list.useQuery");
  });
});

// IPE-064R4B review round 28 (P2): the export dialog's recovery picker is
// authoritative — its checkbox list renders from the server's published
// episode catalog. A selected episode that becomes unpublished / contentless
// is absent from that set, and without reconciliation the stale ID stays
// selected invisibly while every subsequent preview resubmits it, dead-ending
// the recovery flow until a page reload. This pure helper intersects the
// selection with the returned picker set; it returns the ORIGINAL array
// reference when nothing needs pruning so React state updates bail out and
// the prune effect can never loop or refetch on its own.
export function pruneEpisodeSelection(
  selected: readonly number[],
  pickerIds: readonly number[]
): number[] {
  const allowed = new Set(pickerIds);
  const pruned = selected.filter(id => allowed.has(id));
  return pruned.length === selected.length ? (selected as number[]) : pruned;
}

// IPE-064R4B review round 30 (P2): the Thai expansion limit is a THAI-mode
// constraint. thaiPreview data stays cached after the operator switches to
// Backup mode, so an unscoped over-limit flag leaked across modes and kept
// the independently valid Backup download disabled. This predicate gates the
// limit to exactly the Thai whole-scope download; Backup eligibility derives
// from Backup state alone (entryCount/preview already switch with the mode).
export function thaiOverLimitBlocksDownload(
  mode: "thainovel" | "backup",
  scope: "whole" | "subset",
  overLimit: { itemCount: number; maxItems: number } | null
): boolean {
  return mode === "thainovel" && scope === "whole" && overLimit !== null;
}

// ============================================================================
// IPE-EXPORT-02 — Thai-Novel upload tabs (แพ็ก / รายบท).
// A Thai upload is single-mode: the pack "1 - 50" and the standalone
// chapters "1", "2" overlap as chapter numbers, so they can only ever be
// exported as two separate uploads. These pure helpers keep the dialog's
// selection, picker and request scoped to ONE tab at a time; the server
// enforces the same rule.
// ============================================================================

export type ThaiSaleTab = "package" | "chapter";

/** Tab order in the dialog: แพ็ก first, then รายบท. */
export const THAI_SALE_TABS: readonly ThaiSaleTab[] = ["package", "chapter"];

export const THAI_SALE_TAB_LABEL: Record<ThaiSaleTab, string> = {
  package: "แพ็ก",
  chapter: "รายบท",
};

/** One tab's worth of checked episode IDs. */
export type ThaiTabSelection = Record<ThaiSaleTab, number[]>;

export function emptyThaiTabSelection(): ThaiTabSelection {
  return { package: [], chapter: [] };
}

/**
 * Split the server catalog (published metadata whose `saleMode` was
 * resolved server-side) into the two tabs, keeping the server's order inside
 * each. An absent catalog yields two EMPTY tabs - never a throw.
 */
export function partitionThaiCatalog<T extends { saleMode: ThaiSaleTab }>(
  episodes: readonly T[] | undefined
): Record<ThaiSaleTab, T[]> {
  const tabs: Record<ThaiSaleTab, T[]> = { package: [], chapter: [] };
  for (const episode of episodes ?? []) {
    tabs[episode.saleMode].push(episode);
  }
  return tabs;
}

/** Default tab: แพ็ก when the novel has any, รายบท otherwise. */
export function resolveDefaultThaiTab(counts: { package: number; chapter: number }): ThaiSaleTab {
  return counts.package > 0 ? "package" : "chapter";
}

/**
 * The tab the dialog shows: the operator's explicit choice for this novel,
 * otherwise the default. There is no tab before the catalog has loaded, so
 * nothing can be requested against a guessed mode.
 */
export function resolveActiveThaiTab(
  override: ThaiSaleTab | null,
  counts: { package: number; chapter: number } | null
): ThaiSaleTab | null {
  if (!counts || (!counts.package && !counts.chapter)) return null;
  if (override && counts[override] > 0) return override;
  return resolveDefaultThaiTab(counts);
}

/**
 * Prune EACH tab's selection against its own picker list. Returns the SAME
 * object reference when neither tab changed, so React bails out and the prune
 * effect can never loop. A pack removed from the catalog never touches the
 * รายบท selection and vice versa.
 */
export function pruneThaiTabSelection(
  selection: ThaiTabSelection,
  pickers: Record<ThaiSaleTab, readonly { episodeId: number }[]>
): ThaiTabSelection {
  let next = selection;
  for (const tab of THAI_SALE_TABS) {
    const pruned = pruneEpisodeSelection(
      selection[tab],
      (pickers[tab] ?? []).map((episode) => episode.episodeId)
    );
    if (pruned === selection[tab]) continue;
    if (next === selection) next = { ...selection };
    next[tab] = pruned;
  }
  return next;
}

/** Check/uncheck one episode inside exactly ONE tab; the other tab is untouched. */
export function toggleThaiTabEpisode(
  selection: ThaiTabSelection,
  tab: ThaiSaleTab,
  episodeId: number
): ThaiTabSelection {
  const current = selection[tab];
  return {
    ...selection,
    [tab]: current.includes(episodeId)
      ? current.filter((id) => id !== episodeId)
      : [...current, episodeId],
  };
}

/** Every checked episode of the novel, both tabs - what a full Backup exports. */
export function backupSelectionIds(selection: ThaiTabSelection): number[] {
  return [...selection.package, ...selection.chapter];
}

export type ExportRequestScope = "whole" | "subset";

/**
 * The subset part of an export request:
 *  - whole scope → `{}` (no episodeIds key: the whole current tab / novel);
 *  - a subset with at least one checked episode → `{ episodeIds }`;
 *  - a subset with NOTHING checked → `null`: no request may be made at all.
 * Sending the latter without `episodeIds` would silently export everything
 * instead of the empty selection the operator sees ("empty selection
 * broadening"), so callers must treat `null` as "do not query or download".
 */
export function scopedSubsetIds(
  scope: ExportRequestScope,
  selectedIds: readonly number[]
): { episodeIds: number[] } | Record<never, never> | null {
  if (scope === "whole") return {};
  return selectedIds.length > 0 ? { episodeIds: [...selectedIds] } : null;
}

/**
 * Structural identity of two export requests. React Query keeps ONE mutation
 * per hook, so a download error has to be attributed to the request that
 * raised it: shown only while the current request is that same one, never on
 * the other tab or another novel. Requests are plain JSON built by the same
 * code path, so key order is stable.
 */
export function sameExportRequest(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || a === null || b === undefined || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

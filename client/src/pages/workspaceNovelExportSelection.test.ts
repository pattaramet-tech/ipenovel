// IPE-064R4B review round 28 (P2) — unit contract for the recovery picker
// reconciliation: returned sourceEpisodes IDs are the authoritative picker
// set; the selection automatically intersects with that set.

import { describe, expect, it } from "vitest";

import {
  THAI_SALE_TABS,
  THAI_SALE_TAB_LABEL,
  backupSelectionIds,
  emptyThaiTabSelection,
  partitionThaiCatalog,
  pruneEpisodeSelection,
  pruneThaiTabSelection,
  resolveActiveThaiTab,
  resolveDefaultThaiTab,
  sameExportRequest,
  scopedSubsetIds,
  thaiOverLimitBlocksDownload,
  toggleThaiTabEpisode,
} from "./workspaceNovelExportSelection";

describe("pruneEpisodeSelection", () => {
  it("drops selected IDs absent from the returned picker set", () => {
    const selection = [10, 11, 12];
    const picker = [10, 12];
    expect(pruneEpisodeSelection(selection, picker)).toEqual([10, 12]);
  });

  it("keeps every valid selection in its original order without re-sorting", () => {
    const selection = [12, 10];
    const picker = [10, 11, 12];
    expect(pruneEpisodeSelection(selection, picker)).toEqual([12, 10]);
  });

  it("returns the SAME array reference when nothing needs pruning (loop guard)", () => {
    const selection = [10, 11];
    const picker = [10, 11, 12];
    expect(pruneEpisodeSelection(selection, picker)).toBe(selection);
  });

  it("clears the selection only when the picker genuinely contains none of it", () => {
    const selection = [10, 11];
    expect(pruneEpisodeSelection(selection, [])).toEqual([]);
    expect(pruneEpisodeSelection(selection, [99, 100])).toEqual([]);
  });

  it("never resurrects IDs and never adds picker-only IDs to the selection", () => {
    const selection = [10];
    const picker = [10, 11, 12];
    expect(pruneEpisodeSelection(selection, picker)).toEqual([10]);
  });
});

// IPE-064R4B review round 30 (P2 #1): the Thai expansion limit is a THAI-mode
// constraint and must never gate the independently valid Backup download.
describe("thaiOverLimitBlocksDownload", () => {
  const limit = { itemCount: 600, maxItems: 500 };

  it("A. blocks the Thai whole-scope download when the expansion exceeds the limit", () => {
    expect(thaiOverLimitBlocksDownload("thainovel", "whole", limit)).toBe(true);
  });

  it("B. does NOT block Backup — the cached Thai limit must not leak across modes", () => {
    expect(thaiOverLimitBlocksDownload("backup", "whole", limit)).toBe(false);
  });

  it("C. does not block a Thai subset download (per-pack subsets are the way out)", () => {
    expect(thaiOverLimitBlocksDownload("thainovel", "subset", limit)).toBe(false);
    expect(thaiOverLimitBlocksDownload("backup", "subset", limit)).toBe(false);
  });

  it("D. no over-limit data → nothing blocked in any mode/scope (switching back to Thai re-arms once data returns)", () => {
    expect(thaiOverLimitBlocksDownload("thainovel", "whole", null)).toBe(false);
    expect(thaiOverLimitBlocksDownload("backup", "whole", null)).toBe(false);
  });
});

// ============================================================================
// IPE-EXPORT-02 — Thai-Novel upload tabs (แพ็ก / รายบท).
// ============================================================================

describe("IPE-EXPORT-02 tab order and default", () => {
  it("lists แพ็ก first, then รายบท", () => {
    expect(THAI_SALE_TABS).toEqual(["package", "chapter"]);
    expect(THAI_SALE_TAB_LABEL).toEqual({ package: "แพ็ก", chapter: "รายบท" });
  });

  it("defaults to แพ็ก when the novel has any, else รายบท", () => {
    expect(resolveDefaultThaiTab({ package: 2, chapter: 5 })).toBe("package");
    expect(resolveDefaultThaiTab({ package: 3, chapter: 0 })).toBe("package");
    expect(resolveDefaultThaiTab({ package: 0, chapter: 5 })).toBe("chapter");
    // Nothing published at all: the chapter tab, never a guess at "package".
    expect(resolveDefaultThaiTab({ package: 0, chapter: 0 })).toBe("chapter");
  });

  it("has NO active tab before the catalog has loaded, so nothing can be requested against a guessed mode", () => {
    expect(resolveActiveThaiTab(null, null)).toBeNull();
  });

  it("follows the default, but an explicit choice sticks even when the other tab is available", () => {
    const counts = { package: 2, chapter: 5 };
    expect(resolveActiveThaiTab(null, counts)).toBe("package");
    expect(resolveActiveThaiTab("chapter", counts)).toBe("chapter");
    expect(resolveActiveThaiTab("package", { package: 0, chapter: 5 })).toBe("chapter");
    expect(resolveActiveThaiTab("chapter", { package: 2, chapter: 0 })).toBe("package");
    expect(resolveActiveThaiTab("chapter", { package: 0, chapter: 0 })).toBeNull();
  });
});

describe("IPE-EXPORT-02 partitionThaiCatalog", () => {
  const catalog = [
    { episodeId: 10, episodeNumber: "1", title: "บท 1", saleMode: "chapter" },
    { episodeId: 11, episodeNumber: "1 - 50", title: "แพ็ก 1-50", saleMode: "package" },
    { episodeId: 12, episodeNumber: "2", title: "บท 2", saleMode: "chapter" },
    { episodeId: 13, episodeNumber: "51 - 100", title: "แพ็ก 51-100", saleMode: "package" },
  ];

  it("splits the server catalog by its resolved saleMode and keeps the server's order inside each tab", () => {
    expect(partitionThaiCatalog(catalog)).toEqual({
      package: [catalog[1], catalog[3]],
      chapter: [catalog[0], catalog[2]],
    });
  });

  it("yields two empty tabs for an absent catalog instead of throwing", () => {
    expect(partitionThaiCatalog(undefined)).toEqual({ package: [], chapter: [] });
    expect(partitionThaiCatalog([])).toEqual({ package: [], chapter: [] });
  });
});

describe("IPE-EXPORT-02 per-tab selection", () => {
  it("starts empty on both tabs and never shares one array between them", () => {
    const selection = emptyThaiTabSelection();
    expect(selection).toEqual({ package: [], chapter: [] });
    expect(selection.package).not.toBe(selection.chapter);
  });

  it("toggleThaiTabEpisode checks/unchecks inside ONE tab and leaves the other tab's array untouched", () => {
    const base = { package: [10], chapter: [11, 12] };
    const checked = toggleThaiTabEpisode(base, "chapter", 13);
    expect(checked).toEqual({ package: [10], chapter: [11, 12, 13] });
    expect(checked.package).toBe(base.package);

    const unchecked = toggleThaiTabEpisode(base, "chapter", 11);
    expect(unchecked).toEqual({ package: [10], chapter: [12] });
    expect(unchecked.package).toBe(base.package);

    // Toggling an id on the tab it does NOT belong to never touches the tab it belongs to.
    const wrongTab = toggleThaiTabEpisode(base, "package", 11);
    expect(wrongTab).toEqual({ package: [10, 11], chapter: [11, 12] });
  });

  it("backupSelectionIds is the union of both tabs - what a full Backup exports", () => {
    expect(backupSelectionIds({ package: [10, 13], chapter: [11, 12] })).toEqual([10, 13, 11, 12]);
    expect(backupSelectionIds(emptyThaiTabSelection())).toEqual([]);
  });

  it("pruneThaiTabSelection prunes EACH tab against its OWN picker list", () => {
    const pickers = {
      package: [{ episodeId: 13 }],
      chapter: [{ episodeId: 12 }, { episodeId: 14 }],
    };
    const pruned = pruneThaiTabSelection({ package: [10, 13], chapter: [11, 12, 14] }, pickers);
    expect(pruned).toEqual({ package: [13], chapter: [12, 14] });
  });

  it("returns the SAME object reference when neither tab changed (loop guard)", () => {
    const selection = { package: [10], chapter: [11, 12] };
    const pickers = { package: [{ episodeId: 10 }], chapter: [{ episodeId: 11 }, { episodeId: 12 }] };
    expect(pruneThaiTabSelection(selection, pickers)).toBe(selection);
  });

  it("keeps the untouched tab's array reference when only the other tab is pruned", () => {
    const selection = { package: [10, 99], chapter: [11, 12] };
    const pickers = { package: [{ episodeId: 10 }], chapter: [{ episodeId: 11 }, { episodeId: 12 }] };
    const pruned = pruneThaiTabSelection(selection, pickers);
    expect(pruned).toEqual({ package: [10], chapter: [11, 12] });
    expect(pruned).not.toBe(selection);
    expect(pruned.chapter).toBe(selection.chapter);
  });

  it("clears both tabs only when the catalog genuinely contains none of them", () => {
    expect(pruneThaiTabSelection({ package: [10], chapter: [11] }, { package: [], chapter: [] })).toEqual({
      package: [],
      chapter: [],
    });
  });
});

describe("IPE-EXPORT-02 scopedSubsetIds - an empty selection never broadens", () => {
  it("whole scope carries no episodeIds key", () => {
    expect(scopedSubsetIds("whole", [])).toEqual({});
    expect(scopedSubsetIds("whole", [10, 11])).toEqual({});
    expect("episodeIds" in scopedSubsetIds("whole", [10])).toBe(false);
  });

  it("a subset with a selection carries exactly that selection", () => {
    expect(scopedSubsetIds("subset", [10, 11])).toEqual({ episodeIds: [10, 11] });
  });

  it("a subset with NOTHING checked is `null`: no request may be made at all", () => {
    expect(scopedSubsetIds("subset", [])).toBeNull();
  });

  it("detaches the request from the selection array (later toggles cannot mutate a sent request)", () => {
    const selected = [10, 11];
    const request = scopedSubsetIds("subset", selected);
    selected.push(12);
    expect(request).toEqual({ episodeIds: [10, 11] });
  });
});

describe("IPE-EXPORT-02 sameExportRequest - which tab does an error belong to", () => {
  it("treats equal requests as the same regardless of object identity", () => {
    expect(sameExportRequest({ novelId: 1, saleMode: "package" }, { novelId: 1, saleMode: "package" })).toBe(true);
  });

  it("treats the same reference as the same", () => {
    const request = { novelId: 1, saleMode: "chapter", episodeIds: [11] };
    expect(sameExportRequest(request, request)).toBe(true);
  });

  it("separates tabs, novels, scopes (selection) and options", () => {
    const base = { novelId: 1, saleMode: "package" };
    expect(sameExportRequest(base, { novelId: 1, saleMode: "chapter" })).toBe(false);
    expect(sameExportRequest(base, { novelId: 2, saleMode: "package" })).toBe(false);
    expect(sameExportRequest(base, { novelId: 1, saleMode: "package", episodeIds: [10] })).toBe(false);
    expect(sameExportRequest(base, { novelId: 1, saleMode: "package", startEpisodeNumber: 5 })).toBe(false);
    expect(sameExportRequest({ novelId: 1, episodeIds: [10, 11] }, { novelId: 1, episodeIds: [11, 10] })).toBe(false);
  });

  it("never matches an absent request (nothing sent yet / nothing submittable)", () => {
    expect(sameExportRequest(undefined, { novelId: 1 })).toBe(false);
    expect(sameExportRequest({ novelId: 1 }, null)).toBe(false);
    expect(sameExportRequest(undefined, undefined)).toBe(true);
  });
});

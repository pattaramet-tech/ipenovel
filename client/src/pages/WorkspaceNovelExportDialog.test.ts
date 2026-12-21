// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

/**
 * IPE-EXPORT-02 — component contract of the Workspace export dialog's Thai
 * tabs (แพ็ก / รายบท).
 *
 * tRPC is replaced by a tiny fake of the two React Query properties the
 * dialog relies on:
 *  - a response belongs to ONE query key, so switching tab / novel / scope
 *    can never show another key's data, and a held key stays "loading";
 *  - a disabled query reports no data, no error and no loading;
 *  - a mutation keeps the `variables` of its last call, which is how the
 *    dialog attributes a download error to the request that raised it.
 * Serialization itself is covered by the server tests; the rows below are
 * synthetic markers ("pak-N.txt" / "chapter-N.txt") that make cross-tab
 * leakage visible at a glance.
 */

interface FakeEntry {
  procedure: string;
  input: Record<string, unknown>;
  data?: unknown;
  error?: Error | null;
  pending: boolean;
}

type Responder = (input: Record<string, unknown>) => unknown;

const state = vi.hoisted(() => {
  interface Row {
    novelId: number;
    episodeId: number;
    episodeNumber: string;
    title: string;
    saleMode: "package" | "chapter";
  }

  const entries = new Map<string, FakeEntry>();
  const calls: Array<{ procedure: string; input: Record<string, unknown>; enabled: boolean }> = [];
  const downloads: Array<{ procedure: string; input: Record<string, unknown> }> = [];
  const catalogRows: Row[] = [];
  /** While true for a (procedure, input), a never-seen key stays pending until resolvePending(). */
  const control = { hold: (_procedure: string, _input: Record<string, unknown>) => false };
  const mutation = { variables: undefined as unknown, error: null as Error | null };

  const PACK: Row = { novelId: 1, episodeId: 10, episodeNumber: "1 - 50", title: "แพ็ก 1-50", saleMode: "package" };
  const CHAPTER_1: Row = { novelId: 1, episodeId: 11, episodeNumber: "1", title: "บทแรก", saleMode: "chapter" };
  const CHAPTER_2: Row = { novelId: 1, episodeId: 12, episodeNumber: "2", title: "บทสอง", saleMode: "chapter" };
  const NOVEL_2_CHAPTER: Row = { novelId: 2, episodeId: 20, episodeNumber: "7", title: "นิยายสอง บทเจ็ด", saleMode: "chapter" };
  const DEFAULT_ROWS: Row[] = [PACK, CHAPTER_1, CHAPTER_2, NOVEL_2_CHAPTER];

  const limits = { maxItems: 500, maxPerItemBytes: 8 * 1024 * 1024, maxTotalBytes: 40 * 1024 * 1024 };

  const packEntries = (row: Row) =>
    Array.from({ length: 50 }, (_, index) => ({
      episodeId: row.episodeId,
      sourceEpisodeNumber: row.episodeNumber,
      sourceChapterNumber: String(index + 1),
      generatedNumber: String(index + 1),
      filename: `pak-${index + 1}.txt`,
      title: `แพ็กบทที่ ${index + 1}`,
      byteLength: 10,
    }));
  const chapterEntry = (row: Row) => ({
    episodeId: row.episodeId,
    sourceEpisodeNumber: row.episodeNumber,
    sourceChapterNumber: row.episodeNumber,
    generatedNumber: row.episodeNumber,
    filename: `chapter-${row.episodeNumber}.txt`,
    title: `รายบท ${row.title}`,
    byteLength: 10,
  });

  const rowsFor = (input: Record<string, unknown>) =>
    catalogRows.filter(
      (row) =>
        row.novelId === input.novelId &&
        (!input.saleMode || row.saleMode === input.saleMode) &&
        (!(input.episodeIds instanceof Array) || input.episodeIds.includes(row.episodeId))
    );
  const summaries = (rows: Row[]) => rows.map(({ episodeId, episodeNumber, title }) => ({ episodeId, episodeNumber, title }));

  const defaultCatalog: Responder = (input) => ({
    novelId: input.novelId,
    novelTitle: `นิยาย ${input.novelId}`,
    sourceEpisodes: catalogRows.filter((row) => row.novelId === input.novelId),
  });
  const defaultThaiPreview: Responder = (input) => {
    const rows = rowsFor(input);
    return {
      novelId: input.novelId,
      novelTitle: `นิยาย ${input.novelId}`,
      mode: input.episodeIds ? "explicit_subset" : "whole_novel",
      saleMode: input.saleMode ?? null,
      sourceEpisodes: summaries(rowsFor({ ...input, episodeIds: undefined })),
      entries: rows.flatMap((row) => (row.saleMode === "package" ? packEntries(row) : [chapterEntry(row)])),
      skippedItems: [],
      overLimit: null,
      validationError: null,
      limits,
    };
  };
  const defaultPreview: Responder = (input) => {
    const rows = rowsFor(input);
    return {
      novelId: input.novelId,
      novelTitle: `นิยาย ${input.novelId}`,
      mode: input.episodeIds ? "explicit_subset" : "whole_novel",
      publishedEpisodeCount: rows.length,
      exportItemCount: rows.length,
      skippedItems: [],
      estimatedPlaintextBytes: rows.length * 10,
      filenames: rows.map((row) => `${row.episodeId}.txt`),
      limits,
    };
  };
  const responders: Record<string, Responder> = {
    thaiNovelCatalog: defaultCatalog,
    thaiNovelPreview: defaultThaiPreview,
    preview: defaultPreview,
  };

  const keyOf = (procedure: string, input: unknown) => `${procedure}|${JSON.stringify(input)}`;

  const settle = (entry: FakeEntry) => {
    entry.pending = false;
    const answer = responders[entry.procedure]?.(entry.input);
    if (answer && typeof answer === "object" && "failure" in answer) {
      entry.data = undefined;
      entry.error = new Error(String(answer.failure));
    } else {
      entry.data = answer;
      entry.error = null;
    }
  };

  const useQuery =
    (procedure: string) =>
    (input: Record<string, unknown>, opts?: { enabled?: boolean }) => {
      const enabled = opts?.enabled !== false;
      calls.push({ procedure, input, enabled });
      const key = keyOf(procedure, input);
      let entry = entries.get(key);
      if (!entry) {
        entry = { procedure, input, pending: true };
        entries.set(key, entry);
      }
      if (enabled && entry.pending && !control.hold(procedure, input)) settle(entry);
      // A disabled query never carries data, error or loading (its key is never fetched).
      if (!enabled) return { data: undefined, error: null, isFetching: false, isLoading: false, isError: false };
      return {
        data: entry.data,
        error: entry.error ?? null,
        isFetching: entry.pending,
        isLoading: entry.pending,
        isError: Boolean(entry.error),
      };
    };

  const useMutation =
    (procedure: string) =>
    () => ({
      mutate: (input: Record<string, unknown>) => {
        downloads.push({ procedure, input });
        mutation.variables = input;
        mutation.error = null;
      },
      isPending: false,
      variables: mutation.variables,
      error: mutation.error,
    });

  return {
    PACK,
    CHAPTER_1,
    CHAPTER_2,
    DEFAULT_ROWS,
    downloads,
    catalogRows,
    control,
    responders,
    useQuery,
    useMutation,
    lastCall: (procedure: string) => {
      const call = [...calls].reverse().find((candidate) => candidate.procedure === procedure);
      if (!call) throw new Error(`no ${procedure} call was made`);
      return call;
    },
    resolvePending: () => {
      for (const entry of entries.values()) if (entry.pending) settle(entry);
    },
    invalidate: (predicate: (entry: FakeEntry) => boolean) => {
      for (const [key, entry] of entries) if (predicate(entry)) entries.delete(key);
    },
    failDownload: (message: string) => {
      mutation.error = new Error(message);
    },
    reset: () => {
      entries.clear();
      calls.length = 0;
      downloads.length = 0;
      catalogRows.splice(0, catalogRows.length, ...DEFAULT_ROWS);
      control.hold = () => false;
      mutation.variables = undefined;
      mutation.error = null;
      // A test may have swapped a responder; every test starts from the defaults.
      responders.thaiNovelCatalog = defaultCatalog;
      responders.thaiNovelPreview = defaultThaiPreview;
      responders.preview = defaultPreview;
    },
  };
});

vi.mock("@/lib/trpc", () => {
  const query = (procedure: string) => ({ useQuery: state.useQuery(procedure) });
  const mutation = (procedure: string) => ({ useMutation: state.useMutation(procedure) });
  return {
    trpc: {
      admin: {
        novelExport: {
          thaiNovelCatalog: query("thaiNovelCatalog"),
          thaiNovelPreview: query("thaiNovelPreview"),
          preview: query("preview"),
          thaiNovelDownloadZip: mutation("thaiNovelDownloadZip"),
          downloadZip: mutation("downloadZip"),
        },
      },
    },
  };
});

// The dialog is exercised as plain markup: the Radix surface (portal, focus
// trap, scroll lock) is irrelevant to the tab/selection logic under test.
vi.mock("@/components/ui/dialog", async () => {
  const { createElement } = await import("react");
  const box = (tag: string) => ({ children, ...rest }: { children?: React.ReactNode }) => createElement(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) => (open ? createElement("div", null, children) : null),
    DialogContent: box("div"),
    DialogHeader: box("div"),
    DialogTitle: box("h2"),
    DialogDescription: box("p"),
  };
});

import { WorkspaceNovelExportDialog } from "./WorkspaceNovelExportDialog";

// The component uses the classic JSX runtime without importing React.
(globalThis as unknown as { React: unknown }).React = React;

const NOVELS = [
  { novelId: 1, novelTitle: "นิยายผสม" },
  { novelId: 2, novelTitle: "นิยายรายบท" },
];

function renderDialog(novels: Array<{ novelId: number; novelTitle: string }> = [NOVELS[0]]) {
  const element = () =>
    React.createElement(WorkspaceNovelExportDialog, { open: true, onOpenChange: () => {}, novels });
  const view = render(element());
  return { ...view, rerenderDialog: () => view.rerender(element()) };
}

const downloadButton = () => screen.getByTestId("export-download-zip") as HTMLButtonElement;
const picker = () => screen.getByTestId("export-subset-picker");
const pickerBoxes = () => within(picker()).getAllByRole("checkbox") as HTMLInputElement[];
const tab = (name: string) => screen.getByRole("tab", { name });

beforeEach(() => {
  state.reset();
});

afterEach(() => {
  cleanup();
});

describe("IPE-EXPORT-02 export dialog - Thai tabs", () => {
  it("shows แพ็ก then รายบท with their published counts and opens on แพ็ก", () => {
    renderDialog();

    const packageTab = tab("แพ็ก (1)");
    const chapterTab = tab("รายบท (2)");
    expect(packageTab.getAttribute("aria-selected")).toBe("true");
    expect(chapterTab.getAttribute("aria-selected")).toBe("false");
    expect(packageTab.compareDocumentPosition(chapterTab) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // The preview is the pack's own 50 chapters and nothing of the chapter tab.
    expect(screen.getByText("pak-1.txt")).toBeTruthy();
    expect(screen.getByText("pak-50.txt")).toBeTruthy();
    expect(screen.queryByText("chapter-1.txt")).toBeNull();

    const call = state.lastCall("thaiNovelPreview");
    expect(call.enabled).toBe(true);
    expect(call.input).toEqual({ novelId: 1, saleMode: "package" });
    expect(downloadButton().disabled).toBe(false);
  });

  it("starts with a real placeholder and can select the first novel without switching away", () => {
    renderDialog(NOVELS);
    const select = screen.getByLabelText("นิยาย") as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(downloadButton().disabled).toBe(true);
    expect((tab("แพ็ก") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(select, { target: { value: "1" } });
    expect(tab("แพ็ก (1)").getAttribute("aria-selected")).toBe("true");
    expect(downloadButton().disabled).toBe(false);
  });

  it("moves focus and preview together on keyboard navigation", () => {
    renderDialog();
    const pack = tab("แพ็ก (1)");
    const chapter = tab("รายบท (2)");
    fireEvent.keyDown(pack, { key: "ArrowRight" });
    expect(document.activeElement).toBe(chapter);
    expect(chapter.getAttribute("aria-selected")).toBe("true");
    expect(state.lastCall("thaiNovelPreview").input).toEqual({ novelId: 1, saleMode: "chapter" });
    fireEvent.keyDown(chapter, { key: "Home" });
    expect(document.activeElement).toBe(pack);
    expect(state.lastCall("thaiNovelPreview").input).toEqual({ novelId: 1, saleMode: "package" });
  });

  it("falls back to รายบท when the novel has no packs", () => {
    renderDialog([NOVELS[1]]);

    expect(tab("แพ็ก (0)").getAttribute("aria-selected")).toBe("false");
    expect((tab("แพ็ก (0)") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(tab("รายบท (1)"), { key: "ArrowLeft" });
    expect(tab("รายบท (1)").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("chapter-7.txt")).toBeTruthy();
    expect(state.lastCall("thaiNovelPreview").input).toEqual({ novelId: 2, saleMode: "chapter" });
  });

  it("requests nothing against a guessed tab while the catalog is still loading", () => {
    state.control.hold = (procedure) => procedure === "thaiNovelCatalog";
    renderDialog();

    // No counts yet and no active tab: both tabs are unselected.
    expect(tab("แพ็ก").getAttribute("aria-selected")).toBe("false");
    expect(tab("รายบท").getAttribute("aria-selected")).toBe("false");
    const call = state.lastCall("thaiNovelPreview");
    expect(call.enabled).toBe(false);
    expect(call.input.novelId).toBe(0);
    expect(downloadButton().disabled).toBe(true);
  });

  it("re-scopes the preview when switching tabs and never shows the previous tab's rows while loading", () => {
    state.control.hold = (procedure, input) => procedure === "thaiNovelPreview" && input.saleMode === "chapter";
    const { rerenderDialog } = renderDialog();
    expect(screen.getByText("pak-1.txt")).toBeTruthy();

    fireEvent.click(tab("รายบท (2)"));

    // The chapter preview is in flight: nothing from แพ็ก lingers, nothing is
    // guessed, and the download waits.
    expect(screen.queryByText("pak-1.txt")).toBeNull();
    expect(screen.queryByText("chapter-1.txt")).toBeNull();
    expect(screen.getByText("กำลังโหลดตัวอย่าง…")).toBeTruthy();
    expect(downloadButton().disabled).toBe(true);
    expect(state.lastCall("thaiNovelPreview")).toMatchObject({
      enabled: true,
      input: { novelId: 1, saleMode: "chapter" },
    });

    act(() => state.resolvePending());
    rerenderDialog();

    expect(screen.getByText("chapter-1.txt")).toBeTruthy();
    expect(screen.getByText("chapter-2.txt")).toBeTruthy();
    expect(screen.queryByText("pak-1.txt")).toBeNull();
    expect(screen.queryByText("กำลังโหลดตัวอย่าง…")).toBeNull();
    expect(tab("รายบท (2)").getAttribute("aria-selected")).toBe("true");
  });

  it("keeps subset selections per tab - a selection on one tab is never submitted under the other", () => {
    renderDialog();
    fireEvent.click(screen.getByTestId("export-scope-subset"));

    // แพ็ก picker: the pack only.
    expect(pickerBoxes()).toHaveLength(1);
    expect(within(picker()).getByText("1 - 50 · แพ็ก 1-50")).toBeTruthy();
    expect(within(picker()).queryByText(/บทแรก/)).toBeNull();

    // Nothing checked yet: no request at all, and no whole-tab preview.
    expect(state.lastCall("thaiNovelPreview")).toMatchObject({ enabled: false, input: { novelId: 0 } });
    expect(screen.queryByText("pak-1.txt")).toBeNull();

    fireEvent.click(pickerBoxes()[0]);
    expect(state.lastCall("thaiNovelPreview").input).toEqual({ novelId: 1, saleMode: "package", episodeIds: [10] });
    expect(screen.getByText("pak-1.txt")).toBeTruthy();

    // รายบท: its own picker, its own (empty) selection.
    fireEvent.click(tab("รายบท (2)"));
    expect(pickerBoxes()).toHaveLength(2);
    expect(pickerBoxes().every((box) => !box.checked)).toBe(true);
    expect(state.lastCall("thaiNovelPreview").enabled).toBe(false);
    expect(screen.queryByText("pak-1.txt")).toBeNull();

    fireEvent.click(pickerBoxes()[0]);
    expect(state.lastCall("thaiNovelPreview").input).toEqual({ novelId: 1, saleMode: "chapter", episodeIds: [11] });
    expect(screen.getByText("chapter-1.txt")).toBeTruthy();
    expect(screen.queryByText("chapter-2.txt")).toBeNull();

    // Back on แพ็ก: its selection is intact and only it is submitted.
    fireEvent.click(tab("แพ็ก (1)"));
    expect(state.lastCall("thaiNovelPreview").input).toEqual({ novelId: 1, saleMode: "package", episodeIds: [10] });
    expect(pickerBoxes()).toHaveLength(1);
    expect(pickerBoxes()[0].checked).toBe(true);

    fireEvent.click(downloadButton());
    expect(state.downloads).toEqual([
      { procedure: "thaiNovelDownloadZip", input: { novelId: 1, saleMode: "package", episodeIds: [10] } },
    ]);
  });

  it("never broadens an empty subset selection into a whole-tab export", () => {
    renderDialog();
    fireEvent.click(screen.getByTestId("export-scope-subset"));
    fireEvent.click(pickerBoxes()[0]);
    expect(screen.getByText("pak-1.txt")).toBeTruthy();
    expect(downloadButton().disabled).toBe(false);

    // Uncheck the only selected pack.
    fireEvent.click(pickerBoxes()[0]);

    const call = state.lastCall("thaiNovelPreview");
    expect(call.enabled).toBe(false);
    expect(call.input.novelId).toBe(0);
    expect(screen.queryByText("pak-1.txt")).toBeNull();
    expect(screen.getByTestId("export-empty-subset-hint")).toBeTruthy();
    expect(screen.queryByText("ไม่มีตอนที่เผยแพร่และมีเนื้อหาให้ส่งออก")).toBeNull();
    expect(downloadButton().disabled).toBe(true);
    fireEvent.click(downloadButton());
    expect(state.downloads).toEqual([]);
  });

  it("never surfaces one tab's validation error on the other tab", () => {
    const base = state.responders.thaiNovelPreview;
    state.responders.thaiNovelPreview = (input) =>
      input.saleMode === "package"
        ? { ...(base(input) as object), entries: [], validationError: { code: "EXPORT_INVALID_EPISODE_IDENTITY", message: "พบบทที่ 1 ซ้ำข้ามแพ็ก" } }
        : base(input);
    renderDialog();

    expect(screen.getByTestId("export-validation-error-banner").textContent).toContain("พบบทที่ 1 ซ้ำข้ามแพ็ก");
    expect(downloadButton().disabled).toBe(true);

    fireEvent.click(tab("รายบท (2)"));
    expect(screen.queryByTestId("export-validation-error-banner")).toBeNull();
    expect(screen.queryByTestId("export-subset-validation-error-banner")).toBeNull();
    expect(screen.queryByTestId("export-over-limit-banner")).toBeNull();
    expect(screen.getByText("chapter-1.txt")).toBeTruthy();
    expect(downloadButton().disabled).toBe(false);

    // Back on แพ็ก the defect is that tab's own and is shown again.
    fireEvent.click(tab("แพ็ก (1)"));
    expect(screen.getByTestId("export-validation-error-banner").textContent).toContain("พบบทที่ 1 ซ้ำข้ามแพ็ก");
  });

  it("keeps an over-limit flag and a failed request on the tab they belong to", () => {
    const base = state.responders.thaiNovelPreview;
    state.responders.thaiNovelPreview = (input) => {
      if (input.saleMode === "package") {
        return {
          ...(base(input) as object),
          entries: [],
          overLimit: { itemCount: 600, maxItems: 500 },
          validationError: { code: "EXPORT_LIMIT_ITEMS", message: "เกินลิมิต" },
        };
      }
      if (input.saleMode === "chapter" && !input.episodeIds) return { failure: "โหลดตัวอย่างรายบทไม่สำเร็จ" };
      return base(input);
    };
    renderDialog();

    expect(screen.getByTestId("export-over-limit-banner").textContent).toContain("600");
    expect(downloadButton().disabled).toBe(true);

    fireEvent.click(tab("รายบท (2)"));
    expect(screen.queryByTestId("export-over-limit-banner")).toBeNull();
    expect(screen.getByText("โหลดตัวอย่างรายบทไม่สำเร็จ")).toBeTruthy();
    expect(downloadButton().disabled).toBe(true);

    fireEvent.click(tab("แพ็ก (1)"));
    expect(screen.queryByText("โหลดตัวอย่างรายบทไม่สำเร็จ")).toBeNull();
    expect(screen.getByTestId("export-over-limit-banner")).toBeTruthy();
  });

  it("attributes a download error to the request that raised it", () => {
    const { rerenderDialog } = renderDialog();
    fireEvent.click(downloadButton());
    expect(state.downloads).toHaveLength(1);

    state.failDownload("สร้าง ZIP แพ็กไม่สำเร็จ");
    rerenderDialog();
    expect(screen.getByText("สร้าง ZIP แพ็กไม่สำเร็จ")).toBeTruthy();

    fireEvent.click(tab("รายบท (2)"));
    expect(screen.queryByText("สร้าง ZIP แพ็กไม่สำเร็จ")).toBeNull();

    fireEvent.click(tab("แพ็ก (1)"));
    expect(screen.getByText("สร้าง ZIP แพ็กไม่สำเร็จ")).toBeTruthy();
  });

  it("clears both tabs' selections and the tab choice when the novel changes", () => {
    // Two novels: nothing is selected until the operator picks one.
    renderDialog(NOVELS);
    expect(state.lastCall("thaiNovelCatalog").enabled).toBe(false);

    fireEvent.change(screen.getByLabelText("นิยาย"), { target: { value: "1" } });
    expect(tab("แพ็ก (1)").getAttribute("aria-selected")).toBe("true");

    fireEvent.click(screen.getByTestId("export-scope-subset"));
    fireEvent.click(pickerBoxes()[0]);
    fireEvent.click(tab("รายบท (2)"));
    fireEvent.click(pickerBoxes()[0]);
    expect(state.lastCall("thaiNovelPreview").input).toEqual({ novelId: 1, saleMode: "chapter", episodeIds: [11] });

    fireEvent.change(screen.getByLabelText("นิยาย"), { target: { value: "2" } });

    // Novel 2 is chapter-only: the default tab is applied afresh.
    expect(tab("รายบท (1)").getAttribute("aria-selected")).toBe("true");
    expect(state.lastCall("thaiNovelCatalog").input).toEqual({ novelId: 2 });
    // No episode id of novel 1 travels along: nothing is selected, so nothing
    // is requested.
    const call = state.lastCall("thaiNovelPreview");
    expect(call.enabled).toBe(false);
    expect("episodeIds" in call.input).toBe(false);
    expect(pickerBoxes().every((box) => !box.checked)).toBe(true);
    expect(screen.queryByText("chapter-7.txt")).toBeNull();
  });

  it("prunes a selected episode that disappeared from the catalog, on its own tab only (IPE-064R4B R28)", () => {
    const { rerenderDialog } = renderDialog();
    fireEvent.click(screen.getByTestId("export-scope-subset"));
    fireEvent.click(tab("รายบท (2)"));
    fireEvent.click(pickerBoxes()[0]);
    fireEvent.click(tab("แพ็ก (1)"));
    fireEvent.click(pickerBoxes()[0]);
    expect(state.lastCall("thaiNovelPreview").input).toEqual({ novelId: 1, saleMode: "package", episodeIds: [10] });

    // บทแรก is unpublished elsewhere and the catalog refetches.
    state.catalogRows.splice(state.catalogRows.indexOf(state.CHAPTER_1), 1);
    state.invalidate((entry) => entry.procedure === "thaiNovelCatalog");
    rerenderDialog();

    expect(tab("รายบท (1)")).toBeTruthy();
    fireEvent.click(tab("รายบท (1)"));
    expect(pickerBoxes()).toHaveLength(1);
    expect(pickerBoxes()[0].checked).toBe(false);
    expect(state.lastCall("thaiNovelPreview").enabled).toBe(false);
  });
});

describe("IPE-EXPORT-02 export dialog - Backup / Re-import keeps both scopes", () => {
  it("isolates an invalid Thai start number from the Backup download", () => {
    renderDialog();
    fireEvent.change(screen.getByTestId("export-option-start-number"), { target: { value: "0" } });
    expect(downloadButton().disabled).toBe(true);
    fireEvent.click(screen.getByTestId("export-mode-backup"));
    expect(downloadButton().disabled).toBe(false);
    fireEvent.click(downloadButton());
    expect(state.downloads.at(-1)).toEqual({ procedure: "downloadZip", input: { novelId: 1 } });
  });

  it("exports the whole novel or an explicit subset of every published episode, packs and chapters alike", () => {
    renderDialog();
    fireEvent.click(screen.getByTestId("export-mode-backup"));

    // No Thai tabs; the whole-NOVEL label; a Backup request without any sale mode.
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByText("ทั้งเรื่อง")).toBeTruthy();
    expect(state.lastCall("preview")).toMatchObject({ enabled: true, input: { novelId: 1 } });
    expect(state.lastCall("thaiNovelPreview").enabled).toBe(false);
    expect(screen.getByText("ตอนที่จะส่งออก: 3")).toBeTruthy();

    fireEvent.click(downloadButton());
    expect(state.downloads).toEqual([{ procedure: "downloadZip", input: { novelId: 1 } }]);

    // Subset: every published episode is listed and may freely mix modes.
    fireEvent.click(screen.getByTestId("export-scope-subset"));
    const boxes = pickerBoxes();
    expect(boxes).toHaveLength(3);
    expect(boxes.every((box) => !box.checked)).toBe(true);
    expect(downloadButton().disabled).toBe(true);

    fireEvent.click(boxes[0]); // the pack
    fireEvent.click(boxes[1]); // บทแรก
    expect(state.lastCall("preview").input).toEqual({ novelId: 1, episodeIds: [10, 11] });
    expect(screen.getByText("ตอนที่จะส่งออก: 2")).toBeTruthy();
    fireEvent.click(downloadButton());
    expect(state.downloads.at(-1)).toEqual({ procedure: "downloadZip", input: { novelId: 1, episodeIds: [10, 11] } });

    // The same selection is what each Thai tab shows: the pack on แพ็ก, the chapter on รายบท.
    fireEvent.click(screen.getByTestId("export-mode-thainovel"));
    expect(state.lastCall("thaiNovelPreview").input).toEqual({ novelId: 1, saleMode: "package", episodeIds: [10] });
    fireEvent.click(tab("รายบท (2)"));
    expect(state.lastCall("thaiNovelPreview").input).toEqual({ novelId: 1, saleMode: "chapter", episodeIds: [11] });
  });
});

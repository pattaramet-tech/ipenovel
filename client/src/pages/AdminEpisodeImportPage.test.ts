// @vitest-environment jsdom
// IPE-APP-HEAP-01-R1: the episode-import page against the three states of its
// episode list and the three import modes.
//
// The page matches each file row against admin.getAllEpisodes({ novelId }) to
// decide whether to create, update or skip it. The candidate read that list
// as `(episodes || [])`, so while it was loading, after its query failed, and
// right after moving to another novel every row of the file looked new and was
// sent to create again - the database's unique index turns each of those into
// an internal error, and in update mode the existing rows are never updated.
// These tests drive the real page: the tRPC hooks are fakes that hand the page
// what React Query would, state by state, and record what the import sends.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

type IdentityRow = {
  id: number;
  novelId: number;
  episodeNumber: string;
  title: string;
  saleMode: "chapter" | "package";
  isPublished: boolean;
  isFree: boolean;
  price: string;
};
/** What the list query is doing for a novel. */
type ListState = IdentityRow[] | "loading" | "error";

const state = vi.hoisted(() => {
  /** What the server holds, per novel. */
  const server = new Map<number, IdentityRow[]>();
  /** What admin.getAllEpisodes hands the page for a novel, each time it renders. */
  const lists = new Map<number, ListState>();
  /** Rows React Query still shows from an earlier visit while a refetch is in flight. */
  const cached = new Map<number, IdentityRow[]>();
  const createCalls: any[] = [];
  const updateCalls: any[] = [];
  const queryCalls: Array<{ input: { novelId?: number }; enabled: boolean | undefined }> = [];
  let nextId = 100;

  const create = vi.fn(async (input: any) => {
    createCalls.push(input);
    const row: IdentityRow = {
      id: nextId++,
      novelId: input.novelId,
      episodeNumber: input.episodeNumber,
      title: input.title,
      saleMode: input.saleMode ?? "chapter",
      isPublished: input.isPublished ?? true,
      isFree: input.isFree ?? false,
      price: input.price ?? "0",
    };
    server.get(input.novelId)!.push(row);
    return row;
  });
  const update = vi.fn(async (input: any) => {
    updateCalls.push(input);
    return { success: true };
  });
  /** What React Query does on invalidate: every list is refetched from the server. */
  const refreshLists = async () => {
    for (const [novelId, list] of lists) if (Array.isArray(list)) lists.set(novelId, [...(server.get(novelId) ?? [])]);
  };
  const invalidate = {
    getAllEpisodes: vi.fn(async () => refreshLists()),
    novelsList: vi.fn(async () => undefined),
    novelsManagementPage: vi.fn(async () => undefined),
    episodesList: vi.fn(async () => undefined),
    novelsEpisodes: vi.fn(async () => undefined),
  };
  const refetch = vi.fn(async () => undefined);
  const toast = { error: vi.fn(), success: vi.fn() };
  /** The ZIP import matches rows on the server, so the fake answers with a fixed preview / result. */
  const packageZipCalls: any[] = [];
  const importPackageZip = vi.fn(async (input: any) => {
    packageZipCalls.push(input);
    return input.dryRun
      ? { mode: input.mode, totalRows: 2, updateCount: 1, createCount: 1, errorCount: 0, preservedFileUrlCount: 1, duplicateRangeCount: 0, ambiguousMatchCount: 0, missingContentFileCount: 0, validRows: 2, rows: [] }
      : { totalRows: 2, successCount: 2, errorCount: 0, createdCount: 1, updatedCount: 1, preservedFileUrlCount: 1, results: [], errors: [] };
  });
  /** The multi-novel ZIP import, same idea. */
  const multiNovelPackageZipCalls: any[] = [];
  const importMultiNovelPackageZip = vi.fn(async (input: any) => {
    multiNovelPackageZipCalls.push(input);
    return input.dryRun
      ? { mode: input.mode, totalRows: 2, novelCount: 1, updateCount: 1, createCount: 1, errorCount: 0, preservedFileUrlCount: 1, duplicateRangeCount: 0, ambiguousMatchCount: 0, novelAmbiguousCount: 0, novelNotFoundCount: 0, validRows: 2, rows: [] }
      : { totalRows: 2, novelCount: 1, successCount: 2, errorCount: 0, createdCount: 1, updatedCount: 1, preservedFileUrlCount: 1, results: [], errors: [] };
  });

  const episodeList = (input: { novelId?: number }, options?: { enabled?: boolean }) => {
    queryCalls.push({ input, enabled: options?.enabled });
    const novelId = input.novelId;
    if (novelId === undefined || options?.enabled === false) {
      return { data: undefined, isError: false, isFetching: false, refetch };
    }
    const list = lists.get(novelId);
    if (list === "loading") return { data: cached.get(novelId), isError: false, isFetching: true, refetch };
    if (list === "error") return { data: cached.get(novelId), isError: true, isFetching: false, error: new Error("network"), refetch };
    return { data: list, isError: false, isFetching: false, refetch };
  };

  return { server, lists, cached, createCalls, updateCalls, queryCalls, create, update, invalidate, refetch, toast, episodeList, importPackageZip, packageZipCalls, importMultiNovelPackageZip, multiNovelPackageZipCalls };
});

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      admin: {
        getAllEpisodes: { invalidate: state.invalidate.getAllEpisodes },
        novels: { list: { invalidate: state.invalidate.novelsList }, managementPage: { invalidate: state.invalidate.novelsManagementPage } },
        episodes: { list: { invalidate: state.invalidate.episodesList } },
      },
      novels: { episodes: { invalidate: state.invalidate.novelsEpisodes } },
    }),
    admin: {
      getAllEpisodes: { useQuery: (input: { novelId?: number }, options?: { enabled?: boolean }) => state.episodeList(input, options) },
      novels: { list: { useQuery: () => ({ data: NOVELS, isFetching: false }) } },
      episodes: {
        create: { useMutation: () => ({ mutateAsync: state.create }) },
        update: { useMutation: () => ({ mutateAsync: state.update }) },
        importPackageZip: { useMutation: () => ({ mutateAsync: state.importPackageZip }) },
        importMultiNovelPackageZip: { useMutation: () => ({ mutateAsync: state.importMultiNovelPackageZip }) },
        // Rendered under the ZIP tab (legacy package -> chapter split panel); idle here.
        packageSplitScan: { useQuery: () => ({ data: [], isLoading: false, refetch: state.refetch }) },
        packageSplitApply: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
        packageSplitPreview: { fetch: vi.fn() },
      },
    },
  },
}));
vi.mock("sonner", () => ({ toast: state.toast }));
const identity = vi.hoisted(() => ({ id: 1, role: "admin" }));
vi.mock("@/_core/hooks/useAuth", () => ({ useAuth: () => ({ user: identity }) }));
vi.mock("@/components/AdminLayout", async () => {
  const React = await import("react");
  return { default: ({ children }: { children?: React.ReactNode }) => React.createElement("div", null, children) };
});

import AdminEpisodeImportPage from "./AdminEpisodeImportPage";

const NOVELS = [
  { id: 5, title: "Novel Five" },
  { id: 6, title: "Novel Six" },
];

const CSV_HEADER = "episodeNumber,episodeTitle,price,isFree,isPublished,content,contentFormat,description,fileUrl,saleMode";
const csv = (rows: string[]) => [CSV_HEADER, ...rows].join("\n");
const ROW_001 = "001,First,0,true,true,hello world,plain_text,desc A,,chapter";
const ROW_002 = "002,Second,5,false,true,,markdown,,,chapter";
const ROW_003 = "003,Third,7,false,true,,plain_text,,,chapter";
const ROW_004 = "004,Fourth,8,false,true,,plain_text,,,chapter";
/** No episode number: the file's second data row, so the page reports it as row 3. */
const ROW_BROKEN = ",Broken,0,true,true,,plain_text,,,chapter";

/** The novel holds these episode numbers, and its list is loaded. */
function seed(novelId: number, numbers: string[]) {
  state.server.set(
    novelId,
    numbers.map((episodeNumber, index) => ({
      id: novelId * 10 + index,
      novelId,
      episodeNumber,
      title: `Existing ${episodeNumber}`,
      saleMode: "chapter" as const,
      isPublished: true,
      isFree: true,
      price: "0.00",
    }))
  );
  state.lists.set(novelId, [...state.server.get(novelId)!]);
}

// Classic JSX runtime without the Vite React plugin under vitest.
(globalThis as unknown as { React: unknown }).React = React;

let rerender: (element?: React.ReactElement) => void;

beforeEach(() => {
  identity.role = "admin";
  state.server.clear();
  state.lists.clear();
  state.cached.clear();
  state.createCalls.length = 0;
  state.updateCalls.length = 0;
  state.queryCalls.length = 0;
  for (const mock of Object.values(state.invalidate)) mock.mockClear();
  state.refetch.mockClear();
  state.toast.error.mockClear();
  state.toast.success.mockClear();
  state.packageZipCalls.length = 0;
  state.multiNovelPackageZipCalls.length = 0;
  const view = render(React.createElement(AdminEpisodeImportPage));
  rerender = () => view.rerender(React.createElement(AdminEpisodeImportPage));
});

afterEach(() => cleanup());

const pickNovel = (title: string) => fireEvent.click(screen.getByRole("button", { name: new RegExp(title) }));

async function upload(text: string) {
  const file = new File([text], "episodes.csv", { type: "text/csv" });
  const input = document.getElementById("file-upload") as HTMLInputElement;
  await act(async () => {
    fireEvent.change(input, { target: { files: [file] } });
  });
  await waitFor(() => expect(screen.getByText("Step 2: Preview Episodes")).toBeTruthy());
}

const importButton = () => screen.getByRole("button", { name: /^Import \d+ Episodes$/ }) as HTMLButtonElement;
const listStatus = () => screen.getByRole("status").textContent ?? "";
const runImport = () => act(async () => fireEvent.click(importButton()));
const mode = (label: string) => screen.getByLabelText(label) as HTMLInputElement;

// ---- IPE-APP-HEAP-01-R2: the job in flight and the file picked meanwhile ----

/** A promise the test settles by hand: the server is slow to answer this one. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
/** The spreadsheet tab's Import button, closed or open. */
const importControl = () =>
  screen.getByRole("button", { name: /^(Import \d+ Episodes|Importing\.\.\.)/ }) as HTMLButtonElement;
const validationErrorLines = () => screen.getAllByText(/^Row \d+: \w+ - /).map((line) => line.textContent);
/** Wraps a fake so that its next call waits for `gate` and then does what it always did. */
function holdNextCall(
  fake: { getMockImplementation(): ((...args: any[]) => any) | undefined; mockImplementationOnce(fn: (...args: any[]) => any): unknown },
  gate: { promise: Promise<void> }
) {
  fake.mockImplementationOnce(async (...args: any[]) => {
    await gate.promise;
    return fake.getMockImplementation()!(...args);
  });
}
const pickZip = async (inputId: string, name: string) => {
  const zip = new File(["not a real zip - the server is faked"], name, { type: "application/zip" });
  await act(async () => {
    fireEvent.change(document.getElementById(inputId) as HTMLInputElement, { target: { files: [zip] } });
  });
};
const ZIP_VALIDATE = "ตรวจสอบไฟล์ (Preview)";
const validateZip = () => act(async () => {
  fireEvent.click(screen.getByRole("button", { name: ZIP_VALIDATE }));
});
/** A ZIP section's confirm button, while a preview is on screen. */
const ZIP_CONFIRM = /^Import \(\d+ update, \d+ create(, \d+ นิยาย)?\)$/;
const zipConfirmButton = () => screen.getByRole("button", { name: ZIP_CONFIRM }) as HTMLButtonElement;
/** The same button while a ZIP import is running: closed, whatever preview is on screen. */
const zipBusyButton = () => screen.getByRole("button", { name: "กำลัง Import..." }) as HTMLButtonElement;

describe("AdminEpisodeImportPage - Import waits for the selected novel's episode list", () => {
  it("asks for the selected novel's episodes only, and for none until one is picked", async () => {
    expect(state.queryCalls.at(-1)).toMatchObject({ input: { novelId: undefined }, enabled: false });
    seed(5, ["001", "002"]);
    pickNovel("Novel Five");
    expect(state.queryCalls.at(-1)).toMatchObject({ input: { novelId: 5 }, enabled: true });
  });

  it("while the list is loading, Import is closed: a missing list is not an empty novel", async () => {
    seed(5, ["001", "002"]);
    state.lists.set(5, "loading");
    pickNovel("Novel Five");
    await upload(csv([ROW_001, ROW_002]));

    // An attempt sends nothing: both numbers exist on the server, and an "empty" list would have sent both to create again.
    await runImport();
    expect(state.createCalls).toEqual([]);
    expect(state.updateCalls).toEqual([]);
    expect(importButton().disabled).toBe(true);
    expect(listStatus()).toContain("กำลังโหลดรายการตอน");

    // The list arrives: the page says how many episodes it is matching against, and Import opens.
    await act(async () => {
      state.lists.set(5, [...state.server.get(5)!]);
      rerender();
    });
    expect(listStatus()).toContain("2 ตอน");
    expect(importButton().disabled).toBe(false);
    await runImport();
    expect(state.createCalls).toEqual([]);
    expect(state.toast.success).toHaveBeenLastCalledWith("Import complete: 0 created/updated, 2 skipped, 0 errors");
  });

  it("rows cached from an earlier visit, with a refetch in flight, do not open Import either", async () => {
    seed(5, ["001", "002"]);
    state.cached.set(5, []);
    state.lists.set(5, "loading");
    pickNovel("Novel Five");
    await upload(csv([ROW_001, ROW_002]));

    await runImport();
    expect(state.createCalls).toEqual([]);
    expect(importButton().disabled).toBe(true);
    expect(listStatus()).toContain("กำลังโหลดรายการตอน");
  });

  it("a failed list keeps Import closed, says why, and Retry asks for the list again", async () => {
    seed(5, ["001", "002"]);
    state.lists.set(5, "error");
    state.cached.set(5, state.server.get(5)!);
    pickNovel("Novel Five");
    await upload(csv([ROW_001, ROW_003]));

    await runImport();
    // "001" exists and would have been sent to create again; "003" waits with it.
    expect(state.createCalls).toEqual([]);
    expect(importButton().disabled).toBe(true);
    expect(listStatus()).toContain("โหลดรายการตอนที่มีอยู่ไม่สำเร็จ");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "โหลดรายการตอนอีกครั้ง" }));
    });
    expect(state.refetch).toHaveBeenCalledTimes(1);
    expect(importButton().disabled).toBe(true);

    await act(async () => {
      state.lists.set(5, [...state.server.get(5)!]);
      rerender();
    });
    expect(importButton().disabled).toBe(false);
  });

  it("moving to another novel drops the previous novel's list: Import waits for the new novel's own", async () => {
    seed(5, ["001", "002"]);
    seed(6, []);
    state.lists.set(6, "loading");
    // What React Query shows while the new key loads: nothing, or the previous novel's rows.
    state.cached.set(6, state.server.get(5)!);
    pickNovel("Novel Five");
    await upload(csv([ROW_001, ROW_003]));

    fireEvent.click(screen.getByRole("button", { name: "เปลี่ยนนิยาย" }));
    pickNovel("Novel Six");
    expect(state.queryCalls.at(-1)).toMatchObject({ input: { novelId: 6 }, enabled: true });

    await runImport();
    expect(state.createCalls).toEqual([]);
    expect(importButton().disabled).toBe(true);
    expect(listStatus()).toContain("กำลังโหลดรายการตอน");

    // Novel Six has no episodes: with ITS list loaded, both rows are new - "001" was not matched against Novel Five.
    await act(async () => {
      state.lists.set(6, []);
      rerender();
    });
    expect(importButton().disabled).toBe(false);
    await runImport();
    expect(state.createCalls.map((call) => [call.novelId, call.episodeNumber])).toEqual([
      [6, "001"],
      [6, "003"],
    ]);
  });
});

describe("AdminEpisodeImportPage - the three import modes", () => {
  it("Skip duplicate episodes: rows whose number exists are skipped, the rest are created with what the page always sent", async () => {
    seed(5, ["001", "002"]);
    pickNovel("Novel Five");
    await upload(csv([ROW_001, ROW_002, ROW_003]));

    await runImport();

    expect(state.createCalls).toEqual([
      {
        novelId: 5,
        episodeNumber: "003",
        title: "Third",
        price: "7",
        isFree: false,
        content: "",
        contentFormat: "plain_text",
        description: "",
        fileUrl: "",
        isPublished: true,
        sortOrder: 3,
        saleMode: "chapter",
      },
    ]);
    expect(state.updateCalls).toEqual([]);
    expect(state.toast.success).toHaveBeenLastCalledWith("Import complete: 1 created/updated, 2 skipped, 0 errors");
  });

  it("Create only new episodes: the same - an existing number is left alone, never updated", async () => {
    seed(5, ["001", "002"]);
    pickNovel("Novel Five");
    await upload(csv([ROW_001, ROW_002, ROW_003]));
    fireEvent.click(mode("Create only new episodes"));

    await runImport();

    expect(state.createCalls.map((call) => call.episodeNumber)).toEqual(["003"]);
    expect(state.updateCalls).toEqual([]);
    expect(state.toast.success).toHaveBeenLastCalledWith("Import complete: 1 created/updated, 2 skipped, 0 errors");
  });

  it("Update existing episodes: rows whose number exists are updated with the file's values; blank cells keep what is there", async () => {
    seed(5, ["001", "002"]);
    pickNovel("Novel Five");
    await upload(csv([ROW_001, ROW_002, ROW_003]));
    fireEvent.click(mode("Update existing episodes"));

    await runImport();

    expect(state.updateCalls).toEqual([
      {
        episodeId: 50,
        title: "First",
        price: "0",
        isFree: true,
        isPublished: true,
        sortOrder: 1,
        saleMode: "chapter",
        content: "hello world",
        contentFormat: "plain_text",
        description: "desc A",
      },
      // "002" has no content, description or fileUrl in the file: none of the three is sent.
      { episodeId: 51, title: "Second", price: "5", isFree: false, isPublished: true, sortOrder: 2, saleMode: "chapter" },
    ]);
    expect(state.createCalls.map((call) => call.episodeNumber)).toEqual(["003"]);
    expect(state.toast.success).toHaveBeenLastCalledWith("Import complete: 3 created/updated, 0 skipped, 0 errors");
  });

  it("Update existing + Allow blank values to overwrite: the blank cells are sent", async () => {
    seed(5, ["002"]);
    pickNovel("Novel Five");
    await upload(csv([ROW_002]));
    fireEvent.click(mode("Update existing episodes"));
    fireEvent.click(mode("Allow blank values to overwrite existing content"));

    await runImport();

    expect(state.updateCalls).toEqual([
      {
        episodeId: 50,
        title: "Second",
        price: "5",
        isFree: false,
        isPublished: true,
        sortOrder: 2,
        saleMode: "chapter",
        content: "",
        contentFormat: "markdown",
        description: "",
        fileUrl: "",
      },
    ]);
    expect(state.createCalls).toEqual([]);
  });
});

describe("AdminEpisodeImportPage - the list after an import", () => {
  it("invalidates the episode queries, and a second import of the same file creates nothing", async () => {
    seed(5, []);
    pickNovel("Novel Five");
    await upload(csv([ROW_003, ROW_004]));
    expect(listStatus()).toContain("0 ตอน");

    await runImport();
    expect(state.createCalls.map((call) => call.episodeNumber)).toEqual(["003", "004"]);

    // Everything that shows the novel's episodes is refreshed, this page's list first.
    expect(state.invalidate.getAllEpisodes).toHaveBeenCalledTimes(1);
    expect(state.invalidate.novelsList).toHaveBeenCalledTimes(1);
    expect(state.invalidate.novelsManagementPage).toHaveBeenCalledTimes(1);
    expect(state.invalidate.episodesList).toHaveBeenCalledTimes(1);
    expect(state.invalidate.novelsEpisodes).toHaveBeenCalledTimes(1);
    expect(state.invalidate.novelsEpisodes).toHaveBeenCalledWith({ novelId: 5 });
    // The preview is cleared after an import; the next file starts from the refreshed list.
    expect(screen.queryByText("Step 2: Preview Episodes")).toBeNull();

    // Same file again: the list now holds what the first import wrote.
    await upload(csv([ROW_003, ROW_004]));
    expect(listStatus()).toContain("2 ตอน");
    expect(importButton().disabled).toBe(false);
    await runImport();
    expect(state.createCalls.map((call) => call.episodeNumber)).toEqual(["003", "004"]);
    expect(state.toast.success).toHaveBeenLastCalledWith("Import complete: 0 created/updated, 2 skipped, 0 errors");
  });

  it("a ZIP import (matched on the server) refreshes the same lists: its rows must not be created again by the spreadsheet tab", async () => {
    seed(5, []);
    pickNovel("Novel Five");
    fireEvent.click(screen.getByRole("button", { name: "Import Package ZIP" }));

    const zip = new File(["not a real zip - the server is faked"], "pack.zip", { type: "application/zip" });
    await act(async () => {
      fireEvent.change(document.getElementById("zip-upload") as HTMLInputElement, { target: { files: [zip] } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "ตรวจสอบไฟล์ (Preview)" }));
    });
    const confirm = (await screen.findByRole("button", { name: /^Import \(1 update, 1 create\)$/ })) as HTMLButtonElement;
    expect(state.packageZipCalls.map((call) => call.dryRun)).toEqual([true]);
    expect(state.invalidate.getAllEpisodes).toHaveBeenCalledTimes(0);

    await act(async () => {
      fireEvent.click(confirm);
    });
    // The ZIP is read again before the real import, which runs on a later task.
    await waitFor(() => expect(state.packageZipCalls.map((call) => call.dryRun)).toEqual([true, false]));
    await waitFor(() => expect(state.invalidate.getAllEpisodes).toHaveBeenCalledTimes(1));

    expect(state.packageZipCalls[1]).toMatchObject({ novelId: 5, mode: "upsert", dryRun: false });
    expect(state.invalidate.novelsEpisodes).toHaveBeenCalledWith({ novelId: 5 });
    expect(state.toast.success).toHaveBeenLastCalledWith("Import complete: 2 สำเร็จ, 0 error");
  });

  it("a failed create is counted, not thrown, and the lists are still refreshed", async () => {
    seed(5, []);
    pickNovel("Novel Five");
    await upload(csv([ROW_003, ROW_004]));
    state.create.mockRejectedValueOnce(new Error("CONFLICT"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runImport();

    expect(state.toast.success).toHaveBeenLastCalledWith("Import complete: 1 created/updated, 0 skipped, 1 errors");
    expect(state.invalidate.getAllEpisodes).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Step 2: Preview Episodes")).toBeNull();
    quiet.mockRestore();
  });
});

// IPE-APP-HEAP-01-R2: the job in flight and the file picked meanwhile.
//
// The file inputs of this page are never closed, so another file can be
// picked while an import - or the refresh of the episode lists that follows
// it - is still running. The page released its Import lock when the last
// mutation returned and cleared the preview only after the refresh: so while
// admin.novels.list was still slow the same rows could be sent again, and
// whatever was on screen when the refresh ended was wiped, even if it was a
// file picked in the meantime. "Slow" here is a promise the test settles.
describe("AdminEpisodeImportPage - the job in flight and the file picked meanwhile", () => {
  /** [mode as named in the test, the radio to click for it (null: it is the default), what the import reports] */
  const outcomes: Array<[string, string | null, string]> = [
    ["Skip duplicate episodes", null, "1 created/updated, 2 skipped"],
    ["Create only new episodes", "Create only new episodes", "1 created/updated, 2 skipped"],
    ["Update existing episodes", "Update existing episodes", "3 created/updated, 0 skipped"],
  ];

  it.each(outcomes)("%s: Import stays closed until the lists have refreshed, and nothing is sent a second time", async (_name, radio, outcome) => {
    seed(5, ["001", "002"]);
    pickNovel("Novel Five");
    await upload(csv([ROW_001, ROW_002, ROW_003]));
    if (radio) fireEvent.click(mode(radio));
    // The episode list answers at once, as it can while admin.novels.list is still slow.
    const slow = deferred();
    state.invalidate.novelsList.mockImplementationOnce(() => slow.promise);

    await runImport();
    const sent = state.createCalls.length + state.updateCalls.length;
    expect(state.toast.success).toHaveBeenLastCalledWith(`Import complete: ${outcome}, 0 errors`);
    expect(state.invalidate.novelsList).toHaveBeenCalledTimes(1);

    // Still refreshing: the imported file's rows are gone, and with them their
    // Import control - there is nothing left that could send them again.
    expect(screen.queryByText("Step 2: Preview Episodes")).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Import \d+ Episodes|Importing\.\.\.)/ })).toBeNull();

    // A file picked meanwhile waits for the refresh: its Import is there and closed, and an attempt sends nothing.
    await upload(csv([ROW_004]));
    expect(importControl().disabled).toBe(true);
    await act(async () => {
      fireEvent.click(importControl());
    });
    expect(state.createCalls.length + state.updateCalls.length).toBe(sent);

    // The refresh ends: Import opens - for the new file, against the refreshed list.
    await act(async () => {
      slow.resolve();
    });
    expect(importControl().textContent).toContain("Import 1 Episodes");
    expect(importControl().disabled).toBe(false);
    await runImport();
    expect(state.createCalls.map((call) => call.episodeNumber)).toEqual(["003", "004"]);
  });

  it("a file picked while the lists are still refreshing keeps its preview and its validation errors", async () => {
    seed(5, ["001", "002"]);
    pickNovel("Novel Five");
    await upload(csv([ROW_003, ROW_004]));
    const slow = deferred();
    state.invalidate.novelsList.mockImplementationOnce(() => slow.promise);
    await runImport();
    expect(state.createCalls.map((call) => call.episodeNumber)).toEqual(["003", "004"]);

    // Meanwhile file B is picked: one row, and one the file gets wrong.
    await upload(csv([ROW_001, ROW_BROKEN]));
    await waitFor(() => expect(screen.getByText("First")).toBeTruthy());
    expect(validationErrorLines()).toEqual(["Row 3: episodeNumber - Episode number is required"]);

    // The refresh of the first import ends.
    await act(async () => {
      slow.resolve();
    });

    // File B is exactly as it was, and it is B that can be imported now - not the first file again.
    expect(screen.getByText("First")).toBeTruthy();
    expect(screen.queryByText("Third")).toBeNull();
    expect(validationErrorLines()).toEqual(["Row 3: episodeNumber - Episode number is required"]);
    expect(importButton().textContent).toContain("Import 1 Episodes");
    await runImport();
    // "001" exists, and the list the rows are matched against is the refreshed one.
    expect(state.toast.success).toHaveBeenLastCalledWith("Import complete: 0 created/updated, 1 skipped, 0 errors");
    expect(state.createCalls.map((call) => call.episodeNumber)).toEqual(["003", "004"]);
  });

  it("a file picked while the import itself is still running keeps its preview and its validation errors", async () => {
    seed(5, []);
    pickNovel("Novel Five");
    await upload(csv([ROW_003, ROW_004]));
    // The first row's create is slow: the import is still sending when file B arrives.
    const slowRow = deferred();
    holdNextCall(state.create, slowRow);
    const createsBefore = state.create.mock.calls.length;
    await runImport();
    await waitFor(() => expect(state.create.mock.calls.length).toBe(createsBefore + 1));

    await upload(csv([ROW_001, ROW_BROKEN]));
    await waitFor(() => expect(validationErrorLines()).toEqual(["Row 3: episodeNumber - Episode number is required"]));

    await act(async () => {
      slowRow.resolve();
    });
    await waitFor(() => expect(state.invalidate.novelsList).toHaveBeenCalledTimes(1));

    expect(state.createCalls.map((call) => call.episodeNumber)).toEqual(["003", "004"]);
    expect(state.toast.success).toHaveBeenLastCalledWith("Import complete: 2 created/updated, 0 skipped, 0 errors");
    expect(screen.getByText("First")).toBeTruthy();
    expect(validationErrorLines()).toEqual(["Row 3: episodeNumber - Episode number is required"]);
    expect(importButton().textContent).toContain("Import 1 Episodes");
  });

  it("a ZIP picked while a package import is still running keeps its own preview: the first ZIP's result does not replace it", async () => {
    seed(5, []);
    pickNovel("Novel Five");
    fireEvent.click(screen.getByRole("button", { name: "Import Package ZIP" }));
    await pickZip("zip-upload", "first.zip");
    await validateZip();
    expect((await screen.findByRole("button", { name: ZIP_CONFIRM })).textContent).toContain("Import (1 update, 1 create)");

    const callsBefore = state.importPackageZip.mock.calls.length;
    const slowImport = deferred();
    holdNextCall(state.importPackageZip, slowImport);
    await act(async () => {
      fireEvent.click(zipConfirmButton());
    });
    await waitFor(() => expect(state.importPackageZip.mock.calls.length).toBe(callsBefore + 1));

    // Meanwhile a second ZIP is picked and checked.
    await pickZip("zip-upload", "second.zip");
    await validateZip();
    await waitFor(() => expect(screen.getByText("Step 2: Preview Diff")).toBeTruthy());
    // Its Import waits for the first import, as it always did.
    expect(zipBusyButton().disabled).toBe(true);

    // The first import finishes and refreshes the lists.
    await act(async () => {
      slowImport.resolve();
    });
    await waitFor(() => expect(state.invalidate.novelsList).toHaveBeenCalledTimes(1));
    expect(state.toast.success).toHaveBeenLastCalledWith("Import complete: 2 สำเร็จ, 0 error");

    // What is on screen is second.zip, checked and ready - not first.zip's result.
    expect(screen.getByText("second.zip")).toBeTruthy();
    expect(screen.getByText("Step 2: Preview Diff")).toBeTruthy();
    expect(screen.queryByText("Import เสร็จสิ้น")).toBeNull();
    expect(zipConfirmButton().disabled).toBe(false);
  });

  it("a ZIP picked while another is still being checked does not get the other's preview", async () => {
    seed(5, []);
    pickNovel("Novel Five");
    fireEvent.click(screen.getByRole("button", { name: "Import Package ZIP" }));
    await pickZip("zip-upload", "first.zip");

    const callsBefore = state.importPackageZip.mock.calls.length;
    const slowCheck = deferred();
    holdNextCall(state.importPackageZip, slowCheck);
    await validateZip();
    await waitFor(() => expect(state.importPackageZip.mock.calls.length).toBe(callsBefore + 1));
    expect(screen.getByRole("button", { name: "กำลังตรวจสอบ..." })).toBeTruthy();

    await pickZip("zip-upload", "second.zip");
    await act(async () => {
      slowCheck.resolve();
    });
    // first.zip's check has finished: the page is no longer waiting on it.
    await waitFor(() => expect(screen.getByRole("button", { name: ZIP_VALIDATE })).toBeTruthy());

    // Its preview belongs to a screen that is gone: second.zip has not been checked, and the page shows no preview.
    expect(screen.getByText("second.zip")).toBeTruthy();
    expect(screen.queryByText("Step 2: Preview Diff")).toBeNull();
  });

  const repackPreview = (issues: string[] | null) => ({
    mode: "upsert", totalRows: 2, novelCount: 2, createCount: 1, updateCount: 1,
    validRows: 2, errorCount: 0, versions: { 67: "c".repeat(64), 91: "a".repeat(64) },
    packages: { 67: [{ id: 30297, title: "เดิม", episodeNumber: "481-543", price: "126", isPublished: true }], 91: [] },
    rows: [
      { row: 2, matchedNovelId: 67, matchedNovelTitle: "เรื่องทดสอบ", candidates: [30297], rawEpisodeNumber: "501-543",
        episodeTitle: "แพ็กใหม่", action: "update_existing" },
      { row: 3, matchedNovelId: 91, matchedNovelTitle: "อีกเรื่อง", candidates: [], rawEpisodeNumber: "1-50",
        episodeTitle: "ชุดแรก", action: "create_new" },
    ],
    repacks: issues && { 67: { oldCount: 1, newCount: 1, affectedBuyers: 3, transfers: 2, issues, warnings: [] } },
  });

  it("keeps the ordinary multi-ZIP preview but does not offer Repack to an author", async () => {
    identity.role = "author";
    rerender();
    fireEvent.click(screen.getByRole("button", { name: "Import Multi-Novel ZIP" }));
    await pickZip("multi-zip-upload", "author.zip");
    state.importMultiNovelPackageZip.mockResolvedValueOnce(repackPreview(null) as any);
    await validateZip();
    expect(await screen.findByLabelText("แพ็กเดิม แถว 2")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /Repack/ })).toBeNull();
  });

  const startRepack = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Import Multi-Novel ZIP" }));
    await pickZip("multi-zip-upload", "repack.zip");
    state.importMultiNovelPackageZip.mockResolvedValueOnce(repackPreview(null) as any);
    await validateZip();
    const enable = await screen.findByRole("checkbox", { name: /Repack.*#67/ });
    expect(screen.queryByRole("checkbox", { name: /Repack.*#91/ })).toBeNull();
    fireEvent.change(screen.getByLabelText("แพ็กเดิม แถว 2"), { target: { value: "30297" } });
    fireEvent.click(enable);
    expect(screen.queryByLabelText("แพ็กเดิม แถว 2")).toBeNull();
    expect(screen.queryByRole("button", { name: ZIP_CONFIRM })).toBeNull();
  };

  it("repreviews a complete novel before Repack, clears row targets and needs consent tied to the plan", async () => {
    await startRepack();
    state.importMultiNovelPackageZip.mockResolvedValueOnce(repackPreview([]) as any);
    await validateZip();
    await screen.findByRole("checkbox", { name: /ยืนยัน Repack/ });
    expect(state.importMultiNovelPackageZip).toHaveBeenLastCalledWith(expect.objectContaining({
      dryRun: true, packReview: { edits: {}, repackNovelIds: [67] },
    }));
    expect(zipConfirmButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: /ยืนยัน Repack/ }));
    expect(zipConfirmButton().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("ชื่อแพ็ก แถว 2"), { target: { value: "ชื่อใหม่" } });
    expect(screen.queryByRole("checkbox", { name: /ยืนยัน Repack/ })).toBeNull();
    state.importMultiNovelPackageZip.mockResolvedValueOnce(repackPreview([]) as any);
    await validateZip();
    await screen.findByRole("checkbox", { name: /ยืนยัน Repack/ });
    expect(zipConfirmButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: /ยืนยัน Repack/ }));
    fireEvent.click(zipConfirmButton());
    await waitFor(() => expect(state.importMultiNovelPackageZip).toHaveBeenLastCalledWith(expect.objectContaining({
      dryRun: false, packReview: { repackNovelIds: [67], versions: repackPreview([]).versions,
        edits: { 2: { novelId: 67, title: "ชื่อใหม่" } } },
    })));
  });

  it("blocks a missing chapter or missing Repack report and resets Repack when the ZIP changes", async () => {
    await startRepack();
    state.importMultiNovelPackageZip.mockResolvedValueOnce(repackPreview(["ขาดบท 543"]) as any);
    await validateZip();
    expect(await screen.findByText("ขาดบท 543")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /ยืนยัน Repack/ })).toBeNull();
    expect(screen.queryByRole("button", { name: ZIP_CONFIRM })).toBeNull();
    state.importMultiNovelPackageZip.mockResolvedValueOnce(repackPreview(null) as any);
    await validateZip();
    expect(await screen.findByText(/ไม่ได้รับผลตรวจ Repack/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: ZIP_CONFIRM })).toBeNull();
    await pickZip("multi-zip-upload", "replacement.zip");
    state.importMultiNovelPackageZip.mockResolvedValueOnce(repackPreview(null) as any);
    await validateZip();
    await waitFor(() => expect(screen.queryByRole("button", { name: "กำลังตรวจสอบ..." })).toBeNull());
    await screen.findByRole("checkbox", { name: /Repack.*#67/ });
    expect(state.importMultiNovelPackageZip).toHaveBeenLastCalledWith(expect.objectContaining({
      dryRun: true, packReview: { edits: {} },
    }));
    expect((screen.getByRole("checkbox", { name: /Repack.*#67/ }) as HTMLInputElement).checked).toBe(false);
  });

  it("requires a reviewed choice and sends the edited title and package ID for this novel", async () => {
    fireEvent.click(screen.getByRole("button", { name: "Import Multi-Novel ZIP" }));
    await pickZip("multi-zip-upload", "changes.zip");
    const version = "a".repeat(64);
    const preview = (checked: boolean) => ({
      mode: "upsert", totalRows: 1, novelCount: 1, createCount: 0, updateCount: Number(checked),
      validRows: Number(checked), errorCount: Number(!checked), versions: { 5: version },
      packages: { 5: [{ id: 10, title: "ชื่อเดิม", episodeNumber: "1-35", price: "80", isPublished: true }] },
      rows: [{ row: 2, matchedNovelId: 5, matchedNovelTitle: "Novel Five", candidates: [10], rawEpisodeNumber: "1-50",
        episodeTitle: "From file", action: checked ? "update_existing" : "error_existing_conflict" }],
    });
    state.importMultiNovelPackageZip.mockResolvedValueOnce(preview(false) as any).mockResolvedValueOnce(preview(true) as any);
    await validateZip();
    fireEvent.change(await screen.findByLabelText("แพ็กเดิม แถว 2"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "ใช้ชื่อเดิม" }));
    const title = screen.getByLabelText("ชื่อแพ็ก แถว 2") as HTMLInputElement;
    expect(title.value).toBe("ชื่อเดิม");
    fireEvent.change(title, { target: { value: "แพ็กใหม่" } });
    expect(screen.queryByRole("button", { name: ZIP_CONFIRM })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "ตรวจสอบช่วงและชื่อที่แก้ไขอีกครั้ง" }));
    fireEvent.click(await screen.findByRole("button", { name: ZIP_CONFIRM }));
    await waitFor(() => expect(state.importMultiNovelPackageZip).toHaveBeenLastCalledWith(expect.objectContaining({
      dryRun: false, packReview: { versions: { 5: version }, edits: { 2: { novelId: 5, episodeId: 10, title: "แพ็กใหม่" } } },
    })));
  });

  it("a multi-novel ZIP picked while its predecessor's import is still running keeps its own preview", async () => {
    fireEvent.click(screen.getByRole("button", { name: "Import Multi-Novel ZIP" }));
    await pickZip("multi-zip-upload", "first.zip");
    await validateZip();
    expect((await screen.findByRole("button", { name: ZIP_CONFIRM })).textContent).toContain("1 นิยาย");

    const callsBefore = state.importMultiNovelPackageZip.mock.calls.length;
    const slowImport = deferred();
    holdNextCall(state.importMultiNovelPackageZip, slowImport);
    await act(async () => {
      fireEvent.click(zipConfirmButton());
    });
    await waitFor(() => expect(state.importMultiNovelPackageZip.mock.calls.length).toBe(callsBefore + 1));

    await pickZip("multi-zip-upload", "second.zip");
    await validateZip();
    await waitFor(() => expect(screen.getByText("Step 2: Preview Diff")).toBeTruthy());
    expect(zipBusyButton().disabled).toBe(true);

    await act(async () => {
      slowImport.resolve();
    });
    await waitFor(() => expect(state.invalidate.novelsEpisodes).toHaveBeenCalledTimes(1));
    expect(state.invalidate.novelsEpisodes).toHaveBeenCalledWith(undefined);

    expect(screen.getByText("second.zip")).toBeTruthy();
    expect(screen.getByText("Step 2: Preview Diff")).toBeTruthy();
    expect(screen.queryByText("Import เสร็จสิ้น")).toBeNull();
    expect(zipConfirmButton().textContent).toContain("1 นิยาย");
    expect(zipConfirmButton().disabled).toBe(false);
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

/**
 * IPE-PACK-MERGE-01 - the merge history list: who merged what and why, and
 * an undo that is an explicit, reasoned action bound to one record. Undo
 * itself is server-side (packageMergeService.test.ts); this covers the
 * client half - what is sent, and what is offered for which record.
 *
 * IPE-PACK-MERGE-03 adds the conversion of a soft merge into a physical
 * archive from the same list - one record, its own preview, its own
 * acknowledgement - and states what undo does for an archived record.
 */

const state = vi.hoisted(() => {
  const undoCalls: unknown[] = [];
  const convertCalls: unknown[] = [];
  const convertPreviewCalls: Array<{ input: { mergeRecordId: number }; enabled: boolean }> = [];
  /** What the server answers for one record's conversion preview. */
  const convertPreviews = new Map<number, unknown>();
  const invalidated: string[] = [];
  const toastError = vi.fn();
  const toastSuccess = vi.fn();
  const convertRefetch = vi.fn(async () => undefined);
  return {
    undoCalls,
    convertCalls,
    convertPreviewCalls,
    convertPreviews,
    invalidated,
    toastError,
    toastSuccess,
    convertRefetch,
    undoRespond: null as null | (() => Promise<unknown>),
    convertRespond: null as null | (() => Promise<unknown>),
  };
});

vi.mock("@/lib/trpc", () => {
  const invalidate = (name: string) => async () => {
    state.invalidated.push(name);
  };
  return {
    trpc: {
      useUtils: () => ({
        admin: {
          episodes: { list: { invalidate: invalidate("admin.episodes.list") } },
          packageMerge: { history: { invalidate: invalidate("admin.packageMerge.history") } },
          novels: { managementPage: { invalidate: invalidate("admin.novels.managementPage") } },
        },
      }),
      admin: {
        packageMerge: {
          undo: {
            useMutation: () => ({
              isPending: false,
              mutateAsync: async (variables: unknown) => {
                state.undoCalls.push(variables);
                return state.undoRespond ? state.undoRespond() : { record: { id: 1, status: "undone" } };
              },
            }),
          },
          previewConvert: {
            useQuery: (input: { mergeRecordId: number }, options: { enabled: boolean }) => {
              state.convertPreviewCalls.push({ input, enabled: options.enabled });
              const base = { refetch: state.convertRefetch, isFetching: false, isLoading: false, isError: false, error: null };
              if (!options.enabled) return { ...base, data: undefined };
              if (!state.convertPreviews.has(input.mergeRecordId)) return { ...base, data: undefined, isLoading: true };
              const preview = state.convertPreviews.get(input.mergeRecordId) as { error?: Error };
              if (preview.error) return { ...base, data: undefined, isError: true, error: preview.error };
              return { ...base, data: preview };
            },
          },
          convert: {
            useMutation: () => ({
              isPending: false,
              mutateAsync: async (variables: unknown) => {
                state.convertCalls.push(variables);
                return state.convertRespond ? state.convertRespond() : { record: { id: 1, status: "active" }, alreadyConverted: false };
              },
            }),
          },
        },
      },
    },
  };
});
vi.mock("sonner", () => ({ toast: { error: state.toastError, success: state.toastSuccess } }));

import { AdminPackageMergeHistory } from "./AdminPackageMergeHistory";
import type { PackageConversionPreviewView, PackageMergeRecordView } from "./adminPackageMergePresentation";

// Classic JSX runtime without the Vite React plugin under vitest.
(globalThis as unknown as { React: unknown }).React = React;

/** A merge made before IPE-PACK-MERGE-03, never converted: its source is still in the catalog, unpublished. */
const ACTIVE: PackageMergeRecordView = {
  id: 1,
  novelId: 7,
  sourceEpisodeId: 10,
  targetEpisodeId: 20,
  status: "active",
  sourceEpisodeNumber: "9451 - 9500",
  executedAt: "2026-12-22T10:00:00.000Z",
  undoneAt: null,
  mergedBy: { actorAdminId: 3, reason: "แพ็กซ้ำ ชื่อเปลี่ยนแล้ว", at: "2026-12-22T10:00:00.000Z" },
  undoneBy: null,
};

/** The same record after IPE-PACK-MERGE-03: the source row is gone, held in a snapshot. */
const ARCHIVED: PackageMergeRecordView = {
  ...ACTIVE,
  id: 3,
  sourceTitle: "9451 - 9500 ฉบับเก่า",
  archived: true,
  transferGrants: 3,
  convertedBy: { actorAdminId: 3, reason: "ลบ Draft ที่ค้างอยู่", at: "2026-12-23T08:00:00.000Z" },
};

const UNDONE: PackageMergeRecordView = {
  ...ACTIVE,
  id: 2,
  sourceEpisodeId: 30,
  targetEpisodeId: 40,
  sourceEpisodeNumber: "1 - 50",
  status: "undone",
  undoneAt: "2026-12-22T12:00:00.000Z",
  mergedBy: { actorAdminId: 3, reason: "รวมผิดคู่", at: "2026-12-22T09:00:00.000Z" },
  undoneBy: { actorAdminId: 4, reason: "เลือกต้นทางผิด", at: "2026-12-22T12:00:00.000Z" },
};

const FINGERPRINT = "c".repeat(64);
const NUMBERS = Array.from({ length: 50 }, (_, index) => String(451 + index));

/** The server's conversion preview of a sound soft merge: nothing to affirm. */
function conversionPreview(overrides: Record<string, unknown> = {}): PackageConversionPreviewView {
  return {
    fingerprint: FINGERPRINT,
    canConvert: true,
    alreadyArchived: false,
    confirmation: "CONVERT_PACKAGE_MERGE",
    blockers: [],
    warnings: [],
    source: { id: 10, novelId: 7, episodeNumber: "9451 - 9500", title: "9451 - 9500", price: "9999.00", isFree: false, isPublished: false, contentLength: 2400 },
    target: { id: 20, novelId: 7, episodeNumber: "451 - 500", title: "ชุด 451 - 500", price: "30.00", isFree: false, isPublished: true, contentLength: 2380 },
    coverage: {
      mode: "same",
      requiresExpansionConfirmation: false,
      requiresContentConfirmation: false,
      matches: NUMBERS.map((number) => ({ source: number, target: number, bodyEqual: true })),
      missing: [],
      extra: [],
    },
    ownership: { source: { orders: 2, wallet: 1, gifts: 1, totalOwners: 4 }, target: { orders: 2, wallet: 0, gifts: 0, totalOwners: 2 }, overlap: 1, newRights: 3 },
    mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
    archive: { mappingsRemoved: 0, stageRows: 0, publishRunRows: 0 },
    ...overrides,
  } as PackageConversionPreviewView;
}

function mount(records: PackageMergeRecordView[] | undefined, options: Partial<Parameters<typeof AdminPackageMergeHistory>[0]> = {}) {
  const onRedo = vi.fn();
  render(
    React.createElement(AdminPackageMergeHistory, { records, isLoading: false, allNovels: false, onRedo, ...options })
  );
  return { onRedo };
}

const rowOf = (id: number) => screen.getByText(`#${id}`).closest("tr") as HTMLElement;
const undoConfirm = () => screen.getByRole("button", { name: "ยืนยันยกเลิกการรวม" }) as HTMLButtonElement;
const convertConfirm = () => screen.getByRole("button", { name: "ยืนยันเก็บถาวร" }) as HTMLButtonElement;
const convertButton = (id: number) => within(rowOf(id)).getByRole("button", { name: "แปลงเป็นเก็บถาวร" });

beforeEach(() => {
  vi.clearAllMocks();
  state.undoCalls.length = 0;
  state.convertCalls.length = 0;
  state.convertPreviewCalls.length = 0;
  state.convertPreviews.clear();
  state.invalidated.length = 0;
  state.undoRespond = null;
  state.convertRespond = null;
});

afterEach(() => {
  cleanup();
});

describe("AdminPackageMergeHistory", () => {
  it("lists each merge with both packages, the actor, the time and the reason", () => {
    mount([ACTIVE, UNDONE]);
    const active = rowOf(1);
    expect(within(active).getByText(/#10 “9451 - 9500” → #20/)).toBeTruthy();
    expect(within(active).getByText("กำลังใช้งาน")).toBeTruthy();
    expect(active.textContent).toContain("รวมโดย แอดมิน #3");
    expect(active.textContent).toContain("เหตุผล: แพ็กซ้ำ ชื่อเปลี่ยนแล้ว");
    expect(active.textContent).not.toContain("ยกเลิกโดย");

    const undone = rowOf(2);
    expect(within(undone).getByText("ยกเลิกแล้ว")).toBeTruthy();
    expect(undone.textContent).toContain("ยกเลิกโดย แอดมิน #4");
    expect(undone.textContent).toContain("เหตุผล: เลือกต้นทางผิด");
  });

  it("offers undo only for a live merge, and a redo only for an undone one", () => {
    const { onRedo } = mount([ACTIVE, UNDONE]);
    expect(within(rowOf(1)).getByRole("button", { name: /ยกเลิกการรวม/ })).toBeTruthy();
    expect(within(rowOf(1)).queryByRole("button", { name: "รวมอีกครั้ง" })).toBeNull();
    expect(within(rowOf(2)).queryByRole("button", { name: /ยกเลิกการรวม/ })).toBeNull();
    fireEvent.click(within(rowOf(2)).getByRole("button", { name: "รวมอีกครั้ง" }));
    expect(onRedo).toHaveBeenCalledWith(30, 40);
    expect(state.undoCalls).toHaveLength(0);
  });

  it("undo is an explicit, reasoned action on one record, followed by refreshed lists", async () => {
    mount([ACTIVE, UNDONE]);
    expect(screen.queryByRole("button", { name: "ยืนยันยกเลิกการรวม" })).toBeNull();
    fireEvent.click(within(rowOf(1)).getByRole("button", { name: /ยกเลิกการรวม/ }));
    // The form states the consequence before anything can be sent.
    expect(screen.getByText(/แพ็ก #10 จะกลับมาขายได้อีกครั้ง และผู้อ่านที่ได้สิทธิ์แพ็ก #20 จากการรวมนี้จะเสียสิทธิ์นั้น/)).toBeTruthy();
    expect(undoConfirm().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("เหตุผลที่ยกเลิก"), { target: { value: "  รวมผิดคู่  " } });
    expect(undoConfirm().disabled).toBe(false);
    await act(async () => {
      fireEvent.click(undoConfirm());
    });
    expect(state.undoCalls).toEqual([{ mergeRecordId: 1, reason: "รวมผิดคู่", confirmation: "UNDO_PACKAGE_MERGE" }]);
    expect(state.invalidated).toEqual(["admin.packageMerge.history", "admin.episodes.list", "admin.novels.managementPage"]);
    expect(String(state.toastSuccess.mock.calls[0][0])).toMatch(/แพ็ก #10 กลับมาขายได้อีกครั้ง/);
    // The form closes; the list shows the record as it now stands once refetched.
    expect(screen.queryByRole("button", { name: "ยืนยันยกเลิกการรวม" })).toBeNull();
  });

  it("an undo the server refuses is explained and nothing is claimed as done", async () => {
    state.undoRespond = async () => {
      throw new Error("UNDO_UNSAFE");
    };
    mount([ACTIVE]);
    fireEvent.click(within(rowOf(1)).getByRole("button", { name: /ยกเลิกการรวม/ }));
    fireEvent.change(screen.getByLabelText("เหตุผลที่ยกเลิก"), { target: { value: "รวมผิดคู่" } });
    await act(async () => {
      fireEvent.click(undoConfirm());
    });
    expect(state.toastError).toHaveBeenCalledWith("ยกเลิกการรวมไม่ได้: แพ็กต้นทางเปลี่ยนไปจากตอนที่รวม หรือมีการรวมอื่นเกี่ยวข้องอยู่");
    expect(state.toastSuccess).not.toHaveBeenCalled();
    expect(state.invalidated).toEqual([]);
    expect(screen.getByRole("button", { name: "ยืนยันยกเลิกการรวม" })).toBeTruthy();
  });

  it("closing the undo form forgets the reason", () => {
    mount([ACTIVE]);
    fireEvent.click(within(rowOf(1)).getByRole("button", { name: /ยกเลิกการรวม/ }));
    fireEvent.change(screen.getByLabelText("เหตุผลที่ยกเลิก"), { target: { value: "รวมผิดคู่" } });
    fireEvent.click(screen.getByRole("button", { name: "ปิด" }));
    fireEvent.click(within(rowOf(1)).getByRole("button", { name: /ยกเลิกการรวม/ }));
    expect((screen.getByLabelText("เหตุผลที่ยกเลิก") as HTMLInputElement).value).toBe("");
    expect(undoConfirm().disabled).toBe(true);
  });

  it("says when there is nothing yet, and while it is loading", () => {
    mount(undefined);
    expect(screen.getByText("ยังไม่มีการรวมแพ็ก")).toBeTruthy();
    cleanup();
    render(React.createElement(AdminPackageMergeHistory, { records: undefined, isLoading: true, allNovels: true }));
    expect(screen.getByText("กำลังโหลด…")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /ทุกนิยาย ล่าสุด 50 รายการ/ })).toBeTruthy();
  });

  it("records since IPE-PACK-MERGE-02 say how their chapters were proven and what was affirmed; older ones say nothing", () => {
    const expanded: PackageMergeRecordView = {
      ...ACTIVE,
      id: 3,
      executedSummary: {
        coverage: { mode: "expanded", pairedChapters: 50, extraChapters: 20, changedChapters: [], changedCount: 0 },
        confirmations: { expansion: true, contentChange: false },
      },
    };
    const legacy: PackageMergeRecordView = { ...ACTIVE, id: 4, executedSummary: { coverage: null, confirmations: null } };
    mount([ACTIVE, expanded, legacy]);
    // A record from before the coverage existed: no line at all.
    expect(rowOf(1).textContent).not.toContain("บทที่รวม");
    expect(rowOf(4).textContent).not.toContain("บทที่รวม");
    expect(rowOf(3).textContent).toContain("บทที่รวม: มีบทครบทุกบทของต้นทาง และแพ็กหลักมีบทเพิ่ม · จับคู่ 50 บท · บทเพิ่ม 20 บท · เนื้อหาแก้ไข 0 บท · ยืนยันเพิ่ม: สิทธิ์อ่านบทเพิ่ม");
    // The audit of who and why is as it was.
    expect(rowOf(3).textContent).toContain("รวมโดย แอดมิน #3");
    expect(rowOf(3).textContent).toContain("เหตุผล: แพ็กซ้ำ ชื่อเปลี่ยนแล้ว");
  });
});

// IPE-PACK-MERGE-03: an archived record is named as what it is, and is not
// offered a conversion - there is no row left to convert.
describe("AdminPackageMergeHistory - a record that was archived", () => {
  it("says the source was removed and how many rights were written, names who converted it, and offers only undo", () => {
    mount([ARCHIVED]);
    const row = rowOf(3);
    expect(within(row).getByText("เก็บถาวรแล้ว")).toBeTruthy();
    expect(row.textContent).toContain("ลบออกจากรายการตอน · สิทธิ์ถ่ายโอน 3 รายการ");
    expect(row.textContent).toContain("เก็บถาวรโดย แอดมิน #3");
    expect(row.textContent).toContain("เหตุผล: ลบ Draft ที่ค้างอยู่");
    expect(within(row).queryByRole("button", { name: "แปลงเป็นเก็บถาวร" })).toBeNull();
    expect(within(row).getByRole("button", { name: /ยกเลิกการรวม/ })).toBeTruthy();
  });

  it("states that undo brings the package back from its snapshot, and that a direct buyer of the target keeps reading", async () => {
    mount([ARCHIVED]);
    fireEvent.click(within(rowOf(3)).getByRole("button", { name: /ยกเลิกการรวม/ }));
    expect(screen.getByText(/แพ็ก #10 จะกลับมาขายได้อีกครั้ง และผู้อ่านที่ได้สิทธิ์แพ็ก #20 จากการรวมนี้จะเสียสิทธิ์นั้น/)).toBeTruthy();
    expect(screen.getByText(/กลับมาจากสำเนาที่เก็บไว้ในชื่อ “9451 - 9500 ฉบับเก่า” ด้วยเลขตอนและไฟล์เดิม/)).toBeTruthy();
    expect(screen.getByText(/ผู้ที่ซื้อแพ็กปลายทางเองจะยังอ่านได้ตามเดิม/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("เหตุผลที่ยกเลิก"), { target: { value: "กู้คืนชั่วคราว" } });
    await act(async () => {
      fireEvent.click(undoConfirm());
    });
    expect(state.undoCalls).toEqual([{ mergeRecordId: 3, reason: "กู้คืนชั่วคราว", confirmation: "UNDO_PACKAGE_MERGE" }]);
    expect(state.invalidated).toEqual(["admin.packageMerge.history", "admin.episodes.list", "admin.novels.managementPage"]);
  });

  it("explains each reason the server may refuse to restore, and claims nothing was done", async () => {
    for (const [code, text] of [
      ["UNDO_SNAPSHOT_DAMAGED", /สำเนาของแพ็กต้นทางไม่สมบูรณ์/],
      ["UNDO_ID_REUSED", /เลข ID เดิม/],
      ["UNDO_LABEL_REUSED", /เลขตอนเดิมของแพ็กต้นทาง/],
    ] as const) {
      cleanup();
      state.undoRespond = async () => {
        throw new Error(code);
      };
      mount([ARCHIVED]);
      fireEvent.click(within(rowOf(3)).getByRole("button", { name: /ยกเลิกการรวม/ }));
      fireEvent.change(screen.getByLabelText("เหตุผลที่ยกเลิก"), { target: { value: "ลองกู้คืน" } });
      await act(async () => {
        fireEvent.click(undoConfirm());
      });
      expect(String(state.toastError.mock.calls.at(-1)?.[0])).toMatch(text);
      expect(state.invalidated).toEqual([]);
    }
  });
});

// IPE-PACK-MERGE-03: a soft merge is converted from the history list, one
// record at a time, on a preview of the rows as they are now.
describe("AdminPackageMergeHistory - converting a soft merge into a physical archive", () => {
  it("offers the conversion only for a soft merge that is still active", () => {
    mount([ACTIVE, ARCHIVED, UNDONE]);
    expect(convertButton(1)).toBeTruthy();
    expect(within(rowOf(3)).queryByRole("button", { name: "แปลงเป็นเก็บถาวร" })).toBeNull();
    expect(within(rowOf(2)).queryByRole("button", { name: "แปลงเป็นเก็บถาวร" })).toBeNull();
    // Nothing is read until a panel is opened.
    expect(state.convertPreviewCalls.every((call) => call.enabled === false)).toBe(true);
    expect(state.convertCalls).toHaveLength(0);
  });

  it("reads the one record's preview when its panel opens, and sends nothing without it", () => {
    mount([ACTIVE, UNDONE]);
    fireEvent.click(convertButton(1));
    expect(state.convertPreviewCalls.at(-1)).toEqual({ input: { mergeRecordId: 1 }, enabled: true });
    expect(screen.getByText("แปลงการรวม #1 เป็นเก็บถาวร")).toBeTruthy();
    expect(screen.getByText(/กำลังตรวจ…/)).toBeTruthy();
    expect(convertConfirm().disabled).toBe(true);
    expect(state.convertCalls).toHaveLength(0);
    // Closing the panel reads nothing more.
    fireEvent.click(screen.getByRole("button", { name: "ปิด" }));
    expect(state.convertPreviewCalls.at(-1)?.enabled).toBe(false);
  });

  it("is an explicit, reasoned, acknowledged action bound to the preview's fingerprint, followed by refreshed lists", async () => {
    state.convertPreviews.set(1, conversionPreview());
    mount([ACTIVE]);
    fireEvent.click(convertButton(1));
    // The panel states what the conversion does before anything can be sent.
    expect(screen.getByText(/แพ็กต้นทาง #10 ยังอยู่ในรายการตอนเป็น Draft/)).toBeTruthy();
    expect(screen.getByText(/ลบแถวนี้ออก \(เก็บสำเนาทุกช่องไว้กู้คืนได้\)/)).toBeTruthy();
    expect(screen.getByText(/ผู้อ่านที่จะได้สิทธิ์อ่านแพ็กปลายทางเป็นสิทธิ์ถาวร: 3 คน/)).toBeTruthy();
    expect(screen.getByText("การเทียบบท: เลขบทตรงกันทั้งหมด")).toBeTruthy();
    expect(screen.getByText(/Writer Studio ไม่ได้อ้างถึงแพ็กต้นทาง/)).toBeTruthy();
    expect(convertConfirm().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("เหตุผลที่เก็บถาวร"), { target: { value: "  ลบ Draft ที่ค้างอยู่  " } });
    expect(convertConfirm().disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "ยืนยันว่าเข้าใจผลของการเก็บถาวร" }));
    expect(convertConfirm().disabled).toBe(false);

    await act(async () => {
      fireEvent.click(convertConfirm());
    });
    expect(state.convertCalls).toEqual([
      { mergeRecordId: 1, fingerprint: FINGERPRINT, reason: "ลบ Draft ที่ค้างอยู่", confirmation: "CONVERT_PACKAGE_MERGE" },
    ]);
    expect(String(state.toastSuccess.mock.calls[0][0])).toMatch(/เก็บถาวรแล้ว: แพ็ก #10 ถูกลบออกจากรายการตอน/);
    expect(state.invalidated).toEqual(["admin.packageMerge.history", "admin.episodes.list", "admin.novels.managementPage"]);
    // The panel closes; nothing of a merge's own literal is ever sent.
    expect(screen.queryByRole("button", { name: "ยืนยันเก็บถาวร" })).toBeNull();
    expect(state.undoCalls).toHaveLength(0);
  });

  it("asks again for an affirmation the chapters call for, and sends exactly what was affirmed", async () => {
    state.convertPreviews.set(1, conversionPreview({
      coverage: {
        mode: "expanded",
        requiresExpansionConfirmation: true,
        requiresContentConfirmation: false,
        matches: NUMBERS.slice(0, 35).map((number) => ({ source: number, target: number, bodyEqual: true })),
        missing: [],
        extra: NUMBERS.slice(35),
      },
    }));
    mount([ACTIVE]);
    fireEvent.click(convertButton(1));
    fireEvent.change(screen.getByLabelText("เหตุผลที่เก็บถาวร"), { target: { value: "ยืนยันขอบเขตสิทธิ์" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "ยืนยันว่าเข้าใจผลของการเก็บถาวร" }));
    // Both acknowledged, the one affirmation the coverage calls for still missing.
    expect(convertConfirm().disabled).toBe(true);
    expect(screen.getByText(/ยังไม่ได้ยืนยันสิทธิ์อ่านบทเพิ่ม/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "ยืนยันว่าผู้อ่านจะได้สิทธิ์อ่านบทเพิ่ม" }));
    expect(convertConfirm().disabled).toBe(false);
    await act(async () => {
      fireEvent.click(convertConfirm());
    });
    expect(state.convertCalls).toEqual([
      { mergeRecordId: 1, fingerprint: FINGERPRINT, reason: "ยืนยันขอบเขตสิทธิ์", confirmation: "CONVERT_PACKAGE_MERGE", confirmExpansion: true },
    ]);
  });

  it("keeps the conversion closed while the server refuses it, and says why", () => {
    state.convertPreviews.set(1, conversionPreview({
      canConvert: false,
      blockers: [{ code: "SOURCE_IN_EDITORIAL_FLOW", message: "แพ็กต้นทางยังถูกอ้างถึงโดย Writer Studio" }],
    }));
    mount([ACTIVE]);
    fireEvent.click(convertButton(1));
    expect(screen.getByRole("alert").textContent).toContain("แพ็กต้นทางยังถูกอ้างถึงโดย Writer Studio");
    expect(screen.getByText(/Writer Studio อ้างถึงอยู่/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("เหตุผลที่เก็บถาวร"), { target: { value: "พยายามอยู่ดี" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "ยืนยันว่าเข้าใจผลของการเก็บถาวร" }));
    expect(convertConfirm().disabled).toBe(true);
    expect(state.convertCalls).toHaveLength(0);
  });

  it("keeps it closed when the record was archived in the meantime", () => {
    state.convertPreviews.set(1, conversionPreview({ alreadyArchived: true, canConvert: false, fingerprint: null }));
    mount([ACTIVE]);
    fireEvent.click(convertButton(1));
    expect(screen.getByText("รายการนี้ถูกเก็บถาวรไปแล้ว")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("เหตุผลที่เก็บถาวร"), { target: { value: "ลองอีกครั้ง" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "ยืนยันว่าเข้าใจผลของการเก็บถาวร" }));
    expect(convertConfirm().disabled).toBe(true);
    expect(state.convertCalls).toHaveLength(0);
  });

  it("shows a preview that failed to load, and explains a refusal the server gives after the fact", async () => {
    state.convertPreviews.set(1, { error: new Error("RECORD_NOT_ACTIVE") });
    mount([ACTIVE]);
    fireEvent.click(convertButton(1));
    // The code is explained, never shown raw.
    expect(screen.getByRole("alert").textContent).toContain("การรวมนี้ถูกยกเลิกไปแล้ว");
    expect(convertConfirm().disabled).toBe(true);
    cleanup();

    state.convertPreviews.set(1, conversionPreview());
    state.convertRespond = async () => {
      throw new Error("PREVIEW_STALE");
    };
    mount([ACTIVE]);
    fireEvent.click(convertButton(1));
    fireEvent.change(screen.getByLabelText("เหตุผลที่เก็บถาวร"), { target: { value: "ลบ Draft" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "ยืนยันว่าเข้าใจผลของการเก็บถาวร" }));
    await act(async () => {
      fireEvent.click(convertConfirm());
    });
    expect(state.toastError).toHaveBeenCalledWith("ข้อมูลของแพ็ก ผู้อ่าน หรือคำสั่งซื้อเปลี่ยนไปหลังตรวจตัวอย่าง กรุณาตรวจใหม่ก่อนยืนยัน");
    expect(state.toastSuccess).not.toHaveBeenCalled();
    expect(state.invalidated).toEqual([]);
    // The preview is read again and the affirmation is void: nothing from before counts.
    expect(state.convertRefetch).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "ยืนยันเก็บถาวร" })).toBeTruthy();
    expect(convertConfirm().disabled).toBe(true);
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

/**
 * IPE-PACK-MERGE-01 - the merge history list: who merged what and why, and
 * an undo that is an explicit, reasoned action bound to one record. Undo
 * itself is server-side (packageMergeService.test.ts); this covers the
 * client half - what is sent, and what is offered for which record.
 */

const state = vi.hoisted(() => {
  const undoCalls: unknown[] = [];
  const invalidated: string[] = [];
  const toastError = vi.fn();
  const toastSuccess = vi.fn();
  return { undoCalls, invalidated, toastError, toastSuccess, undoRespond: null as null | (() => Promise<unknown>) };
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
        },
      },
    },
  };
});
vi.mock("sonner", () => ({ toast: { error: state.toastError, success: state.toastSuccess } }));

import { AdminPackageMergeHistory } from "./AdminPackageMergeHistory";
import type { PackageMergeRecordView } from "./adminPackageMergePresentation";

// Classic JSX runtime without the Vite React plugin under vitest.
(globalThis as unknown as { React: unknown }).React = React;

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

function mount(records: PackageMergeRecordView[] | undefined, options: Partial<Parameters<typeof AdminPackageMergeHistory>[0]> = {}) {
  const onRedo = vi.fn();
  render(
    React.createElement(AdminPackageMergeHistory, { records, isLoading: false, allNovels: false, onRedo, ...options })
  );
  return { onRedo };
}

const rowOf = (id: number) => screen.getByText(`#${id}`).closest("tr") as HTMLElement;
const undoConfirm = () => screen.getByRole("button", { name: "ยืนยันยกเลิกการรวม" }) as HTMLButtonElement;

beforeEach(() => {
  vi.clearAllMocks();
  state.undoCalls.length = 0;
  state.invalidated.length = 0;
  state.undoRespond = null;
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

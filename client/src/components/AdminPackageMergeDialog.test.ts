// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * IPE-PACK-MERGE-01 - the admin merge dialog's contract. The two packages
 * are explicit ids; the preview on screen belongs to exactly those ids; the
 * confirm sends that preview's fingerprint and is reachable only with a
 * reason and the acknowledgement; any edit drops both. The server re-checks
 * everything under lock (see packageMergeService.test.ts) - this is the
 * client half of that handshake.
 */

const state = vi.hoisted(() => {
  /** A preview belongs to ONE pair of ids; nothing is ever shown across pairs. */
  const previews = new Map<string, unknown>();
  const previewErrors = new Map<string, Error>();
  const previewCalls: Array<{ input: { sourceEpisodeId: number; targetEpisodeId: number }; enabled: boolean }> = [];
  const executeCalls: unknown[] = [];
  const invalidated: string[] = [];
  const refetch = vi.fn(async () => undefined);
  const toastError = vi.fn();
  const toastSuccess = vi.fn();
  return {
    previews,
    previewErrors,
    previewCalls,
    executeCalls,
    invalidated,
    refetch,
    toastError,
    toastSuccess,
    executeRespond: null as null | (() => Promise<unknown>),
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
          preview: {
            useQuery: (input: { sourceEpisodeId: number; targetEpisodeId: number }, options: { enabled: boolean }) => {
              state.previewCalls.push({ input, enabled: options.enabled });
              const base = { refetch: state.refetch, isFetching: false };
              if (!options.enabled) return { ...base, data: undefined, error: null, isError: false, isLoading: false };
              const key = `${input.sourceEpisodeId}:${input.targetEpisodeId}`;
              const error = state.previewErrors.get(key);
              if (error) return { ...base, data: undefined, error, isError: true, isLoading: false };
              if (!state.previews.has(key)) return { ...base, data: undefined, error: null, isError: false, isLoading: true };
              return { ...base, data: state.previews.get(key), error: null, isError: false, isLoading: false };
            },
          },
          execute: {
            useMutation: () => ({
              isPending: false,
              mutateAsync: async (variables: unknown) => {
                state.executeCalls.push(variables);
                return state.executeRespond ? state.executeRespond() : { record: { id: 1001 }, alreadyMerged: false };
              },
            }),
          },
          undo: {
            useMutation: () => ({
              isPending: false,
              mutateAsync: async (variables: unknown) => {
                state.executeCalls.push(variables);
                return state.executeRespond ? state.executeRespond() : { record: { id: 5, status: "undone" } };
              },
            }),
          },
        },
      },
    },
  };
});
vi.mock("sonner", () => ({ toast: { error: state.toastError, success: state.toastSuccess } }));

import { AdminPackageMergeDialog } from "./AdminPackageMergeDialog";

// Classic JSX runtime without the Vite React plugin under vitest.
(globalThis as unknown as { React: unknown }).React = React;

const FINGERPRINT = "a".repeat(64);

const SOURCE = { id: 10, novelId: 7, episodeNumber: "9451 - 9500", title: "9451 - 9500", price: "9999.00", isFree: false, isPublished: true, contentLength: 2400 };
const TARGET = { id: 20, novelId: 7, episodeNumber: "451 - 500", title: "451 - 500", price: "30.00", isFree: false, isPublished: true, contentLength: 2400 };

const HEADINGS = Array.from({ length: 50 }, (_, index) => 451 + index);

function preview(source: typeof SOURCE, target: typeof TARGET, overrides: Record<string, unknown> = {}) {
  return {
    fingerprint: FINGERPRINT,
    canMerge: true,
    confirmation: "MERGE_PACKAGE",
    blockers: [],
    warnings: [],
    source,
    target,
    comparison: {
      sourceHeadings: HEADINGS,
      targetHeadings: HEADINGS,
      headingCount: { source: 50, target: 50 },
      headingSetsIdentical: true,
      headingOrderIdentical: true,
      missingInTarget: [],
      extraInTarget: [],
      contentIdentical: false,
      contentIdenticalIgnoringWhitespace: true,
      contentLength: { source: 2400, target: 2380 },
      sourceLabelMatchesHeadings: false,
      targetLabelMatchesHeadings: true,
    },
    // Four holders of the source; one of them also bought the target: three gain the target.
    ownership: {
      source: { orders: 2, wallet: 1, gifts: 1, totalOwners: 4 },
      target: { orders: 2, wallet: 0, gifts: 0, totalOwners: 2 },
      overlap: 1,
      newRights: 3,
    },
    mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 2 },
    merges: { sourceActive: false, targetActive: false },
    ...overrides,
  };
}

const CLEAN = preview(SOURCE, TARGET, {
  warnings: [{ code: "SOURCE_LABEL_MISMATCH", message: "ชื่อช่วงของแพ็กต้นทางไม่ตรงกับหัวบทที่พบ" }],
});
/** The same two packages with the roles swapped: the renamed pack cannot be the target. */
const SWAPPED = preview(TARGET, SOURCE, {
  canMerge: false,
  blockers: [{ code: "TARGET_LABEL_MISMATCH", message: "ชื่อช่วงของแพ็กปลายทางไม่ตรงกับหัวบทที่พบ" }],
});

function mount(initialSourceId: number | null = 10, initialTargetId: number | null = 20, novelId: number | undefined = 7) {
  const onOpenChange = vi.fn();
  const onMerged = vi.fn();
  const props = { open: true, onOpenChange, novelId, initialSourceId, initialTargetId, onMerged };
  const view = render(React.createElement(AdminPackageMergeDialog, props));
  const rerender = () => view.rerender(React.createElement(AdminPackageMergeDialog, { ...props }));
  return { onOpenChange, onMerged, rerender };
}

const confirmButton = () => screen.getByRole("button", { name: "ยืนยันรวมแพ็ก" }) as HTMLButtonElement;
const acknowledgement = () => screen.getByRole("checkbox", { name: "ยืนยันว่าเข้าใจผลของการรวมแพ็ก" }) as HTMLButtonElement;

function acknowledge() {
  fireEvent.change(screen.getByLabelText(/เหตุผลที่รวม/), { target: { value: "  แพ็กซ้ำ ชื่อเปลี่ยนแล้ว  " } });
  fireEvent.click(acknowledgement());
}

beforeEach(() => {
  vi.clearAllMocks();
  state.previews.clear();
  state.previewErrors.clear();
  state.previewCalls.length = 0;
  state.executeCalls.length = 0;
  state.invalidated.length = 0;
  state.executeRespond = null;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("AdminPackageMergeDialog - preview", () => {
  it("opens on the two given ids and previews exactly that pair", () => {
    state.previews.set("10:20", CLEAN);
    mount();
    expect(state.previewCalls[0]).toEqual({ input: { sourceEpisodeId: 10, targetEpisodeId: 20 }, enabled: true });
    expect(screen.getByText("แพ็กต้นทาง (จะยกเลิก)")).toBeTruthy();
    expect(screen.getByText("แพ็กปลายทาง (จะเก็บไว้)")).toBeTruthy();
  });

  it("shows the content and heading comparison and who gains what", () => {
    state.previews.set("10:20", CLEAN);
    mount();
    expect(screen.getByText(/หัวบทในแพ็กต้นทาง: บทที่ 451–500 \(50 บท\)/)).toBeTruthy();
    expect(screen.getByText("หัวบทตรงกันทุกบท")).toBeTruthy();
    expect(screen.getByText(/เนื้อหาเหมือนกัน ยกเว้นช่องว่าง/)).toBeTruthy();
    expect(screen.getByText(/ชื่อช่วงต้นทางไม่ตรงกับหัวบทที่พบ · ชื่อช่วงปลายทางตรงกับหัวบทที่พบ/)).toBeTruthy();
    expect(screen.getByText(/ผู้อ่านที่ถือสิทธิ์ทั้งสองแพ็ก .*: 1 คน/)).toBeTruthy();
    expect(screen.getByText(/ผู้อ่านที่จะได้สิทธิ์อ่านแพ็กปลายทางเพิ่ม: 3 คน/)).toBeTruthy();
    expect(screen.getByText("ชื่อช่วงของแพ็กต้นทางไม่ตรงกับหัวบทที่พบ")).toBeTruthy();
  });

  it("lists the order, wallet and gift counts of both packages", () => {
    state.previews.set("10:20", CLEAN);
    mount();
    const rows = Array.from(document.querySelectorAll("table tbody tr")).map((row) =>
      Array.from(row.querySelectorAll("td")).map((cell) => cell.textContent)
    );
    expect(rows).toEqual([
      ["ต้นทาง #10", "2", "1", "1", "4"],
      ["ปลายทาง #20", "2", "0", "0", "2"],
    ]);
    expect(screen.getByText(/รายการในตะกร้าที่อ้างถึงแพ็กต้นทาง: 2 รายการ/)).toBeTruthy();
  });

  it("a refused pair states why and never offers a live confirm", () => {
    state.previews.set("20:10", SWAPPED);
    mount(20, 10);
    expect(screen.getByText("รวมแพ็กนี้ไม่ได้")).toBeTruthy();
    expect(screen.getByText("ชื่อช่วงของแพ็กปลายทางไม่ตรงกับหัวบทที่พบ")).toBeTruthy();
    acknowledge();
    expect(confirmButton().disabled).toBe(true);
    expect(state.executeCalls).toHaveLength(0);
  });

  it("a preview the server could not answer is reported, with a retry", () => {
    state.previewErrors.set("10:20", new Error("SOURCE_MISSING"));
    mount();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("ไม่พบแพ็กต้นทาง");
    expect(screen.queryByRole("button", { name: "ยืนยันรวมแพ็ก" })).toBeNull();
  });

  it("a preview that came back without the packages asked for is a not-found, not an empty merge form", () => {
    state.previews.set("10:20", { ...CLEAN, source: null, target: null, canMerge: false });
    mount();
    expect(screen.getByRole("alert").textContent).toContain("ไม่พบแพ็กตาม ID ที่ระบุ");
    expect(screen.queryByRole("button", { name: "ยืนยันรวมแพ็ก" })).toBeNull();
  });

  it("packages of another novel than the page's are refused before any confirm", () => {
    state.previews.set("10:20", CLEAN);
    mount(10, 20, 8);
    expect(screen.getByRole("alert").textContent).toContain("แพ็กที่ระบุไม่ได้อยู่ในนิยาย #8");
    expect(screen.queryByRole("button", { name: "ยืนยันรวมแพ็ก" })).toBeNull();
    expect(state.executeCalls).toHaveLength(0);
  });

  it("missing, malformed or identical ids ask for correction and send no request", () => {
    mount(null, null);
    expect(screen.getByText(/กรอก ID ตอนของแพ็กต้นทาง/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/ID ตอนของแพ็กต้นทาง/), { target: { value: "10" } });
    expect(screen.getByText(/กรอก ID ตอนของแพ็กปลายทาง/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/ID ตอนของแพ็กปลายทาง/), { target: { value: "x" } });
    expect(screen.getByText(/ID ตอนปลายทางไม่ถูกต้อง/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/ID ตอนของแพ็กปลายทาง/), { target: { value: "10" } });
    expect(screen.getByText(/คนละตอนกัน/)).toBeTruthy();
    expect(state.previewCalls.every((call) => call.enabled === false)).toBe(true);
  });
});

describe("AdminPackageMergeDialog - confirm", () => {
  it("stays closed until there is a reason and the acknowledgement", () => {
    state.previews.set("10:20", CLEAN);
    mount();
    expect(confirmButton().disabled).toBe(true);
    fireEvent.click(acknowledgement());
    expect(confirmButton().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/เหตุผลที่รวม/), { target: { value: "   " } });
    expect(confirmButton().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/เหตุผลที่รวม/), { target: { value: "แพ็กซ้ำ" } });
    expect(acknowledgement().getAttribute("aria-checked")).toBe("true");
    expect(confirmButton().disabled).toBe(false);
  });

  it("sends the previewed fingerprint with the ids and the trimmed reason, then refreshes the lists", async () => {
    state.previews.set("10:20", CLEAN);
    const { onOpenChange, onMerged } = mount();
    acknowledge();
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    expect(state.executeCalls).toEqual([
      { sourceEpisodeId: 10, targetEpisodeId: 20, fingerprint: FINGERPRINT, reason: "แพ็กซ้ำ ชื่อเปลี่ยนแล้ว", confirmation: "MERGE_PACKAGE" },
    ]);
    expect(state.invalidated).toEqual(["admin.episodes.list", "admin.packageMerge.history", "admin.novels.managementPage"]);
    expect(onMerged).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(state.toastSuccess).toHaveBeenCalledTimes(1);
  });

  it("editing an id drops the acknowledgement and the preview that belonged to the old ids", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    state.previews.set("10:20", CLEAN);
    const { rerender, onOpenChange } = mount();
    acknowledge();
    expect(confirmButton().disabled).toBe(false);

    fireEvent.change(screen.getByLabelText(/ID ตอนของแพ็กต้นทาง/), { target: { value: "11" } });
    // The old preview is no longer on screen at all, so its fingerprint cannot be sent.
    expect(screen.queryByText("แพ็กต้นทาง (จะยกเลิก)")).toBeNull();
    expect(screen.queryByRole("button", { name: "ยืนยันรวมแพ็ก" })).toBeNull();

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(state.previewCalls.at(-1)).toEqual({ input: { sourceEpisodeId: 11, targetEpisodeId: 20 }, enabled: true });
    expect(screen.getByText("กำลังตรวจแพ็ก…")).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
    rerender();
    expect(screen.getByText("กำลังตรวจแพ็ก…")).toBeTruthy();

    // The preview of the new pair arrives: the earlier acknowledgement did not carry over.
    state.previews.set("11:20", preview({ ...SOURCE, id: 11 }, TARGET));
    rerender();
    expect(acknowledgement().getAttribute("aria-checked")).toBe("false");
    expect(confirmButton().disabled).toBe(true);
    expect(state.executeCalls).toHaveLength(0);
  });

  it("swapping the roles asks about the other direction and shows its verdict", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    state.previews.set("10:20", CLEAN);
    state.previews.set("20:10", SWAPPED);
    const { rerender } = mount();
    acknowledge();
    fireEvent.click(screen.getByRole("button", { name: "สลับต้นทางและปลายทาง" }));
    expect((screen.getByLabelText(/ID ตอนของแพ็กต้นทาง/) as HTMLInputElement).value).toBe("20");
    expect((screen.getByLabelText(/ID ตอนของแพ็กปลายทาง/) as HTMLInputElement).value).toBe("10");
    expect(screen.queryByRole("button", { name: "ยืนยันรวมแพ็ก" })).toBeNull();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(state.previewCalls.at(-1)).toEqual({ input: { sourceEpisodeId: 20, targetEpisodeId: 10 }, enabled: true });
    rerender();
    expect(screen.getByText("รวมแพ็กนี้ไม่ได้")).toBeTruthy();
    expect(acknowledgement().getAttribute("aria-checked")).toBe("false");
    expect(confirmButton().disabled).toBe(true);
    expect(state.executeCalls).toHaveLength(0);
  });

  it("a stale fingerprint rejected by the server is explained and the preview is fetched again", async () => {
    state.previews.set("10:20", CLEAN);
    state.executeRespond = async () => {
      throw new Error("PREVIEW_STALE");
    };
    const { onOpenChange, onMerged } = mount();
    acknowledge();
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    expect(state.toastError).toHaveBeenCalledWith("ข้อมูลของแพ็ก ผู้อ่าน หรือคำสั่งซื้อเปลี่ยนไปหลังตรวจตัวอย่าง กรุณาตรวจใหม่ก่อนยืนยัน");
    expect(state.refetch).toHaveBeenCalled();
    expect(acknowledgement().getAttribute("aria-checked")).toBe("false");
    expect(confirmButton().disabled).toBe(true);
    expect(onMerged).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("a merge that was already done by a concurrent request reports that nothing changed", async () => {
    state.previews.set("10:20", CLEAN);
    state.executeRespond = async () => ({ record: { id: 1001 }, alreadyMerged: true });
    mount();
    acknowledge();
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    expect(String(state.toastSuccess.mock.calls[0][0])).toMatch(/ถูกรวมไว้แล้ว ไม่มีการเปลี่ยนแปลงเพิ่ม/);
  });

  it("the acknowledgement belongs to one preview: a refreshed preview with another fingerprint needs it again", () => {
    state.previews.set("10:20", CLEAN);
    const { rerender } = mount();
    acknowledge();
    expect(confirmButton().disabled).toBe(false);

    // Same pair, but something changed since (a buyer, an order, the content): the server signs a new preview.
    state.previews.set("10:20", { ...CLEAN, fingerprint: "b".repeat(64) });
    rerender();
    expect(acknowledgement().getAttribute("aria-checked")).toBe("false");
    expect(confirmButton().disabled).toBe(true);

    fireEvent.click(acknowledgement());
    expect(confirmButton().disabled).toBe(false);
  });
});

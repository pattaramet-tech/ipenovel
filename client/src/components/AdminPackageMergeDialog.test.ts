// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

/**
 * IPE-PACK-MERGE-02 - the admin merge dialog's contract. The two packages are
 * an unordered pair, previewed in both directions; which one is kept is an
 * explicit click on its card, never the order the rows were ticked in; the
 * confirm sends the direction chosen and that preview's fingerprint, and is
 * reachable only with a reason, the acknowledgement and every affirmation the
 * chapter coverage calls for. Any change of pair, direction or preview voids
 * all of it. The server re-checks everything under lock (see
 * packageMergeService.test.ts) - this is the client half of that handshake.
 */

const state = vi.hoisted(() => {
  /** A preview belongs to ONE direction of ONE pair; nothing is ever shown across them. */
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
        // IPE-PACK-MERGE-03: a removed package leaves the reader's shelf and
        // receipts too; the two reader-side keys this tree holds are refreshed.
        reader: { myLibrary: { invalidate: invalidate("reader.myLibrary") } },
        orders: { detail: { invalidate: invalidate("orders.detail") } },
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
const OTHER_FINGERPRINT = "b".repeat(64);

/** The old duplicate: mislabelled, published under the legacy price, but holding the same fifty chapters. */
const OLD = { id: 10, novelId: 7, episodeNumber: "9451 - 9500", title: "9451 - 9500", price: "9999.00", isFree: false, isPublished: true, contentLength: 2400 };
const NEW = { id: 20, novelId: 7, episodeNumber: "451 - 500", title: "ชุด 451 - 500", price: "30.00", isFree: false, isPublished: true, contentLength: 2380 };
/** Two ordinary packages that nothing tells apart. */
const PLAIN_A = { ...NEW, id: 30, title: "A" };
const PLAIN_B = { ...NEW, id: 40, title: "B" };

type Pack = typeof OLD;
type Owners = { orders: number; wallet: number; gifts: number; totalOwners: number };
const OWNERS: Record<number, Owners> = {
  10: { orders: 2, wallet: 1, gifts: 1, totalOwners: 4 },
  20: { orders: 2, wallet: 0, gifts: 0, totalOwners: 2 },
};
const NO_OWNERS: Owners = { orders: 0, wallet: 0, gifts: 0, totalOwners: 0 };

const NUMBERS = Array.from({ length: 50 }, (_, index) => String(451 + index));

const identicalMatches = () => NUMBERS.map((number) => ({ source: number, target: number, bodyEqual: true }));

function coverage(overrides: Record<string, unknown> = {}) {
  return {
    mode: "same",
    requiresExpansionConfirmation: false,
    requiresContentConfirmation: false,
    matches: identicalMatches(),
    missing: [],
    extra: [],
    ...overrides,
  };
}

/** The preview of keeping `target` and retiring `source`. */
function pair(source: Pack, target: Pack, overrides: Record<string, unknown> = {}) {
  const sourceOwners = OWNERS[source.id] ?? NO_OWNERS;
  const targetOwners = OWNERS[target.id] ?? NO_OWNERS;
  const overlap = sourceOwners.totalOwners > 0 && targetOwners.totalOwners > 0 ? 1 : 0;
  return {
    fingerprint: FINGERPRINT,
    canMerge: true,
    confirmation: "MERGE_PACKAGE",
    blockers: [],
    warnings: [],
    source,
    target,
    comparison: {
      sourceHeadings: NUMBERS,
      targetHeadings: NUMBERS,
      headingCount: { source: 50, target: 50 },
      headingSetsIdentical: true,
      headingOrderIdentical: true,
      missingInTarget: [],
      extraInTarget: [],
      contentIdentical: false,
      contentIdenticalIgnoringWhitespace: true,
      contentLength: { source: source.contentLength, target: target.contentLength },
      sourceLabelMatchesHeadings: source.id !== OLD.id,
      targetLabelMatchesHeadings: target.id !== OLD.id,
    },
    coverage: coverage(),
    ownership: { source: sourceOwners, target: targetOwners, overlap, newRights: sourceOwners.totalOwners - overlap },
    mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
    commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
    merges: { sourceActive: false, targetActive: false },
    ...overrides,
  };
}

/** Keeping the new package: the one direction that runs. */
const KEEP_NEW = pair(OLD, NEW, {
  warnings: [{ code: "SOURCE_LABEL_MISMATCH", message: "เลขตอนของแพ็กต้นทางไม่ตรงกับหัวบทจริง - ใช้หัวบทจริงในการเทียบ" }],
  commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 2 },
});
/** The same pair the other way round: the mislabelled pack cannot be the one kept. */
const KEEP_OLD_BLOCKED = pair(NEW, OLD, {
  fingerprint: OTHER_FINGERPRINT,
  canMerge: false,
  blockers: [{ code: "TARGET_LABEL_MISMATCH", message: "เลขตอนของแพ็กปลายทางไม่ตรงกับหัวบทจริงในเนื้อหา - แพ็กที่จะเหลือไว้ต้องมีเลขตอนถูกต้องก่อน" }],
});
const LABEL_BLOCKER_TEXT = "เลขตอนของแพ็กปลายทางไม่ตรงกับหัวบทจริงในเนื้อหา - แพ็กที่จะเหลือไว้ต้องมีเลขตอนถูกต้องก่อน";

function mount(initialSourceId: number | null = 10, initialTargetId: number | null = 20, novelId: number | undefined = 7) {
  const onOpenChange = vi.fn();
  const onMerged = vi.fn();
  const props = { open: true, onOpenChange, novelId, initialSourceId, initialTargetId, onMerged };
  const view = render(React.createElement(AdminPackageMergeDialog, props));
  const rerender = () => view.rerender(React.createElement(AdminPackageMergeDialog, { ...props }));
  return { onOpenChange, onMerged, rerender };
}

const card = (id: number) => screen.getByRole("article", { name: `แพ็ก #${id}` });
const chooseButton = (id: number) => screen.getByRole("button", { name: `เลือกแพ็ก #${id} เป็นแพ็กหลัก` }) as HTMLButtonElement;
const confirmButton = () => screen.getByRole("button", { name: "ยืนยันรวมแพ็ก" }) as HTMLButtonElement;
const acknowledgement = () => screen.getByRole("checkbox", { name: "ยืนยันว่าเข้าใจผลของการรวมแพ็ก" });
const expansionBox = () => screen.queryByRole("checkbox", { name: "ยืนยันว่าผู้อ่านจะได้สิทธิ์อ่านบทเพิ่ม" });
const contentBox = () => screen.queryByRole("checkbox", { name: "ยืนยันว่าทราบว่าเนื้อหาบทถูกแก้ไข" });
const swapButton = () => screen.getByRole("button", { name: "สลับต้นทางและปลายทาง" });
/** The chapter comparison section of the direction chosen. */
const comparisonSection = () => screen.getByRole("heading", { name: /การเทียบบท/ }).closest("section") as HTMLElement;
const ownershipSection = () => screen.getByText(/สิทธิ์ของผู้อ่าน \(นับจากสิทธิ์จริง/).closest("div") as HTMLElement;
const rowsOf = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("tbody tr")).map((row) => Array.from(row.querySelectorAll("td")).map((cell) => cell.textContent));

function fillReason(text = "  แพ็กซ้ำ ชื่อเปลี่ยนแล้ว  ") {
  fireEvent.change(screen.getByLabelText(/เหตุผลที่รวม/), { target: { value: text } });
}
/** Choose the package to keep, give a reason and tick the acknowledgement. */
function readyToConfirm(id: number) {
  fireEvent.click(chooseButton(id));
  fillReason();
  fireEvent.click(acknowledgement());
}

const SENT = { reason: "แพ็กซ้ำ ชื่อเปลี่ยนแล้ว", confirmation: "MERGE_PACKAGE" };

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

describe("AdminPackageMergeDialog - the pair and its two directions", () => {
  beforeEach(() => {
    state.previews.set("10:20", KEEP_NEW);
    state.previews.set("20:10", KEEP_OLD_BLOCKED);
  });

  it("opens on the two given ids and previews the pair in both directions", () => {
    mount();
    expect(state.previewCalls.slice(0, 2)).toEqual([
      { input: { sourceEpisodeId: 10, targetEpisodeId: 20 }, enabled: true },
      { input: { sourceEpisodeId: 20, targetEpisodeId: 10 }, enabled: true },
    ]);
    expect(card(10)).toBeTruthy();
    expect(card(20)).toBeTruthy();
  });

  it("each card states its package: id, price, title, the label against the real chapters, and who holds it", () => {
    mount();
    const old = within(card(10));
    expect(old.getByText("9451 - 9500", { selector: "dd:not(.break-words)" })).toBeTruthy();
    expect(old.getByText("฿9999.00")).toBeTruthy();
    expect(old.getByText(/ราคาแพ็กเก่า/)).toBeTruthy();
    expect(old.getByText("9451 - 9500", { selector: "dd.break-words" })).toBeTruthy();
    expect(old.getByText("บทที่ 451–500 (50 บท)")).toBeTruthy();
    expect(old.getByText(/ไม่ตรงกับป้าย/)).toBeTruthy();
    expect(old.getByText("เผยแพร่แล้ว")).toBeTruthy();
    expect(old.getByText(/^4 คน \(คำสั่งซื้อ 2 · กระเป๋าเงิน 1 · ของขวัญ 1\)$/)).toBeTruthy();

    const fresh = within(card(20));
    expect(fresh.getByText("451 - 500", { selector: "dd:not(.break-words)" })).toBeTruthy();
    expect(fresh.getByText("฿30.00")).toBeTruthy();
    expect(fresh.queryByText(/ราคาแพ็กเก่า/)).toBeNull();
    expect(fresh.getByText("ชุด 451 - 500")).toBeTruthy();
    expect(fresh.getByText("บทที่ 451–500 (50 บท)")).toBeTruthy();
    expect(fresh.getByText(/ตรงกับป้าย/)).toBeTruthy();
    expect(fresh.getByText(/^2 คน \(คำสั่งซื้อ 2 · กระเป๋าเงิน 0 · ของขวัญ 0\)$/)).toBeTruthy();
  });

  it("the direction that runs is highlighted as the one to keep, with the reason - and nothing is chosen yet", () => {
    mount();
    expect(within(card(20)).getByText(/แนะนำให้เลือกเป็นแพ็กหลัก: เป็นทิศทางเดียวที่รวมได้ \(แพ็ก #10 เป็นแพ็กหลักไม่ได้\)/)).toBeTruthy();
    expect(within(card(10)).queryByText(/แนะนำ/)).toBeNull();
    expect(screen.getByText(/ยังไม่ได้เลือกแพ็กหลัก/)).toBeTruthy();
    expect(chooseButton(10).getAttribute("aria-pressed")).toBe("false");
    expect(chooseButton(20).getAttribute("aria-pressed")).toBe("false");
    // No choice, no direction: nothing to confirm and nothing to swap.
    expect(screen.queryByRole("button", { name: "ยืนยันรวมแพ็ก" })).toBeNull();
    expect(screen.queryByRole("button", { name: "สลับต้นทางและปลายทาง" })).toBeNull();
    expect(state.executeCalls).toHaveLength(0);
  });

  it("the old duplicate's price recommends the other package when both directions run", () => {
    state.previews.set("20:10", { ...pair(NEW, OLD), fingerprint: OTHER_FINGERPRINT });
    mount();
    expect(within(card(20)).getByText(/แนะนำให้เลือกเป็นแพ็กหลัก: แพ็ก #10 ราคา ฿9999\.00 อาจเป็นราคาแพ็กเก่า/)).toBeTruthy();
    expect(within(card(10)).getByText("เลือกเป็นแพ็กหลักได้")).toBeTruthy();
    expect(chooseButton(20).getAttribute("aria-pressed")).toBe("false");
  });

  it("when nothing tells two valid directions apart, neither is highlighted", () => {
    state.previews.set("30:40", pair(PLAIN_A, PLAIN_B));
    state.previews.set("40:30", { ...pair(PLAIN_B, PLAIN_A), fingerprint: OTHER_FINGERPRINT });
    mount(30, 40);
    expect(screen.queryByText(/แนะนำ/)).toBeNull();
    expect(within(card(30)).getByText("เลือกเป็นแพ็กหลักได้")).toBeTruthy();
    expect(within(card(40)).getByText("เลือกเป็นแพ็กหลักได้")).toBeTruthy();
  });

  it("the order the rows were ticked in decides nothing: opened the other way round, the same package is the one to keep", () => {
    mount(20, 10);
    expect(state.previewCalls[0].input).toEqual({ sourceEpisodeId: 20, targetEpisodeId: 10 });
    expect(within(card(20)).getByText(/แนะนำให้เลือกเป็นแพ็กหลัก/)).toBeTruthy();
    expect(within(card(10)).getByText("เลือกเป็นแพ็กหลักไม่ได้")).toBeTruthy();
    expect(chooseButton(10).getAttribute("aria-pressed")).toBe("false");
    expect(chooseButton(20).getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("button", { name: "ยืนยันรวมแพ็ก" })).toBeNull();
  });

  it("a direction that cannot run says why on its card, and that the other package can be kept", () => {
    mount();
    const old = within(card(10));
    expect(old.getByText("เลือกเป็นแพ็กหลักไม่ได้")).toBeTruthy();
    expect(old.getByText(LABEL_BLOCKER_TEXT)).toBeTruthy();
    expect(old.getByText("อีกแพ็ก #20 เลือกเป็นแพ็กหลักได้")).toBeTruthy();
  });

  it("a preview the server could not answer is reported, with a retry", () => {
    state.previewErrors.set("10:20", new Error("SOURCE_MISSING"));
    mount();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("ไม่พบแพ็กต้นทาง");
    expect(screen.getByRole("button", { name: "ลองใหม่" })).toBeTruthy();
    expect(screen.queryByRole("article")).toBeNull();
    expect(screen.queryByRole("button", { name: "ยืนยันรวมแพ็ก" })).toBeNull();
  });

  it("a preview that came back without the packages asked for is a not-found, not an empty merge form", () => {
    const empty = { ...KEEP_NEW, source: null, target: null, canMerge: false, blockers: [{ code: "SOURCE_MISSING", message: "ไม่พบแพ็กต้นทาง (sourceEpisodeId)" }] };
    state.previews.set("10:20", empty);
    state.previews.set("20:10", empty);
    mount();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("ไม่พบแพ็กตาม ID ที่ระบุ");
    expect(alert.textContent).toContain("ไม่พบแพ็กต้นทาง (sourceEpisodeId)");
    expect(screen.queryByRole("button", { name: "ยืนยันรวมแพ็ก" })).toBeNull();
  });

  it("packages of another novel than the page's are refused before any choice", () => {
    mount(10, 20, 8);
    expect(screen.getByRole("alert").textContent).toContain("แพ็กที่ระบุไม่ได้อยู่ในนิยาย #8");
    expect(screen.queryByRole("button", { name: /เป็นแพ็กหลัก$/ })).toBeNull();
    expect(state.executeCalls).toHaveLength(0);
  });

  it("missing, malformed or identical ids ask for correction and send no request", () => {
    mount(null, null);
    expect(screen.getByText(/กรอก ID ตอนของแพ็กแรก/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/ID ตอนของแพ็กแรก/), { target: { value: "10" } });
    expect(screen.getByText(/กรอก ID ตอนของแพ็กที่สอง/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/ID ตอนของแพ็กที่สอง/), { target: { value: "x" } });
    expect(screen.getByText(/ID ตอนของแพ็กที่สองไม่ถูกต้อง/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/ID ตอนของแพ็กที่สอง/), { target: { value: "10" } });
    expect(screen.getByText(/คนละแพ็กกัน/)).toBeTruthy();
    expect(state.previewCalls.every((call) => call.enabled === false)).toBe(true);
  });
});

describe("AdminPackageMergeDialog - choosing the package to keep", () => {
  beforeEach(() => {
    state.previews.set("10:20", KEEP_NEW);
    state.previews.set("20:10", KEEP_OLD_BLOCKED);
  });

  it("is an explicit click that fixes the direction: the chosen package is kept, the other is retired", () => {
    mount();
    fireEvent.click(chooseButton(20));
    expect(chooseButton(20).getAttribute("aria-pressed")).toBe("true");
    expect(chooseButton(10).getAttribute("aria-pressed")).toBe("false");
    expect(within(card(20)).getByText("แพ็กหลัก (จะเก็บไว้)")).toBeTruthy();
    expect(within(card(10)).getByText("แพ็กต้นทาง (จะยกเลิก)")).toBeTruthy();
    expect(screen.getByText("เลือกแล้ว: เก็บแพ็ก #20 เป็นแพ็กหลัก และปลดแพ็ก #10 ออกจากการขาย")).toBeTruthy();
    expect(screen.getByText("การเทียบบท: ต้นทาง #10 → แพ็กหลัก #20")).toBeTruthy();
  });

  it("shows the comparison of that direction and who gains what", () => {
    mount();
    fireEvent.click(chooseButton(20));
    expect(screen.getByText(/หัวบทในแพ็กต้นทาง: บทที่ 451–500 \(50 บท\)/)).toBeTruthy();
    expect(screen.getByText("หัวบทตรงกันทุกบท")).toBeTruthy();
    expect(screen.getByText(/เนื้อหาเหมือนกัน ยกเว้นช่องว่าง/)).toBeTruthy();
    expect(screen.getByText(/ชื่อช่วงต้นทางไม่ตรงกับหัวบทที่พบ · ชื่อช่วงปลายทางตรงกับหัวบทที่พบ/)).toBeTruthy();
    expect(screen.getByText(/ผู้อ่านที่ถือสิทธิ์ทั้งสองแพ็ก .*: 1 คน/)).toBeTruthy();
    expect(screen.getByText("ผู้อ่านที่จะได้สิทธิ์อ่านแพ็กปลายทางเพิ่ม: 3 คน")).toBeTruthy();
    expect(screen.getByText(/รายการในตะกร้าที่อ้างถึงแพ็กต้นทาง: 2 รายการ/)).toBeTruthy();
    expect(screen.getByText("เลขตอนของแพ็กต้นทางไม่ตรงกับหัวบทจริง - ใช้หัวบทจริงในการเทียบ")).toBeTruthy();
    expect(screen.getByText("ตรวจแล้ว: รวมได้")).toBeTruthy();
  });

  it("lists the order, wallet and gift counts of both packages as that direction sees them", () => {
    mount();
    fireEvent.click(chooseButton(20));
    expect(rowsOf(ownershipSection())).toEqual([
      ["ต้นทาง #10", "2", "1", "1", "4"],
      ["ปลายทาง #20", "2", "0", "0", "2"],
    ]);
  });

  it("the other choice is the other direction: the same two packages with the roles reversed", () => {
    mount();
    fireEvent.click(chooseButton(10));
    expect(within(card(10)).getByText("แพ็กหลัก (จะเก็บไว้)")).toBeTruthy();
    expect(within(card(20)).getByText("แพ็กต้นทาง (จะยกเลิก)")).toBeTruthy();
    expect(screen.getByText("การเทียบบท: ต้นทาง #20 → แพ็กหลัก #10")).toBeTruthy();
    expect(rowsOf(ownershipSection())).toEqual([
      ["ต้นทาง #20", "2", "0", "0", "2"],
      ["ปลายทาง #10", "2", "1", "1", "4"],
    ]);
  });

  it("a direction that cannot run states every reason with a suggestion, and never offers a live confirm", () => {
    mount();
    fireEvent.click(chooseButton(10));
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("รวมแพ็กนี้ไม่ได้");
    expect(alert.textContent).toContain(LABEL_BLOCKER_TEXT);
    expect(alert.textContent).toContain("แนะนำ: แก้เลขตอนของแพ็กนี้ให้ตรงกับหัวบทจริงก่อน หรือเลือกอีกแพ็กเป็นแพ็กหลัก");
    expect(screen.getByText("ตรวจแล้ว: ยังรวมไม่ได้")).toBeTruthy();
    fillReason();
    fireEvent.click(acknowledgement());
    expect(confirmButton().disabled).toBe(true);
    expect(state.executeCalls).toHaveLength(0);
  });

  it("says what is still missing before the confirm opens", () => {
    mount();
    fireEvent.click(chooseButton(20));
    const checklist = screen.getByText("ก่อนยืนยันยังต้อง:").closest("div") as HTMLElement;
    expect(checklist.textContent).toContain("ยังไม่ได้กรอกเหตุผล");
    expect(checklist.textContent).toContain("ยังไม่ได้ติ๊กยืนยันว่าเข้าใจผลของการรวม");
    fillReason();
    fireEvent.click(acknowledgement());
    expect(screen.queryByText("ก่อนยืนยันยังต้อง:")).toBeNull();
    expect(confirmButton().disabled).toBe(false);
  });

  it("swapping turns the direction around, and nothing affirmed for the old one carries over", () => {
    mount();
    readyToConfirm(20);
    expect(confirmButton().disabled).toBe(false);
    fireEvent.click(swapButton());
    expect(chooseButton(10).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("การเทียบบท: ต้นทาง #20 → แพ็กหลัก #10")).toBeTruthy();
    expect(acknowledgement().getAttribute("aria-checked")).toBe("false");
    expect(confirmButton().disabled).toBe(true);
    // And back again: the first acknowledgement is long gone too.
    fireEvent.click(swapButton());
    expect(screen.getByText("การเทียบบท: ต้นทาง #10 → แพ็กหลัก #20")).toBeTruthy();
    expect(acknowledgement().getAttribute("aria-checked")).toBe("false");
    expect(confirmButton().disabled).toBe(true);
    expect(state.executeCalls).toHaveLength(0);
  });

  it("editing an id drops the choice, the affirmations and the pair that belonged to the old ids", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { rerender } = mount();
    readyToConfirm(20);
    expect(confirmButton().disabled).toBe(false);

    fireEvent.change(screen.getByLabelText(/ID ตอนของแพ็กแรก/), { target: { value: "11" } });
    // The old pair is no longer on screen at all, so nothing of it can be sent.
    expect(screen.queryByRole("article")).toBeNull();
    expect(screen.queryByRole("button", { name: "ยืนยันรวมแพ็ก" })).toBeNull();
    expect(screen.getByText("กำลังตรวจแพ็ก…")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(state.previewCalls.slice(-2)).toEqual([
      { input: { sourceEpisodeId: 11, targetEpisodeId: 20 }, enabled: true },
      { input: { sourceEpisodeId: 20, targetEpisodeId: 11 }, enabled: true },
    ]);
    // The preview of the new pair arrives: neither package is chosen any more.
    const OTHER = { ...OLD, id: 11 };
    state.previews.set("11:20", pair(OTHER, NEW));
    state.previews.set("20:11", { ...pair(NEW, OTHER), fingerprint: OTHER_FINGERPRINT });
    rerender();
    expect(chooseButton(11).getAttribute("aria-pressed")).toBe("false");
    expect(chooseButton(20).getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("button", { name: "ยืนยันรวมแพ็ก" })).toBeNull();
    expect(state.executeCalls).toHaveLength(0);
  });
});

describe("AdminPackageMergeDialog - confirm", () => {
  beforeEach(() => {
    state.previews.set("10:20", KEEP_NEW);
    state.previews.set("20:10", KEEP_OLD_BLOCKED);
  });

  it("sends the direction chosen, that preview's fingerprint, the trimmed reason, and no affirmation the coverage did not call for", async () => {
    const { onOpenChange, onMerged } = mount();
    readyToConfirm(20);
    expect(expansionBox()).toBeNull();
    expect(contentBox()).toBeNull();
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    expect(state.executeCalls).toStrictEqual([
      { sourceEpisodeId: 10, targetEpisodeId: 20, fingerprint: FINGERPRINT, ...SENT },
    ]);
    // IPE-PACK-MERGE-03: the three admin lists first, then the reader-side lists the tree holds.
    expect(state.invalidated).toEqual([
      "admin.episodes.list",
      "admin.packageMerge.history",
      "admin.novels.managementPage",
      "reader.myLibrary",
      "orders.detail",
    ]);
    expect(onMerged).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(state.toastSuccess).toHaveBeenCalledTimes(1);
    expect(String(state.toastSuccess.mock.calls[0][0])).toMatch(/แพ็ก #10 ถูกลบออกจากรายการตอน \(เก็บสำเนาไว้กู้คืนได้\) ผู้อ่านยังอ่านแพ็ก #20 ได้ตามสิทธิ์เดิม/);
  });

  // IPE-PACK-MERGE-03: the source is REMOVED, and the dialog says so before
  // the acknowledgement can be ticked - never that it is merely hidden.
  it("states that the source row is removed outright and every column is kept for recovery, before anything can be confirmed", () => {
    mount();
    fireEvent.click(chooseButton(20));
    const consequences = screen.getByRole("list", { name: "ผลของการรวมแพ็ก" }).textContent ?? "";
    expect(consequences).toMatch(/แพ็กต้นทาง #10 “9451 - 9500” จะถูกลบออกจากรายการตอนทั้งแถว \(ไม่เหลือเป็น Draft\)/);
    expect(consequences).toMatch(/เก็บสำเนาทุกช่องของแถวไว้เพื่อกู้คืน/);
    expect(consequences).toMatch(/ผู้อ่านที่ถือสิทธิ์แพ็กต้นทาง 3 คน จะได้สิทธิ์อ่านแพ็กหลัก #20/);
    expect(consequences).toMatch(/ใบเสร็จและประวัติการสั่งซื้อเดิมยังแสดงชื่อ เลขตอน และยอดเงินของแพ็กต้นทาง/);
    expect(consequences).not.toMatch(/ไม่ถูกลบ/);
    expect(consequences).not.toMatch(/ปลดออกจากการขาย/);
    // The acknowledgement itself names the removal.
    expect(screen.getByText(/แพ็กต้นทางจะถูกลบออกจากรายการตอน และผู้อ่านที่ถือสิทธิ์แพ็กต้นทางจะได้สิทธิ์อ่านแพ็กหลักแทน/)).toBeTruthy();
    // The dialog's own introduction says the same.
    expect(screen.getByText(/อีกแพ็กจะถูกลบออกจากรายการตอนทั้งแถว \(ไม่เหลือเป็น Draft\)/, { selector: "p" })).toBeTruthy();
  });

  it("names the mappings that go with the row and whether Writer Studio still holds the package", () => {
    state.previews.set("10:20", { ...KEEP_NEW, archive: { mappingsRemoved: 3, stageRows: 0, publishRunRows: 0 } });
    mount();
    fireEvent.click(chooseButton(20));
    expect(screen.getByText(/การผูกบทเข้าแพ็กของต้นทางที่จะลบไปด้วย: 3 แถว/)).toBeTruthy();
    expect(screen.getByText(/การผูกบทเข้าแพ็กของต้นทาง 3 แถวถูกลบไปด้วย \(บันทึกไว้และคืนกลับเมื่อยกเลิก\)/)).toBeTruthy();
    expect(screen.getByText(/Writer Studio ไม่ได้อ้างถึงแพ็กต้นทาง/)).toBeTruthy();
    cleanup();

    state.previews.set("10:20", { ...KEEP_NEW, archive: { mappingsRemoved: 0, stageRows: 1, publishRunRows: 2 } });
    mount();
    fireEvent.click(chooseButton(20));
    expect(screen.getByText(/รายการเวทีบรรณาธิการ 1 · รายการในรอบเผยแพร่ 2/)).toBeTruthy();
  });

  it("choosing the first package sends the ids the other way round, with that direction's fingerprint", async () => {
    state.previews.set("20:10", pair(NEW, OLD, { fingerprint: OTHER_FINGERPRINT }));
    mount();
    readyToConfirm(10);
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    expect(state.executeCalls).toStrictEqual([
      { sourceEpisodeId: 20, targetEpisodeId: 10, fingerprint: OTHER_FINGERPRINT, ...SENT },
    ]);
  });

  it("edited prose under the same chapter number is shown, and needs its own affirmation", async () => {
    const matches = [...identicalMatches().slice(0, 49), { source: "500", target: "500", bodyEqual: false }];
    state.previews.set("10:20", { ...KEEP_NEW, coverage: coverage({ matches, requiresContentConfirmation: true }) });
    mount();
    fireEvent.click(chooseButton(20));
    expect(within(comparisonSection()).getByText("เนื้อหาบทถูกแก้ไข: 1 บท")).toBeTruthy();
    expect(within(comparisonSection()).getByText("ตรงกันทั้งเลขบทและเนื้อหา: 49 บท")).toBeTruthy();
    expect(rowsOf(comparisonSection())).toEqual([["บทที่ 500", "บทที่ 500", "เลขบทเดียวกัน แต่เนื้อหาบทถูกแก้ไข"]]);
    expect(screen.getByText("ผู้อ่านเหล่านี้จะอ่านเนื้อหาที่แก้ไขแล้วของ 1 บท แทนเนื้อหาเดิม")).toBeTruthy();
    expect(within(card(20)).getByText("ต้องยืนยันเพิ่มก่อนรวม: เนื้อหาบทถูกแก้ไข")).toBeTruthy();
    expect(expansionBox()).toBeNull();

    fillReason();
    fireEvent.click(acknowledgement());
    expect(confirmButton().disabled).toBe(true);
    fireEvent.click(contentBox() as HTMLElement);
    expect(confirmButton().disabled).toBe(false);
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    expect(state.executeCalls).toStrictEqual([
      { sourceEpisodeId: 10, targetEpisodeId: 20, fingerprint: FINGERPRINT, ...SENT, confirmContentChange: true },
    ]);
  });

  it("extra chapters in the kept package are listed, and the rights they add need their own affirmation", async () => {
    state.previews.set("10:20", {
      ...KEEP_NEW,
      coverage: coverage({ mode: "expanded", extra: ["501", "502"], requiresExpansionConfirmation: true }),
    });
    mount();
    fireEvent.click(chooseButton(20));
    expect(within(comparisonSection()).getByText("มีบทครบทุกบทของต้นทาง และแพ็กหลักมีบทเพิ่ม")).toBeTruthy();
    expect(within(comparisonSection()).getByText("บทเพิ่มในแพ็กหลัก (ผู้อ่านที่ถือสิทธิ์ต้นทางจะได้อ่านเพิ่ม): 501, 502")).toBeTruthy();
    expect(screen.getByText("แพ็กหลักมีบทเพิ่ม 2 บท ผู้อ่านเหล่านี้จะได้สิทธิ์อ่านบทเพิ่มด้วย")).toBeTruthy();
    expect(screen.getByText("ผู้อ่านเหล่านี้จะได้อ่านบทเพิ่ม 2 บท ที่ต้นทางไม่มี")).toBeTruthy();
    expect(contentBox()).toBeNull();

    fillReason();
    fireEvent.click(acknowledgement());
    expect(confirmButton().disabled).toBe(true);
    fireEvent.click(expansionBox() as HTMLElement);
    expect(confirmButton().disabled).toBe(false);
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    expect(state.executeCalls).toStrictEqual([
      { sourceEpisodeId: 10, targetEpisodeId: 20, fingerprint: FINGERPRINT, ...SENT, confirmExpansion: true },
    ]);
  });

  it("a long list of extra chapters is summarized, with the complete list one click away", () => {
    const extra = Array.from({ length: 25 }, (_, index) => String(501 + index));
    state.previews.set("10:20", { ...KEEP_NEW, coverage: coverage({ mode: "expanded", extra, requiresExpansionConfirmation: true }) });
    mount();
    fireEvent.click(chooseButton(20));
    const summary = within(comparisonSection()).getByText("501, 502, 503, 504, 505, 506, 507, 508, 509, 510, 511, 512, 513, 514, 515, 516, 517, 518, 519, 520 และอีก 5 บท");
    const details = summary.closest("details") as HTMLDetailsElement;
    expect(details.textContent).toContain(extra.join(", "));
    expect(screen.getByText(/บทที่ 501, 502, 503, 504, 505, 506, 507, 508, 509, 510, 511, 512, 513, 514, 515, 516, 517, 518, 519, 520 และอีก 5 บท\) ผู้อ่านที่ถือสิทธิ์แพ็กต้นทางจะได้อ่านบทเหล่านี้เพิ่ม/)).toBeTruthy();
  });

  it("a missing chapter is a dead end: no affirmation is even offered for it, and the confirm stays closed", async () => {
    state.previews.set("10:20", {
      ...KEEP_NEW,
      coverage: coverage({ matches: identicalMatches().slice(0, 49), missing: ["500"], requiresContentConfirmation: true }),
    });
    mount();
    fireEvent.click(chooseButton(20));
    expect(screen.getByRole("alert").textContent).toContain("แพ็กหลักไม่มี 1 บทที่มีในแพ็กต้นทาง (บทที่ 500)");
    expect(within(comparisonSection()).getByText("บทขาด: 1 บท")).toBeTruthy();
    expect(within(comparisonSection()).getByText("บทที่มีในต้นทางแต่ไม่มีในแพ็กหลัก (ผู้อ่านจะสูญเสียบทเหล่านี้): 500")).toBeTruthy();
    expect(screen.getByText("ตรวจแล้ว: ยังรวมไม่ได้")).toBeTruthy();
    // Edited prose may be affirmed; a chapter readers would lose may not.
    expect(contentBox()).toBeNull();
    expect(expansionBox()).toBeNull();
    fillReason();
    fireEvent.click(acknowledgement());
    expect(confirmButton().disabled).toBe(true);
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    expect(state.executeCalls).toHaveLength(0);
  });

  it("when the server itself refuses the coverage, its precise reason is shown once, with what to do about it", () => {
    const serverReason = "แพ็กปลายทางไม่มีบทที่ 500 ของแพ็กต้นทาง - ไม่พบเนื้อหาของบทเหล่านี้ในปลายทางเลย ผู้ซื้อต้นทางจะสูญเสียบทเหล่านี้ จึงรวมไม่ได้";
    state.previews.set("10:20", {
      ...KEEP_NEW,
      canMerge: false,
      blockers: [{ code: "HEADING_MISMATCH", message: serverReason }],
      coverage: coverage({ mode: "unverified", matches: identicalMatches().slice(0, 49), missing: ["500"] }),
    });
    mount();
    fireEvent.click(chooseButton(20));
    const alert = screen.getByRole("alert");
    expect(alert.textContent?.split(serverReason)).toHaveLength(2);
    expect(alert.textContent).toContain("แนะนำ: แก้ไขแพ็กที่จะเก็บไว้ให้มีครบทุกบทของแพ็กต้นทางตามลำดับ");
    expect(alert.textContent).not.toContain("ตรวจเทียบบทของสองแพ็กไม่ได้");
    expect(contentBox()).toBeNull();
    expect(expansionBox()).toBeNull();
    expect(screen.getByText("ตรวจแล้ว: ยังรวมไม่ได้")).toBeTruthy();
  });

  it("renumbered chapters are listed with their old and new numbers, and need no extra affirmation", () => {
    const renumbered = ["451", "452", "453"].map((number) => ({ source: String(Number(number) + 9000), target: number, bodyEqual: true }));
    state.previews.set("10:20", { ...KEEP_NEW, coverage: coverage({ mode: "renumbered", matches: renumbered }) });
    mount();
    fireEvent.click(chooseButton(20));
    expect(within(comparisonSection()).getByText("เลขบทต่างกันแต่เนื้อหาบทเหมือนกันทุกบท")).toBeTruthy();
    expect(within(comparisonSection()).getByText("เลขบทเปลี่ยน: 3 บท")).toBeTruthy();
    expect(rowsOf(comparisonSection())).toEqual([
      ["บทที่ 9451", "บทที่ 451", "เลขบทเปลี่ยน แต่เนื้อหาบทเหมือนเดิม"],
      ["บทที่ 9452", "บทที่ 452", "เลขบทเปลี่ยน แต่เนื้อหาบทเหมือนเดิม"],
      ["บทที่ 9453", "บทที่ 453", "เลขบทเปลี่ยน แต่เนื้อหาบทเหมือนเดิม"],
    ]);
    expect(screen.getByText("เลขบทจะเป็นเลขของแพ็กหลัก เช่น บทที่ 9451 → บทที่ 451")).toBeTruthy();
    expect(expansionBox()).toBeNull();
    expect(contentBox()).toBeNull();
    fillReason();
    fireEvent.click(acknowledgement());
    expect(confirmButton().disabled).toBe(false);
  });

  it("a preview without any chapter coverage is never confirmed", () => {
    state.previews.set("10:20", { ...KEEP_NEW, coverage: null });
    mount();
    readyToConfirm(20);
    expect(screen.getByRole("alert").textContent).toContain("ยังไม่มีผลการตรวจเทียบบทของสองแพ็ก");
    expect(confirmButton().disabled).toBe(true);
  });

  it("the affirmations belong to one preview: a refreshed preview with another fingerprint needs them all again", () => {
    const expandedAndEdited = {
      ...KEEP_NEW,
      coverage: coverage({
        extra: ["501"],
        requiresExpansionConfirmation: true,
        requiresContentConfirmation: true,
      }),
    };
    state.previews.set("10:20", expandedAndEdited);
    const { rerender } = mount();
    fireEvent.click(chooseButton(20));
    fillReason();
    fireEvent.click(acknowledgement());
    fireEvent.click(expansionBox() as HTMLElement);
    fireEvent.click(contentBox() as HTMLElement);
    expect(confirmButton().disabled).toBe(false);

    // Same pair and direction, but something changed since (a buyer, an order, the text): the server signs a new preview.
    state.previews.set("10:20", { ...expandedAndEdited, fingerprint: "c".repeat(64) });
    rerender();
    expect(acknowledgement().getAttribute("aria-checked")).toBe("false");
    expect(expansionBox()!.getAttribute("aria-checked")).toBe("false");
    expect(contentBox()!.getAttribute("aria-checked")).toBe("false");
    expect(confirmButton().disabled).toBe(true);

    fireEvent.click(acknowledgement());
    fireEvent.click(expansionBox() as HTMLElement);
    fireEvent.click(contentBox() as HTMLElement);
    expect(confirmButton().disabled).toBe(false);
  });

  it("a stale fingerprint rejected by the server is explained and the preview is fetched again", async () => {
    state.executeRespond = async () => {
      throw new Error("PREVIEW_STALE");
    };
    const { onOpenChange, onMerged } = mount();
    readyToConfirm(20);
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

  /** Each error, what the screen says, and the coverage a preview carrying that affirmation looks like. */
  const AFFIRMATION_ERRORS: Array<[code: string, text: string, demanded: Record<string, unknown>]> = [
    ["EXPANSION_CONFIRMATION_REQUIRED", "ต้องยืนยันก่อนว่าผู้อ่านจะได้สิทธิ์อ่านบทเพิ่มในแพ็กหลัก กรุณาติ๊กยืนยันแล้วลองใหม่", { extra: ["501"], requiresExpansionConfirmation: true }],
    ["CONTENT_CONFIRMATION_REQUIRED", "ต้องยืนยันก่อนว่าทราบว่าเนื้อหาบทถูกแก้ไข กรุณาติ๊กยืนยันแล้วลองใหม่", { requiresContentConfirmation: true }],
  ];

  it.each(AFFIRMATION_ERRORS)("when the server asks for an affirmation this screen did not offer (%s), the preview is read again and the box appears", async (code, text, demanded) => {
    state.executeRespond = async () => {
      throw new Error(code);
    };
    const { rerender, onOpenChange, onMerged } = mount();
    readyToConfirm(20);
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    expect(state.toastError).toHaveBeenCalledWith(text);
    expect(state.refetch).toHaveBeenCalled();
    expect(onMerged).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    // The same preview stays valid: what was affirmed for it is still affirmed.
    expect(acknowledgement().getAttribute("aria-checked")).toBe("true");

    // The preview comes back asking for the affirmation; a preview that moved needs everything again.
    state.previews.set("10:20", { ...KEEP_NEW, fingerprint: "c".repeat(64), coverage: coverage(demanded) });
    rerender();
    const box = code === "EXPANSION_CONFIRMATION_REQUIRED" ? expansionBox() : contentBox();
    expect(box).not.toBeNull();
    expect(acknowledgement().getAttribute("aria-checked")).toBe("false");
    expect(confirmButton().disabled).toBe(true);
    fireEvent.click(acknowledgement());
    fireEvent.click(box as HTMLElement);
    expect(confirmButton().disabled).toBe(false);
  });

  it("a merge that was already done by a concurrent request reports that nothing changed", async () => {
    state.executeRespond = async () => ({ record: { id: 1001 }, alreadyMerged: true });
    mount();
    readyToConfirm(20);
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    expect(String(state.toastSuccess.mock.calls[0][0])).toMatch(/ถูกรวมไว้แล้ว ไม่มีการเปลี่ยนแปลงเพิ่ม/);
  });
});

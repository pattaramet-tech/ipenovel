// @vitest-environment jsdom
import * as React from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { SportsAutomationPanel } from "./SportsAutomationPanel";
const fake = vi.hoisted(() => ({
  query: vi.fn(),
  current: vi.fn(),
  stopLive: vi.fn(),
  halt: vi.fn(),
  release: vi.fn(),
  poll: vi.fn(),
  schedule: vi.fn(),
  review: vi.fn(),
  trial: vi.fn(),
  activate: vi.fn(),
  toggle: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    admin: {
      sportsAutomation: {
        emergencyStop: { useMutation: () => ({ mutate: fake.halt }) },
        releaseStop: { useMutation: () => ({ mutate: fake.release }) },
        status: { useQuery: fake.query },
        releaseStatus: { useQuery: fake.current },
        stopRelease: { useMutation: () => ({ mutate: fake.stopLive }) },
        poll: { useMutation: () => ({ mutate: fake.poll }) },
        schedule: { useMutation: () => ({ mutate: fake.schedule }) },
        review: { useMutation: () => ({ mutate: fake.review }) },
        trial: { useQuery: fake.trial },
        activate: {
          useMutation: () => ({ mutate: fake.activate, isPending: false }),
        },
        toggleTeam: {
          useMutation: () => ({ mutate: fake.toggle, isPending: false }),
        },
      },
    },
  },
}));
const row = {
  key: "a".repeat(64),
  league: "PL",
  matchId: 780115,
  externalId: 560694,
  status: "FINISHED",
  pair: "Forest – Everton",
  before: "2026-12-19T15:00:00Z",
  after: "2026-12-20T14:00:00Z",
  votes: 0,
  canAccept: true,
};
const state = {
  enabled: false,
  version: 9,
  season: 2026,
  history: [],
  busy: false,
  allowedAt: Date.now() + 900000,
  sample: {
    at: Date.now(),
    errors: [],
    proposals: [row],
    observing: 19,
    held: 2,
    confirmed: 0,
    winners: 0,
    leagues: [
      { code: "PL", fixtures: 380, drafts: 20, unmapped: 0, rounds: [21, 22] },
      { code: "CL", fixtures: 144, drafts: 0, unmapped: 144, rounds: [] },
    ],
  },
};
const board = {
  active: true,
  season: 2026,
  updated: Date.now(),
  version: 9,
  clubs: [{ league: "PL", id: 1, name: "Arsenal", blocked: false }],
  rows: [
    {
      id: 1,
      league: "PL",
      day: 21,
      home: "Arsenal",
      away: "Chelsea",
      kick: "2026-12-20T14:00:00Z",
      status: "settled",
      provider: "FINISHED",
      score: "2 - 0",
      prediction: null,
      result: "home_win",
      reward: "10.00 คะแนน",
      preview: false,
    },
    {
      id: 2,
      league: "PL",
      day: 22,
      home: "Liverpool",
      away: "West Ham",
      kick: "2026-12-27T14:00:00Z",
      status: "closed",
      provider: "TIMED",
      score: null,
      prediction: null,
      result: null,
      reward: null,
      preview: false,
    },
  ],
};
beforeEach(() => {
  vi.stubGlobal("React", React);
  fake.current.mockReturnValue({ data: { state: null, invalid: false } });
  fake.query.mockReturnValue({ data: state });
  fake.trial.mockReturnValue({ data: board, refetch: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const open = () => render(React.createElement(SportsAutomationPanel));
describe("Admin simulation panel", () => {
  it.each(["Shadow", "Live"])(
    "shows %s separately and confirms the correct stop action",
    mode => {
      fake.query.mockReturnValue({ data: null });
      fake.current.mockReturnValue({
        data: {
          state: {
            mode,
            flags: { enabled: true, shadow: mode === "Shadow" },
            last: 0,
            next: null,
            events: [],
            view: {
              at: 0,
              preview: [],
              skipped:
                mode === "Live"
                  ? [
                      {
                        league: "PL",
                        fixtureId: 560694,
                        reason: "binding-conflict",
                      },
                    ]
                  : [],
              review: [],
              summary: [
                {
                  league: "PL",
                  fixtures: 380,
                  open: 2,
                  pending: 1,
                  unmapped: 0,
                },
              ],
            },
          },
        },
      });
      vi.stubGlobal(
        "confirm",
        vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
      );
      open();
      expect(screen.getByRole("heading").textContent).toContain(mode);
      if (mode === "Live")
        expect(
          screen.getByText(/PL · Fixture 560694 .*โปรดตรวจสอบ/)
        ).toBeTruthy();
      else expect(screen.queryByText(/แมตช์ที่ข้าม/)).toBeNull();
      expect(screen.getByText("380")).toBeTruthy();
      expect(screen.getByText("2")).toBeTruthy();
      const stop = screen.getByRole("button", { name: "หยุดฉุกเฉิน" });
      fireEvent.click(stop);
      expect(fake.stopLive).not.toHaveBeenCalled();
      fireEvent.click(stop);
      expect(fake.stopLive).toHaveBeenCalledOnce();
      expect(fake.halt).not.toHaveBeenCalled();
      expect(fake.release).not.toHaveBeenCalled();
    }
  );
  it("keeps stop available when status cannot be confirmed", () => {
    fake.query.mockReturnValue({ isError: true });
    fake.current.mockReturnValue({ isError: true });
    open();
    expect(screen.getByRole("button", { name: "หยุดฉุกเฉิน" })).toBeTruthy();
    expect(screen.getByText(/ยืนยันสถานะระบบไม่ได้/)).toBeTruthy();
  });

  it("can halt during a poll, requires explicit release and blocks actions while halted", () => {
    fake.query.mockReturnValue({ data: { ...state, busy: true } });
    const page = open();
    fireEvent.click(screen.getByRole("button", { name: "หยุดฉุกเฉิน" }));
    expect(fake.halt).toHaveBeenCalledOnce();
    fake.query.mockReturnValue({
      data: { ...state, halted: true, allowedAt: 0, reviewable: false },
    });
    page.rerender(React.createElement(SportsAutomationPanel));
    for (const name of ["ตรวจตอนนี้", "เปิดตรวจอัตโนมัติ"])
      expect(
        (screen.getByRole("button", { name }) as HTMLButtonElement).disabled
      ).toBe(true);
    const button = screen.getByRole("button", { name: "ปลดล็อกการตรวจ" });
    vi.stubGlobal(
      "confirm",
      vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    );
    fireEvent.click(button);
    expect(fake.release).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(fake.release).toHaveBeenCalledWith({ version: 9 });
    expect(fake.schedule).not.toHaveBeenCalled();
  });
  it("shows Thai kickoff comparison and requires a second explicit action", () => {
    open();
    expect(screen.getByText(/เดิม.*22:00/)).toBeTruthy();
    expect(screen.getByText(/เวลา API.*21:00/)).toBeTruthy();
    expect(screen.getByText(/นัด 21, 22/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "ใช้เวลาใหม่ในแบบจำลอง" })
    );
    expect(fake.review).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "ยืนยันในแบบจำลอง" }));
    expect(fake.review).toHaveBeenCalledWith({
      key: row.key,
      version: 9,
      choice: "accept",
    });
    fireEvent.change(screen.getByLabelText("กรองลีก"), {
      target: { value: "CL" },
    });
    expect(screen.queryByText(row.pair)).toBeNull();
  });
  it("never offers to move a voted game and can defer", () => {
    fake.query.mockReturnValue({
      data: {
        ...state,
        sample: {
          ...state.sample,
          proposals: [{ ...row, votes: 2, canAccept: false }],
        },
      },
    });
    open();
    expect(screen.queryByText("ใช้เวลาใหม่ในแบบจำลอง")).toBeNull();
    fireEvent.click(screen.getByText("พักไว้ตรวจ"));
    expect(fake.review).toHaveBeenCalledWith({
      key: row.key,
      version: 9,
      choice: "defer",
    });
  });
  it("distinguishes a settled match from a match with zero votes", () => {
    fake.query.mockReturnValue({
      data: {
        ...state,
        sample: {
          ...state.sample,
          proposals: [
            { ...row, localStatus: "settled", votes: null, canAccept: false },
          ],
        },
      },
    });
    open();
    expect(screen.getByText("ลงผลแล้ว คงประวัติเดิม")).toBeTruthy();
    expect(screen.getByText(/ไม่ได้ดึงโหวตย้อนหลัง/)).toBeTruthy();
    expect(screen.queryByText(/0 โหวต/)).toBeNull();
  });
  it("sends versioned schedule settings and enforces cooldown", () => {
    open();
    fireEvent.click(screen.getByText("เปิดตรวจอัตโนมัติ"));
    expect(fake.schedule).toHaveBeenCalledWith({ version: 9, enabled: true });
    fireEvent.click(screen.getByText("ตรวจตอนนี้"));
    expect(fake.poll).not.toHaveBeenCalled();
  });
  it("never enables writes when unavailable or partial", () => {
    fake.query.mockReturnValue({ data: null });
    const view = open();
    expect(screen.queryByRole("button")).toBeNull();
    fake.query.mockReturnValue({ data: { ...state, failed: true } });
    view.rerender(React.createElement(SportsAutomationPanel));
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByText("พักไว้ตรวจ"));
    expect(fake.review).not.toHaveBeenCalled();
  });
});

it("displays revoked decisions, held fixtures and prevents stale review", () => {
  fake.query.mockReturnValue({
    data: {
      ...state,
      reviewable: false,
      sample: {
        ...state.sample,
        voided: [780115],
        issues: [{ externalId: 88, reason: "confirmed-drift" }],
      },
    },
  });
  open();
  expect(screen.getByText(/ยกเลิกการรับเวลาใหม่สำหรับ/)).toBeTruthy();
  expect(screen.getByText(/ข้อมูลผลหรือโหวตต่าง/)).toBeTruthy();
  expect((screen.getByText("พักไว้ตรวจ") as HTMLButtonElement).disabled).toBe(
    true
  );
});

describe("separating the staging sandbox from the legacy catalog", () => {
  it("collapses legacy catalog stats under a scoped summary when trial is available", () => {
    fake.query.mockReturnValue({
      data: { ...state, trialAvailable: true, reviewable: true },
    });
    open();
    const details = screen.getByText("ฐานกีฬาเดิมของแอป").closest("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")?.textContent).toContain(
      "ยังจับคู่ทีมไม่ได้ 144 คู่"
    );
    expect(details.textContent).toContain("แยกจากจำนวนคู่ในสนามจำลอง");
    expect(details.contains(screen.getByText("รอตรวจซ้ำ"))).toBe(true);
    expect(details.contains(screen.getByText("คู่ในสนามจำลอง"))).toBe(false);
  });
  it("keeps legacy stats expanded in place when trial is unavailable", () => {
    open();
    expect(screen.queryByText(/ฐานกีฬาเดิมของแอป/)).toBeNull();
    expect(screen.getByText("รอตรวจซ้ำ")).toBeTruthy();
    expect(screen.getByText(/ยังจับคู่ทีมไม่ได้ 144 คู่/)).toBeTruthy();
  });
  it("shows the simulation section before deferred review with emergency controls intact", () => {
    fake.query.mockReturnValue({
      data: {
        ...state,
        trialAvailable: true,
        reviewable: true,
        serverTime: state.allowedAt,
      },
    });
    open();
    const sections = screen.getAllByRole("heading").map(h => h.textContent);
    expect(sections.indexOf("สนามจำลอง (Simulation)")).toBeGreaterThan(-1);
    expect(
      sections.indexOf("สนามจำลอง (Simulation)") <
        sections.indexOf("ตรวจคู่เลื่อนแข่ง (1) · ฐานกีฬาเดิม")
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "หยุดฉุกเฉิน" }) as HTMLButtonElement)
        .disabled
    ).toBe(false);
    expect(
      (screen.getByRole("button", { name: "ตรวจตอนนี้" }) as HTMLButtonElement)
        .disabled
    ).toBe(false);
  });
  it("reports trial summary from actual board data only", () => {
    fake.query.mockReturnValue({
      data: { ...state, trialAvailable: true, reviewable: true },
    });
    open();
    const summary = screen.getByText("คู่ในสนามจำลอง").closest("dl")!;
    const values = Object.fromEntries(
      Array.from(summary.querySelectorAll("dt")).map(n => [
        n.textContent,
        n.nextElementSibling?.textContent,
      ])
    );
    expect(values).toEqual({
      คู่ในสนามจำลอง: "2",
      สรุปผลแล้ว: "1",
      รอผล: "1",
      คู่ที่มีรางวัลจำลอง: "1",
    });
    expect(screen.getByText("1 รายการทีมใน 1 ลีก")).toBeTruthy();
  });
  it("does not report trial numbers before the sandbox is activated", () => {
    fake.query.mockReturnValue({
      data: { ...state, trialAvailable: true, reviewable: true },
    });
    fake.trial.mockReturnValue({
      data: { ...board, active: false },
      refetch: vi.fn(),
    });
    open();
    expect(screen.queryByText("คู่ในสนามจำลอง")).toBeNull();
    expect(
      screen.getByText(/ตัวอย่าง 2 คู่ รอยืนยันเปิดสนามจำลอง/)
    ).toBeTruthy();
  });
});

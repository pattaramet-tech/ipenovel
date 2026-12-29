// @vitest-environment jsdom
import * as React from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { SportsAutomationPanel } from "./SportsAutomationPanel";
const fake = vi.hoisted(() => ({
  query: vi.fn(),
  halt: vi.fn(),
  release: vi.fn(),
  poll: vi.fn(),
  schedule: vi.fn(),
  review: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    admin: {
      sportsAutomation: {
        emergencyStop: { useMutation: () => ({ mutate: fake.halt }) },
        releaseStop: { useMutation: () => ({ mutate: fake.release }) },
        status: { useQuery: fake.query },
        poll: { useMutation: () => ({ mutate: fake.poll }) },
        schedule: { useMutation: () => ({ mutate: fake.schedule }) },
        review: { useMutation: () => ({ mutate: fake.review }) },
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
beforeEach(() => {
  vi.stubGlobal("React", React);
  fake.query.mockReturnValue({ data: state });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const open = () => render(React.createElement(SportsAutomationPanel));
describe("Admin simulation panel", () => {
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

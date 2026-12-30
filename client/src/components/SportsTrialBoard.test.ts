// @vitest-environment jsdom
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SportsTrialBoard } from "./SportsTrialBoard";

// An open fixture may still be locked by board freshness or the cutoff.

const HOME = "Manchester United";
const AWAY = "Tottenham Hotspur";

const makeBoard = (over: {
  stale?: boolean;
  halted?: boolean;
  hoursAhead?: number;
}) => ({
  season: 2026,
  halted: over.halted ?? false,
  stale: over.stale ?? false,
  version: 4,
  updated: Date.now(),
  active: true,
  clubs: [],
  rows: [
    {
      id: 501,
      league: "PL",
      day: 21,
      home: HOME,
      away: AWAY,
      // A normal fixture sits well before the 30-minute cutoff.
      kick: new Date(
        Date.now() + (over.hoursAhead ?? 3) * 3600000
      ).toISOString(),
      status: "open",
      score: null,
      prediction: null,
      result: null,
      reward: null,
      preview: false,
      provider: "TIMED",
    },
  ],
});

type Vote = (id: number, prediction: "home_win" | "away_win" | "draw") => void;

const element = (board: ReturnType<typeof makeBoard>, onVote: Vote) =>
  React.createElement(SportsTrialBoard, {
    board,
    admin: false,
    busy: false,
    onVote,
  });

const thaiKick = (kick: string) =>
  new Date(kick).toLocaleString("th-TH", {
    timeZone: "Asia/Bangkok",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

beforeEach(() => {
  vi.stubGlobal("React", React);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SportsTrialBoard vote guards (IPE-SPORT-07-R2)", () => {
  it("badges a stale open TIMED row พักโหวต with details and no ballot", () => {
    const board = makeBoard({ stale: true });
    render(element(board, vi.fn()));
    expect(screen.getByText(/พักโหวต/)).toBeTruthy();
    expect(screen.queryByText(/เปิดโหวต/)).toBeNull();
    for (const name of ["เจ้าบ้านชนะ", "ทีมเยือนชนะ", "เสมอ", "ยืนยัน"])
      expect(screen.queryByRole("button", { name })).toBeNull();
    const summary = screen.getByText("ดูรายละเอียด").closest("summary")!;
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(details.textContent ?? "").toContain(HOME);
    expect(details.textContent ?? "").toContain(AWAY);
    expect(details.textContent ?? "").toContain(thaiKick(board.rows[0].kick));
  });

  it("casts one draw ballot after the same active board turns fresh", () => {
    const onVote = vi.fn();
    const board = makeBoard({ stale: true });
    const view = render(element(board, onVote));
    expect(screen.queryByRole("button", { name: "เสมอ" })).toBeNull();
    view.rerender(element({ ...board, stale: false }, onVote));
    expect(screen.getByText(/เปิดโหวต/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "เสมอ" }));
    fireEvent.click(screen.getByRole("button", { name: "ยืนยัน" }));
    expect(onVote).toHaveBeenCalledOnce();
    expect(onVote).toHaveBeenCalledWith(501, "draw");
  });

  it("blocks halted and past-cutoff rows without a false open badge", () => {
    for (const board of [
      makeBoard({ halted: true }),
      makeBoard({ hoursAhead: 0.1 }),
    ]) {
      render(element(board, vi.fn()));
      expect(screen.queryByText(/เปิดโหวต/)).toBeNull();
      for (const name of ["เจ้าบ้านชนะ", "ทีมเยือนชนะ", "เสมอ"])
        expect(screen.queryByRole("button", { name })).toBeNull();
      cleanup();
    }
  });
});

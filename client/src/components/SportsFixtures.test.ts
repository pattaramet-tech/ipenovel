// @vitest-environment jsdom
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SportsFixtures, type Entry } from "./SportsFixtures";

type VotePick = "home_win" | "draw" | "away_win";

const NOW = Date.parse("2026-03-01T06:00:00Z");

const makeRow = (over: Partial<Entry> = {}): Entry => ({
  id: 1,
  league: "Premier League",
  leagueCode: "PL",
  day: 10,
  home: "Manchester United",
  away: "Tottenham Hotspur",
  kickoff: new Date(NOW + 2 * 3600000).toISOString(),
  status: "open",
  result: null,
  prediction: null,
  open: true,
  ...over,
});

type ViewOptions = {
  sim?: boolean;
  busy?: boolean;
  version?: number;
  initialAll?: boolean;
  onPick?: (id: number, pick: VotePick) => void;
};

const element = (rows: Entry[], over: ViewOptions = {}) =>
  React.createElement(SportsFixtures, {
    rows,
    now: NOW,
    onPick: over.onPick ?? vi.fn(),
    sim: over.sim,
    busy: over.busy,
    version: over.version,
    initialAll: over.initialAll,
  });

const articles = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("article")).map(
    node => node.textContent ?? ""
  );

beforeEach(() => {
  vi.stubGlobal("React", React);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SportsFixtures (IPE-SPORT-10)", () => {
  it("orders upcoming fixtures by kickoff and excludes postponed ones", () => {
    const early = makeRow({
      id: 1,
      day: 1,
      home: "Early Home",
      away: "Early Away",
      kickoff: new Date(NOW + 3600000).toISOString(),
    });
    const postponed = makeRow({
      id: 2,
      day: 2,
      home: "Postponed Home",
      away: "Postponed Away",
      kickoff: new Date(NOW + 1800000).toISOString(),
      provider: "POSTPONED",
    });
    const late = makeRow({
      id: 3,
      day: 3,
      home: "Late Home",
      away: "Late Away",
      kickoff: new Date(NOW + 2 * 3600000).toISOString(),
    });
    const { container } = render(element([late, early, postponed]));

    const upcoming = articles(container);
    expect(upcoming).toHaveLength(2);
    expect(upcoming[0]).toContain("Early Home");
    expect(upcoming[1]).toContain("Late Home");
    expect(upcoming.join(" ")).not.toContain("Postponed Home");

    fireEvent.click(screen.getByRole("button", { name: /ทั้งหมด/ }));
    const all = articles(container);
    expect(all).toHaveLength(3);
    const postponedArticle = all.find(text => text.includes("Postponed Home"));
    expect(postponedArticle).toBeTruthy();
    expect(postponedArticle).toContain("เลื่อนแข่ง");
  });

  it("shows the chosen home team, away team, and draw", () => {
    const rows = [
      makeRow({
        id: 11,
        home: "Manchester United",
        away: "Tottenham Hotspur",
        prediction: "home_win",
        kickoff: new Date(NOW + 3600000).toISOString(),
      }),
      makeRow({
        id: 12,
        home: "Arsenal",
        away: "Chelsea",
        prediction: "away_win",
        kickoff: new Date(NOW + 7200000).toISOString(),
      }),
      makeRow({
        id: 13,
        home: "Liverpool",
        away: "Everton",
        prediction: "draw",
        kickoff: new Date(NOW + 10800000).toISOString(),
      }),
    ];
    const { container } = render(element(rows));
    const text = articles(container).join("\n");

    expect(text).toContain("คุณเลือก Manchester United ชนะ");
    expect(text).toContain("คุณเลือก Chelsea ชนะ");
    expect(text).toContain("คุณเลือก เสมอ");
  });

  it("shows UCL knockout legs and omits a leg suffix for the final", () => {
    const cup = (
      id: number,
      home: string,
      stage: string,
      leg: number,
      hours: number
    ) =>
      makeRow({
        id,
        league: "UEFA Champions League",
        leagueCode: "UCL",
        day: null,
        home,
        away: `${home} Opponent`,
        stage,
        leg,
        kickoff: new Date(NOW + hours * 3600000).toISOString(),
      });
    const { container } = render(
      element([
        cup(21, "Playoff First", "PLAYOFFS", 1, 1),
        cup(22, "Playoff Second", "PLAYOFFS", 2, 2),
        cup(23, "Last16 Host", "LAST_16", 1, 3),
        cup(24, "Final Host", "FINAL", 2, 4),
      ])
    );
    const texts = articles(container);
    const textFor = (team: string) =>
      texts.find(text => text.includes(team)) ?? "";

    expect(textFor("Playoff First")).toContain("เพลย์ออฟน็อกเอาต์ · นัดแรก");
    expect(textFor("Playoff Second")).toContain(
      "เพลย์ออฟน็อกเอาต์ · นัดที่สอง"
    );
    expect(textFor("Last16 Host")).toContain("รอบ 16 ทีมสุดท้าย · นัดแรก");
    expect(textFor("Final Host")).toContain("รอบชิงชนะเลิศ");
    expect(textFor("Final Host")).not.toContain("· นัด");
  });

  it("filters to won fixtures in the winners tab", () => {
    const won = makeRow({
      id: 31,
      home: "Won Town",
      away: "Won Rovers",
      status: "settled",
      provider: "FINISHED",
      result: "home_win",
      prediction: "home_win",
      won: true,
      lost: false,
      kickoff: new Date(NOW - 3600000).toISOString(),
    });
    const lost = makeRow({
      id: 32,
      home: "Lost Town",
      away: "Lost Rovers",
      status: "settled",
      provider: "FINISHED",
      result: "away_win",
      prediction: "home_win",
      won: false,
      lost: true,
      kickoff: new Date(NOW - 7200000).toISOString(),
    });
    const open = makeRow({
      id: 33,
      home: "Open Town",
      away: "Open Rovers",
      kickoff: new Date(NOW + 3600000).toISOString(),
    });
    const { container } = render(element([won, lost, open]));

    fireEvent.click(screen.getByRole("button", { name: /ทายถูก/ }));
    const filtered = articles(container);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toContain("Won Town");
    expect(filtered[0]).toContain("✓ ทายถูก");
    expect(filtered.join(" ")).not.toContain("Lost Town");
    expect(filtered.join(" ")).not.toContain("Open Town");
  });

  it("prevents double voting once a fixture has a prediction", () => {
    const onPick = vi.fn();
    const row = makeRow({
      id: 41,
      home: "Arsenal",
      away: "Chelsea",
      prediction: null,
      open: true,
    });
    const view = render(element([row], { onPick }));

    fireEvent.click(screen.getByRole("button", { name: "เสมอ" }));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(41, "draw");

    view.rerender(element([{ ...row, prediction: "draw" }], { onPick }));
    for (const name of ["เจ้าบ้านชนะ", "เสมอ", "ทีมเยือนชนะ"])
      expect(screen.queryByRole("button", { name })).toBeNull();
    expect(view.container.querySelector("article")!.textContent).toContain(
      "คุณเลือก เสมอ"
    );
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it("confirms a simulated vote once and clears the pending ballot", () => {
    const onPick = vi.fn();
    const row = makeRow({
      id: 51,
      home: "Manchester United",
      away: "Tottenham Hotspur",
    });
    render(element([row], { sim: true, version: 3, onPick }));

    fireEvent.click(screen.getByRole("button", { name: "เจ้าบ้านชนะ" }));
    expect(onPick).not.toHaveBeenCalled();
    expect(
      screen
        .getByRole("button", { name: "เจ้าบ้านชนะ" })
        .getAttribute("aria-pressed")
    ).toBe("true");
    expect(screen.getByText(/โหวตจำลอง · Manchester United ชนะ/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "ยืนยัน" }));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(51, "home_win");
    expect(screen.queryByRole("button", { name: "ยืนยัน" })).toBeNull();
    expect(screen.queryByText(/โหวตจำลอง/)).toBeNull();
  });

  it("cancels a simulated ballot without casting a pick", () => {
    const onPick = vi.fn();
    const row = makeRow({ id: 52, home: "Arsenal", away: "Chelsea" });
    render(element([row], { sim: true, version: 1, onPick }));

    fireEvent.click(screen.getByRole("button", { name: "ทีมเยือนชนะ" }));
    expect(screen.getByText(/โหวตจำลอง · Chelsea ชนะ/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "ยกเลิก" }));
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "ยืนยัน" })).toBeNull();
    expect(screen.queryByText(/โหวตจำลอง/)).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "ทีมเยือนชนะ" })
        .getAttribute("aria-pressed")
    ).toBe("false");
  });

  it("ignores a simulated confirmation after the version becomes stale", () => {
    const onPick = vi.fn();
    const row = makeRow({ id: 53, home: "Liverpool", away: "Everton" });
    const view = render(element([row], { sim: true, version: 1, onPick }));

    fireEvent.click(screen.getByRole("button", { name: "เสมอ" }));
    expect(screen.getByText(/โหวตจำลอง · เสมอ/)).toBeTruthy();

    view.rerender(element([row], { sim: true, version: 2, onPick }));
    expect(screen.queryByText(/โหวตจำลอง · เสมอ/)).toBeNull();
    expect(screen.queryByRole("button", { name: "ยืนยัน" })).toBeNull();
    expect(screen.queryByRole("button", { name: "ยกเลิก" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "เสมอ" }).getAttribute("aria-pressed")
    ).toBe("false");
    expect(onPick).not.toHaveBeenCalled();
  });
});

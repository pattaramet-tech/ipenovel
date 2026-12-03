// @vitest-environment jsdom
import * as React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SportsVotesPage from "./SportsVotesPage";
import AdminSportsVotesPage from "./AdminSportsVotesPage";

const f = vi.hoisted(() => {
  const next = new Date(Date.now() + 60 * 60_000);
  const matches = [
    { id: 1, title: "UCL test fixture", competitionId: 10, competitionCode: "UCL", competitionName: "UCL",
      competitionLogoImageUrl: "/ucl.webp", homeTeamName: "Arsenal", awayTeamName: "Inter", homeTeamImageUrl: "/ars.webp",
      awayTeamImageUrl: "/inter.webp", status: "closed", voteCostPoints: "0", voteCount: 1, matchStartAt: next,
      voteDeadlineAt: new Date(Date.now() - 10_000), rewardKind: "points", rewardPointsAmount: "10" },
    { id: 2, title: "Liga test fixture", competitionId: 11, competitionCode: "LIGA", competitionName: "ลาลีกา",
      homeTeamName: "Madrid", awayTeamName: "Villarreal", status: "open", voteCostPoints: "0", voteCount: 0,
      matchStartAt: next, voteDeadlineAt: next, rewardKind: "points", rewardPointsAmount: "10" },
    { id: 3, title: "Draft-only fixture", competitionId: 10, competitionCode: "UCL", competitionName: "UCL",
      homeTeamName: "Draft Home", awayTeamName: "Draft Away", status: "draft", voteCostPoints: "0", voteCount: 0,
      matchStartAt: next, voteDeadlineAt: next, rewardKind: "points", rewardPointsAmount: "10" },
  ];
  const settle = vi.fn();
  const mutation = (mutate = vi.fn()) => ({ useMutation: () => ({ mutate, isPending: false }) });
  const query = (data: unknown = []) => ({ useQuery: () => ({ data, isLoading: false, isError: false, refetch: vi.fn() }) });
  return { matches, settle, mutation, query };
});

vi.mock("@/_core/hooks/useAuth", () => ({ useAuth: () => ({ isAuthenticated: true, user: { role: "admin" } }) }));
vi.mock("@/contexts/LanguageContext", () => ({ useLanguage: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({}),
    points: { balance: f.query({ balance: 0 }) },
    sports: { list: f.query(f.matches), vote: f.mutation(), myRewards: f.query() },
    admin: {
      sportsMatches: {
        list: f.query(f.matches), create: f.mutation(), update: f.mutation(),
        uploadImage: f.mutation(), settle: f.mutation(f.settle), cancel: f.mutation(), bulkCreate: f.mutation(),
      },
      sportsCompetitions: { list: f.query(), create: f.mutation(), update: f.mutation() },
      sportsTeams: { list: f.query(), create: f.mutation(), update: f.mutation() },
      sportsCompetitionTeams: { setMembership: f.mutation() },
    },
  },
}));

beforeEach(() => {
  // The unit config uses the classic JSX transform; Vite supplies React JSX in the app build.
  vi.stubGlobal("React", React);
  f.settle.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Sports Vote page flows", () => {
  it("filters Public by league and kickoff state and never renders a draft", () => {
    const { container } = render(React.createElement(SportsVotesPage));
    expect(screen.queryByText("Draft-only fixture")).toBeNull();
    const leagues = screen.getByRole("group", { name: "รายการแข่งขัน" });
    const states = screen.getByRole("group", { name: "สถานะการแข่งขัน" });
    fireEvent.click(within(leagues).getByRole("button", { name: "UCL" }));
    fireEvent.click(within(states).getByRole("button", { name: "ใกล้แข่ง" }));
    expect(screen.getByText("UCL test fixture")).toBeTruthy();
    expect(screen.queryByText("Liga test fixture")).toBeNull();
    expect(container.querySelector('img[src="/ucl.webp"]')).not.toBeNull();
    const photo = container.querySelector('img[src="/ars.webp"]');
    expect(photo).not.toBeNull();
    if (photo) fireEvent.error(photo);
    expect(container.querySelector('img[src="/ars.webp"]')).toBeNull();
    expect(screen.getByText("ARS")).toBeTruthy();
    expect(container.querySelector('img[src="/inter.webp"]')).not.toBeNull();
  });

  it("opens Admin on matches and requires an explicit winner before issuing results", async () => {
    render(React.createElement(AdminSportsVotesPage));
    expect(screen.getByRole("heading", { name: "รายการแมตช์" })).toBeTruthy();
    expect(screen.queryByText("โลโก้รายการใหม่")).toBeNull();
    const [closed, open] = screen.getAllByRole("button", { name: "ลงผล" }) as HTMLButtonElement[];
    expect(open.disabled).toBe(true);
    fireEvent.click(closed);
    const modal = await screen.findByRole("alertdialog");
    const result = within(modal).getByRole("combobox", { name: "ผลการแข่งขัน" }) as HTMLSelectElement;
    const confirm = within(modal).getByRole("button", { name: "ยืนยันผลและแจกรางวัล" }) as HTMLButtonElement;
    expect(result.value).toBe("");
    expect(confirm.disabled).toBe(true);
    expect(within(modal).getByRole("option", { name: "Arsenal ชนะ" })).toBeTruthy();
    expect(within(modal).getByRole("option", { name: "Inter ชนะ" })).toBeTruthy();
    fireEvent.change(result, { target: { value: "away_win" } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(f.settle).toHaveBeenCalledTimes(1));
    expect(f.settle).toHaveBeenCalledWith({ matchId: 1, result: "away_win" });
  });
});

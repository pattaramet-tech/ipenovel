import { describe, expect, it } from "vitest";
import {
  bangkokInput, competitionKey, displayBangkokTime, fixtureIdentity, isVotingOpen,
  parseBangkokInput, predictionLabel, scheduleSections, scheduleState,
} from "../client/src/lib/sportsVotePresentation";

const now = Date.parse("2026-12-13T16:45:00.000Z");
const match = { id: 1, status: "open", competitionId: 3, matchStartAt: "2026-12-14T00:10:00+07:00", voteDeadlineAt: "2026-12-14T00:05:00+07:00" };

describe("Sports Vote presentation", () => {
  it("combines a UCL identifier and kickoff status, excludes drafts and sorts by kickoff", () => {
    const earlier = { ...match, id: 2, matchStartAt: "2026-12-14T00:00:00+07:00" };
    const leagueTwo = { ...match, id: 3, competitionId: 7 };
    const draft = { ...match, id: 4, status: "draft" };
    const matches = [match, earlier, leagueTwo, draft];
    expect(scheduleSections(matches, "competition:3", "soon", now)[0].matches.map(value => value.id)).toEqual([2, 1]);
    expect(scheduleSections(matches, "competition:3", "finished", now)).toEqual([]);
  });

  it("does not infer live or finished from elapsed time or missing kickoff", () => {
    const past = { ...match, matchStartAt: "2026-12-13T12:00:00+07:00" };
    expect(scheduleState(past, now)).toBe("unconfirmed");
    expect(scheduleState({ ...past, status: "closed" }, now)).toBe("unconfirmed");
    expect(scheduleState({ ...past, status: "settled", result: "draw" }, now)).toBe("finished");
    expect(scheduleState({ ...past, status: "settled" }, now)).toBe("unconfirmed");
    expect(scheduleState({ ...past, matchStartAt: null }, now)).toBe("unconfirmed");
    expect(scheduleState({ ...past, status: "cancelled" }, now)).toBe("cancelled");
  });

  it("keeps stable league identities and readable legacy labels", () => {
    expect(competitionKey({ ...match, competitionName: "UCL" })).toBe("competition:3");
    expect(competitionKey({ ...match, competitionId: null, leagueName: " Old League " })).toBe("legacy:old league");
    expect(competitionKey({ ...match, competitionId: null })).toBe("unassigned");
  });

  it("treats the vote deadline separately and closes exactly at the deadline", () => {
    const deadline = Date.parse(match.voteDeadlineAt);
    expect(isVotingOpen(match, deadline - 1)).toBe(true);
    expect(isVotingOpen(match, deadline)).toBe(false);
    expect(isVotingOpen({ ...match, status: "closed" }, deadline - 1)).toBe(false);
  });

  it("round-trips after midnight in Bangkok, independent of host timezone", () => {
    expect(parseBangkokInput("2026-12-14T00:10")?.toISOString()).toBe("2026-12-13T17:10:00.000Z");
    expect(parseBangkokInput("2026-12-13T17:10:00Z")?.toISOString()).toBe("2026-12-13T17:10:00.000Z");
    expect(bangkokInput("2026-12-13T17:10:00Z")).toBe("2026-12-14T00:10");
    expect(displayBangkokTime("2026-12-13T17:10:00Z")).toContain("00:10");
    expect(parseBangkokInput("2026-02-30T12:00")).toBeUndefined();
    expect(parseBangkokInput("2026-12-14T24:00")).toBeUndefined();
  });

  it("uses selected fixture team names and keeps a distinct draw", () => {
    const teams = { homeTeamName: "นิวคาสเซิล", awayTeamName: "แมนยู" };
    expect(predictionLabel(teams, "home_win")).toBe("นิวคาสเซิล ชนะ");
    expect(predictionLabel(teams, "draw")).toBe("เสมอ");
    expect(predictionLabel(teams, "away_win")).toBe("แมนยู ชนะ");
  });

  it("normalizes equivalent fixture times for duplicate preview", () => {
    const a = fixtureIdentity(1, 2, 3, "2026-12-14T00:10:00+07:00");
    expect(fixtureIdentity("1", 2, 3, "2026-12-13T17:10:00Z")).toBe(a);
    expect(fixtureIdentity(1, 3, 2, "2026-12-13T17:10:00Z")).not.toBe(a);
  });
});

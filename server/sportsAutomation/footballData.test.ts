import { describe, it, expect, vi } from "vitest";
import { footballData, parseSeason, leagues } from "./footballData";
import { example, game } from "./demo";
import { project, catalogPreview, type Catalog } from "./catalog";

describe("IPE-SPORT-01 provider", () => {
  it.each(leagues)(
    "fetches only the intended competition %s with an injected transport",
    async league => {
      const response = { matches: [game(league)], resultSet: { count: 1 } };
      const mock = vi.fn(async () => Response.json(response));
      const read = footballData("example-test", mock);
      expect(await read(league, 2026)).toEqual(response.matches);
      expect(mock).toHaveBeenCalledWith(
        "https://api.football-data.org/v4/competitions/" +
          league +
          "/matches?season=2026",
        expect.objectContaining({
          headers: expect.objectContaining({ "X-Auth-Token": "example-test" }),
          redirect: "error",
        })
      );
    }
  );
  it("fails closed on mixed league, season, bad scores, missing timezone and partial response", () => {
    for (const match of [
      game("CL"),
      game("PL", { season: { startDate: "2024-01-01" } }),
      game("PL", { utcDate: "2026-11-02T09:30" }),
      game("PL", {
        score: { duration: "REGULAR", fullTime: { home: -1, away: 1 } },
      }),
    ]) {
      expect(() => parseSeason({ matches: [match] }, "PL", 2026)).toThrow();
    }
    expect(() =>
      parseSeason({ matches: [], resultSet: { count: 2 } }, "PL", 2026)
    ).toThrow();
  });
  it("rejects credentials reflected in a public feed field", async () => {
    const read = footballData("simulated-echo", async () =>
      Response.json({
        matches: [game("PL", { homeTeam: { id: 1, name: "simulated-echo" } })],
      })
    );
    await expect(read("PL", 2026)).rejects.toThrow(/^Malformed football feed$/);
  });
  it("limits to 10 requests in any minute", async () => {
    let now = 0;
    const mock = vi.fn(async () => Response.json({ matches: [] }));
    const read = footballData("mock", mock, () => now);
    for (let i = 0; i < 10; i++) await read("PL", 2026);
    await expect(read("PL", 2026)).rejects.toThrow("Rate limited");
    expect(mock).toHaveBeenCalledTimes(10);
    now += 60000;
    expect(await read("PL", 2026)).toEqual([]);
  });
  it("backs off on 429; never leaks raw error text or key", async () => {
    let now = 0;
    const mock = vi.fn(
      async () =>
        new Response("private-body", {
          status: 429,
          headers: { "retry-after": "120" },
        })
    );
    const read = footballData("test-private", mock, () => now);
    await expect(read("CL", 2026)).rejects.toThrow(/^Football data HTTP 429$/);
    now += 61000;
    await expect(read("CL", 2026)).rejects.toThrow("Rate limited");
    expect(mock).toHaveBeenCalledTimes(1);
    expect(() => footballData("")).toThrow();
    await expect(
      footballData("test-private", async () => {
        throw Error("test-private");
      })("PL", 2026)
    ).rejects.toThrow(/^Football data unavailable$/);
  });
  it("uses active membership and approved ids despite aliases and same-name inactive teams", () => {
    const c: Catalog = {
      competitions: [
        { id: 1, code: "EPL", isActive: true },
        { id: 2, code: "UCL", isActive: true },
      ],
      memberships: [
        { competitionId: 1, teamId: 21 },
        { competitionId: 1, teamId: 11 },
      ],
      teams: [
        { id: 11, name: "Hull City", isActive: false },
        { id: 21, name: "Hull City", isActive: true },
      ],
      matches: [],
      votes: [],
    };
    const s = project(c, [
      { league: "PL", externalId: 1, localId: 21 },
      { league: "PL", externalId: 2, localId: 11 },
      { league: "CL", externalId: 9, localId: 21 },
    ]);
    expect(s.teams.map(t => t.active)).toEqual([true, false, false]);
    expect(
      catalogPreview([game("PL")], s)[0].teams.map(t => t.localId)
    ).toEqual([21, null]);
    const { initial, fixtures } = example();
    expect(catalogPreview(fixtures, initial).map(l => l.teams.length)).toEqual([
      4, 4, 4, 4, 4, 4,
    ]);
  });
});

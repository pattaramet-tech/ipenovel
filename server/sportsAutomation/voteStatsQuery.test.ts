import { describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/mysql2";
import { voteStatsRouter } from "./voteStats";
import type { TrpcContext } from "../_core/context";
import { trialBoard, type Trial } from "./trial";
import { game, time } from "./demo";
import { snapshot } from "./engine";

const getDb = vi.hoisted(() => vi.fn());
vi.mock("../db", () => ({ getDb }));
describe("Vote statistics query contract", () => {
  it("uses a read-only transaction and two batched selects, and reauthorizes download", async () => {
    const statements: string[] = [];
    const query = vi.fn(async (cfg: { sql: string } | string) => {
      const sql = typeof cfg === "string" ? cfg : cfg.sql;
      statements.push(sql);
      if (sql.includes("from `sportsMatches`"))
        return [
          Array.from({ length: 12 }, (_, i) => [
            i + 1,
            "Home",
            "Away",
            "PL",
            null,
            null,
            "settled",
            "draw",
          ]),
          [],
        ];
      if (sql.includes("from `sportsMatchVotes`"))
        return [
          Array.from({ length: 12 }, (_, i) => [
            i + 1,
            25,
            "คุณเอ",
            "draw",
            "won",
          ]),
          [],
        ];
      return [[], []];
    });
    const db = drizzle({ query, execute: query } as any);
    getDb.mockResolvedValue(db);
    const r = voteStatsRouter(() => null);
    const scope = { source: "catalog" as const, matchId: null, league: "PL" };
    const report = await r
      .createCaller({ user: { id: 2, role: "admin" } } as TrpcContext)
      .report(scope);
    expect(report.rows).toMatchObject([
      { code: "U-25", name: "คุณเอ", won: 12, total: 12 },
    ]);
    expect(statements.filter(s => /^select/i.test(s))).toHaveLength(2);
    expect(statements.join(" ")).toMatch(
      /coalesce\(.*homeClub.*homeTeamName.*coalesce\(.*awayClub.*awayTeamName/i
    );
    expect(statements.join(" ")).toMatch(/start transaction read only/i);
    expect(statements.join(" ")).not.toMatch(
      /email|openId|password|rewardCoupon|insert |delete |update /i
    );
    const before = statements.length;
    await expect(
      r
        .createCaller({ user: { id: 2, role: "author" } } as TrpcContext)
        .exportCsv({ ...scope, filter: { search: "", choice: "", grade: "" } })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(statements.length).toBe(before);
  });
  it("only labels legs for a verified pair in one UCL season and stage", () => {
    const f = game("CL"),
      returnMatch = game("CL", {
        id: 650,
        utcDate: time(8 * 1440),
        homeTeam: f.awayTeam,
        awayTeam: f.homeTeam,
      });
    const t: Trial = {
      active: true,
      season: 2026,
      clubs: [],
      updated: 0,
      held: [],
      feed: [returnMatch, f],
      seed: snapshot.parse({
        teams: [],
        votes: [],
        matches: [f, returnMatch].map((a, i) => ({
          id: i + 1,
          league: "CL",
          homeId: a.homeTeam.id,
          awayId: a.awayTeam.id,
          kickoff: a.utcDate,
          deadline: a.utcDate,
          status: "open",
          result: null,
          active: true,
          reward: null,
        })),
        links: [f, returnMatch].map((a, i) => ({
          matchId: i + 1,
          league: "CL",
          season: 2026,
          stage: a.stage,
          matchday: null,
          externalId: a.id,
          home: a.homeTeam.id,
          away: a.awayTeam.id,
        })),
      }),
    };
    expect(trialBoard(t, 4, false).rows.map(x => x.leg)).toEqual([1, 2]);
    t.feed[0] = { ...returnMatch, season: { startDate: "2025-08-01" } };
    expect(trialBoard(t, 4, false).rows.map(x => x.leg)).toEqual([null, null]);
    t.feed[0] = { ...returnMatch, status: "POSTPONED" };
    expect(trialBoard(t, 4, false).rows.every(r => r.leg === null)).toBe(true);
  });
});

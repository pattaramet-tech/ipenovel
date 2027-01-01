import { it, expect, vi, describe } from "vitest";
import type { TrpcContext } from "../_core/context";
import {
  voteStatsRouter,
  summarize,
  statsCsv,
  simulationData,
} from "./voteStats";
import { accuracy, filterStats } from "../../shared/sportsStats";
import { example, start } from "./demo";
import { memorySandbox } from "./automation";
import { createMonitor } from "./monitor";
import { buildTrialRouter, buildMonitorRouter } from "./admin";
import { type League } from "./footballData";
const ctx = (role: string | null) =>
  ({ user: role ? { id: 8, role } : null }) as TrpcContext;
const scope = { source: "catalog" as const, league: "", matchId: null };
const filter = { search: "", grade: "" as const, choice: "" as const };
const one = {
  id: 1,
  home: "ลิเวอร์พูล",
  away: "เอฟเวอร์ตัน",
  league: "PL",
  kickoff: null,
  status: "settled",
  result: "home_win" as const,
};
const base = {
  matchId: 1,
  userId: 1,
  name: "น้ำ",
  prediction: "home_win" as const,
  status: "won",
};
const dataset = {
  fixtures: [
    one,
    { ...one, id: 2, league: "CL", status: "closed", result: null },
    { ...one, id: 3, status: "cancelled", result: null },
    { ...one, id: 4, result: "draw" as const },
  ],
  votes: [
    base,
    { ...base, userId: 2, prediction: "away_win" as const, status: "lost" },
    { ...base, userId: 3, name: '\t =cmd,foo"test', status: "pending" },
    { ...base, userId: 4, name: "private@example.test", status: "won" },
    { ...base, matchId: 2, status: "pending" },
    { ...base, matchId: 3, status: "refunded" },
    { ...base, matchId: 4, status: "lost" },
  ],
};
describe("Admin-only sports voting statistics", () => {
  for (const role of [null, "user", "author"]) {
    it(
      "rejects " + (role || "guest") + " on both sources before accessing data",
      async () => {
        const trial = vi.fn(() => null),
          db = vi.fn(async () => dataset),
          c = voteStatsRouter(trial, db).createCaller(ctx(role));
        for (const source of ["catalog", "simulation"] as const) {
          const input = { ...scope, source };
          const code = role ? "FORBIDDEN" : "UNAUTHORIZED";
          await expect(c.report(input)).rejects.toMatchObject({ code });
          await expect(c.exportCsv({ ...input, filter })).rejects.toMatchObject(
            { code }
          );
        }
        expect(db).not.toHaveBeenCalled();
        expect(trial).not.toHaveBeenCalled();
      }
    );
  }
  it("groups by id, includes pending or void only in total, and never counts an unconfirmed outcome", () => {
    const report = summarize(scope, dataset);
    expect(report.rows).toHaveLength(4);
    const row = report.rows.find(r => r.code === "U-1")!;
    expect(row).toMatchObject({
      total: 4,
      won: 1,
      lost: 1,
      pending: 1,
      void: 1,
    });
    expect(accuracy(row)).toBe("50.0%");
    expect(accuracy(report.rows.find(r => r.code === "U-3")!)).toBe("—");
    expect(filterStats(report.rows, { ...filter, search: "น้ำ" })).toHaveLength(
      2
    );
    expect(JSON.stringify(report)).not.toContain("private@example");
    expect(summarize({ ...scope, league: "CL" }, dataset)).toMatchObject({
      count: 1,
    });
  });
  it("exports only filtered matches with correct Thai sides and protects spreadsheet cells", async () => {
    const db = vi.fn(async () => dataset),
      api = voteStatsRouter(() => null, db).createCaller(ctx("admin"));
    const input = { ...scope, matchId: 1 };
    const r = await api.report(input);
    expect(r.totals).toEqual({ home_win: 3, away_win: 1, draw: 0 });
    const { csv, count } = await api.exportCsv({
      ...input,
      filter: { ...filter, grade: "lost", choice: "away_win" },
    });
    expect(count).toBe(1);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toContain("เอฟเวอร์ตัน ชนะ");
    expect(csv).toContain("U-2");
    expect(csv).not.toContain("U-1");
    const all = statsCsv(r, filter).csv;
    expect(all).toContain('\'=cmd,foo""test');
    expect(all).not.toContain("private@example");
    expect(db).toHaveBeenCalledTimes(2);
    await expect(
      api.exportCsv({ ...input, filter, rows: [] } as any)
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(api.report({ ...input, league: "CL" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      api.report({ ...scope, source: "simulation" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
  it("refuses conflicting duplicates and does not silently truncate rows", () => {
    expect(() => summarize(scope, { ...dataset, votes: [base, base] })).toThrow(
      "DUPLICATE_BALLOT"
    );
    expect(() =>
      summarize(scope, {
        ...dataset,
        votes: Array.from({ length: 25001 }, (_, i) => ({
          ...base,
          userId: i + 1,
        })),
      })
    ).toThrow("NARROW_SPORTS_SCOPE");
  });
  it("isolates sandbox voter aliases, customer payloads and CSV without any database or payment", async () => {
    const db = memorySandbox();
    try {
      const { initial, fixtures, settings } = example();
      let enabled = true;
      const m = createMonitor(
        db,
        async () => ({ snapshot: initial, rewarded: [] }),
        async (l: League) => fixtures.filter(f => f.competition.code === l),
        settings,
        () => start,
        () => enabled
      );
      await m.poll(8);
      m.activate(8, m.status().version);
      const fixture = m.trial(8, false)!.rows.find(r => r.status === "open")!;
      m.vote(8, m.status().version, fixture.id, "draw");
      const before = JSON.stringify(m.statsTrial());
      const c = buildMonitorRouter(() => m).createCaller(
        ctx("admin")
      ).voteStats;
      const input = {
        ...scope,
        source: "simulation" as const,
        matchId: fixture.id,
      };
      const r = await c.report(input);
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0]).toMatchObject({
        code: "SIM-11",
        choice: "draw",
        grade: "pending",
      });
      expect((await c.exportCsv({ ...input, filter })).csv).toContain("เสมอ");
      expect(JSON.stringify(m.statsTrial())).toEqual(before);
      const publicApi = buildTrialRouter(() => m).createCaller(ctx("user"));
      const board = await publicApi.board();
      expect(board?.rows.find(x => x.id === fixture.id)?.prediction).toBe(
        "draw"
      );
      expect(JSON.stringify(board)).not.toMatch(/userId|SIM-|SEED-|votes":/);
      expect(
        m.trial(9, false)?.rows.find(x => x.id === fixture.id)?.prediction
      ).toBeNull();
      expect(
        simulationData(m.statsTrial()).votes.some(v => v.userId <= 3)
      ).toBe(true);
      enabled = false;
      await expect(c.report(input)).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
    } finally {
      db.close();
    }
  });
});

describe("Vote statistics export boundaries", () => {
  it("exports every filtered record across display pages without exposing unrelated voters", async () => {
    const db = vi.fn(async () => ({
      fixtures: [one],
      votes: Array.from({ length: 96 }, (_, i) => ({
        ...base,
        userId: i + 1,
        name: i < 85 ? "กลุ่มตัวอย่าง" : "กลุ่มอื่น",
      })),
    }));
    const client = voteStatsRouter(() => null, db).createCaller(ctx("admin"));
    const input = {
      ...scope,
      matchId: one.id,
      filter: { ...filter, search: "กลุ่มตัวอย่าง", grade: "won" as const },
    };
    const result = await client.exportCsv(input);
    expect(result.count).toBe(85);
    expect(result.csv.split("\r\n")).toHaveLength(86);
    expect(result.csv).not.toContain("กลุ่มอื่น");
    const ids = Array.from(result.csv.matchAll(/"U-(\d+)"/g), m =>
      Number(m[1])
    );
    expect(ids.sort((a, b) => a - b)).toEqual(
      Array.from({ length: 85 }, (_, i) => i + 1)
    );
  });

  it("leaves fixture selectors usable over the reporting limit but refuses partial exports", async () => {
    const db = vi.fn(async () => ({
      fixtures: [one],
      votes: Array.from({ length: 25001 }, (_, i) => ({
        ...base,
        userId: i + 1,
      })),
    }));
    const client = voteStatsRouter(() => null, db).createCaller(ctx("admin"));
    const report = await client.report(scope);
    expect(report).toMatchObject({ tooLarge: true, fixtures: [one], rows: [] });
    await expect(client.exportCsv({ ...scope, filter })).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
    });
  });

  it("keeps unconfirmed votes out of the hit rate and refuses disguised spreadsheet formulas", () => {
    const special = ["\t=1+1", "\u200b+2", "\r\n-1", "\u2066＝1", "\uFEFF＋3"];
    const report = summarize(scope, {
      fixtures: [one],
      votes: special.map((name, i) => ({
        ...base,
        userId: i + 1,
        name,
        status: "pending",
      })),
    });
    const { csv } = statsCsv(report, filter);
    expect(csv.split("\r\n")).toHaveLength(special.length + 1);
    for (const token of ["=1+1", "+2", "-1", "＝1", "＋3"])
      expect(csv).toContain("\"'" + token + '"');
    expect(report.rows.every(r => r.pending === 1 && accuracy(r) === "—")).toBe(
      true
    );
  });
});

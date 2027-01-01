import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { alias } from "drizzle-orm/mysql-core";
import { eq, inArray, sql } from "drizzle-orm";
import { adminProcedure, router } from "../_core/trpc";
import {
  sportsCompetitions,
  sportsMatches,
  sportsTeams,
  sportsMatchVotes,
  users,
} from "../../drizzle/schema";
import {
  accuracy,
  filterStats,
  fixtureTime,
  grades,
  predictions,
  predictionText,
  type StatsRow,
  type StatsFixture,
  type Pick,
  type Grade,
} from "../../shared/sportsStats";
import { type Trial } from "./trial";

const criteria = z
  .object({
    source: z.enum(["simulation", "catalog"]),
    league: z.string().max(255),
    matchId: z.number().int().positive().nullable(),
  })
  .strict();
type Criteria = z.infer<typeof criteria>;
const filters = z
  .object({
    search: z.string().max(100),
    choice: z.union([z.literal(""), z.enum(predictions)]),
    grade: z.enum(["", "won", "lost", "pending", "void"]),
  })
  .strict();
type Ballot = {
  matchId: number;
  userId: number;
  name: string | null;
  prediction: Pick;
  status: string;
};
type Dataset = { fixtures: StatsFixture[]; votes: Ballot[] };
const cap = 25000;
function bad(): never {
  throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_SPORTS_SCOPE" });
}
function selectMatches(ms: StatsFixture[], scope: Criteria) {
  const selected = ms.filter(
    m =>
      (!scope.league || scope.league === m.league) &&
      (scope.matchId === null || m.id === scope.matchId)
  );
  if (scope.matchId !== null && selected.length !== 1) bad();
  return selected;
}
export function simulationData(t: Trial | null): Dataset {
  if (!t?.active)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "SPORTS_SIM_DISABLED",
    });
  // Synthetic and sandbox identities must never be looked up in the account database.
  const names = new Map(t.clubs.map(c => [c.league + ":" + c.id, c.name]));
  const fixtures = t.seed.matches.map(m => ({
    id: m.id,
    home: names.get(m.league + ":" + m.homeId) ?? "–",
    away: names.get(m.league + ":" + m.awayId) ?? "–",
    league: m.league,
    status: m.status,
    result: m.result,
    kickoff: m.kickoff,
  }));
  return {
    fixtures,
    votes: t.seed.votes.map(v => ({
      ...v,
      name: v.userId <= 3 ? "ตัวอย่างระบบ" : "ผู้ทดสอบ",
    })),
  };
}
async function catalogData(scope: Criteria): Promise<Dataset> {
  const db = await (await import("../db")).getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
  return db.transaction(
    async tx => {
      const home = alias(sportsTeams, "homeClub"),
        away = alias(sportsTeams, "awayClub");
      const matches = await tx
        .select({
          id: sportsMatches.id,
          home: sql<string>`coalesce(${home.name}, ${sportsMatches.homeTeamName})`,
          away: sql<string>`coalesce(${away.name}, ${sportsMatches.awayTeamName})`,
          competition: sportsCompetitions.name,
          league: sportsMatches.leagueName,
          kickoff: sportsMatches.matchStartAt,
          status: sportsMatches.status,
          result: sportsMatches.result,
        })
        .from(sportsMatches)
        .leftJoin(home, eq(sportsMatches.homeTeamId, home.id))
        .leftJoin(away, eq(sportsMatches.awayTeamId, away.id))
        .leftJoin(
          sportsCompetitions,
          eq(sportsMatches.competitionId, sportsCompetitions.id)
        )
        .orderBy(sportsMatches.matchStartAt, sportsMatches.id);
      const fixtures = matches.map(m => ({
        id: m.id,
        home: m.home,
        away: m.away,
        league: m.competition?.trim() || m.league?.trim() || "ไม่ระบุรายการ",
        kickoff: m.kickoff?.toISOString() ?? null,
        status: m.status,
        result: m.result,
      }));
      const ids = selectMatches(fixtures, scope).map(m => m.id);
      if (!ids.length) return { fixtures, votes: [] };
      const votes = await tx
        .select({
          matchId: sportsMatchVotes.matchId,
          userId: sportsMatchVotes.userId,
          name: users.name,
          prediction: sportsMatchVotes.prediction,
          status: sportsMatchVotes.status,
        })
        .from(sportsMatchVotes)
        .leftJoin(users, eq(sportsMatchVotes.userId, users.id))
        .where(inArray(sportsMatchVotes.matchId, ids))
        .limit(cap + 1);
      return { fixtures, votes };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" }
  );
}
function grade(m: StatsFixture, v: Ballot): Grade {
  if (m.status === "cancelled" || v.status === "refunded") return "void";
  if (m.status !== "settled" || !m.result) return "pending";
  const expected = m.result === v.prediction ? "won" : "lost";
  return v.status === expected ? expected : "pending";
}
export function summarize(scope: Criteria, { fixtures, votes }: Dataset) {
  const selected = new Map(selectMatches(fixtures, scope).map(m => [m.id, m]));
  const match = scope.matchId === null ? null : selected.get(scope.matchId)!;
  const people = new Map<number, StatsRow>(),
    seen = new Set<string>();
  const totals = { home_win: 0, draw: 0, away_win: 0 };
  for (const v of votes) {
    const m = selected.get(v.matchId);
    if (!m) continue;
    const k = v.matchId + ":" + v.userId;
    if (seen.has(k))
      throw new TRPCError({ code: "CONFLICT", message: "DUPLICATE_BALLOT" });
    if (seen.size >= cap)
      throw new TRPCError({
        code: "PAYLOAD_TOO_LARGE",
        message: "NARROW_SPORTS_SCOPE",
      });
    seen.add(k);
    const sim = scope.source === "simulation",
      code = (sim ? (v.userId <= 3 ? "SEED-" : "SIM-") : "U-") + v.userId;
    const name = (v.name || "").trim().replace(/\s+/g, " ").slice(0, 100);
    const r: StatsRow = people.get(v.userId) ?? {
      code,
      name: name && !name.includes("@") ? name : "สมาชิก",
      total: 0,
      won: 0,
      lost: 0,
      pending: 0,
      void: 0,
      choice: null,
      grade: null,
    };
    const g = grade(m, v);
    r.total++;
    r[g]++;
    totals[v.prediction]++;
    if (match) {
      r.choice = v.prediction;
      r.grade = g;
    }
    people.set(v.userId, r);
  }
  const rows = Array.from(people.values()).sort(
    (a, b) => b.won - a.won || b.total - a.total || a.code.localeCompare(b.code)
  );
  return {
    source: scope.source,
    league: scope.league,
    fixtures,
    match,
    totals,
    rows,
    count: seen.size,
  };
}
function cell(s: string | number) {
  const value = String(s)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/^[\s\u200B-\u200F\u202A-\u202E\u2060-\u206F]+/, "");
  return (
    '"' +
    (/^[=+@\-＝＋＠－]/.test(value) ? "'" : "") +
    value.replaceAll('"', '""') +
    '"'
  );
}
export function statsCsv(
  report: ReturnType<typeof summarize>,
  filter: z.infer<typeof filters>
) {
  const m = report.match;
  if (!m && (filter.choice || filter.grade)) bad();
  const rows = filterStats(report.rows, filter);
  const head = [
    "แหล่งข้อมูล",
    "ลีก",
    ...(m ? ["รหัสคู่", "เวลาไทย", "เจ้าบ้าน", "ทีมเยือน"] : []),
    "รหัสสมาชิก",
    "ชื่อแสดง",
    ...(m
      ? ["คำทาย", "ผลทาย"]
      : ["โหวต", "ทายถูก", "ทายผิด", "รอยืนยัน", "ไม่นับผล", "อัตราทายถูก"]),
  ];
  const values = rows.map(r => [
    report.source === "simulation" ? "Simulation" : "ฐานกีฬาแอป",
    m?.league || report.league || "ทุกลีก",
    ...(m ? [m.id, fixtureTime(m.kickoff), m.home, m.away] : []),
    r.code,
    r.name,
    ...(m
      ? [predictionText(m, r.choice!), grades[r.grade!]]
      : [r.total, r.won, r.lost, r.pending, r.void, accuracy(r)]),
  ]);
  return {
    csv:
      "\uFEFF" +
      [head, ...values].map(row => row.map(cell).join(",")).join("\r\n"),
    count: rows.length,
  };
}
export function voteStatsRouter(
  getTrial: () => Trial | null,
  loadCatalog = catalogData
) {
  async function load(input: Criteria, allowNarrowing = false) {
    const data =
      input.source === "catalog"
        ? await loadCatalog(input)
        : simulationData(getTrial());
    try {
      return { ...summarize(input, data), tooLarge: false };
    } catch (e) {
      if (
        !allowNarrowing ||
        !(e instanceof TRPCError) ||
        e.code !== "PAYLOAD_TOO_LARGE"
      )
        throw e;
      // Keep selectors usable without giving partial counts or exporting a truncated roster.
      return {
        ...summarize(input, { fixtures: data.fixtures, votes: [] }),
        tooLarge: true,
      };
    }
  }
  return router({
    report: adminProcedure
      .input(criteria)
      .query(({ input }) => load(input, true)),
    // Recheck the session and role on every export. Never accept row data from the browser.
    exportCsv: adminProcedure
      .input(criteria.extend({ filter: filters }))
      .mutation(async ({ input }) => statsCsv(await load(input), input.filter)),
  });
}

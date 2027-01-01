export const predictions = ["home_win", "draw", "away_win"] as const;
export type Pick = (typeof predictions)[number];
export const grades = {
  won: "ทายถูก",
  lost: "ทายผิด",
  pending: "รอยืนยันผล",
  void: "ไม่นับผล",
} as const;
export type Grade = keyof typeof grades;
export type StatsFixture = {
  id: number;
  league: string;
  home: string;
  away: string;
  kickoff: string | null;
  status: string;
  result: Pick | null;
};
export type StatsRow = {
  code: string;
  name: string;
  total: number;
  won: number;
  lost: number;
  pending: number;
  void: number;
  choice: Pick | null;
  grade: Grade | null;
};
export type StatsFilter = {
  search: string;
  choice: Pick | "";
  grade: Grade | "";
};
export function filterStats(rows: StatsRow[], filter: StatsFilter) {
  const text = filter.search.trim().toLowerCase();
  return rows.filter(
    r =>
      (!text || (r.name + " " + r.code).toLowerCase().includes(text)) &&
      (!filter.choice || r.choice === filter.choice) &&
      (!filter.grade || r.grade === filter.grade)
  );
}
export function accuracy(row: StatsRow) {
  const n = row.won + row.lost;
  return n ? ((100 * row.won) / n).toFixed(1) + "%" : "—";
}
export function predictionText(
  m: { home: string; away: string },
  choice: Pick
) {
  return choice === "draw"
    ? "เสมอ"
    : (choice === "home_win" ? m.home : m.away) + " ชนะ";
}
export function fixtureTime(iso: string | null) {
  return iso
    ? new Date(iso).toLocaleString("th-TH", {
        timeZone: "Asia/Bangkok",
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "รอกำหนดเวลา";
}

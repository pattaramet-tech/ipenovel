export type SportsPrediction = "home_win" | "draw" | "away_win";

type MatchOverview = {
  id: number;
  status: string;
  result?: string | null;
  competitionId?: number | null;
  competitionName?: string | null;
  competitionCode?: string | null;
  competitionLogoImageUrl?: string | null;
  leagueName?: string | null;
  matchStartAt?: string | Date | null;
  voteDeadlineAt?: string | Date | null;
};

export const scheduleOrder = ["soon", "upcoming", "unconfirmed", "finished", "cancelled"] as const;
export type ScheduleState = typeof scheduleOrder[number];
export const scheduleLabels: Record<ScheduleState, string> = {
  soon: "ใกล้แข่ง",
  upcoming: "โปรแกรมถัดไป",
  unconfirmed: "รอยืนยันสถานะแข่ง",
  finished: "ประกาศผลแล้ว",
  cancelled: "ยกเลิก",
};

function timestamp(value: string | Date | null | undefined) {
  if (!value) return Number.NaN;
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

export function scheduleState(match: MatchOverview, now: number): ScheduleState {
  if (match.status === "cancelled") return "cancelled";
  if (match.status === "settled" && match.result) return "finished";
  const delta = timestamp(match.matchStartAt) - now;
  if (!Number.isFinite(delta) || delta <= 0) return "unconfirmed";
  return delta <= 24 * 60 * 60_000 ? "soon" : "upcoming";
}

export function isVotingOpen(match: MatchOverview, now: number) {
  return match.status === "open" && timestamp(match.voteDeadlineAt) > now;
}

export function competitionKey(match: MatchOverview) {
  if (match.competitionId != null) return `competition:${match.competitionId}`;
  const name = (match.competitionName || match.leagueName || "").trim().toLowerCase();
  return name ? `legacy:${name}` : "unassigned";
}

export function competitionLabel(match: MatchOverview) {
  return match.competitionName?.trim() || match.leagueName?.trim() || "ไม่ระบุรายการ";
}

export function scheduleSections<T extends MatchOverview>(
  matches: readonly T[], league: string, filter: ScheduleState | "all", now: number
) {
  return scheduleOrder.filter(state => filter === "all" || state === filter).map(state => ({
    state,
    matches: matches.filter(match =>
      match.status !== "draft" &&
      (league === "all" || competitionKey(match) === league) &&
      scheduleState(match, now) === state
    ).sort((a, b) => {
      const ta = timestamp(a.matchStartAt);
      const tb = timestamp(b.matchStartAt);
      const descending = state === "finished" || state === "cancelled";
      return (descending ? (tb || -Infinity) - (ta || -Infinity) : (ta || Infinity) - (tb || Infinity)) || a.id - b.id;
    }),
  })).filter(section => section.matches.length);
}

const bangkokDateTime = new Intl.DateTimeFormat("th-TH", {
  timeZone: "Asia/Bangkok", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function displayBangkokTime(value: string | Date | null | undefined) {
  const time = timestamp(value);
  return Number.isFinite(time) ? bangkokDateTime.format(time) : "ไม่ระบุเวลา";
}

// Thailand uses UTC+07:00 year-round. Use an explicit offset rather than the admin's browser timezone.
export function bangkokInput(value: string | Date | null | undefined) {
  const time = timestamp(value);
  return Number.isFinite(time) ? new Date(time + 7 * 60 * 60_000).toISOString().slice(0, 16) : "";
}

export function parseBangkokInput(value: string) {
  const input = value.trim().replace(" ", "T");
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/i.exec(input);
  if (!match) return undefined;
  const [, minute, seconds, zone] = match;
  const check = new Date(`${minute}:${seconds || "00"}Z`);
  if (!Number.isFinite(check.getTime()) || check.toISOString().slice(0, 19) !== `${minute}:${seconds || "00"}`) return undefined;
  const parsed = new Date(zone ? input : `${input}+07:00`);
  return Number.isFinite(parsed.getTime()) ? parsed : undefined;
}

export function predictionLabel(match: { homeTeamName: string; awayTeamName: string }, result: SportsPrediction) {
  return result === "draw" ? "เสมอ" : `${result === "home_win" ? match.homeTeamName : match.awayTeamName} ชนะ`;
}

export function fixtureIdentity(competitionId: string | number, home: number, away: number, at: Date | string) {
  return `${competitionId}/${home}/${away}/${timestamp(at)}`;
}

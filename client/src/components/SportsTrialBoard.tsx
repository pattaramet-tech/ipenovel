import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Eye,
  Loader2,
  ShieldAlert,
  Trophy,
} from "lucide-react";

type Prediction = "home_win" | "away_win" | "draw";

type Board = {
  season: number;
  halted: boolean;
  stale: boolean;
  version: number;
  updated: number;
  active: boolean;
  clubs: { league: string; id: number; name: string; blocked: boolean }[];
  rows: {
    id: number;
    league: string;
    day: number | null;
    home: string;
    away: string;
    kick: string;
    status: string;
    score: string | null;
    prediction: string | null;
    result: string | null;
    reward: string | null;
    preview: boolean;
    provider: string;
  }[];
};

type SportsTrialBoardProps = {
  board: Board;
  admin: boolean;
  onVote?: (id: number, prediction: Prediction) => void;
  onToggle?: (league: string, id: number) => void;
  onActivate?: () => void;
  busy: boolean;
};

const leagues = ["PL", "PD", "BL1", "SA", "FL1", "CL"];

const leagueNames: Record<string, string> = {
  PL: "พรีเมียร์ลีก",
  PD: "ลาลีกา",
  BL1: "บุนเดสลีกา",
  SA: "เซเรีย อา",
  FL1: "ลีกเอิง",
  CL: "แชมเปียนส์ลีก",
};

const statusLabels: Record<string, string> = {
  open: "เปิดโหวต",
  paused: "พักโหวต",
  voted: "โหวตแล้ว",
  draft: "ฉบับร่าง",
  closed: "ปิดโหวต",
  settled: "สรุปผลแล้ว",
  cancelled: "ยกเลิก",
};

const statusStyles: Record<string, string> = {
  paused: "bg-amber-500/15 text-amber-200 ring-amber-500/30",
  voted: "bg-sky-500/15 text-sky-300 ring-sky-500/30",
  open: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30",
  draft: "bg-slate-500/15 text-slate-300 ring-slate-500/30",
  closed: "bg-amber-500/15 text-amber-300 ring-amber-500/30",
  settled: "bg-sky-500/15 text-sky-300 ring-sky-500/30",
  cancelled: "bg-rose-500/15 text-rose-300 ring-rose-500/30",
};

const providerLabels: Record<string, string> = {
  REVIEW: "ข้อมูลเปลี่ยน รอตรวจสอบ",
  SCHEDULED: "รอยืนยันเวลา",
  MISSING: "ไม่พบข้อมูลล่าสุด",
  POSTPONED: "ผู้ให้บริการ: เลื่อนแข่ง",
  SUSPENDED: "ผู้ให้บริการ: พักการแข่งขัน",
  CANCELLED: "ผู้ให้บริการ: ยกเลิก",
};

const predictionLabels: Record<Prediction, string> = {
  home_win: "เจ้าบ้านชนะ",
  away_win: "ทีมเยือนชนะ",
  draw: "เสมอ",
};

const providerFlags = new Set([
  "SCHEDULED",
  "REVIEW",
  "MISSING",
  "POSTPONED",
  "SUSPENDED",
  "CANCELLED",
]);

const bangkok = (v: string | number) =>
  new Date(v).toLocaleString("th-TH", {
    timeZone: "Asia/Bangkok",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

// โหวตได้เฉพาะก่อนเตะ 30 นาที (เวลาประเทศไทย)
const beforeCutoff = (kick: string) =>
  Number.isFinite(Date.parse(kick)) &&
  Date.now() < Date.parse(kick) - 30 * 60 * 1000;

export function SportsTrialBoard({
  board,
  admin,
  onVote,
  onToggle,
  onActivate,
  busy,
}: SportsTrialBoardProps) {
  const [league, setLeague] = useState("all");
  const [day, setDay] = useState("all");
  const [tab, setTab] = useState<"all" | "mine" | "rewards">("all");
  const [page, setPage] = useState(0);
  const [pending, setPending] = useState<{
    id: number;
    pick: Prediction;
  } | null>(null);
  const [openLeagues, setOpenLeagues] = useState<string[]>([]);
  const [confirmActivate, setConfirmActivate] = useState(false);

  useEffect(() => {
    setConfirmActivate(false);
    setPending(null);
  }, [
    board.version,
    board.stale,
    board.halted,
    board.active,
    tab,
    league,
    day,
    page,
  ]);
  const locked = busy || board.stale || board.halted;

  const days = Array.from(
    new Set(
      board.rows
        .filter(r => league === "all" || r.league === league)
        .map(r => r.day)
        .filter((d): d is number => d !== null)
    )
  ).sort((a, b) => a - b);

  const filtered = board.rows.filter(r => {
    if (league !== "all" && r.league !== league) return false;
    if (day !== "all" && String(r.day ?? "") !== day) return false;
    if (tab === "mine" && !r.prediction) return false;
    if (tab === "rewards" && !r.reward) return false;
    return true;
  });

  const perPage = 8;
  const pages = Math.max(1, Math.ceil(filtered.length / perPage));
  const safePage = Math.min(page, pages - 1);
  const slice = filtered.slice(
    safePage * perPage,
    safePage * perPage + perPage
  );

  const pendingCount = board.rows.filter(r => r.preview).length;
  const pendingLeagues = Array.from(
    new Set(board.rows.filter(r => r.preview).map(r => r.league))
  );
  const blockedCount = board.clubs.filter(c => c.blocked).length;

  const pickFilters = (next: string) => {
    setLeague(next);
    setDay("all");
    setPage(0);
  };
  const pickDay = (next: string) => {
    setDay(next);
    setPage(0);
  };
  const pickTab = (next: "all" | "mine" | "rewards") => {
    setTab(next);
    setPage(0);
  };

  const canVote = (row: Board["rows"][number]) =>
    board.active &&
    !admin &&
    !!onVote &&
    row.status === "open" &&
    !row.preview &&
    !row.prediction &&
    !board.stale &&
    !board.halted &&
    row.provider === "TIMED" &&
    beforeCutoff(row.kick);

  const toggleLeague = (code: string) =>
    setOpenLeagues(prev =>
      prev.includes(code) ? prev.filter(c => c !== code) : [...prev, code]
    );

  return (
    <section className="mx-auto w-full min-w-0 max-w-6xl space-y-4 rounded-2xl bg-slate-950 p-3 text-slate-100 sm:p-4">
      {/* แบนเนอร์กำกับชัดเจนว่าเป็นการจำลอง */}
      <div className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-200 ring-1 ring-amber-500/20">
        <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden />
        <p className="text-xs font-semibold sm:text-sm">
          Simulation · ใช้โปรแกรมแข่งจาก Football-Data.org
          โหวตและรางวัลจำลองเท่านั้น ไม่มีการหักคะแนนจริง
        </p>
      </div>

      {/* ส่วนหัวกระดาน */}
      <header className="rounded-xl border border-slate-700/60 bg-slate-900/70 p-3 sm:p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Trophy className="h-5 w-5 text-sky-400" aria-hidden />
          <h2 className="text-base font-bold sm:text-lg">
            กระดานทดลองทำนายฟุตบอล
          </h2>
          <span className="rounded-full bg-slate-800 px-2 py-0.5 text-xs text-slate-300 ring-1 ring-slate-600">
            ฤดูกาล {board.season}
          </span>
          {board.active && (board.stale || board.halted) ? (
            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-200">
              ระงับการรับโหวตชั่วคราว
            </span>
          ) : board.active ? (
            <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-300 ring-1 ring-emerald-500/30">
              เปิดใช้งาน
            </span>
          ) : (
            <span className="rounded-full bg-slate-500/15 px-2 py-0.5 text-xs text-slate-300 ring-1 ring-slate-500/30">
              ยังไม่เปิดใช้งาน
            </span>
          )}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1">
            <Clock className="h-3.5 w-3.5" aria-hidden />
            อัปเดต {bangkok(board.updated)} (เวลากรุงเทพฯ) · รอบข้อมูล v
            {board.version}
          </span>
          <span>รายการทั้งหมด {board.rows.length} คู่</span>
        </div>
        {(board.halted || board.stale) && (
          <div className="mt-2 space-y-1">
            {board.halted && (
              <p className="flex items-center gap-1.5 rounded-md bg-rose-500/10 px-2 py-1 text-xs font-semibold text-rose-300 ring-1 ring-rose-500/30">
                <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
                ระบบหยุดฉุกเฉิน ปิดการโหวตและการจัดรายการชั่วคราว
              </p>
            )}
            {board.stale && !board.halted && (
              <p className="flex items-center gap-1.5 rounded-md bg-amber-500/10 px-2 py-1 text-xs font-semibold text-amber-300 ring-1 ring-amber-500/30">
                <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
                ข้อมูลการแข่งขันยังไม่เป็นปัจจุบัน ดูรายละเอียดได้
                แต่ต้องรอข้อมูลใหม่ก่อนโหวต
              </p>
            )}
          </div>
        )}
      </header>

      {/* ตัวกรอง */}
      <div className="flex flex-wrap items-center gap-2">
        <label className="sr-only" htmlFor="stb-league">
          กรองลีก
        </label>
        <select
          id="stb-league"
          className="rounded-md border border-slate-600 bg-slate-800 px-2 py-1.5 text-xs text-slate-100"
          value={league}
          onChange={e => pickFilters(e.target.value)}
        >
          <option value="all">ทุกลีก</option>
          {leagues.map(code => (
            <option key={code} value={code}>
              {leagueNames[code] ?? code}
            </option>
          ))}
        </select>
        <label className="sr-only" htmlFor="stb-season">
          กรองฤดูกาล
        </label>
        <select
          id="stb-season"
          className="rounded-md border border-slate-600 bg-slate-800 px-2 py-1.5 text-xs text-slate-100"
          value={String(board.season)}
          onChange={() => {
            /* ฤดูกาลเดียวในกระดานจำลองนี้ */
          }}
        >
          <option value={String(board.season)}>ฤดูกาล {board.season}</option>
        </select>
        <label className="sr-only" htmlFor="stb-day">
          กรองแมตช์เดย์
        </label>
        <select
          id="stb-day"
          className="rounded-md border border-slate-600 bg-slate-800 px-2 py-1.5 text-xs text-slate-100"
          value={day}
          onChange={e => pickDay(e.target.value)}
        >
          <option value="all">ทุกรอบ</option>
          {days.map(d => (
            <option key={d} value={String(d)}>
              รอบ {d}
            </option>
          ))}
        </select>
        <div className="ml-auto flex rounded-lg bg-slate-800 p-0.5 text-xs ring-1 ring-slate-600">
          {(
            [
              ["all", "ทั้งหมด"],
              ["mine", "โหวตของฉัน"],
              ["rewards", "รางวัลจำลอง"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                tab === key
                  ? "bg-sky-500/20 text-sky-200"
                  : "text-slate-400 hover:text-slate-200"
              }`}
              onClick={() => pickTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* แผงผู้ดูแล */}
      {admin && (
        <div className="space-y-3 rounded-xl border border-sky-800/60 bg-slate-900/70 p-3 sm:p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-bold text-sky-300">
              แผงผู้ดูแล (จำลอง)
            </h3>
            <span className="rounded-full bg-slate-800 px-2 py-0.5 text-xs text-slate-300 ring-1 ring-slate-600">
              รอตรวจ {pendingCount} รายการ
            </span>
            <span className="rounded-full bg-slate-800 px-2 py-0.5 text-xs text-slate-300 ring-1 ring-slate-600">
              ทีมที่ถูกบล็อก {blockedCount} ทีม
            </span>
            {locked && (
              <span className="rounded-full bg-rose-500/10 px-2 py-0.5 text-xs text-rose-300 ring-1 ring-rose-500/30">
                การดำเนินการถูกปิดชั่วคราว
              </span>
            )}
          </div>

          {/* ส่วนจับคู่รหัสผู้ให้บริการ */}
          <div className="space-y-2">
            <p className="text-xs text-slate-400">
              {board.active
                ? "ล็อกการจับคู่แล้ว แตะชื่อลีกเพื่อตรวจรหัสทีม"
                : "แตะชื่อลีกเพื่อตรวจหรือระงับรหัสทีมก่อนยืนยัน"}
            </p>
            {leagues.map(code => {
              const clubs = board.clubs.filter(c => c.league === code);
              if (clubs.length === 0) return null;
              const open = openLeagues.includes(code);
              return (
                <div
                  key={code}
                  className="rounded-lg border border-slate-700 bg-slate-800/40"
                >
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-semibold text-slate-200"
                    onClick={() => toggleLeague(code)}
                    aria-expanded={open}
                  >
                    <ChevronDown
                      className={`h-3.5 w-3.5 transition ${
                        open ? "" : "-rotate-90"
                      }`}
                      aria-hidden
                    />
                    {leagueNames[code] ?? code}
                    <span className="ml-auto text-slate-400">
                      {clubs.length} ทีม · บล็อก{" "}
                      {clubs.filter(c => c.blocked).length}
                    </span>
                  </button>
                  {open && (
                    <ul className="divide-y divide-slate-700/60 border-t border-slate-700/60">
                      {clubs.map(club => (
                        <li
                          key={`${code}-${club.id}`}
                          className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs"
                        >
                          <span className="font-mono text-slate-500">
                            #{club.id}
                          </span>
                          <span className="text-slate-200">{club.name}</span>
                          {club.blocked && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/10 px-2 py-0.5 text-rose-300 ring-1 ring-rose-500/30">
                              <Ban className="h-3 w-3" aria-hidden />
                              บล็อกอยู่
                            </span>
                          )}
                          <button
                            type="button"
                            className="ml-auto rounded-md px-2 py-1 font-semibold text-slate-300 ring-1 ring-slate-600 transition hover:bg-slate-700/60 disabled:cursor-not-allowed disabled:opacity-40"
                            disabled={locked || board.active || !onToggle}
                            onClick={() => onToggle?.(code, club.id)}
                          >
                            {club.blocked ? "ปลดบล็อก" : "บล็อกทีม"}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>

          {/* ส่วนอนุมัติรายการตัวอย่าง */}
          {!board.active && (
            <div className="rounded-lg border border-slate-700 bg-slate-800/40 p-3">
              <p className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <Eye className="h-3.5 w-3.5" aria-hidden />
                รายการตัวอย่างที่รออนุมัติ
              </p>
              <p className="mt-1 text-xs text-slate-400">
                {pendingCount > 0
                  ? `พบ ${pendingCount} คู่จาก ${pendingLeagues.length} ลีก ที่ระบบจะเพิ่มอัตโนมัติเมื่อกดยืนยัน พร้อมจำลองผลจบแล้วสูงสุด 20 คู่ และโหวตตัวอย่าง 3 รายต่อคู่`
                  : "ไม่มีรายการตัวอย่างรอการอนุมัติ"}
              </p>
              {pendingCount > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {pendingLeagues.map(code => (
                    <span
                      key={code}
                      className="rounded-full bg-slate-700/60 px-2 py-0.5 text-xs text-slate-300"
                    >
                      {leagueNames[code] ?? code}
                    </span>
                  ))}
                </div>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                {!confirmActivate ? (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-40"
                    disabled={locked || !onActivate || pendingCount === 0}
                    onClick={() => setConfirmActivate(true)}
                  >
                    <Eye className="h-3.5 w-3.5" aria-hidden />
                    เพิ่มคู่ตามตัวอย่างและเปิดอัตโนมัติ
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
                      disabled={locked || !onActivate}
                      onClick={() => {
                        setConfirmActivate(false);
                        onActivate?.();
                      }}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
                      ยืนยันเพิ่ม {pendingCount} คู่ (จำลอง)
                    </button>
                    <button
                      type="button"
                      className="rounded-md px-3 py-1.5 text-xs font-semibold text-slate-300 ring-1 ring-slate-600 transition hover:bg-slate-700/60"
                      onClick={() => setConfirmActivate(false)}
                    >
                      ยกเลิก
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* การ์ดแมตช์ */}
      {slice.length === 0 ? (
        <p className="rounded-xl border border-slate-700/60 bg-slate-900/70 p-6 text-center text-sm text-slate-400">
          ไม่พบรายการที่ตรงกับตัวกรอง
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {slice.map(row => {
            const votable = canVote(row);
            const validKick = Number.isFinite(Date.parse(row.kick));
            const displayStatus =
              row.status !== "open"
                ? row.status
                : row.prediction && !admin
                  ? "voted"
                  : !validKick || row.provider !== "TIMED"
                    ? "paused"
                    : !beforeCutoff(row.kick)
                      ? "closed"
                      : board.stale ||
                          board.halted ||
                          row.preview ||
                          !board.active
                        ? "paused"
                        : "open";
            const confirming = pending !== null && pending.id === row.id;
            return (
              <article
                key={row.id}
                className="flex flex-col gap-2 rounded-xl border border-slate-700/60 bg-slate-900/70 p-3 text-xs"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded-full bg-slate-800 px-2 py-0.5 text-slate-300 ring-1 ring-slate-600">
                    {leagueNames[row.league] ?? row.league}
                    {row.day !== null ? ` · รอบ ${row.day}` : ""}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-semibold ring-1 ${
                      statusStyles[displayStatus] ??
                      "bg-slate-500/15 text-slate-300 ring-slate-500/30"
                    }`}
                  >
                    {row.status === "closed" && row.provider === "FINISHED"
                      ? "รอยืนยันผล"
                      : (statusLabels[displayStatus] ?? displayStatus)}
                  </span>
                  {row.preview && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/10 px-2 py-0.5 text-sky-300 ring-1 ring-sky-500/30">
                      <Eye className="h-3 w-3" aria-hidden />
                      ตัวอย่าง
                    </span>
                  )}
                  {providerFlags.has(row.provider) && (
                    <span className="rounded-full bg-amber-500/10 px-2 py-0.5 font-semibold text-amber-300 ring-1 ring-amber-500/30">
                      {providerLabels[row.provider]}
                    </span>
                  )}
                </div>

                <details className="group">
                  <summary className="list-none cursor-pointer rounded-md focus-visible:outline-2 focus-visible:outline-sky-400">
                    <span className="flex items-center justify-between gap-2">
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-semibold text-slate-100">
                          {row.home}
                        </span>
                        <span className="block truncate text-sm font-semibold text-slate-100">
                          {row.away}
                        </span>
                      </span>
                      <span className="shrink-0 text-right">
                        {row.score ? (
                          <span className="rounded-md bg-slate-800 px-2 py-1 font-mono text-sm font-bold text-slate-100 ring-1 ring-slate-600">
                            {row.score}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-slate-400">
                            <Clock className="h-3.5 w-3.5" aria-hidden />
                            {Number.isFinite(Date.parse(row.kick))
                              ? bangkok(row.kick)
                              : "—"}
                          </span>
                        )}
                      </span>
                    </span>
                    <span className="mt-1 flex items-center gap-1 py-1 text-sky-300">
                      ดูรายละเอียด
                      <ChevronDown
                        className="size-4 group-open:rotate-180"
                        aria-hidden
                      />
                    </span>
                  </summary>
                  <div className="space-y-1 rounded-lg bg-slate-800/70 p-2 text-slate-200">
                    <p className="break-words font-semibold">
                      {row.home} พบ {row.away}
                    </p>
                    {validKick && <p>เตะ {bangkok(row.kick)} น. (เวลาไทย)</p>}
                    {validKick && row.provider === "TIMED" && !row.result && (
                      <p>
                        ปิดโหวต {bangkok(Date.parse(row.kick) - 30 * 60 * 1000)}{" "}
                        น.
                      </p>
                    )}
                    {votable && <p>เลือกผลด้านล่าง แล้วกดยืนยัน</p>}
                    {displayStatus === "paused" && (
                      <p>
                        {board.halted
                          ? "ผู้ดูแลหยุดระบบชั่วคราว"
                          : board.stale
                            ? "รอข้อมูลล่าสุดก่อนเปิดรับโหวต"
                            : row.preview
                              ? "ยังไม่ได้เปิดสนาม"
                              : "รอยืนยันข้อมูลการแข่งขัน"}
                      </p>
                    )}
                  </div>
                </details>
                {(row.prediction || row.result || row.reward) && (
                  <div className="space-y-1 border-t border-slate-700/60 pt-2 text-slate-300">
                    {row.prediction && (
                      <p>
                        โหวตของฉัน:{" "}
                        <span className="font-semibold text-sky-300">
                          {predictionLabels[row.prediction as Prediction] ??
                            row.prediction}
                        </span>
                      </p>
                    )}
                    {row.result && (
                      <p>
                        ผลการแข่งขัน ·{" "}
                        {predictionLabels[row.result as Prediction] ??
                          "รอตรวจสอบ"}
                        {row.prediction && (
                          <strong
                            className={
                              row.prediction === row.result
                                ? "text-emerald-300"
                                : "text-rose-300"
                            }
                          >
                            {row.prediction === row.result
                              ? " · ทายถูก"
                              : " · ทายผิด"}
                          </strong>
                        )}
                      </p>
                    )}
                    {row.reward && (
                      <p className="text-emerald-300">
                        รางวัลจำลอง: {row.reward}
                      </p>
                    )}
                  </div>
                )}
                {votable && (
                  <div className="space-y-2 border-t border-slate-700/60 pt-2">
                    {!confirming ? (
                      <div className="grid grid-cols-3 gap-1.5">
                        {(["home_win", "away_win", "draw"] as const).map(
                          pick => (
                            <button
                              key={pick}
                              type="button"
                              className="min-h-10 rounded-md bg-slate-800 px-1 py-1.5 text-center font-semibold text-slate-200 ring-1 ring-slate-600 transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
                              disabled={busy}
                              onClick={() => setPending({ id: row.id, pick })}
                            >
                              {predictionLabels[pick]}
                            </button>
                          )
                        )}
                      </div>
                    ) : (
                      <div className="space-y-1.5 rounded-md bg-slate-800/70 p-2 ring-1 ring-slate-600">
                        <p className="text-slate-200">
                          ยืนยันโหวต{" "}
                          <span className="font-semibold text-sky-300">
                            {predictionLabels[pending.pick]}
                          </span>{" "}
                          สำหรับ {row.home} vs {row.away}? (จำลอง ไม่มีผลจริง)
                        </p>
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-emerald-600 px-2 py-1.5 font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
                            disabled={busy}
                            onClick={() => {
                              if (!canVote(row) || busy) return;
                              const pick = pending.pick;
                              setPending(null);
                              onVote?.(row.id, pick);
                            }}
                          >
                            {busy ? (
                              <Loader2
                                className="h-3.5 w-3.5 animate-spin"
                                aria-hidden
                              />
                            ) : (
                              <CheckCircle2
                                className="h-3.5 w-3.5"
                                aria-hidden
                              />
                            )}
                            ยืนยัน
                          </button>
                          <button
                            type="button"
                            className="rounded-md px-2 py-1.5 font-semibold text-slate-300 ring-1 ring-slate-600 transition hover:bg-slate-700/60"
                            disabled={busy}
                            onClick={() => setPending(null)}
                          >
                            ยกเลิก
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {/* แบ่งหน้า */}
      {pages > 1 && (
        <nav className="flex items-center justify-center gap-2 text-xs text-slate-300">
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 ring-1 ring-slate-600 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            disabled={safePage === 0}
            onClick={() => setPage(safePage - 1)}
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
            ก่อนหน้า
          </button>
          <span>
            หน้า {safePage + 1} / {pages}
          </span>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 ring-1 ring-slate-600 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            disabled={safePage >= pages - 1}
            onClick={() => setPage(safePage + 1)}
          >
            ถัดไป
            <ChevronRight className="h-3.5 w-3.5" aria-hidden />
          </button>
        </nav>
      )}
    </section>
  );
}

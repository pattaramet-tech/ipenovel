import { useEffect, useState } from "react";
import { SportsLogo } from "./SportsLogo";
import {
  predictionText,
  type Pick,
  type StatsFixture,
} from "@shared/sportsStats";
const rounds: Record<string, string> = {
  PLAYOFFS: "เพลย์ออฟน็อกเอาต์",
  PLAY_OFF_ROUND: "เพลย์ออฟน็อกเอาต์",
  LAST_16: "รอบ 16 ทีมสุดท้าย",
  ROUND_OF_16: "รอบ 16 ทีมสุดท้าย",
  QUARTER_FINALS: "รอบ 8 ทีมสุดท้าย",
  SEMI_FINALS: "รอบรองชนะเลิศ",
  FINAL: "รอบชิงชนะเลิศ",
};
export type Entry = Omit<StatsFixture, "result"> & {
  result: string | null;
  title?: string;
  day?: number | null;
  stage?: string | null;
  leg?: number | null;
  leagueCode?: string;
  homeLogo?: string;
  awayLogo?: string;
  leagueLogo?: string;
  prediction: string | null;
  score?: string | null;
  reward?: string | null;
  provider?: string;
  cost?: number;
  coupon?: string;
  deadline?: string;
  open: boolean;
  lockReason?: string;
  won?: boolean;
  lost?: boolean;
  insufficient?: boolean;
  preview?: boolean;
};
export function stageLabel(r: Entry) {
  const cup = /^(CL|UCL)$/i.test(r.leagueCode || "");
  if (cup && !r.stage && r.day) return "รอยืนยันรอบ";
  if (cup && r.stage && Object.prototype.hasOwnProperty.call(rounds, r.stage))
    return (
      rounds[r.stage] +
      (r.stage !== "FINAL" && (r.leg === 1 || r.leg === 2)
        ? " · " + (r.leg === 1 ? "นัดแรก" : "นัดที่สอง")
        : "")
    );
  if (
    cup &&
    r.stage &&
    !["REGULAR_SEASON", "LEAGUE_STAGE", "LEAGUE_PHASE", "GROUP_STAGE"].includes(
      r.stage
    )
  )
    return "รอยืนยันรอบ";
  return r.day
    ? (cup
        ? r.stage === "GROUP_STAGE"
          ? "รอบแบ่งกลุ่ม · "
          : "ลีกเฟส · "
        : "") +
        "นัดที่ " +
        r.day
    : "";
}
const date = (n: number) =>
  new Date(n).toLocaleDateString("th-TH", {
    timeZone: "Asia/Bangkok",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
const time = (n: number) =>
  new Date(n).toLocaleTimeString("th-TH", {
    timeZone: "Asia/Bangkok",
    hour: "2-digit",
    minute: "2-digit",
  });
const detail = (kick: string) =>
  new Date(kick).toLocaleString("th-TH", {
    timeZone: "Asia/Bangkok",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
const input =
  "rounded-lg bg-card border text-card-foreground text-sm px-3 min-h-11 min-w-0";
const button =
  input +
  " hover:bg-muted aria-pressed:bg-primary aria-pressed:text-primary-foreground";
const labels = ["นัดที่จะถึง", "จบแล้ว", "ทายถูก", "ทั้งหมด"];
function state(r: Entry, now: number) {
  if (r.status === "cancelled" || r.provider === "CANCELLED") return "ยกเลิก";
  if (r.provider === "POSTPONED") return "เลื่อนแข่ง";
  if (r.provider === "SUSPENDED") return "ระงับแข่ง";
  if (r.status === "settled" && r.result) return "จบแล้ว";
  if (["REVIEW", "MISSING", "SCHEDULED"].includes(r.provider || ""))
    return "รอตรวจสอบ";
  if (r.provider === "FINISHED") return "รอยืนยันผล";
  if (r.prediction) return "โหวตแล้ว";
  if (r.preview) return "ตัวอย่าง";
  if (r.status === "draft") return "ยังไม่เปิด";
  if (r.open) return "เปิดโหวต";
  if (r.lockReason) return r.lockReason;
  return r.kickoff && Date.parse(r.kickoff) <= now ? "รอยืนยันผล" : "ปิดโหวต";
}
function rank(r: Entry, now: number) {
  if (
    r.status === "cancelled" ||
    ["CANCELLED", "POSTPONED", "SUSPENDED", "MISSING", "REVIEW"].includes(
      r.provider || ""
    )
  )
    return 3;
  if (r.status === "settled" || r.provider === "FINISHED") return 2;
  return r.kickoff && Date.parse(r.kickoff) > now ? 0 : 1;
}
export function SportsFixtures({
  rows,
  now,
  sim = false,
  busy = false,
  onPick,
  version = 0,
  initialAll = false,
  filtered = false,
}: {
  rows: Entry[];
  now: number;
  sim?: boolean;
  busy?: boolean;
  onPick: (id: number, p: Pick) => void;
  version?: number;
  initialAll?: boolean;
  filtered?: boolean;
}) {
  const [tab, choose] = useState(initialAll ? 3 : 0),
    [search, find] = useState(""),
    [group, groupBy] = useState(false),
    [mine, onlyMine] = useState(false),
    [prize, onlyPrize] = useState(false),
    [league, pickLeague] = useState(""),
    [day, pickDay] = useState(""),
    [limit, show] = useState(24);
  const [ask, confirm] = useState<{
    id: number;
    pick: Pick;
    version: number;
  } | null>(null);
  useEffect(() => {
    confirm(null);
    show(24);
  }, [tab, search, group, mine, prize, league, day]);
  const leagues = Array.from(new Set(rows.map(r => r.league)));
  const dates = Array.from(
    new Set(
      rows
        .filter(r => !league || r.league === league)
        .map(stageLabel)
        .filter(Boolean)
    )
  ).sort((a, b) => a.localeCompare(b, "th", { numeric: true }));
  const list = rows.filter(
    r =>
      (!league || r.league === league) &&
      (!day || stageLabel(r) === day) &&
      (!mine || r.prediction) &&
      (!prize || r.reward) &&
      [r.home, r.away, r.league, r.leagueCode, r.title]
        .join(" ")
        .toLowerCase()
        .includes(search.trim().toLowerCase())
  );
  const sets = [
    list.filter(r => rank(r, now) === 0),
    list.filter(r => rank(r, now) === 2),
    list.filter(r => rank(r, now) === 2 && r.won),
    list,
  ];
  const stamp = (r: Entry) => Date.parse(r.kickoff || "") || 0;
  const sorted = sets[tab]
    .slice()
    .sort(
      (a, b) =>
        rank(a, now) - rank(b, now) ||
        (rank(a, now) === 2 ? -1 : 1) * (stamp(a) - stamp(b)) ||
        a.league.localeCompare(b.league) ||
        a.id - b.id
    );
  const groups = new Map<string, Entry[]>();
  for (const r of sorted.slice(0, limit)) {
    const key =
      rank(r, now) +
      ":" +
      (stamp(r) ? date(stamp(r)) : "รอเวลาแข่ง") +
      (group ? ":" + r.league : "");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  return (
    <div className="space-y-4 text-foreground">
      {!filtered && (
        <div className="flex flex-wrap gap-1">
          {labels.map((l, i) => (
            <button
              key={l}
              type="button"
              className={button + " grow !px-2"}
              aria-pressed={i === tab}
              onClick={() => choose(i)}
            >
              {l} <small className="hidden sm:inline">{sets[i].length}</small>
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {sim && (
          <select
            className={input + " flex-auto"}
            aria-label="กรองลีก"
            value={league}
            onChange={e => {
              pickLeague(e.target.value);
              pickDay("");
            }}
          >
            <option value="">ทุกลีก</option>
            {leagues.map(l => (
              <option key={l}>{l}</option>
            ))}
          </select>
        )}
        {dates.length > 0 && (
          <select
            className={input + " max-w-full flex-auto"}
            aria-label="เลือกนัด"
            value={day}
            onChange={e => pickDay(e.target.value)}
          >
            <option value="">ทุกนัด</option>
            {dates.map(d => (
              <option key={d}>{d}</option>
            ))}
          </select>
        )}
        <input
          className={input + " w-32 grow"}
          type="search"
          aria-label="ค้นหาทีม"
          value={search}
          placeholder="ค้นหาทีม"
          onChange={e => find(e.target.value)}
        />
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={mine}
            onChange={e => onlyMine(e.target.checked)}
          />
          เฉพาะที่ฉันโหวต
        </label>
        {sim && (
          <button
            type="button"
            className={button}
            aria-pressed={prize}
            onClick={() => {
              onlyPrize(!prize);
              choose(prize ? 0 : 3);
            }}
          >
            รางวัลจำลอง
          </button>
        )}
        {[false, true].map(v => (
          <button
            type="button"
            className={button}
            aria-pressed={v === group}
            key={String(v)}
            onClick={() => groupBy(v)}
          >
            {v ? "แยกลีก" : "ตามเวลา"}
          </button>
        ))}
      </div>
      {!sorted.length && (
        <div className="rounded-xl border bg-card p-5 text-center">
          ไม่มีคู่ตรงกับตัวกรอง{" "}
          <button
            className={button}
            onClick={() => {
              choose(3);
              pickDay("");
              pickLeague("");
              find("");
              onlyMine(false);
              onlyPrize(false);
            }}
          >
            ดูทุกคู่
          </button>
        </div>
      )}
      {Array.from(groups, ([key, ms]) => (
        <section key={key}>
          <h3 className="mb-2 font-semibold">
            {stamp(ms[0]) ? date(stamp(ms[0])) : "รอกำหนดเวลา"} · เวลาไทย{" "}
            {group && " · " + ms[0].league}
          </h3>
          <div className="divide-y overflow-hidden rounded-xl border bg-card text-card-foreground">
            {ms.map(r => {
              const label = state(r, now),
                kick = stamp(r),
                pending =
                  ask?.id === r.id &&
                  ask.version === version &&
                  r.open &&
                  !r.prediction
                    ? ask
                    : null;
              return (
                <article key={r.id} className="p-3 sm:p-4">
                  <div className="grid items-center gap-3 lg:grid-cols-[90px_158px_minmax(0,1fr)_258px]">
                    <div className="flex items-center justify-between gap-1 lg:block">
                      <b className="text-lg tabular-nums">
                        {kick ? time(kick) : "—"}
                      </b>
                      <span
                        className={
                          "text-sm font-semibold lg:block " +
                          (r.open
                            ? "text-teal-700 dark:text-teal-300"
                            : "text-muted-foreground")
                        }
                      >
                        {label}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1 text-sm lg:block">
                      <span className="flex items-center gap-1">
                        {r.leagueLogo && (
                          <SportsLogo
                            src={r.leagueLogo}
                            label={r.league}
                            className="size-5"
                          />
                        )}
                        {r.league}
                      </span>
                      <span className="text-muted-foreground">
                        {stageLabel(r)}
                      </span>
                    </div>
                    <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-sm font-semibold sm:text-base">
                      <span className="flex min-w-0 items-center justify-end gap-1 text-right [overflow-wrap:anywhere]">
                        {r.home}
                        <SportsLogo
                          label={r.home}
                          src={r.homeLogo}
                          className="size-7"
                        />
                      </span>
                      <span className="text-sm text-muted-foreground">
                        {r.score || "VS"}
                      </span>
                      <span className="flex min-w-0 items-center gap-1 [overflow-wrap:anywhere]">
                        <SportsLogo
                          label={r.away}
                          src={r.awayLogo}
                          className="size-7"
                        />
                        {r.away}
                      </span>
                    </div>
                    {r.prediction ? (
                      <div className="rounded-lg border border-teal-500/25 bg-teal-500/10 p-2 text-center text-sm text-teal-900 dark:text-teal-200">
                        <b>
                          คุณเลือก {predictionText(r, r.prediction as Pick)}
                        </b>
                        <div>
                          {r.won
                            ? "✓ ทายถูก"
                            : r.lost
                              ? "ทายผิด"
                              : label === "ยกเลิก"
                                ? "ยกเลิก"
                                : label === "เลื่อนแข่ง" ||
                                    label === "ระงับแข่ง"
                                  ? label
                                  : rank(r, now) === 0
                                    ? "รอผลการแข่งขัน"
                                    : "รอยืนยันผล"}
                        </div>
                      </div>
                    ) : r.open ? (
                      <div className="grid grid-cols-3 gap-1">
                        {(["home_win", "draw", "away_win"] as const).map(
                          (pick, i) => (
                            <button
                              key={pick}
                              disabled={busy || r.insufficient}
                              className={button + " !px-1"}
                              type="button"
                              aria-pressed={pending?.pick === pick}
                              onClick={() =>
                                sim
                                  ? confirm({ id: r.id, pick, version })
                                  : onPick(r.id, pick)
                              }
                            >
                              {["เจ้าบ้านชนะ", "เสมอ", "ทีมเยือนชนะ"][i]}
                            </button>
                          )
                        )}
                      </div>
                    ) : (
                      <div className="text-center text-sm text-muted-foreground">
                        {r.result ? predictionText(r, r.result as Pick) : "—"}
                      </div>
                    )}
                  </div>
                  {pending && (
                    <div className="mt-2 flex flex-wrap items-center justify-end gap-2 rounded-lg bg-muted p-3 text-sm">
                      <b>โหวตจำลอง · {predictionText(r, pending.pick)}</b>
                      <button
                        className={button}
                        type="button"
                        onClick={() => confirm(null)}
                      >
                        ยกเลิก
                      </button>
                      <button
                        className={
                          button + " !bg-primary !text-primary-foreground"
                        }
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          confirm(null);
                          onPick(r.id, pending.pick);
                        }}
                      >
                        ยืนยัน
                      </button>
                    </div>
                  )}
                  {r.insufficient && r.open && (
                    <p className="text-xs text-red-600">คะแนนไม่เพียงพอ</p>
                  )}
                  <details className="mt-1 text-xs text-muted-foreground">
                    <summary className="cursor-pointer py-1">
                      <span>ดูรายละเอียด</span>{" "}
                      {sim
                        ? r.reward && " · " + r.reward
                        : " · ใช้ " + r.cost + " คะแนน · รางวัล " + r.reward}
                    </summary>
                    {r.title && <p>{r.title}</p>}
                    <p>
                      {r.home} พบ {r.away} ·{" "}
                      {kick ? detail(r.kickoff!) : "รอเวลาแข่ง"} เวลาไทย
                    </p>
                    {r.deadline && <p>ปิดโหวต {detail(r.deadline)}</p>}
                    {r.result && (
                      <p>ผลการแข่งขัน {predictionText(r, r.result as Pick)}</p>
                    )}
                    {r.coupon && <p>คูปอง {r.coupon}</p>}
                  </details>
                </article>
              );
            })}
          </div>
        </section>
      ))}
      {sorted.length > limit && (
        <button
          type="button"
          className={button + " w-full"}
          onClick={() => show(limit + 24)}
        >
          ดูเพิ่มอีก {Math.min(sorted.length - limit, 24)} คู่
        </button>
      )}
    </div>
  );
}

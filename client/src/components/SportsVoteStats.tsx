import { useState } from "react";
import { trpc } from "@/lib/trpc";
import {
  accuracy,
  filterStats,
  fixtureTime,
  grades,
  predictions,
  predictionText,
  type StatsFilter,
} from "@shared/sportsStats";
import { toast } from "sonner";
import { Download, RefreshCw } from "lucide-react";

const empty: StatsFilter = { search: "", choice: "", grade: "" };
const input =
  "min-h-11 min-w-0 max-w-full rounded-lg border bg-background px-3 text-sm text-foreground";
const button =
  input +
  " inline-flex items-center justify-center gap-2 hover:bg-muted disabled:opacity-50";
const pageSize = 40;
type Source = "catalog" | "simulation";
export function SportsVoteStats() {
  const [source, select] = useState<Source>("catalog");
  return (
    <section
      aria-label="สถิติโหวต"
      className="rounded-2xl border bg-card p-3 text-card-foreground sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-bold">สถิติการโหวต</h2>
        <div className="flex flex-wrap gap-2">
          {(["catalog", "simulation"] as const).map(s => (
            <button
              type="button"
              key={s}
              aria-pressed={s === source}
              className={
                button + " aria-pressed:border-primary aria-pressed:font-bold"
              }
              onClick={() => select(s)}
            >
              {s === "catalog" ? "ฐานกีฬาแอป" : "Simulation"}
            </button>
          ))}
        </div>
      </div>
      {source === "simulation" && (
        <p className="mt-3 rounded-lg bg-amber-100 p-3 text-sm text-amber-950">
          Simulation · SEED คือโหวตตัวอย่างของระบบ ส่วน SIM
          คือรหัสผู้ทดสอบในสนามจำลองเท่านั้น ห้ามใช้แจกรางวัลจริง
        </p>
      )}
      <StatsReport key={source} source={source} />
    </section>
  );
}
function StatsReport({ source }: { source: Source }) {
  const [league, setLeague] = useState(""),
    [matchId, setMatch] = useState<number | null>(null);
  const [filter, setFilter] = useState(empty),
    [page, setPage] = useState(0);
  const api = trpc.admin.sportsAutomation.voteStats;
  const scope = { source, league, matchId };
  const q = api.report.useQuery(scope, {
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
  });
  const download = api.exportCsv.useMutation({ gcTime: 0, retry: false });
  const report = q.data;
  function change(part: Partial<StatsFilter>) {
    setFilter({ ...filter, ...part });
    setPage(0);
  }
  async function save() {
    try {
      const { csv, count } = await download.mutateAsync({ ...scope, filter });
      if (!count) {
        toast.info("ไม่พบข้อมูลสำหรับส่งออก");
        return;
      }
      const link = document.createElement("a"),
        url = URL.createObjectURL(
          new Blob([csv], { type: "text/csv;charset=utf-8" })
        );
      link.href = url;
      link.download =
        "votes-" +
        source +
        "-" +
        (matchId ?? "members") +
        "-" +
        Date.now() +
        ".csv";
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      toast.success("ส่งออก " + count + " รายการ");
    } catch {
      toast.error("ส่งออกไม่ได้ โปรดตรวจสิทธิ์และโหลดข้อมูลใหม่");
    }
  }
  const fixtures = report?.fixtures ?? [],
    match = report?.match;
  const leagues = Array.from(new Set(fixtures.map(m => m.league)));
  const rows = report ? filterStats(report.rows, filter) : [],
    pages = Math.max(1, Math.ceil(rows.length / pageSize)),
    current = Math.min(page, pages - 1);
  const retry = (
    <button
      className={button}
      type="button"
      disabled={q.isFetching}
      onClick={() => void q.refetch()}
    >
      <RefreshCw size={16} />
      โหลดใหม่
    </button>
  );
  const total = (key: "won" | "pending" | "void") =>
    report?.rows.reduce((n, r) => n + r[key], 0) ?? 0;
  return (
    <div className="mt-4 space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row">
        <select
          className={input}
          aria-label="เลือกลีกสถิติ"
          value={league}
          onChange={e => {
            setLeague(e.target.value);
            setMatch(null);
            change(empty);
          }}
        >
          <option value="">ทุกลีก</option>
          {leagues.map(l => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
        <select
          className={input + " flex-1"}
          aria-label="เลือกคู่แข่งขัน"
          value={matchId ?? ""}
          onChange={e => {
            setMatch(Number(e.target.value) || null);
            change(empty);
          }}
        >
          <option value="">รวมทุกคู่ · สถิติรายคน</option>
          {fixtures
            .filter(m => !league || league === m.league)
            .map(m => (
              <option key={m.id} value={m.id}>
                #{m.id} · {fixtureTime(m.kickoff)} · {m.home} พบ {m.away}
              </option>
            ))}
        </select>
        {retry}
      </div>
      {q.isError ? (
        <div role="alert">
          อ่านสถิติไม่ได้{" "}
          {q.error.data?.code === "PAYLOAD_TOO_LARGE"
            ? "ข้อมูลเกิน 25,000 โหวต กรุณาเลือกลีกหรือคู่แข่งขันเพื่อจำกัดจำนวน"
            : source === "simulation"
              ? "ตรวจว่าสนามจำลองพร้อมใช้งานและคุณมีสิทธิ์ Admin"
              : "โปรดตรวจสิทธิ์และลองอีกครั้ง"}
        </div>
      ) : !report ||
        report.source !== source ||
        report.league !== league ||
        (report.match?.id ?? null) !== matchId ? (
        <p role="status">กำลังโหลดสถิติ…</p>
      ) : report.tooLarge ? (
        <p role="alert">
          ข้อมูลเกิน 25,000 โหวต กรุณาเลือกลีกหรือคู่แข่งขันเพื่อจำกัดจำนวน
        </p>
      ) : (
        <>
          <div className="rounded-xl border bg-muted/40 p-4">
            <h3 className="break-words text-lg font-semibold">
              {match ? match.home + " พบ " + match.away : league || "ทุกลีก"}
            </h3>
            <p className="text-sm text-muted-foreground">
              {match
                ? match.league + " · " + fixtureTime(match.kickoff) + " · "
                : ""}
              {report.rows.length} คนไม่ซ้ำ · {report.count} โหวต · ทายถูก{" "}
              {total("won")} {match ? "คน" : "ครั้ง"}
            </p>
            {match ? (
              <>
                <div className="mt-4 flex h-2 overflow-hidden rounded-full bg-muted">
                  {predictions.map((p, i) => (
                    <div
                      key={p}
                      className={
                        ["bg-sky-500", "bg-amber-500", "bg-emerald-500"][i]
                      }
                      style={{
                        width:
                          (100 * report.totals[p]) / (report.count || 1) + "%",
                      }}
                    />
                  ))}
                </div>
                <div className="mt-3 grid grid-cols-3 gap-3 text-sm">
                  {predictions.map((p, i) => (
                    <div key={p} className="break-words">
                      <span
                        className={
                          "mr-1 inline-block size-2 rounded-full " +
                          ["bg-sky-500", "bg-amber-500", "bg-emerald-500"][i]
                        }
                      />
                      {predictionText(match, p)}
                      <b className="block">
                        {report.totals[p]} คน ·{" "}
                        {(
                          (100 * report.totals[p]) /
                          (report.count || 1)
                        ).toFixed(1)}
                        %
                      </b>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <p className="mt-2 text-sm">
                รอยืนยัน {total("pending")} · ไม่นับผล {total("void")} ·
                คำนวณอัตราทายถูกจากคู่ที่ยืนยันผลแล้วเท่านั้น
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <input
              className={input + " w-full flex-auto sm:w-52"}
              aria-label="ค้นหาผู้โหวต"
              type="search"
              maxLength={100}
              placeholder="ค้นชื่อหรือรหัสสมาชิก"
              value={filter.search}
              onChange={e => change({ search: e.target.value })}
            />
            {match && (
              <>
                <select
                  className={input + " flex-auto"}
                  aria-label="กรองคำทาย"
                  value={filter.choice}
                  onChange={e =>
                    change({ choice: e.target.value as StatsFilter["choice"] })
                  }
                >
                  <option value="">ทุกคำทาย</option>
                  {predictions.map(p => (
                    <option key={p} value={p}>
                      {predictionText(match, p)}
                    </option>
                  ))}
                </select>
                <select
                  className={input + " flex-auto"}
                  aria-label="กรองผลทาย"
                  value={filter.grade}
                  onChange={e =>
                    change({ grade: e.target.value as StatsFilter["grade"] })
                  }
                >
                  <option value="">ทุกผลทาย</option>
                  {Object.entries(grades).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </>
            )}
            <button
              className={button + " flex-auto"}
              type="button"
              onClick={save}
              disabled={!rows.length || q.isFetching || download.isPending}
            >
              <Download size={16} />
              ส่งออก CSV ({rows.length})
            </button>
          </div>
          <p className="text-sm text-muted-foreground">
            แสดง {rows.length} คน · ส่งออกผลล่าสุดตามตัวกรองทุกหน้า
          </p>
          <div className="divide-y rounded-xl border">
            {rows.slice(current * pageSize, (current + 1) * pageSize).map(r => (
              <div
                className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm"
                key={r.code}
              >
                <div className="break-all font-semibold">
                  {r.name}{" "}
                  <span className="font-normal text-muted-foreground">
                    {r.code}
                  </span>
                </div>
                {match && r.choice && r.grade ? (
                  <div className="flex flex-wrap gap-3">
                    <span>{predictionText(match, r.choice)}</span>
                    <strong
                      className={
                        r.grade === "won"
                          ? "text-emerald-700 dark:text-emerald-300"
                          : ""
                      }
                    >
                      {grades[r.grade]}
                    </strong>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
                    <span>โหวต {r.total}</span>
                    <span>ถูก {r.won}</span>
                    <span>ผิด {r.lost}</span>
                    <span>รอ {r.pending}</span>
                    <span>ไม่นับ {r.void}</span>
                    <b>ทายถูก {accuracy(r)}</b>
                  </div>
                )}
              </div>
            ))}
            {!rows.length && (
              <p className="p-5 text-center">ยังไม่มีผู้โหวตตรงกับเงื่อนไข</p>
            )}
          </div>
          {pages > 1 && (
            <div className="flex items-center justify-center gap-3">
              <button
                className={button}
                disabled={!current}
                type="button"
                onClick={() => setPage(current - 1)}
              >
                ก่อนหน้า
              </button>
              {current + 1} / {pages}
              <button
                type="button"
                className={button}
                disabled={current >= pages - 1}
                onClick={() => setPage(current + 1)}
              >
                ถัดไป
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

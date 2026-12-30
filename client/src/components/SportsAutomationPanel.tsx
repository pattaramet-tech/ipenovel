import { TrialAdmin } from "./SportsTrial";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import { CalendarClock, RefreshCw, ShieldCheck } from "lucide-react";

const date = (v: number | string | null) =>
  v
    ? new Date(v).toLocaleString("th-TH", {
        timeZone: "Asia/Bangkok",
        day: "numeric",
        month: "short",
        year: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
const names: Record<string, string> = {
  PL: "พรีเมียร์ลีก",
  PD: "ลาลีกา",
  BL1: "บุนเดสลีกา",
  SA: "เซเรีย อา",
  FL1: "ลีกเอิง",
  CL: "แชมเปียนส์ลีก",
};
const reason: Record<string, string> = {
  "confirmed-drift": "ข้อมูลผลหรือโหวตต่างจากรอบที่ยืนยัน",
  "result-conflict": "ผลแข่งขัดกับประวัติ",
  "identity-drift": "ข้อมูลทีมเปลี่ยน",
  "team-mapping": "ยังจับคู่ทีมไม่ได้",
  "reward-review": "ตรวจรางวัลเดิม",
  "kickoff-changed": "เวลาเตะเปลี่ยน",
  "already-linked": "มีการจับคู่แล้ว",
  protected: "รายการถูกป้องกัน",
  ambiguous: "พบหลายคู่ที่เป็นไปได้",
  "duplicate-pair": "คู่แข่งขันซ้ำ",
  "invalid-score": "ผลแข่งไม่สมบูรณ์",
  "possible-reschedule": "ตรวจเวลาแข่งขัน",
  "missing-feed": "ไม่พบข้อมูลจากผู้ให้บริการ",
};
const events: Record<string, string> = {
  activated: "เปิดสนามจำลอง",
  mapping: "เปลี่ยนการจับคู่ทีมจำลอง",
  ballot: "บันทึกโหวตจำลอง",
  halted: "หยุดฉุกเฉิน",
  released: "ปลดล็อกแล้ว ยังไม่เปิดตั้งเวลา",
  enabled: "เปิดตั้งเวลา",
  disabled: "หยุดตั้งเวลา",
  accept: "รับเวลาใหม่ในแบบจำลอง",
  defer: "พักไว้ตรวจ",
  complete: "ตรวจครบทุกลีก",
  partial: "ข้อมูลบางลีกขาด",
  failed: "ตรวจไม่สำเร็จ",
};
const labels: Record<string, string> = {
  FINISHED: "จบแล้ว",
  TIMED: "ยืนยันเวลา",
  POSTPONED: "เลื่อนแข่ง",
  SUSPENDED: "พักการแข่งขัน",
  CANCELLED: "ยกเลิก",
};

export function SportsAutomationPanel() {
  const api = trpc.admin.sportsAutomation;
  const q = api.status.useQuery(undefined, {
    refetchInterval: 15000,
    retry: false,
  });
  const [note, setNote] = useState("");
  const [selection, choose] = useState("");
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(""), 6000);
    return () => clearTimeout(timer);
  }, [note]);
  const [filter, setFilter] = useState("all");
  const finish = () => {
    choose("");
    void q.refetch();
  };
  const fail = () => {
    setNote("ทำรายการไม่ได้ กรุณาตรวจข้อมูลล่าสุดและเวลารอบถัดไป");
    finish();
  };
  const schedule = api.schedule.useMutation({
    onError: fail,
    onSuccess: () => {
      setNote("บันทึกการตั้งเวลาแล้ว");
      finish();
    },
  });
  const poll = api.poll.useMutation({
    onError: fail,
    onSuccess: () => {
      setNote("ตรวจโปรแกรมแล้ว");
      finish();
    },
  });
  const review = api.review.useMutation({
    onError: fail,
    onSuccess: () => {
      setNote("บันทึกแล้ว ระบบจะตรวจข้อมูลซ้ำในรอบถัดไป");
      finish();
    },
  });
  const halt = api.emergencyStop.useMutation({
    onError: fail,
    onSuccess: () => {
      setNote("หยุดฉุกเฉินแล้ว");
      finish();
    },
  });
  const release = api.releaseStop.useMutation({
    onError: fail,
    onSuccess: () => {
      setNote("ปลดล็อกแล้ว การตั้งเวลายังปิดอยู่");
      finish();
    },
  });
  const state = q.data;
  if (q.isLoading) return <p role="status">กำลังอ่านสถานะ…</p>;
  if (q.isError)
    return (
      <div role="alert">
        อ่านสถานะไม่ได้{" "}
        <Button variant="outline" onClick={() => void q.refetch()}>
          ลองใหม่
        </Button>
      </div>
    );
  if (!state)
    return (
      <section className="rounded-2xl border bg-white p-6">
        <h2 className="font-semibold">ระบบอัตโนมัติยังไม่เปิดใช้งาน</h2>
        <p className="mt-2 text-sm text-slate-600">
          โหมดจำลองต้องใช้ฐานทดสอบแยกและการตั้งค่าฝั่งเซิร์ฟเวอร์
          โปรแกรมและโหวตเดิมยังใช้งานได้ตามปกติ
        </p>
      </section>
    );
  const { sample: s, version } = state;
  const pending =
    halt.isPending ||
    release.isPending ||
    poll.isPending ||
    schedule.isPending ||
    review.isPending;
  const locked = pending || state.busy;
  const wait = state.allowedAt > (state.serverTime ?? Date.now());
  const stale = state.halted || !(state.reviewable ?? (wait && !state.failed));
  const unmapped = s?.leagues.reduce((sum, l) => sum + l.unmapped, 0) ?? 0;
  const items =
    s?.proposals
      .filter(p => filter === "all" || p.league === filter)
      .sort(
        (a, b) =>
          Number(b.canAccept && !b.choice) - Number(a.canAccept && !a.choice)
      ) ?? [];
  // สถิติของโปรแกรมเดิมในแอป (แคตตาล็อกเดิม) แยกจากสนามจำลอง
  const issues = s && s.issues?.length > 0 && (
    <details className="rounded-xl border bg-white p-4 text-sm">
      <summary className="cursor-pointer font-medium">
        รายการอื่นที่ต้องตรวจ ({s.issues.length})
      </summary>
      <ul className="mt-3 max-h-64 overflow-auto">
        {s.issues.map(issue => (
          <li className="border-t py-2" key={issue.externalId}>
            {issue.matchId ? "#" + issue.matchId + " · " : ""}API{" "}
            {issue.externalId} · {reason[issue.reason] ?? issue.reason}
          </li>
        ))}
      </ul>
    </details>
  );
  const legacy = !s ? (
    <p className="text-sm">ยังไม่มีผลตรวจ กดตรวจตอนนี้เพื่อเริ่มรอบแรก</p>
  ) : (
    <>
      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          ["รอตรวจซ้ำ", s.observing],
          ["ต้องตรวจสอบ", s.held],
          ["สรุปจำลองสะสม", s.confirmed],
          ["รางวัลจำลองสะสม", s.winners],
        ].map(([k, v]) => (
          <div key={k} className="rounded-xl bg-slate-50 p-3">
            <dt className="text-sm text-slate-600">{k}</dt>
            <dd className="mt-1 text-2xl font-bold tabular-nums">{v}</dd>
          </div>
        ))}
      </dl>
      {s.awaitingTime > 0 && (
        <p className="mt-3 text-sm text-slate-600">
          รอผู้จัดยืนยันเวลาแข่งอีก {s.awaitingTime} คู่
          ระบบจะตรวจให้อัตโนมัติในรอบถัดไป
        </p>
      )}
      <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {s.leagues.map(l => (
          <div key={l.code} className="rounded-xl border px-4 py-3 text-sm">
            <strong>{names[l.code]}</strong>
            <span className="float-right">{l.fixtures} คู่</span>
            <p className="mt-1 text-slate-600">
              {s.errors.includes(l.code)
                ? "อ่านข้อมูลไม่ได้"
                : "เสนอเพิ่ม " +
                  l.drafts +
                  " คู่" +
                  (l.rounds.length ? " · นัด " + l.rounds.join(", ") : "")}
            </p>
            {l.unmapped > 0 && (
              <p className="text-amber-800">
                ยังจับคู่ทีมไม่ได้ {l.unmapped} คู่
              </p>
            )}
          </div>
        ))}
      </div>
    </>
  );
  return (
    <div className="space-y-4">
      <section className="rounded-2xl border bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-xl font-semibold">
              <CalendarClock className="size-5" />
              ตรวจโปรแกรมและผลแข่ง
            </h2>
            <p className="mt-1 text-sm text-slate-600">
              ฤดูกาล {state.season}/{String(state.season + 1).slice(-2)} ·
              เวลาไทย · ทุก 15 นาที
            </p>
          </div>
          <span className="inline-flex items-center gap-1 rounded-full bg-teal-50 px-3 py-1 text-sm text-teal-800">
            <ShieldCheck className="size-4" />
            จำลองเท่านั้น · ไม่แจกรางวัลจริง
          </span>
        </div>
        <div className="my-4 flex flex-wrap items-center gap-2 [&_button]:min-h-11">
          <Button
            disabled={pending || state.halted}
            variant="outline"
            aria-pressed={state.enabled}
            onClick={() =>
              schedule.mutate({ enabled: !state.enabled, version })
            }
          >
            {state.enabled ? "หยุดตรวจอัตโนมัติ" : "เปิดตรวจอัตโนมัติ"}
          </Button>
          <Button
            disabled={locked || wait || state.halted}
            onClick={() => poll.mutate()}
          >
            <RefreshCw className={locked ? "size-4 animate-spin" : "size-4"} />
            {locked ? "กำลังตรวจ" : "ตรวจตอนนี้"}
          </Button>
          <span className="text-sm text-slate-600">
            {state.enabled ? "ตั้งเวลาแล้ว" : "ปิดตั้งเวลา"} · ตรวจล่าสุด{" "}
            {date(s?.at ?? null)}
            {state.enabled && (
              <span> · รอบถัดไปโดยประมาณ {date(state.allowedAt)} </span>
            )}
            {wait ? " · ตรวจซ้ำได้หลัง " + date(state.allowedAt) : ""}
          </span>
        </div>
        {state.trialAvailable && !state.enabled && !state.halted && (
          <p
            role="status"
            className="mb-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-950"
          >
            ปิดตรวจอัตโนมัติอยู่ เมื่อข้อมูลเกิน 15 นาที ระบบจะพักรับโหวต เลือก
            “เปิดตรวจอัตโนมัติ” เพื่อให้ระบบอัปเดตต่อเนื่อง หรือ “ตรวจตอนนี้”
            เพื่ออัปเดตครั้งเดียว
          </p>
        )}
        {state.halted ? (
          <div className="rounded-xl border border-red-200 bg-red-50 p-3">
            <p role="alert" className="mb-2 text-sm font-medium text-red-900">
              หยุดฉุกเฉินอยู่ ข้อมูลด้านล่างเป็นผลก่อนหยุด
              ระบบจะไม่เริ่มเองหลังปลดล็อก
            </p>
            <Button
              className="min-h-11"
              variant="outline"
              disabled={pending}
              onClick={() => {
                if (
                  window.confirm(
                    "ปลดล็อกการตรวจด้วยตนเอง โดยยังปิดตั้งเวลาไว้หรือไม่"
                  )
                )
                  release.mutate({ version });
              }}
            >
              ปลดล็อกการตรวจ
            </Button>
          </div>
        ) : (
          <Button
            className="min-h-11"
            variant="destructive"
            disabled={halt.isPending}
            onClick={() => halt.mutate()}
          >
            หยุดฉุกเฉิน
          </Button>
        )}
        {note && (
          <p role="status" className="mb-3 text-sm">
            {note}
          </p>
        )}
        {state.failed && (
          <p
            role="alert"
            className="my-3 rounded-lg bg-amber-50 p-3 text-amber-950"
          >
            ข้อมูลไม่ครบ {s?.errors.map(l => names[l]).join(", ")}{" "}
            โปรดรอผลรอบใหม่ก่อนยืนยัน
          </p>
        )}
        {s && s.voided?.length > 0 && (
          <p
            role="alert"
            className="my-3 rounded-lg bg-amber-50 p-3 text-amber-950"
          >
            ข้อมูลเปลี่ยนไป ยกเลิกการรับเวลาใหม่สำหรับ{" "}
            {s?.voided.map(id => "#" + id).join(", ")} โปรดตรวจซ้ำ
          </p>
        )}
        {!state.trialAvailable && legacy}
      </section>
      {state.trialAvailable && (
        <section className="rounded-2xl border bg-white p-5">
          <h3 className="text-lg font-semibold">สนามจำลอง (Simulation)</h3>
          <p className="mb-3 text-sm text-slate-600">
            ใช้ตารางแข่งจาก API แยกจากฐานกีฬาเดิม
            โหวตและรางวัลทั้งหมดเป็นการจำลอง
          </p>
          {state.trialError && (
            <p
              role="alert"
              className="mt-3 rounded-lg bg-amber-50 p-3 text-amber-900"
            >
              พักสนามจำลองชั่วคราว ตรวจข้อมูลลีกไม่ครบหรือรหัสทีมขัดแย้งกัน
              รอรอบถัดไป
            </p>
          )}
          <TrialAdmin revision={version} refresh={finish} />
        </section>
      )}
      {s && (
        <section className="rounded-2xl border bg-white p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-lg font-semibold">
              ตรวจคู่เลื่อนแข่ง ({items.length})
              {state.trialAvailable && " · ฐานกีฬาเดิม"}
            </h3>
            <select
              aria-label={
                state.trialAvailable
                  ? "กรองลีกคู่เลื่อนในฐานกีฬาเดิม"
                  : "กรองลีก"
              }
              className="rounded-lg border bg-white px-3 py-2 text-sm"
              value={filter}
              onChange={e => {
                choose("");
                setFilter(e.target.value);
              }}
            >
              <option value="all">ทุกลีก</option>
              {s.leagues.map(l => (
                <option key={l.code} value={l.code}>
                  {names[l.code]}
                </option>
              ))}
            </select>
          </div>
          {stale && !state.failed && !locked && items.length > 0 && (
            <p className="mt-3 text-sm text-amber-800">
              ข้อมูลรอบนี้หมดอายุ กดตรวจตอนนี้ก่อนพิจารณารายการ
            </p>
          )}
          {!items.length && (
            <p className="mt-3 text-sm text-slate-600">
              ไม่มีคู่เลื่อนที่ต้องตรวจในรายการนี้
            </p>
          )}
          {items.map(p => (
            <article
              key={p.key}
              className={
                p.canAccept && !p.choice
                  ? "mt-4 space-y-2 rounded-xl border border-amber-200 bg-amber-50/60 p-4"
                  : "mt-4 space-y-2 border-t pt-4"
              }
            >
              <div className="text-xs text-slate-600">
                {names[p.league]} · #{p.matchId} · API {p.externalId} ·{" "}
                {labels[p.status] ?? p.status}
              </div>
              <h4 className="font-semibold">{p.pair}</h4>
              <p className="text-sm">
                <span className="block sm:inline">เดิม {date(p.before)} </span>
                <span className="block font-medium text-slate-900 sm:inline">
                  → เวลา API {date(p.after)}
                </span>
              </p>
              <p className="text-sm text-slate-600">
                {p.votes === null ? "ไม่ได้ดึงโหวตย้อนหลัง" : p.votes + " โหวต"}
              </p>
              {!p.canAccept && (
                <p className="text-sm text-amber-800">
                  {p.localStatus === "settled"
                    ? "ลงผลแล้ว คงประวัติเดิม"
                    : p.votes
                      ? "มีโหวตแล้ว ห้ามเปลี่ยนเวลาอัตโนมัติ"
                      : "ต้องตรวจสถานะก่อนเปลี่ยนเวลา"}
                </p>
              )}
              {p.choice && (
                <p className="text-sm font-medium text-teal-800">
                  {events[p.choice]}
                </p>
              )}
              <div className="flex flex-wrap gap-2 [&_button]:min-h-11">
                {p.canAccept &&
                  p.choice !== "accept" &&
                  (selection === p.key ? (
                    <>
                      <Button
                        disabled={locked || state.failed || stale}
                        onClick={() =>
                          review.mutate({
                            version,
                            key: p.key,
                            choice: "accept",
                          })
                        }
                      >
                        ยืนยันในแบบจำลอง
                      </Button>
                      <Button variant="outline" onClick={() => choose("")}>
                        ยกเลิก
                      </Button>
                    </>
                  ) : (
                    <Button
                      disabled={locked || state.failed || stale}
                      onClick={() => choose(p.key)}
                    >
                      ใช้เวลาใหม่ในแบบจำลอง
                    </Button>
                  ))}
                {p.localStatus !== "settled" && p.choice !== "defer" && (
                  <Button
                    variant="outline"
                    disabled={locked || state.failed || stale}
                    onClick={() =>
                      review.mutate({ version, key: p.key, choice: "defer" })
                    }
                  >
                    พักไว้ตรวจ
                  </Button>
                )}
              </div>
            </article>
          ))}
        </section>
      )}
      {state.trialAvailable ? (
        <details className="rounded-xl border bg-white p-4 text-sm">
          <summary className="cursor-pointer font-medium">
            ฐานกีฬาเดิมของแอป
            {s && (
              <span className="ml-2 text-slate-600">
                {unmapped > 0
                  ? "ยังจับคู่ทีมไม่ได้ " +
                    unmapped.toLocaleString("th-TH") +
                    " คู่"
                  : "ตรวจสอบรายการจาก API"}
              </span>
            )}
          </summary>
          <p className="my-3 text-slate-600">
            ส่วนนี้เปรียบเทียบโปรแกรมทั้งฤดูกาลจาก API กับทีมในฐานกีฬาเดิม
            หากยังไม่ได้ผูกทีม จำนวนนี้อาจเท่ากับทุกคู่ที่ดึงมา
            ตัวเลขนี้แยกจากจำนวนคู่ในสนามจำลอง
          </p>
          {legacy}
          {issues}
        </details>
      ) : (
        issues
      )}
      <details className="rounded-xl border bg-white p-4 text-sm">
        <summary className="cursor-pointer font-medium">
          ประวัติการทำงาน
        </summary>
        <p className="mt-2 text-slate-600">
          แสดงผลและคำสั่งล่าสุดสูงสุด 20 รายการ จากบันทึก 500 เหตุการณ์ล่าสุด
        </p>
        {state.history.map((e, i) => (
          <p className="pt-2" key={i}>
            {date(e.at)} · {events[e.kind] ?? e.kind}{" "}
            {e.matchId ? "#" + e.matchId : ""}
          </p>
        ))}
      </details>
      <p className="text-xs text-slate-500">
        Football data provided by the Football-Data.org API
      </p>
    </div>
  );
}

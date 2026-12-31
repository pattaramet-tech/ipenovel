import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
const when = (at: number | null) =>
  at ? new Date(at).toLocaleString("th-TH", { timeZone: "Asia/Bangkok" }) : "—";
const switches = {
  enabled: "ระบบอัตโนมัติ",
  sync: "ดึง API",
  matchday: "เพิ่มแมตช์",
  settle: "สรุปผล",
  points: "คะแนน",
  coupon: "คูปอง",
  shadow: "จำลองจากข้อมูลจริง",
};
const skipReasons: Record<string, string> = {
  competition: "ไม่พบลีกที่เปิดใช้งานเพียงรายการเดียว",
  "invalid-season": "ลีก ฤดูกาล หรือวันแข่งไม่ตรงกับแผน",
  "missing-fixture": "ไม่พบรหัสการแข่งขันในข้อมูลล่าสุด",
  "not-timed": "ยังไม่ยืนยันเวลาแข่ง อาจเลื่อนหรือยกเลิก",
  "unsupported-round": "ยังไม่รองรับรอบนี้",
  "invalid-kickoff": "เวลาเริ่มแข่งขันไม่ถูกต้อง",
  "past-kickoff": "เลยเวลาเริ่มแข่งขัน",
  "voting-window-closed": "ปิดรับโหวตแล้ว",
  "outside-window": "รอให้เหลือไม่เกิน 7 วันก่อนแข่ง",
  "unknown-participants": "ยังไม่ยืนยันทีมที่แข่งขัน",
  "duplicate-id": "รหัสการแข่งขันซ้ำในข้อมูลจาก API",
  "duplicate-pair": "พบทีมเหย้าและเยือนชุดเดียวกันหลายครั้งในฤดูกาลนี้",
  "team-mapping": "ยังจับคู่ทีมกับรหัสจาก API ไม่ได้",
  "ambiguous-team": "ข้อมูลทีมซ้ำหรือขัดแย้งกัน",
  "inactive-team": "ทีมไม่เปิดใช้งานหรือข้อมูลไม่ครบ",
  "missing-membership": "ทีมยังไม่ได้เป็นสมาชิกลีก",
  "existing-pair": "มีคู่นี้ในฤดูกาลเดียวกันแล้ว คงข้อมูลเดิมไว้",
  "protected-pair":
    "เวลาเดิมไม่ชัดเจนหรือคู่เก่ายังไม่สรุป โปรดตรวจสอบก่อนเพิ่ม",
  "fixture-bound": "รหัสการแข่งขันนี้เชื่อมกับแมตช์เดิมแล้ว",
  "settled-fixture": "รหัสการแข่งขันนี้มีหลักฐานสรุปผลแล้ว",
  "binding-conflict":
    "รหัสเดิมมีทีม เวลาแข่ง หรือลีกและฤดูกาลไม่ตรงกัน โปรดตรวจสอบ",
  "ambiguous-fixture": "รายการแข่งขันซ้ำในรอบเดียวกัน",
  "reward-policy": "รางวัลไม่เข้าเงื่อนไขหรือคูปองหมดอายุ",
  "later-round": "รอเพิ่มในรอบถัดไป",
};
export function SportsReleasePanel() {
  const api = trpc.admin.sportsAutomation;
  const query = api.releaseStatus.useQuery(undefined, {
    retry: false,
    refetchInterval: 15000,
  });
  const stop = api.stopRelease.useMutation({
    onSettled: () => void query.refetch(),
  });
  const s = query.data?.state;
  if (!s && !query.isError && !query.data?.invalid)
    return (
      <p role="status">
        {query.isLoading
          ? "กำลังตรวจสถานะ…"
          : "ระบบอัตโนมัติปิดอยู่ ไม่มีการสรุปผลหรือแจกรางวัลอัตโนมัติ"}
      </p>
    );
  return (
    <section className="space-y-4 rounded-xl border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">
          ระบบแข่งขัน · {s?.mode ?? "ไม่พร้อม"} {s?.halted ? "· หยุดแล้ว" : ""}
        </h2>
        <Button
          variant="destructive"
          disabled={stop.isPending}
          onClick={() => {
            if (
              window.confirm(
                "หยุดระบบอัตโนมัติทุกลีกทันที? การเปิดกลับต้องให้ผู้ดูแลระบบตรวจสอบก่อน"
              )
            )
              stop.mutate();
          }}
        >
          หยุดฉุกเฉิน
        </Button>
      </div>
      {(query.isError || query.data?.invalid || stop.isError) && (
        <p role="alert">
          ยืนยันสถานะระบบไม่ได้ โปรดตรวจตัวรันและไฟล์หยุดฉุกเฉินก่อนดำเนินการต่อ
        </p>
      )}
      {s && (
        <>
          <p>
            {s.mode === "Shadow"
              ? "ประเมินเท่านั้น ไม่มีการเขียนแมตช์หรือแจกรางวัล"
              : "โหมดใช้งานจริง เฉพาะขอบเขตที่อนุมัติ"}
          </p>
          <div className="flex flex-wrap gap-2">
            {Object.entries(s.flags).map(([key, on]) => (
              <span key={key} className="rounded border px-2 py-1 text-sm">
                {switches[key as keyof typeof switches]} · {on ? "เปิด" : "ปิด"}
              </span>
            ))}
          </div>
          <p>
            ข้อมูลล่าสุด {when(s.view?.at ?? null)} · รอบถัดไป {when(s.next)}{" "}
            (กรุงเทพฯ)
          </p>
          {s.view && (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr>
                      {[
                        "ลีก",
                        "โปรแกรม API",
                        "เปิดโหวต",
                        "รอสรุป",
                        "คู่ที่ยังจับทีมไม่ได้",
                      ].map(h => (
                        <th key={h} className="p-2">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {s.view.summary.map(row => (
                      <tr key={row.league} className="border-t">
                        {Object.values(row).map((n, i) => (
                          <td key={i} className="p-2">
                            {n}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!!s.view.skipped?.length && (
                <details open>
                  <summary>
                    แมตช์ที่ข้ามในรอบล่าสุด ({s.view.skipped.length} คู่)
                  </summary>
                  <ul className="space-y-1 text-sm">
                    {s.view.skipped.map(x => (
                      <li key={x.league + "-" + x.fixtureId + "-" + x.reason}>
                        {x.league} · Fixture {x.fixtureId} ·{" "}
                        {skipReasons[x.reason] ?? "โปรดตรวจสอบรายการนี้"}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <details>
                <summary>
                  ตัวอย่างผลก่อนดำเนินการ ({s.view.preview.length} คู่)
                </summary>
                {s.view.preview.map(x => (
                  <p key={x.matchId}>
                    #{x.matchId} · {x.score} · ถูก {x.winners} โหวต · {x.points}{" "}
                    คะแนน · {x.coupons} คูปอง
                  </p>
                ))}
              </details>
              <details>
                <summary>ต้องตรวจด้วยตนเอง ({s.view.review.length})</summary>
                {s.view.review.map((x, i) => (
                  <p key={i}>
                    #{x.matchId ?? "—"} · Fixture {x.fixture || "—"} ·{" "}
                    {x.reason}
                  </p>
                ))}
              </details>
            </>
          )}
          <details open>
            <summary>ประวัติของตัวรันรอบปัจจุบัน</summary>
            {s.events.map((e, i) => (
              <p className="text-sm" key={i}>
                {when(e.at)} · {e.status} {e.matchId ? "#" + e.matchId : ""}
              </p>
            ))}
          </details>
        </>
      )}
    </section>
  );
}

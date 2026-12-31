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

import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import { SportsTrialBoard } from "./SportsTrialBoard";
import { useEffect, useState } from "react";

const options = {
  retry: false,
  refetchInterval: 15000,
  refetchOnWindowFocus: true,
} as const;
export function TrialAdmin({
  refresh,
  revision,
}: {
  refresh: () => void;
  revision: number;
}) {
  const api = trpc.admin.sportsAutomation;
  const q = api.trial.useQuery(undefined, options);
  const [note, say] = useState("");
  const update = () => {
    void q.refetch();
    refresh();
  };
  const common = {
    onError: () => {
      say("ข้อมูลเปลี่ยนแล้ว กรุณาตรวจอีกครั้ง");
      update();
    },
    onSuccess: () => {
      say("บันทึกข้อมูลจำลองแล้ว");
      update();
    },
  };
  const toggle = api.toggleTeam.useMutation(common),
    activate = api.activate.useMutation(common);
  const b = q.data;
  const { refetch } = q;
  useEffect(() => {
    void refetch();
  }, [revision, refetch]);
  if (!b)
    return (
      <p role="status">
        {q.isError
          ? "อ่านสนามทดสอบไม่ได้"
          : "รอการตรวจครบทั้ง 6 ลีกเพื่อแสดงตัวอย่าง"}
      </p>
    );
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap justify-between gap-3 rounded-xl border bg-white p-4">
        <b>สนามทดสอบ · {b.clubs.length} รายการทีมในลีก</b>
        <span>
          รอผล {b.rows.filter(x => x.status === "closed").length} คู่ · สรุปแล้ว{" "}
          {b.rows.filter(x => x.status === "settled").length} คู่
        </span>
        <a
          className="text-teal-800 underline"
          href="/sports-votes?simulation=1"
        >
          ลองโหวตในมุมลูกค้า
        </a>
      </div>
      {note && <p role="status">{note}</p>}
      <SportsTrialBoard
        board={b}
        admin
        busy={q.isError || activate.isPending || toggle.isPending}
        onActivate={() => activate.mutate({ version: b.version })}
        onToggle={(league, id) => {
          if (
            league === "PL" ||
            league === "PD" ||
            league === "BL1" ||
            league === "SA" ||
            league === "FL1" ||
            league === "CL"
          )
            toggle.mutate({ league, id, version: b.version });
        }}
      />
    </div>
  );
}
export function TrialPage() {
  const { user, loading } = useAuth();
  const q = trpc.sportsTrial.board.useQuery(undefined, {
    ...options,
    enabled: !!user,
  });
  const [note, say] = useState("");
  const vote = trpc.sportsTrial.vote.useMutation({
    onSuccess: () => {
      say("บันทึกโหวตจำลองแล้ว");
      void q.refetch();
    },
    onError: () => {
      say("โหวตไม่ได้ กรุณาตรวจเวลาและสถานะล่าสุด");
      void q.refetch();
    },
  });
  const b = q.data;
  return (
    <main className="min-h-screen bg-slate-950 py-6 text-slate-100">
      <div className="mx-auto max-w-6xl px-4">
        <h1 className="text-2xl font-bold">สนามโหวตฟุตบอล · Simulation</h1>
        <p role="status" className="my-3">
          {loading || q.isLoading
            ? "กำลังโหลด…"
            : !user
              ? "กรุณาเข้าสู่ระบบด้วยบัญชีทดสอบ"
              : q.isError
                ? "อ่านข้อมูลจำลองไม่ได้"
                : !b || !b.active
                  ? "สนามทดสอบยังไม่เปิด"
                  : note}
        </p>
        {user && b?.active && !q.isError && (
          <SportsTrialBoard
            key={user.id}
            board={b}
            admin={false}
            busy={vote.isPending}
            onVote={(id, prediction) =>
              vote.mutate({ version: b.version, id, prediction })
            }
          />
        )}
      </div>
    </main>
  );
}

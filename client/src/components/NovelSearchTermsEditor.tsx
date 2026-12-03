import { useState, type FormEvent } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const labels = { alias: "ชื่อเรียกอื่น", character: "ตัวละคร", universe: "จักรวาล", theme: "แนวเรื่อง" };
type Kind = keyof typeof labels;

export default function NovelSearchTermsEditor({ novelId }: { novelId: number }) {
  const [kind, setKind] = useState<Kind>("alias");
  const [term, setTerm] = useState("");
  const [removing, setRemoving] = useState<number | null>(null);
  const [error, setError] = useState("");
  const utils = trpc.useUtils();
  const list = trpc.admin.novelSearchTerms.list.useQuery({ novelId }, { retry: false });
  const refresh = () => {
    void utils.admin.novelSearchTerms.list.invalidate({ novelId });
    void utils.novels.search.invalidate();
    void utils.novels.suggest.invalidate();
  };
  const add = trpc.admin.novelSearchTerms.add.useMutation({
    onSuccess: () => { setError(""); setTerm(""); refresh(); },
    onError: e => setError(e.data?.code === "CONFLICT" ? "มีคำนี้แล้ว" : "เพิ่มคำค้นไม่ได้"),
  });
  const remove = trpc.admin.novelSearchTerms.remove.useMutation({
    onSuccess: () => { setError(""); setRemoving(null); refresh(); },
    onError: () => setError("ลบคำค้นไม่ได้"),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (term.trim().length >= 2) add.mutate({ novelId, kind, term: term.trim() });
  };
  return (
    <section className="mb-5 rounded-lg border bg-white p-4 space-y-3">
      <h2 className="font-semibold">คำค้นนิยาย</h2>
      <p className="text-sm text-slate-600">ใส่เฉพาะข้อมูลที่เปิดเผยต่อผู้อ่านได้ ไม่ใส่ข้อความจากตอนที่ต้องซื้อ</p>
      {list.isError ? <p role="status">ยังไม่สามารถเปิดรายการคำค้นได้</p> : (
        <>
          <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
            <label className="text-sm">ประเภท
              <select className="ml-2 rounded border p-2" value={kind} onChange={e => setKind(e.target.value as Kind)}>
                {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label className="text-sm flex-1 min-w-40">คำค้น
              <Input value={term} maxLength={100} onChange={e => setTerm(e.target.value)} />
            </label>
            <Button type="submit" disabled={add.isPending || term.trim().length < 2}>เพิ่มคำ</Button>
          </form>
          {list.isLoading && <p role="status">กำลังโหลดคำค้น…</p>}
          <ul className="flex flex-wrap gap-2">
            {list.data?.map(row => (
              <li className="rounded border p-2 text-sm" key={row.id}>
                <span>{labels[row.kind]}: {row.term}</span>{" "}
                {removing === row.id ? (
                  <>
                    <Button size="sm" variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate({ novelId, id: row.id })}>ยืนยันลบ</Button>{" "}
                    <Button size="sm" variant="ghost" onClick={() => setRemoving(null)}>ยกเลิก</Button>
                  </>
                ) : <Button size="sm" variant="ghost" onClick={() => setRemoving(row.id)}>ลบ</Button>}
              </li>
            ))}
          </ul>
        </>
      )}
      {error && <p role="alert" className="text-red-700">{error}</p>}
    </section>
  );
}

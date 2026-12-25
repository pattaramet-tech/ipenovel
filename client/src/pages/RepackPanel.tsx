export type RepackSummary = {
  oldCount: number;
  newCount: number;
  issues: string[];
  warnings: string[];
  affectedBuyers: number;
  transfers: number;
};

type RepackPanelProps = {
  id: number;
  title: string;
  before: string[];
  after: string[];
  checked: boolean;
  pending: boolean;
  disabled: boolean;
  summary?: RepackSummary;
  onChange: (checked: boolean) => void;
};

export function RepackPanel({
  id, title, before, after, checked, pending, disabled, summary, onChange,
}: RepackPanelProps) {
  const blocked = !summary || summary.issues.length > 0;
  return (
    <section className={`mb-3 rounded-lg border p-3 text-sm ${checked ? "border-blue-300 bg-blue-50/60" : "bg-white"}`}>
      <label className="flex items-start gap-2 font-medium">
        <input
          type="checkbox"
          className="mt-1 h-4 w-4 shrink-0"
          checked={checked}
          disabled={disabled}
          onChange={event => onChange(event.target.checked)}
        />
        <span>จัดช่วงใหม่ทั้งเรื่อง (Repack) · {title} #{id}</span>
      </label>
      {checked && (
        <div className="mt-3 space-y-2">
          <p>ใช้แพ็กทั้งหมดของเรื่องนี้ใน ZIP แทนการจับคู่ทีละแถว ตรวจบทที่ขาด ช่วงซ้ำ และสิทธิ์เดิมก่อนนำเข้า</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {[
              { label: "ช่วงเดิม", ranges: before },
              { label: "ช่วงใน ZIP", ranges: after },
            ].map(({ label, ranges }) => (
              <div key={label} className="min-w-0 rounded border bg-white px-3 py-2">
                <strong>{label} · {ranges.length} แพ็ก</strong>
                <div className="mt-1 flex max-h-36 flex-wrap gap-1 overflow-y-auto">
                  {ranges.map((range, i) => (
                    <span key={i} className="rounded bg-slate-100 px-2 py-1 text-xs tabular-nums">{range}</span>
                  ))}
                </div>
              </div>
            ))}
          </div>
          {pending ? (
            <p role="status">กดตรวจสอบอีกครั้งเพื่อดูผลของช่วงใหม่</p>
          ) : !summary ? (
            <p role="alert" className="text-red-800">ไม่ได้รับผลตรวจ Repack กรุณาตรวจสอบไฟล์อีกครั้ง</p>
          ) : (
            <>
              <p className="font-medium">
                ผู้ซื้อที่เกี่ยวข้อง {summary.affectedBuyers} ราย · สิทธิ์ที่โอน {summary.transfers} รายการ
              </p>
              {summary.warnings.map((message, i) => <p key={i} className="text-amber-900">{message}</p>)}
              {blocked ? (
                <ul role="alert" className="list-inside list-disc rounded bg-red-50 p-2 text-red-800">
                  {summary.issues.map((issue, i) => <li key={i}>{issue}</li>)}
                </ul>
              ) : <p className="font-medium text-green-800">ผ่านการตรวจ Repack</p>}
            </>
          )}
        </div>
      )}
    </section>
  );
}

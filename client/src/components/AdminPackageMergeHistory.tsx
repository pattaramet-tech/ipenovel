import { useState } from "react";
import { toast } from "sonner";
import { History, Loader2, Undo2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { trpc } from "@/lib/trpc";
import { formatContentTimestamp } from "@/lib/formatContentTimestamp";
import {
  REASON_MAX_LENGTH,
  UNDO_CONFIRMATION,
  mergeCoverageSummaryOf,
  mergeCoverageSummaryText,
  mergeErrorMessage,
  reasonIsValid,
  type PackageMergeRecordView,
} from "./adminPackageMergePresentation";

/**
 * Admin: what was merged, by whom and why, with undo. Undo republishes the
 * source package and ends the derived rights; it never touches a financial
 * row. The server re-checks under lock that the source is still exactly what
 * was merged and refuses (UNDO_UNSAFE) otherwise. Since IPE-PACK-MERGE-02 a
 * record also says how its chapters were proven and what was affirmed.
 */

interface AdminPackageMergeHistoryProps {
  records: PackageMergeRecordView[] | undefined;
  isLoading: boolean;
  /** The list spans every novel, not only the one on screen. */
  allNovels: boolean;
  /** Opens the merge dialog with this record's two packages. */
  onRedo?: (sourceEpisodeId: number, targetEpisodeId: number) => void;
}

export function AdminPackageMergeHistory({ records, isLoading, allNovels, onRedo }: AdminPackageMergeHistoryProps) {
  const utils = trpc.useUtils();
  const [undoingId, setUndoingId] = useState<number | null>(null);
  const [undoReason, setUndoReason] = useState("");
  const undo = trpc.admin.packageMerge.undo.useMutation();

  const runUndo = async (record: PackageMergeRecordView) => {
    if (!reasonIsValid(undoReason)) return;
    try {
      await undo.mutateAsync({ mergeRecordId: record.id, reason: undoReason.trim(), confirmation: UNDO_CONFIRMATION });
      toast.success(`ยกเลิกการรวมแล้ว: แพ็ก #${record.sourceEpisodeId} กลับมาขายได้อีกครั้ง และสิทธิ์ที่ได้จากการรวมถูกยกเลิก`);
      setUndoingId(null);
      setUndoReason("");
      await utils.admin.packageMerge.history.invalidate();
      await utils.admin.episodes.list.invalidate();
      await utils.admin.novels.managementPage.invalidate();
    } catch (error) {
      toast.error(mergeErrorMessage(error));
    }
  };

  return (
    <Card className="space-y-3 p-4" data-testid="package-merge-history">
      <div className="flex items-center gap-2">
        <History className="h-4 w-4 text-muted-foreground" />
        <h2 className="font-semibold">ประวัติการรวมแพ็ก{allNovels ? " (ทุกนิยาย ล่าสุด 50 รายการ)" : "ของนิยายนี้"}</h2>
      </div>
      {isLoading ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          กำลังโหลด…
        </p>
      ) : !records || records.length === 0 ? (
        <p className="text-sm text-muted-foreground">ยังไม่มีการรวมแพ็ก</p>
      ) : (
        <div className="max-h-80 overflow-auto rounded-md border">
          <table className="w-full min-w-[48rem] text-left text-sm">
            <thead className="sticky top-0 bg-muted">
              <tr>
                {["รายการ", "แพ็กต้นทาง → ปลายทาง", "สถานะ", "ผู้ดำเนินการ / เหตุผล", "จัดการ"].map((label) => (
                  <th key={label} scope="col" className="px-2 py-2 font-semibold">{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {records.map((record) => (
                <tr key={record.id} className="border-t align-top">
                  <td className="px-2 py-2 tabular-nums">#{record.id}</td>
                  <td className="px-2 py-2 whitespace-nowrap">
                    #{record.sourceEpisodeId} “{record.sourceEpisodeNumber}” → #{record.targetEpisodeId}
                  </td>
                  <td className="px-2 py-2">
                    <Badge variant={record.status === "active" ? "secondary" : "outline"}>
                      {record.status === "active" ? "กำลังใช้งาน" : "ยกเลิกแล้ว"}
                    </Badge>
                  </td>
                  <td className="px-2 py-2 text-xs text-muted-foreground">
                    <div>รวมโดย แอดมิน #{record.mergedBy?.actorAdminId ?? "—"} เมื่อ {formatContentTimestamp(record.executedAt) ?? "—"}</div>
                    <div className="whitespace-pre-wrap break-words">เหตุผล: {record.mergedBy?.reason ?? "—"}</div>
                    <CoverageLine record={record} />
                    {record.undoneBy && (
                      <>
                        <div>ยกเลิกโดย แอดมิน #{record.undoneBy.actorAdminId} เมื่อ {formatContentTimestamp(record.undoneBy.at) ?? "—"}</div>
                        <div className="whitespace-pre-wrap break-words">เหตุผล: {record.undoneBy.reason}</div>
                      </>
                    )}
                  </td>
                  <td className="px-2 py-2">
                    {record.status === "active" ? (
                      undoingId === record.id ? (
                        <div className="space-y-2">
                          <p className="text-xs">
                            แพ็ก #{record.sourceEpisodeId} จะกลับมาขายได้อีกครั้ง และผู้อ่านที่ได้สิทธิ์แพ็ก #{record.targetEpisodeId} จากการรวมนี้จะเสียสิทธิ์นั้น
                          </p>
                          <Label htmlFor={`package-merge-undo-reason-${record.id}`} className="text-xs">เหตุผลที่ยกเลิก</Label>
                          <Input
                            id={`package-merge-undo-reason-${record.id}`}
                            maxLength={REASON_MAX_LENGTH}
                            value={undoReason}
                            onChange={(event) => setUndoReason(event.target.value)}
                          />
                          <div className="flex gap-2">
                            <Button size="sm" variant="outline" disabled={undo.isPending} onClick={() => { setUndoingId(null); setUndoReason(""); }}>ปิด</Button>
                            <Button size="sm" variant="destructive" disabled={!reasonIsValid(undoReason) || undo.isPending} onClick={() => void runUndo(record)}>
                              {undo.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                              ยืนยันยกเลิกการรวม
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <Button size="sm" variant="outline" onClick={() => { setUndoingId(record.id); setUndoReason(""); }}>
                          <Undo2 className="h-4 w-4" />ยกเลิกการรวม
                        </Button>
                      )
                    ) : onRedo ? (
                      <Button size="sm" variant="ghost" onClick={() => onRedo(record.sourceEpisodeId, record.targetEpisodeId)}>รวมอีกครั้ง</Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/** How the chapters were proven and what was affirmed about them; nothing for records merged before IPE-PACK-MERGE-02. */
function CoverageLine({ record }: { record: PackageMergeRecordView }) {
  const summary = mergeCoverageSummaryOf(record);
  if (!summary) return null;
  return <div className="break-words">บทที่รวม: {mergeCoverageSummaryText(summary, record.executedSummary?.confirmations)}</div>;
}

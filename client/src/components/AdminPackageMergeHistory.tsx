import { useState } from "react";
import { toast } from "sonner";
import { Archive, History, Loader2, Undo2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { trpc } from "@/lib/trpc";
import { formatContentTimestamp } from "@/lib/formatContentTimestamp";
import {
  CONVERT_ACKNOWLEDGEMENT_TEXT,
  CONVERT_CONFIRMATION,
  COVERAGE_MODE_TEXT,
  REASON_MAX_LENGTH,
  UNDO_CONFIRMATION,
  archiveOf,
  archiveSummaryLines,
  blockerSuggestion,
  canConfirmConvert,
  conversionNeeds,
  invalidateMergeCaches,
  mergeArchiveMode,
  mergeArchiveText,
  mergeCoverageSummaryOf,
  mergeCoverageSummaryText,
  mergeErrorMessage,
  mergeStatusBadgeText,
  mergeUndoConsequence,
  mergeUndoSuccess,
  reasonIsValid,
  unmetConvertRequirements,
  MERGE_HISTORY_CACHE_KEYS,
  MERGE_READER_CACHE_KEYS,
  type PackageConversionPreviewView,
  type PackageMergeRecordView,
} from "./adminPackageMergePresentation";

/**
 * Admin: what was merged, by whom and why, with undo - and, since
 * IPE-PACK-MERGE-03, the conversion of a soft merge into a physical archive.
 *
 * Undo restores the source package and ends the rights the merge gave; it
 * never touches a financial row. For a merge whose source was removed, the
 * row comes back from its snapshot; for one made earlier, whose source is
 * still in the catalog unpublished, it is republished in place as before. The
 * server re-checks under lock and refuses (UNDO_* codes) otherwise.
 *
 * A soft merge is converted EXPLICITLY, one record at a time, on a preview of
 * the rows as they are now: the administrator sees the same chapter proof and
 * gives the same affirmations again, states a reason and acknowledges that
 * the source row will be removed. Nothing is converted by itself.
 */

interface AdminPackageMergeHistoryProps {
  records: PackageMergeRecordView[] | undefined;
  isLoading: boolean;
  /** The list spans every novel, not only the one on screen. */
  allNovels: boolean;
  /** Opens the merge dialog with this record's two packages. */
  onRedo?: (sourceEpisodeId: number, targetEpisodeId: number) => void;
}

interface ConvertAffirmations {
  /** `${recordId}:${fingerprint}` - the one preview these belong to. */
  key: string;
  acknowledged: boolean;
  expansion: boolean;
  content: boolean;
}

export function AdminPackageMergeHistory({ records, isLoading, allNovels, onRedo }: AdminPackageMergeHistoryProps) {
  const utils = trpc.useUtils();
  const [undoingId, setUndoingId] = useState<number | null>(null);
  const [undoReason, setUndoReason] = useState("");
  const undo = trpc.admin.packageMerge.undo.useMutation();

  // IPE-PACK-MERGE-03: the conversion panel of one record. The preview is
  // read only while a panel is open, and is bound to that record.
  const [convertingId, setConvertingId] = useState<number | null>(null);
  const [convertReason, setConvertReason] = useState("");
  const [convertAffirmed, setConvertAffirmed] = useState<ConvertAffirmations | null>(null);
  const convert = trpc.admin.packageMerge.convert.useMutation();
  const convertPreviewQuery = trpc.admin.packageMerge.previewConvert.useQuery(
    { mergeRecordId: convertingId ?? 0 },
    { enabled: convertingId !== null }
  );
  const convertPreview: PackageConversionPreviewView | undefined = convertPreviewQuery.data;

  const refresh = async () => {
    await invalidateMergeCaches(utils, MERGE_HISTORY_CACHE_KEYS);
    await invalidateMergeCaches(utils, MERGE_READER_CACHE_KEYS);
  };

  const runUndo = async (record: PackageMergeRecordView) => {
    if (!reasonIsValid(undoReason)) return;
    try {
      await undo.mutateAsync({ mergeRecordId: record.id, reason: undoReason.trim(), confirmation: UNDO_CONFIRMATION });
      toast.success(mergeUndoSuccess(record));
      setUndoingId(null);
      setUndoReason("");
      await refresh();
    } catch (error) {
      toast.error(mergeErrorMessage(error));
    }
  };

  const openConvert = (record: PackageMergeRecordView) => {
    setConvertingId(record.id);
    setConvertReason("");
    setConvertAffirmed(null);
    setUndoingId(null);
    setUndoReason("");
  };

  const closeConvert = () => {
    setConvertingId(null);
    setConvertReason("");
    setConvertAffirmed(null);
  };

  const runConvert = async (record: PackageMergeRecordView, preview: PackageConversionPreviewView) => {
    const fingerprint = preview.fingerprint ?? "";
    const needs = conversionNeeds(preview);
    if (!canConfirmConvert({
      preview,
      previewMatchesRecord: true,
      reason: convertReason,
      acknowledged: convertAffirmed?.key === `${record.id}:${fingerprint}` && convertAffirmed.acknowledged,
      confirmExpansion: convertAffirmed?.key === `${record.id}:${fingerprint}` && convertAffirmed.expansion,
      confirmContentChange: convertAffirmed?.key === `${record.id}:${fingerprint}` && convertAffirmed.content,
      pending: convert.isPending,
    })) return;
    try {
      const result = await convert.mutateAsync({
        mergeRecordId: record.id,
        fingerprint,
        reason: convertReason.trim(),
        confirmation: CONVERT_CONFIRMATION,
        ...(needs.expansion ? { confirmExpansion: true } : {}),
        ...(needs.content ? { confirmContentChange: true } : {}),
      });
      toast.success(
        result.alreadyConverted
          ? "รายการนี้ถูกเก็บถาวรไปแล้ว ไม่มีการเปลี่ยนแปลงเพิ่ม"
          : `เก็บถาวรแล้ว: แพ็ก #${record.sourceEpisodeId} ถูกลบออกจากรายการตอน ผู้อ่านยังอ่านแพ็ก #${record.targetEpisodeId} ได้ตามสิทธิ์เดิม`
      );
      closeConvert();
      await refresh();
    } catch (error) {
      toast.error(mergeErrorMessage(error));
      // What was previewed no longer holds, or the server wants an
      // affirmation this panel did not offer: read the preview again. The
      // affirmations are void with the fingerprint they were bound to.
      const code = error instanceof Error ? error.message : "";
      if (code !== "EXPANSION_CONFIRMATION_REQUIRED" && code !== "CONTENT_CONFIRMATION_REQUIRED") setConvertAffirmed(null);
      void convertPreviewQuery.refetch();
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
                      {mergeStatusBadgeText(record)}
                    </Badge>
                    {mergeArchiveMode(record) === "archived" && record.status === "active" && (
                      <p className="mt-1 text-xs text-muted-foreground">{mergeArchiveText(record)}</p>
                    )}
                  </td>
                  <td className="px-2 py-2 text-xs text-muted-foreground">
                    <div>รวมโดย แอดมิน #{record.mergedBy?.actorAdminId ?? "—"} เมื่อ {formatContentTimestamp(record.executedAt) ?? "—"}</div>
                    <div className="whitespace-pre-wrap break-words">เหตุผล: {record.mergedBy?.reason ?? "—"}</div>
                    <CoverageLine record={record} />
                    {record.convertedBy && (
                      <>
                        <div>เก็บถาวรโดย แอดมิน #{record.convertedBy.actorAdminId} เมื่อ {formatContentTimestamp(record.convertedBy.at) ?? "—"}</div>
                        <div className="whitespace-pre-wrap break-words">เหตุผล: {record.convertedBy.reason}</div>
                      </>
                    )}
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
                          <p className="text-xs">{mergeUndoConsequence(record)}</p>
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
                      ) : convertingId === record.id ? (
                        <ConvertPanel
                          record={record}
                          preview={convertPreview}
                          loading={convertPreviewQuery.isLoading || convertPreviewQuery.isFetching}
                          error={convertPreviewQuery.isError ? convertPreviewQuery.error : null}
                          reason={convertReason}
                          onReason={setConvertReason}
                          affirmed={convertAffirmed}
                          onAffirmed={setConvertAffirmed}
                          pending={convert.isPending}
                          onClose={closeConvert}
                          onConfirm={() => void runConvert(record, convertPreview as PackageConversionPreviewView)}
                        />
                      ) : (
                        <div className="flex flex-wrap gap-2">
                          <Button size="sm" variant="outline" onClick={() => { setUndoingId(record.id); setUndoReason(""); }}>
                            <Undo2 className="h-4 w-4" />ยกเลิกการรวม
                          </Button>
                          {mergeArchiveMode(record) === "soft" && (
                            <Button size="sm" variant="outline" aria-label={`แปลงเป็นเก็บถาวร`} onClick={() => openConvert(record)}>
                              <Archive className="h-4 w-4" />แปลงเป็นเก็บถาวร
                            </Button>
                          )}
                        </div>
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

/**
 * The conversion of one soft record: the server's preview of the rows as they
 * are now, the affirmations it calls for, a reason and the acknowledgement.
 * Nothing can be sent while anything is missing.
 */
function ConvertPanel({
  record,
  preview,
  loading,
  error,
  reason,
  onReason,
  affirmed,
  onAffirmed,
  pending,
  onClose,
  onConfirm,
}: {
  record: PackageMergeRecordView;
  preview: PackageConversionPreviewView | undefined;
  loading: boolean;
  error: unknown;
  reason: string;
  onReason: (value: string) => void;
  affirmed: ConvertAffirmations | null;
  onAffirmed: React.Dispatch<React.SetStateAction<ConvertAffirmations | null>>;
  pending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const fingerprint = preview?.fingerprint ?? "";
  const key = `${record.id}:${fingerprint}`;
  // Affirmations are void for any other record or fingerprint.
  const live = affirmed !== null && affirmed.key === key ? affirmed : null;
  const needs = conversionNeeds(preview);
  const toggle = (field: "acknowledged" | "expansion" | "content", checked: boolean) => {
    if (!fingerprint) return;
    onAffirmed((current) => {
      const base: ConvertAffirmations = current?.key === key
        ? current
        : { key, acknowledged: false, expansion: false, content: false };
      if (field === "acknowledged") return { ...base, acknowledged: checked };
      if (field === "expansion") return { ...base, expansion: checked };
      return { ...base, content: checked };
    });
  };
  const unmet = unmetConvertRequirements({
    preview,
    previewMatchesRecord: true,
    reason,
    acknowledged: live?.acknowledged === true,
    confirmExpansion: live?.expansion === true,
    confirmContentChange: live?.content === true,
    pending,
  });

  return (
    <div className="min-w-[16rem] space-y-2 text-xs" data-testid={`package-merge-convert-${record.id}`}>
      <p className="font-medium">แปลงการรวม #{record.id} เป็นเก็บถาวร</p>
      <p>
        การรวมนี้สร้างไว้ก่อนมีการเก็บถาวร: แพ็กต้นทาง #{record.sourceEpisodeId} ยังอยู่ในรายการตอนเป็น Draft
        การเก็บถาวรจะลบแถวนี้ออก (เก็บสำเนาทุกช่องไว้กู้คืนได้) และให้สิทธิ์อ่านแพ็ก #{record.targetEpisodeId} แก่ผู้ซื้อเป็นสิทธิ์ถาวร
        ไม่มีการแก้ไขประวัติการซื้อหรือการเงิน
      </p>
      {loading && !preview ? (
        <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />กำลังตรวจ…</p>
      ) : error ? (
        <p role="alert" className="text-destructive">{mergeErrorMessage(error)}</p>
      ) : preview ? (
        <>
          {preview.blockers.length > 0 && (
            <div role="alert" className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 p-2">
              <p className="font-medium text-destructive">เก็บถาวรไม่ได้</p>
              <ul className="list-disc space-y-1 pl-4">
                {preview.blockers.map((blocker) => (
                  <li key={blocker.code}>
                    {blocker.message}
                    {blockerSuggestion(blocker.code) && <p className="text-muted-foreground">แนะนำ: {blockerSuggestion(blocker.code)}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {preview.coverage && (
            <p>
              การเทียบบท: {COVERAGE_MODE_TEXT[preview.coverage.mode]}
              {preview.coverage.missing.length > 0 ? ` · บทขาด ${preview.coverage.missing.length} บท` : ""}
              {preview.coverage.extra.length > 0 ? ` · บทเพิ่ม ${preview.coverage.extra.length} บท` : ""}
            </p>
          )}
          {preview.ownership && (
            <p>ผู้อ่านที่จะได้สิทธิ์อ่านแพ็กปลายทางเป็นสิทธิ์ถาวร: {preview.ownership.newRights.toLocaleString("th-TH")} คน (ถือสิทธิ์ทั้งสองแพ็กอยู่แล้ว {preview.ownership.overlap.toLocaleString("th-TH")} คน ไม่ได้สิทธิ์เพิ่ม)</p>
          )}
          <ul className="list-disc space-y-0.5 pl-4">
            {archiveSummaryLines(archiveOf(preview)).map((line) => <li key={line}>{line}</li>)}
            {preview.warnings.map((warning) => <li key={warning.code}>{warning.message}</li>)}
          </ul>
          <div className="space-y-1.5">
            <Label htmlFor={`package-merge-convert-reason-${record.id}`}>เหตุผลที่เก็บถาวร</Label>
            <Input
              id={`package-merge-convert-reason-${record.id}`}
              maxLength={REASON_MAX_LENGTH}
              value={reason}
              disabled={pending}
              onChange={(event) => onReason(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <label className="flex items-start gap-2">
              <Checkbox
                aria-label="ยืนยันว่าเข้าใจผลของการเก็บถาวร"
                className="mt-0.5"
                disabled={pending || !fingerprint}
                checked={live?.acknowledged === true}
                onCheckedChange={(checked) => toggle("acknowledged", checked === true)}
              />
              <span>{CONVERT_ACKNOWLEDGEMENT_TEXT}</span>
            </label>
            {needs.expansion && (
              <label className="flex items-start gap-2">
                <Checkbox
                  aria-label="ยืนยันว่าผู้อ่านจะได้สิทธิ์อ่านบทเพิ่ม"
                  className="mt-0.5"
                  disabled={pending}
                  checked={live?.expansion === true}
                  onCheckedChange={(checked) => toggle("expansion", checked === true)}
                />
                <span>ฉันเข้าใจว่าแพ็กปลายทาง #{record.targetEpisodeId} มีบทเพิ่ม {preview.coverage?.extra.length ?? 0} บท ผู้อ่านที่ถือสิทธิ์แพ็กต้นทางจะได้อ่านบทเหล่านี้เพิ่ม</span>
              </label>
            )}
            {needs.content && (
              <label className="flex items-start gap-2">
                <Checkbox
                  aria-label="ยืนยันว่าทราบว่าเนื้อหาบทถูกแก้ไข"
                  className="mt-0.5"
                  disabled={pending}
                  checked={live?.content === true}
                  onCheckedChange={(checked) => toggle("content", checked === true)}
                />
                <span>ฉันได้ตรวจบทที่เนื้อหาถูกแก้ไขแล้ว และเข้าใจว่าผู้อ่านจะได้อ่านเนื้อหาของแพ็กปลายทางแทนเนื้อหาเดิม</span>
              </label>
            )}
          </div>
          {unmet.length > 0 && (
            <div className="rounded-md bg-muted/50 p-2">
              <p className="font-medium">ก่อนยืนยันยังต้อง:</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                {unmet.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </div>
          )}
        </>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={pending} onClick={onClose}>ปิด</Button>
        <Button size="sm" variant="destructive" disabled={unmet.length > 0} onClick={onConfirm}>
          {pending && <Loader2 className="h-4 w-4 animate-spin" />}
          ยืนยันเก็บถาวร
        </Button>
      </div>
    </div>
  );
}

/** How the chapters were proven and what was affirmed about them; nothing for records merged before IPE-PACK-MERGE-02. */
function CoverageLine({ record }: { record: PackageMergeRecordView }) {
  const summary = mergeCoverageSummaryOf(record);
  if (!summary) return null;
  return <div className="break-words">บทที่รวม: {mergeCoverageSummaryText(summary, record.executedSummary?.confirmations)}</div>;
}

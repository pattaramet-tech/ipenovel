import { useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, ArrowLeftRight, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { trpc } from "@/lib/trpc";
import {
  MERGE_CONFIRMATION,
  REASON_MAX_LENGTH,
  canConfirmMerge,
  compactList,
  headingRangeLabel,
  mergeErrorMessage,
  mergeSelectionError,
  parseEpisodeId,
  priceLabel,
  type PackageMergePreviewView,
} from "./adminPackageMergePresentation";

/**
 * Admin: merge a duplicate published package into the correct one.
 *
 * The two packages are chosen EXPLICITLY by episode id (pre-filled from the
 * rows the administrator ticked, or typed). The preview is a read-only query
 * keyed on exactly those ids, and the confirm sends the fingerprint of the
 * preview on screen - the server re-derives everything under lock and
 * refuses with PREVIEW_STALE on any drift. Nothing can be confirmed without
 * a reason and the acknowledgement, and any edit drops them.
 */

const PREVIEW_DEBOUNCE_MS = 350;
const STALE_CODES = new Set(["PREVIEW_STALE", "SOURCE_ALREADY_MERGED", "TARGET_ALREADY_MERGED", "RECORD_NOT_ACTIVE"]);

interface AdminPackageMergeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  novelId: number | undefined;
  initialSourceId: number | null;
  initialTargetId: number | null;
  onMerged?: () => void;
}

function initialText(id: number | null): string {
  return id === null ? "" : String(id);
}

export function AdminPackageMergeDialog({
  open,
  onOpenChange,
  novelId,
  initialSourceId,
  initialTargetId,
  onMerged,
}: AdminPackageMergeDialogProps) {
  const utils = trpc.useUtils();
  const [sourceText, setSourceText] = useState(() => initialText(initialSourceId));
  const [targetText, setTargetText] = useState(() => initialText(initialTargetId));
  const [reason, setReason] = useState("");
  const [acceptedFingerprint, setAcceptedFingerprint] = useState<string | null>(null);

  const sourceId = parseEpisodeId(sourceText);
  const targetId = parseEpisodeId(targetText);
  const selectionError = mergeSelectionError(sourceText, targetText);

  // Typing an id must not fire a preview per keystroke.
  const [debounced, setDebounced] = useState<{ source: number | null; target: number | null }>({ source: sourceId, target: targetId });
  useEffect(() => {
    const timer = setTimeout(() => setDebounced({ source: sourceId, target: targetId }), PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [sourceId, targetId]);

  const previewQuery = trpc.admin.packageMerge.preview.useQuery(
    { sourceEpisodeId: debounced.source ?? 0, targetEpisodeId: debounced.target ?? 0 },
    { enabled: open && selectionError === null && debounced.source !== null && debounced.target !== null }
  );
  const execute = trpc.admin.packageMerge.execute.useMutation();

  const preview: PackageMergePreviewView | undefined = previewQuery.data;
  // Only the preview of the ids currently typed may be confirmed.
  const previewMatchesInputs =
    preview !== undefined && preview.source?.id === sourceId && preview.target?.id === targetId;
  const wrongNovel = novelId !== undefined && previewMatchesInputs &&
    (preview?.source?.novelId !== novelId || preview?.target?.novelId !== novelId);
  const acknowledged = Boolean(acceptedFingerprint && acceptedFingerprint === preview?.fingerprint);
  const canConfirm = !wrongNovel && !previewQuery.isError && !previewQuery.isFetching && canConfirmMerge({
    preview,
    previewMatchesInputs,
    reason,
    acknowledged,
    pending: execute.isPending,
  });

  const editSource = (text: string) => {
    setSourceText(text);
    setAcceptedFingerprint(null);
  };
  const editTarget = (text: string) => {
    setTargetText(text);
    setAcceptedFingerprint(null);
  };
  const swap = () => {
    setSourceText(targetText);
    setTargetText(sourceText);
    setAcceptedFingerprint(null);
  };

  const runMerge = async () => {
    if (!canConfirm || !preview?.fingerprint || sourceId === null || targetId === null) return;
    try {
      const result = await execute.mutateAsync({
        sourceEpisodeId: sourceId,
        targetEpisodeId: targetId,
        fingerprint: preview.fingerprint,
        reason: reason.trim(),
        confirmation: MERGE_CONFIRMATION,
      });
      toast.success(
        result.alreadyMerged
          ? "แพ็กคู่นี้ถูกรวมไว้แล้ว ไม่มีการเปลี่ยนแปลงเพิ่ม"
          : `รวมแพ็กสำเร็จ: แพ็ก #${sourceId} ปลดออกจากการขาย ผู้อ่านยังอ่านแพ็ก #${targetId} ได้ตามสิทธิ์เดิม`
      );
      await utils.admin.episodes.list.invalidate();
      await utils.admin.packageMerge.history.invalidate();
      await utils.admin.novels.managementPage.invalidate();
      onMerged?.();
      onOpenChange(false);
    } catch (error) {
      toast.error(mergeErrorMessage(error));
      // What was previewed is no longer true: make the administrator look again.
      if (STALE_CODES.has(error instanceof Error ? error.message : "")) {
        setAcceptedFingerprint(null);
        void previewQuery.refetch();
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!execute.isPending) onOpenChange(next); }}>
      <DialogContent aria-describedby="package-merge-description" className="grid-cols-1 max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>รวมแพ็กซ้ำ</DialogTitle>
          <DialogDescription id="package-merge-description">
            แพ็กต้นทาง (แพ็กเก่า) จะถูกปลดออกจากการขาย และผู้อ่านที่ถือสิทธิ์แพ็กต้นทางจะอ่านแพ็กปลายทางแทน
            ไม่มีการลบเนื้อหา ไม่มีการขายใหม่ และไม่มีการแก้ไขประวัติการซื้อ ย้อนกลับได้จากประวัติการรวม
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:items-end">
            <div className="grid min-w-0 grid-cols-1 gap-2">
              <Label htmlFor="package-merge-source">ID ตอนของแพ็กต้นทาง (แพ็กเก่าที่จะยกเลิก)</Label>
              <Input
                id="package-merge-source"
                inputMode="numeric"
                placeholder="กรอก ID ตอน ไม่ใช่เลขบท"
                value={sourceText}
                onChange={(event) => editSource(event.target.value)}
              />
            </div>
            <Button variant="outline" size="sm" className="sm:mb-0.5" onClick={swap} aria-label="สลับต้นทางและปลายทาง">
              <ArrowLeftRight className="h-4 w-4" />
            </Button>
            <div className="grid min-w-0 grid-cols-1 gap-2">
              <Label htmlFor="package-merge-target">ID ตอนของแพ็กปลายทาง (แพ็กที่จะเก็บไว้)</Label>
              <Input
                id="package-merge-target"
                inputMode="numeric"
                placeholder="กรอก ID ตอน ไม่ใช่เลขบท"
                value={targetText}
                onChange={(event) => editTarget(event.target.value)}
              />
            </div>
          </div>

          {selectionError && <p className="text-sm text-muted-foreground">{selectionError}</p>}

          {!selectionError && previewQuery.isError ? (
            <p role="alert" className="flex items-center gap-2 text-sm text-destructive">
              <AlertTriangle className="h-4 w-4" />
              {mergeErrorMessage(previewQuery.error)}
              <Button size="sm" variant="outline" onClick={() => void previewQuery.refetch()}>ลองใหม่</Button>
            </p>
          ) : preview === undefined ? (
            !selectionError && (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                กำลังตรวจแพ็ก…
              </p>
            )
          ) : wrongNovel ? (
            <p role="alert" className="text-sm text-destructive">แพ็กที่ระบุไม่ได้อยู่ในนิยาย #{novelId} โปรดตรวจ ID ตอนทั้งสองอีกครั้ง</p>
          ) : !selectionError && debounced.source === sourceId && debounced.target === targetId && !previewMatchesInputs ? (
            <p role="alert" className="text-sm text-destructive">ไม่พบแพ็กตาม ID ที่ระบุ โปรดตรวจ ID ตอนทั้งสองอีกครั้ง</p>
          ) : previewMatchesInputs ? (
            <MergePreviewBody preview={preview} />
          ) : null}

          {preview !== undefined && previewMatchesInputs && !wrongNovel && !previewQuery.isError && (
            <section className="space-y-3 rounded-md border p-3" aria-label="ยืนยันการรวมแพ็ก">
              <div className="text-sm">
                <p className="font-medium">สิ่งที่จะเกิดขึ้นเมื่อยืนยัน</p>
                <ul className="mt-1 list-disc space-y-1 pl-5">
                  <li>
                    แพ็กต้นทาง #{preview.source?.id} “{preview.source?.episodeNumber}” ปลดออกจากการขายและแก้ไขไม่ได้อีก (ไม่ถูกลบ)
                  </li>
                  <li>
                    ผู้อ่านที่ถือสิทธิ์แพ็กต้นทางจะอ่านแพ็กปลายทาง #{preview.target?.id} “{preview.target?.episodeNumber}” และบทที่แยกจากแพ็กนี้ได้แทน
                    ไม่ถูกตัดเงินซ้ำ
                  </li>
                  <li>ไม่มีการขายใหม่ ไม่มีการแจ้งเตือน ไม่มีการแก้ไขประวัติการสั่งซื้อ กระเป๋าเงิน หรือของขวัญ</li>
                </ul>
              </div>
              <div className="grid min-w-0 grid-cols-1 gap-2">
                <Label htmlFor="package-merge-reason">เหตุผลที่รวม (บันทึกลงประวัติการตรวจสอบ)</Label>
                <Textarea
                  id="package-merge-reason"
                  maxLength={REASON_MAX_LENGTH}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                />
              </div>
              <label className="flex items-start gap-2 text-sm">
                <Checkbox
                  aria-label="ยืนยันว่าเข้าใจผลของการรวมแพ็ก"
                  className="mt-0.5"
                  checked={acknowledged}
                  onCheckedChange={(checked) => setAcceptedFingerprint(checked === true ? preview.fingerprint : null)}
                />
                <span>
                  ฉันตรวจตัวอย่างข้างต้นแล้ว และเข้าใจว่าแพ็กต้นทางจะปลดออกจากการขาย แก้ไขไม่ได้อีก
                  และผู้อ่านที่ถือสิทธิ์แพ็กต้นทางจะได้สิทธิ์อ่านแพ็กปลายทางแทน
                </span>
              </label>
              <p className="text-xs text-muted-foreground">นิยาย #{preview.source?.novelId} · ยืนยันเฉพาะข้อมูลที่ตรวจแล้วข้างต้น</p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="outline" disabled={execute.isPending} onClick={() => onOpenChange(false)}>ปิด</Button>
                <Button variant="destructive" disabled={!canConfirm} onClick={() => void runMerge()}>
                  {execute.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                  ยืนยันรวมแพ็ก
                </Button>
              </div>
            </section>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

type PackageFactsLike = NonNullable<PackageMergePreviewView["source"]>;

function MergePreviewBody({ preview }: { preview: PackageMergePreviewView }) {
  const { source, target, comparison, ownership } = preview;
  const facts = (pack: PackageFactsLike) => (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
      <dt className="text-muted-foreground">ID ตอน</dt><dd>#{pack.id}</dd>
      <dt className="text-muted-foreground">เลขตอน</dt><dd>{pack.episodeNumber || "—"}</dd>
      <dt className="text-muted-foreground">ชื่อ</dt><dd className="break-words">{pack.title || "—"}</dd>
      <dt className="text-muted-foreground">ราคา</dt><dd>{priceLabel(pack.price, pack.isFree)}</dd>
      <dt className="text-muted-foreground">สถานะ</dt><dd>{pack.isPublished ? "เผยแพร่แล้ว" : "Draft"}</dd>
      <dt className="text-muted-foreground">ความยาวเนื้อหา</dt><dd>{pack.contentLength.toLocaleString("th-TH")} อักษร</dd>
    </dl>
  );

  return (
    <div className="space-y-4 text-sm">
      {preview.blockers.length > 0 && (
        <div role="alert" className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <p className="font-medium text-destructive">รวมแพ็กนี้ไม่ได้</p>
          <ul className="list-disc space-y-0.5 pl-5">
            {preview.blockers.map((blocker) => (
              <li key={blocker.code}>{blocker.message}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-md border p-3">
          <p className="mb-2 font-medium">แพ็กต้นทาง (จะยกเลิก)</p>
          {source ? facts(source) : <p className="text-destructive">ไม่พบแพ็กต้นทาง</p>}
        </div>
        <div className="rounded-md border p-3">
          <p className="mb-2 font-medium">แพ็กปลายทาง (จะเก็บไว้)</p>
          {target ? facts(target) : <p className="text-destructive">ไม่พบแพ็กปลายทาง</p>}
        </div>
      </div>

      {comparison && (
        <div className="rounded-md border p-3">
          <p className="mb-2 font-medium">เนื้อหาและหัวบท</p>
          <ul className="space-y-1">
            <li>หัวบทในแพ็กต้นทาง: {headingRangeLabel(comparison.headingCount.source, comparison.sourceHeadings)}</li>
            <li>หัวบทในแพ็กปลายทาง: {headingRangeLabel(comparison.headingCount.target, comparison.targetHeadings)}</li>
            <li>
              {comparison.headingSetsIdentical
                ? "หัวบทตรงกันทุกบท"
                : `หัวบทไม่ตรงกัน: มีในต้นทางแต่ไม่มีในปลายทาง ${comparison.missingInTarget.length} บท${comparison.missingInTarget.length ? ` (${compactList(comparison.missingInTarget)})` : ""}, มีในปลายทางแต่ไม่มีในต้นทาง ${comparison.extraInTarget.length} บท${comparison.extraInTarget.length ? ` (${compactList(comparison.extraInTarget)})` : ""}`}
            </li>
            <li>
              {comparison.headingOrderIdentical
                ? "ลำดับหัวบทตรงกัน"
                : comparison.headingSetsIdentical ? "ลำดับหัวบทต่างจากกัน" : "ลำดับหัวบทเปรียบเทียบไม่ได้เพราะชุดหัวบทไม่ตรงกัน"}
            </li>
            <li>
              {comparison.contentIdentical
                ? "เนื้อหาเหมือนกันทุกอักษร"
                : comparison.contentIdenticalIgnoringWhitespace
                  ? "เนื้อหาเหมือนกัน ยกเว้นช่องว่างและการจัดบรรทัด"
                  : "เนื้อหาต่างกัน (เนื้อหาของแพ็กปลายทางเป็นสิ่งที่ผู้อ่านจะได้อ่านต่อ)"}
              {" · "}ต้นทาง {comparison.contentLength.source.toLocaleString("th-TH")} อักษร / ปลายทาง {comparison.contentLength.target.toLocaleString("th-TH")} อักษร
            </li>
            <li>
              ชื่อช่วงต้นทาง{comparison.sourceLabelMatchesHeadings ? "ตรง" : "ไม่ตรง"}กับหัวบทที่พบ · ชื่อช่วงปลายทาง
              {comparison.targetLabelMatchesHeadings ? "ตรง" : "ไม่ตรง"}กับหัวบทที่พบ
            </li>
          </ul>
        </div>
      )}

      {ownership && (
        <div className="rounded-md border p-3">
          <p className="mb-2 font-medium">สิทธิ์ของผู้อ่าน (นับจากสิทธิ์จริง ไม่มีการออกสิทธิ์ใหม่)</p>
          <table className="w-full table-fixed text-xs sm:table-auto sm:text-sm">
            <thead>
              <tr>
                <th scope="col" className="py-1 text-left font-medium">แพ็ก</th>
                <th scope="col" className="py-1 text-right font-medium">คำสั่งซื้อ</th>
                <th scope="col" className="py-1 text-right font-medium">กระเป๋าเงิน</th>
                <th scope="col" className="py-1 text-right font-medium">ของขวัญ</th>
                <th scope="col" className="py-1 text-right font-medium">ผู้อ่านรวม</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="py-1">ต้นทาง #{source?.id}</td>
                <td className="py-1 text-right tabular-nums">{ownership.source.orders}</td>
                <td className="py-1 text-right tabular-nums">{ownership.source.wallet}</td>
                <td className="py-1 text-right tabular-nums">{ownership.source.gifts}</td>
                <td className="py-1 text-right tabular-nums">{ownership.source.totalOwners}</td>
              </tr>
              <tr>
                <td className="py-1">ปลายทาง #{target?.id}</td>
                <td className="py-1 text-right tabular-nums">{ownership.target.orders}</td>
                <td className="py-1 text-right tabular-nums">{ownership.target.wallet}</td>
                <td className="py-1 text-right tabular-nums">{ownership.target.gifts}</td>
                <td className="py-1 text-right tabular-nums">{ownership.target.totalOwners}</td>
              </tr>
            </tbody>
          </table>
          <ul className="mt-2 space-y-1">
            <li>ผู้อ่านที่ถือสิทธิ์ทั้งสองแพ็ก (ไม่ได้สิทธิ์เพิ่ม ไม่ถูกนับซ้ำ): {ownership.overlap.toLocaleString("th-TH")} คน</li>
            <li className="font-medium">ผู้อ่านที่จะได้สิทธิ์อ่านแพ็กปลายทางเพิ่ม: {ownership.newRights.toLocaleString("th-TH")} คน</li>
          </ul>
        </div>
      )}

      <div className="rounded-md border p-3">
        <p className="mb-2 font-medium">คำสั่งซื้อและโครงสร้างบท</p>
        <ul className="space-y-1">
          <li>คำสั่งซื้อที่ยังชำระไม่เสร็จ: {preview.commerce.pendingOrders} รายการ · คำขออัปเกรดแพ็กที่ค้างอยู่: {preview.commerce.pendingUpgrades} รายการ</li>
          <li>รายการในตะกร้าที่อ้างถึงแพ็กต้นทาง: {preview.commerce.cartLines} รายการ (ชำระเงินไม่ได้ ต้องเลือกแพ็กปลายทางใหม่)</li>
          <li>บทที่แมปเข้าแพ็ก: ต้นทาง {preview.mappings.source.length} บท · ปลายทาง {preview.mappings.target.length} บท</li>
          <li>อยู่ในการรวมอื่นอยู่แล้ว: ต้นทาง {preview.merges.sourceActive ? "ใช่" : "ไม่"} · ปลายทาง {preview.merges.targetActive ? "ใช่" : "ไม่"}</li>
        </ul>
      </div>

      {preview.warnings.length > 0 && (
        <div className="space-y-1 rounded-md border border-amber-500/50 bg-amber-500/5 p-3">
          <p className="flex items-center gap-2 font-medium">
            <AlertTriangle className="h-4 w-4 text-amber-600" />
            คำเตือน (ไม่กีดขวางการรวม แต่ควรตรวจก่อนยืนยัน)
          </p>
          <ul className="list-disc space-y-0.5 pl-5">
            {preview.warnings.map((warning) => (
              <li key={warning.code}>{warning.message}</li>
            ))}
          </ul>
        </div>
      )}

      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        {preview.canMerge ? <Badge variant="secondary">ตรวจแล้ว: รวมได้</Badge> : <Badge variant="outline">ตรวจแล้ว: ยังรวมไม่ได้</Badge>}
      </p>
    </div>
  );
}

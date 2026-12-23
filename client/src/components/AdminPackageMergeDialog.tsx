import { useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, ArrowLeftRight, BadgeCheck, Check, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import {
  archiveOf,
  archiveSummaryLines,
  COVERAGE_MODE_TEXT,
  invalidateMergeCaches,
  MATCH_STATUS_TEXT,
  MERGE_ACKNOWLEDGEMENT_TEXT,
  MERGE_CONFIRMATION,
  MERGE_DIALOG_CACHE_KEYS,
  MERGE_READER_CACHE_KEYS,
  REASON_MAX_LENGTH,
  blockerSuggestion,
  canConfirmMerge,
  compactList,
  confirmationNeeds,
  coverageMatchKind,
  headingRangeLabel,
  isLegacyPrice,
  judgeCoverage,
  judgeDirection,
  mergeArchiveConsequences,
  mergeErrorMessage,
  mergeSelectionError,
  parseEpisodeId,
  priceLabel,
  recommendPrimary,
  unmetConfirmRequirements,
  type ConfirmMergeGate,
  type ConfirmationNeeds,
  type CoverageVerdict,
  type DirectionVerdict,
  type OwnershipSummaryView,
  type PackageCoverageMatchView,
  type PackageFactsView,
  type PackageMergePreviewView,
} from "./adminPackageMergePresentation";

/**
 * Admin: merge a duplicate published package into the one that is kept.
 *
 * IPE-PACK-MERGE-02 - the two packages are an unordered PAIR, typed or
 * pre-filled from the rows the administrator ticked; the order they were
 * ticked in never decides anything. Both directions are previewed so that
 * each card states what keeping that package would do, and the package to
 * keep is chosen EXPLICITLY on its card. The direction (source -> primary)
 * follows from that choice alone, the preview that may be confirmed is the
 * one of exactly that direction, and every affirmation is bound to it and
 * to the preview's fingerprint - the server re-derives everything under
 * lock and refuses with PREVIEW_STALE on any drift.
 *
 * IPE-PACK-MERGE-03 - the source is REMOVED from the episode list, not left
 * as a Draft. The dialog says exactly what that takes before the
 * acknowledgement can be ticked, states what Writer Studio still names (a
 * blocker the server enforces), and refreshes every list a removed package
 * appears in once the merge is done.
 */

const PREVIEW_DEBOUNCE_MS = 350;
/** Chapter numbers listed before the rest fold behind a "show all". */
const LIST_LIMIT = 20;
/** Reasons shown on a card that cannot be kept; the full list follows once it is chosen anyway. */
const CARD_BLOCKER_LIMIT = 3;
/** What the server answers when what was previewed no longer holds: the administrator looks again, affirming nothing from before. */
const STALE_CODES = new Set(["PREVIEW_STALE", "SOURCE_ALREADY_MERGED", "TARGET_ALREADY_MERGED", "RECORD_NOT_ACTIVE"]);
/**
 * What the server answers when an affirmation the coverage calls for was not
 * given. The same preview stays valid: what was affirmed for it stays
 * affirmed, and the preview is only read again so the box is on screen.
 */
const AFFIRMATION_CODES = new Set(["EXPANSION_CONFIRMATION_REQUIRED", "CONTENT_CONFIRMATION_REQUIRED"]);

interface AdminPackageMergeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  novelId: number | undefined;
  /** Pre-fills the first id; which package is kept is chosen in the dialog. */
  initialSourceId: number | null;
  /** Pre-fills the second id; which package is kept is chosen in the dialog. */
  initialTargetId: number | null;
  onMerged?: () => void;
}

interface Affirmations {
  /** `${sourceId}:${targetId}:${fingerprint}` - the one direction of the one preview these belong to. */
  key: string;
  acknowledged: boolean;
  expansion: boolean;
  content: boolean;
}

/** One package as its card shows it. */
interface PackageSide {
  pack: PackageFactsView;
  headingCount: number;
  headings: Array<string | number>;
  labelMatches: boolean;
  owners: OwnershipSummaryView | null;
}

function initialText(id: number | null): string {
  return id === null ? "" : String(id);
}

/** Read one package off a preview; its facts are the same whichever side it is on. */
function sideOf(preview: PackageMergePreviewView, role: "source" | "target"): PackageSide | null {
  const pack = preview[role];
  if (!pack) return null;
  const comparison = preview.comparison;
  return {
    pack,
    headingCount: comparison?.headingCount[role] ?? 0,
    headings: comparison ? (role === "source" ? comparison.sourceHeadings : comparison.targetHeadings) : [],
    labelMatches: role === "source" ? comparison?.sourceLabelMatchesHeadings === true : comparison?.targetLabelMatchesHeadings === true,
    owners: preview.ownership ? preview.ownership[role] : null,
  };
}

/** A complete list of chapter numbers; a long one is summarized with the full list one click away. Block context only. */
function ChapterNumbers({ values }: { values: string[] }) {
  if (values.length <= LIST_LIMIT) return <>{values.join(", ")}</>;
  return (
    <details className="min-w-0">
      <summary className="cursor-pointer">{compactList(values, LIST_LIMIT)}</summary>
      <div className="break-words">{values.join(", ")}</div>
    </details>
  );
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
  const [firstText, setFirstText] = useState(() => initialText(initialSourceId));
  const [secondText, setSecondText] = useState(() => initialText(initialTargetId));
  // The package to keep, by id. Chosen on its card and never pre-selected.
  const [primaryId, setPrimaryId] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [affirmed, setAffirmed] = useState<Affirmations | null>(null);

  const execute = trpc.admin.packageMerge.execute.useMutation();
  const busy = execute.isPending;

  const firstId = parseEpisodeId(firstText);
  const secondId = parseEpisodeId(secondText);
  const selectionError = mergeSelectionError(firstText, secondText);

  // Typing an id must not fire a preview per keystroke.
  const [debounced, setDebounced] = useState<{ first: number | null; second: number | null }>({ first: firstId, second: secondId });
  useEffect(() => {
    const timer = setTimeout(() => setDebounced({ first: firstId, second: secondId }), PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [firstId, secondId]);

  const queryEnabled = open && selectionError === null && debounced.first !== null && debounced.second !== null;
  // The pair in both directions: the second package kept, and the first kept.
  const keepSecondQuery = trpc.admin.packageMerge.preview.useQuery(
    { sourceEpisodeId: debounced.first ?? 0, targetEpisodeId: debounced.second ?? 0 },
    { enabled: queryEnabled }
  );
  const keepFirstQuery = trpc.admin.packageMerge.preview.useQuery(
    { sourceEpisodeId: debounced.second ?? 0, targetEpisodeId: debounced.first ?? 0 },
    { enabled: queryEnabled }
  );

  const keepSecond: PackageMergePreviewView | undefined = keepSecondQuery.data;
  const keepFirst: PackageMergePreviewView | undefined = keepFirstQuery.data;
  // Both directions have answered for exactly the two ids on screen, once the
  // debounce has settled. Until then nothing of the old pair is shown.
  const pair =
    debounced.first === firstId && debounced.second === secondId && firstId !== null && secondId !== null &&
    keepSecond !== undefined && keepFirst !== undefined &&
    keepSecond.source?.id === firstId && keepSecond.target?.id === secondId
      ? { first: firstId, second: secondId }
      : null;
  const answered = keepSecond !== undefined && keepFirst !== undefined && debounced.first === firstId && debounced.second === secondId;
  const wrongNovel = novelId !== undefined && pair !== null &&
    (keepSecond?.source?.novelId !== novelId || keepSecond?.target?.novelId !== novelId);

  // The direction follows from the explicit choice alone: the chosen package
  // is kept, the other one is retired.
  const chosenId = pair !== null && primaryId !== null && (primaryId === pair.first || primaryId === pair.second) ? primaryId : null;
  const sourceId = chosenId === null ? null : chosenId === pair?.first ? pair.second : pair?.first ?? null;
  const targetId = chosenId;
  // Only the preview of exactly the direction chosen, for the ids on screen, may be confirmed.
  const activeQuery = chosenId !== null && chosenId === pair?.first ? keepFirstQuery : keepSecondQuery;
  const active: PackageMergePreviewView | undefined = activeQuery.data;
  const previewMatchesInputs = chosenId !== null &&
    active?.source?.id === sourceId && active?.target?.id === targetId;

  const verdict = judgeCoverage(active);
  const needs = confirmationNeeds(verdict);
  const activeDirection = judgeDirection(active);
  const confirmKey = chosenId !== null && active?.fingerprint ? `${sourceId}:${targetId}:${active.fingerprint}` : null;
  // Affirmations are void for any other direction, pair or fingerprint.
  const live = affirmed !== null && confirmKey !== null && affirmed.key === confirmKey ? affirmed : null;

  const gate: ConfirmMergeGate = {
    preview: active,
    previewMatchesInputs,
    primarySelected: chosenId !== null,
    reason,
    acknowledged: live?.acknowledged === true,
    confirmExpansion: live?.expansion === true,
    confirmContentChange: live?.content === true,
    pending: busy,
  };
  const unmet = unmetConfirmRequirements(gate);
  const canConfirm = !wrongNovel && !activeQuery.isError && !activeQuery.isFetching && canConfirmMerge(gate);

  const toggle = (field: "acknowledged" | "expansion" | "content", checked: boolean) => {
    if (confirmKey === null) return;
    setAffirmed((current) => {
      const base: Affirmations = current?.key === confirmKey
        ? current
        : { key: confirmKey, acknowledged: false, expansion: false, content: false };
      if (field === "acknowledged") return { ...base, acknowledged: checked };
      if (field === "expansion") return { ...base, expansion: checked };
      return { ...base, content: checked };
    });
  };

  const editFirst = (text: string) => {
    setFirstText(text);
    setPrimaryId(null);
    setAffirmed(null);
  };
  const editSecond = (text: string) => {
    setSecondText(text);
    setPrimaryId(null);
    setAffirmed(null);
  };
  const choosePrimary = (id: number) => {
    if (id === chosenId) return;
    setPrimaryId(id);
    setAffirmed(null);
  };
  // Swapping turns the direction around: the package that was to be retired is kept instead.
  const swap = () => {
    if (sourceId !== null) choosePrimary(sourceId);
  };

  const runMerge = async () => {
    if (!canConfirm || !active?.fingerprint || sourceId === null || targetId === null) return;
    try {
      const result = await execute.mutateAsync({
        sourceEpisodeId: sourceId,
        targetEpisodeId: targetId,
        fingerprint: active.fingerprint,
        reason: reason.trim(),
        confirmation: MERGE_CONFIRMATION,
        ...(needs.expansion ? { confirmExpansion: true } : {}),
        ...(needs.content ? { confirmContentChange: true } : {}),
      });
      toast.success(
        result.alreadyMerged
          ? "แพ็กคู่นี้ถูกรวมไว้แล้ว ไม่มีการเปลี่ยนแปลงเพิ่ม"
          : `รวมแพ็กสำเร็จ: แพ็ก #${sourceId} ถูกลบออกจากรายการตอน (เก็บสำเนาไว้กู้คืนได้) ผู้อ่านยังอ่านแพ็ก #${targetId} ได้ตามสิทธิ์เดิม`
      );
      // The episode list, the merge history and the novel's counts first; then
      // every reader-side list a removed package was on.
      await invalidateMergeCaches(utils, MERGE_DIALOG_CACHE_KEYS);
      await invalidateMergeCaches(utils, MERGE_READER_CACHE_KEYS);
      onMerged?.();
      onOpenChange(false);
    } catch (error) {
      toast.error(mergeErrorMessage(error));
      const code = error instanceof Error ? error.message : "";
      // Both directions are read again: the cards are drawn from either.
      if (STALE_CODES.has(code)) {
        // What was previewed is no longer true: make the administrator look again.
        setAffirmed(null);
        refetch();
      } else if (AFFIRMATION_CODES.has(code)) {
        // The server wants an affirmation this screen did not offer. The
        // affirmations already given stay bound to this preview; a preview
        // that comes back changed voids them on its own.
        refetch();
      }
    }
  };

  const refetch = () => {
    void keepFirstQuery.refetch();
    void keepSecondQuery.refetch();
  };

  // What each card says about keeping its package: the first is kept in the
  // (second -> first) preview, the second in the (first -> second) one.
  const firstSide = pair && keepSecond ? sideOf(keepSecond, "source") : null;
  const secondSide = pair && keepSecond ? sideOf(keepSecond, "target") : null;
  const firstVerdict = judgeDirection(keepFirst, { loading: pair === null, error: keepFirstQuery.isError });
  const secondVerdict = judgeDirection(keepSecond, { loading: pair === null, error: keepSecondQuery.isError });
  const recommendation = pair
    ? recommendPrimary(
        {
          id: pair.first,
          verdict: firstVerdict,
          counterpart: secondSide?.pack ?? null,
          counterpartLabelMatches: secondSide?.labelMatches ?? null,
        },
        {
          id: pair.second,
          verdict: secondVerdict,
          counterpart: firstSide?.pack ?? null,
          counterpartLabelMatches: firstSide?.labelMatches ?? null,
        }
      )
    : null;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent aria-describedby="package-merge-description" className="grid-cols-1 max-h-[92dvh] overflow-y-auto sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>รวมแพ็กซ้ำ</DialogTitle>
          <DialogDescription id="package-merge-description">
            เลือกสองแพ็กของนิยายเดียวกัน ระบบจะตรวจทั้งสองทิศทางและเทียบบทให้ แล้วเลือกแพ็กที่จะเก็บไว้เป็นแพ็กหลัก
            อีกแพ็กจะถูกลบออกจากรายการตอนทั้งแถว (ไม่เหลือเป็น Draft) โดยเก็บสำเนาทุกช่องไว้เพื่อกู้คืน และผู้อ่านที่ถือสิทธิ์แพ็กนั้นจะได้สิทธิ์อ่านแพ็กหลักเป็นสิทธิ์ถาวร
            ไม่มีการขายใหม่ ไม่มีการแก้ไขประวัติการซื้อ และใบเสร็จเดิมยังแสดงชื่อแพ็กเดิมได้ ย้อนกลับได้จากประวัติการรวม
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
          <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="grid min-w-0 gap-2">
              <Label htmlFor="package-merge-first">ID ตอนของแพ็กแรก</Label>
              <Input
                id="package-merge-first"
                inputMode="numeric"
                placeholder="กรอก ID ตอน ไม่ใช่เลขบท"
                value={firstText}
                disabled={busy}
                onChange={(event) => editFirst(event.target.value)}
              />
            </div>
            <div className="grid min-w-0 gap-2">
              <Label htmlFor="package-merge-second">ID ตอนของแพ็กที่สอง</Label>
              <Input
                id="package-merge-second"
                inputMode="numeric"
                placeholder="กรอก ID ตอน ไม่ใช่เลขบท"
                value={secondText}
                disabled={busy}
                onChange={(event) => editSecond(event.target.value)}
              />
            </div>
          </div>

          {selectionError && <p className="text-sm text-muted-foreground">{selectionError}</p>}

          {!selectionError && (keepFirstQuery.isError || keepSecondQuery.isError) ? (
            <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
              <AlertTriangle className="h-4 w-4" />
              {mergeErrorMessage(keepSecondQuery.error ?? keepFirstQuery.error)}
              <Button size="sm" variant="outline" onClick={refetch}>ลองใหม่</Button>
            </p>
          ) : !selectionError && pair === null ? (
            answered ? (
              <div role="alert" className="space-y-1 text-sm text-destructive">
                <p>ไม่พบแพ็กตาม ID ที่ระบุ โปรดตรวจ ID ตอนทั้งสองอีกครั้ง</p>
                {keepSecond?.blockers.map((blocker) => (
                  <p key={blocker.code}>{blocker.message}</p>
                ))}
              </div>
            ) : (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                กำลังตรวจแพ็ก…
              </p>
            )
          ) : wrongNovel ? (
            <p role="alert" className="text-sm text-destructive">แพ็กที่ระบุไม่ได้อยู่ในนิยาย #{novelId} โปรดตรวจ ID ตอนทั้งสองอีกครั้ง</p>
          ) : (
            <>
              <p className="text-sm" aria-live="polite">
                {chosenId === null
                  ? "ยังไม่ได้เลือกแพ็กหลัก: เลือกแพ็กที่จะเก็บไว้ขายต่อจากการ์ดด้านล่าง อีกแพ็กจะเป็นต้นทางที่ปลดออกจากการขาย"
                  : `เลือกแล้ว: เก็บแพ็ก #${targetId} เป็นแพ็กหลัก และปลดแพ็ก #${sourceId} ออกจากการขาย`}
              </p>

              {pair && firstSide && secondSide && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <PackageCard
                    side={firstSide}
                    counterpartId={pair.second}
                    role={chosenId === null ? null : chosenId === pair.first ? "primary" : "source"}
                    verdict={firstVerdict}
                    recommendation={recommendation?.primaryId === pair.first ? recommendation.reasons : null}
                    needs={chosenId === pair.first ? needs : null}
                    otherRuns={secondVerdict.status === "mergeable"}
                    chosen={chosenId === pair.first}
                    busy={busy}
                    onChoose={() => choosePrimary(pair.first)}
                  />
                  <PackageCard
                    side={secondSide}
                    counterpartId={pair.first}
                    role={chosenId === null ? null : chosenId === pair.second ? "primary" : "source"}
                    verdict={secondVerdict}
                    recommendation={recommendation?.primaryId === pair.second ? recommendation.reasons : null}
                    needs={chosenId === pair.second ? needs : null}
                    otherRuns={firstVerdict.status === "mergeable"}
                    chosen={chosenId === pair.second}
                    busy={busy}
                    onChoose={() => choosePrimary(pair.second)}
                  />
                </div>
              )}

              {chosenId !== null && sourceId !== null && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 p-3 text-sm">
                  <p>
                    ทิศทาง: ปลด <span className="font-medium">แพ็กต้นทาง #{sourceId}</span>
                    <ArrowLeftRight className="mx-2 inline h-4 w-4 text-muted-foreground" aria-hidden="true" />
                    เก็บ <span className="font-medium">แพ็กหลัก #{targetId}</span>
                  </p>
                  <Button variant="outline" size="sm" disabled={busy} onClick={swap} aria-label="สลับต้นทางและปลายทาง">
                    <ArrowLeftRight className="h-4 w-4" />
                    สลับทิศทาง
                  </Button>
                </div>
              )}

              {chosenId !== null && previewMatchesInputs && active && sourceId !== null && targetId !== null && (
                <>
                  <MergePreviewBody preview={active} direction={activeDirection} verdict={verdict} needs={needs} />

                  <section className="space-y-3 rounded-md border p-3" aria-label="ยืนยันการรวมแพ็ก">
                    <div className="text-sm">
                      <p className="font-medium">สิ่งที่จะเกิดขึ้นเมื่อยืนยัน</p>
                      <ul className="mt-1 list-disc space-y-1 pl-5" aria-label="ผลของการรวมแพ็ก">
                        {mergeArchiveConsequences({
                          sourceId,
                          targetId,
                          sourceEpisodeNumber: active.source?.episodeNumber ?? "",
                          targetEpisodeNumber: active.target?.episodeNumber ?? "",
                          archive: archiveOf(active),
                          newRights: active.ownership?.newRights ?? 0,
                          overlap: active.ownership?.overlap ?? 0,
                          expansion: needs.expansion ? { chapters: verdict.extra.length } : null,
                          content: needs.content ? { chapters: verdict.edited.length } : null,
                        }).map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    </div>

                    <div className="grid min-w-0 grid-cols-1 gap-2">
                      <Label htmlFor="package-merge-reason">เหตุผลที่รวม (บันทึกลงประวัติการตรวจสอบ)</Label>
                      <Textarea
                        id="package-merge-reason"
                        maxLength={REASON_MAX_LENGTH}
                        value={reason}
                        disabled={busy}
                        onChange={(event) => setReason(event.target.value)}
                      />
                    </div>

                    <div className="space-y-2">
                      <label className="flex items-start gap-2 text-sm">
                        <Checkbox
                          aria-label="ยืนยันว่าเข้าใจผลของการรวมแพ็ก"
                          className="mt-0.5"
                          disabled={busy}
                          checked={live?.acknowledged === true}
                          onCheckedChange={(checked) => toggle("acknowledged", checked === true)}
                        />
                        <span>{MERGE_ACKNOWLEDGEMENT_TEXT}</span>
                      </label>
                      {needs.expansion && (
                        <label className="flex items-start gap-2 text-sm">
                          <Checkbox
                            aria-label="ยืนยันว่าผู้อ่านจะได้สิทธิ์อ่านบทเพิ่ม"
                            className="mt-0.5"
                            disabled={busy}
                            checked={live?.expansion === true}
                            onCheckedChange={(checked) => toggle("expansion", checked === true)}
                          />
                          <span>
                            ฉันเข้าใจว่าแพ็กหลัก #{targetId} มีบทเพิ่ม {verdict.extra.length} บท (บทที่{" "}
                            {compactList(verdict.extra, LIST_LIMIT)}) ผู้อ่านที่ถือสิทธิ์แพ็กต้นทางจะได้อ่านบทเหล่านี้เพิ่ม
                          </span>
                        </label>
                      )}
                      {needs.content && (
                        <label className="flex items-start gap-2 text-sm">
                          <Checkbox
                            aria-label="ยืนยันว่าทราบว่าเนื้อหาบทถูกแก้ไข"
                            className="mt-0.5"
                            disabled={busy}
                            checked={live?.content === true}
                            onCheckedChange={(checked) => toggle("content", checked === true)}
                          />
                          <span>
                            ฉันได้ตรวจบทที่เนื้อหาถูกแก้ไขแล้ว ({verdict.edited.length} บท: บทที่{" "}
                            {compactList(verdict.edited.map((match) => match.source), LIST_LIMIT)}) และเข้าใจว่าผู้อ่านจะได้อ่านเนื้อหาของแพ็กหลักแทนเนื้อหาเดิม
                          </span>
                        </label>
                      )}
                    </div>

                    {unmet.length > 0 && (
                      <div className="rounded-md bg-muted/50 p-2 text-xs">
                        <p className="font-medium">ก่อนยืนยันยังต้อง:</p>
                        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
                          {unmet.map((item) => (
                            <li key={item}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <p className="text-xs text-muted-foreground">
                      นิยาย #{active.source?.novelId} · ทิศทาง: ปลด #{sourceId} → เก็บ #{targetId} · ยืนยันเฉพาะข้อมูลที่ตรวจแล้วข้างต้น
                    </p>
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>ปิด</Button>
                      <Button variant="destructive" disabled={!canConfirm} onClick={() => void runMerge()}>
                        {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                        ยืนยันรวมแพ็ก
                      </Button>
                    </div>
                  </section>
                </>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

interface PackageCardProps {
  side: PackageSide;
  /** The other package of the pair, which is retired if this one is kept. */
  counterpartId: number;
  role: "source" | "primary" | null;
  /** The verdict of keeping this package. */
  verdict: DirectionVerdict;
  /** Why this is the package to keep; null when it is not highlighted. */
  recommendation: string[] | null;
  /** Affirmations keeping this package would call for. */
  needs: ConfirmationNeeds | null;
  /** The other direction runs: the other package can be kept instead. */
  otherRuns: boolean;
  chosen: boolean;
  busy: boolean;
  onChoose: () => void;
}

function PackageCard({ side, counterpartId, role, verdict, recommendation, needs, otherRuns, chosen, busy, onChoose }: PackageCardProps) {
  const { pack, owners } = side;
  const highlighted = recommendation !== null;
  const extraConfirmations = needs
    ? [
        ...(needs.expansion ? ["สิทธิ์อ่านบทเพิ่ม"] : []),
        ...(needs.content ? ["เนื้อหาบทถูกแก้ไข"] : []),
      ]
    : [];
  return (
    <article
      aria-label={`แพ็ก #${pack.id}`}
      className={cn(
        "min-w-0 rounded-lg border p-3",
        chosen && "border-primary ring-1 ring-primary",
        !chosen && highlighted && "border-primary/60 bg-primary/5"
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">แพ็ก #{pack.id}</h3>
        {role === "primary" && <Badge>แพ็กหลัก (จะเก็บไว้)</Badge>}
        {role === "source" && <Badge variant="destructive">แพ็กต้นทาง (จะยกเลิก)</Badge>}
        {verdict.status === "mergeable" && (
          <Badge variant={highlighted ? "default" : "secondary"}>{highlighted ? "แนะนำ" : "เลือกเป็นแพ็กหลักได้"}</Badge>
        )}
        {verdict.status === "blocked" && (
          <Badge variant="outline" className="border-destructive/40 text-destructive">เลือกเป็นแพ็กหลักไม่ได้</Badge>
        )}
      </div>
      {highlighted && (
        <p className="mt-2 flex items-start gap-1.5 text-xs text-primary">
          <BadgeCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>แนะนำให้เลือกเป็นแพ็กหลัก: {recommendation.join(" · ")}</span>
        </p>
      )}

      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <dt className="text-muted-foreground">เลขตอน (ป้าย)</dt>
        <dd>{pack.episodeNumber || "—"}</dd>
        <dt className="text-muted-foreground">บทจริงในเนื้อหา</dt>
        <dd>
          {headingRangeLabel(side.headingCount, side.headings)}
          <span className={side.labelMatches ? "text-muted-foreground" : "text-amber-600"}>
            {" · "}{side.labelMatches ? "ตรงกับป้าย" : "ไม่ตรงกับป้าย"}
          </span>
        </dd>
        <dt className="text-muted-foreground">ชื่อ</dt>
        <dd className="break-words">{pack.title || "—"}</dd>
        <dt className="text-muted-foreground">ราคา</dt>
        <dd className="tabular-nums">
          {priceLabel(pack.price, pack.isFree)}
          {isLegacyPrice(pack.price, pack.isFree) && <span className="text-muted-foreground"> (อาจเป็นราคาแพ็กเก่า)</span>}
        </dd>
        <dt className="text-muted-foreground">สถานะ</dt>
        <dd>{pack.isPublished ? "เผยแพร่แล้ว" : "Draft"}</dd>
        <dt className="text-muted-foreground">ความยาวเนื้อหา</dt>
        <dd className="tabular-nums">{pack.contentLength.toLocaleString("th-TH")} อักษร</dd>
        <dt className="text-muted-foreground">ผู้ถือสิทธิ์</dt>
        <dd className="tabular-nums">
          {owners
            ? `${owners.totalOwners.toLocaleString("th-TH")} คน (คำสั่งซื้อ ${owners.orders} · กระเป๋าเงิน ${owners.wallet} · ของขวัญ ${owners.gifts})`
            : "—"}
        </dd>
      </dl>

      <div className="mt-3 space-y-1 border-t pt-3 text-sm">
        {verdict.status === "loading" ? (
          <p className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            กำลังตรวจ…
          </p>
        ) : verdict.status === "error" ? (
          <p className="text-destructive">ตรวจทิศทางนี้ไม่สำเร็จ</p>
        ) : verdict.status === "mergeable" ? (
          <>
            <p className="text-muted-foreground">ผู้อ่านที่ถือสิทธิ์แพ็ก #{counterpartId} จะอ่านแพ็กนี้แทน</p>
            {extraConfirmations.length > 0 && (
              <p className="text-amber-700">ต้องยืนยันเพิ่มก่อนรวม: {extraConfirmations.join(" · ")}</p>
            )}
          </>
        ) : (
          <>
            <ul className="list-disc space-y-0.5 pl-5">
              {verdict.blockers.slice(0, CARD_BLOCKER_LIMIT).map((blocker) => (
                <li key={blocker.code}>{blocker.message}</li>
              ))}
            </ul>
            {verdict.blockers.length > CARD_BLOCKER_LIMIT && (
              <p className="text-muted-foreground">และอีก {verdict.blockers.length - CARD_BLOCKER_LIMIT} ข้อ แสดงครบเมื่อเลือกแพ็กนี้</p>
            )}
            {otherRuns && (
              <p className="text-muted-foreground">อีกแพ็ก #{counterpartId} เลือกเป็นแพ็กหลักได้</p>
            )}
          </>
        )}
      </div>

      <Button
        type="button"
        className="mt-3 w-full"
        variant={chosen ? "default" : "outline"}
        aria-pressed={chosen}
        aria-label={`เลือกแพ็ก #${pack.id} เป็นแพ็กหลัก`}
        disabled={busy || verdict.status === "loading" || verdict.status === "error"}
        onClick={onChoose}
      >
        {chosen && <Check className="h-4 w-4" />}
        {chosen ? "เป็นแพ็กหลักที่เลือก" : "เลือกแพ็กนี้เป็นแพ็กหลัก"}
      </Button>
    </article>
  );
}

function MergePreviewBody({
  preview,
  direction,
  verdict,
  needs,
}: {
  preview: PackageMergePreviewView;
  direction: DirectionVerdict;
  verdict: CoverageVerdict;
  needs: ConfirmationNeeds;
}) {
  const { source, target, comparison, ownership } = preview;
  const notable: PackageCoverageMatchView[] = [...verdict.renumbered, ...verdict.edited, ...verdict.unproven];
  return (
    <div className="space-y-4 text-sm">
      {direction.blockers.length > 0 && (
        <div role="alert" className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <p className="font-medium text-destructive">รวมแพ็กนี้ไม่ได้</p>
          <ul className="list-disc space-y-1 pl-5">
            {direction.blockers.map((blocker) => (
              <li key={blocker.code}>
                {blocker.message}
                {blockerSuggestion(blocker.code) && (
                  <p className="text-muted-foreground">แนะนำ: {blockerSuggestion(blocker.code)}</p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <section className="space-y-2 rounded-md border p-3" aria-label="การเทียบบท">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-medium">การเทียบบท: ต้นทาง #{source?.id} → แพ็กหลัก #{target?.id}</h3>
          {verdict.coverage && (
            <Badge variant={verdict.blocker ? "destructive" : notable.length > 0 || verdict.extra.length > 0 ? "outline" : "secondary"}>
              {COVERAGE_MODE_TEXT[verdict.coverage.mode]}
            </Badge>
          )}
        </div>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
          <li>ตรงกันทั้งเลขบทและเนื้อหา: {verdict.identical.length} บท</li>
          {verdict.renumbered.length > 0 && <li>เลขบทเปลี่ยน: {verdict.renumbered.length} บท</li>}
          {verdict.edited.length > 0 && <li className="font-medium text-amber-700">เนื้อหาบทถูกแก้ไข: {verdict.edited.length} บท</li>}
          {verdict.missing.length > 0 && <li className="font-medium text-destructive">บทขาด: {verdict.missing.length} บท</li>}
          {verdict.extra.length > 0 && <li>บทเพิ่มในแพ็กหลัก: {verdict.extra.length} บท</li>}
        </ul>

        {verdict.missing.length > 0 && (
          <div className="break-words text-destructive">
            บทที่มีในต้นทางแต่ไม่มีในแพ็กหลัก (ผู้อ่านจะสูญเสียบทเหล่านี้): <ChapterNumbers values={verdict.missing} />
          </div>
        )}
        {verdict.extra.length > 0 && (
          <div className="break-words">
            บทเพิ่มในแพ็กหลัก (ผู้อ่านที่ถือสิทธิ์ต้นทางจะได้อ่านเพิ่ม): <ChapterNumbers values={verdict.extra} />
          </div>
        )}

        {notable.length > 0 && (
          <div className="max-h-64 overflow-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-muted">
                <tr>
                  <th scope="col" className="px-2 py-1 text-left font-medium">บทในต้นทาง</th>
                  <th scope="col" className="px-2 py-1 text-left font-medium">บทในแพ็กหลัก</th>
                  <th scope="col" className="px-2 py-1 text-left font-medium">ผลการเทียบ</th>
                </tr>
              </thead>
              <tbody>
                {notable.map((match) => {
                  const kind = coverageMatchKind(match);
                  return (
                    <tr key={`${match.source}>${match.target}`} className="border-t">
                      <td className="px-2 py-1 tabular-nums">บทที่ {match.source}</td>
                      <td className="px-2 py-1 tabular-nums">บทที่ {match.target}</td>
                      <td className={cn("px-2 py-1", kind === "edited" && "text-amber-700", kind === "unproven" && "text-destructive")}>
                        {MATCH_STATUS_TEXT[kind]}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {verdict.identical.length > 0 && (
          <details>
            <summary className="cursor-pointer text-muted-foreground">
              บทที่ตรงกันทั้งเลขบทและเนื้อหา {verdict.identical.length} บท (คลิกเพื่อดูรายการ)
            </summary>
            <div className="mt-1"><ChapterNumbers values={verdict.identical.map((match) => match.source)} /></div>
          </details>
        )}

        {comparison && (
          <ul className="space-y-1 border-t pt-2">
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
        )}
      </section>

      {ownership && (
        <div className="rounded-md border p-3">
          <p className="mb-2 font-medium">สิทธิ์ของผู้อ่าน (นับจากสิทธิ์จริง ไม่มีการขายใหม่ ไม่มีการแก้ไขใบเสร็จ)</p>
          <div className="overflow-x-auto">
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
          </div>
          <ul className="mt-2 space-y-1">
            <li>ผู้อ่านที่ถือสิทธิ์ทั้งสองแพ็ก (ไม่ได้สิทธิ์เพิ่ม ไม่ถูกนับซ้ำ): {ownership.overlap.toLocaleString("th-TH")} คน</li>
            <li className="font-medium">ผู้อ่านที่จะได้สิทธิ์อ่านแพ็กปลายทางเพิ่ม: {ownership.newRights.toLocaleString("th-TH")} คน</li>
            {needs.expansion && ownership.newRights > 0 && (
              <li>ผู้อ่านเหล่านี้จะได้อ่านบทเพิ่ม {verdict.extra.length} บท ที่ต้นทางไม่มี</li>
            )}
            {needs.content && ownership.newRights > 0 && (
              <li>ผู้อ่านเหล่านี้จะอ่านเนื้อหาที่แก้ไขแล้วของ {verdict.edited.length} บท แทนเนื้อหาเดิม</li>
            )}
            {verdict.renumbered.length > 0 && ownership.newRights > 0 && (
              <li>
                เลขบทจะเป็นเลขของแพ็กหลัก เช่น บทที่ {verdict.renumbered[0].source} → บทที่ {verdict.renumbered[0].target}
              </li>
            )}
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
          {archiveSummaryLines(archiveOf(preview)).map((line) => (
            <li key={line}>{line}</li>
          ))}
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
        {direction.status === "mergeable" ? <Badge variant="secondary">ตรวจแล้ว: รวมได้</Badge> : <Badge variant="outline">ตรวจแล้ว: ยังรวมไม่ได้</Badge>}
      </p>
    </div>
  );
}

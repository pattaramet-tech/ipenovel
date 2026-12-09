import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  workspaceEditorialDraftParagraphs,
  workspaceEditorialDraftTabs,
  workspaceEditorialDrafts,
  workspaceEditorialStructuralConfirmations,
  workspaceEditorialWorkItems,
  workspaceKanbanBoards,
  workspaceKanbanCards,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { EDITORIAL_BOARD_SLUG } from "./editorialBoard.domain";
import type { EditorialAccessPolicy } from "./editorialAccess.service";
import { getEditorialDraftReadModel } from "./editorialDraft.service";
import { normalizeEditorialText, type EditorialDraftDocument } from "./editorialDraft.domain";
import { headingAndSequenceFindings } from "./editorialFullChecker.domain";
import { requireBoundWorkspaceNovel } from "./novelBindingAccess.service";
import {
  CONTINUITY_ENGINE_MAX_PAIR_CHARS,
  EDITORIAL_CONTINUITY_SCAN_VERSION,
  analyzeChapterContinuity,
  buildContinuityCoverage,
  continuityFindingsFromEngine,
  continuityWindows,
  limitContinuityFindings,
  mergeContinuityFindings,
  orderContinuityPacks,
  summarizeContinuityFindings,
  type ContinuityChapterInput,
  type ContinuityCoverage,
  type ContinuityDuplicateCoverage,
  type ContinuityFinding,
  type ContinuityPackInput,
} from "./continuityScan.domain";
import {
  evaluateEditorialStructuralAnomalies,
  type EditorialStructuralAnomaly,
  type EditorialStructuralTabInput,
} from "./editorialStructuralAnomaly.domain";

// IPE-PLUGIN-001E continuity scan service - the read-only answer to "where is
// this novel's chapter sequence broken?" (duplicate / missing / out-of-order
// chapters, packs that overlap or leave a gap, duplicated or truncated
// chapters).
//
// Two scopes, both pure reads (no checker run is persisted and no Kanban card
// moves - unlike checker.run):
//   - pack scope  (packId):   the existing text-based engines run over the
//     pack's latest draft (evaluateEditorialStructuralAnomalies + the full
//     checker's heading findings - the SAME logic checker.run persists),
//     merged with the metadata analysis, plus chapter boundary previews so a
//     review agent can judge whether each chapter follows from the previous
//     one. Checks whose work is linear in the text run over every tab of the
//     pack, and so does the comparison for identical text. The near-identical
//     comparison is the one part that grows with the square of the tab count
//     and runs synchronously on the event loop (measured: 300 tabs -> 28 s),
//     so it is bounded: the whole pack when it fits
//     CONTINUITY_ENGINE_MAX_PAIR_CHARS, otherwise one window of it per call -
//     and the windows together compare every pair of chapter tabs exactly
//     once. The answer's `coverage` says which window it is, how many there
//     are and which comes next, so a finding is never dropped in silence.
//   - novel scope (novelId):  a text-free pass over the latest drafts of
//     every pack of the novel, so cross-pack duplicates, gaps and overlaps
//     are found without loading a single paragraph of text.

export const CONTINUITY_BOUNDARY_MAX_CHARS = 200;
/**
 * Boundaries are a reading aid, not the result: the first pairs in reading
 * order only, so they cannot dominate the answer (a pair is ~1.2 KB of Thai
 * text; the agent reads the other chapters with chapter.read).
 */
export const CONTINUITY_BOUNDARY_MAX_PAIRS = 20;
/** The answer lists at most this many packs / chapter headers (the findings are capped by the domain). */
export const CONTINUITY_PACKS_MAX = 100;
export const CONTINUITY_CHAPTERS_MAX = 100;

export class WorkspaceContinuityScanError extends Error {
  constructor(
    readonly code:
      | "DATABASE_UNAVAILABLE"
      | "PACK_NOT_FOUND"
      | "DRAFT_NOT_FOUND"
      | "WINDOW_INVALID"
      | "WINDOW_CONFLICT",
    message: string
  ) {
    super(message);
    this.name = "WorkspaceContinuityScanError";
  }
}

export type ContinuityScanResult = {
  scope: "pack" | "novel";
  scanVersion: string;
  workspaceId: number;
  novelId: number;
  packId: number | null;
  /** "engine" = text-based engines ran (pack scope); "metadata" = text-free (novel scope). */
  analysis: "engine" | "metadata";
  /**
   * What the answer checked. `status: "partial"` means this answer covers one
   * window of a pack too large for one call: `scope` says which window.
   * `nextWindow` names what to ask for next - the rest of this answer's
   * findings, then the next window - or null when neither is left.
   */
  coverage: ContinuityCoverage;
  /** Packs of the scan scope (one in pack scope). */
  packCount: number;
  /**
   * In reading order. Every pack of the scope while that fits in
   * CONTINUITY_PACKS_MAX; beyond that, only the packs a returned finding
   * refers to - `pack.list` is the complete index.
   */
  packs: Array<{
    packId: number;
    episodeNumber: string | null;
    draftId: number | null;
    version: number | null;
    draftSha256: string | null;
    chapterCount: number;
  }>;
  /** True when `packs` holds fewer than `packCount` entries. */
  packsTruncated: boolean;
  /** How many latest-draft chapters the scan looked at. */
  chapterCount: number;
  /**
   * Pack scope: every chapter of the pack in reading order while that fits in
   * CONTINUITY_CHAPTERS_MAX. Otherwise only the chapters a returned finding
   * (or a chapter boundary) refers to - the whole index of a long novel is
   * what chapter.list is for, and it would dwarf the findings in the answer.
   */
  chapters: Array<{
    chapterId: number;
    packId: number;
    tabOrder: number;
    sourceTabId: string;
    title: string;
    chapterNumber: string | null;
    chapterTitle: string | null;
    paragraphCount: number;
  }>;
  /** True when `chapters` does not hold every chapter the scan looked at. */
  chaptersTruncated: boolean;
  /**
   * At most CONTINUITY_FINDINGS_MAX findings of the answer, every error before
   * any info; `summary` counts every finding of the answer. For a pack too
   * large for one call, the answer that starts the scan (and each further
   * page of it) holds the whole pack's findings and the first window's; an
   * answer for any other window holds only the near-identical chapters its
   * window compared.
   */
  findings: ContinuityFinding[];
  /**
   * True when `findings` holds fewer than `summary.findingCount` entries: the
   * rest come with the next cursor, in the same order. The scan runs again
   * for every page, and a cursor for a further page names the list it was
   * cut from; one for another list is refused.
   */
  findingsTruncated: boolean;
  /** Position of `findings[0]` among all findings of the answer: 0, then 100, 200 ... from page to page. */
  findingsFrom: number;
  summary: ReturnType<typeof summarizeContinuityFindings>;
  /**
   * Pack scope only: the end of one chapter and the start of the next, for
   * judging continuity - between the chapters the answer compared with the
   * ones after them (the whole pack, or one window's).
   */
  boundaries: Array<{ fromChapterId: number; toChapterId: number; tail: string; head: string }>;
  boundariesTruncated: boolean;
};

async function database() {
  const db = await getDb();
  if (!db) {
    throw new WorkspaceContinuityScanError(
      "DATABASE_UNAVAILABLE",
      "Continuity scan database is unavailable."
    );
  }
  return db;
}

/**
 * The editorial episode packs of one novel binding - the SAME definition the
 * plugin's pack tools use (IPE-PLUGIN-001C: new_episode work item with package
 * saleMode whose card is active on the workspace's active editorial board), so
 * every chapterId a scan returns is readable through chapter.list/read.
 */
async function loadNovelPacks(db: any, bindingId: number) {
  return await db
    .select({
      packId: workspaceEditorialWorkItems.id,
      episodeNumber: workspaceEditorialWorkItems.episodeNumber,
    })
    .from(workspaceEditorialWorkItems)
    .innerJoin(workspaceKanbanCards, eq(workspaceEditorialWorkItems.cardId, workspaceKanbanCards.id))
    .innerJoin(
      workspaceKanbanBoards,
      and(
        eq(workspaceKanbanBoards.id, workspaceKanbanCards.boardId),
        eq(workspaceKanbanBoards.slug, EDITORIAL_BOARD_SLUG),
        eq(workspaceKanbanBoards.status, "active")
      )
    )
    .where(
      and(
        eq(workspaceEditorialWorkItems.workspaceNovelId, bindingId),
        eq(workspaceEditorialWorkItems.workItemType, "new_episode"),
        eq(workspaceEditorialWorkItems.saleMode, "package"),
        eq(workspaceKanbanCards.status, "active")
      )
    )
    .orderBy(asc(workspaceEditorialWorkItems.id));
}

/** Chapter tabs of the LATEST draft of each pack, with a per-tab paragraph count (no text is read). */
async function loadChapterIndex(db: any, packIds: number[]) {
  if (packIds.length === 0) return [];
  const latestDraftVersion = sql`(
    select max(latestVersions.version) from ${workspaceEditorialDrafts} latestVersions
    where latestVersions.workItemId = ${workspaceEditorialDrafts.workItemId}
  )`;
  return await db
    .select({
      packId: workspaceEditorialDrafts.workItemId,
      draftId: workspaceEditorialDrafts.id,
      version: workspaceEditorialDrafts.version,
      draftSha256: workspaceEditorialDrafts.draftSha256,
      chapterId: workspaceEditorialDraftTabs.id,
      tabOrder: workspaceEditorialDraftTabs.tabOrder,
      sourceTabId: workspaceEditorialDraftTabs.sourceTabId,
      title: workspaceEditorialDraftTabs.title,
      chapterNumber: workspaceEditorialDraftTabs.chapterNumber,
      chapterTitle: workspaceEditorialDraftTabs.chapterTitle,
      structuralSha256: workspaceEditorialDraftTabs.structuralSha256,
      paragraphCount: sql<string>`(
        select count(*) from ${workspaceEditorialDraftParagraphs} counted
        where counted.draftTabId = ${workspaceEditorialDraftTabs.id}
      )`,
    })
    .from(workspaceEditorialDraftTabs)
    .innerJoin(workspaceEditorialDrafts, eq(workspaceEditorialDrafts.id, workspaceEditorialDraftTabs.draftId))
    .where(
      and(
        inArray(workspaceEditorialDrafts.workItemId, packIds),
        eq(workspaceEditorialDrafts.version, latestDraftVersion)
      )
    )
    .orderBy(asc(workspaceEditorialDrafts.workItemId), asc(workspaceEditorialDraftTabs.tabOrder));
}

function buildBoundaries(
  tabs: ReadonlyArray<{ chapterId: number; paragraphs: Array<{ paragraphOrder: number; text: string }> }>
): { boundaries: ContinuityScanResult["boundaries"]; truncated: boolean } {
  // The pipeline appends a generated "จบตอน" marker to every narrative
  // chapter (editorialDraft.domain.ts); it says nothing about the flow.
  const meaningful = (paragraphs: Array<{ paragraphOrder: number; text: string }>) =>
    paragraphs
      .slice()
      .sort((left, right) => left.paragraphOrder - right.paragraphOrder)
      .map(paragraph => normalizeEditorialText(paragraph.text))
      .filter(
        text =>
          text.length > 0 &&
          !/^[_\-=*#~•·.]{3,}$/.test(text.replace(/\s+/g, "")) &&
          !/^จบตอน[.!…]*$/i.test(text.replace(/\s+/g, ""))
      );
  const boundaries: ContinuityScanResult["boundaries"] = [];
  for (let index = 1; index < tabs.length; index += 1) {
    if (boundaries.length >= CONTINUITY_BOUNDARY_MAX_PAIRS) {
      return { boundaries, truncated: true };
    }
    const previous = meaningful(tabs[index - 1]!.paragraphs);
    const next = meaningful(tabs[index]!.paragraphs);
    // Skip the next chapter's own heading line - the question is whether its
    // first body paragraph follows from the previous chapter's last one.
    const nextBody = next.length > 1 ? next.slice(1) : next;
    const tail = previous.length > 0 ? previous[previous.length - 1]! : "";
    const head = nextBody.length > 0 ? nextBody[0]! : "";
    if (!tail && !head) continue;
    boundaries.push({
      fromChapterId: tabs[index - 1]!.chapterId,
      toChapterId: tabs[index]!.chapterId,
      tail: tail.slice(-CONTINUITY_BOUNDARY_MAX_CHARS),
      head: head.slice(0, CONTINUITY_BOUNDARY_MAX_CHARS),
    });
  }
  return { boundaries, truncated: false };
}

export async function scanNovelContinuity(input: {
  actorUserId: number;
  workspaceId: number;
  novelId: number;
  /** Given: one pack is scanned with the text-based engines. Absent: the whole novel, text-free. */
  packId?: number | null;
  /**
   * Pack scope only, optional: run window `index` of a pack too large for
   * one call, as cut for draft `draftId` - what `coverage.nextWindow` of the
   * answer before it carried. Without it one call compares the whole pack
   * when that fits the budget, and the first window when it does not.
   * `offset` lists the answer's findings from that position on: an answer
   * holds one page of at most CONTINUITY_FINDINGS_MAX findings, and
   * `coverage.nextWindow` names the next page before the next window. With
   * `offset` comes `tag`, the list of findings that page was cut from.
   */
  window?: { index: number; draftId: number; offset?: number; tag?: string };
  /**
   * Server-side override of CONTINUITY_ENGINE_MAX_PAIR_CHARS (tests lower it
   * to exercise the windows on a small fixture) - never taken from a client.
   */
  engineBudgetPairChars?: number;
  /** IPE-PLUGIN-001E: set by server/plugin wiring only - never client input. */
  accessPolicy?: EditorialAccessPolicy;
}): Promise<ContinuityScanResult> {
  const db = await database();
  const bindingId = await requireBoundWorkspaceNovel(db, input);

  const novelPacks: Array<{ packId: number; episodeNumber: string | null }> = (
    await loadNovelPacks(db, bindingId)
  ).map((pack: any) => ({ packId: Number(pack.packId), episodeNumber: pack.episodeNumber ?? null }));
  const packId = input.packId ?? null;
  const packsInScope =
    packId === null ? novelPacks : novelPacks.filter(pack => pack.packId === packId);
  // A pack of another novel (or an unknown id) is indistinguishable from a
  // nonexistent one - no existence oracle.
  if (packId !== null && packsInScope.length === 0) {
    throw new WorkspaceContinuityScanError("PACK_NOT_FOUND", "Episode pack was not found in this novel.");
  }

  const tabRows = await loadChapterIndex(
    db,
    packsInScope.map(pack => pack.packId)
  );
  const draftByPack = new Map<number, { draftId: number; version: number; draftSha256: string }>();
  const chapters: ContinuityChapterInput[] = tabRows.map((row: any) => {
    const packKey = Number(row.packId);
    if (!draftByPack.has(packKey)) {
      draftByPack.set(packKey, {
        draftId: Number(row.draftId),
        version: Number(row.version),
        draftSha256: row.draftSha256,
      });
    }
    return {
      chapterId: Number(row.chapterId),
      packId: packKey,
      tabOrder: Number(row.tabOrder),
      sourceTabId: row.sourceTabId,
      title: row.title,
      chapterNumber: row.chapterNumber ?? null,
      chapterTitle: row.chapterTitle ?? null,
      paragraphCount: Number(row.paragraphCount),
      structuralSha256: row.structuralSha256,
    };
  });
  const packInputs: ContinuityPackInput[] = orderContinuityPacks(
    packsInScope.map(pack => ({
      packId: pack.packId,
      episodeNumber: pack.episodeNumber,
      draftId: draftByPack.get(pack.packId)?.draftId ?? null,
      version: draftByPack.get(pack.packId)?.version ?? null,
      draftSha256: draftByPack.get(pack.packId)?.draftSha256 ?? null,
    }))
  );
  // A pack whose source was never imported has nothing to check yet.
  const packs = packInputs.filter(pack => pack.draftId !== null);

  const budgetPairChars = input.engineBudgetPairChars ?? CONTINUITY_ENGINE_MAX_PAIR_CHARS;
  let engineFindings: ContinuityFinding[] = [];
  // The findings a window answer adds - kept ahead of the findings cap.
  let windowLead: ReadonlySet<ContinuityFinding> = new Set();
  let boundaries: ContinuityScanResult["boundaries"] = [];
  let boundariesTruncated = false;
  let coverage: ContinuityCoverage = buildContinuityCoverage({
    kind: "novel",
    tabCount: chapters.length,
    packCount: packs.length,
    // Not read for a novel scan; a pack's comparison is what it describes.
    duplicateContent: { kind: "pack" },
    nextWindow: null,
  });
  const chapterCount = new Map<number, number>();
  for (const chapter of chapters) {
    chapterCount.set(chapter.packId, (chapterCount.get(chapter.packId) ?? 0) + 1);
  }

  // Pack scope: which window this answer is about (null when one call is the
  // whole pack), the window that follows it in the chain, the draft the chain
  // was cut for, and how far the pairwise comparison got.
  let answerWindow: number | null = null;
  let followingWindow: number | null = null;
  let packDraftId = 0;
  let packTabCount = 0;
  let compared: ContinuityDuplicateCoverage = { kind: "pack" };

  if (packId !== null) {
    const pack = packInputs[0];
    if (!pack || pack.draftId === null) {
      throw new WorkspaceContinuityScanError(
        "DRAFT_NOT_FOUND",
        "Import a source and create a Workspace Draft before scanning."
      );
    }
    // The real Workspace read model - same access policy discipline as
    // draft.get - loads the pack's latest draft with every paragraph. Its
    // tabs already carry the EditorialDraftTab shape (tab row + parsed
    // fingerprint sequence/warnings + paragraphs ordered by paragraphOrder).
    const readModel: any = await getEditorialDraftReadModel({
      actorUserId: input.actorUserId,
      workspaceId: input.workspaceId,
      workItemId: packId,
      accessPolicy: input.accessPolicy ?? "workspace_route",
    });
    const documentTabs = (readModel.tabs ?? []) as Array<
      EditorialDraftDocument["tabs"][number] & { id: number }
    >;
    const orderedTabs = [...documentTabs].sort(
      (left, right) => left.tabOrder - right.tabOrder || left.sourceTabId.localeCompare(right.sourceTabId)
    );
    const structuralTabsOf = (tabs: typeof orderedTabs): EditorialStructuralTabInput[] =>
      tabs.map(tab => ({
        sourceTabId: tab.sourceTabId,
        tabOrder: tab.tabOrder,
        tabTitle: tab.title,
        chapterNumber: tab.chapterNumber,
        chapterTitle: tab.chapterTitle,
        paragraphs: tab.paragraphs.map(paragraph => ({
          paragraphKey: paragraph.paragraphKey,
          paragraphOrder: paragraph.paragraphOrder,
          sourceParagraphIndex: paragraph.sourceParagraphIndex,
          text: paragraph.text,
        })),
      }));
    const confirmationRows: Array<{ anomalyKey: string }> = await db
      .select({ anomalyKey: workspaceEditorialStructuralConfirmations.anomalyKey })
      .from(workspaceEditorialStructuralConfirmations)
      .where(
        and(
          eq(workspaceEditorialStructuralConfirmations.workItemId, packId),
          eq(workspaceEditorialStructuralConfirmations.draftId, pack.draftId),
          eq(workspaceEditorialStructuralConfirmations.status, "confirmed")
        )
      );

    // (1) Over EVERY tab, whatever the size of the pack: every check whose
    // work is linear in the text (tab shape, chapter numbers against the pack
    // range, headings) and - once the pack fits one call - the whole pairwise
    // comparison. A bigger pack gets only the comparison for IDENTICAL text
    // here, a plain string comparison; the near-identical comparison is the
    // one part that grows with the square of the tab count and runs on the
    // event loop (measured: 300 tabs -> 28 s).
    const plans = continuityWindows(orderedTabs, { budgetPairChars });
    const fitsOneCall = plans.length <= 1;
    if (input.window && input.window.draftId !== pack.draftId) {
      throw new WorkspaceContinuityScanError(
        "WINDOW_CONFLICT",
        "The pack's draft changed since this window was cut for it. Scan the pack again without a cursor."
      );
    }
    packDraftId = pack.draftId;
    packTabCount = orderedTabs.length;
    if (fitsOneCall && input.window && input.window.index !== 0) {
      // The pack now fits one call: there is no chain to continue, only the
      // pages of the one answer (window 0).
      throw new WorkspaceContinuityScanError(
        "WINDOW_INVALID",
        `This pack is compared in one call; window number ${input.window.index} does not exist.`
      );
    }
    const wholePack = evaluateEditorialStructuralAnomalies({
      tabs: structuralTabsOf(orderedTabs),
      episodeNumber: pack.episodeNumber,
      ...(fitsOneCall ? {} : { duplicateContent: "exact" as const }),
    });
    const headingFindings = headingAndSequenceFindings({
      tabs: documentTabs,
      warnings: [],
    });

    // (2) The near-identical comparison of a pack above the budget: one
    // window per call, and the windows together compare every pair of chapter
    // tabs exactly once - nothing is left out and nothing is compared twice.
    // A window is only valid for the draft it was cut for (checked above):
    // the plugin encodes both in the cursor it hands back. The answer's
    // coverage says which window it is, how many there are and which is next.
    let structuralAnomalies = wholePack.anomalies;
    // The near-identical anomalies one window of the chain compared.
    const windowAnomalies: EditorialStructuralAnomaly[] = [];
    // The chapters whose boundaries the answer previews.
    let boundaryTabs: ReadonlyArray<(typeof orderedTabs)[number]> = orderedTabs;
    if (!fitsOneCall) {
      const plan = input.window ? plans[input.window.index] : plans[0];
      if (!plan) {
        throw new WorkspaceContinuityScanError(
          "WINDOW_INVALID",
          `This pack has ${plans.length} windows; window number ${input.window?.index} does not exist.`
        );
      }
      // The window's tabs: those compared with the tabs after them, and those
      // tabs. No episode number on this pass: the pack-range anomalies were
      // already taken from the whole pack above, and a window is not the
      // pack. Only the near-identical pairs of the window are new - identical
      // pairs are already in the whole-pack pass.
      const windowIndexes = new Set<number>([
        ...plan.rows,
        ...Array.from({ length: plan.last - plan.first + 1 }, (_, offset) => plan.first + offset),
      ]);
      const windowTabs = orderedTabs.filter((_, index) => windowIndexes.has(index));
      const windowPass = evaluateEditorialStructuralAnomalies({
        tabs: structuralTabsOf(windowTabs),
        nearIdenticalPivots: new Set(plan.rows.map(index => orderedTabs[index]!.sourceTabId)),
      });
      windowAnomalies.push(
        ...windowPass.anomalies.filter(anomaly => anomaly.anomalyType === "duplicate_content_near")
      );
      structuralAnomalies = [...wholePack.anomalies, ...windowAnomalies];
      compared = {
        kind: "window",
        index: plan.index,
        count: plan.count,
        chapters: {
          fromTabOrder: orderedTabs[plan.rows[0]!]!.tabOrder,
          toTabOrder: orderedTabs[plan.rows[plan.rows.length - 1]!]!.tabOrder,
        },
        comparedWith: {
          fromTabOrder: orderedTabs[plan.first]!.tabOrder,
          toTabOrder: orderedTabs[plan.last]!.tabOrder,
        },
        tabCount: windowTabs.length,
      };
      // The reading aid follows the chapters compared with the ones after
      // them, and the first chapter after those - so consecutive windows
      // leave no chapter transition out.
      boundaryTabs = plan.rows
        .concat(plan.rows[plan.rows.length - 1]! + 1)
        .filter(index => index < orderedTabs.length)
        .map(index => orderedTabs[index]!);
      answerWindow = plan.index;
      followingWindow = plan.index + 1 < plan.count ? plan.index + 1 : null;
    }
    // The answer that starts a scan - and every further page of its findings -
    // holds the whole pack's findings and its window's. Every other answer
    // follows a cursor and carries only what its window adds: a chain over a
    // big pack must not repeat the pack's own errors in every answer.
    const opening = answerWindow === null || answerWindow === 0;
    engineFindings = continuityFindingsFromEngine({
      structuralAnomalies: opening ? structuralAnomalies : windowAnomalies,
      headingFindings: opening ? headingFindings : [],
      chapters,
      confirmedSourceNoteKeys: new Set(confirmationRows.map(row => row.anomalyKey)),
    });
    // The first answer must never drop what its window found behind the
    // pack's own errors.
    const windowKeys = new Set(windowAnomalies.map(anomaly => anomaly.anomalyKey));
    windowLead = new Set(engineFindings.filter(finding => finding.evidenceKey !== null && windowKeys.has(finding.evidenceKey)));

    const built = buildBoundaries(boundaryTabs.map(tab => ({ chapterId: tab.id, paragraphs: tab.paragraphs })));
    boundaries = built.boundaries;
    boundariesTruncated = built.truncated;
  }

  // An answer that follows a cursor to a window other than the first carries
  // only what that window adds: no metadata findings.
  const opening = answerWindow === null || answerWindow === 0;
  const metadataFindings =
    packId !== null && !opening
      ? []
      : analyzeChapterContinuity({
          chapters,
          packs,
          includeInPackDuplicateContent: packId === null,
        });
  const allFindings =
    packId === null ? metadataFindings : mergeContinuityFindings(engineFindings, metadataFindings);
  const summary = summarizeContinuityFindings(allFindings);

  // A pack scan lists its findings a page at a time, in one order that never
  // changes for a draft, so the pages reach every finding exactly once.
  const findingsFrom = packId !== null ? input.window?.offset ?? 0 : 0;
  const limited = limitContinuityFindings(allFindings, windowLead, findingsFrom);
  // A page is a slice of the list it was cut from. The scan runs again for
  // every page and the cursor names that list: one it was not cut for is
  // refused, never re-sliced, which would list a finding twice or leave one
  // out. Today the list follows from the draft alone (a pack that has a draft
  // keeps its episode range), so this holds the paging to that without
  // depending on it.
  if (findingsFrom > 0 && input.window?.tag !== limited.tag) {
    throw new WorkspaceContinuityScanError(
      "WINDOW_CONFLICT",
      "The scan's findings changed since this cursor was cut: the pack's draft is the same, but what the scan reports for it is not. Scan the pack again without a cursor."
    );
  }
  if (findingsFrom > allFindings.length || (findingsFrom > 0 && findingsFrom === allFindings.length)) {
    throw new WorkspaceContinuityScanError(
      "WINDOW_INVALID",
      `The scan cursor asks for findings from position ${findingsFrom}, but this answer has ${allFindings.length}.`
    );
  }
  const findings = limited.findings;
  if (packId !== null) {
    // What to ask for next: the rest of this answer's findings, then the next
    // window - null only when neither is left.
    const nextOffset = limited.nextOffset;
    const tag = limited.tag;
    coverage = buildContinuityCoverage({
      kind: "pack",
      tabCount: packTabCount,
      packCount: 1,
      duplicateContent: compared,
      nextWindow:
        nextOffset !== null && tag !== null
          ? { index: answerWindow ?? 0, draftId: packDraftId, offset: nextOffset, tag }
          : followingWindow !== null
            ? { index: followingWindow, draftId: packDraftId, offset: 0 }
            : null,
    });
    if (findingsFrom > 0) {
      // A further page of an answer repeats no reading aid.
      boundaries = [];
      boundariesTruncated = false;
    }
  }

  // The chapter and pack indexes are bounded: complete while they fit, and
  // beyond that only what a returned finding (or, in pack scope, a chapter
  // boundary) refers to.
  const referenced = new Set(findings.flatMap(finding => finding.chapterIds));
  for (const boundary of boundaries) {
    referenced.add(boundary.fromChapterId);
    referenced.add(boundary.toChapterId);
  }
  const listEveryChapter = packId !== null && chapters.length <= CONTINUITY_CHAPTERS_MAX;
  const listedChapters = listEveryChapter
    ? chapters
    : chapters.filter(chapter => referenced.has(chapter.chapterId));
  const referencedPacks = new Set(findings.flatMap(finding => finding.packIds));
  const listEveryPack = packId !== null || packInputs.length <= CONTINUITY_PACKS_MAX;
  const listedPacks = listEveryPack
    ? packInputs
    : packInputs.filter(pack => referencedPacks.has(pack.packId));

  return {
    scope: packId === null ? "novel" : "pack",
    scanVersion: EDITORIAL_CONTINUITY_SCAN_VERSION,
    workspaceId: input.workspaceId,
    novelId: input.novelId,
    packId,
    analysis: packId === null ? "metadata" : "engine",
    coverage,
    /** Where `findings` starts among all findings of this answer (0, then 100, 200 ... while `findingsTruncated` is true). */
    findingsFrom,
    packCount: packInputs.length,
    packs: listedPacks
      .slice(0, CONTINUITY_PACKS_MAX)
      .map(pack => ({
        packId: pack.packId,
        episodeNumber: pack.episodeNumber,
        draftId: pack.draftId,
        version: pack.version,
        draftSha256: pack.draftSha256,
        chapterCount: chapterCount.get(pack.packId) ?? 0,
      })),
    packsTruncated: packInputs.length !== Math.min(listedPacks.length, CONTINUITY_PACKS_MAX),
    chapterCount: chapters.length,
    chapters: listedChapters
      .slice(0, CONTINUITY_CHAPTERS_MAX)
      .map(chapter => ({
        chapterId: chapter.chapterId,
        packId: chapter.packId,
        tabOrder: chapter.tabOrder,
        sourceTabId: chapter.sourceTabId,
        title: chapter.title,
        chapterNumber: chapter.chapterNumber,
        chapterTitle: chapter.chapterTitle,
        paragraphCount: chapter.paragraphCount,
      })),
    chaptersTruncated: chapters.length !== Math.min(listedChapters.length, CONTINUITY_CHAPTERS_MAX),
    findings,
    findingsTruncated: limited.truncated,
    summary,
    boundaries,
    boundariesTruncated,
  };
}

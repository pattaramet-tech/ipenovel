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
  EDITORIAL_CONTINUITY_SCAN_VERSION,
  analyzeChapterContinuity,
  continuityFindingsFromEngine,
  mergeContinuityFindings,
  orderContinuityPacks,
  summarizeContinuityFindings,
  type ContinuityChapterInput,
  type ContinuityFinding,
  type ContinuityPackInput,
} from "./continuityScan.domain";
import {
  evaluateEditorialStructuralAnomalies,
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
//     one.
//   - novel scope (novelId):  a text-free pass over the latest drafts of
//     every pack of the novel, so cross-pack duplicates, gaps and overlaps
//     are found without loading a single paragraph of text.

export const CONTINUITY_BOUNDARY_MAX_CHARS = 300;
/** Boundaries are a reading aid, not the result - stop before they dominate the response. */
export const CONTINUITY_BOUNDARY_MAX_PAIRS = 60;

export class WorkspaceContinuityScanError extends Error {
  constructor(
    readonly code: "DATABASE_UNAVAILABLE" | "PACK_NOT_FOUND" | "DRAFT_NOT_FOUND",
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
  packs: Array<{
    packId: number;
    episodeNumber: string | null;
    draftId: number | null;
    version: number | null;
    draftSha256: string | null;
    chapterCount: number;
  }>;
  /** How many latest-draft chapters the scan looked at. */
  chapterCount: number;
  /**
   * Pack scope: every chapter of the pack, in reading order. Novel scope: only
   * the chapters a finding refers to - the whole index of a long novel is what
   * chapter.list is for, and it would dwarf the findings in the response.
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
  findings: ContinuityFinding[];
  summary: ReturnType<typeof summarizeContinuityFindings>;
  /** Pack scope only: the end of one chapter and the start of the next, for judging continuity. */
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
  tabs: Array<{ chapterId: number; paragraphs: Array<{ paragraphOrder: number; text: string }> }>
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

  let engineFindings: ContinuityFinding[] = [];
  let boundaries: ContinuityScanResult["boundaries"] = [];
  let boundariesTruncated = false;
  const chapterCount = new Map<number, number>();
  for (const chapter of chapters) {
    chapterCount.set(chapter.packId, (chapterCount.get(chapter.packId) ?? 0) + 1);
  }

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
    const structuralTabs: EditorialStructuralTabInput[] = documentTabs.map(tab => ({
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
    const structural = evaluateEditorialStructuralAnomalies({
      tabs: structuralTabs,
      episodeNumber: pack.episodeNumber,
    });
    const headingFindings = headingAndSequenceFindings({
      tabs: documentTabs,
      warnings: [],
    });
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
    engineFindings = continuityFindingsFromEngine({
      structuralAnomalies: structural.anomalies,
      headingFindings,
      chapters,
      confirmedSourceNoteKeys: new Set(confirmationRows.map(row => row.anomalyKey)),
    });
    const built = buildBoundaries(
      documentTabs.map(tab => ({ chapterId: tab.id, paragraphs: tab.paragraphs }))
    );
    boundaries = built.boundaries;
    boundariesTruncated = built.truncated;
  }

  const metadataFindings = analyzeChapterContinuity({
    chapters,
    packs,
    includeInPackDuplicateContent: packId === null,
  });
  const findings =
    packId === null ? metadataFindings : mergeContinuityFindings(engineFindings, metadataFindings);
  const referenced = new Set(findings.flatMap(finding => finding.chapterIds));

  return {
    scope: packId === null ? "novel" : "pack",
    scanVersion: EDITORIAL_CONTINUITY_SCAN_VERSION,
    workspaceId: input.workspaceId,
    novelId: input.novelId,
    packId,
    analysis: packId === null ? "metadata" : "engine",
    packs: packInputs.map(pack => ({
      packId: pack.packId,
      episodeNumber: pack.episodeNumber,
      draftId: pack.draftId,
      version: pack.version,
      draftSha256: pack.draftSha256,
      chapterCount: chapterCount.get(pack.packId) ?? 0,
    })),
    chapterCount: chapters.length,
    chapters: chapters
      .filter(chapter => packId !== null || referenced.has(chapter.chapterId))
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
    findings,
    summary: summarizeContinuityFindings(findings),
    boundaries,
    boundariesTruncated,
  };
}

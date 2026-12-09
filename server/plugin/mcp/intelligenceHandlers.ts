import type { PluginVisibleWorkspace, PluginWorkspacePack } from "../store";
import {
  PLUGIN_CHAPTER_PAGE_DEFAULT_CHARS,
  PLUGIN_CHAPTER_PAGE_DEFAULT_LIMIT,
  assembleChapterPage,
  chapterPagePosition,
  decodeChapterReadCursor,
  decodeContinuityScanCursor,
  encodeContinuityScanCursor,
  type ChapterReadArgs,
  type ContinuityScanArgs,
  type IssueListArgs,
  type IssueLogArgs,
  type IssueUpdateArgs,
  type NovelMemorySetArgs,
  type PluginChapterHeader,
  type PluginChapterPage,
  type PluginChapterParagraph,
  type ReviewCheckpointGetArgs,
  type ReviewCheckpointSetArgs,
  type StoryDataListArgs,
  type StoryDataUpsertArgs,
  type StoryStandardsSetArgs,
} from "./intelligence";
import {
  mapEditorialServiceError,
  type EditorialToolStatus,
} from "./handlers";

// IPE-PLUGIN-001E MCP tool handlers - the AI Editorial Intelligence slice.
//
// Same shape as the 001C/001D handlers: pure orchestrators with every loader
// injected, tenant lineage proven FIRST (the 001C boundary - foreign, paused,
// unlinked and missing resources are all indistinguishable NOT_FOUND), then
// the REAL Workspace services are invoked via deps with actorUserId =
// principal.userId (never client-supplied). The access policy is chosen by
// the wiring (server/plugin/mcp/protocol.ts defaultIntelligenceToolDeps),
// so the service re-proves the caller's effective role as defense in depth.
// Service failures map to typed statuses by ERROR CODE only.

type Principal = { userId: number };
type NovelTarget = { workspaceId: number; novelId: number };

export type IntelligenceToolDeps = {
  /** 001C tenant boundary - the same owner-or-active-member proof every read tool uses. */
  findVisibleWorkspace: (
    workspaceId: number,
    userId: number
  ) => Promise<PluginVisibleWorkspace | null>;
  findWorkspaceNovel: (
    workspaceId: number,
    novelId: number,
    userId: number
  ) => Promise<unknown | null>;
  findWorkspacePack: (
    workspaceId: number,
    packId: number,
    userId: number
  ) => Promise<PluginWorkspacePack | null>;
  /** IPE-PLUGIN-001E chapter content read (the plugin store - tenant predicate inside the query). */
  findChapterHeader: (
    workspaceId: number,
    chapterId: number,
    userId: number
  ) => Promise<PluginChapterHeader | null>;
  listChapterParagraphRows: (input: {
    workspaceId: number;
    chapterId: number;
    userId: number;
    draftId: number;
    afterParagraphOrder: number;
    limit: number;
  }) => Promise<PluginChapterParagraph[]>;
  /** Workspace services, reused VERBATIM (actorUserId is always principal.userId). */
  getStoryStandards: (input: NovelTarget & { actorUserId: number }) => Promise<unknown>;
  setStoryStandards: (input: NovelTarget & {
    actorUserId: number;
    document: unknown;
    expectedVersion: number | null;
  }) => Promise<unknown>;
  getNovelMemory: (input: NovelTarget & { actorUserId: number }) => Promise<unknown>;
  updateNovelMemory: (input: NovelTarget & {
    actorUserId: number;
    delta: unknown;
    expectedVersion: number | null;
  }) => Promise<unknown>;
  listStoryEntries: (input: NovelTarget & {
    actorUserId: number;
    kind?: StoryDataListArgs["kind"];
    status?: StoryDataListArgs["status"];
    cursor?: string | null;
    limit?: number;
  }) => Promise<unknown>;
  upsertStoryEntry: (input: NovelTarget & {
    actorUserId: number;
    entry: unknown;
  }) => Promise<unknown>;
  listReviewIssues: (input: NovelTarget & {
    actorUserId: number;
    status?: IssueListArgs["status"];
    packId?: number | null;
    cursor?: string | null;
    limit?: number;
  }) => Promise<unknown>;
  logReviewIssue: (input: NovelTarget & {
    actorUserId: number;
    issue: unknown;
    idempotencyKey: string;
  }) => Promise<unknown>;
  updateReviewIssue: (input: NovelTarget & {
    actorUserId: number;
    issueId: number;
    update: unknown;
  }) => Promise<unknown>;
  getReviewCheckpoint: (input: NovelTarget & {
    actorUserId: number;
    checkpointKey?: string | null;
  }) => Promise<unknown>;
  setReviewCheckpoint: (input: NovelTarget & {
    actorUserId: number;
    checkpoint: unknown;
  }) => Promise<unknown>;
  scanContinuity: (input: NovelTarget & {
    actorUserId: number;
    packId?: number | null;
    window?: { index: number; draftId: number; offset?: number; tag?: string };
  }) => Promise<unknown>;
};

/** The 001C tenant proof for everything addressed by (workspaceId, novelId). */
export async function proveNovelLineage(
  principal: Principal,
  args: NovelTarget,
  deps: Pick<IntelligenceToolDeps, "findVisibleWorkspace" | "findWorkspaceNovel">
): Promise<boolean> {
  const workspace = await deps.findVisibleWorkspace(args.workspaceId, principal.userId);
  if (!workspace) return false;
  const novel = await deps.findWorkspaceNovel(args.workspaceId, args.novelId, principal.userId);
  return novel !== null;
}

async function withNovel<T>(
  principal: Principal,
  args: NovelTarget,
  deps: IntelligenceToolDeps,
  run: () => Promise<T>
): Promise<EditorialToolStatus<T>> {
  if (!(await proveNovelLineage(principal, args, deps))) return { status: "not_found" };
  try {
    return { status: "ok", value: await run() };
  } catch (error) {
    return mapEditorialServiceError(error);
  }
}

function row(value: unknown): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>;
}

function nullableText(value: unknown): string | null {
  return value === undefined || value === null ? null : String(value);
}

// ---------------------------------------------------------------------------
// chapter.read
// ---------------------------------------------------------------------------

/**
 * One page of a single chapter. The header lookup IS the tenant proof (the
 * visibility predicate is inside its WHERE), and the page rows are pinned to
 * the draft that header named - so the two reads can never mix draft versions.
 */
export async function handleChapterRead(
  principal: Principal,
  args: ChapterReadArgs,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<PluginChapterPage>> {
  const header = await deps.findChapterHeader(args.workspaceId, args.chapterId, principal.userId);
  if (!header) return { status: "not_found" };
  const cursor = args.cursor !== undefined ? decodeChapterReadCursor(args.cursor) : null;
  if (args.cursor !== undefined && cursor === null) {
    return { status: "invalid", message: "The chapter cursor is not valid. Start again without a cursor." };
  }
  // A cursor is only valid for the draft it was issued for: an edit between
  // two pages re-mints every paragraph key, so continuing would mix versions.
  if (cursor && cursor.d !== header.draftId) {
    return { status: "conflict", code: "DRAFT_CONFLICT" };
  }
  const limit = args.limit ?? PLUGIN_CHAPTER_PAGE_DEFAULT_LIMIT;
  const maxChars = args.maxChars ?? PLUGIN_CHAPTER_PAGE_DEFAULT_CHARS;
  const position = chapterPagePosition(cursor);
  try {
    // One extra row tells the assembler whether another page exists.
    const paragraphs = await deps.listChapterParagraphRows({
      workspaceId: args.workspaceId,
      chapterId: args.chapterId,
      userId: principal.userId,
      draftId: header.draftId,
      afterParagraphOrder: position.afterParagraphOrder,
      limit: limit + 1,
    });
    if (paragraphs.length === 0) {
      // No row at this position. Either the cursor is past the end of the
      // chapter, or the pack was re-drafted between the header lookup and the
      // page query - the page query only serves the LATEST draft, so it would
      // find nothing and an edited chapter would look empty. Re-prove.
      const current = await deps.findChapterHeader(args.workspaceId, args.chapterId, principal.userId);
      if (!current) return { status: "not_found" };
      if (current.draftId !== header.draftId) return { status: "conflict", code: "DRAFT_CONFLICT" };
    }
    const continued = paragraphs[0];
    if (
      position.continueParagraphOrder !== null &&
      (!continued ||
        continued.paragraphOrder !== position.continueParagraphOrder ||
        continued.text.length <= position.charOffset)
    ) {
      // A cursor is plain base64 (not signed): one that was not issued by a
      // page would show a paragraph's text as empty. Never play it back.
      return { status: "invalid", message: "The chapter cursor is not valid. Start again without a cursor." };
    }
    return {
      status: "ok",
      value: assembleChapterPage({
        workspaceId: args.workspaceId,
        header,
        rows: paragraphs,
        position,
        limit,
        maxChars,
      }),
    };
  } catch (error) {
    return mapEditorialServiceError(error);
  }
}

// ---------------------------------------------------------------------------
// continuity.scan
// ---------------------------------------------------------------------------

export async function handleContinuityScan(
  principal: Principal,
  args: ContinuityScanArgs,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  let target: NovelTarget;
  let packId: number | null = null;
  if (args.packId !== undefined) {
    // packId IS workspaceEditorialWorkItems.id; the pack query enforces the
    // ACTIVE novel binding, editorial board and package saleMode.
    const workspace = await deps.findVisibleWorkspace(args.workspaceId, principal.userId);
    if (!workspace) return { status: "not_found" };
    const pack = await deps.findWorkspacePack(args.workspaceId, args.packId, principal.userId);
    if (!pack) return { status: "not_found" };
    target = { workspaceId: args.workspaceId, novelId: pack.novelId };
    packId = args.packId;
  } else if (args.novelId !== undefined) {
    target = { workspaceId: args.workspaceId, novelId: args.novelId };
  } else {
    return { status: "invalid", message: "Pass exactly one of novelId or packId." };
  }
  // The cursor was already refused without a packId by the argument schema,
  // so here it can only continue the pack scan.
  const cursor = args.cursor === undefined ? null : decodeContinuityScanCursor(args.cursor);
  if (args.cursor !== undefined && !cursor) {
    return { status: "invalid", message: "The scan cursor is not valid. Scan the pack again without a cursor." };
  }
  return await withNovel(principal, target, deps, async () =>
    withScanCursor(
      row(
        await deps.scanContinuity({
          ...target,
          actorUserId: principal.userId,
          packId,
          ...(cursor
            ? {
                window: {
                  index: cursor.w,
                  draftId: cursor.d,
                  // A findings page is only served for the list it was cut from.
                  ...(cursor.o === undefined ? {} : { offset: cursor.o, ...(cursor.t === undefined ? {} : { tag: cursor.t }) }),
                },
              }
            : {}),
        })
      )
    )
  );
}

/**
 * The service says what to ask for next - a window, a findings page, the
 * draft both belong to and the list the page was cut from; the agent gets
 * them back as the opaque cursor it passes on - nothing it could edit.
 */
function withScanCursor(raw: Record<string, unknown>): Record<string, unknown> {
  const coverage = raw.coverage as
    | (Record<string, unknown> & { nextWindow: { index: number; draftId: number; offset: number; tag?: string } | null })
    | undefined;
  if (!coverage || typeof coverage !== "object") return raw;
  const { nextWindow, ...rest } = coverage;
  return {
    ...raw,
    coverage: {
      ...rest,
      nextCursor:
        nextWindow === null
          ? null
          : encodeContinuityScanCursor({
              v: 1,
              d: nextWindow.draftId,
              w: nextWindow.index,
              ...(nextWindow.offset > 0 ? { o: nextWindow.offset, t: nextWindow.tag ?? "" } : {}),
            }),
    },
  };
}

// ---------------------------------------------------------------------------
// Story Standards + Novel Memory
// ---------------------------------------------------------------------------

export async function handleStoryStandardsGet(
  principal: Principal,
  args: NovelTarget,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return await withNovel(principal, args, deps, async () => {
    const raw = row(
      await deps.getStoryStandards({ ...args, actorUserId: principal.userId })
    );
    return {
      workspaceId: args.workspaceId,
      novelId: args.novelId,
      version: typeof raw.version === "number" ? raw.version : null,
      document: raw.document ?? null,
      updatedAt: nullableText(raw.updatedAt),
    };
  });
}

export async function handleStoryStandardsSet(
  principal: Principal,
  args: StoryStandardsSetArgs,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return await withNovel(principal, args, deps, async () => {
    const raw = row(
      await deps.setStoryStandards({
        workspaceId: args.workspaceId,
        novelId: args.novelId,
        actorUserId: principal.userId,
        document: args.document,
        expectedVersion: args.expectedVersion ?? null,
      })
    );
    return {
      workspaceId: args.workspaceId,
      novelId: args.novelId,
      version: Number(raw.version),
      unchanged: raw.unchanged === true,
    };
  });
}

export async function handleNovelMemoryGet(
  principal: Principal,
  args: NovelTarget,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return await withNovel(principal, args, deps, async () => {
    const raw = row(await deps.getNovelMemory({ ...args, actorUserId: principal.userId }));
    const document = row(raw.document);
    const entries = (document.entries ?? []) as Array<Record<string, unknown>>;
    return {
      workspaceId: args.workspaceId,
      novelId: args.novelId,
      version: typeof raw.version === "number" ? raw.version : null,
      entries: entries.map(entry => ({
        key: String(entry.key),
        content: String(entry.content ?? ""),
      })),
      updatedAt: nullableText(raw.updatedAt),
    };
  });
}

export async function handleNovelMemorySet(
  principal: Principal,
  args: NovelMemorySetArgs,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return await withNovel(principal, args, deps, async () => {
    const raw = row(
      await deps.updateNovelMemory({
        workspaceId: args.workspaceId,
        novelId: args.novelId,
        actorUserId: principal.userId,
        delta: { upsert: args.upsert ?? [], removeKeys: args.removeKeys ?? [] },
        expectedVersion: args.expectedVersion ?? null,
      })
    );
    const entries = (raw.entries ?? []) as Array<Record<string, unknown>>;
    return {
      workspaceId: args.workspaceId,
      novelId: args.novelId,
      version: Number(raw.version),
      unchanged: raw.unchanged === true,
      // Only the key index comes back - the memory is read with novel_memory.get.
      entries: entries.map(entry => ({
        key: String(entry.key),
        characters: Number(entry.characters),
      })),
    };
  });
}

// ---------------------------------------------------------------------------
// Story data (characters / locations / power levels / timeline)
// ---------------------------------------------------------------------------

function projectStoryEntry(value: unknown): Record<string, unknown> {
  const entry = row(value);
  return {
    entryId: Number(entry.entryId),
    kind: String(entry.kind),
    entryKey: String(entry.entryKey),
    name: String(entry.name),
    summary: nullableText(entry.summary),
    sortOrder: typeof entry.sortOrder === "number" ? entry.sortOrder : null,
    status: String(entry.status),
    sourceChapterNumber: nullableText(entry.sourceChapterNumber),
    attributes: entry.attributes ?? {},
    version: Number(entry.version),
    createdAt: nullableText(entry.createdAt),
    updatedAt: nullableText(entry.updatedAt),
  };
}

export async function handleStoryDataList(
  principal: Principal,
  args: StoryDataListArgs,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return await withNovel(principal, args, deps, async () => {
    const raw = row(
      await deps.listStoryEntries({
        workspaceId: args.workspaceId,
        novelId: args.novelId,
        actorUserId: principal.userId,
        ...(args.kind !== undefined ? { kind: args.kind } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      })
    );
    return {
      workspaceId: args.workspaceId,
      novelId: args.novelId,
      kind: nullableText(raw.kind),
      status: String(raw.status ?? "active"),
      total: Number(raw.total ?? 0),
      entries: ((raw.entries ?? []) as unknown[]).map(projectStoryEntry),
      page: row(raw.page),
    };
  });
}

export async function handleStoryDataUpsert(
  principal: Principal,
  args: StoryDataUpsertArgs,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return await withNovel(principal, args, deps, async () => {
    const raw = row(
      await deps.upsertStoryEntry({
        workspaceId: args.workspaceId,
        novelId: args.novelId,
        actorUserId: principal.userId,
        entry: args.entry,
      })
    );
    return {
      workspaceId: args.workspaceId,
      novelId: args.novelId,
      created: raw.created === true,
      entry: projectStoryEntry(raw.entry),
    };
  });
}

// ---------------------------------------------------------------------------
// Editorial Issue Log
// ---------------------------------------------------------------------------

function projectIssue(value: unknown): Record<string, unknown> {
  const issue = row(value);
  const anchor = row(issue.anchor);
  return {
    issueId: Number(issue.issueId),
    category: String(issue.category),
    severity: String(issue.severity),
    title: String(issue.title),
    detail: String(issue.detail),
    evidence: nullableText(issue.evidence),
    standardRuleId: nullableText(issue.standardRuleId),
    checkerFindingKey: nullableText(issue.checkerFindingKey),
    dedupeKey: nullableText(issue.dedupeKey),
    status: String(issue.status),
    statusNote: nullableText(issue.statusNote),
    anchor: {
      packId: typeof anchor.packId === "number" ? anchor.packId : null,
      sourceTabId: nullableText(anchor.sourceTabId),
      chapterNumber: nullableText(anchor.chapterNumber),
      paragraphKey: nullableText(anchor.paragraphKey),
      paragraphFingerprint: nullableText(anchor.paragraphFingerprint),
    },
    version: Number(issue.version),
    createdByUserId: Number(issue.createdByUserId),
    updatedByUserId: Number(issue.updatedByUserId),
    createdAt: nullableText(issue.createdAt),
    updatedAt: nullableText(issue.updatedAt),
  };
}

export async function handleIssueList(
  principal: Principal,
  args: IssueListArgs,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return await withNovel(principal, args, deps, async () => {
    const raw = row(
      await deps.listReviewIssues({
        workspaceId: args.workspaceId,
        novelId: args.novelId,
        actorUserId: principal.userId,
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.packId !== undefined ? { packId: args.packId } : {}),
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      })
    );
    return {
      workspaceId: args.workspaceId,
      novelId: args.novelId,
      status: String(raw.status ?? "outstanding"),
      packId: typeof raw.packId === "number" ? raw.packId : null,
      total: Number(raw.total ?? 0),
      issues: ((raw.issues ?? []) as unknown[]).map(projectIssue),
      page: row(raw.page),
    };
  });
}

export async function handleIssueLog(
  principal: Principal,
  args: IssueLogArgs,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return await withNovel(principal, args, deps, async () => {
    const raw = row(
      await deps.logReviewIssue({
        workspaceId: args.workspaceId,
        novelId: args.novelId,
        actorUserId: principal.userId,
        issue: args.issue,
        idempotencyKey: args.idempotencyKey,
      })
    );
    return {
      workspaceId: args.workspaceId,
      novelId: args.novelId,
      /** true when the same idempotencyKey + same issue was replayed (no new issue). */
      replayed: raw.replayed === true,
      /** true when an open / accepted / ignored issue with the same dedupeKey already existed. */
      duplicate: raw.duplicate === true,
      issue: projectIssue(raw.issue),
    };
  });
}

export async function handleIssueUpdate(
  principal: Principal,
  args: IssueUpdateArgs,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return await withNovel(principal, args, deps, async () => {
    const raw = row(
      await deps.updateReviewIssue({
        workspaceId: args.workspaceId,
        novelId: args.novelId,
        actorUserId: principal.userId,
        issueId: args.issueId,
        update: {
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.note !== undefined ? { note: args.note } : {}),
          expectedVersion: args.expectedVersion,
        },
      })
    );
    return {
      workspaceId: args.workspaceId,
      novelId: args.novelId,
      issue: projectIssue(raw.issue),
    };
  });
}

// ---------------------------------------------------------------------------
// Review Checkpoint
// ---------------------------------------------------------------------------

export async function handleReviewCheckpointGet(
  principal: Principal,
  args: ReviewCheckpointGetArgs,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return await withNovel(principal, args, deps, async () => {
    const raw = row(
      await deps.getReviewCheckpoint({
        workspaceId: args.workspaceId,
        novelId: args.novelId,
        actorUserId: principal.userId,
        ...(args.checkpointKey !== undefined ? { checkpointKey: args.checkpointKey } : {}),
      })
    );
    return {
      workspaceId: args.workspaceId,
      novelId: args.novelId,
      checkpointKey: String(raw.checkpointKey),
      /** null while this checkpoint has never been saved. */
      version: typeof raw.version === "number" ? raw.version : null,
      cursor: raw.cursor ?? null,
      notes: nullableText(raw.notes),
      updatedAt: nullableText(raw.updatedAt),
    };
  });
}

export async function handleReviewCheckpointSet(
  principal: Principal,
  args: ReviewCheckpointSetArgs,
  deps: IntelligenceToolDeps
): Promise<EditorialToolStatus<Record<string, unknown>>> {
  return await withNovel(principal, args, deps, async () => {
    const raw = row(
      await deps.setReviewCheckpoint({
        workspaceId: args.workspaceId,
        novelId: args.novelId,
        actorUserId: principal.userId,
        checkpoint: {
          ...(args.checkpointKey !== undefined ? { checkpointKey: args.checkpointKey } : {}),
          cursor: args.cursor,
          ...(args.notes !== undefined ? { notes: args.notes } : {}),
          ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}),
        },
      })
    );
    return {
      workspaceId: args.workspaceId,
      novelId: args.novelId,
      checkpointKey: String(raw.checkpointKey),
      version: Number(raw.version),
      unchanged: raw.unchanged === true,
    };
  });
}

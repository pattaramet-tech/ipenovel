import { z } from "zod";

// Strict wire contracts for the plugin MCP transport skeleton (JSON-RPC 2.0
// over HTTP POST at /api/plugin/mcp). Deliberately narrow: only what the
// read-only identity slice needs. Extra fields are rejected at the envelope
// level the same way the NQA gateway rejects loose envelopes.

/** JSON-RPC 2.0 id: string, number, or null; absent = notification. */
export const JsonRpcIdSchema = z.union([z.string().max(128), z.number().finite()]);

export type JsonRpcId = string | number;

export const JsonRpcRequestSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: JsonRpcIdSchema.optional(),
    method: z.string().min(1).max(128),
    params: z.unknown().optional(),
  })
  .strict();

export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

/**
 * MCP tools/call params. `_meta` is the MCP-standard OPTIONAL transport-level
 * metadata bag that ChatGPT attaches to every tools/call — it is accepted and
 * IGNORED for all authorization decisions: authority comes exclusively from
 * the bearer principal (server-side DB resolution), never from `_meta`.
 */
export const McpToolCallParamsSchema = z
  .object({
    name: z.string().min(1).max(128),
    arguments: z.record(z.string(), z.unknown()).optional(),
    _meta: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type McpToolCallParams = z.infer<typeof McpToolCallParamsSchema>;

/** The authenticated principal a validated bearer token resolves to. */
export const PluginPrincipalSchema = z
  .object({
    userId: z.number().int().positive(),
    clientId: z.string().min(1),
    authorizationId: z.number().int().positive(),
    scopes: z.array(z.string().min(1)),
    /** sha256 of the presented token - correlation only, never reversible. */
    tokenId: z.string().length(64),
    authenticated: z.literal(true),
  })
  .strict();

export type PluginPrincipal = z.infer<typeof PluginPrincipalSchema>;

/**
 * The identity.whoami result - deliberately excludes email, openId, and
 * every novel/workspace field beyond the bound identity itself.
 */
export type WhoamiResult = {
  userId: number;
  name: string | null;
  role: "user" | "author" | "admin";
  scope: string;
  clientId: string;
};

// ---------------------------------------------------------------------------
// IPE-PLUGIN-001C tenant read tool contracts. Every tool takes ONLY resource
// locators (workspaceId/novelId/packId/chapterId) - never a userId, account,
// or authority selector: the tenant set is derived server-side from the
// token's bound users.id (workspaceWorkspaces.ownerUserId OR active
// workspaceMembers). Cross-tenant ids resolve to NOT_FOUND (no existence
// oracle), returned in-band as an isError tool result.
// ---------------------------------------------------------------------------

/** In-band tool failure when a resource id is out-of-tenant or unknown. */
export const PLUGIN_TOOL_NOT_FOUND = "NOT_FOUND";

/** In-band tool failure marker for optimistic-concurrency / idempotency conflicts. */
export const PLUGIN_TOOL_CONFLICT = "CONFLICT";

const positiveInt = z.number().int().positive();
const sha256Hex = z.string().trim().regex(/^[a-f0-9]{64}$/);
const idempotencyKey = z.string().trim().min(8).max(255);

export const WorkspaceListArgsSchema = z.object({}).strict();
export const WorkspaceGetArgsSchema = z.object({ workspaceId: positiveInt }).strict();
export const NovelListArgsSchema = z.object({ workspaceId: positiveInt }).strict();
export const NovelGetArgsSchema = z
  .object({ workspaceId: positiveInt, novelId: positiveInt })
  .strict();

// ---------------------------------------------------------------------------
// IPE-PLUGIN-001D editorial tools (draft + checker reads, bounded mutations).
// Every tool reuses the Workspace services verbatim: the plugin layer only
// proves tenant lineage (workspaceId + packId == workItemId) and maps error
// outcomes. draft.edit carries ONLY the three paragraph replace commands -
// replace_tab / full-checker transforms / bulk cleanup / undo are structurally
// absent from the schema, and the service-side idempotency + optimistic
// concurrency (expectedDraftId/Version/Sha256) are passed through untouched.
// ---------------------------------------------------------------------------

export const DraftGetArgsSchema = z
  .object({ workspaceId: positiveInt, packId: positiveInt })
  .strict();

export const CheckerGetArgsSchema = z
  .object({ workspaceId: positiveInt, packId: positiveInt, runId: positiveInt.optional() })
  .strict();

const paragraphEditBase = {
  paragraphKey: sha256Hex,
  expectedParagraphFingerprint: sha256Hex,
  expectedText: z.string().max(200_000),
  replacementText: z.string().max(200_000),
};

/** ONLY the three paragraph replace commands - replace_tab is not in the plugin surface. */
export const DraftEditCommandSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("replace_sentence"),
      ...paragraphEditBase,
      startOffset: z.number().int().nonnegative(),
      endOffset: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("replace_range"),
      ...paragraphEditBase,
      startOffset: z.number().int().nonnegative(),
      endOffset: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ kind: z.literal("replace_paragraph"), ...paragraphEditBase }).strict(),
]);

export const DraftEditArgsSchema = z
  .object({
    workspaceId: positiveInt,
    packId: positiveInt,
    expectedDraftId: positiveInt,
    expectedDraftVersion: positiveInt,
    expectedDraftSha256: sha256Hex,
    command: DraftEditCommandSchema,
    idempotencyKey,
  })
  .strict();

export const CheckerRunArgsSchema = z
  .object({ workspaceId: positiveInt, packId: positiveInt, expectedDraftId: positiveInt })
  .strict();

export type DraftEditCommand = z.infer<typeof DraftEditCommandSchema>;

/** In-band structured conflict payload (optimistic concurrency / idempotency). */
export type PluginToolConflict = {
  /** The workspace service error code, e.g. DRAFT_CONFLICT / EDIT_CONFLICT. */
  code: string;
};

export type PluginDraftSummary = {
  workspaceId: number;
  packId: number;
  draftId: number | null;
  version: number | null;
  draftSha256: string | null;
  origin: string | null;
  refreshPending: boolean;
  tabs: Array<{
    sourceTabId: string;
    tabOrder: number;
    title: string;
    chapterNumber: string | null;
    chapterTitle: string | null;
    structuralSha256: string;
    paragraphs: Array<{
      paragraphKey: string;
      paragraphFingerprint: string;
      paragraphOrder: number;
      text: string;
    }>;
  }>;
};

export type PluginCheckerSummary = {
  workspaceId: number;
  packId: number;
  state:
    | "NOT_RUN"
    | "RUNNING"
    | "STALE"
    | "ERROR"
    | "CURRENT_HAS_FINDINGS"
    | "CURRENT_READY";
  staleReason: "DRAFT_CHANGED" | "ENGINE_CHANGED" | "ALLOW_LIST_CHANGED" | null;
  isCurrent: boolean;
  effectiveStatus: string | null;
  unresolvedCount: number;
  blockingIssueCount: number;
  currentAllowListSha256?: string;
  run: {
    runId: number;
    draftId: number;
    status: "passed" | "failed";
    findingCount: number;
    createdAt: string;
  } | null;
  findings: Array<{
    findingId: number;
    findingKey: string;
    ruleKey: string;
    severity: string;
    paragraphKey: string | null;
    paragraphFingerprint: string | null;
    startOffset: number | null;
    endOffset: number | null;
    sentenceText: string | null;
    message: string;
    disposition: string;
  }>;
};

export type PluginDraftEditOutcome = {
  workspaceId: number;
  packId: number;
  draftId: number;
  version: number;
  draftSha256: string;
  /** true when the same idempotencyKey + same payload was replayed (no new draft). */
  replayed: boolean;
  /** false when a newer draft already exists (caller should re-run draft.get). */
  isCurrent: boolean;
};

export type PluginCheckerRunOutcome = {
  workspaceId: number;
  packId: number;
  /** true when a NEW run row was created; false when the deterministic key reused the existing run. */
  created: boolean;
  runId: number;
  draftId: number;
  state: PluginCheckerSummary["state"];
  staleReason: PluginCheckerSummary["staleReason"];
  isCurrent: boolean;
  effectiveStatus: string | null;
  unresolvedCount: number;
  blockingIssueCount: number;
  /** Kanban projection the service applied - always needs_fix or pending_confirm. */
  kanbanProjection: { changed: boolean; targetColumnKey: string | null; reason: string | null };
};

export const PackListArgsSchema = z
  .object({ workspaceId: positiveInt, novelId: positiveInt.optional() })
  .strict();
export const PackGetArgsSchema = z
  .object({ workspaceId: positiveInt, packId: positiveInt })
  .strict();
export const ChapterListArgsSchema = z
  .object({ workspaceId: positiveInt, packId: positiveInt })
  .strict();
export const ChapterGetArgsSchema = z
  .object({ workspaceId: positiveInt, chapterId: positiveInt })
  .strict();

export type PluginWorkspaceSummary = {
  workspaceId: number;
  name: string;
  /** Effective read role of the bound user in this workspace. */
  viewerRole: "owner" | "editor" | "reviewer" | "viewer";
};

export type PluginWorkspaceDetail = PluginWorkspaceSummary & { ownerUserId: number };

export type PluginNovelSummary = {
  workspaceId: number;
  workspaceNovelId: number;
  novelId: number;
  title: string;
  slug: string;
  publicationStatus: "published" | "archived";
  storyStatus: "ongoing" | "finished";
};

export type PluginPackSummary = {
  workspaceId: number;
  packId: number;
  workspaceNovelId: number;
  novelId: number;
  itemKey: string;
  episodeNumber: string | null;
  episodeTitle: string | null;
  price: string | null;
  isFree: boolean | null;
  /** Kanban column key (new/pending_check/needs_fix/editing/pending_confirm/ready_to_publish/published). */
  stage: string | null;
};

export type PluginChapterSummary = {
  workspaceId: number;
  packId: number;
  chapterId: number;
  sourceTabId: string;
  tabOrder: number;
  title: string;
  chapterNumber: string | null;
  chapterTitle: string | null;
};

// ---------------------------------------------------------------------------
// IPE-PLUGIN-002B Website Catalog & Episode Read tools. Seven READ_ONLY
// results over the WEBSITE catalog (novels / categories / episodes - not the
// editorial workspace), authorized by the caller's current database role and
// author ownership (server/authz/catalogAccess.ts): an admin sees every novel,
// an author only the novels they own, anyone else is denied, and a novel
// outside that scope is NOT_FOUND. Like every other tool they take ONLY
// resource locators - never a user, account or owner selector. Nothing here
// ever carries a file reference or a credential: lists carry content FLAGS,
// and the text of one episode is the only content, in its own tool.
// ---------------------------------------------------------------------------

export type PluginCatalogNovelSummary = {
  novelId: number;
  title: string;
  author: string | null;
  slug: string;
  publicationStatus: "published" | "archived";
  storyStatus: "ongoing" | "finished";
  episodeCount: number;
  publishedCount: number;
  draftCount: number;
  packageCount: number;
  createdAt: string;
  updatedAt: string;
};

export type PluginCatalogEpisodeStats = {
  episodeCount: number;
  packageCount: number;
  chapterCount: number;
  publishedCount: number;
  draftCount: number;
};

export type PluginCatalogNovelDetail = {
  novelId: number;
  title: string;
  author: string | null;
  slug: string;
  description: string | null;
  publicationStatus: "published" | "archived";
  storyStatus: "ongoing" | "finished";
  categories: Array<{ categoryId: number; name: string; slug: string }>;
  stats: PluginCatalogEpisodeStats;
  createdAt: string;
  updatedAt: string;
  /** Hash of the whole novel row as read - the expectedRevision of catalog.novel.update_draft (IPE-PLUGIN-002C). */
  revision: string;
};

export type PluginCatalogCategorySummary = { categoryId: number; name: string; slug: string };

/** A list row says how much text an episode has (bytes, read in SQL) - never the text. */
export type PluginCatalogEpisodeContentFlags = {
  hasContent: boolean;
  contentBytes: number;
  hasLegacyFile: boolean;
};

export type PluginCatalogEpisodeSummary = {
  episodeId: number;
  novelId: number;
  episodeNumber: string;
  title: string;
  saleMode: "chapter" | "package";
  isPublished: boolean;
  isFree: boolean;
  price: string;
  publishedAt: string | null;
  sortOrder: number | null;
  wordCount: number | null;
  content: PluginCatalogEpisodeContentFlags;
  createdAt: string;
  updatedAt: string;
};

/** One episode's detail: flags measured on the row, plus the revision its text pages are bound to. */
export type PluginCatalogEpisodeDetail = Omit<PluginCatalogEpisodeSummary, "content"> & {
  description: string | null;
  contentFormat: string | null;
  content: { hasContent: boolean; contentChars: number; hasLegacyFile: boolean };
  editorRevision: string;
};

/** One page of an episode's text. Offsets and lengths are UTF-16 code units. */
export type PluginCatalogEpisodePage = {
  novelId: number;
  episodeId: number;
  editorRevision: string;
  contentFormat: string | null;
  /** This page's text. */
  content: string;
  /** Where this page starts inside the episode's text. */
  offset: number;
  /** Code units in this page. */
  returned: number;
  /** Code units of the whole episode text. */
  totalChars: number;
  maxChars: number;
  nextCursor: string | null;
  hasMore: boolean;
};

export type PluginCatalogScanFindingKind =
  | "duplicate_number"
  | "package_overlap"
  | "missing_range"
  | "chapter_in_package_unmapped"
  | "package_without_range"
  | "non_numeric_number";

export type PluginCatalogScanFinding = {
  kind: PluginCatalogScanFindingKind;
  severity: "error" | "warning" | "info";
  message: string;
  episodeIds: number[];
  episodeNumbers: string[];
  /** The chapter numbers the finding is about, when it is about a range. */
  range: { start: number; end: number } | null;
};

export type PluginCatalogScanCheckName =
  | "episode_numbers"
  | "package_ranges"
  | "published_coverage"
  | "package_mapping";

export type PluginCatalogScanResult = {
  novelId: number;
  /** Whole-novel counts. */
  counts: {
    episodes: number;
    published: number;
    drafts: number;
    packages: number;
    chapters: number;
    /** Chapter episodes a package of this novel opens through a mapping row of exactly that pair - the intended package mapping. */
    mappedChapters: number;
  };
  /** How many findings of each kind the whole scan found. */
  findingCounts: Record<PluginCatalogScanFindingKind, number>;
  /** This answer's findings: one page of the ordered list, starting at findingsFrom. */
  findings: PluginCatalogScanFinding[];
  findingsFrom: number;
  findingsTruncated: boolean;
  coverage: {
    /**
     * "complete": every check ran over every episode of the novel and this
     * answer is the last one. "partial": every check ran, but more findings
     * follow (nextCursor). "incomplete": a size limit stopped a check.
     */
    status: "complete" | "partial" | "incomplete";
    checks: Array<{
      name: PluginCatalogScanCheckName;
      /** ran: over every episode. partial: a size limit stopped it. */
      status: "ran" | "partial";
      reason: string | null;
    }>;
    scannedEpisodes: number;
    nextCursor: string | null;
  };
};

// ---------------------------------------------------------------------------
// IPE-PLUGIN-002C Catalog Draft Management. Five MUTATION tools over the same
// catalog, behind two write scopes (catalog:write, episode:write). A write is
// accepted only for an account the catalog rules already allow to write (an
// admin, or the author who owns the novel), only while its target has never
// been published, only against the revision the caller last read, and at most
// once per idempotency key. No tool publishes, unpublishes or deletes, and
// none returns episode text: an answer is the identity of the row written and
// the revision to use next.
// ---------------------------------------------------------------------------

export type PluginCatalogDraftNovelResult = {
  novelId: number;
  title: string;
  slug: string;
  publicationStatus: "published" | "archived";
  storyStatus: "ongoing" | "finished";
  /** The author name shown on the novel (its byline) - for an author's novel, the author name of the account. */
  authorName: string;
  /** The novel's categories after the write, ascending. */
  categoryIds: number[];
  /** Hash of the whole novel row as written - the expectedRevision of the next catalog.novel.update_draft. */
  revision: string;
  /** true: this call did not write; it returned the answer of an earlier call with the same idempotency key. */
  replayed: boolean;
};

export type PluginCatalogDraftEpisodeResult = {
  novelId: number;
  episodeId: number;
  episodeNumber: string;
  title: string;
  /** Hash of the whole episode row as written - the editorRevision of catalog.episode.get and the expectedRevision of the next catalog.episode.update_draft. */
  revision: string;
  replayed: boolean;
};

export type PluginCatalogDraftEpisodeBatchResult = {
  novelId: number;
  /** In the order the batch gave them. */
  episodes: Array<Omit<PluginCatalogDraftEpisodeResult, "novelId" | "replayed">>;
  replayed: boolean;
};

// ---------------------------------------------------------------------------
// IPE-PLUGIN-002D Workspace Binding & Catalog Integration - the answers of
// the binding tools. A binding is one row of (workspace, novel); an answer
// names the pair, the binding row and its status. No answer carries who else
// bound the novel or where else it is bound.
// ---------------------------------------------------------------------------

/** none: the pair has no binding row. The other three are the row's status. */
export type PluginWorkspaceBindingStatus = "none" | "active" | "paused" | "unlinked";

export type PluginWorkspaceBindingResult = {
  workspaceId: number;
  novelId: number;
  /** The binding row (the workspaceNovelId every editorial row of this novel in this workspace hangs on); null when status is none. */
  workspaceNovelId: number | null;
  status: PluginWorkspaceBindingStatus;
  /** The binding row's version - it moves with every change of its status; null when status is none. */
  version: number | null;
  /**
   * The novel as novel.get summarizes it - carried by an ACTIVE binding only.
   * null for "none", "paused" and "unlinked": a closed binding discloses no
   * title, slug or status of the novel (IPE-PLUGIN-002D-R1). Also null for an
   * active binding whose novel the read model does not return - the binding
   * closed, or the Workspace hidden, between the binding read and the novel
   * read of one call: the answer then fails closed.
   */
  novel: Omit<PluginNovelSummary, "workspaceNovelId"> | null;
};

export type PluginWorkspaceBindingBindResult = {
  workspaceId: number;
  novelId: number;
  workspaceNovelId: number;
  status: "active";
  /** true: this call created the binding row. false: the pair was already bound, or bound again after an unbind. */
  created: boolean;
  /** The status before this call: none for a new row. */
  previousStatus: PluginWorkspaceBindingStatus;
  /** true: this call did not write; it returned the answer of an earlier call with the same idempotency key. */
  replayed: boolean;
};

export type PluginWorkspaceBindingUnbindResult = {
  workspaceId: number;
  novelId: number;
  workspaceNovelId: number;
  status: "unlinked";
  replayed: boolean;
};

/** JSON-RPC response builders - fixed shapes, no dynamic keys. */
export function jsonRpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0" as const, id, result };
}

export function jsonRpcError(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown
) {
  return {
    jsonrpc: "2.0" as const,
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

export const JSONRPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  /** Server-defined: capability authorization denied (scope/disabled/unknown). */
  AUTHORIZATION_DENIED: -32000,
  /** Server-defined: sanitized tool execution failure (never raw DB text). */
  SERVER_ERROR: -32001,
} as const;

import { z } from "zod";
import {
  PLUGIN_CAPABILITIES,
  PLUGIN_V1_ENABLED_CAPABILITIES,
  authorizePluginCapability,
  type PluginAuditSink,
  type PluginCapability,
  type PluginPermissionScope,
} from "../controlPlane";
import {
  JSONRPC_ERROR_CODES,
  McpToolCallParamsSchema,
  PluginPrincipalSchema,
  JsonRpcRequestSchema,
  PLUGIN_TOOL_CONFLICT,
  PLUGIN_TOOL_NOT_FOUND,
  CheckerGetArgsSchema,
  CheckerRunArgsSchema,
  DraftEditArgsSchema,
  DraftGetArgsSchema,
  WorkspaceGetArgsSchema,
  WorkspaceListArgsSchema,
  NovelGetArgsSchema,
  NovelListArgsSchema,
  PackGetArgsSchema,
  PackListArgsSchema,
  ChapterGetArgsSchema,
  ChapterListArgsSchema,
  jsonRpcError,
  jsonRpcResult,
  type JsonRpcId,
  type PluginPrincipal,
} from "../contracts";
import {
  findPluginChapterHeader,
  findPluginPackChapter,
  findPluginUserDisplay,
  findPluginVisibleWorkspace,
  findPluginWorkspaceNovel,
  findPluginWorkspacePack,
  listPluginChapterParagraphRows,
  listPluginPackChapters,
  listPluginVisibleWorkspaces,
  listPluginWorkspaceNovels,
  listPluginWorkspacePacks,
} from "../store";
// IPE-PLUGIN-001D: the REAL Workspace services, reused VERBATIM (no business
// logic duplication - the plugin layer proves tenant lineage, then delegates
// with actorUserId = principal.userId).
import { getEditorialDraftReadModel } from "../../workspace/editorialDraft.service";
import {
  getEditorialForeignCheckerReadModel,
  runEditorialForeignChecker,
} from "../../workspace/editorialForeignChecker.service";
import { applyEditorialEditorEdit } from "../../workspace/editorialEditor.service";
// IPE-PLUGIN-001E: the story context / editorial review / continuity scan
// services, reused the same way.
import {
  getStoryDocument,
  listStoryEntries,
  setStoryStandards,
  updateNovelMemory,
  upsertStoryEntry,
} from "../../workspace/storyContext.service";
import {
  getReviewCheckpoint,
  listReviewIssues,
  logReviewIssue,
  setReviewCheckpoint,
  updateReviewIssue,
} from "../../workspace/editorialReview.service";
import { scanNovelContinuity } from "../../workspace/continuityScan.service";
import { newPluginCorrelationId } from "../audit";
// IPE-PLUGIN-002B-R4A: the in-band authorization challenge of a scope denial.
import { buildPluginInsufficientScopeToolResult } from "../oauth/challenge";
import {
  INTELLIGENCE_TOOL_SCHEMAS,
  intelligenceJsonSchema,
  type IntelligenceCapability,
} from "./intelligence";
import {
  handleChapterRead,
  handleContinuityScan,
  handleIssueList,
  handleIssueLog,
  handleIssueUpdate,
  handleNovelMemoryGet,
  handleNovelMemorySet,
  handleReviewCheckpointGet,
  handleReviewCheckpointSet,
  handleStoryDataList,
  handleStoryDataUpsert,
  handleStoryStandardsGet,
  handleStoryStandardsSet,
  type IntelligenceToolDeps,
} from "./intelligenceHandlers";
import {
  handleChapterGet,
  handleChapterList,
  handleCheckerGet,
  handleCheckerRun,
  handleDraftEdit,
  handleDraftGet,
  handleIdentityWhoami,
  handleNovelGet,
  handleNovelList,
  handlePackGet,
  handlePackList,
  handleWorkspaceGet,
  handleWorkspaceList,
  type EditorialToolDeps,
  type WorkspaceToolDeps,
} from "./handlers";
// IPE-PLUGIN-002B: the Website Catalog & Episode Read schemas and handlers.
import { CATALOG_TOOL_JSON_SCHEMAS, CATALOG_TOOL_SCHEMAS, type CatalogCapability } from "./catalog";
import {
  handleCatalogCategoryList,
  handleCatalogEpisodeGet,
  handleCatalogEpisodeList,
  handleCatalogEpisodeRead,
  handleCatalogEpisodeScan,
  handleCatalogNovelGet,
  handleCatalogNovelList,
  type CatalogToolDeps,
} from "./catalogHandlers";
// IPE-PLUGIN-002B: the REAL catalog queries and the catalog access rule,
// reused the same way (no catalog logic in the plugin layer).
import {
  getAdminEpisodesList,
  getAdminNovelManagementPage,
  getCategoriesByNovelId,
  getCategoriesPage,
  getEpisodeById,
  getNovelById,
  getNovelEpisodeStats,
  listEpisodeNumberingRows,
  listPackageChapterMappingPairs,
} from "../../db";
import { assertCatalogNovelVisible, resolveCatalogListScope } from "../../authz/catalogAccess";
// IPE-PLUGIN-002C: the Catalog Draft Management schemas and handlers. The
// writes themselves live in catalogDraftWrite.ts behind CatalogDraftToolDeps.
import { CATALOG_DRAFT_TOOL_JSON_SCHEMAS, CATALOG_DRAFT_TOOL_SCHEMAS, type CatalogDraftCapability } from "./catalogDraft";
import {
  handleCatalogEpisodeBatchCreate,
  handleCatalogEpisodeCreate,
  handleCatalogEpisodeUpdate,
  handleCatalogNovelCreate,
  handleCatalogNovelUpdate,
  type CatalogDraftToolDeps,
} from "./catalogDraftHandlers";

/** The real 002C writes - the routes' deps, the same way as the 002B reads. */
export { defaultCatalogDraftToolDeps } from "./catalogDraftHandlers";
// IPE-PLUGIN-002D: the Workspace Binding schemas and handlers. The writes
// themselves live in bindingWrite.ts behind WorkspaceBindingToolDeps.
import { WORKSPACE_BINDING_TOOL_JSON_SCHEMAS, WORKSPACE_BINDING_TOOL_SCHEMAS, WORKSPACE_BINDING_WRITE_CAPABILITIES, type WorkspaceBindingCapability } from "./binding";
import {
  handleWorkspaceBindingBind,
  handleWorkspaceBindingGet,
  handleWorkspaceBindingUnbind,
  type WorkspaceBindingToolDeps,
} from "./bindingHandlers";

/** The real 002D binding writes - the routes' deps, the same way. */
export { defaultWorkspaceBindingToolDeps } from "./bindingHandlers";

// Remove the placeholder duplicate import block if the earlier edit left one
// (getEditorialDraftReadModel etc. were imported from editorialDraft.service
// above - see the IPE-PLUGIN-001D comment).

// IPE-PLUGIN-001B MCP transport skeleton - JSON-RPC 2.0 dispatch over HTTP
// POST. Deliberately the MINIMAL protocol surface: initialize (stateless
// handshake reply), tools/list, tools/call, and notifications/initialized.
// No resources, prompts, completions, logging, or sampling - those
// capabilities are simply not advertised. All security decisions already
// happened at the transport edge (bearer validation + scope authorization
// below); the JSON-RPC layer only routes.
//
// IPE-PLUGIN-002B-R4A: the one thing it answers in-band on its own is a
// scope denial - as a failed tool result that carries the authorization
// challenge (see oauth/challenge.ts). The tool itself is never run.

export const PLUGIN_MCP_PROTOCOL_VERSION = "2025-06-18";
export const PLUGIN_MCP_SERVER_NAME = "ipenovel-plugin";

export type McpDispatchDependencies = {
  auditSink: PluginAuditSink;
  now: () => Date;
  loadUserDisplay: (userId: number) => Promise<{ name: string | null; role: "user" | "author" | "admin" } | null>;
  /** Tenant read loaders (001C) - server-side boundary implementations. */
  workspaceTools: WorkspaceToolDeps;
  /** Editorial read/mutation deps (001D) - tenant proof + real Workspace services. */
  editorialTools: EditorialToolDeps;
  /** AI Editorial Intelligence deps (001E) - tenant proof + story context / review services. */
  intelligenceTools: IntelligenceToolDeps;
  /** Website Catalog & Episode Read deps (002B) - current-role catalog access + the real catalog queries. */
  catalogTools: CatalogToolDeps;
  /** Catalog Draft Management deps (002C) - the five writes, each one authorized, idempotent, revision-guarded transaction. */
  catalogDraftTools: CatalogDraftToolDeps;
  /** Workspace Binding deps (002D) - the binding read and the two binding writes, each one authorized on locked rows and idempotent. */
  workspaceBindingTools: WorkspaceBindingToolDeps;
  /**
   * R4A: URL of the Protected Resource Metadata document the scope challenge
   * points the client at. Absent when no public base URL is configured - the
   * challenge then names the scope without a metadata URL.
   */
  resourceMetadataUrl?: string;
};

export type McpDispatchOutcome =
  | { kind: "response"; status: number; body: unknown }
  | { kind: "notification_accepted"; status: 202 };

/**
 * Loads the minimal display fields identity.whoami may return. Reads via
 * the plugin store (and therefore the db override-aware singleton).
 */
export async function defaultLoadUserDisplay(
  userId: number
): Promise<{ name: string | null; role: "user" | "author" | "admin" } | null> {
  return findPluginUserDisplay(userId);
}

/** Default tenant tool loaders - the store functions behind the boundary. */
export function defaultWorkspaceToolDeps(): WorkspaceToolDeps {
  return {
    listVisibleWorkspaces: listPluginVisibleWorkspaces,
    findVisibleWorkspace: findPluginVisibleWorkspace,
    listWorkspaceNovels: listPluginWorkspaceNovels,
    findWorkspaceNovel: findPluginWorkspaceNovel,
    listWorkspacePacks: listPluginWorkspacePacks,
    findWorkspacePack: findPluginWorkspacePack,
    listPackChapters: listPluginPackChapters,
    findPackChapter: findPluginPackChapter,
  };
}

/**
 * Default editorial deps (001D): the 001C tenant proof via the plugin store,
 * then the REAL Workspace services. No editorial business logic lives here.
 */
export function defaultEditorialToolDeps(): EditorialToolDeps {
  return {
    findVisibleWorkspace: findPluginVisibleWorkspace,
    findWorkspacePack: findPluginWorkspacePack,
    // IPE-PLUGIN-001D-R2: the access policy is chosen HERE (server wiring) -
    // never by client input. The service then resolves the caller's EFFECTIVE
    // role from the database (owner via ownerUserId, else active
    // workspaceMembers row) and enforces the policy grade.
    getDraftReadModel: input =>
      getEditorialDraftReadModel({ ...input, accessPolicy: "plugin_read" }),
    getCheckerReadModel: input =>
      getEditorialForeignCheckerReadModel({ ...input, accessPolicy: "plugin_read" }),
    applyEdit: input =>
      applyEditorialEditorEdit({
        ...input,
        accessPolicy: "plugin_edit",
        command: input.command as Parameters<typeof applyEditorialEditorEdit>[0]["command"],
      }),
    runChecker: input =>
      runEditorialForeignChecker({ ...input, accessPolicy: "plugin_checker_run" }),
  };
}

/**
 * Default AI Editorial Intelligence deps (001E): the 001C tenant proof via the
 * plugin store, then the REAL story context / editorial review services. As
 * in 001D the access policy is chosen HERE (server wiring) - never by client
 * input: every read runs as plugin_read (owner/editor/reviewer/viewer) and
 * every write as plugin_edit (owner/editor), so the service resolves the
 * caller's effective role from the database and enforces it a second time.
 */
export function defaultIntelligenceToolDeps(): IntelligenceToolDeps {
  return {
    findVisibleWorkspace: findPluginVisibleWorkspace,
    findWorkspaceNovel: findPluginWorkspaceNovel,
    findWorkspacePack: findPluginWorkspacePack,
    findChapterHeader: findPluginChapterHeader,
    listChapterParagraphRows: listPluginChapterParagraphRows,
    getStoryStandards: input =>
      getStoryDocument({ ...input, docKind: "standards", accessPolicy: "plugin_read" }),
    setStoryStandards: input =>
      setStoryStandards({ ...input, accessPolicy: "plugin_edit" }),
    getNovelMemory: input =>
      getStoryDocument({ ...input, docKind: "memory", accessPolicy: "plugin_read" }),
    updateNovelMemory: input =>
      updateNovelMemory({ ...input, accessPolicy: "plugin_edit" }),
    listStoryEntries: input => listStoryEntries({ ...input, accessPolicy: "plugin_read" }),
    upsertStoryEntry: input => upsertStoryEntry({ ...input, accessPolicy: "plugin_edit" }),
    listReviewIssues: input => listReviewIssues({ ...input, accessPolicy: "plugin_read" }),
    logReviewIssue: input => logReviewIssue({ ...input, accessPolicy: "plugin_edit" }),
    updateReviewIssue: input => updateReviewIssue({ ...input, accessPolicy: "plugin_edit" }),
    getReviewCheckpoint: input =>
      getReviewCheckpoint({ ...input, accessPolicy: "plugin_read" }),
    setReviewCheckpoint: input =>
      setReviewCheckpoint({ ...input, accessPolicy: "plugin_edit" }),
    scanContinuity: input => scanNovelContinuity({ ...input, accessPolicy: "plugin_read" }),
  };
}

/**
 * Default Website Catalog deps (002B): the caller's current database role
 * and author ownership decide what may be read (server/authz/catalogAccess.ts
 * - the same rule as the author/admin catalog routers), then the REAL catalog
 * queries run with the owner filter that rule resolved. The role is read from
 * the database on every call, so a token never keeps the role it was issued
 * under. Novels are listed newest-first by creation and episodes by chapter
 * number: both orders have an id tie-break and do not move while rows are
 * being edited.
 */
export function defaultCatalogToolDeps(): CatalogToolDeps {
  return {
    resolveCatalogScope: resolveCatalogListScope,
    assertNovelVisible: assertCatalogNovelVisible,
    listNovels: input => getAdminNovelManagementPage({ ...input, order: "created_desc" }),
    getNovel: novelId => getNovelById(novelId, false),
    getNovelStats: getNovelEpisodeStats,
    getNovelCategories: getCategoriesByNovelId,
    listCategories: getCategoriesPage,
    listEpisodes: input => getAdminEpisodesList({ ...input, sortBy: "episodeNumber", sortOrder: "asc" }),
    getEpisode: getEpisodeById,
    listNumberingRows: listEpisodeNumberingRows,
    listPackageMappings: listPackageChapterMappingPairs,
  };
}

/** Human-readable JSON-schema for each tool's strict arguments object.
 *  `required` defaults to every property; pass an explicit subset to
 *  advertise optional arguments (e.g. pack.list's novelId filter). */
type ToolJsonSchema = {
  type: "object";
  properties: Record<string, { type: string; minimum?: number; description?: string }>;
  required?: string[];
  additionalProperties: false;
};

type EditorCommandJsonSchema = {
  type: "object";
  properties: Record<string, unknown>;
  required: string[];
  additionalProperties: false;
  oneOf?: unknown[];
};

const TOOL_JSON_SCHEMA_TYPE = "object";

function toolInputSchema(
  properties: ToolJsonSchema["properties"],
  required: string[] = Object.keys(properties)
): ToolJsonSchema {
  return {
    type: TOOL_JSON_SCHEMA_TYPE,
    properties,
    required,
    additionalProperties: false,
  };
}

const WORKSPACE_ID_PROPERTY = { workspaceId: { type: "integer" as const, minimum: 1 } };

/** The draft.edit command oneOf — mirrors DraftEditCommandSchema exactly:
 *  replace_sentence / replace_range carry startOffset+endOffset,
 *  replace_paragraph does not; replace_tab is structurally absent. */
function draftEditCommandJsonSchema(): Record<string, unknown> {
  const paragraphFields = {
    paragraphKey: { type: "string" },
    expectedParagraphFingerprint: { type: "string" },
    expectedText: { type: "string" },
    replacementText: { type: "string" },
  };
  return {
    type: "object",
    oneOf: [
      {
        type: "object",
        properties: {
          kind: { const: "replace_sentence" },
          ...paragraphFields,
          startOffset: { type: "integer", minimum: 0 },
          endOffset: { type: "integer", minimum: 0 },
        },
        required: ["kind", ...Object.keys(paragraphFields), "startOffset", "endOffset"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          kind: { const: "replace_range" },
          ...paragraphFields,
          startOffset: { type: "integer", minimum: 0 },
          endOffset: { type: "integer", minimum: 0 },
        },
        required: ["kind", ...Object.keys(paragraphFields), "startOffset", "endOffset"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { kind: { const: "replace_paragraph" }, ...paragraphFields },
        required: ["kind", ...Object.keys(paragraphFields)],
        additionalProperties: false,
      },
    ],
  };
}

/**
 * The auth policy of one tool, declared PER TOOL for the OpenAI host (the
 * `securitySchemes` array of the Apps SDK authentication documentation):
 * every tool needs an OAuth 2.0 access token holding exactly its registry
 * scope. None is `noauth` - the transport asks for a bearer on every request.
 * The declaration only describes the policy; it enforces nothing. What
 * enforces it is authorizePluginCapability() at tools/call.
 */
export type PluginToolSecurityScheme = { type: "oauth2"; scopes: [PluginPermissionScope] };

function toolSecuritySchemes(scope: PluginPermissionScope): PluginToolSecurityScheme[] {
  return [{ type: "oauth2", scopes: [scope] }];
}

/** tools/list is derived from the registry + enable allowlist - never hand-written. */
export function buildPluginToolsList(): Array<{
  name: string;
  description: string;
  inputSchema: ToolJsonSchema | EditorCommandJsonSchema | Record<string, unknown>;
  securitySchemes: PluginToolSecurityScheme[];
  _meta: { securitySchemes: PluginToolSecurityScheme[] };
}> {
  // The 001B-001D tools keep their hand-written schemas byte for byte.
  const schemas: Partial<Record<PluginCapability, ToolJsonSchema | EditorCommandJsonSchema>> = {
    "identity.whoami": toolInputSchema({}),
    "workspace.list": toolInputSchema({}),
    "workspace.get": toolInputSchema(WORKSPACE_ID_PROPERTY),
    "novel.list": toolInputSchema(WORKSPACE_ID_PROPERTY),
    "novel.get": toolInputSchema({ ...WORKSPACE_ID_PROPERTY, novelId: { type: "integer", minimum: 1 } }),
    "pack.list": toolInputSchema({ ...WORKSPACE_ID_PROPERTY, novelId: { type: "integer" as const, minimum: 1 } }, ["workspaceId"]),
    "pack.get": toolInputSchema({ ...WORKSPACE_ID_PROPERTY, packId: { type: "integer", minimum: 1 } }),
    "chapter.list": toolInputSchema({ ...WORKSPACE_ID_PROPERTY, packId: { type: "integer", minimum: 1 } }),
    "chapter.get": toolInputSchema({ ...WORKSPACE_ID_PROPERTY, chapterId: { type: "integer", minimum: 1 } }),
    "draft.get": toolInputSchema({ ...WORKSPACE_ID_PROPERTY, packId: { type: "integer", minimum: 1 } }),
    "checker.get": toolInputSchema({ ...WORKSPACE_ID_PROPERTY, packId: { type: "integer", minimum: 1 }, runId: { type: "integer", minimum: 1 } }, ["workspaceId", "packId"]),
    "draft.edit": {
      type: TOOL_JSON_SCHEMA_TYPE,
      properties: {
        workspaceId: { type: "integer", minimum: 1 },
        packId: { type: "integer", minimum: 1 },
        expectedDraftId: { type: "integer", minimum: 1 },
        expectedDraftVersion: { type: "integer", minimum: 1 },
        expectedDraftSha256: { type: "string" },
        idempotencyKey: { type: "string" },
        command: draftEditCommandJsonSchema(),
      },
      required: ["workspaceId", "packId", "expectedDraftId", "expectedDraftVersion", "expectedDraftSha256", "command", "idempotencyKey"],
      additionalProperties: false,
    },
    "checker.run": toolInputSchema({ ...WORKSPACE_ID_PROPERTY, packId: { type: "integer", minimum: 1 }, expectedDraftId: { type: "integer", minimum: 1 } }),
  };
  // The 001E tools advertise the JSON Schema DERIVED from their zod
  // arguments, so what tools/list promises is exactly what dispatch accepts.
  const intelligenceSchemas = Object.fromEntries(
    Object.entries(INTELLIGENCE_TOOL_SCHEMAS).map(([capability, schema]) => [
      capability,
      intelligenceJsonSchema(schema),
    ])
  ) as Record<IntelligenceCapability, Record<string, unknown>>;
  // The 002B catalog tools are derived from their zod arguments the same way.
  const catalogSchemas = CATALOG_TOOL_JSON_SCHEMAS as Record<CatalogCapability, Record<string, unknown>>;
  // The 002C catalog draft writes are derived the same way.
  const catalogDraftSchemas = CATALOG_DRAFT_TOOL_JSON_SCHEMAS as Record<CatalogDraftCapability, Record<string, unknown>>;
  // The 002D binding tools too.
  const bindingSchemas = WORKSPACE_BINDING_TOOL_JSON_SCHEMAS as Record<WorkspaceBindingCapability, Record<string, unknown>>;
  return PLUGIN_V1_ENABLED_CAPABILITIES.map(capability => {
    const requiredScope = PLUGIN_CAPABILITIES[capability].requiredScope;
    return {
      name: capability,
      description: PLUGIN_CAPABILITIES[capability].description,
      inputSchema:
        schemas[capability] ??
        intelligenceSchemas[capability as IntelligenceCapability] ??
        catalogSchemas[capability as CatalogCapability] ??
        catalogDraftSchemas[capability as CatalogDraftCapability] ??
        bindingSchemas[capability as WorkspaceBindingCapability],
      // R4A: the policy sits where the documentation shows it - on the tool,
      // and mirrored under its _meta. Separate arrays: nothing is shared
      // between tools on the wire.
      securitySchemes: toolSecuritySchemes(requiredScope),
      _meta: { securitySchemes: toolSecuritySchemes(requiredScope) },
    };
  });
}

type ToolOutcome =
  | { kind: "ok"; result: unknown }
  | { kind: "invalid_params"; message: string }
  | { kind: "not_found" }
  | { kind: "conflict"; code: string }
  | { kind: "denied"; reason: string }
  /** R4A: a known, enabled tool called without its scope - answered with the challenge. */
  | { kind: "insufficient_scope"; requiredScope: PluginPermissionScope }
  | { kind: "server_error" };

/**
 * The one dispatch table - registry, args schema, and handler MUST agree for
 * every enabled capability; the isolation static test locks the registry to
 * exactly this set, so a registry-only entry is structurally impossible.
 */
function pluginToolDispatch(
  principal: PluginPrincipal,
  scopes: readonly PluginPermissionScope[],
  deps: McpDispatchDependencies
): Record<
  PluginCapability,
  { argsSchema: z.ZodTypeAny; run: (args: unknown) => Promise<ToolOutcome> }
> {
  const identity = { userId: principal.userId, clientId: principal.clientId, scopes };
  const tenantDeps = deps.workspaceTools;
  // The catalog handlers bind an episode-text cursor to the caller.
  const catalogPrincipal = { userId: principal.userId, clientId: principal.clientId };
  return {
    "identity.whoami": {
      argsSchema: WorkspaceListArgsSchema,
      run: async () => ({ kind: "ok", result: await handleIdentityWhoami(identity, deps) }),
    },
    "workspace.list": {
      argsSchema: WorkspaceListArgsSchema,
      run: async () => ({ kind: "ok", result: await handleWorkspaceList({ userId: principal.userId }, tenantDeps) }),
    },
    "workspace.get": {
      argsSchema: WorkspaceGetArgsSchema,
      run: async args => {
        const parsed = WorkspaceGetArgsSchema.parse(args);
        const result = await handleWorkspaceGet({ userId: principal.userId }, parsed, tenantDeps);
        return result === null ? { kind: "not_found" } : { kind: "ok", result };
      },
    },
    "novel.list": {
      argsSchema: NovelListArgsSchema,
      run: async args => {
        const parsed = NovelListArgsSchema.parse(args);
        const result = await handleNovelList({ userId: principal.userId }, parsed, tenantDeps);
        return result === null ? { kind: "not_found" } : { kind: "ok", result };
      },
    },
    "novel.get": {
      argsSchema: NovelGetArgsSchema,
      run: async args => {
        const parsed = NovelGetArgsSchema.parse(args);
        const result = await handleNovelGet({ userId: principal.userId }, parsed, tenantDeps);
        return result === null ? { kind: "not_found" } : { kind: "ok", result };
      },
    },
    "pack.list": {
      argsSchema: PackListArgsSchema,
      run: async args => {
        const parsed = PackListArgsSchema.parse(args);
        const result = await handlePackList({ userId: principal.userId }, parsed, tenantDeps);
        return result === null ? { kind: "not_found" } : { kind: "ok", result };
      },
    },
    "pack.get": {
      argsSchema: PackGetArgsSchema,
      run: async args => {
        const parsed = PackGetArgsSchema.parse(args);
        const result = await handlePackGet({ userId: principal.userId }, parsed, tenantDeps);
        return result === null ? { kind: "not_found" } : { kind: "ok", result };
      },
    },
    "chapter.list": {
      argsSchema: ChapterListArgsSchema,
      run: async args => {
        const parsed = ChapterListArgsSchema.parse(args);
        const result = await handleChapterList({ userId: principal.userId }, parsed, tenantDeps);
        return result === null ? { kind: "not_found" } : { kind: "ok", result };
      },
    },
    "chapter.get": {
      argsSchema: ChapterGetArgsSchema,
      run: async args => {
        const parsed = ChapterGetArgsSchema.parse(args);
        const result = await handleChapterGet({ userId: principal.userId }, parsed, tenantDeps);
        return result === null ? { kind: "not_found" } : { kind: "ok", result };
      },
    },
    "draft.get": {
      argsSchema: DraftGetArgsSchema,
      run: async args => {
        const parsed = DraftGetArgsSchema.parse(args);
        return toToolOutcome(await handleDraftGet({ userId: principal.userId }, parsed, deps.editorialTools));
      },
    },
    "checker.get": {
      argsSchema: CheckerGetArgsSchema,
      run: async args => {
        const parsed = CheckerGetArgsSchema.parse(args);
        return toToolOutcome(await handleCheckerGet({ userId: principal.userId }, parsed, deps.editorialTools));
      },
    },
    "draft.edit": {
      argsSchema: DraftEditArgsSchema,
      run: async args => {
        const parsed = DraftEditArgsSchema.parse(args);
        return toToolOutcome(await handleDraftEdit({ userId: principal.userId }, parsed, deps.editorialTools));
      },
    },
    "checker.run": {
      argsSchema: CheckerRunArgsSchema,
      run: async args => {
        const parsed = CheckerRunArgsSchema.parse(args);
        return toToolOutcome(await handleCheckerRun({ userId: principal.userId }, parsed, deps.editorialTools));
      },
    },
    // ---- IPE-PLUGIN-001E AI Editorial Intelligence ----
    "chapter.read": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["chapter.read"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["chapter.read"].parse(args);
        return toToolOutcome(
          await handleChapterRead({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "continuity.scan": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["continuity.scan"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["continuity.scan"].parse(args);
        return toToolOutcome(
          await handleContinuityScan({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "story_standards.get": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["story_standards.get"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["story_standards.get"].parse(args);
        return toToolOutcome(
          await handleStoryStandardsGet({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "story_standards.set": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["story_standards.set"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["story_standards.set"].parse(args);
        return toToolOutcome(
          await handleStoryStandardsSet({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "novel_memory.get": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["novel_memory.get"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["novel_memory.get"].parse(args);
        return toToolOutcome(
          await handleNovelMemoryGet({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "novel_memory.set": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["novel_memory.set"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["novel_memory.set"].parse(args);
        return toToolOutcome(
          await handleNovelMemorySet({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "story_data.list": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["story_data.list"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["story_data.list"].parse(args);
        return toToolOutcome(
          await handleStoryDataList({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "story_data.upsert": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["story_data.upsert"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["story_data.upsert"].parse(args);
        return toToolOutcome(
          await handleStoryDataUpsert({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "issue.list": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["issue.list"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["issue.list"].parse(args);
        return toToolOutcome(
          await handleIssueList({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "issue.log": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["issue.log"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["issue.log"].parse(args);
        return toToolOutcome(
          await handleIssueLog({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "issue.update": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["issue.update"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["issue.update"].parse(args);
        return toToolOutcome(
          await handleIssueUpdate({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "review_checkpoint.get": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["review_checkpoint.get"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["review_checkpoint.get"].parse(args);
        return toToolOutcome(
          await handleReviewCheckpointGet({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    "review_checkpoint.set": {
      argsSchema: INTELLIGENCE_TOOL_SCHEMAS["review_checkpoint.set"],
      run: async args => {
        const parsed = INTELLIGENCE_TOOL_SCHEMAS["review_checkpoint.set"].parse(args);
        return toToolOutcome(
          await handleReviewCheckpointSet({ userId: principal.userId }, parsed, deps.intelligenceTools)
        );
      },
    },
    // ---- IPE-PLUGIN-002B Website Catalog & Episode Read ----
    // The catalog handlers get the client id too: an episode-text cursor is
    // bound to the caller (user + OAuth client).
    "catalog.novel.list": {
      argsSchema: CATALOG_TOOL_SCHEMAS["catalog.novel.list"],
      run: async args => {
        const parsed = CATALOG_TOOL_SCHEMAS["catalog.novel.list"].parse(args);
        return toToolOutcome(await handleCatalogNovelList(catalogPrincipal, parsed, deps.catalogTools));
      },
    },
    "catalog.novel.get": {
      argsSchema: CATALOG_TOOL_SCHEMAS["catalog.novel.get"],
      run: async args => {
        const parsed = CATALOG_TOOL_SCHEMAS["catalog.novel.get"].parse(args);
        return toToolOutcome(await handleCatalogNovelGet(catalogPrincipal, parsed, deps.catalogTools));
      },
    },
    "catalog.category.list": {
      argsSchema: CATALOG_TOOL_SCHEMAS["catalog.category.list"],
      run: async args => {
        const parsed = CATALOG_TOOL_SCHEMAS["catalog.category.list"].parse(args);
        return toToolOutcome(await handleCatalogCategoryList(catalogPrincipal, parsed, deps.catalogTools));
      },
    },
    "catalog.episode.list": {
      argsSchema: CATALOG_TOOL_SCHEMAS["catalog.episode.list"],
      run: async args => {
        const parsed = CATALOG_TOOL_SCHEMAS["catalog.episode.list"].parse(args);
        return toToolOutcome(await handleCatalogEpisodeList(catalogPrincipal, parsed, deps.catalogTools));
      },
    },
    "catalog.episode.get": {
      argsSchema: CATALOG_TOOL_SCHEMAS["catalog.episode.get"],
      run: async args => {
        const parsed = CATALOG_TOOL_SCHEMAS["catalog.episode.get"].parse(args);
        return toToolOutcome(await handleCatalogEpisodeGet(catalogPrincipal, parsed, deps.catalogTools));
      },
    },
    "catalog.episode.read": {
      argsSchema: CATALOG_TOOL_SCHEMAS["catalog.episode.read"],
      run: async args => {
        const parsed = CATALOG_TOOL_SCHEMAS["catalog.episode.read"].parse(args);
        return toToolOutcome(await handleCatalogEpisodeRead(catalogPrincipal, parsed, deps.catalogTools));
      },
    },
    "catalog.episode.scan": {
      argsSchema: CATALOG_TOOL_SCHEMAS["catalog.episode.scan"],
      run: async args => {
        const parsed = CATALOG_TOOL_SCHEMAS["catalog.episode.scan"].parse(args);
        return toToolOutcome(await handleCatalogEpisodeScan(catalogPrincipal, parsed, deps.catalogTools));
      },
    },
    // ---- IPE-PLUGIN-002C Catalog Draft Management ----
    // The draft handlers get the client id too: an idempotency key is scoped
    // to the caller (user + OAuth client) as well as the tool.
    "catalog.novel.create_draft": {
      argsSchema: CATALOG_DRAFT_TOOL_SCHEMAS["catalog.novel.create_draft"],
      run: async args => {
        const parsed = CATALOG_DRAFT_TOOL_SCHEMAS["catalog.novel.create_draft"].parse(args);
        return toToolOutcome(await handleCatalogNovelCreate(catalogPrincipal, parsed, deps.catalogDraftTools));
      },
    },
    "catalog.novel.update_draft": {
      argsSchema: CATALOG_DRAFT_TOOL_SCHEMAS["catalog.novel.update_draft"],
      run: async args => {
        const parsed = CATALOG_DRAFT_TOOL_SCHEMAS["catalog.novel.update_draft"].parse(args);
        return toToolOutcome(await handleCatalogNovelUpdate(catalogPrincipal, parsed, deps.catalogDraftTools));
      },
    },
    "catalog.episode.create_draft": {
      argsSchema: CATALOG_DRAFT_TOOL_SCHEMAS["catalog.episode.create_draft"],
      run: async args => {
        const parsed = CATALOG_DRAFT_TOOL_SCHEMAS["catalog.episode.create_draft"].parse(args);
        return toToolOutcome(await handleCatalogEpisodeCreate(catalogPrincipal, parsed, deps.catalogDraftTools));
      },
    },
    "catalog.episode.update_draft": {
      argsSchema: CATALOG_DRAFT_TOOL_SCHEMAS["catalog.episode.update_draft"],
      run: async args => {
        const parsed = CATALOG_DRAFT_TOOL_SCHEMAS["catalog.episode.update_draft"].parse(args);
        return toToolOutcome(await handleCatalogEpisodeUpdate(catalogPrincipal, parsed, deps.catalogDraftTools));
      },
    },
    "catalog.episode.batch_create_drafts": {
      argsSchema: CATALOG_DRAFT_TOOL_SCHEMAS["catalog.episode.batch_create_drafts"],
      run: async args => {
        const parsed = CATALOG_DRAFT_TOOL_SCHEMAS["catalog.episode.batch_create_drafts"].parse(args);
        return toToolOutcome(await handleCatalogEpisodeBatchCreate(catalogPrincipal, parsed, deps.catalogDraftTools));
      },
    },
    // ---- IPE-PLUGIN-002D Workspace Binding & Catalog Integration ----
    // The binding writes get the client id too: their idempotency key is
    // scoped to the caller (user + OAuth client) as well as the tool.
    "workspace.binding.get": {
      argsSchema: WORKSPACE_BINDING_TOOL_SCHEMAS["workspace.binding.get"],
      run: async args => {
        const parsed = WORKSPACE_BINDING_TOOL_SCHEMAS["workspace.binding.get"].parse(args);
        return toToolOutcome(
          await handleWorkspaceBindingGet({ userId: principal.userId }, parsed, deps.workspaceBindingTools)
        );
      },
    },
    "workspace.binding.bind": {
      argsSchema: WORKSPACE_BINDING_TOOL_SCHEMAS["workspace.binding.bind"],
      run: async args => {
        const parsed = WORKSPACE_BINDING_TOOL_SCHEMAS["workspace.binding.bind"].parse(args);
        return toToolOutcome(await handleWorkspaceBindingBind(catalogPrincipal, parsed, deps.workspaceBindingTools));
      },
    },
    "workspace.binding.unbind": {
      argsSchema: WORKSPACE_BINDING_TOOL_SCHEMAS["workspace.binding.unbind"],
      run: async args => {
        const parsed = WORKSPACE_BINDING_TOOL_SCHEMAS["workspace.binding.unbind"].parse(args);
        return toToolOutcome(await handleWorkspaceBindingUnbind(catalogPrincipal, parsed, deps.workspaceBindingTools));
      },
    },
  };
}

/** Maps an EditorialToolStatus to a protocol ToolOutcome (audit-neutral). */
function toToolOutcome(status: import("./handlers").EditorialToolStatus<Record<string, unknown>>): ToolOutcome {
  switch (status.status) {
    case "ok":
      return { kind: "ok", result: status.value };
    case "not_found":
      return { kind: "not_found" };
    case "conflict":
      return { kind: "conflict", code: status.code };
    case "invalid":
      return { kind: "invalid_params", message: status.message };
    case "denied":
      return { kind: "denied", reason: status.reason };
    case "server_error":
      return { kind: "server_error" };
  }
}

/**
 * The 001B-001D tools keep the fixed text. The 001E tools carry nested
 * payloads (a standards document, a discriminated story entry, an issue with
 * an anchor) and the 002B catalog tools carry cursors and page bounds, so
 * their failures also name WHICH argument broke WHICH rule - the argument
 * path and the schema's own message, nothing else (no stored data is read
 * before this point, so none can leak).
 */
function argumentValidationMessage(capability: string, error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): string {
  if (
    !(capability in INTELLIGENCE_TOOL_SCHEMAS) &&
    !(capability in CATALOG_TOOL_SCHEMAS) &&
    !(capability in CATALOG_DRAFT_TOOL_SCHEMAS) &&
    !(capability in WORKSPACE_BINDING_TOOL_SCHEMAS)
  ) {
    return "Tool arguments failed validation.";
  }
  const issues = error.issues
    .slice(0, 5)
    .map(issue => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`.slice(0, 200));
  return `Tool arguments failed validation. ${issues.join(" | ")}`;
}

function parsePrincipal(input: unknown): PluginPrincipal | null {
  const parsed = PluginPrincipalSchema.safeParse(input);
  if (!parsed.success) return null;
  return parsed.data;
}

async function executeAuthorizedTool(
  capability: string,
  rawArgs: unknown,
  principal: PluginPrincipal,
  scopes: readonly PluginPermissionScope[],
  deps: McpDispatchDependencies
): Promise<ToolOutcome> {
  const decision = authorizePluginCapability({
    capability,
    grantedScopes: scopes,
    enabledCapabilities: PLUGIN_V1_ENABLED_CAPABILITIES,
  });
  const correlationId = newPluginCorrelationId();
  const audit = async (eventType: "mcp_tool_allowed" | "mcp_tool_denied", reason: string) => {
    await deps.auditSink.append({
      auditVersion: "plugin-audit-v1",
      eventType,
      actorUserId: principal.userId,
      clientId: principal.clientId,
      correlationId,
      safeMetadata: JSON.stringify({ capability, reason }),
      createdAt: deps.now().toISOString(),
    });
  };

  if (!decision.allowed) {
    await audit("mcp_tool_denied", decision.reason);
    if (decision.reason === "INSUFFICIENT_SCOPE" && decision.requiredScope) {
      return { kind: "insufficient_scope", requiredScope: decision.requiredScope };
    }
    return { kind: "denied", reason: decision.reason };
  }

  // Registry/allowlist and this dispatch table must agree - the static
  // surface test locks the registry to exactly the keys above, so a missing
  // entry is a build-time-visible programming error, handled fail-closed.
  const dispatch = pluginToolDispatch(principal, scopes, deps)[capability as PluginCapability];
  if (!dispatch) {
    await audit("mcp_tool_denied", "UNKNOWN_CAPABILITY");
    return { kind: "denied", reason: "UNKNOWN_CAPABILITY" };
  }

  const parsedArgs = dispatch.argsSchema.safeParse(rawArgs ?? {});
  if (!parsedArgs.success) {
    return { kind: "invalid_params", message: argumentValidationMessage(capability, parsedArgs.error) };
  }

  const outcome = await dispatch.run(parsedArgs.data);
  if (outcome.kind === "not_found") {
    // In-tenant boundary miss: audit it as a deny (with the fixed reason -
    // never the requested ids) but answer in-band as an empty tool failure
    // so no existence oracle is created.
    await audit("mcp_tool_denied", "TENANT_NOT_FOUND");
    return { kind: "not_found" };
  }
  if (outcome.kind === "ok") {
    await audit("mcp_tool_allowed", "ALLOW");
  } else if (outcome.kind === "conflict") {
    await auditRefusedWrite(outcome.code);
  } else if (outcome.kind === "denied") {
    await auditRefusedWrite(outcome.reason);
  } else if (outcome.kind === "server_error") {
    await auditRefusedWrite("SERVER_ERROR");
  }
  return outcome;

  /**
   * IPE-PLUGIN-002C-R1: the catalog draft writes are the only tools that
   * change catalog content, so every one of their refusals leaves a record:
   * a write conflict (a stale revision, or a draft that a purchase, a gift, a
   * package, a legacy file or the editorial flow protects) and a handler
   * denial are audited as a deny whose reason is the handler's own code. The
   * code has to look like one of the fixed upper-case tokens - anything else
   * is recorded as UNCLASSIFIED - so no id, argument, stored content or error
   * message can reach the audit trail through a handler mistake. An
   * unexpected failure of a write is recorded the same way. Invalid arguments
   * are not recorded, as for every other tool: they are refused before any
   * transaction starts. The other tools keep exactly their three records
   * (allowed, tenant miss, scope).
   *
   * IPE-PLUGIN-002D: the two binding writes are recorded the same way - they
   * change what a Workspace's editorial tools can reach.
   */
  async function auditRefusedWrite(code: string): Promise<void> {
    if (
      !(capability in CATALOG_DRAFT_TOOL_SCHEMAS) &&
      !(WORKSPACE_BINDING_WRITE_CAPABILITIES as readonly string[]).includes(capability)
    ) {
      return;
    }
    await audit("mcp_tool_denied", FIXED_AUDIT_REASON.test(code) ? code : "UNCLASSIFIED");
  }
}

/** An audit reason is always a fixed upper-case token, never free text. */
const FIXED_AUDIT_REASON = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Handles ONE already-parsed JSON-RPC message (bearer-validated principal
 * attached). Returns the response body, or notification-accepted.
 */
async function handleMessage(
  message: unknown,
  principal: PluginPrincipal | null,
  scopes: readonly PluginPermissionScope[],
  deps: McpDispatchDependencies
): Promise<McpDispatchOutcome> {
  const parsed = JsonRpcRequestSchema.safeParse(message);
  if (!parsed.success) {
    return {
      kind: "response",
      status: 400,
      body: jsonRpcError(
        null,
        JSONRPC_ERROR_CODES.INVALID_REQUEST,
        "Request failed JSON-RPC 2.0 validation."
      ),
    };
  }
  const request = parsed.data;
  const id = request.id;

  // Notification (no id): acknowledge without a body. Only the one
  // notification the MCP lifecycle defines is accepted; anything else is
  // still a 202 (no response is ever sent for a notification, and emitting
  // errors for them would leak method oracle to unauthenticated probes).
  if (id === undefined) {
    return { kind: "notification_accepted", status: 202 };
  }

  if (!principal) {
    return {
      kind: "response",
      status: 401,
      body: jsonRpcError(null, JSONRPC_ERROR_CODES.INVALID_REQUEST, "Unauthorized."),
    };
  }

  switch (request.method) {
    case "initialize": {
      return {
        kind: "response",
        status: 200,
        body: jsonRpcResult(id, {
          protocolVersion: PLUGIN_MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: PLUGIN_MCP_SERVER_NAME, version: "0.1.0" },
        }),
      };
    }
    case "tools/list": {
      return { kind: "response", status: 200, body: jsonRpcResult(id, { tools: buildPluginToolsList() }) };
    }
    case "tools/call": {
      const params = McpToolCallParamsSchema.safeParse(request.params);
      if (!params.success) {
        return {
          kind: "response",
          status: 200,
          body: jsonRpcError(
            id,
            JSONRPC_ERROR_CODES.INVALID_PARAMS,
            "tools/call params failed validation."
          ),
        };
      }
      const outcome = await executeAuthorizedTool(params.data.name, params.data.arguments, principal, scopes, deps);
      if (outcome.kind === "insufficient_scope") {
        // R4A: answered IN-BAND, as a failed tool result that carries the
        // authorization challenge (`_meta["mcp/www_authenticate"]`). The
        // challenge names the one scope this call needs; whether to ask the
        // user for it is the client's step. The tool was not run.
        return {
          kind: "response",
          status: 200,
          body: jsonRpcResult(
            id,
            buildPluginInsufficientScopeToolResult({
              requiredScope: outcome.requiredScope,
              resourceMetadataUrl: deps.resourceMetadataUrl,
            })
          ),
        };
      }
      if (outcome.kind === "denied") {
        // Registry-level denial (unknown or disabled capability) - a
        // protocol-level error, never in-band and never a challenge.
        return {
          kind: "response",
          status: 200,
          body: jsonRpcError(
            id,
            JSONRPC_ERROR_CODES.AUTHORIZATION_DENIED,
            "Tool call denied.",
            { reason: outcome.reason }
          ),
        };
      }
      if (outcome.kind === "invalid_params") {
        return {
          kind: "response",
          status: 200,
          body: jsonRpcError(id, JSONRPC_ERROR_CODES.INVALID_PARAMS, outcome.message),
        };
      }
      if (outcome.kind === "conflict") {
        // In-band, structured conflict: optimistic concurrency / idempotency.
        // Carries the service error code only - never draft text or payloads.
        return {
          kind: "response",
          status: 200,
          body: jsonRpcResult(id, {
            content: [{ type: "text", text: PLUGIN_TOOL_CONFLICT }],
            structuredContent: { code: outcome.code },
            isError: true,
          }),
        };
      }
      if (outcome.kind === "server_error") {
        // Sanitized: fixed text, never raw DB/driver detail.
        return {
          kind: "response",
          status: 200,
          body: jsonRpcError(id, JSONRPC_ERROR_CODES.SERVER_ERROR, "The tool call failed server-side."),
        };
      }
      if (outcome.kind === "not_found") {
        // In-band, fixed-text empty failure: out-of-tenant and nonexistent
        // ids are indistinguishable by design (no existence oracle).
        return {
          kind: "response",
          status: 200,
          body: jsonRpcResult(id, {
            content: [{ type: "text", text: PLUGIN_TOOL_NOT_FOUND }],
            structuredContent: null,
            isError: true,
          }),
        };
      }
      return {
        kind: "response",
        status: 200,
        body: jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(outcome.result) }],
          structuredContent: outcome.result,
          isError: false,
        }),
      };
    }
    default:
      return {
        kind: "response",
        status: 200,
        body: jsonRpcError(id, JSONRPC_ERROR_CODES.METHOD_NOT_FOUND, "Method not found."),
      };
  }
}

/**
 * Entry point for POST /api/plugin/mcp. `principal` is null whenever the
 * bearer edge rejected the request - the transport answers 401 itself
 * before calling this; a null here only occurs for malformed envelopes.
 */
export async function dispatchPluginMcpRequest(
  body: unknown,
  principal: unknown,
  scopes: readonly PluginPermissionScope[],
  deps: McpDispatchDependencies
): Promise<McpDispatchOutcome> {
  const validatedPrincipal = parsePrincipal(principal);
  const activeScopes = validatedPrincipal ? scopes : [];

  if (Array.isArray(body)) {
    // Batched requests are not part of this skeleton (MCP 2025-06-18 removed
    // JSON-RPC batching) - one deterministic error, no partial processing.
    const id: JsonRpcId | null = null;
    return {
      kind: "response",
      status: 400,
      body: jsonRpcError(id, JSONRPC_ERROR_CODES.INVALID_REQUEST, "Batched requests are not supported."),
    };
  }

  return handleMessage(body, validatedPrincipal, activeScopes, deps);
}

// IPE-PLUGIN-001B/001C/001D control plane - the fail-closed capability
// surface for external plugin (ChatGPT / MCP) access, deliberately mirroring
// the NQA control-plane pattern (server/nqa/controlPlane.ts): a frozen
// capability registry, an allowlist of what is enabled, a pure authorization
// function, and an audit-sink interface - no HTTP, no database, no framework
// here.
//
// SURFACE: 001B identity read; 001C tenant-scoped reads; 001D adds the
// bounded editorial slice - draft/checker READS and exactly TWO mutations
// (draft.edit limited to the three paragraph replace commands,
// checker.run with the service's own deterministic/idempotent semantics and
// its needs_fix/pending_confirm projection only). Everything else - replace_tab,
// full-checker transforms, bulk cleanup, undo, exclude/restore, finding
// disposition, structural confirmation, allow-word mutation, arbitrary
// kanban transitions, Stage, Publish - remains structurally absent from this
// registry, and the static surface tests fail if that ever changes without
// an explicit milestone authorization.
//
// 001E (AI Editorial Intelligence) adds: a per-chapter content read with
// cursor pagination (chapter.read), a read-only continuity scan
// (continuity.scan), and the per-novel editorial knowledge - Story Standards,
// Novel Memory, story data, the Editorial Issue Log and review Checkpoints.
// Those six writes only ever touch the 001E tables of ONE workspace-bound
// novel (never a draft, a checker run, a Kanban card or an episode), and the
// manuscript mutation surface stays exactly draft.edit.
//
// 002B (Website Catalog & Episode Read) adds seven READ_ONLY tools over the
// website catalog - the novels / categories / episodes a reader sees, not the
// editorial workspace. They are authorized by the caller's CURRENT database
// role and author ownership (server/authz/catalogAccess.ts): an admin sees
// every novel, an author only the novels they own, anyone else is denied, and
// a novel outside that scope is NOT_FOUND. They change nothing: the mutation
// surface is still draft.edit + checker.run + the six 001E knowledge writes.

export const PLUGIN_PERMISSION_SCOPES = [
  "identity:read",
  "workspace:read",
  "novel:read",
  "pack:read",
  "chapter:read",
  "draft:read",
  "draft:write",
  "checker:read",
  "checker:run",
  "story:read",
  "story:write",
  "review:read",
  "review:write",
  // ---- IPE-PLUGIN-002B Website Catalog & Episode Read ----
  "catalog:read",
  "episode:read",
  "episode_content:read",
] as const;

export type PluginPermissionScope = (typeof PLUGIN_PERMISSION_SCOPES)[number];

export type PluginCapabilityDefinition = {
  /** The OAuth scope a token must carry for this capability. */
  requiredScope: PluginPermissionScope;
  /** READ_ONLY surfaces data; MUTATION changes editorial state (the bounded 001D slice and the 001E per-novel knowledge writes only). */
  effect: "READ_ONLY" | "MUTATION";
  description: string;
};

export const PLUGIN_CAPABILITIES = {
  "identity.whoami": {
    requiredScope: "identity:read",
    effect: "READ_ONLY",
    description:
      "Resolve the IpeNovel user identity this plugin token is bound to (id, name, role, granted scope).",
  },
  "workspace.list": {
    requiredScope: "workspace:read",
    effect: "READ_ONLY",
    description:
      "List workspaces the bound user owns or is an active member of (active, not soft-deleted).",
  },
  "workspace.get": {
    requiredScope: "workspace:read",
    effect: "READ_ONLY",
    description: "Read one workspace's metadata - only if the bound user can see it.",
  },
  "novel.list": {
    requiredScope: "novel:read",
    effect: "READ_ONLY",
    description: "List novels actively bound to one visible workspace.",
  },
  "novel.get": {
    requiredScope: "novel:read",
    effect: "READ_ONLY",
    description: "Read one workspace-bound novel - only if its workspace is visible to the bound user.",
  },
  "pack.list": {
    requiredScope: "pack:read",
    effect: "READ_ONLY",
    description: "List editorial episode packs of one visible workspace (optionally per bound novel).",
  },
  "pack.get": {
    requiredScope: "pack:read",
    effect: "READ_ONLY",
    description: "Read one editorial episode pack - only if its workspace is visible to the bound user.",
  },
  "chapter.list": {
    requiredScope: "chapter:read",
    effect: "READ_ONLY",
    description:
      "List the latest-draft chapter tabs of one visible editorial episode pack (chapterId, sourceTabId, tabOrder, chapterNumber). chapterId is the id of the tab in the pack's CURRENT latest draft and every draft.edit re-mints it; sourceTabId is the stable identity that survives edits. Call this again after any draft.edit before chapter.get / chapter.read or anything else addressed by chapterId.",
  },
  "chapter.get": {
    requiredScope: "chapter:read",
    effect: "READ_ONLY",
    description:
      "Read one chapter tab (metadata, no paragraph text) of the latest draft - only if its pack's workspace is visible to the bound user. NOT_FOUND for a chapterId that worked before means the pack was re-drafted (chapter ids are re-minted on every draft.edit) or is not visible: call chapter.list again.",
  },
  "draft.get": {
    requiredScope: "draft:read",
    effect: "READ_ONLY",
    description:
      "Read the latest draft of one visible editorial episode pack (identity triple draftId/version/sha256, tabs, paragraphs with fingerprints for echo-back edits). Tabs are keyed by sourceTabId, the stable identity; chapter ids are re-minted by every draft.edit - chapter.list has the current ones.",
  },
  "checker.get": {
    requiredScope: "checker:read",
    effect: "READ_ONLY",
    description:
      "Read the foreign-checker evidence of one visible pack (state, staleReason, findings, dispositions) for the latest run or a specific runId.",
  },
  "draft.edit": {
    requiredScope: "draft:write",
    effect: "MUTATION",
    description:
      "Apply ONE bounded paragraph edit (replace_sentence | replace_range | replace_paragraph) to the latest draft of a visible pack under optimistic concurrency (expectedDraftId/Version/Sha256) with idempotency-key replay safety. The draft identity and the paragraph keys come from chapter.read or draft.get. A successful edit creates a NEW draft version: echo the returned draftId/version/draftSha256 in the next edit, and because every chapterId and paragraphKey of the pack is re-minted, read the chapter again before editing further. CONFLICT DRAFT_CONFLICT means the draft changed since it was read (it is no longer the latest): re-read it and re-apply the edit on the current text. replayed: true means the same idempotencyKey with the same command was already applied.",
  },
  "checker.run": {
    requiredScope: "checker:run",
    effect: "MUTATION",
    description:
      "Run the deterministic foreign checker against the latest draft of a visible pack (optionally bound to an expectedDraftId); reuses the service's idempotency key so identical drafts never duplicate semantic runs; projects Kanban to needs_fix/pending_confirm only.",
  },
  // ---- IPE-PLUGIN-001E AI Editorial Intelligence ----
  "chapter.read": {
    requiredScope: "chapter:read",
    effect: "READ_ONLY",
    description:
      "Read the paragraph text of ONE chapter of a visible pack's latest draft, a page at a time (cursor + nextCursor) - use instead of draft.get to review a single chapter without loading the whole pack. Returns the draft identity (draftId/version/draftSha256) and the paragraph keys/fingerprints draft.edit needs. Chapter ids are re-minted by every draft.edit, yours or an editor's. NOT_FOUND for a chapterId that worked before: the pack was re-drafted (or is not visible) - call chapter.list and start the chapter again. CONFLICT DRAFT_CONFLICT: the draft changed between two pages, a cursor is only valid for the draft it was issued for - call chapter.list and restart the chapter from its first page.",
  },
  "continuity.scan": {
    requiredScope: "chapter:read",
    effect: "READ_ONLY",
    description:
      "Scan chapter continuity without changing anything: duplicate, missing and out-of-order chapter numbers, episode packs whose ranges overlap or leave a gap, chapters with identical text, and chapters that look truncated. packId scans one pack: every text check runs over the whole pack - including chapters with identical text - except the near-identical comparison, which one call covers for about 50 chapters of 10,000 characters. A larger pack is compared in windows: coverage.status is then 'partial' and coverage.scope says which window of how many was compared. An answer holds one page of at most 100 findings (findingsFrom says where the page starts) - when findingsTruncated is true, coverage.nextCursor brings the rest of that answer's findings first, then the next window. Pass nextCursor back as cursor until it is null: the windows together compare every pair of chapters exactly once, so only after the last window is the duplicate-content check complete. The first answer and its pages hold the whole pack's findings with its window's kept ahead of the pack's own errors; an answer for any other window holds only the near-identical chapters that window compared. The scan cursor is bound to what it was cut for - the pack's draft, and for a further page of findings the list of findings: CONFLICT WINDOW_CONFLICT means the pack was re-drafted, or the cursor was not cut for the findings the scan reports now - scan it again without a cursor. novelId scans every pack of the novel across pack boundaries without reading the text (coverage marks the text checks not_in_scope): numbering, pack ranges, chapters whose text is exactly identical, empty or unusually short chapters - chapters that merely share most of their text are only reported by a packId scan. An answer also holds at most 100 packs and 100 chapters; summary counts always cover the whole answer, so scan one packId to drill down. The chapterIds follow the chapter.read rule: re-minted by every draft.edit.",
  },
  "story_standards.get": {
    requiredScope: "story:read",
    effect: "READ_ONLY",
    description:
      "Read the Story Standards of one workspace-bound novel (language, point of view, tone, naming and formatting rules, terminology, numbered rules) and the version to pass back when updating them.",
  },
  "story_standards.set": {
    requiredScope: "story:write",
    effect: "MUTATION",
    description:
      "Replace the Story Standards of one workspace-bound novel under optimistic concurrency: omit expectedVersion to create them, pass the current version to replace them.",
  },
  "novel_memory.get": {
    requiredScope: "story:read",
    effect: "READ_ONLY",
    description:
      "Read the Novel Memory of one workspace-bound novel - the keyed notes a review agent keeps while reading (synopsis, established facts, open threads, character state) - and the version to pass back when updating it.",
  },
  "novel_memory.set": {
    requiredScope: "story:write",
    effect: "MUTATION",
    description:
      "Update the Novel Memory of one workspace-bound novel under optimistic concurrency: upsert entries by key and/or remove keys (only the changed keys are sent), passing the current expectedVersion (omit it for the first write). Returns the key index and the new version, not the memory. Keep entries concise: novel_memory.get returns the whole memory (at most 200 entries).",
  },
  "story_data.list": {
    requiredScope: "story:read",
    effect: "READ_ONLY",
    description:
      "List the story data of one workspace-bound novel - characters, locations, power levels and timeline events - optionally filtered by kind, with each entry's version (needed to update it).",
  },
  "story_data.upsert": {
    requiredScope: "story:write",
    effect: "MUTATION",
    description:
      "Create or replace one story data entry (character, location, power level or timeline event) of one workspace-bound novel. Omit expectedVersion to create (fails with CONFLICT if the entryKey exists); pass the entry's current version to replace it, including retiring it with status 'retired'.",
  },
  "issue.list": {
    requiredScope: "review:read",
    effect: "READ_ONLY",
    description:
      "List the Editorial Issue Log of one workspace-bound novel (issues raised by review agents or editors), by default the ones still outstanding; optionally filtered by status or pack.",
  },
  "issue.log": {
    requiredScope: "review:write",
    effect: "MUTATION",
    description:
      "Append one editorial issue to the novel's Editorial Issue Log: category, severity, what is wrong, an optional short quote, and where it sits (packId / sourceTabId / chapterNumber). Anchor by sourceTabId / chapterNumber - the identities that survive draft edits - not by chapterId; paragraphKey / paragraphFingerprint are point-in-time evidence of the draft the issue was raised on. idempotencyKey makes retries safe; an optional dedupeKey stops a re-run of the same review from logging the same open problem twice.",
  },
  "issue.update": {
    requiredScope: "review:write",
    effect: "MUTATION",
    description:
      "Change the status (open | accepted | fixed | ignored) and/or the note of one issue under optimistic concurrency (expectedVersion).",
  },
  "review_checkpoint.get": {
    requiredScope: "review:read",
    effect: "READ_ONLY",
    description:
      "Read a review Checkpoint of one workspace-bound novel - where a continuous review stopped (pack, chapter, paragraph, what was already reviewed) and the working notes - to resume the review in a later session.",
  },
  "review_checkpoint.set": {
    requiredScope: "review:write",
    effect: "MUTATION",
    description:
      "Save a review Checkpoint of one workspace-bound novel under optimistic concurrency: the review cursor, working notes, and an optional checkpointKey for a separate review pass. Omit expectedVersion to create it. cursor.chapterId is valid only for the draft version it was read from: keep sourceTabId / chapterNumber in the cursor too and re-resolve them with chapter.list after any draft.edit.",
  },
  // ---- IPE-PLUGIN-002B Website Catalog & Episode Read ----
  // The website catalog (novels / categories / episodes), not the editorial
  // workspace. Admin: every novel. Author: only the novels they own. Anyone
  // else is denied, and a novel outside that scope is NOT_FOUND.
  "catalog.novel.list": {
    requiredScope: "catalog:read",
    effect: "READ_ONLY",
    description:
      "List the novels of the WEBSITE CATALOG (not the editorial workspace), a page at a time (page / pageSize, default 50, at most 100): novel summaries with episode counts, filtered by search (title or author name), publicationStatus and storyStatus. An admin sees every novel including archived ones; an author only the novels they own. Newest novel first by creation, so a page does not shift while novels are being edited. No description and no content here - catalog.novel.get has one novel's detail.",
  },
  "catalog.novel.get": {
    requiredScope: "catalog:read",
    effect: "READ_ONLY",
    description:
      "Read one catalog novel's metadata: title, description, author name, slug, publication and story status, its categories and its episode statistics (chapters, packages, published, drafts). Archived novels are included - NOT_FOUND means the novel does not exist or is not yours to see.",
  },
  "catalog.category.list": {
    requiredScope: "catalog:read",
    effect: "READ_ONLY",
    description:
      "List the categories a catalog novel can be filed under (categoryId, name, slug), a page at a time (page / pageSize, default 50, at most 100) in name order.",
  },
  "catalog.episode.list": {
    requiredScope: "episode:read",
    effect: "READ_ONLY",
    description:
      "List one catalog novel's episodes - chapters and packages - a page at a time in chapter-number order (page / pageSize, default 50, at most 100): number, title, saleMode (the mode the reader uses: the stored one, else a legacy file, else a range-style number), price, free flag, publication state, dates and content FLAGS (has text, how many bytes, has a legacy file). Draft (unpublished) episodes are included. Never the text or a file - catalog.episode.read reads the text of one episode.",
  },
  "catalog.episode.get": {
    requiredScope: "episode:read",
    effect: "READ_ONLY",
    description:
      "Read one catalog episode's safe metadata: number, title, description, saleMode (resolved the way catalog.episode.list describes), price, publication state, contentFormat, content flags (has text, how many characters, has a legacy file) and the editorRevision that catalog.episode.read repeats. The episode must belong to novelId - NOT_FOUND also for an episodeId of another novel.",
  },
  "catalog.episode.read": {
    requiredScope: "episode_content:read",
    effect: "READ_ONLY",
    description:
      "Read the text of ONE catalog episode, a page at a time (content / nextCursor / hasMore) - maxChars is the page size in UTF-16 code units (default 12,000, at most 40,000) and a page never cuts inside a character. The episode must belong to novelId, which is checked before anything is read, and the caller must be allowed to see the novel. The cursor is bound to the episode's revision and to the caller: CONFLICT EPISODE_CONFLICT means the episode changed between two pages - a cursor is only valid for the editorRevision it was issued for, so read the episode again from its first page. A cursor is refused as invalid under another account or connection.",
  },
  "catalog.episode.scan": {
    requiredScope: "episode:read",
    effect: "READ_ONLY",
    description:
      "Check one catalog novel's episode numbering without reading any text and without changing anything: a chapter number held by more than one chapter (aliases such as 005 and 5 count as the same number), ranges of chapters that no published episode covers, packages whose ranges overlap, chapters that lie inside a package range which that package does not open (the reader opens a chapter through a package only through a mapping row of exactly that pair: the chapter is mapped to no package, or only to another one), packages without a parsable range and numbers that are not numeric. A chapter the package opens through its own mapping row is the intended package mapping and is never reported - a package mapped to its own chapters produces no finding. coverage.status is 'complete' only when every check ran over every episode of the novel and this answer is the last one, 'partial' when more findings follow (coverage.nextCursor), and 'incomplete' when a size limit stopped a check - such an answer carries only findings the rows it did read prove, and the check says what it left out; a check that did not cover everything is never reported as complete. CONFLICT SCAN_CONFLICT: the novel's episodes changed between two pages of findings - scan it again without a cursor.",
  },
} as const satisfies Record<string, PluginCapabilityDefinition>;

export type PluginCapability = keyof typeof PLUGIN_CAPABILITIES;

/**
 * What one scope lets an application do, in the words the consent page shows
 * the account owner (IPE-PLUGIN-001E-R1). Keyed by scope, so a scope cannot
 * be added without saying what it exposes. Whether a scope can CHANGE data is
 * never typed here: it is derived from the capability effects
 * (pluginScopeChangesData), so the page cannot present a scope as read-only
 * while a MUTATION capability sits behind it.
 */
export const PLUGIN_SCOPE_CONSENT_COPY = {
  "identity:read": {
    label: "ข้อมูลผู้ใช้",
    detail: "ดูชื่อและตัวระบุบัญชี IpeNovel ของคุณ",
  },
  "workspace:read": {
    label: "Workspace",
    detail: "ดูรายการและรายละเอียดของ Workspace ที่คุณเป็นเจ้าของหรือสมาชิก",
  },
  "novel:read": {
    label: "นิยายใน Workspace",
    detail: "ดูรายการนิยายที่เชื่อมอยู่กับ Workspace แต่ละแห่ง",
  },
  "pack:read": {
    label: "แพ็กตอน",
    detail: "ดูรายการและรายละเอียดของแพ็กตอน (Episode Pack) งานบรรณาธิการ",
  },
  "chapter:read": {
    label: "เนื้อหาบท",
    detail: "อ่านเลขลำดับ หัวบท และเนื้อความของแต่ละบททีละหน้า และสแกนลำดับและความต่อเนื่องของบทโดยไม่แก้ไขอะไร",
  },
  "draft:read": {
    label: "ร่างบท",
    detail: "ดูร่างบทฉบับล่าสุดของแพ็กตอน ทั้งเนื้อความและโครงสร้างย่อหน้า",
  },
  "checker:read": {
    label: "ผลการตรวจ",
    detail: "ดูประวัติการรันตัวตรวจและผลการตรวจที่บันทึกไว้",
  },
  "story:read": {
    label: "ข้อมูลเรื่อง",
    detail: "ดูมาตรฐานการเขียน (Story Standards) ความจำนิยาย (Novel Memory) และข้อมูลเรื่อง เช่น ตัวละคร สถานที่ ระดับพลัง ไทม์ไลน์",
  },
  "review:read": {
    label: "บันทึกการตรวจ",
    detail: "ดูรายการปัญหาบรรณาธิการ (Issue Log) และจุดตรวจ (Checkpoint) ของนิยาย",
  },
  "draft:write": {
    label: "แก้ไขร่างบท",
    detail: "แก้ข้อความในร่างบทของแพ็กตอนที่คุณมีสิทธิ์แก้ไข เช่น แทนที่ประโยค ช่วงข้อความ หรือย่อหน้า",
  },
  "checker:run": {
    label: "สั่งรันตัวตรวจ",
    detail: "สั่งรันตัวตรวจกับร่างบทล่าสุด บันทึกผลการตรวจ และเลื่อนการ์ดบนบอร์ดบรรณาธิการ",
  },
  "story:write": {
    label: "เขียนข้อมูลเรื่อง",
    detail: "สร้างหรือแก้ไขมาตรฐานการเขียน ความจำนิยาย และข้อมูลเรื่อง โดยไม่แก้เนื้อความนิยาย",
  },
  "review:write": {
    label: "บันทึกการตรวจ",
    detail: "บันทึกหรือปรับสถานะปัญหาบรรณาธิการ และบันทึกจุดตรวจ โดยไม่แก้เนื้อความนิยาย",
  },
  // IPE-PLUGIN-002B: read-only, like every catalog tool.
  "catalog:read": {
    label: "แค็ตตาล็อกนิยาย",
    detail: "ดูรายการนิยายบนเว็บ รายละเอียดนิยาย สถานะการเผยแพร่ จำนวนตอน และหมวดหมู่ ตามสิทธิ์ของบัญชีคุณ (ผู้ดูแลระบบเห็นทุกนิยาย นักเขียนเห็นเฉพาะนิยายของตนเอง)",
  },
  "episode:read": {
    label: "ข้อมูลตอน",
    detail: "ดูข้อมูลตอนและแพ็กตอนบนเว็บ เช่น เลขตอน ชื่อตอน ราคา สถานะการเผยแพร่ และตรวจลำดับเลขตอนโดยไม่แก้ไขอะไร (ไม่รวมเนื้อหา)",
  },
  "episode_content:read": {
    label: "เนื้อหาตอน",
    detail: "อ่านเนื้อความของตอนและแพ็กตอนบนเว็บ รวมถึงตอนที่มีค่าใช้จ่าย โดยไม่แก้ไขอะไร",
  },
} as const satisfies Record<PluginPermissionScope, { label: string; detail: string }>;

/** True when a MUTATION capability sits behind the scope - such a scope is never presented as read-only. */
export function pluginScopeChangesData(scope: PluginPermissionScope): boolean {
  return Object.values(PLUGIN_CAPABILITIES).some(
    capability => capability.requiredScope === scope && capability.effect === "MUTATION"
  );
}

/**
 * Fail-closed enablement allowlist - only capabilities listed here are ever
 * callable, even if they exist in the registry. Mirrors
 * NQA_V1_ENABLED_PERMISSION_TIERS.
 */
export const PLUGIN_V1_ENABLED_CAPABILITIES = [
  "identity.whoami",
  "workspace.list",
  "workspace.get",
  "novel.list",
  "novel.get",
  "pack.list",
  "pack.get",
  "chapter.list",
  "chapter.get",
  "draft.get",
  "checker.get",
  "draft.edit",
  "checker.run",
  "chapter.read",
  "continuity.scan",
  "story_standards.get",
  "story_standards.set",
  "novel_memory.get",
  "novel_memory.set",
  "story_data.list",
  "story_data.upsert",
  "issue.list",
  "issue.log",
  "issue.update",
  "review_checkpoint.get",
  "review_checkpoint.set",
  "catalog.novel.list",
  "catalog.novel.get",
  "catalog.category.list",
  "catalog.episode.list",
  "catalog.episode.get",
  "catalog.episode.read",
  "catalog.episode.scan",
] as const satisfies readonly PluginCapability[];

/** The bounded 001D mutation allowlist - the ONLY edit commands a plugin may carry. */
export const PLUGIN_DRAFT_EDIT_COMMAND_KINDS = [
  "replace_sentence",
  "replace_range",
  "replace_paragraph",
] as const;

export type PluginDraftEditCommandKind = (typeof PLUGIN_DRAFT_EDIT_COMMAND_KINDS)[number];

export type PluginAuthorizationDecision =
  | {
      allowed: true;
      capability: PluginCapability;
      requiredScope: PluginPermissionScope;
      reason: "ALLOW";
    }
  | {
      allowed: false;
      capability: string;
      requiredScope: PluginPermissionScope | null;
      reason: "UNKNOWN_CAPABILITY" | "CAPABILITY_DISABLED" | "INSUFFICIENT_SCOPE";
    };

export function parsePluginScopes(raw: string | null | undefined): PluginPermissionScope[] {
  if (!raw) return [];
  const requested = raw.split(/[\s]+/).filter(Boolean);
  const allowed = new Set<string>(PLUGIN_PERMISSION_SCOPES);
  const granted: PluginPermissionScope[] = [];
  for (const scope of requested) {
    if (allowed.has(scope) && !granted.includes(scope as PluginPermissionScope)) {
      granted.push(scope as PluginPermissionScope);
    }
  }
  return granted;
}

export function isKnownPluginScope(scope: string): scope is PluginPermissionScope {
  return (PLUGIN_PERMISSION_SCOPES as readonly string[]).includes(scope);
}

export function authorizePluginCapability(input: {
  capability: string;
  grantedScopes: readonly PluginPermissionScope[];
  enabledCapabilities?: readonly PluginCapability[];
}): PluginAuthorizationDecision {
  const definition = (
    PLUGIN_CAPABILITIES as Record<string, PluginCapabilityDefinition | undefined>
  )[input.capability];

  if (!definition) {
    return {
      allowed: false,
      capability: input.capability,
      requiredScope: null,
      reason: "UNKNOWN_CAPABILITY",
    };
  }

  const enabled = input.enabledCapabilities ?? PLUGIN_V1_ENABLED_CAPABILITIES;
  if (!enabled.includes(input.capability as PluginCapability)) {
    return {
      allowed: false,
      capability: input.capability,
      requiredScope: definition.requiredScope,
      reason: "CAPABILITY_DISABLED",
    };
  }

  if (!input.grantedScopes.includes(definition.requiredScope)) {
    return {
      allowed: false,
      capability: input.capability,
      requiredScope: definition.requiredScope,
      reason: "INSUFFICIENT_SCOPE",
    };
  }

  return {
    allowed: true,
    capability: input.capability as PluginCapability,
    requiredScope: definition.requiredScope,
    reason: "ALLOW",
  };
}

export type PluginAuditRecord = {
  auditVersion: "plugin-audit-v1";
  eventType: string;
  /** null for events at the unauthenticated edge (e.g. forged bearer rejection). */
  actorUserId: number | null;
  clientId: string | null;
  /** Server-generated per-decision correlation id - NEVER client-supplied. */
  correlationId: string;
  /** Bounded, secret-free JSON string (client ids, scopes, deny reasons). */
  safeMetadata: string;
  createdAt: string;
};

export interface PluginAuditSink {
  append(record: PluginAuditRecord): Promise<void> | void;
}

export class InMemoryPluginAuditSink implements PluginAuditSink {
  readonly records: PluginAuditRecord[] = [];

  append(record: PluginAuditRecord): void {
    this.records.push({ ...record });
  }
}

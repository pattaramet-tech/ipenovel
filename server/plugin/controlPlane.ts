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
//
// 002C (Catalog Draft Management) adds five MUTATION tools over the same
// catalog behind two new scopes: catalog.novel.create_draft / catalog.novel.update_draft
// (catalog:write) and catalog.episode.create_draft / catalog.episode.update_draft /
// catalog.episode.batch_create_drafts (episode:write). Same authorization as the 002B
// reads, on locked rows. They only ever create or change DRAFTS: an episode
// that is published, or ever was, is refused, and nothing here publishes,
// unpublishes or deletes - publishing stays on the website.
//
// 002D (Workspace Binding & Catalog Integration) adds three tools that join
// the catalog to the Workspace: workspace.binding.get (novel:read) reads the
// binding of one catalog novel in one Workspace, and workspace.binding.bind /
// workspace.binding.unbind (workspace:write) make a catalog novel part of a
// Workspace's editorial scope, or take it out again. Both writes need two
// proofs on locked rows: the caller is the Workspace's owner or an editor,
// and the novel is in the caller's catalog scope (an administrator: any
// novel; an author: their own). A pair is bound at most once. Binding is not
// publishing and edits nothing - the mutation surface grows by exactly these
// two writes, and the 38 tools before them keep their scopes.
//
// 002D-R1 (Access Hardening) narrows what the status read discloses: only an
// ACTIVE binding's answer carries the novel; for "paused" and "unlinked" it is
// the binding's metadata and novel null. No tool, scope, argument schema or
// answer shape changes - still 41 tools and 19 scopes.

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
  // ---- IPE-PLUGIN-002C Catalog Draft Management ----
  "catalog:write",
  "episode:write",
  // ---- IPE-PLUGIN-002D Workspace Binding & Catalog Integration ----
  "workspace:write",
] as const;

export type PluginPermissionScope = (typeof PLUGIN_PERMISSION_SCOPES)[number];

export type PluginCapabilityDefinition = {
  /** The OAuth scope a token must carry for this capability. */
  requiredScope: PluginPermissionScope;
  /** READ_ONLY surfaces data; MUTATION changes state (the bounded 001D slice, the 001E per-novel knowledge writes, the 002C catalog drafts and the 002D binding writes only). */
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

  // ---- IPE-PLUGIN-002C Catalog Draft Management ----
  // Five writes over the same catalog, behind catalog:write / episode:write.
  // Authorization is the 002B rule decided on locked rows; a write happens at
  // most once per idempotencyKey, only against the revision the caller read,
  // and only while its target has never been published. R1: an episode is
  // also refused while any reader could ever have reached it - sold, ordered,
  // granted, packaged, mapped, filed or staged (server/services/
  // episodeDraftMutationGuard.ts). R2: an episode is editable only when its
  // never-published state is PROVEN - tracked since birth, not named by a
  // publish run - and the number written to it is never a legacy range.
  // The tool contract (names, scopes, arguments, answers, conflict codes) is
  // unchanged; three descriptions say what R2 refuses.
  "catalog.novel.create_draft": {
    requiredScope: "catalog:write",
    effect: "MUTATION",
    description:
      "Create a novel in the WEBSITE CATALOG as an unpublished draft (publicationStatus 'archived': readers do not see it until it is published on the website). Fields: title, description, storyStatus, categoryIds (at most 8 ids from catalog.category.list; default none) and authorName (the name shown on the novel; administrators only - an author's novels always carry the author name of the account, which is also an administrator's default). The novel BELONGS to the calling account, which must be an admin or an author; nothing in this tool changes who owns a novel. Nothing is published. The answer names the novel (novelId, slug, authorName, categoryIds) and gives its revision, which catalog.novel.update_draft needs. idempotencyKey: a retry with the same key and the same arguments returns the first answer instead of creating a second novel; the same key with different arguments is CONFLICT IDEMPOTENCY_CONFLICT.",
  },
  "catalog.novel.update_draft": {
    requiredScope: "catalog:write",
    effect: "MUTATION",
    description:
      "Change the title, description, storyStatus, categories or author name of ONE catalog novel while it is not published (publicationStatus 'archived'). categoryIds is the novel's WHOLE new set of categories (it replaces the current set; an empty list clears them; omitted leaves them). authorName is for administrators only and never changes the owner. An admin may change any novel, an author only the novels they own; anyone else, or a novel outside that scope, is refused or NOT_FOUND. CONFLICT NOVEL_NOT_DRAFT: the novel is published - this tool never publishes, unpublishes, or changes a published novel. Send expectedRevision, the revision of catalog.novel.get or of the last write: CONFLICT REVISION_CONFLICT means the novel changed since it was read - read it again. A new title gives the novel a new slug. idempotencyKey as in catalog.novel.create_draft.",
  },
  "catalog.episode.create_draft": {
    requiredScope: "episode:write",
    effect: "MUTATION",
    description:
      "Create ONE episode of a catalog novel as an unpublished draft: episodeNumber, title, description, content (plain_text, markdown or html - default plain_text), isFree and price, sortOrder. A plugin draft is always a single chapter (saleMode 'chapter') with a single number - never a range such as '436 - 508', which numbers a legacy package (INVALID) - and it is never published; publishing stays on the website. Access to the novel as catalog.novel.update_draft. The number must be free in the novel, aliases counting as the same number (1 and 001): CONFLICT EPISODE_NUMBER_CONFLICT. The answer names the episode and gives its revision. idempotencyKey as in catalog.novel.create_draft.",
  },
  "catalog.episode.update_draft": {
    requiredScope: "episode:write",
    effect: "MUTATION",
    description:
      "Change ONE catalog episode's number, title, description, content, contentFormat, free flag / price or sortOrder - only while the episode is a plain draft that no reader could ever have reached. CONFLICT EPISODE_NOT_DRAFT: it is published, or it was published and later set back to draft, or it predates the never-published marker so that cannot be proven; no revision makes that editable here. CONFLICT EPISODE_PURCHASED: a purchase, order, cart line or package-upgrade credit names it. CONFLICT EPISODE_ENTITLED: an administrator granted it to a reader. CONFLICT EPISODE_PACKAGE: it is a package, is mapped into one, or is numbered as a legacy range. CONFLICT EPISODE_LEGACY_FILE: it carries a legacy file. CONFLICT EPISODE_IN_EDITORIAL_FLOW: it is staged in Writer Studio, or one of its publish runs names it - continue there. Each of them is final for this tool: edit such an episode on the website. Access to its novel as catalog.novel.update_draft. Send expectedRevision, the editorRevision of catalog.episode.get or the revision of the last write: CONFLICT REVISION_CONFLICT means the episode changed since it was read - read it again. A new number must be a single number, never a range such as '436 - 508' (INVALID), and free in the novel: CONFLICT EPISODE_NUMBER_CONFLICT. idempotencyKey as in catalog.novel.create_draft.",
  },
  "catalog.episode.batch_create_drafts": {
    requiredScope: "episode:write",
    effect: "MUTATION",
    description:
      "Create several draft episodes of ONE catalog novel in a single write - all of them or none. episodes holds 1 to 20 items with the fields of catalog.episode.create_draft (no novelId), at most 1,000,000 code units of text in total. Every number must be a single number - never a range such as '436 - 508' (INVALID, and the whole batch is not written) - and free in the novel, also against the other items of the same batch: CONFLICT EPISODE_NUMBER_CONFLICT and the whole batch is not written. Access to the novel as catalog.novel.update_draft. One idempotencyKey covers the whole batch. The answer lists the episodes in the order given, each with its revision.",
  },

  // ---- IPE-PLUGIN-002D Workspace Binding & Catalog Integration ----
  // One binding is one row of (Workspace, novel): what makes a catalog novel
  // part of a Workspace's editorial scope. A write needs two proofs on locked
  // rows - the caller is the Workspace's owner or an editor (the website's
  // rule for binding), and the novel is in the caller's catalog scope (the
  // 002B rule) - so a novel is only ever moved by its own author or by an
  // administrator. A pair is bound at most once; nothing here publishes,
  // edits or deletes.
  "workspace.binding.get": {
    requiredScope: "novel:read",
    effect: "READ_ONLY",
    description:
      "Read the binding of ONE catalog novel in ONE Workspace you can see - whether the novel is part of that Workspace's editorial scope. status: 'active' (bound), 'unlinked' or 'paused' (a binding exists but is closed), or 'none' (never bound). For any status but none the answer carries the binding row (workspaceNovelId, the id the novel's editorial knowledge hangs on) and its version. The novel itself - title, slug, publicationStatus and storyStatus, summarized as novel.get summarizes it - comes with an ACTIVE binding only. For 'unlinked' and 'paused' novel is null: a closed binding is no longer the Workspace's to show, so no title, slug or current status of that novel is disclosed here; a novel that is in your catalog scope is described by catalog.novel.get. A Workspace you cannot see is NOT_FOUND. An actively bound novel is also listed by novel.list; this tool is how you tell a novel that was unlinked from one that was never bound.",
  },
  "workspace.binding.bind": {
    requiredScope: "workspace:write",
    effect: "MUTATION",
    description:
      "Bind ONE catalog novel to ONE Workspace, so the editorial tools can work on it there (story_standards, novel_memory, story_data, issue, review_checkpoint; novel.list lists it from then on). Both must be yours to decide: you must be the Workspace's owner or one of its editors, and the novel must be in your catalog scope - an administrator may bind any novel, an author only the novels they own. That is what keeps a binding from crossing accounts: nobody can move a novel that is not theirs into a Workspace. A novel created through catalog.novel.create_draft is bound like any other. A pair is bound at most once: calling this for an actively bound pair writes nothing and answers created false; after an unbind it opens the same binding again. A Workspace you cannot see, or a novel that is not yours or does not exist, is NOT_FOUND; a reviewer or viewer of the Workspace is denied. Nothing is published and the novel is not changed - binding is not publishing: readers see a novel only after it is published on the website. idempotencyKey: a retry with the same key and the same arguments returns the first answer instead of writing again; the same key with different arguments is CONFLICT IDEMPOTENCY_CONFLICT.",
  },
  "workspace.binding.unbind": {
    requiredScope: "workspace:write",
    effect: "MUTATION",
    description:
      "Unbind ONE catalog novel from ONE Workspace: the binding's status becomes 'unlinked' and the editorial tools no longer reach that novel in that Workspace (novel.list, novel_memory, story data, issues and checkpoints answer NOT_FOUND for it there, and workspace.binding.get no longer describes the novel - its answer is the binding's metadata with novel null). Nothing is deleted - the novel, its episodes and every row that hangs on the binding stay, and workspace.binding.bind opens the link again. Same access as workspace.binding.bind: a Workspace you cannot see, or a novel that is not yours or does not exist, is NOT_FOUND; a reviewer or viewer of the Workspace is denied. CONFLICT BINDING_NOT_ACTIVE: the pair is not actively bound (never bound, paused, or already unlinked) - there is nothing to unbind. idempotencyKey: a retry with the same key and the same arguments returns the first answer instead of writing again; the same key with different arguments is CONFLICT IDEMPOTENCY_CONFLICT.",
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
  // IPE-PLUGIN-002C: the two write scopes. Only drafts - nothing here
  // publishes, unpublishes or deletes.
  "catalog:write": {
    label: "นิยายฉบับร่าง",
    detail: "สร้างนิยายใหม่ที่ยังไม่เผยแพร่ และแก้ไขชื่อ คำโปรย์ หรือสถานะเรื่องของนิยายที่ยังไม่เผยแพร่ ตามสิทธิ์ของบัญชีคุณ (ผู้ดูแลระบบทุกนิยาย นักเขียนเฉพาะนิยายของตนเอง) ไม่สามารถเผยแพร่หรือเลิกเผยแพร่ได้",
  },
  "episode:write": {
    label: "ตอนฉบับร่าง",
    detail: "สร้างตอนใหม่ และแก้ไขตอนที่ยังไม่เคยเผยแพร่ ทั้งเลขตอน ชื่อ คำโปรย์ เนื้อหา และราคา ในนิยายที่คุณมีสิทธิ์แก้ไข ไม่สามารถแก้ไขตอนที่เคยเผยแพร่แล้ว และไม่สามารถเผยแพร่หรือเลิกเผยแพร่ได้",
  },
  // IPE-PLUGIN-002D: the binding write scope. It changes which novels a
  // Workspace's editorial tools can reach - never a novel, never a publication.
  "workspace:write": {
    label: "การเชื่อมโยงนิยายกับ Workspace",
    detail: "เชื่อมหรือเลิกเชื่อมนิยายจากแค็ตตาล็อกเข้ากับ Workspace ที่คุณเป็นเจ้าของหรือบรรณาธิการ เพื่อให้เครื่องมือบรรณาธิการทำงานกับนิยายนั้นได้ (นักเขียนเชื่อมได้เฉพาะนิยายของตนเอง) ไม่เปิดหรือปิดการเผยแพร่ และไม่แก้ไขนิยาย",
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
  "catalog.novel.create_draft",
  "catalog.novel.update_draft",
  "catalog.episode.create_draft",
  "catalog.episode.update_draft",
  "catalog.episode.batch_create_drafts",
  "workspace.binding.get",
  "workspace.binding.bind",
  "workspace.binding.unbind",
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

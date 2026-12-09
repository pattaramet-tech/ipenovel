# IPE-PLUGIN-001E — AI Editorial Intelligence (chapter read, story context, issue log, continuity scan)

Status: **READY FOR REVIEW / QUALIFICATION**
Baseline: `main` @ `733e900` (IPE-PLUGIN-001B/001C/001D merged). PR #178
(migration `0082_author_financial_adjustments`) merged while this was in
progress, so the branch sits on top of it and its migration is 0083.
Branch: `feat/ipe-plugin-editorial-intelligence`.
No Production change, no deploy, no merge, no real novel data modified.

## What this milestone adds

Thirteen tools on top of the existing thirteen, so a review agent can read a
novel one chapter at a time, keep what it has established about the story,
record what it found, and resume a long review in a later session:

| Tool | Scope | Effect | Args (strict) |
| --- | --- | --- | --- |
| `chapter.read` | `chapter:read` | READ_ONLY | `workspaceId, chapterId, cursor?, limit? (1-200), maxChars? (1000-40000)` |
| `continuity.scan` | `chapter:read` | READ_ONLY | `workspaceId`, exactly one of `novelId` / `packId` |
| `story_standards.get` | `story:read` | READ_ONLY | `workspaceId, novelId` |
| `story_standards.set` | `story:write` | MUTATION | `workspaceId, novelId, document, expectedVersion?` |
| `novel_memory.get` | `story:read` | READ_ONLY | `workspaceId, novelId` |
| `novel_memory.set` | `story:write` | MUTATION | `workspaceId, novelId, upsert?, removeKeys?, expectedVersion?` |
| `story_data.list` | `story:read` | READ_ONLY | `workspaceId, novelId, kind?, status?, cursor?, limit?` |
| `story_data.upsert` | `story:write` | MUTATION | `workspaceId, novelId, entry` |
| `issue.list` | `review:read` | READ_ONLY | `workspaceId, novelId, status?, packId?, cursor?, limit?` |
| `issue.log` | `review:write` | MUTATION | `workspaceId, novelId, issue, idempotencyKey` |
| `issue.update` | `review:write` | MUTATION | `workspaceId, novelId, issueId, expectedVersion, status? / note?` |
| `review_checkpoint.get` | `review:read` | READ_ONLY | `workspaceId, novelId, checkpointKey?` |
| `review_checkpoint.set` | `review:write` | MUTATION | `workspaceId, novelId, cursor, notes?, checkpointKey?, expectedVersion?` |

Four new scopes: `story:read`, `story:write`, `review:read`, `review:write`.

## Rules the tools follow

- **Tenant boundary first** (the 001C definition): a foreign, paused, unlinked
  or unknown workspace / novel / pack / chapter is the same in-band
  `NOT_FOUND` for everyone, platform admins included. Every novel-addressed
  call proves `workspace visible AND novel actively bound` before any service
  runs; the story and review rows are keyed by the binding
  (`workspaceNovels.id`), so isolation rides on the binding itself.
- **Actor**: `actorUserId` is always the token's user. A read runs as
  `plugin_read` (owner / editor / reviewer / viewer), a write as `plugin_edit`
  (owner / editor). A member below the policy is denied (`EDIT_FORBIDDEN`), a
  non-member is `NOT_FOUND` - never an existence oracle.
- **One definition of the wire shape**: the strict argument schemas are the
  same zod schemas the Workspace services validate with, and the JSON Schema
  advertised in `tools/list` is derived from them. The thirteen 001B-001D
  tools keep their hand-written schemas byte for byte.
- **Optimistic concurrency** on every write: `expectedVersion` omitted/null
  means "must not exist yet", a number means "must be at exactly that version".
  A stale value answers the in-band `CONFLICT` with the service code.
- **Idempotency**: `issue.log` replays the same issue for the same
  `idempotencyKey` + payload + actor and answers `ISSUE_CONFLICT` for the same
  key with another payload; an optional `dedupeKey` stops a re-run of the same
  review from logging the same open problem twice (a `fixed` issue can be
  raised again).
- **Draft conflict**: a `chapter.read` cursor is bound to the draft it was
  issued for. After a `draft.edit` the chapter ids are re-minted; the old
  cursor on the new chapter id is `DRAFT_CONFLICT`, never mixed into the new
  version.
- **Manuscript untouched**: the six writes only ever touch the four 001E
  tables. `draft.edit` stays the only tool that changes manuscript text, and
  `continuity.scan` persists nothing (no checker run, no card movement).

## Continuity scan

- `packId`: the pack's latest draft goes through the existing text engines
  (`evaluateEditorialStructuralAnomalies` + the full checker's
  `headingAndSequenceFindings`, the same logic `checker.run` persists), merged
  with the metadata analysis, plus the end/start of each adjacent chapter pair.
- `novelId`: a text-free pass over the latest drafts of every pack - numbering,
  pack ranges that overlap or leave a gap, chapters whose text is exactly
  identical, empty or unusually short chapters.
- Finding kinds: `duplicate_chapter_number`, `missing_chapter`,
  `out_of_order_chapter` (บทสลับ), `unnumbered_chapter`,
  `range_shaped_chapter`, `malformed_chapter_heading`, `duplicate_content`,
  `near_duplicate_content`, `short_chapter`, `empty_tab`, `end_only_tab`,
  `heading_only_tab`, `source_note_only`, `tab_count_mismatch`,
  `pack_range_overlap`, `pack_range_gap`, `pack_range_unparsed`.
- `findingKey` is a digest of the kind and the STABLE identities involved
  (source tab ids, pack ids, or the missing numbers), so it survives a draft
  edit and can be used as an issue `dedupeKey`.
- Chapter numbers and pack ranges are classified with the repo's own identity
  primitives (`classifyEditorialChapterNumber`, `parseEditorialEpisodeRange`).

## Data model (migration `0083_plugin_editorial_intelligence`)

Purely additive, four tables, every one keyed by `workspaceNovels.id` with
`ON DELETE CASCADE`:

- `workspaceNovelStoryDocuments` - Story Standards and Novel Memory; one row
  per binding and kind (`wnsd_novel_kind_unique`).
- `workspaceNovelStoryEntries` - characters, locations, power levels, timeline
  events; one row per binding, kind and key (`wnse_novel_kind_key_unique`).
- `workspaceEditorialReviewIssues` - the Editorial Issue Log; one row per
  binding and idempotency key (`weri_novel_idempotency_unique`).
- `workspaceEditorialReviewCheckpoints` - review Checkpoints; one row per
  binding and checkpoint key (`werc_novel_key_unique`).

No existing table, column, constraint or row is changed. The actor columns are
classified in both account lifecycle registries and mirrored in the admin
delete assessment.

## Files

- `drizzle/0083_plugin_editorial_intelligence.sql`, `drizzle/meta/_journal.json`,
  `drizzle/schema.ts`, `scripts/migrate.mjs` - the four tables.
- `server/workspace/storyContext.domain.ts` / `.service.ts` - Story Standards,
  Novel Memory, story data.
- `server/workspace/editorialReview.domain.ts` / `.service.ts` - the Editorial
  Issue Log and review Checkpoints.
- `server/workspace/continuityScan.domain.ts` / `.service.ts` - the continuity
  scan (the only change to existing Workspace code: `headingAndSequenceFindings`
  is exported).
- `server/workspace/novelBindingAccess.service.ts` - the binding proof + the
  per-novel write lock shared by the two services above.
- `server/plugin/controlPlane.ts` - 4 scopes, 13 capabilities, allowlist (26).
- `server/plugin/mcp/intelligence.ts` - argument schemas, derived JSON Schema,
  chapter page cursor + assembly.
- `server/plugin/mcp/intelligenceHandlers.ts` - pure handlers.
- `server/plugin/mcp/protocol.ts`, `handlers.ts`, `server/plugin/store.ts`,
  `server/plugin/oauth/routes.ts` - dispatch, error mapping, the chapter page
  query, wiring.
- `scripts/plugin-register-oauth-client.mjs` - the four new scopes.
- `server/services/accountRecoveryDataClassification.ts`,
  `server/services/adminUserDeletionClassification.ts`, `server/db.ts` - the
  actor columns.
- Tests: `server/plugin/mcp/intelligence.test.ts`,
  `server/plugin/mcp/intelligenceHandlers.test.ts`,
  `server/plugin/intelligenceTools.integration.test.ts`,
  `server/workspace/storyContext.domain.test.ts`,
  `server/workspace/editorialReview.domain.test.ts`,
  `server/workspace/continuityScan.domain.test.ts`,
  `server/workspace/editorialIntelligence.static.test.ts`.

## Verification

| Check | Result |
| --- | --- |
| `pnpm check` (TypeScript) | clean |
| Plugin unit (`server/plugin`) | 11 files, 141 tests - pass |
| Workspace domain + static (new) | 4 files, 84 tests - pass |
| Plugin integration (`server/plugin`) | 4 files, 118 tests (80 existing + 38 new) - pass on MySQL 8.4.11, MariaDB 11.4.14 and MySQL 8.0.46 |
| Migration chain from an empty schema | 84 migrations, 154 tables incl. the four 0083 tables - MySQL 8.4.11, MariaDB 11.4.14, MySQL 8.0.46 |
| Editorial Workspace + Writer Studio integration | 36 files, 110 tests - pass |
| Full suite (`pnpm test:gate`) | no failure outside `docs/test-baseline-snapshot.json` |

The integration suite goes through the real OAuth flow (authorize → consent →
token) and the real HTTP transport, with fixtures built by the real Workspace
services so the drafts carry real paragraph keys, fingerprints and chapter
numbers. It covers: tenant isolation (foreign workspace, admin non-member,
unknown id, paused binding - all the same `NOT_FOUND`), scope isolation
(read-only grant, identity-only grant, chapter-only grant, a client that is
not allowed a write scope), the role policy (owner and editor write,
reviewer and viewer are denied), draft conflict on a page cursor, optimistic
concurrency and idempotency on every write (concurrent calls included), the
membership removal and downgrade, and that the audit rows never carry story
text.

## Notes for review

- **Migration numbering**: 0083 follows `0082_author_financial_adjustments`
  (PR #178, `when` 1795000011000); this one is `when` 1795000012000, so the
  journal stays contiguous and monotonic on `main` @ `733e900`. If another
  migration lands on `main` before this merges, renumber this one after it -
  the journal is order-sensitive by `when`, and a gap in `idx` fails
  `server/migration-0030-repair-static.test.ts`.
- **Existing OAuth clients** must be granted the four new scopes and their
  users must consent again; a client without `story:write` / `review:write`
  can never obtain them (the consent step refuses with `invalid_scope`).
- **Novel scope is text-free**: chapters that merely share most of their text
  (same body, different heading) are only reported by a `packId` scan.
- **Chapter ids are per draft version**: after a `draft.edit` an agent must
  list the chapters again before it reads or anchors an issue.
- **Consent page copy** still says the permissions are read-only, although
  write scopes exist since 001D - a pre-existing inaccuracy, not changed here.
- **Admin delete assessment, pre-existing gap (not changed here)**: comparing
  `ADMIN_USER_DELETION_CLASSIFICATION` with `ADMIN_USER_DELETE_CHECKS` by
  (table, reference), ten blocking groups on `main` have no check entry -
  `novels.authorUserId`, the five plugin OAuth / grant tables,
  `pluginAuditLogs.actorUserId`, `workspaceMasterIntakeRows.lastSyncedByUserId`,
  `workspaceEditorialStructuralConfirmations.actorUserId` and
  `workspacePublishRuns.requestedByUserId`. None of them is a 001E table; the
  six 001E actor columns are covered.

## Non-goals (unchanged)

No stage, publish, write-back, bulk cleanup, undo, finding disposition or
structural confirmation surface; no edits to Writer Studio; no change to how
`episodes.content` is written.

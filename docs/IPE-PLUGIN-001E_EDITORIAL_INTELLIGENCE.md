# IPE-PLUGIN-001E — AI Editorial Intelligence (chapter read, story context, issue log, continuity scan)

Status: **R1 — FINAL QUALIFICATION, Draft PR to `main` — not to be merged
in this round**
Baseline: `main` @ `733e900` (IPE-PLUGIN-001B/001C/001D merged). PR #178
(migration `0082_author_financial_adjustments`) merged while this was in
progress, so the branch sits on top of it and its migration is 0083.
Branch: `feat/ipe-plugin-editorial-intelligence`.
No Production change, no deploy, no merge, no real novel data modified, no
payout opened, no secret changed.

## What this milestone adds

Thirteen tools on top of the existing thirteen, so a review agent can read a
novel one chapter at a time, keep what it has established about the story,
record what it found, and resume a long review in a later session:

| Tool | Scope | Effect | Args (strict) |
| --- | --- | --- | --- |
| `chapter.read` | `chapter:read` | READ_ONLY | `workspaceId, chapterId, cursor?, limit? (1-200), maxChars? (1000-40000)` |
| `continuity.scan` | `chapter:read` | READ_ONLY | `workspaceId`, exactly one of `novelId` / `packId`, `cursor?` (pack only) |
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
- **Draft conflict**: a `chapter.read` cursor and a `continuity.scan` cursor
  are each bound to the draft they were issued for. After a `draft.edit` the
  chapter ids are re-minted; the old cursor on the new chapter id is
  `DRAFT_CONFLICT`, a scan cursor of the previous draft is `WINDOW_CONFLICT`,
  never mixed into the new version. A scan cursor for a further page of an
  answer's findings is bound to that list of findings as well.
- **Manuscript untouched**: the six writes only ever touch the four 001E
  tables. `draft.edit` stays the only tool that changes manuscript text, and
  `continuity.scan` persists nothing (no checker run, no card movement).
- **Consent says what the scopes really are** (R1): the OAuth consent page
  lists what the application may read and, under a heading of its own, what it
  may change. The split is not typed into the page - a scope counts as
  changing data exactly when a `MUTATION` capability sits behind it in the
  capability registry (`pluginScopeChangesData`) - and the "read-only"
  sentence is shown only while every requested scope is read-only.

## Continuity scan

- `packId`: the pack's latest draft goes through the existing text engines
  (`evaluateEditorialStructuralAnomalies` + the full checker's
  `headingAndSequenceFindings`, the same logic `checker.run` persists), merged
  with the metadata analysis, plus the end/start of adjacent chapter pairs.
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
- Bounded on hostile input (R1): a long run of missing chapter numbers becomes
  ONE range finding instead of one per number (a pack numbered up to
  999,999,999 answers in tens of milliseconds); an answer holds one page of at
  most 100 findings (every error before any warning before any info), 100
  packs and 100 chapters, and `summary` always counts the whole scan. A pack
  scan with more findings than one page continues with its cursor (below).

### Engine limit: windows, cursor and coverage (R1)

Comparing chapter tabs for near-identical text looks at every PAIR of them, so
its work grows with the square of the tab count - and it runs synchronously
on the event loop (measured on the round-1 code: 300 tabs → 28.7 s in one
call). It is bounded now, without ever losing a finding in silence:

- **One call** compares the whole pack while `continuityEnginePairChars`
  stays within `CONTINUITY_ENGINE_MAX_PAIR_CHARS` (a 50-chapter pack of
  10,000-character chapters). `coverage.status` is then `complete`.
- **Windows**: a bigger pack is compared one window per call. A window
  compares a run of chapters with the chapters after them (a very long
  chapter gets windows of its own). `continuityWindows` cuts the chain so
  that every window stays within the budget and **the windows together
  compare every pair of chapter tabs exactly once** - nothing is left out and
  nothing is compared twice.
- **Cursor**: the first call already runs the first window and answers
  `coverage.status: "partial"` with `coverage.scope` (`index`, `count`, the
  `chapters` compared, `comparedWith`) and `coverage.nextCursor`. The agent
  passes the cursor back until `nextCursor` is null; the last answer's
  `coverage.checks` says that the chain is now complete. The cursor is opaque
  and binds the window to the draft it was cut for: after a `draft.edit` the
  next call is the in-band `CONFLICT WINDOW_CONFLICT` (scan again without a
  cursor). A cursor of another pack is the same conflict; one this server did
  not issue, or one naming a window that does not exist, is `INVALID_PARAMS`.
- **Coverage says what ran**: `coverage.checks` lists the five checks of a
  pack scan with `ran` / `partial` / `skipped` / `not_in_scope` and the reason.
  Every check but the near-identical comparison runs over the whole pack in
  every scan, and identical text is compared for every pair of the pack in
  the first answer.
- **Nothing hidden by the cap**: when a pack has more errors than the answer
  holds, the first answer keeps its window's findings ahead of the pack's own
  (`limitContinuityFindings` lead set). An answer that follows a cursor
  carries only what its window adds, so a long chain does not repeat the
  pack's errors in every answer.
- **Every finding is reachable** (self-found in qualification): an answer
  with more than 100 findings is a page - `findingsFrom` says where it starts
  (0, 100, 200 ...) and `findingsTruncated` that it goes on. The next cursor
  brings the rest of that answer's findings first, then the next window, so
  following the chain lists every finding of the pack exactly once. The same
  holds for a pack that fits one call. A further page repeats no reading aid.
- **A cursor is only a request**: the scan stores nothing and runs again for
  every call, so a cursor may be replayed (a connection that drops), sent
  twice in flight, or used long after - each time with the same answer. A
  page cursor carries a tag of the findings list it was cut from, and a page
  is served only for that list: another tag, or none, is the same in-band
  `CONFLICT WINDOW_CONFLICT`.
- **Reading aid**: the first 20 transitions between the chapters a window
  compared (and the chapter after them), 200 characters each side.

The engine itself only gained an option (`nearIdenticalPivots`: compare
near-identical text for pairs that start at one of these tabs) beside R1's
`duplicateContent: "exact"`. Without either option it behaves exactly as
before, so `checker.run` and the Editorial Workspace are untouched.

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
  scan: findings, caps, windows and coverage.
- `server/workspace/editorialStructuralAnomaly.domain.ts` - the two optional
  engine inputs of R1 (`duplicateContent`, `nearIdenticalPivots`); the full
  checker's `headingAndSequenceFindings` is exported.
- `server/workspace/novelBindingAccess.service.ts` - the binding proof + the
  per-novel write lock shared by the two services above.
- `server/plugin/controlPlane.ts` - 4 scopes, 13 capabilities, allowlist (26),
  the consent copy per scope.
- `server/plugin/mcp/intelligence.ts` - argument schemas, derived JSON Schema,
  chapter page cursor + assembly, scan cursor.
- `server/plugin/mcp/intelligenceHandlers.ts` - pure handlers.
- `server/plugin/mcp/protocol.ts`, `handlers.ts`, `server/plugin/store.ts`,
  `server/plugin/oauth/routes.ts` - dispatch, error mapping, the chapter page
  query, wiring, the consent page.
- `scripts/plugin-register-oauth-client.mjs` - the four new scopes.
- `server/services/accountRecoveryDataClassification.ts`,
  `server/services/adminUserDeletionClassification.ts`, `server/db.ts` - the
  actor columns.
- `.github/workflows/m29-3-7-chapter-editor-release-gate.yml` - R1: the plugin
  unit and integration suites run in the MySQL 8.0 job and the MariaDB 11.4
  job (no step ran `server/plugin` before).
- Tests: `server/plugin/mcp/intelligence.test.ts`,
  `server/plugin/mcp/intelligenceHandlers.test.ts`,
  `server/plugin/intelligenceTools.integration.test.ts`,
  `server/plugin/continuityScanEngineLimit.integration.test.ts` (R1),
  `server/workspace/storyContext.domain.test.ts`,
  `server/workspace/editorialReview.domain.test.ts`,
  `server/workspace/continuityScan.domain.test.ts`,
  `server/workspace/editorialStructuralAnomaly.domain.test.ts`,
  `server/workspace/editorialIntelligence.static.test.ts`.

## Verification (R1, on the final candidate)

Local runs on disposable containers (MySQL 8.0.46, MariaDB 11.4.14, MySQL
8.4.11) mirroring the CI job's steps, plus the gate on the final code:

| Check | Result |
| --- | --- |
| TypeScript (`pnpm check`) | PASS |
| Type-check of the changed test files (a temporary tsconfig - `pnpm check` skips tests) | PASS |
| E2E type-check (`pnpm test:e2e:typecheck`) | PASS |
| Production build (`pnpm build`) | PASS, with the job-level `VITE_PAYMENT_QR_IMAGE_URL` the CI job sets (the Vite config refuses a production build without it) |
| Release gate (`pnpm test:gate`: the full unit suite against the baseline snapshot) | PASS - 7,500 tests in 602 files, 0 failures beyond the 226 known baseline failures, 0 collection errors |
| Plugin unit (`vitest -c vitest.config.ts server/plugin`) | 11 files, 149 tests PASS |
| Continuity scan + structural engine domain unit, static tests | 2 files, 69 tests PASS; 2 files, 25 tests PASS |
| Plugin integration (`vitest -c vitest.integration.config.ts server/plugin`: real OAuth flow and HTTP transport) | 5 files, 129 tests PASS on MySQL 8.0, MariaDB 11.4 and MySQL 8.4 |
| Migration 0083 (`pnpm test:db:prepare`) | PASS on all three engines |
| Full Workspace integration | MySQL 8.0 and 8.4: 35 files, 107 tests PASS. MariaDB 11.4: 102 PASS, 5 FAIL in 4 files - pre-existing and engine-specific (row 10 below; the MariaDB gate job does not run this suite) |
| Author finance + Writer Studio integration | 11 files, 55 tests PASS on all three |
| Package Split integration | 5 files, 140 tests PASS on all three |
| Notification integration | 3 files, 34 tests PASS on all three |
| Sales campaign / finance integration | 4 files, 34 tests and 9 files, 127 tests PASS on all three |
| Artifact contract (MySQL 8.0, as in CI) | 2 files, 14 tests PASS |
| Unit sets: Workspace, auth session, notification, payout, sales, artifact | PASS on all three (the two scan domain files re-run on the final code) |
| `git diff --check`, U+FFFD scan, private-key scan | PASS |
| GitHub Actions on the Draft PR (release gate on MySQL 8.0 and MariaDB 11.4, Sales analytics) | run on this commit; the results are on the PR |

The integration suite goes through the real OAuth flow (authorize → consent →
token) and the real HTTP transport, with fixtures built by the real Workspace
services so the drafts carry real paragraph keys, fingerprints and chapter
numbers. It covers: tenant isolation (foreign workspace, admin non-member,
unknown id, paused binding - all the same `NOT_FOUND`), scope isolation
(read-only grant, identity-only grant, chapter-only grant, a client that is
not allowed a write scope), the role policy (owner and editor write,
reviewer and viewer are denied), draft conflict on a page cursor, optimistic
concurrency and idempotency on every write (concurrent calls included), the
membership removal and downgrade, that the audit rows never carry story text,
and - R1 - the consent page as the real authorize endpoint renders it for a
read-only, a mixed and a write-only request.

`continuityScanEngineLimit.integration.test.ts` pins the engine limit against
the real services, with the budget lowered through a server-side input: a
pack that fits one call equals the unbounded engine; above the budget the
chain compares all 55 pairs of an 11-chapter fixture exactly once and reports
exactly the near-identical pairs one call does (including one three chapters
apart); a window of another draft is `WINDOW_CONFLICT`, an unknown window
`WINDOW_INVALID`; a window's own findings survive a flood of 100+ errors and
the rest of that flood is reachable page by page (120 findings: pages of 100
and 20, then the next window) - also for a pack that fits one call; a cursor
that is replayed, sent twice in flight, or used after the chain ended gives
the same answer; and a page is served only with the tag of the list it was
cut from.

## R1 — final review and qualification

### Findings of the review and what was done

| # | Finding on the round-1 candidate `7af6f9e` | Fix |
| --- | --- | --- |
| 1 | `analyzeChapterContinuity` walked missing chapter numbers one by one; a pack range up to 999,999,999 was an unbounded loop | Missing numbers are kept as ranges (`subtractRanges`, `missingRuns`): one finding per number up to 50 in a row, then ONE range finding |
| 2 | A scan answer had no upper bound (findings, packs, chapters, boundaries) | 100 findings (by severity), 100 packs, 100 chapters, 20 boundaries × 200 characters; `*Truncated` flags and `summary` counts over the whole scan |
| 3 | For every pack of a novel the unparsed-range check scanned all ranged packs (`Array.some`) - quadratic in the pack count | a `Set` of the ranged pack ids |
| 4 | The near-identical comparison ran unbounded on the event loop: 300 chapter tabs → 28.7 s in one call | the window chain, cursor and coverage described above |
| 5 | The OAuth consent page said the permissions were read-only although write scopes exist | the page lists read and change permissions as the requested scopes really are; the split is derived from the capability registry (unit tests fail on drift) |
| 6 | Tool descriptions did not tell an agent that chapter ids are re-minted by every `draft.edit`, nor how to recover from `DRAFT_CONFLICT` | descriptions of the nine tools involved rewritten; a unit test pins the contract |
| 7 | No CI step ran `server/plugin` | both gate jobs run the plugin unit and integration suites |
| 8 | Self-found while testing the first window design: it would have skipped the first window's chapters, and near-identical chapters in two different windows were never compared | replaced by the chain that compares every pair exactly once; the regression is pinned by the service-level test |
| 9 | Self-found in qualification: a first answer (or a window) with more than 100 findings listed 100 and only counted the rest, so those findings could not be reached | an answer is a page (`findingsFrom`, `findingsTruncated`); the next cursor brings the rest of the answer's findings before the next window, for a pack in windows and for one that fits a call; the last page is no longer flagged as going on; a page is served only for the list its cursor was cut from |
| 10 | Three-engine qualification, not a 001E defect: five tests of the Full Workspace integration suite assert MySQL 8 system tables - four read `performance_schema.data_lock_waits`, one expects `NO ACTION` where MariaDB 11.4 reports `RESTRICT` - and fail on MariaDB | not changed here: the four files are identical to `main`, the MariaDB gate job does not run this suite, and all five pass on MySQL 8.0 and 8.4. Proposed for a follow-up ticket: make those tests engine-aware |

### Performance, before and after

Synthetic novel (14 packs, 853 chapters, 42,804 paragraphs) on a disposable
MySQL 8.0 container on the developer machine, through the real MCP endpoint.
The machine is shared with other workloads, so runs differ by 15-20 % (the
same seeding took 19.7-24.3 s); each row compares like with like.

| Scenario | Before the engine limit | Windows, before the findings pages | R1 final: windows + findings pages |
| --- | --- | --- | --- |
| `chapter.read`, typical chapter (62 paragraphs, 8,468 characters) | 16-17 ms per page | 16-28 ms per page | 17 ms first page, 29 ms median repeated |
| `chapter.read`, 417k-character chapter | 76 pages in 2.0 s; smallest budget 417 pages in 10.7 s | 76 pages in 2.2-2.3 s; 417 pages in 12.3-12.4 s | 76 pages in 2.3 s; 417 pages in 12.3 s |
| scan, pack of 50 chapters × 8.5k characters (one call) | 1.7 s, 245 KB | 1.73-1.77 s, 195 KB | 1.73-1.76 s, 196 KB |
| scan, 50 chapter tabs incl. one 417k-character chapter (1,176 findings) | 3.2 s in ONE call, 100 findings listed | 2 calls (2.3-2.4 s, 1.6-1.8 s); 200 of 1,176 findings reachable | 13 calls of 1.6-2.8 s, 28.3 s in all; at most 197 KB per answer, 2.0 MB in all; all 1,176 findings, each once |
| scan, 300 chapter tabs × 3.7k characters (953 findings) | 28.7 s in ONE call, 265 KB, 100 findings listed | 16 calls of 1.9-4.0 s, 44-53 s in all, at most 196 KB per answer; 149 of 953 findings reachable | 25 calls of 1.8-3.5 s, 70.6 s in all; at most 177 KB per answer, 1.8 MB in all; all 953 findings, each once |
| scan, novel scope (853 chapters) | 42-59 ms, 122 KB | 60-64 ms, 124 KB | 66-71 ms, 124 KB |
| scan, hostile numbers (chapter 999,999,999) | 26-31 ms | 37-48 ms | 38-39 ms |
| `issue.list` / `story_data.list` | 16-31 ms | 15-35 ms | 14-36 ms |

What changed and what did not: an ordinary pack (one call) is the same work
as before, and so is each call for a pack in windows - the time per call and
the size per answer are those of the middle column. What grew is the number
of calls for a pack with many findings, because findings pages did not
exist before: one more call per 100 findings, each of them one more scan
(the service stores nothing). A chain now reaches every finding where the
middle column reached the first 100 of an answer; in all it costs about
2-2.5 × the single unbounded call of the first column, spread over calls of
at most 3.5 s against one call that held the event loop for 28.7 s. The
cumulative response size grows linearly with what the agent receives, about
1.7 KB per finding, with the whole pack's findings and the reading aid in
the first answer only. The synthetic text is built from ten sentences, so
nearly every pair of its chapters counts as near-identical: 1,176 findings
for 50 tabs is the worst case for the page count, not a typical pack.
`chapter.read`, the lists and the novel scan were not changed in R1 after
their own R1 measurement; their deltas track the machine's load, not the
code.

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
- **Remaining limits of the engine limit**:
  - the budget is a constant (`50 × 50 × 10,000` pair-characters, about two
    seconds on a small runner); a pack above it needs one call per window -
    3 for 80 chapters of 11,000 characters, 16 for 300 chapters of 3,700;
  - every call runs its scan again (nothing is stored): an answer with
    thousands of findings costs one scan per page of 100;
  - a novel scan has no cursor: it lists 100 findings and counts the rest in
    `summary`. Scanning by `packId` reaches every finding inside a pack, but
    cross-pack findings (range gaps and overlaps between packs, identical
    text across packs) beyond the first 100 are announced in `summary.counts`
    and cannot be fetched. Paging the novel scope the same way is a candidate
    for R2;
  - the near-identical comparison itself is still the existing engine's
    (it rebuilds the shingle sets of both tabs for every pair). Computing them
    once per tab would cut the quadratic part several-fold for `checker.run`
    and this scan alike; it is an engine optimization, proposed for R2 rather
    than mixed into this review.
- **Consent page, pre-existing**: it tells the account owner the permissions
  can be revoked at any time, but the client has no page to revoke an
  application - only the RFC 7009 revocation endpoint exists. Not changed
  here.
- **`novel_memory.get` returns the whole memory** (at most 200 entries of
  20,000 characters); the tool description advises concise entries. A paged
  read is a candidate for R2.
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

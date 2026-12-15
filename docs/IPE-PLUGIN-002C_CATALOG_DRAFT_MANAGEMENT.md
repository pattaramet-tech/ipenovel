# IPE-PLUGIN-002C — Catalog Draft Management (qualification)

Status: **LOCAL CANDIDATE — not pushed, no Draft PR, for review by the
technical lead.**

> **R1 supersedes parts of this document.** It describes the first candidate
> (`dcd371fb4200d062a0d9d4a833c77969c32bb398`).
> [IPE-PLUGIN-002C-R1_CONTRACT_AND_FINANCIAL_SAFETY.md](IPE-PLUGIN-002C-R1_CONTRACT_AND_FINANCIAL_SAFETY.md)
> is current wherever the two differ: the tool names are now the Approved
> Specification's five and both novel writes take `categoryIds` and
> `authorName`; `catalog.episode.update_draft` runs a Transactional Mutation
> Guard; the backfill of migration 0084 keeps `updatedAt` and fails closed on
> the legacy publication history; a refused write is audited; the ledger has
> its check in the hard-delete registry. The paragraphs this touches carry an
> **R1** note.
>
> **R2 closes three gaps of R1.**
> [IPE-PLUGIN-002C-R2_FINAL_DRAFT_SAFETY.md](IPE-PLUGIN-002C-R2_FINAL_DRAFT_SAFETY.md)
> is current wherever documents differ: the guard also refuses an episode a
> Writer Studio publish run names (it has no editorial stage in a legacy
> run); a row is a proven draft only when tracked since birth
> (`episodes.draftProvenance`), so every episode that exists when this ships
> is read-only for `catalog.episode.update_draft`; and the number written to
> an episode is never a legacy package range. The tool contract is unchanged.
Base: `main` @ `a4b9015ec5e15ebdb3e66fa6f55eb58b414a8beb`.
Branch: `feat/ipe-plugin-catalog-draft`, worktree
`C:\ai-workspace\ipenovel-plugin-catalog-draft`.
Everything in this document was measured on disposable local databases with
synthetic rows (MySQL 8.0, MariaDB 11.4, MySQL 8.4). No Production change, no
deploy, no merge, no real novel data modified, no buyer entitlement changed,
no payout opened, no secret changed.

> **Read this first.** The approved specification and acceptance criteria of
> 002C were not available to the developer of this candidate. The six
> pre-implementation checks the ticket names were carried out in full; the
> tool contract around them (names, fields, limits) is the developer's
> reading and is listed under [Decisions](#decisions-taken-where-the-ticket-left-room)
> so the lead can redirect it before anything is pushed. Changing a name, a
> field or a limit touches one schema file and one registry file.

## What this ticket adds

Five MUTATION tools over the WEBSITE catalog - the same novels and episodes
002B reads. They only ever create or change **drafts**: nothing here
publishes, unpublishes or deletes.

| Tool | Scope | Args (strict) |
| --- | --- | --- |
| `catalog.novel.create_draft` | `catalog:write` | `title` (≤ 500), `description?` (≤ 5,000), `storyStatus?`, `categoryIds?` (≤ 8, **R1**), `authorName?` (administrators only, **R1**), `idempotencyKey` |
| `catalog.novel.update_draft` | `catalog:write` | `novelId`, `expectedRevision`, `title?`, `description?`, `storyStatus?`, `categoryIds?` (**R1**), `authorName?` (**R1**), `idempotencyKey` |
| `catalog.episode.create_draft` | `episode:write` | `novelId`, `episodeNumber` (≤ 100), `title` (≤ 500), `description?`, `content?` (≤ 100,000 code units), `contentFormat?`, `isFree?`, `price?`, `sortOrder?`, `idempotencyKey` |
| `catalog.episode.update_draft` | `episode:write` | `episodeId`, `expectedRevision`, then any of `episodeNumber`, `title`, `description`, `content`, `contentFormat`, `isFree`, `price`, `sortOrder`, and `idempotencyKey` |
| `catalog.episode.batch_create_drafts` | `episode:write` | `novelId`, `episodes` (1–20 items shaped like `catalog.episode.create_draft` without `novelId`; ≤ 1,000,000 code units of text in total), `idempotencyKey` |

Two new scopes - `catalog:write` and `episode:write` - so the registry is
38 tools and 18 scopes (33 and 16 before). They do not imply each other and
no read scope implies either. No client or grant that existed before gets a
scope by itself; `scripts/plugin-register-oauth-client.mjs` accepts the two
for NEW clients. One additive migration: `0084_plugin_catalog_draft`.

An answer is the identity of the row written and the revision to use next -
`{ novelId, …, revision, replayed }` - never episode text. `catalog.novel.get`
gained one field, `revision`, so a novel has a revision token to hand to
`catalog.novel.update_draft` (an episode's token is the `editorRevision` 002B
already returns). **R1:** a novel's revision covers its categories too, and a
novel's answer carries `authorName` and `categoryIds`.

**How CI runs it.** No new step was needed for the suites: the M29.3 gate's
two plugin steps take the `server/plugin` directory, so both jobs (`verify`
on MySQL 8.0 and `verify-mariadb`) already run the integration suites (three
at first, **R1:** six) and the unit suites. One workflow line changed: the
server-wide tripwire `server/episodeFirstPublishedAt.static.test.ts` lives
outside `server/plugin` (it pins writers across the server), so the plugin unit
step of **both** jobs now lists it (**R1:** together with the mutation guard's
unit and parity tests, `server/services/episodeDraftMutationGuard.test.ts`).

## Tool contract

**Authorization** is the catalog's own rule, decided on locked rows at the
write (never on the role or the ownership a token was issued under): an admin
may write any novel, an author only the novels they own, anyone else is
denied (`CATALOG_FORBIDDEN`), and a novel outside that scope is the same
`NOT_FOUND` as one that does not exist. A plugin draft is always an
unpublished single chapter (`isPublished = false`, `saleMode = 'chapter'`).
A novel created here is born `archived` - readers do not see it until it is
published on the website - under the account's own author name.

**Refusals** reach the model as a code, or one fixed sentence - never a
database message, a row, or stored text:

| Answer | Meaning | What the caller does |
| --- | --- | --- |
| `CONFLICT REVISION_CONFLICT` | the row no longer hashes to `expectedRevision` | read it again |
| `CONFLICT EPISODE_NOT_DRAFT` | the episode is published, or was published at some point | edit it on the website |
| `CONFLICT NOVEL_NOT_DRAFT` | the novel is published | edit it on the website |
| `CONFLICT EPISODE_NUMBER_CONFLICT` | the number is taken in this novel (aliases count: `1` and `001` are one number) | choose another number |
| `CONFLICT IDEMPOTENCY_CONFLICT` | this key was already used with different arguments | use a new key |
| **R1:** `CONFLICT EPISODE_PURCHASED`, `EPISODE_ENTITLED`, `EPISODE_PACKAGE`, `EPISODE_LEGACY_FILE`, `EPISODE_IN_EDITORIAL_FLOW` | the episode is not a plain draft: money, a gift, a package, a legacy file or Writer Studio has touched it | edit it on the website |
| `NOT_FOUND` | no such novel / episode, or not the caller's | re-read the list |
| `INVALID_PARAMS` + sentence | a catalog rule: nothing to change, a free episode with a price, a priced episode without one, a batch over its text bound, an account with no author name | fix the arguments |
| `INSUFFICIENT_SCOPE` (in-band, with the challenge) | the link lacks `catalog:write` / `episode:write` | consent again (R4A) |

**Idempotency.** Every write takes an `idempotencyKey` (8–255 characters out
of letters, digits and `. _ : -`; upper and lower case are one key). A key
names ONE write for one account, one OAuth client and one tool. A retry with
the same key and the same arguments gets the first answer back with
`replayed: true` and writes nothing; the same key with different arguments is
`IDEMPOTENCY_CONFLICT`. A key that was refused was never recorded, so the
corrected call with that key is a first write. A replay is recognized after
authorization and before any state check, so a retried edit that already
applied - and therefore carries a stale revision - is still answered, not
refused. The ledger has no expiry.

## The six checks the ticket asked for

**1. Never edit what has been published, even after it was set back to
draft.** `episodes.firstPublishedAt` (migration 0084) is stamped the first
time an episode is published and is never cleared, so an unpublish - which
only flips `isPublished` - cannot hide that the episode was out. The guard
refuses when `firstPublishedAt`, `publishedAt` or `isPublished` says
"published" (**R1:** that rule is now the row half of the Transactional
Mutation Guard, `server/services/episodeDraftMutationGuard.ts`, which also
refuses an episode that money, a gift, a package, a legacy file, a reader or
Writer Studio has touched). The marker is written at every publish transition:

- centrally in `db.createEpisode` / `db.updateEpisode`, which the admin
  episode routes and both package imports go through;
- at the five places that write the table directly: the admin bulk publish,
  the package-chapter publish, the workspace publish provider, the chapter
  split and the historical pack repair.

`server/episodeFirstPublishedAt.static.test.ts` pins the set of files that
write `episodes` directly, requires each one that can publish to name the
marker, requires the two shared helpers to stamp it, forbids clearing it, and
holds the journal discipline of migration 0084 (last entry, contiguous index,
one guarded portable file). `server/plugin/catalogDraftMarker.integration.test.ts`
proves the behaviour on each engine, including publish → unpublish → still
refused.

Two points a reviewer will ask about:

- **Why not the existing `notificationPublicationMarkers` table?** It also has
  a `firstPublishedAt` column, but it is the notifications module's own
  dedupe key and cannot carry this rule: its producers return before any SQL
  when the notification flags are off, the episode marker is claimed only for
  an episode *created* published under a novel that is published at that
  moment, and the module's own provenance policy says an absent marker is no
  proof that something was never published. A guard that depends on it would
  pass or fail by deployment flags and by which path published the episode.
- **What the backfill covers.** The website's unpublish only flips
  `isPublished`; no production update ever clears `publishedAt`. So every
  episode that the website published and then set back to draft still carries
  a `publishedAt`, and the one `UPDATE` of the migration marks it. The rows
  it cannot see are those published by a path that never stamped `publishedAt`
  and then unpublished before this deploy - no evidence of it survives in the
  row, so they start out as drafts.
  **R1:** the backfill now has a second pass that fails closed on the legacy
  publication history - a purchase, an order, a cart line, an upgrade credit,
  a gift, a package mapping, reading progress, an editorial stage, a package
  or a legacy file - and leaves `updatedAt` where it was. See the R1 document.

**2. One transaction across authorization, revision check and mutation.**
Each write is one transaction opened through the catalog's own helpers
(`server/authz/catalogAccess.ts`), which lock the actor row, then the novel
row, then the episode row and decide access on those rows. Inside it, in a
fixed order: authorization → idempotency replay → draft guard → revision →
mutation, and the ledger row commits in the same transaction as the write or
not at all. Two writers of one novel, and two retries of one request, are
serialized on the same locks.

**3. Durable idempotency for all five write tools.** Table
`pluginCatalogWriteRequests`: UNIQUE (`actorUserId`, `clientId`,
`capability`, `idempotencyKey`), a sha256 of the parsed arguments (the key
itself excluded - the arguments are never stored), and the answer that was
returned. Written by `insertPluginCatalogWriteRequest`
(`server/plugin/store.ts`) under the account-merge classified-mutation guard.

**4. Batch atomicity and concurrent duplicates.** A batch is one transaction:
the first refusal rolls back every insert before it, and numbers are checked
with a locking read so a number repeated inside the batch is caught too. The
raw unique index `unique_novel_episode` stays behind the check as the last
line. Requests that race - the same request eight times, or eight different
requests after one episode number or one revision - write once.

**5. Migration compatibility.** `drizzle/0084_plugin_catalog_draft.sql` adds
the column through the `information_schema` + `PREPARE` guard the repair
migrations use (re-running it is safe) and creates the ledger with
`CREATE TABLE IF NOT EXISTS`. No CHECK constraint, no explicit collation, no
generated column - one file for MySQL 8.0, MySQL 8.4 and MariaDB 11.4.
**R1:** the backfill is two passes - `COALESCE(publishedAt, updatedAt)` for
rows that are published or carry a `publishedAt`, then the same for
unpublished rows the legacy publication history names - and both assign
`updatedAt` its own value, so no row's timestamp moves.

**6. OAuth scope challenge for the two write scopes.** Nothing new was
needed: R4A derives the Protected Resource Metadata, the per-tool
`securitySchemes` and the in-band `insufficient_scope` challenge from the
registry, so `catalog:write` and `episode:write` are challenged like every
other scope and are reached only through a NEW consent. A token issued before
keeps its scopes and is still refused.

## Account lifecycle

`pluginCatalogWriteRequests.actorUserId` is classified `user_owned_hard_block`
(Account Recovery) and `user_owned` (user deletion), exactly like
`engagementIdempotencyRecords.userId`: the rows are an account's own retry
tokens. Consequences, all fail-closed: an account holding a ledger row is not
auto-recovered, is refused by Advanced Account Merge
(`IPE007_UNSUPPORTED_DIRECT_TABLES`), and blocks a hard delete (**R1:** the
inventory already said so; the registry the assessment reads now has the
check - the first candidate had classified the table without adding it). An
account that never wrote through these tools holds no row and is not affected.

## Deployment notes

- Migration 0084 adds a nullable column, one table, and runs two `UPDATE`s
  over `episodes` (**R1**; measured: about 6-10 seconds for 200,000 synthetic
  rows on each engine - see the R1 document). On a large table run it in a
  quiet window.
- Adding a column changes `episodeEditorRevision` for every episode once: a
  Writer Studio tab open across the deploy gets one `CONFLICT`, and the
  plugin's episode-text cursors issued before are stale once.
- Existing OAuth clients are not widened: a client registered with 13 or 16
  scopes is refused the two write scopes (`invalid_scope`) until an operator
  widens its `allowedScopes` deliberately.
- **R1: a refused write IS written to `pluginAuditLogs`** - for the five
  draft tools, as `mcp_tool_denied` with the tool and a fixed code only
  (never an id, an argument, stored content or a credential). Before R1 the
  dispatcher audited allowed calls and `NOT_FOUND` only, as for every earlier
  tool; it still does for all the other tools. The ledger holds accepted
  writes only.
- The marker is only as good as the publish paths: a row flipped by hand in
  the database (`UPDATE episodes SET isPublished = 1`) leaves no marker.
- **Followers are not notified when a plugin-created novel is first
  published.** A novel created on the website is born published and, with
  notifications on, emits `novel_published` at that moment; that is the only
  path that emits it (the module's provenance policy). A plugin draft novel
  is born `archived`, and the website's publish path emits nothing for an
  archived novel. So an author who creates a novel through the plugin and
  publishes it later gets no `novel_published` event. Changing that means
  giving the publish path a provable first-publication fact, which belongs to
  the notifications module and is not done here.
- Everything an account writes through these tools is serialized on that
  account's row: two concurrent calls from one account wait for each other,
  and two accounts writing the same novel wait for each other on its row.
  Accounts working on different novels do not block each other.

## Decisions taken where the ticket left room

These are the developer's choices, listed so they can be accepted or changed
before a push:

1. **Tool names and fields** as in the table above. The revision argument is
   `expectedRevision` everywhere.
2. **What a plugin draft is**: an unpublished single chapter. `saleMode`,
   `isFree` / `price` consistency (free means no price; not free means a
   price above 0), `sortOrder` ≥ 1, content formats limited to the website's
   three.
3. **Limits**: 100,000 code units of text per episode, 20 episodes and
   1,000,000 code units of text per batch.
4. **No publish, unpublish or delete tool**, and no argument can carry
   publication state, a file or an owner (the argument schemas are closed).
   **R1:** an administrator may name the author shown on a novel
   (`authorName`); ownership is still never an argument.
5. **Novels have no "ever published" marker**: `catalog.novel.update_draft` is
   refused while the novel is published and allowed again once it is
   archived. The ticket's wording is about episodes.
6. **Key namespace** includes the OAuth client, and keys compare without
   regard to case so the comparison is the same on every engine.
7. **A replay returns the stored answer** as it was, even if the row moved on
   or the target was deleted since - the usual idempotency-replay contract.
8. **`catalog.novel.get` gained `revision`** (additive) because a novel had
   no revision token to check against.
9. **The ledger is user-owned state** (see Account lifecycle) rather than
   actor provenance like the plugin audit log.
10. **Where the tripwire runs in CI**: listed in the plugin unit step of both
    gate jobs, by a one-line change to each step, rather than moved under
    `server/plugin`.

Three existing tests pin things this ticket had to move; each still pins what
it was written to pin:

- `server/plugin/catalogTools.integration.test.ts` (R4A) compared the scopes
  the metadata documents publish with its own sixteen-scope list; it now
  compares with the registry, which is what the documents are built from.
- `server/packageSplitBulkPublishAdmin.static.test.ts` pinned the bulk
  publish's episode write as exactly the two Publishing-Contract fields; the
  marker is the third, and the test now pins all three by their exact text.
- `server/workspace/editorialIntelligence.static.test.ts` pinned migration
  0083 as the journal's last entry; it now pins it as entry 83, so the next
  migration does not have to edit it again.

## Evidence

Everything below was measured on disposable local databases holding synthetic
rows only, on Node 24.19.0: MySQL 8.0.46 (`mysql:8.0`, the gate's `verify`
engine), MariaDB 11.4.14 (`mariadb:11.4`; CI pins 11.4.10) and MySQL 8.4.11
(the Sales matrix engine). No file list was retyped: a script read the
workflow files. The tree was frozen for both runs, and no production file
changed between them.

- **Round 1** (02:22-03:03): every integration step of the M29.3 gate's
  `verify` job on all three engines, the plugin step between two
  entitlement / financial fingerprints, the two Sales integration lists, and
  twelve more suites that drive the episode write paths. It found the three
  stale pins listed above.
- **Round 2** (03:15-03:41): after fixing them, the plugin step again, every
  unit step of the `verify` job exactly as the workflow words it and under
  its job-level environment, the Sales unit step and benchmarks, the E2E
  session matrix, the build contract, and the full unit gate.

### What a pull request will run

"a / b" is files passed / tests passed. Every cell is exit 0 unless it says
otherwise. Integration rows other than the plugin step are round 1.

| Step | MySQL 8.0 | MariaDB 11.4 | MySQL 8.4 |
| --- | --- | --- | --- |
| Artifact contract migration qualification | 2 / 14 | not a step of the MariaDB job | not run (the step belongs to the MySQL job) |
| Notifications First-Event E2E | 1 / 3 | 1 / 3 | 1 / 3 |
| Notification delivery merge-boundary | 2 / 31 | 2 / 31 | 2 / 31 |
| Timestamp lifecycle | 1 / 2 | 1 / 2 | 1 / 2 |
| Full Workspace integration regression | 35 / 107 | 102 of 107 - the five known MariaDB-only tests; not a step of the MariaDB job | 35 / 107 |
| Author registration and approval | 11 / 64 | 11 / 64 | 11 / 64 |
| Package Split bounded inventory | 1 / 8 | 1 / 8 | 1 / 8 |
| Package Split migration lifecycle and bulk publish | 3 / 94 | 3 / 94 | 3 / 94 |
| Package Split original, migration lifecycle, upgrade and bulk publish (the MariaDB job's own step) | 4 files passed (the three above, plus `packageChapterSplit.integration` in the episode-path run below) | same | same |
| Chapter Editor edit to QC to Confirm Stage | 1 / 1 | 1 / 1 | 1 / 1 |
| **Plugin MCP OAuth and tools integration** (round 2, after the pin fix) | **9 / 246** | **9 / 246** | **9 / 246** |
| Fingerprint of 12 entitlement / financial tables, before and after the plugin step | unchanged | unchanged | unchanged |

Unit steps take no database, so each was run once, under the `verify` job's
environment. The MariaDB job's unit steps are the same file lists (the
script that built the run checked it), so they were not run a second time.

| Step | Result |
| --- | --- |
| Authentication session, staging gate and safe-evidence | 5 / 178 |
| Notifications F01 account isolation and activation readiness | 15 / 158 |
| Full NQA and Workspace unit regression | 198 files / 1306 |
| Package Split bounded inventory | 2 / 57 |
| Novel and Episode timestamp | 3 / 23 |
| Novels browse pagination | 1 / 29 |
| Preview identity guard | 1 / 167 |
| Artifact contract regression | 4 / 174 |
| Author payout policy unit and UI | 9 / 84 |
| Plugin MCP unit, now with the server-wide tripwire | 17 / 326 |
| Typecheck (`pnpm check`), Typecheck E2E, Production build | exit 0 |
| E2E authentication session matrix (Playwright, Chromium 1243) | 39 / 39 checks, against a production server built from this tree |
| Artifact contract build qualification | three builds, every check passed |
| Sales analytics - unit step | 11 / 146 |
| Sales analytics - three benchmarks, MySQL 8.4.11 and MariaDB 11.4.14 | exit 0 on both; evidence kept outside the repository |
| Sales analytics - two integration lists, MySQL 8.4.11 and MariaDB 11.4.14 | 4 / 34 and 9 / 127 on both |

Diff safety, measured on the working tree against `HEAD`: no whitespace
error, no U+FFFD, no private key block; `package.json` and `pnpm-lock.yaml`
are untouched, so the dependency-freeze policy has nothing to evaluate;
migration 0060 is untouched.

### The suites of this ticket

**R1:** the counts below are the first candidate's. The R1 round added three
integration suites - the mutation guard (23 tests), the tool contract (18)
and the account lifecycle with retry semantics (19) - grew the marker suite
to 18 tests with the rewritten backfill, and the plugin integration step is
now 12 files / 311 tests on each engine. The evidence of the R1 round is in
the R1 document.

The three integration suites ran on every engine inside the plugin step; the
unit suites take no database and ran once.

| Suite | MySQL 8.0 | MariaDB 11.4 | MySQL 8.4 |
| --- | --- | --- | --- |
| `server/plugin/catalogDraftTools.integration.test.ts` | 38 | 38 | 38 |
| `server/plugin/catalogDraftIdempotency.integration.test.ts` | 21 | 21 | 21 |
| `server/plugin/catalogDraftMarker.integration.test.ts` (replays migration 0084 statement by statement) | 13 | 13 | 13 |
| `server/plugin/mcp/catalogDraft.test.ts` (schemas, limits, payload hash) | 17 | - | - |
| `server/plugin/mcp/catalogDraftHandlers.test.ts` (dispatch and refusals) | 12 | - | - |
| `server/episodeFirstPublishedAt.static.test.ts` (writers, migration, journal) | 10 | - | - |

### Run locally, beyond what a pull request runs

- **Full unit gate** (`pnpm test:gate`, MySQL 8.0, round 2): 7,702 tests in
  609 files, 226 known baseline failures, **0 new failures**, 0 collection
  errors, exit 0.
- **Episode write paths** (round 1, twelve suites that no workflow step
  names - author analytics and sales, private episode files, package split,
  account merge, notifications): 11 files passed on each engine. The twelfth,
  `s6DeliveryRace`, claims the events earlier suites leave behind when it
  shares a database; alone on a fresh database it passes on all three engines
  (round 2: 1 / 12 each). It is not a step of any workflow.
- **Type-check of the test files of this round** (a temporary tsconfig,
  because `pnpm check` excludes tests): 25 errors, all in older test files on
  lines this ticket did not touch, 0 on a changed line.

### Failures seen and not fixed, with the reason

- **Full Workspace on MariaDB: 5 tests in 4 files.** Four read
  `performance_schema.data_lock_waits`, which MariaDB does not have; one
  expects `NO ACTION` for `wpr_requested_by_fk` where MariaDB reports
  `RESTRICT`. Checked against the base commit itself: the same four files,
  exported from `a4b9015` with `git archive` (so without migration 0084 or
  anything else of this ticket), fail the same five tests on the same MariaDB
  with the same messages. The gate's MariaDB job does not run that step. They
  are engine facts in other teams' suites, outside this ticket.
- **Artifact contract on MariaDB: 7 of 14.** The preview identity contract
  answers `identifies a non-MySQL engine; the PR #135 preview requires MySQL
  8`, which is the system refusing by design. Round 1 ran that step on
  MariaDB by mistake; the workflow runs it on the MySQL job only.
- **The 25 type errors in older test files** (above).

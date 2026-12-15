# IPE-PLUGIN-002C-R1 — Contract Alignment & Financial Safety (qualification)

Status: **LOCAL CANDIDATE — not pushed, no Draft PR, for review by the
technical lead.**
Base: `main` @ `a4b9015ec5e15ebdb3e66fa6f55eb58b414a8beb`.
Branch: `feat/ipe-plugin-catalog-draft`, worktree
`C:\ai-workspace\ipenovel-plugin-catalog-draft`.
This round is one new commit on top of the first 002C candidate
(`dcd371fb4200d062a0d9d4a833c77969c32bb398`). Where this document and
[IPE-PLUGIN-002C_CATALOG_DRAFT_MANAGEMENT.md](IPE-PLUGIN-002C_CATALOG_DRAFT_MANAGEMENT.md)
differ, this one is current.

> **R2 supersedes parts of this document.**
> [IPE-PLUGIN-002C-R2_FINAL_DRAFT_SAFETY.md](IPE-PLUGIN-002C-R2_FINAL_DRAFT_SAFETY.md)
> is current wherever the two differ. **R1's decision 6 rested on a wrong
> fact:** `workspacePublishItems` does have an index that starts with the
> episode id (`wpi_episode_fk`, the one InnoDB builds for the item's foreign
> key), and the guard now reads the table. **R1's decision 9 is retired:** a
> legacy row with no trace is no longer presumed never published - a new
> column, `episodes.draftProvenance`, fails closed for every row that predates
> the marker. The number a write is about to store is judged by the rule a
> stored row is judged by. The places this touches carry an **R2** note.

Everything here was measured on disposable local databases with synthetic rows
(MySQL 8.0, MariaDB 11.4, MySQL 8.4). No Production change, no deploy, no
merge, no push, no real novel data modified, no buyer entitlement changed, no
payout opened, no credential changed.

> **Read this first.** The Approved Specification that R1 aligns the tools to
> was not delivered with the ticket. The five names are the ticket's own; every
> other contract choice (the shape of `categoryIds`, who may set `authorName`,
> the conflict codes of the guard) is the developer's reading of the website's
> existing business logic and is listed under
> [Decisions](#decisions-taken-where-the-ticket-left-room) so the lead can
> redirect it before anything is pushed.

## What R1 changes

| Ticket section | Where | In one line |
| --- | --- | --- |
| 1. Tool contract | `server/plugin/mcp/catalogDraft.ts`, `catalogDraftWrite.ts`, `store.ts`, `controlPlane.ts` | the five Approved Specification names; `categoryIds` and `authorName` on both novel writes; limits, revision, durable idempotency and atomic batch unchanged |
| 2. Financial & publication safety | `server/services/episodeDraftMutationGuard.ts` (new) | `catalog.episode.update_draft` refuses an episode that money, a gift, a package, a legacy file, a reader or the editorial flow has touched - proven with locking reads inside the write's transaction |
| 3. Migration 0084 | `drizzle/0084_plugin_catalog_draft.sql` | the backfill keeps `updatedAt` and every other column, and fails closed on the legacy publication history; measured on 200,000 synthetic episodes on each engine and on 1,000,000 on MySQL 8.0 |
| 4. Operational compatibility | `server/plugin/mcp/protocol.ts`, `server/db.ts`, this document | safe audit of refused writes; the ledger's place in recovery, merge and hard delete checked and completed; a retention policy; replay semantics; the first-publication notification analysed |
| 5. Qualification | three new integration suites, one new unit suite, the first candidate's suites extended | negative tests for every case the ticket names, race tests with a negative control, and a Final Regression Gate |

Nothing outside the plugin, its guard and one registry line changed: the
website's catalog, reader, purchase and notification code is as it was.

## Tool contract

| Tool | Scope | Args (strict) |
| --- | --- | --- |
| `catalog.novel.create_draft` | `catalog:write` | `title` (≤ 500), `description?` (≤ 5,000), `storyStatus?`, `categoryIds?` (≤ 8), `authorName?` (≤ 255), `idempotencyKey` |
| `catalog.novel.update_draft` | `catalog:write` | `novelId`, `expectedRevision`, then any of `title`, `description`, `storyStatus`, `categoryIds`, `authorName`, and `idempotencyKey` |
| `catalog.episode.create_draft` | `episode:write` | `novelId`, `episodeNumber` (≤ 100), `title` (≤ 500), `description?`, `content?` (≤ 100,000 code units), `contentFormat?`, `isFree?`, `price?`, `sortOrder?`, `idempotencyKey` |
| `catalog.episode.update_draft` | `episode:write` | `episodeId`, `expectedRevision`, then any of `episodeNumber`, `title`, `description`, `content`, `contentFormat`, `isFree`, `price`, `sortOrder`, and `idempotencyKey` |
| `catalog.episode.batch_create_drafts` | `episode:write` | `novelId`, `episodes` (1–20 items shaped like `catalog.episode.create_draft` without `novelId`; ≤ 1,000,000 code units of text in total), `idempotencyKey` |

The five names replace `catalog.novel.create`, `catalog.novel.update`,
`catalog.episode.create`, `catalog.episode.update` and
`catalog.episode.batchCreate` of the first candidate. A retired name is
answered as an unknown capability and runs nothing. The registry is still
38 tools and 18 scopes; no limit, no revision rule, no idempotency rule and no
batch rule moved.

**Categories (`categoryIds`).** A draft novel takes up to eight categories.
The argument is the WHOLE set: the joins that are not in it go, the ones that
are missing come; `[]` clears them; omitting the argument leaves them alone.
Duplicates are dropped and the ids are sorted before anything is written, so
the order of a retry never turns it into another request. Every id must exist
(`INVALID_PARAMS` with one fixed sentence otherwise, and nothing is written):
`novelCategories` has no foreign key, so the category rows are locked in id
order for the rest of the transaction - a category deleted while the write
runs cannot be linked silently. The answer carries `categoryIds`, ascending.

**Author name (`authorName`).** The website's rule is kept: an author's novels
carry the author name of the account (the pen name when the account has one),
and only an administrator may set a different one. An author who sends
`authorName` is refused with one fixed sentence and nothing is written.
Setting the author name changes what is shown on the novel, never who owns it:
`authorUserId` is not an argument of any tool, and no write of the plugin
sets it. An answer carries `authorName`.

**Revision.** `catalogNovelRevision` (`server/services/episodeEditorRevision.ts`)
is now the revision of a novel for the catalog tools: the hash of the row plus
the ascending category ids. Both `catalog.novel.get` and the two novel writes
report the same value, so a change of categories alone moves the revision and
two writers of the categories cannot both apply. Nothing is written to the
row to make the revision move - a timestamp bump would be blind twice: two
changes inside one second would share a revision.

## Financial and publication safety: the Transactional Mutation Guard

`catalog.episode.update_draft` runs
`assertEpisodeMutableAsDraft` (`server/services/episodeDraftMutationGuard.ts`)
inside its transaction, on the locked episode row, **before** the revision is
compared - so a protected episode is refused whatever revision the caller
holds, and for an administrator too. The guard is a positive proof: an episode
is mutable only if nothing says a reader was ever able to reach it.

| Code | The episode … | Read from |
| --- | --- | --- |
| `EPISODE_NOT_DRAFT` | is published, or was published at some point | `isPublished`, `publishedAt`, `firstPublishedAt` (never cleared) |
| `EPISODE_PURCHASED` | is named by a purchase, an order line, a cart line or a package-upgrade credit - any channel, any status | `episodePurchases`, `purchases`, `orderItems`, `cartItems`, `packageUpgradeCreditItems` |
| `EPISODE_ENTITLED` | was granted to a reader by an administrator | `adminGiftEntitlements` (by novel and episode: the table has no episode index) |
| `EPISODE_PACKAGE` | is a package, or is mapped into one as the chapter or as the package | `saleMode`, a legacy range number (`436 - 508`), `packageChapterMappings` (both sides) |
| `EPISODE_LEGACY_FILE` | carries a legacy file: its text is not the caller's to change | `fileUrl`, `fileMimeType`, `fileSize` |
| `EPISODE_IN_EDITORIAL_FLOW` | was staged through Writer Studio: the staged hashes and the controlled publish own it | `workspaceEditorialEpisodeStages` |
| `EPISODE_NOT_DRAFT` | was read by somebody, so it was reachable | `readingProgress` |

**Why every table read is a locking read.** The caller holds the episode row,
which serializes it against every publish path. Three ways a reader gains an
episode never lock that row: the wallet purchase (its publication check runs
before its transaction), the payment approval (no publication re-check at all)
and the administrator gift (a plain read). A purchase committing *during* the
plugin's transaction would be invisible to a plain `SELECT` - under
`REPEATABLE READ` it answers from the snapshot taken when the transaction
started - and the content would change under an entitlement that exists a
moment later. `FOR UPDATE` reads the latest committed rows and holds the index
range of the episode id, so an entitlement insert for that episode waits
until the plugin's transaction is over. The two are serialized: either the
entitlement is there and the write is refused, or the write is over before the
entitlement comes into existence.

**It does not rely on a financial checksum.** The guard reads named rows at
the moment of writing; it computes no checksum and calls none. The
entitlement / financial fingerprints this document reports are evidence about
the test runs, not a mechanism of the guard.

**Parity with the reader.** A static test keeps the guard's tables a superset
of the reader's own entitlement sources (`readerService.hasPurchasedEpisode`
and every table `packageOwnershipService` reads), and holds that every read
of the guard is a locking read. The same test file holds the migration and
the guard to the same table set: what the guard refuses today was marked at
deploy.

**What the tests prove** (`server/plugin/catalogDraftGuard.integration.test.ts`):

- every row of the table above, fourteen sources in all, refuses the write
  with its own code, for the author and for an administrator, with a revision
  that cannot be current; the episode row does not move and no ledger row is
  written; with the evidence gone the same call is a first write;
- an episode that was published and then set back to draft - with its date
  kept, and with its date cleared too - is refused;
- a wallet purchase, an order purchase and an administrator's gift that hold
  their row lock while the write runs: the write is still pending at two
  samples half a second and two seconds in, then refuses;
- a publisher that holds the episode row while the write runs: the write
  waits, then refuses as `EPISODE_NOT_DRAFT`, and the plugin's title is not
  written;
- a **negative control**: with the ten `.for("update")` calls removed from the
  guard, the three entitlement races fail (`expected [ true, true ] to deeply
  equal [ false, false ]` - the write ran to its commit while the purchase was
  uncommitted) and the publish race alone still passes, because the episode
  row lock predates R1. The guard was restored byte for byte afterwards.

## Migration 0084

The column arrives through the `information_schema` + `PREPARE` guard the
repair migrations use. The backfill is two `UPDATE` statements:

1. rows that are published or carry a `publishedAt` get
   `COALESCE(publishedAt, updatedAt)`;
2. rows that are neither are marked when the database says a reader was ever
   offered, ordered, paid for, granted or read the episode, or it is a package
   or a legacy file: the ten `EXISTS` reads of the guard (nine tables - the
   mapping table on both of its sides) and the same five row conditions (a
   package by its column, a legacy file by any of its three columns, a legacy
   range number).

Both statements assign `updatedAt` its own value, so `ON UPDATE CURRENT_TIMESTAMP`
never fires: **no row's timestamp moves**. A row that gets no date to keep is
marked with its own `updatedAt` - a bound on when it was last changed, not a
publish time.

**Fail-closed.** Before R1 the backfill saw only the flag and the date. A
draft with a purchase in its history is now marked, and the plugin refuses it.

**Measured** (`perf-0084.cjs`, outside the repository; a scratch database
with the test database's structure, synthetic rows, the pre-0084 state, the
migration run statement by statement; the scratch database is dropped
afterwards). The synthetic set is deliberately the hard case: 40 % published,
40 % unpublished with no evidence at all (every one of the ten `EXISTS` is
evaluated and finds nothing), 20 % unpublished with evidence of thirteen
kinds.

| Engine | Rows | Table | `ALTER` | Pass 1 | Pass 2 | First application | Re-run (0 rows) | Rows moved in the 19 original columns |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| MySQL 8.0.46 | 200,000 | 178.5 MB + 25.1 MB index | 56 ms | 2.4 s (80,000) | 3.4 s (40,000) | 5.9 s | 1.6 s / 1.5 s | 0 |
| MariaDB 11.4.14 | 200,000 | 178.5 MB + 24.1 MB index | 58 ms | 2.5 s (80,000) | 3.1 s (40,000) | 5.7 s | 3.9 s / 3.8 s | 0 |
| MySQL 8.4.11 | 200,000 | 178.5 MB + 25.1 MB index | 68 ms | 4.4 s (80,000) | 5.1 s (40,000) | 9.6 s | 4.3 s / 4.1 s | 0 |
| MySQL 8.0.46 | 1,000,000 | 886.6 MB + 113.2 MB index | 0.53 s | 15.9 s (400,000) | 18.5 s (200,000) | 35.2 s | 7.8 s / 7.8 s | 0 |

Five times the rows took about six times as long on MySQL 8.0 (5.9 s →
35.2 s): each pass scales with the rows it touches.

On every run:

- every column of every episode row equals a full copy taken before the
  migration - all 19 original columns, `updatedAt` and `publishedAt` included;
- the marker equals `COALESCE(publishedAt, updatedAt)` on every marked row,
  and equals `publishedAt` on every published row that has one;
- pass 2 marked exactly the rows that carried evidence before the migration
  (counted independently beforehand), and afterwards no row that carries
  evidence of any of the thirteen kinds is still NULL;
- the re-runs changed 0 rows: the migration is idempotent, and so is the
  guarded `ALTER`;
- the reader-visible aggregates (published, free, package, latest twenty) are
  identical before and after, and two reader queries - a novel's shelf and a
  reader's purchase check - have the same median (12 → 11 ms, 1 → 1 ms,
  10 → 10 ms).

The pass that costs is the second one: it evaluates up to fifteen conditions
per unpublished row - five on the row and ten `EXISTS`. It scales with the
number of unpublished rows, not with the table. A production table holds
mostly published rows, so a real run is expected to be faster per row than
this measurement.

## Operational compatibility

### The ledger in the account lifecycle

`pluginCatalogWriteRequests.actorUserId` is the account's own retry tokens,
classified `user_owned` everywhere the website classifies per-user state.
Checked against the real functions on a real database
(`server/plugin/catalogDraftOperations.integration.test.ts`):

| Lifecycle operation | Effect of a ledger row | Status |
| --- | --- | --- |
| Account Recovery | `findAccountRecoveryUserOwnedData` reports the table: a hard block | as of the first candidate |
| Advanced Account Merge | `findAccountMergeTableInventory` counts the row for the source; `reconcileAccountMergeOwnedDataCore` refuses with `UNSUPPORTED_OWNERSHIP_DOMAIN`, and nothing moves | as of the first candidate |
| Hard delete | `getAdminUserDeleteAssessment` reports the row as a `user_owned` blocker, so `canDelete` is false | **completed in R1** |

The third line is a correction. The first candidate classified the ledger as
`user_owned` in the inventory (`adminUserDeletionClassification.ts`) but did
not add the check that reads it (`ADMIN_USER_DELETE_CHECKS` in `server/db.ts`),
so the assessment did not see a ledger row. The R1 lifecycle test found it;
the registry now has the check, with a unit test in the same style as the
001E ones.

The ledger goes only with the account: its foreign key is
`ON DELETE CASCADE`, and the test deletes an account and finds its rows gone.

### Ledger retention policy (proposal)

A ledger row is the only thing that tells a retry from a first write. Removing
one can never make the system safer; it can only turn a late retry into a
second mutation. The policy follows from that:

1. **No automatic pruning, by age or by count.** A create row is the only
   defence against a duplicate create. The test shows what a prune does: with
   the row deleted, the very same retry creates a second novel. An update row
   is also protected by the revision - the pruned retry of an applied update
   is refused as `REVISION_CONFLICT` - but it is not pruned either.
2. **Rows leave with the account, and only then** (`ON DELETE CASCADE`).
   Without the account no request can name the key: the namespace includes it.
3. **Rows are not removed when a novel or an episode is removed.** A retry of
   a create after its target was deleted is still answered with the first
   answer; deleting the row would make that retry recreate the target.
4. **One safe way to shrink the table, for an operator, never a job:** when an
   OAuth client is retired for good, its rows can be deleted, because no
   future request can carry that client id. Retire the client's grants first.
5. **Size.** A row is the key (account, client, tool, idempotency key), a
   sha256, the novel id and a bounded answer - ids, a title of at most 500
   characters, a slug, two statuses, an author name of at most 255, at most
   eight category ids and a revision. A batch row holds up to twenty such
   short identities. Episode text is never stored. A thousand writes a day
   is a few megabytes at the very most.
6. **There is no expiry, so there is no window to get wrong.** A retry is a
   replay however late.

### What a retry means once the world moved on

Authorization and state are decided per request; the ledger only remembers
answers.

| Situation | A retry of an applied write | Proven by |
| --- | --- | --- |
| the account lost catalog access (an author or an administrator demoted) | refused - `CATALOG_FORBIDDEN`, for all five tools; no stored answer, nothing written | role test |
| … and got it back | a replay again: the ledger survived the role change | role test |
| the novel changed hands | the former owner: `NOT_FOUND`; the new owner: the same key is its own first write; an administrator: still a replay, nothing written | ownership test |
| the episode was deleted | `NOT_FOUND` | target test |
| the novel was deleted | `NOT_FOUND` - for its update and for a batch into it; nothing is recreated | target test |
| a novel that was created, then deleted | the first answer, `replayed: true`; nothing is created again | target test |
| the novel, or the episode, was published from the website | the first answer; a NEW write is `NOVEL_NOT_DRAFT` / `EPISODE_NOT_DRAFT` | target test |
| the ledger row was pruned | a create runs again; an update is refused by the revision | retention test |

A refusal never records a key, so the corrected call with that key is a first
write.

### Safe audit of refused writes

Before R1 the dispatcher audited an allowed call, a tenant miss and a scope
denial - a refused write left no record. Now, **for the five draft tools
only**, every refusal is written to `pluginAuditLogs`:

| Outcome | Record |
| --- | --- |
| in-band conflict (`REVISION_CONFLICT`, `NOVEL_NOT_DRAFT`, the six guard codes, …) | `mcp_tool_denied`, reason = the code |
| handler denial (`CATALOG_FORBIDDEN`) | `mcp_tool_denied`, reason = `CATALOG_FORBIDDEN` |
| unexpected failure of a write (the sanitized `-32001` answer) | `mcp_tool_denied`, reason = `SERVER_ERROR` - a write that failed is no longer invisible |
| tenant miss, scope denial, allowed | unchanged |

The record is `{ capability, reason }` and nothing else - the same shape as
before. The reason has to be one of the fixed upper-case tokens; anything
else is recorded as `UNCLASSIFIED`, so no id, argument, stored answer, title
or error message can reach the audit trail through a handler mistake.
Invalid arguments are not recorded, as for every other tool: they are refused
before any transaction starts. The read tools are unchanged. Unit tests pin
all of this, including that a read tool's conflict is still not an audit
event; the integration suites read the trail back and compare it with the
refusals they made.

### First-publication notification for a novel born archived (analysis)

The R1 ticket asks for an analysis and, if the scope has to grow, a separate
follow-up. It does.

- **What happens.** A novel created on the website is born published, and the
  only caller of the `novel_published` producer
  (`server/notifications/novelPublicationProducer.ts`) runs inside that
  creating transaction. A plugin draft novel is born `archived`. When the
  author later publishes it on the website, the catalog publish path
  (`server/routers.ts`) and the Writer Studio publish provider flip
  `publicationStatus` and emit nothing. The author's followers are not told.
- **Why it is not a one-line call.** The notifications module's provenance
  policy (R40R45R1) forbids emitting on an `archived → published` transition
  alone: for a novel that exists today that transition proves nothing about a
  *first* publication, because no durable novel-level record of "was ever
  published" exists. `novels` has no such column; the first-publication marker
  002C added is the episode's.
- **What a correct fix needs.** A durable, never-cleared novel-level
  first-publication fact, written by every path that publishes a novel - there
  are six today (one in `routers.ts`, four in `ipenovelPublish.provider.ts`,
  one in `editorialHistoricalPackRepair.service.ts`) - with a migration that
  leaves every existing novel "unknown" so legacy novels never get a false
  "new novel" event, and a change to the provenance policy that accepts the
  new fact. That is a schema change, six call sites and a policy of another
  module: a separate ticket, owned with the notifications module.
- **Boundaries.** It is a product gap, not a safety or a financial one:
  nothing is written wrongly, a notification is merely missing. It predates
  R1 (the first candidate listed it under Deployment notes) and this round
  does not change it.

## Decisions taken where the ticket left room

1. **The contract around the five names is the developer's reading** - the
   Approved Specification was not delivered with the ticket.
2. **`authorName` is for administrators only**, and an administrator still
   needs an author name on the account to create a novel. Reason: on the
   website a byline is the account's effective author name; pen names are
   admin-controlled, the admin novel routes have no author field at all, and
   the only free-text byline is the workspace tool for administrators.
   Ownership is never written by the plugin (no tool takes it, no write sets
   it, two tests hold it).
3. **`categoryIds` is the whole set, at most eight**, the bound the reader's
   own search filter uses. Zero categories is legal, as on the website.
4. **The guard reads four sources the reader never needs** - cart lines,
   upgrade credits, reading progress and editorial stages - because a writer
   must respect them: a cart line is money in flight, a credit is money
   already paid, progress proves the episode was reachable, a stage means
   Writer Studio owns the row.
5. **Six conflict codes**, named in the table above, rather than one
   "protected" code: the model can tell the author what to do next.
6. **The guard does not read `workspacePublishItems`.** It has no index that
   starts with the episode id, so a locking read would lock the whole table;
   the stage rows cover the current pipeline. Residual: a legacy publish run
   without a stage row.
   **R2: retired - the fact was wrong.** InnoDB builds an index for the
   item's foreign key (`wpi_episode_fk`, on `episodeId`), on every engine,
   and the guard now reads the table with a locking read.
7. **The migration's range rule is a superset** of the reader's: any number
   made only of digits, dots, spaces and a hyphen is treated as a legacy
   range. A label such as `SP-1` is not. **R2:** the guard's rule for a stored
   number and the rule for a number about to be written are now this rule.
8. **Evidence-only rows get `COALESCE(publishedAt, updatedAt)`** - a bound,
   not a publish time. The column means "has been published", and such a row
   was reachable, which is the property the guard needs. **R2:** unchanged,
   and a row a publish-run item names is evidence of the same weight.
9. **An unpublished row with no evidence anywhere is presumed never
   published.** Assumption: the website's unpublish never clears `publishedAt`.
   Residual: a publish path that never stamped `publishedAt`, followed by an
   unpublish before this deploy, leaves no evidence - such rows start as
   drafts, as they would have without R1.
   **R2: retired.** The absence of a trace is no longer a proof.
   `episodes.draftProvenance` fails closed for every row that predates the
   marker.
10. **Refused writes are audited for the five draft tools only**, with the
    event type the trail already has (`mcp_tool_denied`); a failed write is
    recorded under the same event with reason `SERVER_ERROR`.
11. **The hard-delete registry line was added**, rather than the ledger's
    classification lowered, so that the inventory keeps its word.
12. **The novel revision now covers the categories**, which changes the value
    `catalog.novel.get` reported in the first candidate. Nothing was pushed or
    deployed, so no client holds an old value.

## Evidence

Everything below was measured on disposable local databases holding synthetic
rows only, on Node 24.19.0: MySQL 8.0.46 (`mysql:8.0`, the gate's `verify`
engine), MariaDB 11.4.14 (`mariadb:11.4`; CI pins 11.4.10) and MySQL 8.4.11
(the Sales matrix engine). The tree was frozen for the whole gate - the same
32 changed files at the start and at the end of both rounds - and no file
list was retyped: the two chains are generated from the workflow files.

The first candidate's evidence stays valid for whatever R1 did not touch.
Rather than decide which steps that leaves, the Final Regression Gate ran
both CI-mirroring rounds again, in full:

- **Round 1** (09:30-10:12): per engine, a fresh database and every
  integration step of the M29.3 gate's `verify` job, the plugin step between
  two entitlement / financial fingerprints, a fresh database and the Sales
  integration lists, a fresh database and the twelve suites of the episode
  write paths; once, the type-check, the plugin unit suite, the type-check of
  the tests, the build and the e2e type-check; the full unit gate on the gate
  engine.
- **Round 2** (10:12-10:38): per engine, the plugin step between two
  fingerprints and the delivery-race suite alone on a fresh database; once,
  the ten `verify` unit steps and the Sales unit step, the three Sales
  benchmarks and the two integration lists on MySQL 8.4 and MariaDB 11.4,
  the E2E session matrix, the build contract and the e2e type-check; the
  full unit gate again.

### What a pull request will run

"a / b" is files passed / tests passed. Every cell is exit 0 unless it says
otherwise. Integration rows are round 1; the plugin row was repeated in
round 2 with the same counts.

| Step | MySQL 8.0 | MariaDB 11.4 | MySQL 8.4 |
| --- | --- | --- | --- |
| Artifact contract migration qualification (the built migration runner against an empty database) | 2 / 14 | 7 of 14 - by design, see below; not a step of the MariaDB job | not a step for this engine |
| Notifications First-Event E2E | 1 / 3 | 1 / 3 | 1 / 3 |
| Notification delivery merge-boundary | 2 / 31 | 2 / 31 | 2 / 31 |
| Timestamp lifecycle | 1 / 2 | 1 / 2 | 1 / 2 |
| Full Workspace integration regression | 35 / 107 | 102 of 107 - the five known MariaDB-only tests; not a step of the MariaDB job | 35 / 107 |
| Author registration and approval | 11 / 64 | 11 / 64 | 11 / 64 |
| Package Split bounded inventory | 1 / 8 | 1 / 8 | 1 / 8 |
| Package Split migration lifecycle and bulk publish | 3 / 94 | 3 / 94 | 3 / 94 |
| Chapter Editor edit to QC to Confirm Stage | 1 / 1 | 1 / 1 | 1 / 1 |
| **Plugin MCP OAuth and tools integration** | **12 / 311** | **12 / 311** | **12 / 311** |
| Fingerprint of 12 entitlement / financial tables, before and after the plugin step (both rounds) | unchanged, 16 lines | unchanged, 16 lines | unchanged, 16 lines |
| Sales analytics - the two integration lists | 4 / 34 and 9 / 127 (round 1, as the gate's own two steps) | 4 / 34 and 9 / 127 | 4 / 34 and 9 / 127 |

Unit steps take no database, so each was run once, under the `verify` job's
environment. The MariaDB job's unit steps are the same file lists, as before.

| Step | Result |
| --- | --- |
| Authentication session, staging gate and safe-evidence | 5 / 178 |
| Notifications F01 account isolation and activation readiness | 15 / 158 |
| Full NQA and Workspace unit regression | 198 files / 1306 (2 files and 4 tests skipped by the suites themselves) |
| Package Split bounded inventory | 2 / 57 |
| Novel and Episode timestamp | 3 / 23 |
| Novels browse pagination | 1 / 29 |
| Preview identity guard | 1 / 167 |
| Artifact contract regression | 4 / 174 |
| Author payout policy unit and UI | 9 / 84 (1 skipped by the suite) |
| Plugin MCP unit, with the server-wide tripwire and the mutation guard's tests | 18 / 342 |
| Typecheck (`pnpm check`), Typecheck E2E, Production build | exit 0 |
| E2E authentication session matrix (Playwright, Chromium) | 39 / 39 checks, against a production server built from this tree |
| Artifact contract build qualification | three builds, every check passed |
| Sales analytics - unit step | 11 / 146 |
| Sales analytics - three benchmarks, MySQL 8.4.11 and MariaDB 11.4.14 | exit 0 on both; evidence kept outside the repository |
| **Full unit gate** (`pnpm test:gate`, MySQL 8.0, both rounds) | **7,722 tests in 610 files, 226 known baseline failures, 0 new failures, 0 collection errors, exit 0** |

### The suites of this ticket

The six integration suites ran on every engine inside the plugin step, in
both rounds; the unit suites take no database and ran once.

| Suite | MySQL 8.0 | MariaDB 11.4 | MySQL 8.4 |
| --- | --- | --- | --- |
| `server/plugin/catalogDraftGuard.integration.test.ts` (the guard, the races, the audit) | 23 | 23 | 23 |
| `server/plugin/catalogDraftContract.integration.test.ts` (names, categories, author name, ownership) | 18 | 18 | 18 |
| `server/plugin/catalogDraftOperations.integration.test.ts` (lifecycle, retries, retention, audit) | 19 | 19 | 19 |
| `server/plugin/catalogDraftTools.integration.test.ts` | 38 | 38 | 38 |
| `server/plugin/catalogDraftIdempotency.integration.test.ts` | 21 | 21 | 21 |
| `server/plugin/catalogDraftMarker.integration.test.ts` (the rewritten backfill, statement by statement) | 18 | 18 | 18 |

| Unit suite | Tests |
| --- | --- |
| `server/services/episodeDraftMutationGuard.test.ts` (row rules, locking reads, parity with the reader's tables) | 12 |
| `server/plugin/mcp/catalogDraftHandlers.test.ts` (dispatch, refusals and their audit records) | 14 |
| `server/plugin/mcp/catalogHandlers.test.ts` (the read tools, the novel revision with categories) | 41 |
| `server/plugin/mcp/catalogDraft.test.ts` (schemas, limits, payload hash) | 17 |
| `server/plugin/isolation.static.test.ts` (38 tools, 18 scopes, no cross-scope reach) | 10 |
| `server/plugin/controlPlane.test.ts`, `server/plugin/contracts.test.ts` | 34, 17 |
| `server/episodeFirstPublishedAt.static.test.ts` (writers, migration, journal) | 11 |
| `server/adminUserDeleteAssessment.test.ts`, `adminUserDeletionClassification.test.ts`, `accountRecoveryDataClassification.test.ts` | 11, 33, 14 |
| `server/services/episodeEditorRevision.test.ts` | 4 |

### Run locally, beyond what a pull request runs

- **Reader and entitlement suites by impact** - the three that read the
  tables the guard reads and that no workflow step names
  (`packageUpgradeService`, `readerSessionControls`, `episodeWriterEditor`),
  each on a fresh database: 3 files / 71 tests on each engine.
- **Episode write paths** (round 1, twelve suites): 11 files passed on each
  engine; the twelfth, `s6DeliveryRace`, claims events earlier suites leave
  behind on a shared database (`expected 4 to be 1`). Alone on a fresh
  database (round 2): 1 / 12 on each engine. It is not a step of any
  workflow.
- **The migration at scale**: the measurement above - 200,000 synthetic
  episodes on each engine, 1,000,000 on MySQL 8.0.
- **The negative control of the guard**: with its ten locking reads removed,
  the three entitlement races fail and the publish race alone passes.
- **Type-check of the test files of this round** (a temporary tsconfig,
  because `pnpm check` excludes tests): 25 errors, all in older test files on
  lines this round did not touch, 0 on a changed line. One pre-existing error
  in a file this round extends (`episodeEditorRevision.test.ts`, a key named
  twice in an object literal) was replaced by an equivalent expression.
- **Diff safety on the working tree**: no whitespace error (`git diff
  --check`), no U+FFFD in any changed or new file, no private key block;
  `package.json` and `pnpm-lock.yaml` are untouched, so the
  dependency-freeze policy has nothing to evaluate; migration 0060 is
  untouched. The step itself runs on the committed tree and is repeated
  there.

### Failures seen and not fixed, with the reason

The same four as the first candidate, each checked again in this gate:

- **Full Workspace on MariaDB: 5 tests in 4 files** (`authorEditorial.boardReconcile`,
  `authorEditorial.columnGuard` twice, `authorEditorial.publishedGuard`,
  `editorialPublish.lockOrder.r6a`). Four read
  `performance_schema.data_lock_waits`, which MariaDB does not have; one
  expects `NO ACTION` where MariaDB reports `RESTRICT`. Proven on the base
  commit in the first round; the gate's MariaDB job does not run that step.
- **Artifact contract on MariaDB: 7 of 14.** The preview identity answers
  `identifies a non-MySQL engine; the PR #135 preview requires MySQL 8` - the
  system refusing by design. The workflow runs that step on the MySQL job
  only.
- **`s6DeliveryRace` behind other suites on one database** (above).
- **The 25 type errors in older test files** (above).

## Known limitations

- **The contract is the developer's reading of an undelivered specification**
  (decision 1).
- **`workspacePublishItems` is not read by the guard** (decision 6).
  **R2:** closed - it is read, on InnoDB's own index for the item's foreign key.
- **The migration presumes "never published" for an evidence-free
  unpublished row** (decision 9).
  **R2:** closed - no row that predates the marker is presumed anything;
  `episodes.draftProvenance` fails closed for it.
- **The gift read locks by novel.** `adminGiftEntitlements` has no episode
  index, so the guard's locking read covers the novel's gift rows for the
  length of the write. Writes are short; a gift to a reader of the same novel
  waits for them.
- **Novels have no "ever published" guard.** `catalog.novel.update_draft` is
  refused while the novel is published and allowed again once it is archived,
  as in the first candidate. The ticket's financial guard is about episodes.
- **Followers are not notified when a plugin-created novel is first
  published** (analysis above) - a separate ticket.
- **Five sibling tables share the gap this round closed for the ledger.**
  `pluginOAuthConsentAttempts`, `pluginOAuthAuthorizations`,
  `pluginOAuthAuthorizationCodes`, `pluginAccessGrants` and
  `pluginRefreshGrants` are classified `user_owned` in the deletion inventory
  and have no check in `ADMIN_USER_DELETE_CHECKS`. This predates 002C and is
  not touched here: the hard-delete flow is not wired to any tRPC procedure
  ("pending a concurrency-safety fix from PR #45"), so nothing reaches it
  today. Recommended as a follow-up for the plugin foundation.
- **The MariaDB-only failures of other teams' suites** (five tests in the
  Full Workspace step) are unchanged; see Evidence.

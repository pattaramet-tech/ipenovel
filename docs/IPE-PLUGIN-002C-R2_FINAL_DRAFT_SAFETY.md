# IPE-PLUGIN-002C-R2 — Final Draft Safety Closure (qualification)

**Ticket:** IPE-PLUGIN-002C-R2 — Final Draft Safety Closure
**Branch:** `feat/ipe-plugin-catalog-draft` · **Worktree:** `C:\ai-workspace\ipenovel-plugin-catalog-draft`
**Candidate:** the commit whose parent is `c1022d23750545ac81d8c4e78487f498178619d8`, the R1 candidate (base `a4b9015ec5e15ebdb3e66fa6f55eb58b414a8beb`). A commit cannot contain its own hash; the exact one is in the report that accompanies this candidate.
**Status:** pushed as draft pull request #187. Its first gate run failed one test of the marker suite on a fixture collision; IPE-PLUGIN-002C-R3A (section 10) changed that test and nothing else. The exact head is in the report of that round.

This document is the current authority for the three gaps R2 closes. Where
it and the R1 document differ, this one is right; the R1 document carries a
note at its top saying so. Nothing here was deployed, and no real row was read
or written: every proof below ran on synthetic rows in throwaway databases.

## What R2 changes

| Ticket item | What changed | Where it is proved |
|---|---|---|
| 1. `workspacePublishItems` in the guard and in the migration's evidence | The guard reads the publish-run items of an episode with a locking read and refuses the episode under the existing code `EPISODE_IN_EDITORIAL_FLOW`, whatever the item's status. The migration's second pass counts a publish-run item as evidence. **No index was added**: the real index was there all along. | Guard suite (5 item statuses, a run committing and a run rolling back under the write, the engine's own index and plan), marker suite, unit and static tests |
| 2. Legacy draft safety fails closed | A new column, `episodes.draftProvenance` (`tracked` / `untracked`, default `untracked`). A NULL marker proves "never published" only for a `tracked` row. Every row that exists when the migration runs is `untracked`, and no row is rewritten and no publication date is invented to make it so. | Marker suite (the migration's own statements on a scratch copy of the table taken back to its pre-migration shape), guard suite, static tests, the 200k / 1M-row measurement |
| 3. The number written to an episode | One rule - the migration's - judges a stored number and the number a create, a batch item or an update is about to store: never a legacy package range. The refusal is `INVALID` with a fixed sentence. | Tools suite (create, update, batch atomicity), unit tests |
| 4. Contract, scopes, idempotency, lifecycle, financial protection | Kept. No tool was renamed, no scope changed, no argument or answer changed, no conflict code was added or removed. Three tool descriptions say what R2 refuses. | Contract suite, tools suite, plugin integration step, unit step |
| 5. Negative tests, idempotency, timestamps, concurrency, regression | All below, on MySQL 8.0.46, MySQL 8.4.11 and MariaDB 11.4.14. | Evidence |
| 6. Local candidate | One commit on top of the R1 candidate. | The commit itself; its hash is in the report |

Diff: 15 files, +1,552 / -58: six production files (+155 / -31 - the guard, the write module, the registry's descriptions, the two episode helpers, the schema, the migration), six test files (+940 / -25) and three documents (+457 / -2, this one new).

## 1. The publish run

### The index R1 said was missing

R1 declined to read `workspacePublishItems`, because the table "has no index
that starts with the episode id, so a locking read would lock the whole
table" (R1 decision 6). That was wrong on the facts. The schema declares no
such index, but the table carries a foreign key from `episodeId` to
`episodes.id`, and InnoDB builds an index for every foreign key of the child
table. The ticket asked to look at the index that really supports the foreign
key before considering a new one; here it is, on each engine, from
`SHOW INDEX`, `information_schema.KEY_COLUMN_USAGE` and `EXPLAIN` of the
guard's statement:

| Engine | Index on `episodeId` | Who built it | Plan of `SELECT 1 ... WHERE episodeId = ? LIMIT 1 FOR UPDATE` |
|---|---|---|---|
| MySQL 8.0.46 | `wpi_episode_fk` (episodeId), non-unique | InnoDB, for `wpi_episode_fk` | `type=ref key=wpi_episode_fk rows=1 Using index` |
| MySQL 8.4.11 | `wpi_episode_fk` (episodeId), non-unique | InnoDB, for `wpi_episode_fk` | `type=ref key=wpi_episode_fk rows=1 Using index` |
| MariaDB 11.4.14 | `wpi_episode_fk` (episodeId), non-unique | InnoDB, for `wpi_episode_fk` | `type=ref key=wpi_episode_fk rows=1 Using index` |

So the read is a covering lookup of one index entry: it locks the range of
this episode's items, not the table. No migration, and no new index, was
needed. The guard suite asserts the index and the plan on the real engine it
runs on, and a unit test pins the foreign key the index is built from, so the
read cannot outlive it.

### What the guard reads

```
SELECT 1 FROM workspacePublishItems WHERE episodeId = ? LIMIT 1 FOR UPDATE
```

Any item status - `published`, `publishing`, `pending`, `failed`, `skipped`:
from its first item a publish run owns the episode, whether or not it ever
publishes it. This is what covers a legacy publish run: such a run leaves an
item and no editorial stage, so R1's read of the stage table never saw it.

The refusal is the existing `EPISODE_IN_EDITORIAL_FLOW`. A new conflict code
would have changed the contract that was accepted in R1, and the code's
meaning already is "Writer Studio owns it".

### What the lock does under concurrency

The caller holds the episode row first. A run planner inserting an item for
this episode needs, through the item's foreign key, a shared lock on that
row, so it waits for the write - that was true before R2. The locking read is
the second line: an item that was inserted and is still uncommitted is
invisible to a plain read (it answers from the transaction's snapshot), and
the locking read waits for it.

The suite proves both lines, and a control proves the second one is needed:

| Scenario | Result |
|---|---|
| A run's item is committed before the write, each of the five statuses | refused as `EPISODE_IN_EDITORIAL_FLOW`; the row and the ledger do not move |
| A run's transaction holds its item, then commits | the write waits (sampled at 500 ms and 2000 ms), then refuses as `EPISODE_IN_EDITORIAL_FLOW` |
| The same, and the run rolls back | the write waits, then goes through: nothing ever named the episode |
| **Control** - the same two races with `FOR UPDATE` removed from this one read | **both fail**: `expected [ true, true ] to deeply equal [ false, false ]` - the write no longer waits. The other 31 tests pass. The guard was restored (checksum identical before and after). |

The control's races insert the item with the foreign-key check off, so the
item takes no shared lock on the episode row: the write is stopped by the
guard's read itself, not by the row it already holds.

## 2. Draft provenance: the legacy draft that cannot be proven

### The gap

R1 filled `firstPublishedAt` for rows that already existed, and left it NULL
"only when the database proves the episode was never reachable". That was
still a presumption: `publishedAt` is nullable and client-suppliable, and an
old publish path that never stamped it leaves no trace at all. For a row that
predates the marker, the absence of a trace is not a proof of anything. R1
said so as decision 9; R2 removes the presumption.

### The mechanism

A second, independent fact per row:

```
episodes.draftProvenance  enum('tracked','untracked')  NOT NULL DEFAULT 'untracked'
```

- `tracked` - the row was born while every publish path stamped the marker
  (a static test holds them to it), so its publication state has been
  watched since its first moment. For such a row a NULL marker **is** a proof.
- `untracked` - everything else. For such a row a NULL marker means nothing.

The guard refuses an `untracked` row as `EPISODE_NOT_DRAFT`, before it reads
any table. The absence of a purchase, a gift or a reading progress row no
longer helps it.

**The default is the unproven value.** Migration 0084 adds the column with
that default, so every row that exists when the migration runs is
`untracked` - without one row being rewritten, and without writing a
publication date that never happened on a row that was merely silent.

**Trust is granted at birth, by a writer that stamps the marker, and by
nothing else:**

| Writer | What its rows are born as |
|---|---|
| `db.createEpisode` - the helper every router and import goes through | `tracked`, unless the caller says otherwise |
| `catalog.episode.create_draft`, `catalog.episode.batch_create_drafts` | `tracked`, stated explicitly |
| The three direct writers of other services - a staged draft, a split chapter, a repaired pack | `untracked`: none of them names the column. Each is refused by its own evidence anyway (a stage row, a mapping, the marker). |
| Any insert that says nothing - a raw insert, a restored row | `untracked` |

`db.updateEpisode` drops a supplied `draftProvenance`: no route that hands its
input to the helper can vouch for a row afterwards. The five tools' argument
schemas are strict and have no such field. A static test pins the three
production files that may name the column and what each does.

### What this means for authors

**Every episode that exists when this ships is read-only for
`catalog.episode.update_draft`, whatever it carries** - including every
unpublished draft with no evidence at all. The website's own editor is not
affected: this restriction is the plugin's. Drafts created afterwards, through
the plugin or through the website's own writer, are editable.

There is no way, in R2, to turn an untracked row into a tracked one. An
author who needs a legacy draft edited through the plugin creates it anew
through the plugin. A verification path - for instance an audited
confirmation by an administrator - would be new work, and a decision for the
lead (Known limitations).

## 3. The number written to an episode

`episodeNumberIsLegacyRange` is one predicate for two places: the guard's
rule for a stored row, and the number a write is about to store. A number made
only of digits, dots, spaces and a hyphen, with a hyphen in it, is a legacy
package range ("436 - 508"). The reader opens and sells such a number as a
package whatever `saleMode` says, and a plugin draft is always a single
chapter.

- It is the migration's rule, so the three agree.
- It covers every number the reader's own `RANGE_EPISODE_NUMBER_PATTERN`
  takes for a package (a unit test checks the samples against both), and more:
  "436 -" or "1--2" are refused too.
- A label is not a range: `SP-1` is still a number of its own, and a
  typographic dash is not a range in the reader's definition either.
- Because the stored-row rule now uses it too, a stored row is judged a
  little more strictly than in R1: a malformed range-like number is
  `EPISODE_PACKAGE`. Nothing that R1 allowed and the reader treats as a
  chapter is refused by this.

The refusal is `INVALID` - an argument that breaks a catalog rule, as a free
episode with a price is - with one fixed sentence:

> The episode number must be a single number, not a range: a range such as
> "436 - 508" is how a legacy package is numbered, and these tools write
> single chapters only.

It is decided before anything is locked or read, in all three tools. A batch
that carries a range anywhere is refused whole: its numbers are checked before
the transaction opens, so not one episode of it is written. The advertised
argument schema is unchanged.

## 4. What R2 did not change

- **Tool contract:** the five names, their scopes (`catalog:write`,
  `episode:write`), their argument schemas, their answers and their conflict
  codes are the ones accepted in R1. The registry is still 38 tools / 18
  scopes. Three descriptions (`create_draft`, `update_draft`,
  `batch_create_drafts`) say what R2 refuses.
- **Idempotency:** the ledger, the key namespace and the replay rules are
  untouched. A refused write is still never recorded, so the corrected call
  with the same key is a first write (the suites check it after every new
  refusal).
- **Account lifecycle:** the ledger's classification and its hard-delete
  check are untouched.
- **Financial protection:** the ten locking reads of R1 are as they were; the
  fingerprint of the entitlement and financial tables is the same before and
  after the plugin integration step.
- **Backfill passes 1 and 2** (R1 decisions 7 and 8) keep their behaviour:
  a published row is marked, and so is a row a reader was ever offered,
  ordered, paid for, granted or reading - now including a row a publish run
  names. What R2 stopped doing is concluding "never published" from silence.

## 5. Migration 0084 as amended

The migration is amended in place, not superseded: it has never been pushed or
deployed. It is now 13 statements - five per guarded column, the two backfill
passes, the ledger table.

| Statement | What it does | Stored rows |
|---|---|---|
| 1-5 | add `firstPublishedAt` (R1) | none |
| 6-10 | add `draftProvenance` as `enum('tracked','untracked') NOT NULL DEFAULT 'untracked'`, behind the same `information_schema` guard (R2) | none: existing rows get `untracked` from the default |
| 11 | pass 1: mark what is published or carries a `publishedAt` | `firstPublishedAt` only |
| 12 | pass 2: mark what carries evidence - with `EXISTS (SELECT 1 FROM workspacePublishItems w WHERE w.episodeId = e.id)` added | `firstPublishedAt` only |
| 13 | the ledger table | none |

Proven on the migration's own statements, on a scratch copy of the episodes
table taken back to its pre-migration shape and filled with legacy rows, on
all three engines:

| Check | Result |
|---|---|
| Both columns added once; re-running the whole file adds none | pass |
| Every pre-existing row `untracked` - published, marked, or silent | pass |
| Every column every row had before is exactly as it was seeded, `updatedAt` included | pass |
| The two rows with no trace keep a NULL marker: no date invented | pass |
| A row with a publish-run item and no stage is marked by pass 2 | pass |
| The default is the fail-closed one: a row inserted afterwards by a writer that says nothing is `untracked` | pass |
| Re-runnable: the file again moves no row | pass |

### Performance

`r2/perf-0084-r2.cjs` (the R1 script with the provenance column and the
publish-run evidence added): a scratch database, synthetic rows (40 %
published, 40 % drafts without a trace, 20 % with evidence of fourteen kinds),
the pre-migration shape, then every statement timed. Indicative only - a
workstation shared with other projects' containers.

Measured twice: once at the end of each parallel lane, and again - the
figures below - one engine at a time on an idle machine.

| Engine | Rows | Marker column | Provenance column (R2) | Pass 1 | Pass 2 | First application | Re-runs (2nd / 3rd) |
|---|---|---|---|---|---|---|---|
| MySQL 8.0.46 | 200,000 | 54 ms | 35 ms | 2.6 s (80,000 rows) | 3.4 s (40,000) | 6.2 s | 1.6 s / 1.7 s |
| MariaDB 11.4.14 | 200,000 | 61 ms | 45 ms | 3.8 s | 4.1 s | 8.0 s | 5.5 s / 5.2 s |
| MySQL 8.4.11 | 200,000 | 76 ms | 57 ms | 5.2 s | 5.7 s | 11.0 s | 4.5 s / 4.2 s |
| MySQL 8.0.46 | 1,000,000 | 0.44 s | 56 ms | 17.2 s (400,000) | 21.0 s (200,000) | 38.8 s | 8.8 s / 8.0 s |

What R2 added to the migration's cost: the provenance column is a
metadata-only `ALTER` - 35 to 57 ms at 200,000 rows, no row rewritten - and
pass 2 evaluates one more `EXISTS` for each row that reaches it. Against R1's
measurement of the same seeds, pass 2 took 3.4 s on MySQL 8.0 (3.4 s in R1),
4.1 s on MariaDB (3.1 s) and 5.7 s on MySQL 8.4 (5.1 s). Pass 1 is the same
statement as in R1 and still moved between the runs, which is the measure of
the noise. At a million rows the same holds against R1 (35.2 s -> 38.8 s for
the first application; the provenance column 56 ms) and the re-runs change
nothing.

On every run: 0 rows differ in the 19 original columns; every pre-existing row
is `untracked`; no draft without a trace was given a marker; pass 2 marked
exactly the evidence count with none of the fourteen kinds left behind;
re-runs change 0 rows; reader aggregates identical.

## 6. Decisions taken where the ticket left room

The specification was not delivered with this ticket either. These are the
developer's reading; the lead has accepted none of them yet.

1. **A publish-run item refuses under the existing
   `EPISODE_IN_EDITORIAL_FLOW`**, not a new code, and any item status
   refuses.
2. **No index was added.** The index InnoDB builds for the foreign key is
   real, on every engine. This retires R1 decision 6, whose fact was wrong.
3. **`episodes.draftProvenance`** is the draft provenance: `tracked` /
   `untracked`, default `untracked`. It is a new column rather than a reading
   of `createdAt` against a cut-over time, because a column says what it means
   and cannot drift with a clock or a restore.
4. **`db.createEpisode` vouches for its rows** (the helper stamps the marker
   on every publish); the three direct writers of other services do not.
5. **An untracked row is refused as `EPISODE_NOT_DRAFT`** - "not a proven
   draft". Again no new code.
6. **The consequence is accepted:** every episode that exists at deploy is
   read-only for the plugin's episode update. No conversion path is built.
7. **The stored-row number rule was widened** from the reader's pattern to
   the migration's rule, so that one rule judges a row and what is written to
   it.
8. **The range refusal is `INVALID`**, by the accepted taxonomy for an
   argument that breaks a catalog rule, and is decided before any lock.
9. **A typographic dash is not a range** - the reader's own definition.
10. **`db.updateEpisode` drops a supplied provenance.** Provenance is decided
    at birth, and a later verification path would be its own reviewed write.
11. **The migration is amended in place** (never pushed, never deployed) and
    the R1 backfill passes are kept as reviewed.
12. **Three tool descriptions changed** in wording only, to say what R2
    refuses.

R1 decisions 6 and 9 are retired by this round. R1 decisions 1-5 and 7-12
stand.

## 7. Evidence

All on synthetic data. Node 24.19.0, MySQL 8.0.46, MySQL 8.4.11, MariaDB
11.4.14. The R1 evidence for what R2 did not touch (Sales analytics, the E2E
session matrix, the build contract, the notification suites, the author
financial suites) was reused, as the ticket allows; what R2 touches was run
again.

### What a pull request will run, and R2 touches

| Step of the gate, in its own wording | MySQL 8.0.46 | MySQL 8.4.11 | MariaDB 11.4.14 |
|---|---|---|---|
| **Plugin MCP OAuth and tools integration** (`server/plugin`) | **12 files / 337 tests, passed** | **12 / 337, passed** | **12 / 337, passed** |
| Fingerprint of the entitlement and financial tables across that step (16 lines) | unchanged | unchanged | unchanged |
| Full Workspace (`server/workspace`) | 35 files / 107 tests, passed | 35 / 107, passed | 31 files passed, 4 failed: 102 / 107 (the five known) |
| Package Split - the MariaDB job's four files | 4 / 132, passed | 4 / 132, passed | 4 / 132, passed |
| Artifact-contract migration qualification (a MySQL-job step) | 2 / 14, passed | 2 / 14, passed | 7 / 14 (known, by design) |
| Migration 0084 on 200,000 synthetic rows | pass | pass | pass |
| Plugin MCP unit step (run once) | 18 files / 356 tests, passed | | |

Beyond what a pull request runs, by impact: the writer editor and the reader
session controls (2 files / 13 tests) on each engine.

| Run once | Result |
|---|---|
| `pnpm check` | exit 0 |
| Type-check of this round's test files (a temporary tsconfig, deleted afterwards) | 25 errors - the pre-existing ones, in seven older test files; none on a line this round touched |
| Full unit gate (`pnpm test:gate`, MySQL 8.0, a fresh database) | **7,736 tests in 610 files, 226 known baseline failures, 0 new failures, 0 collection errors, exit 0** |

### The suites of this ticket

| Suite | Tests | What R2 added |
|---|---|---|
| `catalogDraftGuard.integration` | 33 (23 in R1) | an untracked episode; a publish run without a stage, under five item statuses; a run that commits and a run that rolls back while the write runs; the engine's own index and plan |
| `catalogDraftMarker.integration` | 31 (18); 32 after R3A | the migration's statements on a scratch copy of the table; the provenance of every kind of legacy row; a publish-run item as evidence; which writer vouches for a row; the silent legacy draft |
| `catalogDraftTools.integration` | 41 (37) | the range number on create, on update and in a batch (refused whole); `draftProvenance` is not an argument |
| `catalogDraftContract`, `catalogDraftIdempotency`, `catalogDraftOperations` | 18, 21, 19 | counts unchanged; the fixtures model a tracked draft |
| `episodeDraftMutationGuard.test` (unit) | 20 (12) | provenance; the one range rule, checked against the reader's pattern; the publish-item read and the index it takes |
| `episodeFirstPublishedAt.static.test` | 17 (11) | who may name the column; the migration's second guarded column |

### Failures seen and not fixed, with the reason

The R1 list, each met again in this gate:

- **Full Workspace on MariaDB: 5 tests in 4 files**
  (`authorEditorial.boardReconcile`, `authorEditorial.columnGuard` twice,
  `authorEditorial.publishedGuard`, `editorialPublish.lockOrder.r6a`).
  Four read `performance_schema.data_lock_waits`, which MariaDB does not
  have; one expects `NO ACTION` where MariaDB reports `RESTRICT`. Proven on
  the base commit in R1; the gate's MariaDB job does not run that step.
- **Artifact contract on MariaDB: 7 of 14.** The preview identity answers
  "identifies a non-MySQL engine; the PR #135 preview requires MySQL 8" - the
  system refusing by design. The workflow runs that step on the MySQL job
  only.
- **The 25 type errors in older test files** (above).
- `s6DeliveryRace` was not run this round (nothing in R2 touches it); its R1
  evidence stands.

## 8. Push readiness review

Nothing was pushed. This is the developer's own review of the candidate
against what a push and a pull request would need.

| Check | Result |
|---|---|
| Base is current | remote `main` was `a4b9015ec5e15ebdb3e66fa6f55eb58b414a8beb` - this branch's base - when last read (`git ls-remote`, 2026-12-15). No rebase is needed, and 0084 is still the journal's last entry, so its index stays contiguous. |
| History | three commits on the base - the first candidate, R1, R2 - linear, no merge commit |
| The gate's steps that R2 touches | green on the three engines, as in Evidence; the two MariaDB results are the known ones |
| The gate's steps that R2 does not touch | not run again: R1's evidence stands (Sales analytics, the E2E session matrix, the build contract, the notification and the author-financial steps) |
| `pnpm check`, the production build, the e2e type-check | exit 0, exit 0, exit 0 |
| Full unit gate | 7,736 tests, 0 new failures |
| Hygiene of the diff | `git diff --check` clean; no trailing whitespace; no credential-like string; no U+FFFD; no private-key material; no dependency changed (`package.json` and `pnpm-lock.yaml` are untouched), so the dependency exception policy has nothing to evaluate |
| Working tree | the commit holds only the files listed below: no probe, no temporary tsconfig, no build output, no scratch table left behind (the suite that creates one drops it) |

**What should be decided before the push** - the twelve decisions above.
Three of them deserve the lead's eye first:

1. **Decision 6 changes what an author can do.** Every episode that exists
   at deploy becomes read-only for `catalog.episode.update_draft`, including
   drafts nobody ever saw. That is what failing closed costs here. If legacy
   drafts should stay editable, the way is a verification path, which is new
   work and is not in this candidate.
2. **Decisions 1 and 5 add no conflict code.** A caller built against R1
   needs no change: it meets two codes it already knows in more situations.
   But `EPISODE_NOT_DRAFT` now also means "cannot be proven a draft", and the
   read tools do not say which (Known limitations).
3. **Decision 11 amends migration 0084 in place.** That is safe only because
   nothing was ever pushed or deployed. It must not be repeated after a
   release.

**Verdict.** Ready to push as a draft pull request for the gate to run. Every
step the change touches is green locally on the three engines the gate uses;
nothing changed outside the plugin, its guard, one column of `episodes`, the
two shared episode helpers and migration 0084; and the registry is still 38
tools / 18 scopes. Not ready to merge or deploy before the lead has reviewed
the decisions. A deploy has one consequence to announce: from then on, an
episode that predates the deploy is refused by `catalog.episode.update_draft`
with `EPISODE_NOT_DRAFT`. The website's own editor is not affected.

## 9. Known limitations

- **The contract is still the developer's reading of an undelivered
  specification** (R1 decision 1).
- **A row that carries evidence but no date keeps a bound, not a first-publication time** (R1 decision 8, unchanged): its marker is `COALESCE(publishedAt, updatedAt)`. Such a row is refused anyway, by its evidence and by its provenance; the marker keeps the migration's finding should the evidence row be deleted later.
- **No way to verify a legacy draft.** An untracked row stays refused. A
  verification path would be new work.
- **Rows born through the three direct writers of other services are
  untracked.** A staged draft, a split chapter and a repaired pack are never
  editable through the plugin. Each is refused by its own evidence today;
  this adds a second, permanent reason.
- **A row inserted outside the application** (a restore, a hand-written
  import) that names the column `tracked` is believed. The application's
  writers are a pinned set; a hand-written insert is not.
- **The read tools do not show provenance.** `catalog.episode.list` and
  `catalog.episode.get` are unchanged, so a caller learns that a legacy draft
  is refused only by trying. Adding a field would change an accepted answer
  shape, so it was left for the lead.
- **The gift read still locks by novel** (R1).
- **Novels still have no "ever published" guard** (R1).
- **Followers are still not notified when a plugin-created novel is first
  published** (R1; a separate ticket).
- **The five sibling plugin tables still have no hard-delete check** (R1;
  predates 002C; recommended follow-up for the plugin foundation).
- **The MariaDB-only failures of other teams' suites** are unchanged (R1).

## 10. IPE-PLUGIN-002C-R3A: the gate's fixture collision

One test changed; no production code, migration or guard did.

**What the gate found.** Draft pull request #187 carries the three commits.
Its first gate run (49524953723) failed one test in each engine job at the
same line, `catalogDraftMarker.integration.test.ts:659`: a legacy row seeded
as carrying no trace came back marked -
`expected '2023-05-05T06:07:08.000Z' to be null`.

### Cause

The suite proves the migration on a scratch copy of the `episodes` table, but
the migration's second pass looks for a reader's trace in ten OTHER tables,
and until R3A those were the real ones. The gate runs "Author registration and
approval integration qualification" before the plugin step in both jobs, and
`authorSettlements.integration` leaves 5,000 synthetic wallet purchases in
`episodePurchases` naming episode ids 1900000000-1900004999. The scratch rows
were seeded at 1900000001-1900000008. So:

- the migration, failing closed exactly as it must, found a purchase for
  1900000004 and for 1900000006 and marked the two rows seeded as "no trace
  anywhere" - the failure;
- the rows seeded WITH a trace (1900000007, 1900000008) were marked by that
  suite's purchases too, so their proof proved nothing;
- the fixture also wrote into a real table: its cleanup deleted every purchase
  naming 1900000007 - another suite's row along with its own. The fingerprint
  across the plugin step shows it. `episodePurchases`, rows before the step ->
  after: 5,018 -> 5,017 on a database that had run only that suite (MySQL
  8.4); 5,121 -> 5,120 after the `verify` job's order (MySQL 8.0); 5,124 ->
  5,123 after the `verify-mariadb` job's order (MariaDB 11.4).

None of this could show in R2's local chains: none of them ran that step
before the plugin step, and each began from a fresh database. The migration
and the guard are not changed by R3A; the fixture was wrong, not they.

Reproduced on the unchanged head `e4be7f8e` by replaying each gate job's
database-writing steps in the job's own order and then the plugin step:
1 failed / 336 passed of 337 on MySQL 8.0 (`verify`), on MariaDB 11.4
(`verify-mariadb`) and on MySQL 8.4 (the colliding suite alone), the same test
and the same message as the gate, and the fingerprint changed each time.

### Fix (the test only)

The scratch describe owns every table the migration reads:

- it creates scratch copies of the eleven tables the migration names - the
  `episodes` table and the ten evidence tables - and of `workspacePublishRuns`,
  the parent of the publish-run item. `CREATE TABLE ... LIKE` copies columns
  and indexes and no foreign key, so a copy takes any row and no
  `FOREIGN_KEY_CHECKS` is turned off any more;
- it seeds its legacy rows and its two traces - a wallet purchase, and a
  publish-run item that has no stage - into the copies only;
- it runs the migration's statements with the eleven names exchanged: the
  names, nothing else.

It reads and writes no real table. A first test holds the isolation
structurally instead of leaving it to a reviewer's eye:

1. the tables the migration's own text names (backticked, after `UPDATE` or
   `FROM`, comments stripped) must be exactly the eleven - a table added to
   the migration later fails here, not in a gate;
2. no table may be read without backquotes except `information_schema`, since
   such a name would escape the exchange;
3. after the exchange no real table's name is left in what runs.

A second test states the property the failure was made of: the only traces
the migration can find are the two the describe seeded - one row in the
scratch `episodePurchases`, one in the scratch `workspacePublishItems`, and
none in the other eight.

The suite is 32 tests (31 after R2); the plugin integration step is 12 files /
338 tests. The counts in the tables of section 7 are R2's.

Negative control: with the exchange of the ten evidence tables removed - the
behaviour before R3A - the structural test fails (`expected 'UPDATE ...' not
to contain '`episodePurchases`'`), and on a database holding the colliding
suite's rows the marker test fails again. Restored, the file is byte-identical
to the fixed one (sha256 `287dee67...`) and the suite passes.

### Evidence (R3A)

Synthetic data only; Node 24.19.0, MySQL 8.0.46, MySQL 8.4.11, MariaDB
11.4.14. Each row is a database prepared fresh and then run through what its
name says, in the gate job's own order, before the plugin integration step.

| Database the plugin step inherits | MySQL 8.0.46 | MySQL 8.4.11 | MariaDB 11.4.14 |
|---|---|---|---|
| The `verify` job's database-writing steps, in order | **12 files / 338 tests, passed** | **12 / 338, passed** | not that job's order |
| The `verify-mariadb` job's steps, in order | - | - | **12 / 338, passed** |
| Only the colliding suite (`authorSettlements`) | - | 12 / 338, passed | 12 / 338, passed |
| Nothing (a fresh database) | 12 / 338, passed | 12 / 338, passed | 12 / 338, passed |
| Fingerprint of the entitlement and financial tables across the plugin step (16 lines) | unchanged in both runs | unchanged in all three | unchanged in all three |

Every step replayed before the plugin step passed on every engine it was run
on: artifact-contract 2 / 14, first-event 1 / 3, notification delivery 2 /
31, timestamp lifecycle 1 / 2, Full Workspace 35 / 107, author registration
and approval 11 / 64, package split bounded 1 / 8, lifecycle 3 / 94, chapter
editor gate 1 / 1. The plugin unit step (18 files / 356 tests) passed at the
end of each of the eight runs; `pnpm check` exits 0. The type-check of the
test files reports 26 errors, all in seven older test files and none in the
one R3A changed (R2 recorded 25: its check covered a shorter list of files;
the 26th is `routes.flagOff.test.ts`, which this branch never touched).

### What was looked at and left as it is

- **The other suites of this ticket.** Their fixtures that assert an absence
  use ids the database allocates (auto-increment, never reused within one
  database). The hand-picked ids in them are "unknown" ids (2,000,000,000 and
  2,000,000,001) used for a row that must NOT exist, and no suite in the
  repository writes a row under them; and parent ids of rows keyed by the
  suite's own episode ids.
- **The first backfill describe of the same file (R1)** keeps its rows in the
  real tables. They are keyed by ids it allocated itself and are removed by
  those ids. It still runs the real backfill statements on the real `episodes`
  table, which fills `firstPublishedAt` - the column this branch adds, which no
  other suite reads - on whatever rows earlier suites left with a trace. That
  is what the migration does in production.

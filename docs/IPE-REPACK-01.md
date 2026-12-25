# IPE-REPACK-01 - realignment of a novel's packages (Repack)

**Local Review only** on `feat/ipe-repack-01`, based on `2588f328c84d52c41cd0307fac842d9911f583ef`.

ZCode implemented the backend and tests. The technical lead ran the checks independently on Makel.
TypeScript and the generic local build passed. The targeted run passed 1,294 tests in 88 files.
Local integration checks passed 333 tests on each of MySQL and MariaDB with synthetic data.
The full unit comparison found 281 shared failures with pristine main. Three additional checks
passed on rerun after the user data classification and bounded content read fixes.
The private R2 tests required an isolated mock setup to pass all four cases.
These results cover local review only. No live data or credentials were used.
Migration 0088 was not executed. Test tables came from the local Drizzle schema.

## Goal

An administrator moves a novel from one set of package boundaries to another -
for example OLD `1-30` free / `31-80` / `81-130` to NEW `1-50` free / `51-100` /
`101-130` - by importing the NEW packages through the multi-novel ZIP and
opting the novel in.

- Every legitimate buyer keeps every chapter they can read today, through any
  channel: an approved order, a wallet purchase, an administrator gift, a
  historic file.
- A buyer whose old packages cover a new package **entirely** (counting the free
  chapters) gets that new package. Nobody else does.
- No purchase, order, receipt, gift, wallet, sale, payout, ledger, progress or
  notification row is rewritten; no money moves; nothing is deleted.
- The ordinary import (without the opt-in) is exactly what it always was.

What this must never do: give extra paid content, bypass a role or an
entitlement, block a realignment merely because buyers exist, or alert the
wishlist for chapters that are not new.

## How to use it

1. Preview: `admin.episodes.importMultiNovelPackageZip` with
   `dryRun: true`, `mode: "upsert"` and
   `packReview.repackNovelIds: [novelId]`.
2. Read `repacks[novelId].issues` and `.warnings`. If `issues` is not empty the
   realignment is refused and every row of that novel is `error_repack_blocked`;
   fix the ZIP (or the catalog) and preview again.
3. Confirm: the same call with `dryRun: false` and
   `packReview.versions = preview.versions`.

## The contract

### Input

`admin.episodes.importMultiNovelPackageZip` - the only procedure changed.

```ts
packReview?: {
  edits?: Record<string, { novelId: number; episodeId?: number; title?: string }>;
  versions?: Record<string, string>;       // 64 hex, per novel - required to confirm a Repack
  repackNovelIds?: number[];               // NEW: positive integers, distinct, at most 20
}
```

- `mode` must be `upsert`. `create_only` with a non-empty list is refused.
- Only an administrator may send a non-empty list. The session's role is
  checked in the router; the database's role is read on the preview and again
  under lock on the commit, before anything is written.

### Output - preview (`dryRun: true`)

```ts
repacks?: Record<number, {   // NEW - keyed by opted-in novel id; absent when no novel was opted in
  oldCount: number;          // packages this commit takes off sale
  newCount: number;          // valid new packages
  issues: string[];          // Thai. Empty means the realignment may run.
  warnings: string[];        // Thai. Informational; nothing is refused for a warning.
  affectedBuyers: number;    // distinct readers whose rights were evaluated
  transfers: number;         // transfer rights this commit will write
}>
```

- Rows of an opted-in novel: `create_new`, `update_existing` (the row's label
  equals an existing package's, as in the ordinary planner), or
  `error_repack_blocked` (NEW row action) when the novel's `issues` is not
  empty. Its message is
  `จัดช่วงบทใหม่ของนิยาย #<id> ไม่ได้ (<n> เหตุผล - ดูรายละเอียดที่ Repack) • <first issue>`.
- A row the ordinary planner already refuses keeps its ordinary error action.
- `versions[novelId]` binds, besides what it always bound, everything only a
  realignment decides on: who holds which package, what is in flight on it,
  what each text really holds, the row counts of the whole ZIP.

### Output - commit (`dryRun: false`)

Unchanged in shape. `repacks` is **absent** (`undefined`); the result is the
import summary it always was (`successCount`, `errorCount`, `results`,
`errors`). A refused realignment reports `errorCount > 0` with a Thai reason on
every row of the novel, or leaves as a tRPC error:

| Refusal | tRPC code |
|---|---|
| `NOT_ADMIN` (database role), including an administrator demoted since the preview | `FORBIDDEN` |
| `INVALID_INPUT` (duplicate or malformed id), `MODE_NOT_UPSERT` | `BAD_REQUEST` |
| Adding a retired package to the cart | `CONFLICT` |
| Editing, unpublishing or deleting a registered package | `CONFLICT` |
| Merging with a registered package (`SOURCE_IN_REPACK`, `TARGET_IN_REPACK`) | `CONFLICT` |

### Additive fields elsewhere

- `novels.episodes` rows gain `retiredFromSale: boolean`. A retired package is
  returned only to its own buyers and to an administrator.
- `reader.getEpisode` data gains `retiredFromSale?: boolean`.
- `ImportRowAction` gains `"error_repack_blocked"`.

Everything else is additive too: no existing field, action or message changed
for an ordinary import, an ordinary reader or an ordinary checkout.

## What makes a realignment safe

Decided twice from the same facts - on the preview, and again under lock on
the commit - by `evaluateRepack` (`server/services/packageRepack.domain.ts`).
It fails closed: a fact that cannot be proven is an issue, never a guess.
Existing buyers are never an issue.

**Every row valid.** Every row of the whole ZIP must be readable and every row
of the opted-in novel must pass the ordinary plan. A duplicate range, a missing
content file or an invalid row refuses the realignment.

**The new packages, each proven on its own text** with the reader's own
chapter parser (`readChapters`): integer headings, in order, no duplicate, no
gap, none empty, and exactly the label's range. Published. A normal price - the
buyer-only sentinel is refused for a new package.

**The new layout is the whole story.** No two new packages overlap, and
together they cover chapter 1 to the last new chapter with no gap.

**Every chapter of every old package survives.** The chapters of an old package
are its REAL headings, never its label; a chapter no new package would hold is
a blocker, named by number (`#67 ends at 543, the ZIP at 542`).

**A label edited beforehand is refused.** A package whose label disagrees with
its text (`"1-50"` over chapters 1-30) cannot be told from the new-boundary
package its label claims, so nothing is decided about it.

**Free rights are never lost.** A chapter that was free must be free afterwards.

**No extra paid content.** A reader is granted a new package only when the
union of the packages the reader holds - plus the free chapters, computed per
novel, never pooled across titles - covers all of it. A reader whose old
packages cover part of a paid new package is granted nothing, keeps reading the
old ones, and is counted in a warning. A free new package is never granted: a
right would outlive a later price change.

**What is still in flight blocks.** A pending order, a live upgrade quote, an
active package merge, or an incomplete chapter mapping on an involved package
refuses the realignment until it is settled. Cart lines are counted as a
warning only.

## The commit - one transaction per novel

`importMultiNovelPackageRows` -> `applyRepack`
(`server/services/packageRepackService.ts`), under `retryEarningsDeadlock` and
the novel's write lock:

1. The actor's current role, re-read under lock.
2. Every fact reloaded with locking reads, in the catalog's lock order - merge
   records, then the realignment's registration, then commerce, then the
   entitlement rows - and the rules evaluated again. The preview's version
   must equal the version computed here; a Repack is never confirmed without
   one.
3. The new packages written by the ordinary import (`createEpisode` /
   `updateEpisode`), exactly as for an ordinary import.
4. `applyRepack`, with every check that needs no write done before the first write:
   - each old package taken off sale: `updateEpisode(id, { price: "9999.00" })`;
   - one `packageRepackRecords` row (the review version, a content-free
     summary of ids / labels / spans / prices, the administrator);
   - one `packageRepackPacks` row per package touched - `retired` or `target` -
     with the chapters its text really holds and a sha256 of its text;
   - one `packageRepackTransferGrants` row per (reader, new package), after
     `assertAccountMergeClassifiedMutationsAllowed` for the readers;
   - one `packageRepackAuditLogs` row (ids, counts, the version; never a text,
     never a reader id).
5. The wishlist digest is released only for a new package that holds chapters
   the novel never offered before.

A count that is not what was proven throws, and the whole import of the novel
rolls back - a realignment is never half-applied.

### About `price = 9999.00`

The price is **not** the guard. It is the catalog's own existing convention for
"kept for previous buyers" - the reader's offers, the wishlist and the package
planner already read `price >= 9999` that way, and the acceptance test uses it
to tell an active package from a retired one. What actually enforces the
realignment is the registration written in the same transaction:

- **checkout** refuses a retired package through `listActiveMergeParticipation`,
  where it takes part exactly as a merged package's source - on the
  registration alone, before any publication or purchase lookup;
- **the catalog** refuses every change to a retired package, and every
  destructive change to a new one, through the same guard every episode write
  already passes (`assertEpisodeChangeAllowed`);
- **the reader** gains the new packages through `packageRepackAccess`, never
  through the price.

The original price is kept in `packageRepackPacks.originalPrice`. An old
package is never deleted, unpublished or rewritten.

### Who may read what afterwards

| Reader | Old packages | New package covered entirely | New package partly covered |
|---|---|---|---|
| holds the old ones | reads them as before | gains it - a transfer right | reads the old ones, gains nothing |
| holds nothing | cannot buy them | buys it | buys it |

The right to a new package is answered by `packageRepackAccess.ts`: a stored
transfer right, **or** the same coverage computed now from the reader's real
entitlement rows - so a right that reaches an old package after the
realignment (an administrator's gift, a re-parented purchase) still counts, and
such a reader never pays twice. It is consulted by the reader, checkout (cart
and wallet), the chapter pay guard, the package upgrade guard, the file right,
the admin gift dialog and the novel listing. Nothing is ever written to
`purchases`, `episodePurchases` or `adminGiftEntitlements` for it.

A pending order for an old package counts for a pay guard only, never for
reading - the same rule the merge applies.

## Data model - migration `0088_package_repack.sql`

Additive: four new, empty tables. No existing table, column, index or row is
touched; no foreign key is added (episode and user ids are plain columns, the
convention of every entitlement table in this schema). `CREATE TABLE IF NOT
EXISTS` keeps it safe to re-run.

| Table | Holds | Uniqueness |
|---|---|---|
| `packageRepackRecords` | one row per realigned novel: review version, content-free summary, administrator, time | - |
| `packageRepackPacks` | every package a realignment touched - `retired` or `target` - with its real chapter bounds, its price before, a text sha256 | one retirement per package, ever (`retiredMarker`); one row per (record, package) |
| `packageRepackTransferGrants` | the durable right of a reader to a new package | one per (reader, new package) |
| `packageRepackAuditLogs` | actor, time, reason, ids and counts | - |

Require migration 0088 before activation. Some catalog reads tolerate absent
tables. Account protection queries and repack writes require the schema.
A failed transaction rolls back one novel. Another novel in the same ZIP may
already have committed.

Also updated, for the same migration: `drizzle/schema.ts`,
`drizzle/meta/_journal.json`, and the required-table / column / index lists in
`scripts/migrate.mjs` with `server/_core/migrateSchemaVerification.test.ts`.

## Files

New: `server/services/packageRepack.domain.ts` (pure rules),
`packageRepackAccess.ts` (the right), `packageRepackService.ts` (facts and the
commit).

Changed: `packageZipImportService.ts`, `multiPackageReview.ts`,
`packageMerge.domain.ts` / `packageMergeAccess.ts` / `packageMergeService.ts`
(a registered package takes part like a merged one; a merge refuses it),
`routers.ts`, `readerService.ts`, `orderService.ts`,
`packageOwnershipService.ts`, `packageUpgradeService.ts`, `fileService.ts`,
`routes/downloadRoute.ts`, `adminGiftWalletAdjustmentService.ts`,
`purchaseHistory.ts`.

## Tests

None was executed by the author; all are written to run without a database
unless marked integration.

New, no database (scripted Drizzle handle, `test-helpers/scriptedDb.ts`):

- `server/services/packageRepackAccess.test.ts` - the right to a new package:
  any channel, per novel, partial holders gain nothing, free never granted, a
  grant survives a later realignment, lock order, missing-table behaviour; the
  registration in `listActiveMergeParticipation` and the write guard; the
  merge's own refusal of a registered package.
- `server/services/packageRepackService.test.ts` - what `reviewPackages` loads
  and decides for an opted-in novel (coverage `543` vs `542`, a gap between
  packs, a gap inside a text, a pre-edited label, overlapping old packages,
  free rights, draft / sentinel rows, a pending order, parse and duplicate
  counts, legacy archives, an earlier realignment, locks, the version binding);
  exactly what `applyRepack` writes, in which order, and every refusal.
- `server/services/packageRepackCheckout.test.ts` - nobody buys a retired
  package, nobody is charged twice, a partial holder still pays, reading, the
  chapter pay guard and its lock order, the file right.
- `server/services/packageZipImportService.repack.test.ts` - the opt-in as the
  service accepts it; `preview.repacks`; `error_repack_blocked`; the commit,
  stale and replayed confirmations, a demoted administrator, a mixed ZIP, the
  wishlist digest.
- `server/packageRepackRouter.test.ts` - who may opt in, the request's shape,
  what reaches the service, `repacks` on the preview and not on the commit, how
  a refusal leaves.

Owner's, read-only for this work:

- `server/services/repackOwnerSafety.test.ts` (pure) and
  `server/services/repackZipOwnerAcceptance.integration.test.ts` (isolated
  database): the 11-pack realignment, concurrent confirms, rollback, the
  wishlist event count, the library and the catalog listing.

Related regression suites include `packageMergeAccess`,
`packageMergeCheckout`, `packageMergeReaderAccess`, `packageMergeService`,
`packageMerge.domain`, `packageMergeLockOrder.static`, `packageMergeRouter`,
`db.packageMergeGuard`, `db.packageMergeTargetEdit`, `multiPackageReview`,
`packageZipImportService.notificationsHold`, `episodeFirstPublishedAt.static`,
`publicEpisodeCatalog.static`, `novelEpisodesHeapSafety`, `payments/qrService`,
`fileService`, `adminGiftWalletAdjustment*`, `packageMergeCoverage`,
`_core/migrateSchemaVerification`.

## Known limits

- **No undo.** Nothing reverses a realignment. The old packages and their
  buyers' rows are intact, so a further realignment can move the boundaries
  again; rollback guidance is at the top of the migration.
- **No proration.** A reader whose old packages cover part of a paid new
  package is granted nothing and is offered no credit towards it; the upgrade
  path is unchanged (per chapter, as before). The preview shows a count of affected readers.
- **The new layout must start at chapter 1** and have no gap up to its last
  chapter. A novel whose packages do not begin at chapter 1 cannot be
  realigned as written.
- **Registered packages are frozen.** A retired package can no longer be
  edited, unpublished or deleted; a new one cannot be deleted, hidden,
  relabelled or edited so that a chapter goes missing. A corrected prose over
  all its chapters, a price change, and an ordinary re-sync of the same layout
  are still allowed - through the ordinary import, without the opt-in.
- **A merge never layers on a realignment**, in either direction; the two
  refuse each other's packages.
- **Archives are left alone.** A package the catalog already kept for previous
  buyers is never touched and is judged by its own text; if its text does not
  prove its label, its buyers gain nothing and a warning says so.
- **Account operations.** Merging two accounts of which one holds a transfer
  right is refused until a reconciliation is defined; deleting such a user is
  blocked (economic data).
- **Cost.** The review reads the text of each package in scope one row at a
  time, and three entitlement reads per package - linear in the number of
  packages, on an administrator's path only.

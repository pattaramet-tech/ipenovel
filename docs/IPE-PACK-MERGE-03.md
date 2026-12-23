# IPE-PACK-MERGE-03 - physical archive of a merged package

Status: implemented on branch `feat/ipe-pack-merge-03`, **Local Review only**.
Nothing in this change was executed by its author (no typecheck, no unit test,
no migration, no integration test): the tooling to run them was not granted in
the working session. Every statement below about behaviour is what the code is
written to do and what the tests assert; the Test Lead runs them.

## Goal

After an administrator merges package A into package B:

- buyers of A keep a **durable** right to read B, which no longer depends on
  the row of A existing;
- nobody is charged twice for a package they already hold;
- A is **physically removed** from the episodes of the novel - not hidden, and
  not left behind as a draft;
- every purchase, order, receipt, gift and ledger row stays exactly as it is,
  and still names the item it was issued for - title, id and amount - although
  the source row is gone.

What this change must never do: rewrite a purchase as B, synthesise a sale,
or touch any money row (orders, order items, payments, purchases, wallet
purchases, gifts, author revenue, payouts, ledger).

## From IPE-PACK-MERGE-01 to 03

| | M01 / M02 (soft merge) | M03 (physical archive) |
|---|---|---|
| Source row | kept, `isPublished = false` | deleted |
| Buyer's right to the target | derived at read time from the active record + the reader's own entitlement to the source | a stored transfer right **plus** the same derivation |
| Undo | republishes the row in place | re-inserts the row from a snapshot, with its exact id |

A merge made before migration 0087 is still a soft merge. Nothing converts it
automatically; it keeps working, and undoing it keeps working, exactly as
before. An administrator may convert **one record, by id, explicitly** (see
"Conversion" below).

## Data model - migration `0087_package_merge_archive.sql`

Additive. No row is rewritten; no foreign key is dropped or weakened.

`packageMergeSourceSnapshots` - one row per merge record whose source was
removed (primary key `mergeRecordId`):

- every column of the removed `episodes` row except `content`, as canonical
  JSON in table order; each timestamp as the epoch second the database itself
  answered (`UNIX_TIMESTAMP`), next to its ISO form;
- `content`, byte for byte, with `contentSha256` and `contentLength`;
- `metadataSha256` over the JSON and `dependentsSha256` over the dependent rows;
- the exact id, the novel, the title and the label, and the exact `fileUrl`;
- `restoreIsPublished`, `archivedByAdminId`, `archivedAt`.

`packageMergeTransferGrants` - one row per (merge record, reader): the durable
right to read `targetEpisodeId`. `UNIQUE (mergeRecordId, userId)`. It is a
transfer right, not a sale: it is never written to `purchases`,
`episodePurchases` or `adminGiftEntitlements`, and no money is attached to it.
A reader who already held the target at merge time gets no row.

`packageMergeAuditLogs.action` gains `converted`.

The existing `wpi_episode_fk` index covers the locking read on
`workspacePublishItems.episodeId`. The migration leaves this index intact.

Both new tables reference episode and user ids by plain columns with no foreign
key - the convention of every entitlement table in this schema.

`scripts/migrate.mjs` requires the two tables, their columns, the new enum
value and the Writer Studio index before a deploy may proceed.

## The merge - one transaction

`executePackageMerge` (`server/services/packageMergeService.ts`), under
`retryEarningsDeadlock`:

1. Lock, in the catalog's canonical order: the actor (whose current role is
   re-read), the novel, the two episode rows.
2. Reload every fact with locking reads - merge records first, then grants,
   mappings, Writer Studio rows, commerce, entitlement rows - and evaluate
   the rules of `packageMerge.domain.ts` again. The preview is never trusted.
3. Refuse on any blocker, on a fingerprint that moved (`PREVIEW_STALE`), or on
   an affirmation the recomputed coverage calls for that was not given.
4. Build the snapshot from the full row, **before the first write**. A time
   the database did not state as a whole second refuses the whole merge
   (`SOURCE_SNAPSHOT_UNAVAILABLE`) rather than being stored as "no time".
5. Write, in this order: the record, the snapshot, one transfer right per
   source owner who lacks the target, the removal of the source's chapter
   mappings (each archived with its id), `DELETE` the source row, the audit row.

Each removal is checked against what was proven: a count that differs rolls
the transaction back. Nothing else is written.

**Idempotent.** A request that arrives after the merge - a retry, a double
click, a concurrent call - finds the active record for this exact pair under
the locks and returns it with `alreadyMerged = true`. The unique generated
markers of `packageMergeRecords` remain the database-level barrier against a
second active merge of either package, so no chain can form.

**Blocked cases** (all checked before any write):

| Blocker | Why it is destructive |
|---|---|
| `SOURCE_IN_EDITORIAL_FLOW` | exactly two real foreign keys reference `episodes.id`: `wees_episode_fk` (ON DELETE NO ACTION - the delete would fail) and `wpi_episode_fk` (ON DELETE SET NULL - a publish-run item would be silently detached). Either is a blocker instead of letting the FK fire. |
| `PENDING_ORDERS`, `PENDING_UPGRADES` | an approval or an upgrade executed later would change who holds a package after the administrator confirmed who does |
| cart lines on the source | the package goes off sale |
| `UNSAFE_MAPPINGS` | the source maps chapters the target does not; a buyer would lose a chapter |
| every M01/M02 rule | same novel, both packages, text present, chapters proven |

**Target text after the merge.** The M02 protection of later corrections
(`decideMergeProtection`) validates the target's new text on its own -
consecutive headings, label bounds, no empty chapter - and never reads the
source row. It is unaffected by the row being gone.

## Who may read the target

`derivedOwnedEpisodeIds` (`packageMergeAccess.ts`) answers with the union of:

- **transfer grants** of the active merges among the candidates, and
- **live-link derivation** - the reader's own real entitlement to the source.

The second is kept for two reasons: unconverted soft merges have no grant, and
an entitlement row for the source may arrive after the archive (an account
merge re-parents a reader's history). In both cases the reader reads the target
with no new right written. Reads happen in the catalog's lock order (record,
then grant, then entitlement), so none can interleave with a checkout, an
upgrade or the merge into a deadlock.

## Naming a package whose row is gone

`archivedSourceRowsFor` resolves removed packages from their snapshots - the
metadata JSON alone, never the text - and never reads `episodes`:

- `getOrderItems` keeps a receipt line's original title, label, price and file
  handle. The line itself (its id, amounts, order) is never rewritten; this
  only names what was bought. `orders.detail` still sends the reader to the
  target through the active link.
- `reader.myLibrary` attaches `receiptEpisode` to a shelf entry that opens the
  target.
- `myNovels.list` attaches `purchasedEpisode` to the book the reader bought.

- Order and wallet receipts resolve their original title and number only after
  checking the owner. The wallet read button follows the published replacement
  in the same novel. Undo returns it to the original episode.

A package removed in any other way stays unnamed, as before.

## Undo - one transaction, by proof

`undoPackageMerge` locks as the merge does and refuses if any *other* active
merge involves either package. Then:

- **A soft record** (no snapshot) is undone exactly as before: the row must
  still be there, unpublished, with the label and the text it was retired with.
- **An archived record** is restored from its snapshot:
  1. `verifySourceSnapshot` recomputes both hashes and checks id, novel, label
     and text against the record. Any difference is `UNDO_SNAPSHOT_DAMAGED`:
     a snapshot edited behind the application is never republished as if it
     were what was archived.
  2. The exact id must be free (`UNDO_ID_REUSED`), the label must be free in
     the novel (`UNDO_LABEL_REUSED`), and no archived mapping id may have been
     reused (`UNDO_DEPENDENTS_REUSED`).
  3. The target must still exist, be published, and be a package of the same
     novel (`UNDO_UNSAFE`).
  4. The row is inserted with every column of the snapshot, timestamps through
     `FROM_UNIXTIME` (no time zone of the process is involved), then its
     mappings with their original ids.
  5. Only then are **this merge's** transfer rights deleted - by the merge's
     own id. A direct purchase or gift of the target, made before or after the
     merge, carries no merge id and is never touched.

The first-published marker is kept as it was. A row that comes back on sale
and never had one gets it stamped, which is the rule of every publish path and
of the soft undo. A legacy row without the marker is otherwise restored
exactly.

No financial row is ever written by an undo.

## Conversion of a legacy soft merge

`previewConvertPackageMerge` / `convertPackageMerge`, per record:

- Proven on the rows as they are **now**: the merge's own rules, plus
  `SOURCE_CHANGED_SINCE_MERGE` (the retired row must still be exactly what its
  record says was merged) and the Writer Studio blocker.
- Executed on the fingerprint of that preview, under the same locks, in one
  transaction, with the same write order as a merge.
- Idempotent: a replay finds the snapshot and returns `alreadyConverted`.
- The record keeps its id and its summary; a `converted` audit row is added
  beside its `merged` row. The snapshot is taken of the row as it stands
  (unpublished), with `restoreIsPublished = true`, so undo gives the package
  back on sale.
- Nothing is converted by a migration or in bulk, and nothing is converted
  without an administrator's explicit confirmation literal.

## Administrator UI (Thai)

- The merge dialog states that the source row is **removed** (no draft left),
  lists the consequences - including how many chapter mappings go with it and
  whether Writer Studio still names the package - and requires an
  acknowledgement that names the removal.
- History shows whether a record is archived, who converted it, how many
  transfer rights it holds, and what undo will do. A soft, active record has a
  "แปลงเป็นเก็บถาวร" action with its own preview, gate and confirmation.
- On success the client invalidates the episode list, the merge history, the
  novel management page, the reader library and the order detail, so no stale
  list shows the removed package.
- Every refusal has a Thai explanation; unknown codes are shown as they are.

## Limitations and deliberate choices

- **A transfer right is unconditional.** It is not revoked by a later change to
  the reader's source entitlement. No code path deletes such rows today except
  account-merge reconciliation, which carries the right to the surviving
  account (the merge record is the conflict key).
- **Undo can be impossible until an administrator acts.** If another episode
  has taken the removed label or id since the archive, undo is refused; the
  other episode must be renamed or moved first.
- **Snapshot rows are never pruned.** An archived package's text is stored a
  second time, and the snapshot stays after an undo as the history of what was
  removed.
- Missing chapters, non-chapter rows and chapters moved to another novel
  block the merge, conversion and Undo until the mapping is safe again.
- **Reader rows keyed by the removed id** (progress, history) are not rewritten.
  While the package is archived they refer to no row; the shelf and the library
  open the target instead.
- **External files are never touched.** `fileUrl` is a private object
  reference; nothing in this application deletes episode files, and the exact
  handle is restored with the row.
- **Upgrades.** An open quote blocks the merge. After the archive no upgrade
  can start from the removed package, because it is not for sale.
- **Catalog writes to the removed id** are refused with "not found"; writes to
  the target keep their M01/M02 protection.
- **Rollback** of the migration is only safe after the feature code is gone and
  every archived record has been undone (which restores each source row); the
  statements are listed in the migration header.

## Tests

Unit (scripted database, no connection needed):

- `server/services/packageMergeService.test.ts` - write order, snapshot before
  any write, grants, removal, replay, deadlock retry, every blocker, physical
  and soft undo, every undo refusal, conversion, the refusal of an
  unrepresentable time, the database refusing the restored row.
- `server/services/packageMergeArchive.domain.test.ts` - the editorial blocker,
  text-rule equivalence, snapshot integrity, dependents round trip,
  conversion evaluation, fingerprints.
- `server/services/packageMergeAccess.test.ts` - grants in the read order,
  archived resolution.
- `server/packageMergeRouter.test.ts` - error mapping and the new procedures.
- `server/_core/migrateSchemaVerification.test.ts` - required objects.
- `client/src/components/AdminPackageMerge*.test.ts`,
  `adminPackageMergePresentation.test.ts` - the Thai UI.

Integration (need `TEST_DATABASE_URL`; one file at a time):

- `server/services/packageMergeArchive.integration.test.ts` - the snapshot
  column by column, exact restore, undo refusals, mappings, conversion,
  concurrent requests, and a failure inside the archive leaving nothing
  behind. The last one creates a conditional trigger on
  `packageMergeAuditLogs` in the test database, scoped to one unique reason,
  and drops it in `finally`; the test database user needs the TRIGGER
  privilege.
- `server/services/packMergeOwnerAcceptance.integration.test.ts` - the M01/M02
  acceptance, updated transparently where it asserted the retired row.

The Writer Studio test creates both publish items and editorial stages with
their real parent records and both foreign keys enabled. It verifies that a
reference added after preview blocks removal and survives the attempt.

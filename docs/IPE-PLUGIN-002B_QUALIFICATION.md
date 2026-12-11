# IPE-PLUGIN-002B — Website Catalog & Episode Read Tools (qualification)

Status: **R1 — CORRECTED CANDIDATE & MAIN SYNC QUALIFICATION, not pushed, no
Draft PR yet — for review by the technical lead**
Baseline: `main` @ `b122991` (PR #181 and #182 merged; #182 arrived while the
first candidate was under review and was merged into the branch).
Branch: `feat/ipe-plugin-catalog-read`.
First candidate `0c84d02` (on `739bf4e9`), main merged as `f573974`, the
correction on top. Everything in this document was measured on the code of
the correction commit, on disposable local databases with synthetic rows.
No Production change, no deploy, no merge into `main` (main was merged INTO
this branch), no real novel data modified, no buyer entitlement changed, no
payout opened, no secret changed.

## What this ticket adds

Seven tools over the WEBSITE catalog - the novels, categories and episodes a
reader sees, not the editorial workspace of 001B-001E. All `READ_ONLY`.

| Tool | Scope | Args (strict) |
| --- | --- | --- |
| `catalog.novel.list` | `catalog:read` | `search?` (≤ 200 chars), `publicationStatus?` (`published`/`archived`), `storyStatus?` (`ongoing`/`finished`), `page?`, `pageSize?` |
| `catalog.novel.get` | `catalog:read` | `novelId` |
| `catalog.category.list` | `catalog:read` | `page?`, `pageSize?` |
| `catalog.episode.list` | `episode:read` | `novelId`, `search?`, `isPublished?`, `saleMode?` (`chapter`/`package`), `page?`, `pageSize?` |
| `catalog.episode.get` | `episode:read` | `novelId`, `episodeId` |
| `catalog.episode.read` | `episode_content:read` | `novelId`, `episodeId`, `cursor?`, `maxChars?` (1,000-40,000, default 12,000) |
| `catalog.episode.scan` | `episode:read` | `novelId`, `cursor?` |

Three new scopes - `catalog:read`, `episode:read`, `episode_content:read` -
so the registry is 33 tools and 16 scopes (26 and 13 before). The three
scopes do not imply each other: episode text is its own scope, and it
includes paid episodes (the admin / author catalog is not a reader's
entitlement). No client or grant that existed before gets a scope by itself;
`scripts/plugin-register-oauth-client.mjs` accepts the three for NEW clients.
There is no schema migration.

## Tool contract

**Lists** (`novel.list`, `category.list`, `episode.list`): `page` is 1-based
(default 1, at most 100,000), `pageSize` defaults to 50 and is at most 100.
Order: novels newest created first, categories by name, episodes by chapter
number (numbers that do not parse last), each with an id tie-break. Every
list answers `total`, `page`, `pageSize`, `totalPages` next to its rows.

- `catalog.novel.list` → `novels[] { novelId, title, author, slug,
  publicationStatus, storyStatus, episodeCount, publishedCount, draftCount,
  packageCount, createdAt, updatedAt }` and `visibleScope` (`all` for an
  admin, `owned` for an author).
- `catalog.novel.get` → the summary's fields plus `description`, `categories[]
  { categoryId, name, slug }` and `stats { episodeCount, packageCount,
  chapterCount, publishedCount, draftCount }`. Archived novels included.
- `catalog.episode.list` → `episodes[] { episodeId, novelId, episodeNumber,
  title, saleMode, isPublished, isFree, price, publishedAt, sortOrder,
  wordCount, content { hasContent, contentBytes, hasLegacyFile }, createdAt,
  updatedAt }`. Draft episodes included.
- `catalog.episode.get` → the list row's fields plus `description`,
  `contentFormat`, `content { hasContent, contentChars, hasLegacyFile }` and
  `editorRevision` (the writer editor's own content-bound revision of the
  stored row).
- `catalog.episode.read` → `{ novelId, episodeId, editorRevision,
  contentFormat, content, offset, returned, totalChars, maxChars, nextCursor,
  hasMore }`. Offsets and lengths are UTF-16 code units. A page never ends
  inside a character: not between the halves of a surrogate pair, not before
  a combining mark or modifier (Thai vowels and tone marks, emoji skin
  tones), not right after a joiner.
- `catalog.episode.scan` → `{ novelId, counts, findingCounts, findings,
  findingsFrom, findingsTruncated, coverage { status, checks[],
  scannedEpisodes, nextCursor } }` - see "Numbering scan".

**Errors.** Unknown or malformed arguments are refused by the strict schema
(`INVALID_PARAMS`, naming the argument path and the rule it broke; nothing is
read before that). A grant without the tool's scope is refused like every
other plugin tool - since IPE-PLUGIN-002B-R4A in-band, with the authorization
challenge of the missing scope, and the tool is not run. An account without
catalog access is
`denied` with `CATALOG_FORBIDDEN`, before anything is read. A novel that
does not exist, is outside the caller's scope, or an episode that is not in
the novel addressed with it, is the same in-band `NOT_FOUND`. A stale cursor
is an in-band `CONFLICT` - `EPISODE_CONFLICT` (the episode changed between
two text pages) or `SCAN_CONFLICT` (the novel's episodes changed between two
pages of findings). A cursor that was not issued to this caller, for this
episode or novel, is `INVALID_PARAMS` with one fixed message. One size
ceiling applies to every serialized catalog answer: 512 KB.

## Security

- **Authorization is the caller's CURRENT database role and author
  ownership** (`server/authz/catalogAccess.ts`, the rule the author / admin
  catalog routers use). The role is read from the database on every call, so
  a token never keeps the role it was issued under. Admin: every novel.
  Author: only novels whose `authorUserId` is the caller. Anyone else:
  denied. A novel outside that scope is `NOT_FOUND` - never an existence
  oracle.
- **No selector from the client.** The tools take resource locators only;
  the owner filter of a list is resolved server-side from the role and passed
  to the catalog query, so the database narrows the page itself.
- **Lineage before content.** An episode is addressed as `(novelId,
  episodeId)`. The caller's access to the novel is proven first, then that
  the episode belongs to that novel; only then is a field used.
- **Nothing that should not travel.** No answer carries a file reference or
  a signed URL, a cover image URL, the owner's user id, a credential or a
  token. Lists carry content FLAGS (has text, how many bytes); an episode's
  blurb is in `catalog.episode.get` only; text is returned by
  `catalog.episode.read` only. The queries behind the scan never select
  `content` or `fileUrl` (only whether a legacy file exists).
- **Audit.** The existing plugin audit sink is unchanged and records the
  capability and a reason (`ALLOW`, or `TENANT_NOT_FOUND` for an
  out-of-scope novel) - never an argument, an id, text or a token.
- **Cursors are bound, and not trusted.** An episode-text cursor carries the
  episode, the position, a prefix of the episode's `editorRevision` and a
  digest of user id + OAuth client id. Cursors are not signed, like every
  other plugin cursor: each page re-proves role, ownership and revision from
  the database, so a forged cursor can only ask for a position of an episode
  the caller may already read, and a cursor of one connection is refused on
  another. It contains no token (the token rotates).
- **Isolation.** The plugin layer imports no router and no client code; the
  static isolation test pins that, and the registry test pins that all seven
  capabilities are `READ_ONLY` behind exactly their three scopes.

## One rule for the sale mode (R1)

Whether an episode is a chapter or a package is decided by the reader's own
`resolveSaleMode()` everywhere: the stored `saleMode` column first, then a
legacy file, then a range-style episode number. The catalog tools go through
one wrapper, `catalogSaleMode()`, over rows that carry only whether a legacy
file exists: `catalog.episode.list` and `catalog.episode.get` use it for the
`saleMode` they answer, the scan's mapping load and the scan itself use it
to sort rows into chapters and packages. An episode is therefore never a
chapter in a list and a package in a scan.

The `saleMode` filter of `catalog.episode.list` is the stored column. The
schema keeps that column `NOT NULL` (`enum('chapter','package')`), so for
every row a list can return the stored mode IS the resolved one. A row
without a stored mode cannot exist in the current schema; the legacy
fallback is covered with faked rows in the unit tests.

## Numbering scan

`catalog.episode.scan` reads one novel's episode metadata and its package
mappings - never text - and reports:

| Kind | Severity | Meaning |
| --- | --- | --- |
| `duplicate_number` | error | one chapter number held by more than one chapter (`005` and `5` are the same number) |
| `package_overlap` | error | two packages whose ranges share chapters |
| `missing_range` | warning | whole chapters, from 1 up to the last covered one, that no published chapter covers and no published package range includes |
| `chapter_in_package_unmapped` | warning | a chapter inside a package range which THAT package does not open |
| `package_without_range` | info | a package whose number is not of the form `N - M` |
| `non_numeric_number` | info | a chapter whose number is not a number, so it takes no place in the sequence |

`coverage.status` is `complete` only when every check ran over every episode
of the novel and this answer is the last one; `partial` when more findings
follow (`coverage.nextCursor`, 100 per answer); `incomplete` when a size
limit stopped a check.

### The package mapping rule (R1 correction)

The reader opens a chapter through a package **only through a persisted
mapping row of exactly that pair** (`packageOwnershipService.
isChapterCoveredByOwnedPackage`): chapter id → package id, whatever the
row's `derivation` (`content_heading_split` from a package split,
`episode_number_range` from an upgrade quote), and never a row that maps an
episode to itself. The scan asks the same question, per package:

- a chapter inside package P's range is opened by P only if a mapping row
  `(chapter, P)` exists. Otherwise it is reported for P, chapter by chapter:
  `not mapped to a package`, or `mapped to package "X"` when only another
  package opens it. So two overlapping packages each have to be mapped to
  the chapters they share, and a chapter mapped to another package is still
  reported for a package whose range holds it.
- a mapping row counts only with a lineage the reader could use: its chapter
  end is a chapter of the novel as it was read, its package end a package of
  that novel, and the two are never the same episode.
- `counts.mappedChapters` is the number of chapters a package of the novel
  opens this way.

The first candidate folded the mapping rows into a set of chapter ids, so a
chapter mapped to ANY package counted as mapped for every package whose
range held it - a false negative for the package that does not open it.

### A cut-short inventory is never "complete"

A scan reads at most 10,000 episodes, 20,000 mapping rows and 2,000
overlapping package pairs. A cap that is reached makes the scan
`incomplete`, and the check it stopped withholds every finding the rows it
did not read could disprove:

- fewer episode rows than the novel has: no missing published range (the
  "missing" chapters may be among the rows not read);
- fewer mapping rows than the novel has: no chapter is reported as not
  opened by its package (the missing pair may be among the rows not read),
  and `mappedChapters` is a lower bound;
- more overlapping pairs than one scan compares: the pairs after that are
  not compared.

With the mappings whole, a missing pair is still a fact even when the
episode rows were cut short. The check's `reason` says what was left out.

## Files

Production: `server/plugin/mcp/catalog.ts` (argument schemas, cursors,
character-safe page cutting, the scan), `server/plugin/mcp/catalogHandlers.ts`
(the seven handlers), `server/plugin/mcp/protocol.ts` (dispatch, default
dependencies, `tools/list`), `server/plugin/controlPlane.ts` (3 scopes, 7
capabilities, consent copy), `server/plugin/contracts.ts` (wire types),
`server/authz/catalogAccess.ts` (+ `resolveCatalogListScope`), `server/db.ts`
(+ `getCategoriesPage`, `listEpisodeNumberingRows`,
`listPackageChapterMappingPairs` - additive, nothing existing changed),
`server/plugin/oauth/routes.ts` (one dependency passed through),
`scripts/plugin-register-oauth-client.mjs` (allowed scopes for new clients).
Reused unchanged: `getAdminNovelManagementPage`, `getAdminEpisodesList`,
`getNovelById`, `getNovelEpisodeStats`, `getCategoriesByNovelId`,
`getEpisodeById`, `resolveSaleMode`, `computeContentFlags`, `parseSplitRange`,
`episodeEditorRevision`, the reader entitlement services.

Tests: `server/plugin/mcp/catalog.test.ts`,
`server/plugin/mcp/catalogHandlers.test.ts`,
`server/plugin/catalogTools.integration.test.ts`, and the registry pins in
seven existing plugin test files (26 → 33 tools, 13 → 16 scopes).

## Verification (R1, on the corrected candidate)

Local runs on disposable containers (MySQL 8.0.46, MariaDB 11.4.14, MySQL
8.4.11) on the correction commit, with a clean tree before and after. The
commit that adds this document changes nothing but this document and one
comment line.

| Check | Result |
| --- | --- |
| TypeScript (`pnpm check`) | PASS |
| Type-check of the three catalog test files (a temporary tsconfig - `pnpm check` skips tests) | PASS |
| E2E type-check (`pnpm test:e2e:typecheck`) | PASS |
| Production build (`pnpm build`, with the job-level `VITE_PAYMENT_QR_IMAGE_URL` the CI job sets) | PASS |
| Release gate (`pnpm test:gate`: the full unit suite against the baseline snapshot, MySQL 8.0) | PASS - 7,615 tests in 604 files, 0 failures beyond the 226 known baseline failures, 0 collection errors |
| Plugin unit (`vitest -c vitest.config.ts server/plugin`) | 13 files, 254 tests PASS on all three engines |
| Plugin integration (`vitest -c vitest.integration.config.ts server/plugin`: the real OAuth flow and the real HTTP transport) | 6 files, 163 tests PASS on all three engines (the catalog suite: 34) |
| Tool discovery / scope registry | 33 tools and 16 scopes - pinned in the unit tests and read from `tools/list` on a real token |
| Entitlement and financial fingerprint | identical before and after the plugin integration suite on all three engines: `CHECKSUM TABLE` of 12 entitlement / financial tables holding seeded sentinel rows, plus their row counts. The catalog suite also compares its own digest (those tables and every fixture episode's `SHA2(content, 256)`) before and after its read-only half |
| Unit files `main` (PR #182) touched, and the package-split domain | 4 files, 79 tests PASS |
| Financial integration `main` changed - `authorPayouts.integration.test.ts` | 1 file, 8 tests PASS on all three |
| Reader entitlement / package mapping integration - `readerSessionControls`, `packageChapterSplit`, `packageChapterSplitBulkPublish`, `packageChapterSplitMigration`, `packageUpgradeService` | 5 files, 142 tests PASS on all three |
| Sales analytics workflow (it runs on a PR that touches `server/db.ts`) | the three benchmarks exit 0 on MySQL 8.4 and MariaDB 11.4; campaign 4 files / 34 tests and finance 9 files / 127 tests PASS on all three engines, each after a fresh `pnpm test:db:prepare` as the workflow runs them |
| `git diff --check` | PASS |

The catalog integration suite goes through the real OAuth flow (authorize →
consent → token) and the real HTTP transport, with synthetic rows:

- discovery and consent - 33 tools, the three scopes shown as read-only, no
  client or grant issued before gets them, each catalog tool needs exactly
  its own scope;
- authorization - an admin sees every novel, an author only their own,
  another author and an ownerless novel are `NOT_FOUND`, an account that
  owns a purchase is still denied, an episode id of another novel is
  `NOT_FOUND` even for an admin, a role change applies to the next call of
  the same token;
- projections - no list answer carries text, a file reference or a blurb;
  archived novels and draft episodes are visible to the roles that own them;
- pagination - every episode and novel listed once across pages, Thai text
  and emoji re-joined exactly, the page size as asked for, a cursor bound to
  the caller, a stale cursor refused;
- the scan against real rows - duplicates, missing ranges, an overlap,
  findings paged by cursor, a cursor refused after a change;
- R1 - the pair rule with overlapping packages and a mapping to another
  package, one sale-mode label across list / detail / scan, mapping rows
  without a usable lineage, and both scan caps with real rows (10,001
  episodes, 20,001 mapping rows);
- read-only - the digest above is equal before and after every read, and the
  26 older tools still answer under a grant that also holds the catalog
  scopes.

Not re-run in R1: the rest of the release gate's integration file lists
(neither plugin nor sales). The correction is confined to
`server/plugin/mcp/catalog*.ts`, its tests and three tool descriptions, and
the first candidate's change to shared modules is additive; the full unit
gate and the suites above ran on the merged tree. GitHub Actions runs the
whole gate on the Draft PR.

## R1 - what was asked and what was done

| # | Finding | Done |
| --- | --- | --- |
| 1 | `main` moved to `b122991` (PR #182) after the first candidate | main merged into the branch as `f573974`: no conflict, 9 files none of them shared with the candidate; `0c84d02` stays in the history with its evidence |
| 2 | The mapping analysis looked at the chapter id alone | asked per pair, chapter id → package id - "The package mapping rule" |
| 3 | Mapping lineage and derivation had to follow the reader entitlement | any derivation counts, a self-mapping row never does, both ends must be a chapter and a package of the novel as read |
| 4 | `resolveSaleMode()` was used by the scan but not by the lists | one wrapper for the list, the detail, the mapping load and the scan - "One rule for the sale mode" |
| 5 | Regression tests: overlapping packages, a mapping to another package, the legacy fallback, a cut-short inventory | pure analysis, handlers with faked loaders, and real rows through OAuth + HTTP (both scan caps included) |
| 6 | No handover document | this document |

Found by the developer in the first round, before the first candidate: a
scan that hit a cap still reported `missing_range` and
`chapter_in_package_unmapped` warnings that the unread rows could disprove;
they are withheld now (see above).

## Known limitations

- `catalog.episode.read` loads the whole episode row on every page, to
  compute `editorRevision` with the editor's own function. Measured in the
  first round on one 648,000-character package: about 41 ms per 12,000-unit
  page, 42 ms per 40,000-unit page; a typical chapter (about 6,300
  characters) in one page: 18 ms.
- The scan has no paging over episodes. A novel with more than 10,000
  episodes or 20,000 mapping rows gets an `incomplete` answer with the
  findings that are provable, never a complete one. Every page of findings
  re-runs the scan (about 38-50 ms for 3,012 episodes, first round).
- Cursors are not signed (the plugin convention). Safe because every page
  is re-proven from the database, but a cursor is not evidence of anything.
- Lists are offset pages, not a snapshot: rows inserted or deleted between
  two pages can shift what the next page holds.
- "A package does not open this chapter" is a fact about reader
  entitlement, not proof of a defect: a package sold as one row next to
  separately sold chapter rows is a state the scan cannot tell from a split
  whose mapping is missing. Hence a warning.
- Mapping rows are loaded by their `novelId`. The reader looks a chapter's
  mappings up by chapter id alone, so a mapping row whose `novelId`
  disagreed with its chapter's novel would be honored by the reader and not
  seen by this scan. The application's two writers (package split, upgrade
  quote) always stamp the package's novel id.
- The legacy sale-mode fallback cannot be stored in the current schema
  (`saleMode` is `NOT NULL`); it is covered with faked rows only.
- The first round's performance figures were measured before the R1
  correction. The correction does not change what the read tools execute;
  the scan's mapping step now looks chapters up by number instead of
  scanning the packages for each chapter.

## Notes for review - choices the developer made

1. Scope → tool: `catalog:read` for the novel and category tools,
   `episode:read` for episode list / detail / scan, `episode_content:read`
   for the text alone. None implies another.
2. `episode_content:read` returns paid episodes to an admin and to the
   novel's author: they are the content's owners, not readers.
3. A role other than admin / author is denied the whole catalog slice,
   including lists; `catalog.category.list` is not narrowed per author
   (categories are a reference list).
4. Order of the lists, and the projections: no description, cover, owner id
   or file reference in any list.
5. Missing ranges are counted from chapter 1 up to the last covered chapter
   (drafts do not count as coverage).
6. One JSON answer ceiling of 512 KB.

## Non-goals

No write tool over the catalog, no publish / unpublish, no price or sale-mode
change, no buyer-entitlement logic, no schema migration, no change to the
reader, the package split, the upgrade quote or the financial services.

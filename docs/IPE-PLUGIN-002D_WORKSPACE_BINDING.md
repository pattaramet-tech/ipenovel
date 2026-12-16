# IPE-PLUGIN-002D — Workspace Binding & Catalog Integration (local qualification)

| | |
|---|---|
| Branch | `feat/ipe-plugin-workspace-binding` |
| Worktree | `C:\ai-workspace\ipenovel-plugin-workspace-binding` |
| Base HEAD | `768ab29bc50c83abf0f0b40b766c6657ff647c64` (main, the merge of PR #187) |
| Candidate | `1e7ae5f01b0d78f0491dec4198ad232982e77658` (the first candidate of 002D; the evidence below is its qualification) |
| Migration | none - no table, column or index is added |
| Scope of the stop | Local qualification PASS, candidate commit, evidence for a review diff. At that stop nothing was pushed, merged or deployed; no OAuth credential and no production database was touched |

Every contract choice below is the developer's reading of the ticket: the ticket names no tool, no scope and no code. Section 6 lists each decision with the alternative that was not taken.

**A round followed this document.** IPE-PLUGIN-002D-R1 (`IPE-PLUGIN-002D-R1_ACCESS_HARDENING.md`) narrows what `workspace.binding.get` discloses: only an `active` binding carries the novel, a `paused` or `unlinked` binding answers its metadata with `novel: null`. Statements below that it changes are marked **R1** and describe the current behaviour.

## What 002D adds

Three tools - 38 become 41 - and one scope - 18 become 19. Nothing that existed changes: the 38 earlier tools are advertised byte for byte as before (section 7).

| Tool | Scope | Effect | Arguments | Answer |
|---|---|---|---|---|
| `workspace.binding.get` | `novel:read` | READ_ONLY | `workspaceId`, `novelId` | the pair's binding: `status` (`none`, `active`, `paused` or `unlinked`), `workspaceNovelId`, `version`, and - **R1:** for an `active` binding only - the novel summarized as `novel.get` summarizes it; for a `paused` or `unlinked` binding `novel` is `null`, for `none` every value is |
| `workspace.binding.bind` | `workspace:write` (new) | MUTATION | `workspaceId`, `novelId`, `idempotencyKey` | `workspaceNovelId`, `status: "active"`, `created`, `previousStatus`, `replayed` |
| `workspace.binding.unbind` | `workspace:write` | MUTATION | `workspaceId`, `novelId`, `idempotencyKey` | `workspaceNovelId`, `status: "unlinked"`, `replayed` |

A binding is one row of (Workspace, catalog novel) in `workspaceNovels` - the row every editorial row of that novel in that Workspace hangs on. Until now only the website could make one, and only a platform administrator. Through the plugin a novel could be created (`catalog.novel.create_draft`) and edited, and a Workspace's bound novel could be reviewed, but the two could never meet. These three tools are the missing link.

No tool publishes, unpublishes or deletes anything, and none edits a novel or an episode.

## 1. What a binding is, and what a bind writes

The website's `bindPublicationNovel` (`server/workspace/service.ts`) decides what a binding consists of. A plugin bind writes exactly the same rows:

- `workspaceNovels`: `(workspaceId, novelId)`, status `active`, version 1. The unique index `workspaceNovels_workspace_novel_unique` is what makes a second binding of the same pair impossible.
- one `workspaceReadOnlyBindings` row: the synthetic source `publication-novel:<novelId>`, `Synthetic source for <title>`, role `source`, sequence 1;
- five `workspaceMigrationRegistry` rows (`kanban`, `checker`, `ai_queue`, `export`, `publish`), owner `sheets`, cutover epoch 0, `changedBy` = the caller.

The novel row is not touched - binding is not publishing and not an edit. The integration suite proves it by comparing the whole `novels` row before and after (`workspaceBinding.integration.test.ts`, "a bind creates exactly the rows the website's bind creates").

The state machine is the website's:

| Before | `bind` | `unbind` |
|---|---|---|
| no row | creates it (`created: true`, `previousStatus: "none"`) | `CONFLICT BINDING_NOT_ACTIVE` |
| `active` | writes nothing (`created: false`, `previousStatus: "active"`) | `unlinked`, version + 1 |
| `unlinked` / `paused` | back to `active`, version + 1, **same row** - no second source, no second ownership | `CONFLICT BINDING_NOT_ACTIVE` |

An unbind closes the link and deletes nothing: the binding row, its source, its ownership, the Story Standards, the Novel Memory, the story data, the issues, the checkpoints and every draft stay. The editorial tools answer `NOT_FOUND` for that novel in that Workspace until it is bound again - and the knowledge is still there when it is (proved in the suite). **R1:** the status read no longer describes the novel either; it answers the binding's metadata with `novel: null`.

## 2. Authorization: two proofs, on locked rows

A binding write needs both, and each is decided on rows the transaction holds - never on the role a token was issued under:

1. **The Workspace.** It must be `active` and not deleted, and the caller's effective role in it must be **owner or editor** - the website's own rule for binding a publication novel (`canBindPublicationNovel` in `server/workspace/domain.ts`, which until now nothing called, because the website routes are administrator-only). The role is resolved the way every plugin policy resolves it: the owner by `ownerUserId`, otherwise an `active` membership row.
2. **The novel.** The catalog rule of 002B/002C (`server/authz/catalogAccess.ts`): an administrator may bind any novel, an author only the novels they own (`novels.authorUserId`), any other account has no catalog access.

Proof 2 is what keeps a binding from crossing accounts: a novel can only be moved by its own author or by an administrator, and only into a Workspace the mover owns or edits.

| Caller | Effective role in the Workspace | The novel | `bind` / `unbind` | `workspace.binding.get` (R1: the novel only while the binding is `active`; a closed binding answers its metadata with `novel: null`) |
|---|---|---|---|---|
| the Workspace's owner | owner | own (author) / any (admin) | allowed | the binding |
| a member | editor | own (author) / any (admin) | allowed | the binding |
| a member | reviewer, viewer | any | protocol denial `WORKSPACE_FORBIDDEN` | the binding |
| a member whose account is a plain `user` | owner or editor | any | protocol denial `CATALOG_FORBIDDEN` | the binding |
| an author | owner or editor | another author's novel, or a novel without an author | `NOT_FOUND` | the binding |
| anybody | not a member, or the Workspace is unknown, suspended or deleted | any | `NOT_FOUND` | `NOT_FOUND` |

Refusals follow the plugin's existing shapes:

- `NOT_FOUND` - in band, the fixed text - for an invisible Workspace and for a novel that is not the caller's. The two are the same bytes on the wire (proved).
- `WORKSPACE_FORBIDDEN`, `CATALOG_FORBIDDEN` - a protocol-level denial whose `data.reason` is that fixed token.
- `CONFLICT IDEMPOTENCY_CONFLICT`, `CONFLICT BINDING_NOT_ACTIVE` - in band, with the code.

The Workspace is decided first. A reviewer or viewer therefore gets the same `WORKSPACE_FORBIDDEN` whether the novel they name exists, is theirs, or is somebody else's: a low-grade member learns nothing about novels (proved).

The status read has no catalog rule, by design. It answers for any pair in a Workspace the caller can see, exactly as `novel.list` and `novel.get` answer for that Workspace's actively bound novels. A pair without a binding row answers `none` with no novel data, so it tells a nonexistent novel and an unbound one apart in nothing. **R1:** it summarizes the novel only for an actively bound pair; for a `paused` or `unlinked` binding it answers the binding's metadata with `novel: null`, so a novel that left the Workspace's scope leaves its name behind nowhere in that Workspace.

Every refusal of a binding write leaves an audit record - the tool and one fixed reason, never an id, a key or a message - the way a refused 002C write does (`auditRefusedWrite` in `protocol.ts`).

## 3. Idempotency

The 002C write ledger (`pluginCatalogWriteRequests`) is reused; that is why there is no migration. A key's namespace is (account, OAuth client, tool, key); the ledger row commits in the same transaction as the write.

- same key, same arguments: the first answer again, `replayed: true`; nothing is written;
- same key, other arguments the caller may use: `CONFLICT IDEMPOTENCY_CONFLICT`;
- a key belongs to one tool and to one client: the same string under another tool or another client is a new write.

Authorization runs before the replay, as in 002C. So a key reused with arguments the caller may **not** use is refused by the authorization - the ordinary `NOT_FOUND` - and is never reported as a conflict: the conflict would say the first call's arguments were different, which is a fact about a write the caller is no longer allowed to make.

## 4. Concurrency

Every binding write is one transaction with a fixed lock order:

```
actor row  →  the binding pair  →  the Workspace row  →  the membership row  →  the novel row
```

The first four are the order the publish flow already takes (`assertStageCreatorAuthorityLocked` in `server/workspace/publishLockOrder.ts`: user, workspace novel, workspace, membership); the novel row follows, where the publish flow continues with its episode rows. A binding write and a publish of the same binding, a membership change, a role downgrade or a catalog write can therefore only wait on each other in one direction.

The hard case is a **first** bind: there is no row to lock. The transaction runs at **READ COMMITTED**, where a locking read of a missing row takes no gap lock (the other plugin writes run at the default REPEATABLE READ). Two first binds of one pair then cannot deadlock on a gap:

1. both read "no binding";
2. the first insert takes the row; the second waits on the unique index until the first commits;
3. the second is refused with a duplicate key, the whole transaction is rolled back, and it **runs again** - and now finds the row under its lock: `created: false`, `previousStatus: "active"`.

A refused insert or a deadlock reruns the transaction at most `WORKSPACE_BINDING_WRITE_MAX_ATTEMPTS` (3) times; nothing of a failed run is committed. The unique index is the last line behind "no duplicate binding".

A writer that takes no lock at all lands the same way. The website's bind is such a writer: the suite holds the plugin's transaction open after it has read "no binding", lets the website's `bindPublicationNovel` commit the same pair, and then lets the plugin's transaction continue. It is refused by the index, runs again, and answers `created: false` with exactly one binding on the table.

## 5. The integrated editorial workflow

The ticket's six steps, and the tools that run them. Steps 1 and 3-6 existed before 002D; step 2 is what it adds. The suite runs all six in order on one link, on a novel the plugin created itself (`workspaceBinding.integration.test.ts`, "runs the six steps in order on one link").

| Step | Tools |
|---|---|
| 1. find or create the novel | `catalog.novel.list` / `catalog.novel.get`; `catalog.novel.create_draft` |
| 2. bind it to the Workspace | **`workspace.binding.get`** (is it bound?), **`workspace.binding.bind`** |
| 3. the manuscript and its chapter data | `catalog.episode.list` / `get` / `read`, `catalog.episode.scan` |
| 4. continuity | `continuity.scan` over the bound novel; `catalog.episode.scan` over its drafts' numbering |
| 5. Novel Memory, story data, review checkpoint | `story_standards.set`, `novel_memory.set`, `story_data.upsert`, `issue.log`, `review_checkpoint.set` - and their reads |
| 6. draft episodes, under the link's permission | `catalog.episode.batch_create_drafts`, `catalog.episode.update_draft` |

What the workflow does **not** do, and 002D did not add:

- it does not publish. No tool name on the link contains "publish" (asserted in the suite), and a bind does not change `novels.publicationStatus`.
- it does not edit a published episode. The 002C guard is untouched: an episode that was published answers `CONFLICT EPISODE_NOT_DRAFT` whatever revision is sent (asserted in the suite on a published fixture episode).
- it does not turn catalog episodes into editorial episode packs. A novel created and bound through the plugin has catalog episodes, not `workspaceEditorialWorkItems`, so the pack-addressed tools (`pack.list`, `chapter.list`, `chapter.read`, `draft.edit`, `checker.run`) have nothing to address on it until Writer Studio stages its episodes - the website's flow, outside this ticket. The manuscript is reached through the catalog tools.

## 6. Decisions taken where the ticket left room

Each is the developer's reading. The lead has approved none of them.

1. **Three tools, named `workspace.binding.get` / `bind` / `unbind`.** The ticket named none. They sit with `workspace.list` / `get` and `novel.list` / `get` and duplicate nothing: `novel.list` lists actively bound novels only, and cannot tell an unlinked binding from one that was never bound.
2. **A nineteenth scope, `workspace:write`, for the two writes; the read under `novel:read`.** Least privilege: a client consented for catalog drafts does not gain the power to change a Workspace's scope, and a client that wants only bindings does not need the catalog writes. The alternative not taken was to put the writes behind `catalog:write`, which would have spared existing clients a scope upgrade at the price of a wider scope. The cost of the decision is real: a client registered before this release holds 18 scopes and must have `workspace:write` added to its `allowedScopes` by an operator and be re-consented before it can bind - the registration script accepts the scope for new clients only, and the authorize endpoint answers `invalid_scope` for it until then (both asserted).
3. **Two proofs for both writes, the same for `bind` and `unbind`.** The alternative not taken was to let a Workspace's owner unbind any binding in it without the catalog proof. One rule is easier to state and to audit. The consequence is in section 10: a binding that an editor who has since left put into a Workspace can be removed only by an administrator or by the novel's author.
4. **"Duplicate binding" means the same pair.** A novel may be actively bound in several Workspaces at once, as on the website; the unique index is per (Workspace, novel). The alternative not taken was to refuse a second Workspace for a novel that is bound elsewhere, which the website does not do and which would fork the two surfaces.
5. **A bind of an already active pair succeeds** with `created: false` rather than answering a conflict. The goal of the call - "this novel is in that Workspace" - is reached and nothing was written; the website's bind answers the same way (`created: false`).
6. **An unbind of a pair that is not actively bound is a conflict**, `BINDING_NOT_ACTIVE`, rather than the website's `NOVEL_NOT_FOUND`. The caller has already proved both the Workspace and the novel, so the answer reveals only the state of the caller's own Workspace.
7. **The 002C ledger is reused** (decision recorded in section 3) instead of a new binding ledger table, which would have needed a migration and entries in the five data-classification lists.
8. **READ COMMITTED for the binding write, and a rerun after a refused insert** (section 4). The alternative not taken was REPEATABLE READ with deadlock retries only: two first binds of one pair then deadlock on the gap lock by construction, and the victim count grows with the number of racers.
9. **The binding is written in the Workspace module, once.** `server/plugin` may import a Workspace service only as `../../workspace/<name>.service` (the isolation static test), so the lock order and the rows of a new binding live in `server/workspace/novelBindingAccess.service.ts`, and the plugin module calls them. The static test now also asserts that the plugin's write module writes no binding table of its own.
10. **The website's `bindPublicationNovel` / `unbindPublicationNovel` are not changed.** They still work on a binding the plugin made and the other way round (proved both ways). They still take no lock - see finding 1 in section 9.
11. **No migration.** The unique index prevents the duplicate; the ledger takes the keys; no column records who bound a novel, because `workspaceMigrationRegistry.changedBy` already does for a new binding.
12. **Not added, because the ticket does not ask for it:** creating, renaming, deleting a Workspace; managing members; publishing; editing a published episode; converting catalog episodes into packs.
13. **A one-shot test barrier** (`workspaceBindingWriteBarrier` in `bindingWrite.ts`) lets the suite interleave the website's unlocked bind inside the plugin's transaction. Production never sets it; it follows `publishLockBarrier` in the publish flow.
14. **`displayName` is cut to the column's 500 characters.** The website's sentence is kept for every title that fits; a title longer than 479 characters would make the website's own insert fail.
15. **A refused binding write is audited** like a refused catalog draft write.

## 7. Evidence

Everything below ran locally on throwaway Docker databases - MySQL 8.0.46 (the CI MySQL job's image), MySQL 8.4.11 and MariaDB 11.4.14 - on the working tree this commit contains (`dirty-files=29` at the start and at the end of every run, no edit during a run). Nothing was pushed.

### The plugin integration step alone - the gate's own load

The PR gate runs `server/plugin` - 13 files since this round - with the job's other steps before it, not beside it. Each row: a fresh prepared database, one engine at a time, nothing else running.

| Engine | Plugin integration step | Entitlement / financial fingerprint | Plugin unit step |
|---|---|---|---|
| MySQL 8.0.46 | 13 files, 365 tests - PASS (193 s) | unchanged, 16 lines | 17 files, 339 tests - PASS |
| MySQL 8.4.11 | 13 files, 365 tests - PASS (206 s) | unchanged | 17 files, 339 tests - PASS |
| MariaDB 11.4.14 | 13 files, 365 tests - PASS (202 s) | unchanged | 17 files, 339 tests - PASS |

### The gate's database-writing steps in order, then the plugin step

A gate job runs all of its database-writing steps on ONE database, so the step under test was replayed behind them, in the job's own order (the standing lesson of 002C-R3A). Three engines ran as parallel lanes, which loads this machine far more than the gate's runner is loaded.

| Engine | Profile | The steps before | Plugin step | Fingerprint | Full Workspace after | Unit |
|---|---|---|---|---|---|---|
| MySQL 8.0 | `verify` order | 9 steps, all PASS | 13 / 365 PASS | unchanged | 35 / 107 PASS | 17 / 339 PASS |
| MySQL 8.0 | `collider` | authorSettlements 1 / 13 | 364 / 365 \* | unchanged | 35 / 107 PASS | 17 / 339 PASS |
| MySQL 8.4 | `verify` order | 9 steps, all PASS | 13 / 365 PASS | unchanged | 35 / 107 PASS | 17 / 339 PASS |
| MySQL 8.4 | `collider` | authorSettlements 1 / 13 | 364 / 365 \* | unchanged | 35 / 107 PASS | 17 / 339 PASS |
| MariaDB 11.4 | `verify-mariadb` order | 4 steps, all PASS | 364 / 365 \* | unchanged | 31 / 35 files \*\* | 17 / 339 PASS |
| MariaDB 11.4 | `collider` | authorSettlements 1 / 13 | 364 / 365 \* | unchanged | 31 / 35 files \*\* | 17 / 339 PASS |

\* The one failure in each of these four runs is the same pre-existing test of 001E - `continuity.scan`, "R1: a pack too big for one call is continued with a cursor…" - which checks that one bounded call takes less than 15 s. It measured 15.2 s, 15.5 s, 15.9 s and 16.1 s while the two other lanes were running their heavy steps. Alone (the table above) it passes on every engine. 002D changes no line of that suite and none of the scan it runs. Every other test of the step passed in all six runs, the new suite included.

\*\* The same four files on MariaDB every time - the next table.

The `verify` order: artifact-contract (2 files / 14 tests), first event (1 / 3), notification delivery (2 / 31), timestamp lifecycle (1 / 2), Full Workspace (35 / 107), author registration and approval (11 / 64), Package Split bounded inventory (1 / 8), Package Split lifecycle (3 / 94), chapter-editor gate (1 / 1). The `verify-mariadb` order: notification delivery, author registration and approval, Package Split bounded inventory, Package Split (4 / 132).

### Is the MariaDB Full Workspace failure this round's?

| On MariaDB 11.4.14: the four files, each side from a fresh database | Files | Tests |
|---|---|---|
| BASE `768ab29b` (exported with `git archive`, no worktree) | 4 failed | 5 failed, 40 passed (45) |
| candidate | 4 failed | 5 failed, 40 passed (45) |

The same five tests fail on both: `authorEditorial.boardReconcile` (1), `authorEditorial.columnGuard` (2), `authorEditorial.publishedGuard` (1), `editorialPublish.lockOrder.r6a` (1). They read `performance_schema.data_lock_waits`, which MariaDB does not have, and compare a foreign key's `DELETE_RULE`, which MariaDB reports as `RESTRICT` where MySQL says `NO ACTION`. On MySQL 8.0 and MySQL 8.4 all 35 files / 107 tests pass. This round adds functions to `novelBindingAccess.service.ts` and changes none that existed.

### The suites of this ticket

| Suite | Tests | What it proves |
|---|---|---|
| `server/plugin/mcp/bindingHandlers.test.ts` (new, unit) | 15 | tools/list's shape for the three tools; the scope gate before anything is read; the read's answers; a refusal by code only, never a message; the audit record of each refusal; arguments validated before any write |
| `server/plugin/workspaceBinding.integration.test.ts` (new) | 27 | sections 1-5 above, through the real OAuth flow and HTTP transport against a real database, in the order: the rows of a binding, the pair bound once, idempotency, unbind and rebind, the status read, the refusals, the byte-identical `NOT_FOUND`, the administrator's path, the role as it is at the call, eight concurrent first binds, eight retries of one key, six parallel binds, the website's bind in flight, the scope challenge, the `invalid_scope` of an old client, the discovery documents and tools/list, agreement with the website in both directions, the six-step workflow, the financial fingerprint |
| the 16 earlier plugin unit files | 324 | the pins moved from 38 tools / 18 scopes to 41 / 19; otherwise untouched |
| the 12 earlier plugin integration files | 338 | the six 002C catalog draft suites, 001E intelligence, 001D editorial, the tenant reads and the OAuth flow: the pins moved; otherwise untouched |

### Backward compatibility of the advertised surface

`tools/list` and the scope inventory of the base commit - dumped from a `git archive` export, no server and no database - were compared with the candidate's:

```
base tools=38 candidate tools=41 kept byte-for-byte=38 added=["workspace.binding.get","workspace.binding.bind","workspace.binding.unbind"] removed=0 scopes 18->19 (added ["workspace:write"])
RESULT   BACKWARD COMPATIBLE
```

Every base tool is the same JSON object in the same position; the three new ones follow; the scope inventory grew at its end; the seven scopes that changed data before still do and no `:read` scope does.

### Static checks

| Check | Result |
|---|---|
| `pnpm check` (tsc, production code) | exit 0, 0 errors (46 s) |
| type-check of the tests, through a temporary tsconfig (the 17 test files this round touched or added, and the two test helpers; `pnpm check` excludes `*.test.ts`) | 8 errors, **0 on a line this round changed** - all on lines identical to HEAD: `isolation.static.test.ts` 44 and 127, `routes.edge.test.ts` 36, `pluginOauthFlow.integration.test.ts` 150, 185, 296, 320, 648 |
| `tools/list` and the scopes, base against candidate | backward compatible (the section above) |
| `pnpm build` (with the gate workflow's `VITE_PAYMENT_QR_IMAGE_URL`) | exit 0 (19 s): vite built 2,654 modules into `dist/public`; the server bundle and the migration runner into `dist/index.js` and `dist/migrate.mjs` |
| `pnpm test:e2e:typecheck` | exit 0, 0 errors |
| `pnpm test:gate` (the full unit gate against the baseline snapshot) | **PASS** (576 s): 7,756 tests in 611 files, 7,318 passed, 215 failed - every one inside the 226 known baseline failures; new failures 0, collection errors 0, failure-to-skip conversions 0. Before this round the gate ran 7,736 tests in 610 files: the 20 more are this round's unit tests. `docs/test-baseline-snapshot.json` is not changed |
| whitespace and encoding of the diff | `git diff --check` clean; no U+FFFD in any changed file |

### Failures seen, and what each was

1. **Round 1 of the lanes: 7 tests in 5 integration files** pinned 38 tools or 18 scopes. The unit suites' pins had been moved first; the integration suites carry the same pins. Moved the same way (17 exact replacements in 5 files), then every lane ran again - the tables above are that second round. Round 1 is otherwise identical to it: every other step green, fingerprints unchanged.
2. **The 001E time bound under three parallel lanes** (\* above): 2 of 6 plugin steps in round 1, 4 of 6 in round 2, 0 of 3 alone.
3. **MariaDB's four Full Workspace files** (\*\* above): the base's.
4. **The new integration suite's own first runs**: 7, then 3, then 1 of its tests failed before it passed. All were mistakes in what the test expected or passed, none in the code under test - among them one that confirmed a rule rather than breaking it: a key reused with arguments the caller may not use is refused by the authorization (`NOT_FOUND`), not reported as a key conflict (section 3). No production line changed after the first run of the suite.

## 8. Reading the diff

29 files, +2509 / -55. Production code is twelve of them; the rest is tests.

| File | + / - | What to read there |
|---|---|---|
| `server/plugin/controlPlane.ts` | +50 / -1 | the scope, the three capabilities and their descriptions, the consent copy of the scope, the enable list |
| `server/workspace/novelBindingAccess.service.ts` | +225 / -2 | the binding core: the lock-order comment, `lockWorkspaceNovelPair`, `lockWorkspaceBindingAccess`, `activateWorkspaceNovelBinding`, `unlinkWorkspaceNovelBinding` |
| `server/plugin/mcp/bindingWrite.ts` (new) | +266 | the two writes: one transaction, the two proofs, the idempotency boundary, the rerun after a refused insert |
| `server/plugin/mcp/bindingHandlers.ts` (new) | +120 | the three handlers and the code-only refusal mapping |
| `server/plugin/mcp/binding.ts` (new) | +63 | the strict argument schemas, and tools/list's inputSchema derived from them |
| `server/plugin/mcp/protocol.ts` | +55 / -3 | the dispatch entries, the deps field, the audit of a refused binding write |
| `server/plugin/store.ts` | +47 | `findPluginWorkspaceBinding`, the status read |
| `server/plugin/contracts.ts` | +43 | the three answer types |
| `server/plugin/catalogDraftWrite.ts` | +8 / -3 | `accepted` and `WriteIdentity` exported for the binding writes - no logic change |
| `server/plugin/mcp/catalogDraft.ts` | +7 | the idempotency-key schema exported - no change |
| `server/plugin/oauth/routes.ts` | +2 | the deps wiring |
| `scripts/plugin-register-oauth-client.mjs` | +6 / -6 | the new scope, for new clients |
| `drizzle/schema.ts` | +3 | a comment: the ledger is shared with the binding writes |
| `server/plugin/mcp/bindingHandlers.test.ts` (new) | +365 | the unit suite |
| `server/plugin/workspaceBinding.integration.test.ts` (new) | +1112 | the integration suite |
| 9 unit files, 5 integration files | +131 / -34 | the pins: 38 / 18 to 41 / 19 |

Read in this order: `controlPlane.ts` (what is offered), `novelBindingAccess.service.ts` (what a binding is and how it is locked), `bindingWrite.ts` (who may write it and when a write runs again), `bindingHandlers.ts`, then the two suites.

## 9. Findings reported, not fixed

These are outside the ticket.

1. **The website's bind takes no lock.** `bindPublicationNovel` reads the pair, then inserts it, in a transaction without a `FOR UPDATE`; two concurrent first binds by the website race on the unique index and the loser gets a raw duplicate-key error. The plugin is safe against it (section 4). The functions this round added to `novelBindingAccess.service.ts` are what the website's two functions would call to close it; routing the website through them would need the Full Workspace suite behind it and was not part of this ticket.
2. **`deleteWorkspace` is not atomic.** It counts the active bindings in one statement and archives the Workspace in another, with no transaction: a bind that commits between the two leaves an archived Workspace with an active binding. Unchanged by 002D.
3. From earlier rounds and still open: `authorSettlements.integration` leaves 5,000 purchase rows and `authorPayouts.integration` assumes fewer than 100 authors in the whole database.

## 10. Known limitations

- **A binding left by a departed editor** (decision 3): only an administrator or the novel's author can unbind it. A Workspace owner who is neither gets `NOT_FOUND`.
- **A novel bound through the plugin has no episode packs** (section 5): the pack tools do not apply to it until Writer Studio stages episodes.
- **A paused binding cannot be unbound** - the website's rule too; it has to be bound again (back to `active`) first. Nothing in the repository sets a binding to `paused` today.
- **The scope upgrade is an operator step** (decision 2): existing OAuth clients do not see the two writes until their allowlist is widened and the account re-consents. Until then the tools answer the in-band `INSUFFICIENT_SCOPE` challenge naming `workspace:write`.
- **The status read shows a Workspace's binding history to every member**, including its viewers: that a binding row exists for a novel id the caller itself names, and its status. **R1:** not which novel it is any more - a closed binding answers no title, slug or status, where the first candidate did. Before 002D a member saw only the active bindings.
- **One token, one Workspace**: the binding tools are addressed by `workspaceId`; there is no "default Workspace", and none was asked for.

## 11. What a pull request and a deployment will touch

- A pull request runs the four PR checks; the plugin suites are part of `verify` and `verify-mariadb` (`server/plugin`, now 13 files). This round replayed both jobs' database-writing steps in order before the plugin step on every engine (section 7), because a gate job runs all of them on ONE database.
- No migration, so a deployment has no database step for this change.
- After the deploy, an operator widens a client's `allowedScopes` by the same single `UPDATE` pattern as the 002C scopes (R4's operator toolkit), and the account re-consents. The discovery documents then advertise 19 scopes.

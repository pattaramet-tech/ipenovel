# IPE-PLUGIN-002D-R1 — Access Hardening (local qualification)

| | |
|---|---|
| Branch | `feat/ipe-plugin-workspace-binding` |
| Worktree | `C:\ai-workspace\ipenovel-plugin-workspace-binding` |
| Base HEAD | `768ab29bc50c83abf0f0b40b766c6657ff647c64` (main, the merge of PR #187 - unchanged when this round ended) |
| Candidate | this commit, on top of the first candidate `1e7ae5f01b0d78f0491dec4198ad232982e77658` |
| Migration | none - no table, column or index is added |
| Scope of the stop | Local qualification PASS, candidate commit, push, a draft pull request into main, GitHub CI watched. Nothing was merged or deployed; no OAuth credential, no real data and no payout was touched |

The ticket asked for one behavioural change and its proof: `workspace.binding.get` must stop disclosing a novel whose binding is closed, with tests for account isolation, viewer access, unbind, rebind and for access that changed after the OAuth token was issued; the 38 earlier tools, the scopes, durable idempotency and financial integrity stay as they are; then a candidate commit, a push and a draft pull request.

The design and the evidence of the feature itself are in `IPE-PLUGIN-002D_WORKSPACE_BINDING.md`. This document is only the round.

## 1. The disclosure, and its closure

Before this round the status read summarized the novel for every status. A member of a Workspace could therefore read the title, the slug and the current publication and story status of a novel that had been unbound from that Workspace - including the novel of an author who is not a member, bound there once by an administrator and since unbound. An unbind took the novel out of the Workspace's editorial scope, but its name stayed readable there.

| Binding status | First candidate `1e7ae5f0` | Now |
|---|---|---|
| `none` | the pair with nulls, `novel: null` | unchanged |
| `active` | the binding and the novel (title, slug, publicationStatus, storyStatus) | unchanged |
| `paused` | the binding **and the novel** | **the binding only, `novel: null`** |
| `unlinked` | the binding **and the novel** | **the binding only, `novel: null`** |

"The binding" is its metadata: `workspaceId` and `novelId` - both from the call itself - `workspaceNovelId`, `status` and `version`.

The closure is made in two places, so that neither depends on the other:

1. **The binding read selects no column of the novel** (`findPluginWorkspaceBinding` in `server/plugin/store.ts`). Its only join on `novels` asks that the novel exists, as before, so a pair whose novel is gone still answers `none`.
2. **The handler reads the novel only for an `active` binding**, through the read model `novel.get` itself uses (`findPluginWorkspaceNovel`), which requires an active binding and a visible Workspace in its own right. For a closed binding the novel is not looked up at all: there is nothing to strip afterwards, and no later edit of the read can bring a column back by accident. The handler's rule is pinned by a unit test with fakes, where the novel read would return the novel if it were called.

Every other read that reaches a novel through its binding - the editorial tools - already required an `active` binding (the 002D suite proves that `novel.get`, `novel.list` and `novel_memory.get` answer `NOT_FOUND` after an unbind; this round adds `story_standards.get`, `story_data.list`, `issue.list` and `review_checkpoint.get`). So after an unbind nothing in the plugin describes the novel to that Workspace any more: the status read gives the binding's metadata and the editorial reads answer `NOT_FOUND`. The catalog tools still describe the novel to whoever the catalog rule admits - its author, an administrator - as they always did: that access never depended on the binding.

One more row carries a novel's name: the synthetic source of a binding, whose display name is `Synthetic source for <title>`. No plugin source reads that table (`workspaceReadOnlyBindings` appears in no file under `server/plugin`). Of the plugin's Workspace-side reads, only the read models that require an active binding - the novel read models and the pack reads of `store.ts` - select a column of `novels`; the catalog tools read `novels` under the catalog rule, which never depended on the binding. The name cannot return through a side door.

## 2. The contract

Two descriptions change; nothing else in the advertised surface does.

`workspace.binding.get`, the sentence that carries the change:

> The novel itself - title, slug, publicationStatus and storyStatus, summarized as novel.get summarizes it - comes with an ACTIVE binding only. For 'unlinked' and 'paused' novel is null: a closed binding is no longer the Workspace's to show, so no title, slug or current status of that novel is disclosed here; a novel that is in your catalog scope is described by catalog.novel.get.

`workspace.binding.unbind`, one clause added to what the editorial tools answer after an unbind:

> … and workspace.binding.get no longer describes the novel - its answer is the binding's metadata with novel null.

Unchanged: 41 tools, 19 scopes, every name, every position in `tools/list`, every `inputSchema`, every `securitySchemes`, and every answer shape - `novel` was nullable from the first candidate. Against main the 38 earlier tools are advertised byte for byte; against the first candidate only the two descriptions above differ (section 5).

A unit test pins the words of the contract to the code, so a later edit cannot silently drop the promise.

## 3. Tests

### Unit - `server/plugin/mcp/bindingHandlers.test.ts` (15 tests become 19)

| Test | What it pins |
|---|---|
| tells the model what a closed binding discloses | the advertised text of `get` states that the novel comes with an ACTIVE binding only, that `novel` is null for 'unlinked' and 'paused', that no title, slug or current status is disclosed, and where a novel of the caller's own is described; the text of `unbind` says that `get` no longer describes the novel |
| a closed binding answers metadata and `novel: null` - once for `unlinked`, once for `paused` | with a binding read that returns the metadata and a novel read that would return the novel: the answer is `{ workspaceId, novelId, workspaceNovelId, status, version, novel: null }`, the novel read is **never called**, and the wire carries none of title, slug, publicationStatus, storyStatus |
| an active binding whose novel the read model does not return | `novel: null` under the status `active` - closed or hidden between the two reads - never a summary from another source |
| a binding that was never bound | the `none` answer unchanged, and the novel read never called |
| an active binding (updated) | the novel comes from the novel read, called once with the validated arguments and the account of the token |

### Integration - `server/plugin/workspaceBinding.integration.test.ts` (27 tests become 34)

Every call goes through the real OAuth flow and the real HTTP transport against a real database. The tokens are the ones issued in the suite's `beforeAll`, before any change of access below.

| Test | What it proves |
|---|---|
| active → unlinked → paused → bound again, for six member grades (owner, editor, reviewer, viewer, an editor without catalog access, an administrator who is an editor) | `active`: every grade reads the novel. `unlinked`: every grade reads the binding's metadata with `novel: null`, and the raw response contains neither the title, the slug nor a status of the novel. `paused`: the same. Bound again: the same row is active and every grade reads the novel again. With the binding closed, six editorial reads answer `NOT_FOUND` and `novel.list` no longer lists the novel |
| a closed binding is nobody else's business | the novel of an author outside the Workspace, bound by an administrator and unbound: every member learns only that a binding row exists; the novel's own author, who is not a member, gets the same `NOT_FOUND` bytes as for a Workspace that does not exist - not even the existence of the binding; the catalog rule still keeps the novel from the members, and leaves it with its author |
| the token issued BEFORE a change of membership | demoted to viewer: the same token still reads (the novel while active, the metadata when closed) and `bind` / `unbind` answer `WORKSPACE_FORBIDDEN`. Suspended, invited, removed: the same token reads `NOT_FOUND` and writes `NOT_FOUND`. Restored to editor: the same token writes again |
| the other way round | a viewer's token, used after the viewer was promoted to editor: binds, reads, unbinds. After the demotion: the write is refused again and the read is a viewer's read. A suspended Workspace answers even its owner `NOT_FOUND` until it is active again |
| a novel that changed hands | the novel becomes another author's after the token was issued: its former author - still an editor of the Workspace - can no longer bind or unbind it (`NOT_FOUND`), and once the binding is closed reads its metadata only, here and in the catalog |
| an idempotency key outlives the server | `bind` with a key, then a new server process on the same database: the same key is a replay of the first answer (`replayed: true`), one binding row, one ledger row. The same for `unbind` across another restart; and the key still means one set of arguments (`CONFLICT IDEMPOTENCY_CONFLICT` with another novel, nothing bound) |
| a retry of the bind's key after the unbind | the replay is the first answer again and writes nothing: the binding stays `unlinked`. No answer of a binding write names the novel |

### The negative control

The tests were run against the code of the first candidate as well: with `store.ts` and `bindingHandlers.ts` at `1e7ae5f0`, 6 of the 7 tests that assert the closure fail - all but the restart test, which is not about disclosure. With the code of this round all 34 pass on MySQL 8.0.46, MySQL 8.4.11 and MariaDB 11.4.14.

## 4. Decisions where the ticket left room

Each is the developer's reading. The lead has approved none of them.

1. **Only a closed binding is closed.** The ticket names `paused` and `unlinked`. An `active` binding still carries the novel for every member grade, as `novel.list` and `novel.get` carry it - including a novel of an author outside the Workspace that an administrator bound there on purpose. That is what a binding means on the website: the Workspace's editorial scope. The alternative not taken was to apply the catalog rule to the status read for active bindings too, which would hide from a Workspace's editors a novel they are editing there.
2. **`none` is unchanged.** It never carried a novel.
3. **The novel is read in a second query, not by a conditional join.** The alternative was one query whose join on `novels` carries `workspaceNovels.status = 'active'`. The second query reuses `novel.get`'s own read model, so the novel of an active binding is summarized by exactly the code that summarizes it there, and the unit test can prove that the read never runs for a closed binding. The cost is one more round trip for an active binding.
4. **A closed binding discloses `workspaceNovelId` and `version`.** They were in the first candidate's answer, and the ticket asks for "binding metadata". Both are facts about the Workspace's own row; neither names the novel.
5. **An active binding whose novel cannot be read answers `novel: null`**, not an error. It happens only if the binding is closed, or the caller's access to the Workspace ends, between the two reads of one call. The answer then fails closed.
6. **A replay stays the first answer.** A `bind` retried with its own key after an unbind answers what the first call answered, marked `replayed: true` - `status: "active"`, although the binding is now `unlinked` - and writes nothing, so the retry never reopens the binding (proved). That is the ledger's contract since 002C: "the first answer again". The status read is where the current state is learned. The alternative not taken was to answer the current state from a replay, which would make a replay indistinguishable from a fresh read and break the contract of the two catalog write tools with it.
7. **The contract points the model at `catalog.novel.get`** for a novel that a closed binding no longer describes. That read applies the catalog rule, so the pointer gives nobody an access they do not already have.

## 5. Evidence

Everything below ran locally on throwaway Docker databases - MySQL 8.0.46 (the CI MySQL job's image), MySQL 8.4.11 and MariaDB 11.4.14 - on the working tree this commit contains: the eight files of this round, `dirty-files=8` at the start and at the end of every database run, no file edited while a run was in flight.

### The plugin integration step alone - the gate's own load

The PR gate runs `server/plugin` - 13 files since the feature - with the job's other steps before it, not beside it. Each row: a fresh prepared database, one engine at a time, nothing else running.

| Engine | Plugin integration step | Entitlement / financial fingerprint | Plugin unit step |
|---|---|---|---|
| MySQL 8.0.46 | 13 files, 372 tests - PASS (125 s) | unchanged, 16 lines | 17 files, 343 tests - PASS |
| MySQL 8.4.11 | 13 files, 372 tests - PASS (111 s) | unchanged | 17 files, 343 tests - PASS |
| MariaDB 11.4.14 | 13 files, 372 tests - PASS (105 s) | unchanged | 17 files, 343 tests - PASS |

### The gate's database-writing steps in order, then the plugin step

A gate job runs all of its database-writing steps on ONE database, so the step under test was replayed behind them, in the job's own order (the standing lesson of 002C-R3A). Three engines ran as parallel lanes.

| Engine | Profile | The steps before | Plugin step | Fingerprint | Full Workspace after | Unit |
|---|---|---|---|---|---|---|
| MySQL 8.0 | `verify` order | 9 steps, all PASS | 13 files / 372 tests PASS | unchanged | 35 / 107 PASS | 17 / 343 PASS |
| MySQL 8.0 | `collider` | authorSettlements 1 / 13 | 13 / 372 PASS | unchanged | 35 / 107 PASS | 17 / 343 PASS |
| MySQL 8.4 | `verify` order | 9 steps, all PASS | 13 / 372 PASS | unchanged | 35 / 107 PASS | 17 / 343 PASS |
| MySQL 8.4 | `collider` | authorSettlements 1 / 13 | 13 / 372 PASS | unchanged | 35 / 107 PASS | 17 / 343 PASS |
| MariaDB 11.4 | `verify-mariadb` order | 4 steps, all PASS | 13 / 372 PASS | unchanged | 31 / 35 files \*\* | 17 / 343 PASS |
| MariaDB 11.4 | `collider` | authorSettlements 1 / 13 | 13 / 372 PASS | unchanged | 31 / 35 files \*\* | 17 / 343 PASS |

The entitlement / financial fingerprint (CHECKSUM of ten tables plus row counts, 16 lines) was unchanged across the plugin step in all six runs. In the first round the same lanes under three-way load tripped the 001E `continuity.scan` time bound in four of six plugin steps; in this round's six runs the step passed 372 of 372 each time.

\*\* The same four files as on the base - `authorEditorial.boardReconcile`, `authorEditorial.columnGuard`, `authorEditorial.publishedGuard`, `editorialPublish.lockOrder.r6a` - five tests that read `performance_schema.data_lock_waits`, which MariaDB does not have, or compare a foreign key's `DELETE_RULE`, which MariaDB reports as `RESTRICT` where MySQL says `NO ACTION`. They fail identically on `768ab29b` (the first round's document proves it with a base export), and this round changes nothing under `server/workspace`. `verify-mariadb` does not run them.

### The verify job's static steps, in the job's order

| Check | Result |
|---|---|
| plugin unit step, worded as the workflow words it (`server/plugin` + `episodeFirstPublishedAt.static` + `episodeDraftMutationGuard`) | 19 files / 380 tests - PASS |
| `pnpm check` (tsc, production code) | exit 0, 0 errors |
| type-check of the tests, through a temporary tsconfig (the 17 test files the feature touched or added, and the two test helpers) | 8 errors, **0 on a line this round changed** - the same pre-existing lines as in the first round |
| `tools/list` and the scopes, main against this round | 38 tools byte for byte, 3 appended, 18 → 19 scopes - backward compatible |
| `tools/list` and the scopes, the first candidate against this round | 41 tools identical but for the two descriptions above; 19 → 19 scopes |
| `pnpm test:e2e:typecheck` | exit 0 |
| production build with the job's variables, then the E2E authentication session matrix (a local production server on the disposable MySQL 8.0 database) | exit 0 - 39 checks ok, 0 FAIL (87 s) |
| artifact-contract build qualification (three builds) | every check passed |
| `pnpm test:gate` (the full unit gate against the baseline snapshot) | **PASS** (584 s): 611 files, 7,760 tests, 7,322 passed, 215 failed - every one inside the 226 known baseline failures; new failures 0, collection errors 0, failure-to-skip conversions 0; 10 fixed since the snapshot (the database-dependent `status-sync`, as in the first round). `docs/test-baseline-snapshot.json` is not changed |

The session matrix, the build contract and the unit gate had never been run on this feature before: the first candidate stopped before any pull request. They are the steps a runner performs and a workstation usually does not.

Two comment-only edits and two test timeouts followed a read-only review of the diff. After them the plugin unit step, `pnpm check`, the test type-check, both `tools/list` comparisons and the e2e type-check ran again and passed; the build, the session matrix, the build contract and the unit gate are repeated on the commit itself before the push, and the pull request carries that result.

### Failures seen, and what each was

1. **The first run of the new tests**: one test asked the Workspace's owner to unbind another author's novel - which the two proofs refuse. The test was wrong, not the code: the administrator who is an editor of the Workspace does it now.
2. **Two type errors in the new tests** (an id read from an untyped answer) - fixed before any lane ran.
3. **The first attempt of the lanes was stopped on purpose** after six minutes, to add the replay test of section 3; its output is not evidence. The tables above are the second attempt, on the final tree.
4. **MariaDB's four Full Workspace files** - the base's (\*\* above).
5. **The review's three findings** - a stale row in the first round's document (rewritten here and there), a comment that understated when `novel` is null, and a comment naming a module by a wrong file name. All three are fixed; no production line changed after the lanes ran.

## 6. Reading the diff

The round is nine files against the first candidate: five of production code (+62 / −46, most of it comments and the two descriptions), two of tests (+341 / −11) and two documents. Start with `server/plugin/mcp/bindingHandlers.ts`, then `server/plugin/store.ts`; the rest follows from them.

| File | Lines | What it is |
|---|---|---|
| `server/plugin/mcp/bindingHandlers.ts` | +32 / −22 | the read: the novel only for an `active` binding, through `findPluginWorkspaceNovel`; the new dependency and its default wiring |
| `server/plugin/store.ts` | +14 / −10 | `findPluginWorkspaceBinding` selects the binding row's own columns only; `PluginWorkspaceBinding` carries no column of the novel |
| `server/plugin/controlPlane.ts` | +7 / −2 | the descriptions of `workspace.binding.get` and `workspace.binding.unbind`; a header paragraph for the round |
| `server/plugin/contracts.ts` | +8 / −1 | the comment of `PluginWorkspaceBindingResult.novel` - no type changes |
| `server/plugin/mcp/binding.ts` | +1 / −1 | a comment names the write module by its right file name |
| `server/plugin/mcp/bindingHandlers.test.ts` | +58 / −7 | the unit tests, 15 → 19 |
| `server/plugin/workspaceBinding.integration.test.ts` | +283 / −4 | the integration tests, 27 → 34 |
| `docs/IPE-PLUGIN-002D_WORKSPACE_BINDING.md` | +9 / −7 | the statements of the first round that this round changes, each marked R1; one table separator with a surplus column |
| `docs/IPE-PLUGIN-002D-R1_ACCESS_HARDENING.md` | new | this document |

No schema, no migration, no route, no OAuth code and nothing under `server/workspace` is touched. The two binding writes and their ledger are not touched.

## 7. Findings reported, not fixed

This round's review found nothing left open. The findings of the first round stay as they were: the website's `bindPublicationNovel` takes no lock, and `deleteWorkspace` counts and archives in two statements.

One property is recorded rather than reported as a defect, because it is a contract: a replayed `bind` answer says what the first call said - `status: "active"`, marked `replayed: true` - even when the binding was unbound in between (decision 6). It writes nothing and names no novel. If the current state were wanted from a replay, that would be a contract change for every write tool on the ledger, the five catalog tools included, and belongs in its own ticket.

## 8. What the pull request touches

- The pull request carries the whole feature: the first candidate and this round, 41 tools / 19 scopes, no migration. A deployment therefore has no database step.
- This round changes two advertised descriptions. A client that caches `tools/list` sees them at its next refresh; no argument, scope or answer shape changes, so nothing breaks a caller that does not refresh.
- Still true from the first candidate: existing OAuth clients do not reach the two binding writes until an operator adds `workspace:write` to their `allowedScopes` and the account re-consents. This round does not change that, and did not touch any credential.

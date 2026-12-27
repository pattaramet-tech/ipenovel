# IPE-QA-01B/C/D/E/F local verification

Use Node 24, pnpm 10.4.1, a clean checkout and the frozen lockfile. Run the unit gate without a database. Run the disposable tests separately. The database runner refuses an existing database URL and dotenv files, needs local Docker, and never pulls an image.

```sh
pnpm test:qa:gate
pnpm test:gate
pnpm test:qa:db mysql
pnpm test:qa:db mariadb
```

## How to read the results

- A green database run does not clear a rejected unit gate. Keep both results. The aggregate floor for the unit project is 8,611 cases in 647 files at 1a6117e. The obsolete migration-chain journal title has no exemption. Its replacement must pass.
- Unit runs report Vitest assertion counts via task metadata. A pass with no assertions needs review. Common causes include returning before exercising the behavior, an empty loop, a branch that never matched, and tests that expect an operation to finish without throwing. Prefer a direct observable assertion, such as an explicit no-throw check when that is the contract. A count alone cannot prove that an assertion is meaningful.
- Vitest can skip every child after a failed beforeAll. The JSON reporter retains a separate flag for suite errors, including nested hooks and teardown. Check suite failures before investigating individual skipped children.
- A test title may occur multiple times in a single file. Count occurrences, do not deduplicate. Generated test names must use synthetic data. Per-case reports omit stack traces and arbitrary test metadata. Keep raw test logs local.
- The standard gate remains blocked until outstanding setup errors and zero-assertion cases have been resolved. Do not add exceptions for them. The DB-free unit job alone does not qualify payment or access controls.

## Temporary databases

The runner uses the local mysql:8.0 or mariadb:11.4.10 image, a random port on IPv4 loopback, a new password per run, and tmpfs for data. It validates the engine, database name and empty schema before invoking the project's guarded test preparation. Only the child receives TEST_DATABASE_URL. No application config is changed.

The selected tests run serially within each fresh container. The test provider uses synthetic responses. The checkout fixture exercises a paid package and a free chapter. It checks approval, duplicate approval, rejection, buyer isolation, listed price, earnings and read access. The payment status tests use the normal order-number allocator and an actual order line. The runner requires positive assertion counts for every selected case. It prints the private results path and stops only its own container in a finally block.

If a host crash interrupts cleanup, inspect containers with the label `ipe.qa=01c` and verify ownership before taking any action. Do not use global cleanup commands.

## Financial recovery (01D)

The original 01D run selected 51 files from scripts/lib/qaFinancialFiles.json with a floor of 690 cases, including 547 cases also collected by the unit project and 143 integration cases. See the 01F inventory below for the current floors. Do not add these numbers to the unit total. Check both engine reports by file and full test title. A nonzero exit, missing file, reduced count, suite error, unhandled error, skip or pass without assertions blocks qualification.

Wallet fixtures use new user and reviewer IDs, with a synthetic author, package and cart where needed. Run serially because bonus settings are shared within one container. The fixture restores saved tiers. The checkout tests check the exact debit, payment state, entitlement, ledger and failure rollback. The race submits two approvals for a single pending top-up. OCR inputs and provider responses are synthetic. The download tests use a loopback server with injected identities and do not follow file redirects.

Keep failed checks visible, including discrepancies between coupon usage and the check-in reward state and any mismatch between the schema and authentication tests. Neither a changed baseline nor a passing subset resolves such a discrepancy.

## Full local review (01F)

Run `pnpm test:qa:gate` for offline gate tests and `pnpm test:qa:full` for the complete local run. The coordinator starts a DB-free Vitest process, then runs the three database projects serially on each engine. Each invocation gets a new evidence directory. Read the gate verdicts for both engines. A rejected project, missing result, failed setup, skipped case, unhandled error or pass without an assertion keeps the full run red. The original release gate, failure list and workflow stay in place.

| Project | Cases | How they count |
| --- | ---: | --- |
| qa-unit | 7,943 | Once per comparison, including the pure OCR and source contracts |
| financial | 737 | 444 database cases, 145 repeated checks and 148 additional integration cases |
| legacy | 246 | Catalog and admin SQL tests |
| scratch | 4 | Author visibility and editorial transaction tests |

The original inventory has 8,611 cases. The 26 additional coupon, admin pagination, migration, bulk upload and authentication checks bring the comparison to 8,637 in 647 files. The 148 integration cases have their own floor. Repeated and integration checks must pass, but neither increases the original inventory. See scripts/lib/qaProjects.mjs and the two JSON inventories. When introducing new tests, keep these floors and update the inventories as needed.

For debugging, run `pnpm test:qa:db mysql financial`, `pnpm test:qa:db mysql legacy` or `pnpm test:qa:db mysql scratch`. Substitute mariadb for mysql to test the other engine. The first two use independently created, migrated ipenovel_test databases. The scratch tests build their own tables in ipe070_r4a_scratch and ipe070_r4b_scratch on a new loopback-only container. Its fixed port 3337 must be free. Stop if occupied. The launcher never connects to a pre-existing service on that port.

The full runner compiles the client into a fresh temporary directory with a non-routable test image URL. The offline browser checks use Playwright Chromium by default. To select an already installed Chromium browser on Windows, set PAYOUT_QA_CHANNEL to msedge or chrome in the runner process. No persistent profile is used.

The bank-app comparison remains mandatory for a green local verdict. Only with permission, run `node scripts/qa-full.mjs --merchant-fixture <absolute-path-to-private-json>` with the original private sample documented in IPE-035. The runner does not inherit the fixture path from the host environment. It forwards an explicitly supplied path only to the offline unit process. Keep the sample and JSON results private. Never substitute a synthetic sample. Without this input the comparison stays skipped and the full verdict is red.

The 18 order-service cases run in the financial project. Synthetic commerce fixtures exercise coupon calculations, repeated approvals, purchase rows, points and free chapter access. Counts alone do not prove behavior. The full gate also scans collected files for obvious literal equality placeholders using the TypeScript syntax tree. It does not prove all assertions are meaningful.

# AUTHOR-14A — Admin Payout Center

The existing /admin/author-payouts page opens a read-only overview of current author accounts. The existing detail, audit, opening balance and review/approval/record controls are retained. No transfer integration or migration is introduced.

## Financial contract

- The center consumes the same bounded plan loader, effective receipt amount, integer-satang balance and eligibility policy as payout preview. The wallet refund predicate is split by the two disjoint source/reference types; ownership fallback and shared adjustment-claim matching remain unchanged.
- Accumulated balance means signed, unpaid **closed receipts** only, including negative receipts and recorded adjustment membership. Unclosed sales and historical opening balance are excluded. This is not a bank balance or an instruction to transfer.
- Eligible means the prospective balance satisfies the existing minimum and reconciliation requirements (including an active review's digest and merge guard); it may be waiting for the next scheduled day. Actual approval/record remain subject to all existing fresh-plan checks, explicit confirmation and the disabled-by-default feature flag.
- Negative balances are shown separately as signed amounts; positive eligible, carry-forward and held buckets are mutually exclusive. Zero balances may still have blockers. No rounding or floating-point sums are introduced.
- The dashboard holds a consistent financial snapshot and checks the current admin role/account binding and target merge guards. Only display names, account IDs, status, blockers, counts and amounts leave the endpoint. No bank details, receipts, review digests or evidence are returned.

## Bounds and performance

- One snapshot covers at most 100 current author accounts. Above this cap, no global aggregate is shown and the original paginated review queue remains available.
- An author exceeding the existing 1,000 unpaid-receipt bound gets an unknown amount and the summary is suppressed, never silently truncated.
- Search, status filtering, exact signed integer sorting, and 20-row pages are local to the snapshot. The global summary is independent of the filter.
- Batched reads eliminate per-author query round trips. Refund joins start with refund rows, preserving both source contracts. Snapshot queries run under repeatable read with existing admin authorization and shared current-role/merge checks. All write operations revalidate independently.
- Qualification uses disposable MySQL/MariaDB fixtures and a 100-author test with a >1,000-receipt author; this is not a production latency guarantee. UI browser QA uses mocked local data at widths 320, 390 and 1440.

No production deployment or payout activation is part of AUTHOR-14A.
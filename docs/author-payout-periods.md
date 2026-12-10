# AUTHOR-14B — Payout Period Management

The existing Admin Payout page now includes a period management panel, defaulting to the most recent completed Bangkok half-month. The current period is viewable, but cannot be closed. Historical periods and former authors with captured evidence or receipts remain visible.

## Contract

- `authorRegistration.settlementPeriodPage`: admin-only, expected account binding, private/no-store. Cursor pages of up to ten authors. Every row uses the existing settlement preview/authorization; closed rows use immutable effective receipts. This is a paginated inspection, not a global financial snapshot. The selected period is pinned during pagination. Unknown/limited values remain null, never zero.
- `authorRegistration.settlementBulkClose`: admin-only, strict bounded manifest of unique user IDs and exact individual preview digests, explicit acknowledgements. Maximum ten authors and 5,000 combined new sale/reversal/adjustment membership entries. All accounts locked in existing sorted order. Every preview revalidated before any write, then the same receipt persistence routine used by the single-author close. A failure rolls back the entire transaction. Exact replay returns the same receipt IDs; conflicting digest, open period, out-of-sequence, missing evidence or account merge guard fails closed. No lock bypass.
- The existing period, refund cutoff, attribution and signed effective amount rules are unchanged. Wallet refund SQL uses disjoint source reference branches with the same match predicates and distinct refund IDs. No independent financial formula, new table, transfer or payout record API.
- Settlement is not payout. No minimum threshold on receipt closing; the existing payout balance and 100-baht eligibility policy continue accumulating signed unpaid receipts, including negatives. Historical opening balance remains separate. Real payout recording stays disabled.
- UI selections only include ready rows in the displayed page. Acknowledgement binds to current selection and its digests, reset on navigation/refetch. Known conflict/limit reasons are shown; after a failed or ambiguous request refresh the receipts before taking further action. No automatic mutation retry beyond the existing confirmed deadlock transaction retry.
- Existing role, account binding, merge and immutable membership protections remain in force.

## Qualification

Use the existing author settlement integration suite (already wired into both engine CI jobs), the payout policy/domain tests and AdminAuthorPayoutPage tests. The tests cover stale and duplicate input, simultaneous bulk and single close, preserved balances, former authors, open periods, merge guards, signed carry-forward, 10-row pagination and a 5,001-entry combined-budget rejection. Local browser QA uses mocked read-only fixture data at 320/390/1440 widths. No staging or production deployment is part of AUTHOR-14B.
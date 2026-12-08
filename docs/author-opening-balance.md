# AUTHOR-12 — Historical opening balance, reconciliation draft
No historical entitlement is inferred from today's ownership, price, or share rate. The actual cutover instant must be supported by deployment and capture evidence, not MIN(ledger.createdAt). An administrator supplies an exclusive cutover timestamp, as-of timestamp, SHA-256 references to historical ownership/rate/financial evidence, coverage and historical payment reconciliation. Prior payments must be allocated exclusively to pre-cutover earnings; the evidence hash is an attestation reference, not automated bank verification. No bank account, buyer identity, or raw proof document is accepted by the API.

Admin-only account-bound preview checks source existence, approved payment/entitlement or wallet debit, captured ledger overlap (even unattributed or other-author rows), duplicate entitlement/debit, known refund evidence, timing, amount bound, prior-transfer reference duplicates including existing payout events, and unresolved cases. A legacy payment with unknown approval evidence is held. Refund allocation is deliberately not guessed. A draft is blocked rather than reporting a misleading partial balance. A signed draft is earned minus previously paid in integer satang; negative amounts remain negative. SHA-256 digest is reproducible over sorted input and observed evidence, not a signature.

Call authorPayout.openingBalancePreview with expectedAccountId, userId and manifest. This is a calculation-only POST, not a financial mutation; no DB inserts, updates or deletes. At most 200 sources, 200 transfers, 200 unresolved evidence items per draft. A batch is not proof of complete historical coverage. Reports can be exported as JSON by the caller. Reconciliation across all authors/batches and evidence verification must occur before an opening balance is recorded. No claims or transfer eligibility are created and existing payout/settlement logic is unchanged. This phase deliberately does not persist or integrate actual opening balances into payable totals: the verified cutover, complete historical evidence and cross-batch allocation/reversal policy are still required. Do not activate payout. Next: audited append-only opening balance recording, globally unique historical source/payment claims, adjustment/refund policy and account recovery/delete classification, after those decisions.


## Admin usage (draft only)

Open /admin/author-payouts, click Historical Opening Balance, enter the author ID and paste the evidence manifest. Run the check and download the draft JSON. The example below is synthetic only. Replace all example IDs, dates, amounts and SHA-256 placeholders with independently reviewed evidence; the actual cutover date has NOT been established.

```json
{
  "cutoffAt": "2026-02-01T00:00:00+07:00",
  "asOfAt": "2026-03-01T00:00:00+07:00",
  "cutoverEvidenceSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "coverageEvidenceSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "priorPaymentReconciliationSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "sales": [
    {
      "sourceType": "order_item",
      "sourceId": 1,
      "authorSatang": "10000",
      "ownershipRateEvidenceSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "financialEvidenceSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    }
  ],
  "priorTransfers": [
    {
      "reference": "SYNTHETIC-001",
      "paidAt": "2026-02-10T12:00:00+07:00",
      "amountSatang": "4000",
      "evidenceSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    }
  ],
  "unresolved": []
}
```

All amounts are integer satang strings. The example's arithmetic is 100.00 - 40.00 = 60.00 THB, subject to source verification. An empty priorTransfers array is not proof of no payments: the priorPaymentReconciliationSha256 must point to evidence of the historical payment review. The server does not validate document contents or establish the owner's historical entitlement from hashes. Drafts may be regenerated and exported; they are not durable claims, must not be summed across batches without cross-batch reconciliation, and cannot be paid.


## Observed Production cutover boundary (2026-12-08, read-only deployment evidence)

- Previous finished Production deployment aeehdicokv4ixqovvimf8fls: c76cb0da402e78db5d1f966ce6e3a674c9af817d; migration 0079 absent.
- Ledger commit aed951aab7328132c4054bda211a6d93482c26a4 merged in PR #168.
- Next finished Production deployment eait4n2qrm5yi8kuqbtpjt36: 410e759caa0787500dc3c07a74fd53c1104031e8, contains migration 0079 and the ledger producer. Deployment created at 2026-12-08 17:25:43 +07:00, finished at 17:31:19 +07:00. Log confirms rolling replacement and proxy handoff.
- These timestamps bound a deployment operation, not a certified financial cutover. Audit in-flight old/new checkout transactions, the startup/migration and actual traffic handoff, late commits, payment approvals and missing/held ledger sources. Reconcile historical ownership/rates and prior external transfers using independent evidence before deciding a single approved cutoff. The draft always rejects captured sources, including those attributed elsewhere.

No Production financial rows were queried or modified to establish this deployment window. The cutover is not approved, and no opening balance is posted.

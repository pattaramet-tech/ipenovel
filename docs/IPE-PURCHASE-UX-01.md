# IPE-PURCHASE-UX-01 — Purchase receipts and deep links

- Read-only projection of existing paid episodePurchases, owner-bound orders, and wallet transaction references, including a representative owned order item. No new order writes, ledger changes, entitlement changes, migrations, backfill, or notification event regeneration.
- Purchase history uses two navigable categories: individual chapter purchases and existing orders. Individual purchases are paginated by durable purchase id. Specific receipt URLs are authenticated and owner-scoped; missing or foreign receipts share one empty state.
- Prices for chapter receipts are historical pricePaid, not current catalog price. Titles are current catalog metadata, not historical snapshots. If metadata has disappeared, retain receipt price/time and omit unavailable navigation; never guess.
- Notification financial summaries and typed actions are resolved on read from current ownership and immutable event source identity. Existing notifications benefit without resend; unavailable/moved sources retain generic labels without private links. Existing notification actor/epoch gate fences delayed navigation.
- Wallet recent transaction details are qualified using exact walletTransactionId and referenceType/referenceId/amount. Signed balance delta avoids '+฿-9.00'. A missing reference remains a ledger row, not a fabricated receipt.
- Catalog fanout, reminder gates, financial services and database schema are unchanged.
- Qualification: targeted client action tests and guarded async navigation tests, real disposable MySQL/MariaDB delivery-inbox cases, existing authorization/account-isolation regression, typecheck/build and staging desktop/mobile review. No production merge or deploy in this draft.

# IPE-PLUGIN-002E — Rollback provenance hardening

Base: 9bc958f738d14996f6f14684d939e17b374d01eb.

## Release blocker

The pre-0084 production binary can publish a tracked draft using a flag-only
episode update, then unpublish it without setting either publication timestamp.
When upgraded again, the 0084 draft guard would mistake that row for a
never-published tracked draft. Disabling MCP during rollback alone does not prevent
the legacy web writer from changing it.

## Candidate

0085 adds one BEFORE UPDATE trigger. It only changes the incoming
firstPublishedAt for tracked rows. An existing marker wins; otherwise old or new
publication evidence stamps the database's current time. The trigger has no
backfill or financial writes, leaves the untracked default unchanged, and
is safe to replay on MySQL 8.0.29+ / 8.4 and MariaDB 11.4 (qualification required).
No new OAuth scopes, MCP tools, tables, or financial logic.

The integration tests exercise the legacy flag-only SQL through the database
and use the actual OAuth/MCP draft update endpoint to verify refusal.
This is not a full old-binary deployment rehearsal.

## Promotion constraints

- Apply 0084 and 0085 in journal order, before opening plugin writes.
- Verify the migration account can create triggers (including any engine/binlog
  requirements) and verify the installed trigger definition and definer at staging.
- Retain the database schema and this trigger throughout an application-image
  rollback. Never down-migrate/remove the trigger as part of that rollback.
- Restore backups only according to the approved recovery plan and validate
  the migration journal/trigger after restore. Do not drop the guard to get a deploy green.
- Check backup, pre/post data and entitlement/financial fingerprints, staging
  E2E with synthetic data, the rollback rehearsal with the actual old application
  binary, Main-bound candidate and correct production baseline before promotion.
- Existing tracked staging rows that experienced old-binary rollback before
  0085 are not repaired by this migration. Qualify history separately; if
  uncertain, fail closed before allowing mutation. This migration does not
  claim to reconstruct history that was already lost.
- Production promotion and OAuth/credential changes are outside this ticket.

import { and, asc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import {
  categories,
  episodes,
  novels,
  novelCategories,
  pluginAccessGrants,
  pluginAuditLogs,
  pluginCatalogWriteRequests,
  pluginOAuthAuthorizationCodes,
  pluginOAuthAuthorizations,
  pluginOAuthClients,
  pluginOAuthConsentAttempts,
  pluginRefreshGrants,
  users,
  workspaceEditorialDraftParagraphs,
  workspaceEditorialDraftTabs,
  workspaceEditorialDrafts,
  workspaceEditorialWorkItems,
  workspaceKanbanBoards,
  workspaceKanbanCards,
  workspaceKanbanColumns,
  workspaceMembers,
  workspaceNovels,
  workspaceWorkspaces,
  type Episode,
  type Novel,
  type PluginCatalogWriteRequest,
  type PluginOAuthAuthorization,
  type PluginOAuthClient,
  type PluginRefreshGrant,
} from "../../drizzle/schema";
import { assertAccountMergeClassifiedMutationAllowed, assertDatabaseAvailable, getDb } from "../db";

// Drizzle's mysql2 driver returns [ResultSetHeader, FieldPacket[]] for
// UPDATE/DELETE - the repo-wide extraction (see server/db.ts wallet claim).
function affectedRowCount(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  return (header as { affectedRows?: number } | undefined)?.affectedRows ?? 0;
}

/**
 * The one connection gate for the whole plugin namespace: availability is
 * asserted (an outage propagates as a real infrastructure error, never as
 * "not found") and the null case collapses into the same fixed error.
 */
async function requirePluginDb() {
  await assertDatabaseAvailable();
  const db = await getDb();
  if (!db) {
    throw new Error("[plugin] Database is not available");
  }
  return db;
}

// IPE-PLUGIN-001B data access for the isolated plugin namespace.
//
// Every function takes an explicit `now: Date` so flow logic is fully
// deterministic under test (no hidden Date.now()). Connection resolution
// goes through server/db.ts's getDb() singleton, exactly like every other
// server feature, so the integration project's __setDbForTests override
// (applied by vitest.integration.globalsetup.ts AND the per-worker setup
// file) covers these queries too - a new connection singleton here would
// silently bypass that override and read/write the wrong database.

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

export async function findActivePluginOAuthClient(
  clientId: string
): Promise<PluginOAuthClient | null> {
  const db = await requirePluginDb();
  const rows = await db
    .select()
    .from(pluginOAuthClients)
    .where(and(eq(pluginOAuthClients.clientId, clientId), eq(pluginOAuthClients.status, "active")))
    .limit(1);
  return rows[0] ?? null;
}

export async function findPluginOAuthClient(clientId: string): Promise<PluginOAuthClient | null> {
  const db = await requirePluginDb();
  const rows = await db
    .select()
    .from(pluginOAuthClients)
    .where(eq(pluginOAuthClients.clientId, clientId))
    .limit(1);
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Consent attempts (one in-flight authorize request)
// ---------------------------------------------------------------------------

export type InsertPluginConsentAttempt = {
  userId: number;
  stateHash: string;
  csrfTokenHash: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  expiresAt: Date;
};

export async function createPluginConsentAttempt(
  input: InsertPluginConsentAttempt
): Promise<void> {
  const db = await requirePluginDb();
  await assertAccountMergeClassifiedMutationAllowed(input.userId, db);
  await db.insert(pluginOAuthConsentAttempts).values(input);
}

export async function findPluginConsentAttemptByStateHash(
  stateHash: string
): Promise<{ stateHash: string; userId: number; clientId: string; redirectUri: string; scope: string; codeChallenge: string; codeChallengeMethod: string; csrfTokenHash: string; expiresAt: Date; consumedAt: Date | null } | null> {
  const db = await requirePluginDb();
  const rows = await db
    .select({
      stateHash: pluginOAuthConsentAttempts.stateHash,
      userId: pluginOAuthConsentAttempts.userId,
      clientId: pluginOAuthConsentAttempts.clientId,
      redirectUri: pluginOAuthConsentAttempts.redirectUri,
      scope: pluginOAuthConsentAttempts.scope,
      codeChallenge: pluginOAuthConsentAttempts.codeChallenge,
      codeChallengeMethod: pluginOAuthConsentAttempts.codeChallengeMethod,
      csrfTokenHash: pluginOAuthConsentAttempts.csrfTokenHash,
      expiresAt: pluginOAuthConsentAttempts.expiresAt,
      consumedAt: pluginOAuthConsentAttempts.consumedAt,
    })
    .from(pluginOAuthConsentAttempts)
    .where(eq(pluginOAuthConsentAttempts.stateHash, stateHash))
    .limit(1);
  return rows[0] ?? null;
}

/** Single-use: a consumed attempt can never be read back as consumable. */
export async function consumePluginConsentAttempt(stateHash: string): Promise<boolean> {
  const db = await requirePluginDb();
  const claimed = await db
    .update(pluginOAuthConsentAttempts)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(pluginOAuthConsentAttempts.stateHash, stateHash),
        isNull(pluginOAuthConsentAttempts.consumedAt)
      )
    )
    .limit(1);
  // Sole-winner authority: the conditional UPDATE is the claim - exactly one
  // concurrent consent decision can ever flip a live attempt to consumed.
  return affectedRowCount(claimed) === 1;
}

// ---------------------------------------------------------------------------
// Authorizations ((user, client) consent records)
// ---------------------------------------------------------------------------

export async function findActivePluginAuthorization(
  userId: number,
  clientId: string
): Promise<PluginOAuthAuthorization | null> {
  const db = await requirePluginDb();
  const rows = await db
    .select()
    .from(pluginOAuthAuthorizations)
    .where(
      and(
        eq(pluginOAuthAuthorizations.userId, userId),
        eq(pluginOAuthAuthorizations.clientId, clientId),
        eq(pluginOAuthAuthorizations.status, "active")
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Finds the active (user, client) authorization or creates one whose scope
 * is exactly `scope`. Deliberately NO scope narrowing here: an existing
 * authorization whose granted scope does not already cover the request
 * makes this return null and the caller fails closed with invalid_scope -
 * widening happens only through a NEW explicit consent approval flow (see
 * oauth/service.ts upsertPluginAuthorizationScope), never silently.
 */
export async function findPluginAuthorizationWithScopes(
  userId: number,
  clientId: string,
  scope: string
): Promise<PluginOAuthAuthorization | null> {
  const existing = await findActivePluginAuthorization(userId, clientId);
  if (!existing) return null;
  const granted = new Set(existing.scope.split(/\s+/).filter(Boolean));
  const requested = scope.split(/\s+/).filter(Boolean);
  for (const item of requested) {
    if (!granted.has(item)) return null;
  }
  return existing;
}

/** Called after an explicit consent approval - may widen scope (new consent). */
export async function upsertPluginAuthorizationScope(input: {
  userId: number;
  clientId: string;
  scope: string;
  now: Date;
}): Promise<PluginOAuthAuthorization> {
  const db = await requirePluginDb();
  await assertAccountMergeClassifiedMutationAllowed(input.userId, db);
  const existing = await findActivePluginAuthorization(input.userId, input.clientId);
  if (existing) {
    const granted = new Set(existing.scope.split(/\s+/).filter(Boolean));
    for (const item of input.scope.split(/\s+/).filter(Boolean)) granted.add(item);
    const merged = Array.from(granted).sort().join(" ");
    await db
      .update(pluginOAuthAuthorizations)
      .set({ scope: merged, lastUsedAt: input.now })
      .where(eq(pluginOAuthAuthorizations.id, existing.id));
    const updated = await findActivePluginAuthorization(input.userId, input.clientId);
    if (!updated) throw new Error("[plugin] authorization vanished during scope upsert");
    return updated;
  }
  // MySQL drizzle has no .returning() - read the auto id from the insert
  // result header (same extraction fixtures.ts uses) and select the row.
  const result = await db
    .insert(pluginOAuthAuthorizations)
    .values({
      userId: input.userId,
      clientId: input.clientId,
      scope: input.scope,
      lastUsedAt: input.now,
    });
  const header = Array.isArray(result) ? result[0] : result;
  const insertId = (header as { insertId?: number } | undefined)?.insertId;
  if (!insertId) throw new Error("[plugin] failed to read authorization insert id");
  const rows = await db
    .select()
    .from(pluginOAuthAuthorizations)
    .where(eq(pluginOAuthAuthorizations.id, insertId))
    .limit(1);
  if (!rows[0]) throw new Error("[plugin] authorization vanished after insert");
  return rows[0];
}

export async function touchPluginAuthorizationLastUsed(
  authorizationId: number,
  now: Date
): Promise<void> {
  const db = await requirePluginDb();
  await db
    .update(pluginOAuthAuthorizations)
    .set({ lastUsedAt: now })
    .where(eq(pluginOAuthAuthorizations.id, authorizationId));
}

// ---------------------------------------------------------------------------
// Authorization codes
// ---------------------------------------------------------------------------

export type InsertPluginAuthorizationCode = {
  codeHash: string;
  authorizationId: number;
  userId: number;
  clientId: string;
  redirectUri: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  expiresAt: Date;
};

export async function createPluginAuthorizationCode(
  input: InsertPluginAuthorizationCode
): Promise<void> {
  const db = await requirePluginDb();
  await assertAccountMergeClassifiedMutationAllowed(input.userId, db);
  await db.insert(pluginOAuthAuthorizationCodes).values(input);
}

export type ConsumedPluginAuthorizationCode = {
  id: number;
  authorizationId: number;
  userId: number;
  clientId: string;
  redirectUri: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
};

/**
 * Atomically claims a code: only ONE caller ever gets it. The conditional
 * UPDATE (consumedAt IS NULL AND expiresAt > now) is raced by MySQL's row
 * lock - the losing caller's UPDATE matches zero rows and fails closed
 * with null. Expired codes are also rejected here, in the same atomic step.
 */
export async function consumePluginAuthorizationCode(
  codeHash: string,
  now: Date
): Promise<ConsumedPluginAuthorizationCode | null> {
  const db = await requirePluginDb();
  const claimed = await db
    .update(pluginOAuthAuthorizationCodes)
    .set({ consumedAt: now })
    .where(
      and(
        eq(pluginOAuthAuthorizationCodes.codeHash, codeHash),
        isNull(pluginOAuthAuthorizationCodes.consumedAt),
        gt(pluginOAuthAuthorizationCodes.expiresAt, now)
      )
    )
    .limit(1);
  if (affectedRowCount(claimed) !== 1) {
    return null;
  }
  const rows = await db
    .select({
      id: pluginOAuthAuthorizationCodes.id,
      authorizationId: pluginOAuthAuthorizationCodes.authorizationId,
      userId: pluginOAuthAuthorizationCodes.userId,
      clientId: pluginOAuthAuthorizationCodes.clientId,
      redirectUri: pluginOAuthAuthorizationCodes.redirectUri,
      scope: pluginOAuthAuthorizationCodes.scope,
      codeChallenge: pluginOAuthAuthorizationCodes.codeChallenge,
      codeChallengeMethod: pluginOAuthAuthorizationCodes.codeChallengeMethod,
    })
    .from(pluginOAuthAuthorizationCodes)
    .where(eq(pluginOAuthAuthorizationCodes.codeHash, codeHash))
    .limit(1);
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Access + refresh tokens
// ---------------------------------------------------------------------------

export type InsertPluginAccessToken = {
  tokenHash: string;
  authorizationId: number;
  userId: number;
  clientId: string;
  scope: string;
  expiresAt: Date;
};

export type InsertPluginRefreshToken = InsertPluginAccessToken & { rotatedAt?: Date };

/**
 * Executor handle for plugin writes: the pooled db or an open transaction
 * (see runPluginTransaction). Write helpers accept it so a caller can keep
 * several writes inside ONE serialized transaction.
 */
export type PluginDbExecutor = PluginDb;

/**
 * Runs `fn` inside one plugin transaction. The refresh-rotation critical
 * section (row lock -> re-check -> rotate -> issue) must live inside a
 * single commit so a concurrent reuse-detection loser can never observe -
 * let alone revoke around - a family state that half-contains the winner's
 * in-flight grant: the winner's rotation and BOTH new token inserts commit
 * atomically, so any later family revocation covers them too.
 */
export async function runPluginTransaction<T>(
  fn: (tx: PluginDbExecutor) => Promise<T>
): Promise<T> {
  const db = await requirePluginDb();
  return await db.transaction(async tx => fn(tx as unknown as PluginDbExecutor));
}

/** Re-reads one refresh grant with FOR UPDATE - the rotation row lock. */
export async function findPluginRefreshTokenByIdForUpdate(
  id: number,
  exec: PluginDbExecutor
): Promise<PluginRefreshGrant | null> {
  const rows = await exec
    .select()
    .from(pluginRefreshGrants)
    .where(eq(pluginRefreshGrants.id, id))
    .limit(1)
    .for("update");
  return rows[0] ?? null;
}

export async function createPluginAccessToken(
  input: InsertPluginAccessToken,
  exec?: PluginDbExecutor
): Promise<void> {
  const db = exec ?? (await requirePluginDb());
  await assertAccountMergeClassifiedMutationAllowed(input.userId, db);
  await db.insert(pluginAccessGrants).values(input);
}

export async function createPluginRefreshToken(
  input: InsertPluginRefreshToken,
  exec?: PluginDbExecutor
): Promise<void> {
  const db = exec ?? (await requirePluginDb());
  await assertAccountMergeClassifiedMutationAllowed(input.userId, db);
  await db.insert(pluginRefreshGrants).values(input);
}

export type ValidPluginAccessToken = {
  tokenId: string;
  authorizationId: number;
  userId: number;
  clientId: string;
  scope: string;
  userExists: boolean;
};

/**
 * Resolves a bearer token hash to its live grant - joins users so a deleted
 * user's orphaned token can never authenticate, and joins the client so a
 * client disabled AFTER token issuance stops working immediately.
 */
export async function findValidPluginAccessToken(
  tokenHash: string,
  now: Date
): Promise<ValidPluginAccessToken | null> {
  const db = await requirePluginDb();
  const rows = await db
    .select({
      tokenId: pluginAccessGrants.tokenHash,
      authorizationId: pluginAccessGrants.authorizationId,
      userId: pluginAccessGrants.userId,
      clientId: pluginAccessGrants.clientId,
      scope: pluginAccessGrants.scope,
      revokedAt: pluginAccessGrants.revokedAt,
      expiresAt: pluginAccessGrants.expiresAt,
      userOpenId: users.openId,
      clientStatus: pluginOAuthClients.status,
    })
    .from(pluginAccessGrants)
    .innerJoin(users, eq(users.id, pluginAccessGrants.userId))
    .leftJoin(
      pluginOAuthClients,
      eq(pluginOAuthClients.clientId, pluginAccessGrants.clientId)
    )
    .where(eq(pluginAccessGrants.tokenHash, tokenHash))
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  if (row.revokedAt !== null) return null;
  if (row.expiresAt.getTime() <= now.getTime()) return null;
  if (!row.userOpenId) return null;
  if (row.clientStatus !== "active") return null;
  return {
    tokenId: row.tokenId,
    authorizationId: row.authorizationId,
    userId: row.userId,
    clientId: row.clientId,
    scope: row.scope,
    userExists: true,
  };
}

export async function findPluginRefreshTokenByHash(
  tokenHash: string
): Promise<PluginRefreshGrant | null> {
  const db = await requirePluginDb();
  const rows = await db
    .select()
    .from(pluginRefreshGrants)
    .where(eq(pluginRefreshGrants.tokenHash, tokenHash))
    .limit(1);
  return rows[0] ?? null;
}

/** Revokes exactly one refresh token; returns true only for the first revoker. */
export async function revokePluginRefreshToken(
  id: number,
  now: Date,
  exec?: PluginDbExecutor
): Promise<boolean> {
  const db = exec ?? (await requirePluginDb());
  const result = await db
    .update(pluginRefreshGrants)
    .set({ revokedAt: now })
    .where(and(eq(pluginRefreshGrants.id, id), isNull(pluginRefreshGrants.revokedAt)))
    .limit(1);
  return affectedRowCount(result) === 1;
}

export async function revokePluginAccessToken(
  tokenHash: string,
  now: Date
): Promise<void> {
  const db = await requirePluginDb();
  await db
    .update(pluginAccessGrants)
    .set({ revokedAt: now })
    .where(and(eq(pluginAccessGrants.tokenHash, tokenHash), isNull(pluginAccessGrants.revokedAt)));
}

/**
 * Grant-family revocation: every access + refresh token under one
 * authorization stops working. Used by refresh-reuse detection (a replayed
 * rotated token is treated as a stolen grant) and by RFC 7009 refresh
 * revocation.
 */
export async function revokeAllTokensForAuthorization(
  authorizationId: number,
  now: Date,
  exec?: PluginDbExecutor
): Promise<void> {
  const db = exec ?? (await requirePluginDb());
  await db
    .update(pluginAccessGrants)
    .set({ revokedAt: now })
    .where(
      and(eq(pluginAccessGrants.authorizationId, authorizationId), isNull(pluginAccessGrants.revokedAt))
    );
  await db
    .update(pluginRefreshGrants)
    .set({ revokedAt: now })
    .where(
      and(eq(pluginRefreshGrants.authorizationId, authorizationId), isNull(pluginRefreshGrants.revokedAt))
    );
}

// ---------------------------------------------------------------------------
// Audit + hygiene
// ---------------------------------------------------------------------------

export async function insertPluginAuditLog(input: {
  eventType: string;
  actorUserId: number | null;
  clientId: string | null;
  correlationId: string;
  safeMetadata: string;
  createdAt: Date;
}): Promise<void> {
  const db = await requirePluginDb();
  await db.insert(pluginAuditLogs).values(input);
}

/** Minimal identity display fields for identity.whoami - nothing else. */
export async function findPluginUserDisplay(
  userId: number
): Promise<{ name: string | null; role: "user" | "author" | "admin" } | null> {
  const db = await requirePluginDb();
  const rows = await db
    .select({ name: users.name, role: users.role })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return rows[0] ?? null;
}

/** Any access-token row by hash (no validity gate) - RFC 7009 revoke support. */
export async function findPluginAccessTokenOwnerByHash(
  tokenHash: string
): Promise<{ userId: number; clientId: string } | null> {
  const db = await requirePluginDb();
  const rows = await db
    .select({ userId: pluginAccessGrants.userId, clientId: pluginAccessGrants.clientId })
    .from(pluginAccessGrants)
    .where(eq(pluginAccessGrants.tokenHash, tokenHash))
    .limit(1);
  return rows[0] ?? null;
}

export type PluginSweepResult = {
  expiredCodes: number;
  expiredConsentAttempts: number;
  expiredAccessTokens: number;
  expiredRefreshTokens: number;
};

/**
 * Deletes expired one-time artifacts and expired (non-revoked) tokens.
 * Revoked rows are kept for their audit value until expiry, then swept.
 */
export async function deleteExpiredPluginAuthArtifacts(now: Date): Promise<PluginSweepResult> {
  const db = await requirePluginDb();
  const expiredCodes = await db
    .delete(pluginOAuthAuthorizationCodes)
    .where(lt(pluginOAuthAuthorizationCodes.expiresAt, now));
  const expiredConsentAttempts = await db
    .delete(pluginOAuthConsentAttempts)
    .where(lt(pluginOAuthConsentAttempts.expiresAt, now));
  const expiredAccessTokens = await db
    .delete(pluginAccessGrants)
    .where(lt(pluginAccessGrants.expiresAt, now));
  const expiredRefreshTokens = await db
    .delete(pluginRefreshGrants)
    .where(
      or(
        lt(pluginRefreshGrants.expiresAt, now),
        and(sql`${pluginRefreshGrants.rotatedAt} IS NOT NULL`, lt(pluginRefreshGrants.rotatedAt, now))
      )
    );
  return {
    expiredCodes: affectedRowCount(expiredCodes),
    expiredConsentAttempts: affectedRowCount(expiredConsentAttempts),
    expiredAccessTokens: affectedRowCount(expiredAccessTokens),
    expiredRefreshTokens: affectedRowCount(expiredRefreshTokens),
  };
}

// ---------------------------------------------------------------------------
// IPE-PLUGIN-001C tenant read surface.
//
// The server-side tenant boundary: EVERY query below derives visibility from
// the token's bound users.id via workspaceWorkspaces.ownerUserId OR an
// active workspaceMembers row, and carries that predicate INSIDE its WHERE
// (never a separate check-then-read), so a membership revoked mid-flight is
// reflected on the very next call. Visibility mirrors the app's own read
// models exactly: workspace must be status='active' AND deletedAt IS NULL;
// workspaceNovels must be status='active'; packs are
// workspaceEditorialWorkItems (new_episode + package saleMode) whose kanban
// card is 'active' on the workspace's 'editorial' board (status='active');
// chapters are the tabs of the LATEST draft version of the pack. Cross-
// tenant ids simply match no row (NOT_FOUND at the tool layer) - there is
// no existence oracle. Tables are read straight from drizzle/schema (no
// server/workspace/* import - enforced by the isolation static test).
// ---------------------------------------------------------------------------

/** Owner-or-active-member + active + not-soft-deleted workspace predicate. */
function pluginWorkspaceVisibleCondition(userId: number) {
  // The membership arm is a self-contained EXISTS (never a join reference):
  // this predicate is reused on queries that do not carry a workspaceMembers
  // join, so it must be valid on its own anywhere workspaceWorkspaces is.
  return and(
    eq(workspaceWorkspaces.status, "active"),
    isNull(workspaceWorkspaces.deletedAt),
    or(
      eq(workspaceWorkspaces.ownerUserId, userId),
      sql`exists (
        select 1 from ${workspaceMembers} visibleMembership
        where visibleMembership.workspaceId = ${workspaceWorkspaces.id}
          and visibleMembership.userId = ${userId}
          and visibleMembership.status = 'active'
      )`
    )
  );
}

export type PluginVisibleWorkspace = {
  workspaceId: number;
  name: string;
  ownerUserId: number;
  /** Effective read role: the member row's role, or "owner" for the owner. */
  viewerRole: "owner" | "editor" | "reviewer" | "viewer";
};

const pluginWorkspaceSelection = {
  workspaceId: workspaceWorkspaces.id,
  name: workspaceWorkspaces.name,
  ownerUserId: workspaceWorkspaces.ownerUserId,
  memberRole: workspaceMembers.role,
};

function pluginWorkspaceRow(row: {
  workspaceId: number;
  name: string;
  ownerUserId: number;
  memberRole: "owner" | "editor" | "reviewer" | "viewer" | null;
}): PluginVisibleWorkspace {
  return {
    workspaceId: row.workspaceId,
    name: row.name,
    ownerUserId: row.ownerUserId,
    viewerRole: row.memberRole ?? "owner",
  };
}

export async function listPluginVisibleWorkspaces(
  userId: number
): Promise<PluginVisibleWorkspace[]> {
  const db = await requirePluginDb();
  const rows = await db
    .select(pluginWorkspaceSelection)
    .from(workspaceWorkspaces)
    .leftJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, workspaceWorkspaces.id),
        eq(workspaceMembers.userId, userId)
      )
    )
    .where(pluginWorkspaceVisibleCondition(userId))
    .orderBy(workspaceWorkspaces.id);
  return rows.map(pluginWorkspaceRow);
}

export async function findPluginVisibleWorkspace(
  workspaceId: number,
  userId: number
): Promise<PluginVisibleWorkspace | null> {
  const db = await requirePluginDb();
  const rows = await db
    .select(pluginWorkspaceSelection)
    .from(workspaceWorkspaces)
    .leftJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, workspaceWorkspaces.id),
        eq(workspaceMembers.userId, userId)
      )
    )
    .where(and(eq(workspaceWorkspaces.id, workspaceId), pluginWorkspaceVisibleCondition(userId)))
    .limit(1);
  return rows[0] ? pluginWorkspaceRow(rows[0]) : null;
}

export type PluginWorkspaceNovel = {
  workspaceNovelId: number;
  novelId: number;
  title: string;
  slug: string;
  publicationStatus: "published" | "archived";
  storyStatus: "ongoing" | "finished";
};

const pluginNovelSelection = {
  workspaceNovelId: workspaceNovels.id,
  novelId: novels.id,
  title: novels.title,
  slug: novels.slug,
  publicationStatus: novels.publicationStatus,
  storyStatus: novels.storyStatus,
};

function pluginNovelCondition(workspaceId: number, userId: number) {
  // Tenancy rides on the workspaceWorkspaces join above; the WHERE only
  // narrows the resource itself.
  return and(
    eq(workspaceNovels.workspaceId, workspaceId),
    eq(workspaceNovels.status, "active"),
    eq(workspaceWorkspaces.id, workspaceId),
    pluginWorkspaceVisibleCondition(userId)
  );
}

export async function listPluginWorkspaceNovels(
  workspaceId: number,
  userId: number
): Promise<PluginWorkspaceNovel[]> {
  const db = await requirePluginDb();
  return await db
    .select(pluginNovelSelection)
    .from(workspaceNovels)
    .innerJoin(
      workspaceWorkspaces,
      and(
        eq(workspaceWorkspaces.id, workspaceNovels.workspaceId),
        pluginWorkspaceVisibleCondition(userId)
      )
    )
    .innerJoin(novels, eq(novels.id, workspaceNovels.novelId))
    .where(pluginNovelCondition(workspaceId, userId))
    .orderBy(workspaceNovels.id);
}

export async function findPluginWorkspaceNovel(
  workspaceId: number,
  novelId: number,
  userId: number
): Promise<PluginWorkspaceNovel | null> {
  const db = await requirePluginDb();
  const rows = await db
    .select(pluginNovelSelection)
    .from(workspaceNovels)
    .innerJoin(
      workspaceWorkspaces,
      and(
        eq(workspaceWorkspaces.id, workspaceNovels.workspaceId),
        pluginWorkspaceVisibleCondition(userId)
      )
    )
    .innerJoin(novels, eq(novels.id, workspaceNovels.novelId))
    .where(and(pluginNovelCondition(workspaceId, userId), eq(workspaceNovels.novelId, novelId)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * One binding of a visible workspace, whatever its status - the binding
 * METADATA of the answer of workspace.binding.get. It carries no column of
 * the novel (IPE-PLUGIN-002D-R1): a binding that is not active is not the
 * Workspace's to show, so the novel is never read with it.
 */
export type PluginWorkspaceBinding = {
  workspaceNovelId: number;
  novelId: number;
  status: "active" | "paused" | "unlinked";
  /** The binding row's version: every change of its status moves it. */
  version: number;
};

/**
 * IPE-PLUGIN-002D: the binding row of one pair in a workspace the caller can
 * see - ACTIVE or not, so an agent can tell a novel that was unlinked from
 * one that was never bound. Only the binding row's own columns are selected;
 * the novel of an ACTIVE binding is read by findPluginWorkspaceNovel, the
 * read model novel.get uses (IPE-PLUGIN-002D-R1). The novels join asks only
 * that the novel exists, as before: a pair whose novel is gone is "none".
 * Like every visible-workspace read, an invisible workspace and a pair
 * without a row both answer null.
 */
export async function findPluginWorkspaceBinding(
  workspaceId: number,
  novelId: number,
  userId: number
): Promise<PluginWorkspaceBinding | null> {
  const db = await requirePluginDb();
  const rows = await db
    .select({
      workspaceNovelId: workspaceNovels.id,
      novelId: workspaceNovels.novelId,
      status: workspaceNovels.status,
      version: workspaceNovels.version,
    })
    .from(workspaceNovels)
    .innerJoin(
      workspaceWorkspaces,
      and(
        eq(workspaceWorkspaces.id, workspaceNovels.workspaceId),
        pluginWorkspaceVisibleCondition(userId)
      )
    )
    .innerJoin(novels, eq(novels.id, workspaceNovels.novelId))
    .where(and(eq(workspaceNovels.workspaceId, workspaceId), eq(workspaceNovels.novelId, novelId)))
    .limit(1);
  return rows[0] ? { ...rows[0], version: Number(rows[0].version) } : null;
}

/** Editorial episode pack = new_episode work item with package saleMode. */
function pluginPackCondition() {
  return and(
    eq(workspaceEditorialWorkItems.workItemType, "new_episode"),
    eq(workspaceEditorialWorkItems.saleMode, "package"),
    eq(workspaceKanbanCards.status, "active"),
    eq(workspaceKanbanBoards.slug, "editorial"),
    eq(workspaceKanbanBoards.status, "active")
  );
}

export type PluginWorkspacePack = {
  packId: number;
  workspaceNovelId: number;
  novelId: number;
  itemKey: string;
  episodeNumber: string | null;
  episodeTitle: string | null;
  price: string | null;
  isFree: boolean | null;
  /** Kanban column key of the pack card (new/pending_check/... workflow stage). */
  stage: string | null;
};

const pluginPackSelection = {
  packId: workspaceEditorialWorkItems.id,
  workspaceNovelId: workspaceEditorialWorkItems.workspaceNovelId,
  novelId: novels.id,
  itemKey: workspaceEditorialWorkItems.itemKey,
  episodeNumber: workspaceEditorialWorkItems.episodeNumber,
  episodeTitle: workspaceEditorialWorkItems.episodeTitle,
  price: workspaceEditorialWorkItems.price,
  isFree: workspaceEditorialWorkItems.isFree,
  stage: workspaceKanbanColumns.key,
};

type PluginDb = Awaited<ReturnType<typeof requirePluginDb>>;

function pluginPackQuery(db: PluginDb, userId: number) {
  return db
    .select(pluginPackSelection)
    .from(workspaceEditorialWorkItems)
    .innerJoin(
      workspaceNovels,
      and(
        eq(workspaceNovels.id, workspaceEditorialWorkItems.workspaceNovelId),
        // Binding boundary: paused/unlinked workspaceNovels hide their packs.
        eq(workspaceNovels.status, "active")
      )
    )
    .innerJoin(novels, eq(novels.id, workspaceNovels.novelId))
    .innerJoin(workspaceKanbanCards, eq(workspaceKanbanCards.id, workspaceEditorialWorkItems.cardId))
    .innerJoin(
      workspaceKanbanBoards,
      and(
        eq(workspaceKanbanBoards.id, workspaceKanbanCards.boardId),
        eq(workspaceKanbanBoards.workspaceId, workspaceNovels.workspaceId)
      )
    )
    .leftJoin(workspaceKanbanColumns, eq(workspaceKanbanColumns.id, workspaceKanbanCards.columnId))
    .innerJoin(
      workspaceWorkspaces,
      and(
        eq(workspaceWorkspaces.id, workspaceNovels.workspaceId),
        pluginWorkspaceVisibleCondition(userId)
      )
    );
}

export async function listPluginWorkspacePacks(
  workspaceId: number,
  userId: number
): Promise<PluginWorkspacePack[]> {
  const db = await requirePluginDb();
  return await pluginPackQuery(db, userId)
    .where(
      and(
        eq(workspaceNovels.workspaceId, workspaceId),
        pluginPackCondition()
      )
    )
    .orderBy(workspaceEditorialWorkItems.id);
}

export async function findPluginWorkspacePack(
  workspaceId: number,
  packId: number,
  userId: number
): Promise<PluginWorkspacePack | null> {
  const db = await requirePluginDb();
  const rows = await pluginPackQuery(db, userId)
    .where(
      and(
        eq(workspaceNovels.workspaceId, workspaceId),
        eq(workspaceEditorialWorkItems.id, packId),
        pluginPackCondition()
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

export type PluginPackChapter = {
  chapterId: number;
  packId: number;
  sourceTabId: string;
  tabOrder: number;
  title: string;
  chapterNumber: string | null;
  chapterTitle: string | null;
};

const pluginChapterSelection = {
  chapterId: workspaceEditorialDraftTabs.id,
  packId: workspaceEditorialDrafts.workItemId,
  sourceTabId: workspaceEditorialDraftTabs.sourceTabId,
  tabOrder: workspaceEditorialDraftTabs.tabOrder,
  title: workspaceEditorialDraftTabs.title,
  chapterNumber: workspaceEditorialDraftTabs.chapterNumber,
  chapterTitle: workspaceEditorialDraftTabs.chapterTitle,
};

/**
 * The tenant-proofed join chain from draft tabs down to the visible workspace
 * (tab -> draft -> work item -> active binding -> active card -> editorial
 * board -> workspace the bound user owns or is an active member of). Applied
 * to any select whose FROM is workspaceEditorialDraftTabs (or a table joined
 * onto it), so the chapter metadata reads and the IPE-PLUGIN-001E chapter
 * content read share ONE definition of "chapter of a visible pack".
 */
function joinLatestDraftChapters(query: any, userId: number) {
  return query
    .innerJoin(
      workspaceEditorialDrafts,
      eq(workspaceEditorialDrafts.id, workspaceEditorialDraftTabs.draftId)
    )
    .innerJoin(
      workspaceEditorialWorkItems,
      eq(workspaceEditorialWorkItems.id, workspaceEditorialDrafts.workItemId)
    )
    .innerJoin(
      workspaceNovels,
      and(
        eq(workspaceNovels.id, workspaceEditorialWorkItems.workspaceNovelId),
        // Binding boundary: paused/unlinked workspaceNovels hide their chapters.
        eq(workspaceNovels.status, "active")
      )
    )
    .innerJoin(workspaceKanbanCards, eq(workspaceKanbanCards.id, workspaceEditorialWorkItems.cardId))
    .innerJoin(
      workspaceKanbanBoards,
      and(
        eq(workspaceKanbanBoards.id, workspaceKanbanCards.boardId),
        eq(workspaceKanbanBoards.workspaceId, workspaceNovels.workspaceId)
      )
    )
    .innerJoin(
      workspaceWorkspaces,
      and(
        eq(workspaceWorkspaces.id, workspaceKanbanBoards.workspaceId),
        pluginWorkspaceVisibleCondition(userId)
      )
    );
}

/**
 * Chapter tabs of the LATEST draft version of one visible pack. The pack's
 * own tenancy predicate is joined INSIDE these queries, so a stale/foreign
 * packId or chapterId matches no rows at all. (The latest-version and pack
 * predicates are applied by each caller's WHERE - drizzle allows only one
 * where() per builder.)
 */
function pluginChapterQuery(db: PluginDb, userId: number) {
  return joinLatestDraftChapters(
    db.select(pluginChapterSelection).from(workspaceEditorialDraftTabs),
    userId
  );
}

export async function listPluginPackChapters(
  workspaceId: number,
  packId: number,
  userId: number
): Promise<PluginPackChapter[]> {
  const db = await requirePluginDb();
  const latestDraftVersion = sql`(
    select max(latestVersions.version) from ${workspaceEditorialDrafts} latestVersions
    where latestVersions.workItemId = ${workspaceEditorialDrafts.workItemId}
  )`;
  return await pluginChapterQuery(db, userId)
    .where(
      and(
        eq(workspaceWorkspaces.id, workspaceId),
        eq(workspaceEditorialWorkItems.id, packId),
        pluginPackCondition(),
        eq(workspaceEditorialDrafts.version, latestDraftVersion)
      )
    )
    .orderBy(workspaceEditorialDraftTabs.tabOrder);
}

export async function findPluginPackChapter(
  workspaceId: number,
  chapterId: number,
  userId: number
): Promise<PluginPackChapter | null> {
  const db = await requirePluginDb();
  const latestDraftVersion = sql`(
    select max(latestVersions.version) from ${workspaceEditorialDrafts} latestVersions
    where latestVersions.workItemId = ${workspaceEditorialDrafts.workItemId}
  )`;
  const rows = await pluginChapterQuery(db, userId)
    .where(
      and(
        eq(workspaceWorkspaces.id, workspaceId),
        eq(workspaceEditorialDraftTabs.id, chapterId),
        pluginPackCondition(),
        eq(workspaceEditorialDrafts.version, latestDraftVersion)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// IPE-PLUGIN-001E chapter content read. Same join chain and the same tenant
// predicate as the 001C chapter reads above, carried INSIDE each WHERE, so a
// foreign / paused / unlinked chapter matches no row at any page.
// ---------------------------------------------------------------------------

function latestDraftVersionOfTab() {
  return sql`(
    select max(latestVersions.version) from ${workspaceEditorialDrafts} latestVersions
    where latestVersions.workItemId = ${workspaceEditorialDrafts.workItemId}
  )`;
}

/** Identity + shape of one chapter of a visible pack's latest draft (no text). */
export type PluginChapterHeaderRow = {
  chapterId: number;
  packId: number;
  draftId: number;
  version: number;
  draftSha256: string;
  sourceTabId: string;
  tabOrder: number;
  title: string;
  chapterNumber: string | null;
  chapterTitle: string | null;
  structuralSha256: string;
  paragraphCount: number;
  /** MySQL CHAR_LENGTH total - a size hint, not a JS string length. */
  characterCount: number;
};

export async function findPluginChapterHeader(
  workspaceId: number,
  chapterId: number,
  userId: number
): Promise<PluginChapterHeaderRow | null> {
  const db = await requirePluginDb();
  const rows = await joinLatestDraftChapters(
    db
      .select({
        chapterId: workspaceEditorialDraftTabs.id,
        packId: workspaceEditorialDrafts.workItemId,
        draftId: workspaceEditorialDrafts.id,
        version: workspaceEditorialDrafts.version,
        draftSha256: workspaceEditorialDrafts.draftSha256,
        sourceTabId: workspaceEditorialDraftTabs.sourceTabId,
        tabOrder: workspaceEditorialDraftTabs.tabOrder,
        title: workspaceEditorialDraftTabs.title,
        chapterNumber: workspaceEditorialDraftTabs.chapterNumber,
        chapterTitle: workspaceEditorialDraftTabs.chapterTitle,
        structuralSha256: workspaceEditorialDraftTabs.structuralSha256,
        paragraphCount: sql<string>`(
          select count(*) from ${workspaceEditorialDraftParagraphs} counted
          where counted.draftTabId = ${workspaceEditorialDraftTabs.id}
        )`,
        characterCount: sql<string>`(
          select coalesce(sum(char_length(counted.text)), 0)
          from ${workspaceEditorialDraftParagraphs} counted
          where counted.draftTabId = ${workspaceEditorialDraftTabs.id}
        )`,
      })
      .from(workspaceEditorialDraftTabs),
    userId
  )
    .where(
      and(
        eq(workspaceWorkspaces.id, workspaceId),
        eq(workspaceEditorialDraftTabs.id, chapterId),
        pluginPackCondition(),
        eq(workspaceEditorialDrafts.version, latestDraftVersionOfTab())
      )
    )
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    chapterId: Number(row.chapterId),
    packId: Number(row.packId),
    draftId: Number(row.draftId),
    version: Number(row.version),
    tabOrder: Number(row.tabOrder),
    paragraphCount: Number(row.paragraphCount),
    characterCount: Number(row.characterCount),
  };
}

export type PluginChapterParagraphRow = {
  paragraphKey: string;
  paragraphFingerprint: string;
  paragraphOrder: number;
  text: string;
};

/**
 * One keyset page of a chapter's paragraphs, pinned to `draftId` - the draft
 * the caller proved current a moment earlier. If the pack was edited in
 * between, that draft is no longer the latest version and this returns no
 * rows (the caller turns that into DRAFT_CONFLICT instead of mixing versions).
 */
export async function listPluginChapterParagraphRows(input: {
  workspaceId: number;
  chapterId: number;
  userId: number;
  draftId: number;
  afterParagraphOrder: number;
  limit: number;
}): Promise<PluginChapterParagraphRow[]> {
  const db = await requirePluginDb();
  const rows = await joinLatestDraftChapters(
    db
      .select({
        paragraphKey: workspaceEditorialDraftParagraphs.paragraphKey,
        paragraphFingerprint: workspaceEditorialDraftParagraphs.paragraphFingerprint,
        paragraphOrder: workspaceEditorialDraftParagraphs.paragraphOrder,
        text: workspaceEditorialDraftParagraphs.text,
      })
      .from(workspaceEditorialDraftParagraphs)
      // The tenant chain starts at the chapter tab, not at the paragraph.
      .innerJoin(
        workspaceEditorialDraftTabs,
        eq(workspaceEditorialDraftTabs.id, workspaceEditorialDraftParagraphs.draftTabId)
      ),
    input.userId
  )
    .where(
      and(
        eq(workspaceWorkspaces.id, input.workspaceId),
        eq(workspaceEditorialDraftTabs.id, input.chapterId),
        pluginPackCondition(),
        eq(workspaceEditorialDrafts.version, latestDraftVersionOfTab()),
        eq(workspaceEditorialDrafts.id, input.draftId),
        gt(workspaceEditorialDraftParagraphs.paragraphOrder, input.afterParagraphOrder)
      )
    )
    .orderBy(asc(workspaceEditorialDraftParagraphs.paragraphOrder))
    .limit(input.limit);
  return rows.map((row: { paragraphOrder: number | string }) => ({
    ...row,
    paragraphOrder: Number(row.paragraphOrder),
  }));
}

// ---------------------------------------------------------------------------
// IPE-PLUGIN-002C catalog draft writes. Every helper takes the transaction the
// write runs in. The caller opens it through the catalog write helpers
// (server/authz/catalogAccess), which lock the actor row and the novel row, so
// two writers of one novel - or two retries of one request - are serialized.
// The idempotency ledger row commits in the SAME transaction as the write it
// stands for, or not at all.
// ---------------------------------------------------------------------------

/** One whole catalog novel row, locked - the revision is a hash of every column. */
export async function lockPluginCatalogNovel(
  tx: PluginDbExecutor,
  novelId: number
): Promise<Novel | null> {
  const rows = await tx.select().from(novels).where(eq(novels.id, novelId)).limit(1).for("update");
  return rows[0] ?? null;
}

/** One whole episode row, locked - taken AFTER the novel row, never before. */
export async function lockPluginCatalogEpisode(
  tx: PluginDbExecutor,
  episodeId: number
): Promise<Episode | null> {
  const rows = await tx.select().from(episodes).where(eq(episodes.id, episodeId)).limit(1).for("update");
  return rows[0] ?? null;
}

/** The namespace of one idempotency key: the account, the client, the tool. */
export type PluginCatalogWriteKey = {
  actorUserId: number;
  clientId: string;
  capability: string;
  idempotencyKey: string;
};

/**
 * The ledger row of a key - i.e. the write already happened. A plain read:
 * the caller holds the lock that serializes the key's namespace.
 */
export async function findPluginCatalogWriteRequest(
  tx: PluginDbExecutor,
  key: PluginCatalogWriteKey
): Promise<PluginCatalogWriteRequest | null> {
  const rows = await tx
    .select()
    .from(pluginCatalogWriteRequests)
    .where(
      and(
        eq(pluginCatalogWriteRequests.actorUserId, key.actorUserId),
        eq(pluginCatalogWriteRequests.clientId, key.clientId),
        eq(pluginCatalogWriteRequests.capability, key.capability),
        eq(pluginCatalogWriteRequests.idempotencyKey, key.idempotencyKey)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Records an accepted write on its ledger. The account is a classified
 * mutation subject (the row is keyed by it), so the guard runs first; a
 * duplicate here means the same key was written concurrently, and the failed
 * statement rolls the whole transaction - the write included - back.
 */
export async function insertPluginCatalogWriteRequest(
  tx: PluginDbExecutor,
  input: {
    actorUserId: number;
    clientId: string;
    capability: string;
    idempotencyKey: string;
    payloadSha256: string;
    novelId: number;
    responseJson: string;
  }
): Promise<void> {
  const userId = input.actorUserId;
  await assertAccountMergeClassifiedMutationAllowed(userId, tx);
  await tx.insert(pluginCatalogWriteRequests).values(input);
}

// ---------------------------------------------------------------------------
// IPE-PLUGIN-002C-R1: the categories of a draft novel. Before this the table
// was written by the seed only, so these are its first production writers.
// novelCategories carries NO foreign key: a category id that does not exist,
// or that is deleted while the write runs, would be linked silently. The
// category rows are therefore locked in id order for the rest of the
// transaction (one order, so two transactions naming overlapping ids cannot
// deadlock). They are taken AFTER the novel row the caller already holds.
// ---------------------------------------------------------------------------

/** How many of the named categories exist, each locked until the transaction ends. */
export async function lockPluginCategories(tx: PluginDbExecutor, ids: readonly number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const rows = await tx
    .select({ id: categories.id })
    .from(categories)
    .where(inArray(categories.id, ids.slice()))
    .orderBy(asc(categories.id))
    .for("update");
  return rows.length;
}

/**
 * The novel's category ids, ascending.
 *
 * A plain read, on purpose. Every writer of a novel's joins is a catalog
 * draft write, and each holds the novel row from before its first plain read
 * (withCatalogNovelWrite takes its locks with locking reads only), so the
 * transaction's read view always postdates the last writer's commit. A
 * locking range read here would instead take gap locks on the novelId index,
 * and two writes of DIFFERENT novels whose joins fall in one gap would then
 * deadlock on their inserts.
 */
export async function listPluginNovelCategoryIds(tx: PluginDbExecutor, novelId: number): Promise<number[]> {
  const rows = await tx
    .select({ categoryId: novelCategories.categoryId })
    .from(novelCategories)
    .where(eq(novelCategories.novelId, novelId))
    .orderBy(asc(novelCategories.categoryId));
  return rows.map(row => Number(row.categoryId));
}

/**
 * Makes `categoryIds` the novel's WHOLE set of categories: the joins that are
 * not in the list go, the ones that are missing come. Returns whether any row
 * changed. The caller holds the novel row, so two writers cannot interleave
 * here; the joins are read like listPluginNovelCategoryIds and removed by
 * primary key, so this takes record locks only.
 */
export async function replacePluginNovelCategories(
  tx: PluginDbExecutor,
  novelId: number,
  categoryIds: readonly number[]
): Promise<boolean> {
  const wanted = new Set<number>(categoryIds);
  const current = await tx
    .select({ id: novelCategories.id, categoryId: novelCategories.categoryId })
    .from(novelCategories)
    .where(eq(novelCategories.novelId, novelId))
    .orderBy(asc(novelCategories.id));
  const present = new Set<number>();
  const remove: number[] = [];
  for (const row of current) {
    const id = Number(row.categoryId);
    present.add(id);
    if (!wanted.has(id)) remove.push(Number(row.id));
  }
  const add: number[] = [];
  categoryIds.forEach(id => {
    if (!present.has(id)) add.push(id);
  });
  // Both halves always run: a set that swaps one category for another removes
  // AND adds, so neither may end the other's work.
  let changed = false;
  if (remove.length > 0) {
    const removed = await tx.delete(novelCategories).where(inArray(novelCategories.id, remove));
    if (affectedRowCount(removed) > 0) changed = true;
  }
  if (add.length > 0) {
    await tx.insert(novelCategories).values(add.map(categoryId => ({ novelId, categoryId })));
    changed = true;
  }
  return changed;
}

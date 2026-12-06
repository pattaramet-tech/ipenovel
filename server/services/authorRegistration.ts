import { and, desc, eq, lt } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { authorRegistrations, users } from "../../drizzle/schema";
import * as db from "../db";

type AdminAction = "invite" | "approve" | "reject";
const fail = (code: "FORBIDDEN" | "NOT_FOUND" | "CONFLICT", message: string): never => {
  throw new TRPCError({ code, message });
};
async function database() {
  await db.assertDatabaseAvailable();
  const value = await db.getDb();
  if (!value) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
  return value;
}
export async function ownRegistration(userId: number) {
  const conn = await database();
  const [row] = await conn.select({ status: authorRegistrations.status, revision: authorRegistrations.revision, googleIdentityId: authorRegistrations.googleIdentityId })
    .from(authorRegistrations).where(eq(authorRegistrations.userId, userId));
  const identity = row ? await db.getAuthIdentityByUserAndProvider(userId, "google") : undefined;
  return row && identity?.id === row.googleIdentityId
    ? {status: row.status, revision: row.revision}
    : {status: "not_invited" as const, revision: null};
}
export async function listRegistrations(actorAdminId: number, beforeUserId?: number) {
  const conn = await database();
  const [actor] = await conn.select({role: users.role}).from(users).where(eq(users.id,actorAdminId));
  if (actor?.role !== "admin") return fail("FORBIDDEN", "Admin access required");
  const rows = await conn.select({
    userId: authorRegistrations.userId, status: authorRegistrations.status, revision: authorRegistrations.revision,
    invitedAt: authorRegistrations.invitedAt, submittedAt: authorRegistrations.submittedAt,
    decidedAt: authorRegistrations.decidedAt, name: users.name, role: users.role,
  }).from(authorRegistrations).innerJoin(users, eq(users.id, authorRegistrations.userId))
    .where(beforeUserId === undefined ? undefined : lt(authorRegistrations.userId, beforeUserId))
    .orderBy(desc(authorRegistrations.userId)).limit(51);
  return { rows: rows.slice(0, 50), nextCursor: rows.length > 50 ? rows[49].userId : null };
}
export async function submitRegistration(userId: number, expectedRevision: number) {
  const conn = await database();
  return conn.transaction(async tx => {
    // Same user-row lock used by role updates and account merges.
    const user = await db.lockUserRowForUpdate(userId, tx);
    if (!user || user.role !== "user") return fail("FORBIDDEN", "Author registration unavailable");
    await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);
    const identity = await db.getAuthIdentityByUserAndProvider(userId, "google", tx);
    if (!identity) return fail("FORBIDDEN", "Linked Google account required");
    const [row] = await tx.select().from(authorRegistrations)
      .where(eq(authorRegistrations.userId, userId)).for("update");
    if (!row || row.status !== "invited" || row.googleIdentityId !== identity.id) return fail("FORBIDDEN", "Author registration unavailable");
    if (row.revision !== expectedRevision) return fail("CONFLICT", "Registration cycle changed");
    await tx.update(authorRegistrations).set({ status: "pending", submittedAt: new Date() })
      .where(and(eq(authorRegistrations.userId, userId), eq(authorRegistrations.status, "invited")));
    return { status: "pending" as const };
  });
}
export async function manageRegistration(actorAdminId: number, userId: number, action: AdminAction, expectedRevision?: number) {
  const conn = await database();
  return conn.transaction(async tx => {
    // Preserve the existing admin role-update lock hierarchy.
    await db.lockAdminRoleRows(tx);
    const locked = new Map<number, Awaited<ReturnType<typeof db.lockUserRowForUpdate>>>();
    for (const id of Array.from(new Set([actorAdminId, userId])).sort((a,b) => a-b)) {
      locked.set(id, await db.lockUserRowForUpdate(id, tx));
    }
    if (locked.get(actorAdminId)?.role !== "admin") return fail("FORBIDDEN", "Admin access required");
    const target = locked.get(userId);
    if (!target) return fail("NOT_FOUND", "User not found");
    if (target.role !== "user") return fail("CONFLICT", "Only reader accounts can apply");
    await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);
    const [row] = await tx.select().from(authorRegistrations)
      .where(eq(authorRegistrations.userId, userId)).for("update");
    const now = new Date();
    if (action === "invite") {
      if (row && row.status !== "rejected") return fail("CONFLICT", "Registration already exists");
      const identity = await db.getAuthIdentityByUserAndProvider(userId, "google", tx);
      if (!identity) return fail("FORBIDDEN", "Linked Google account required");
      const values = { status: "invited" as const, googleIdentityId: identity.id, revision: (row?.revision ?? 0) + 1, invitedByAdminId: actorAdminId,
        invitedAt: now, submittedAt: null, decidedByAdminId: null, decidedAt: null };
      if (row) await tx.update(authorRegistrations).set(values).where(eq(authorRegistrations.userId, userId));
      else await tx.insert(authorRegistrations).values({ userId, ...values });
      return { status: "invited" as const };
    }
    if (!row || (action === "approve" ? row.status !== "pending" : !["invited","pending"].includes(row.status))) {
      return fail("CONFLICT", "Registration state changed");
    }
    if (row.revision !== expectedRevision) return fail("CONFLICT", "Registration cycle changed");
    if (action === "approve") {
      const identity = await db.getAuthIdentityByUserAndProvider(userId, "google", tx);
      if (!identity || identity.id !== row.googleIdentityId) return fail("FORBIDDEN", "Invited Google identity no longer matches");
      const applied = await db.updateAdminUserFields({userId, expectedRole:"user", role:"author"}, tx);
      if (!applied) return fail("CONFLICT", "Account state changed");
      await db.insertAdminUserAuditLog({
        actorAdminId, targetUserId: userId, action:"update_role",
        reason:"Author registration approved",
        safeMetadata:{fieldChanged:"role",roleBefore:"user",roleAfter:"author",googleConnected:true},
      }, tx);
    }
    const status = action === "approve" ? "approved" as const : "rejected" as const;
    await tx.update(authorRegistrations).set({status, decidedAt: now, decidedByAdminId: actorAdminId})
      .where(eq(authorRegistrations.userId, userId));
    return {status};
  });
}

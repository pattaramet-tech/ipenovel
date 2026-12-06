import { desc, eq, lt } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { authorRegistrations, users } from "../../drizzle/schema";
import * as db from "../db";

type AdminAction = "approve" | "reject";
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
  const identity = await db.getAuthIdentityByUserAndProvider(userId, "google");
  if (!identity) return {status:"google_required" as const, revision:null};
  if (!row) return {status:"eligible" as const, revision:0};
  // Old invitation rows are not a prerequisite or an authorization grant.
  if (row.status === "invited") return {status:"eligible" as const, revision:row.revision};
  if (row.status === "rejected") return {status:"rejected" as const, revision:row.revision};
  if (identity.id !== row.googleIdentityId) return {status:"identity_changed" as const, revision:null};
  return {status:row.status, revision:row.revision};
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
    if ((row?.revision ?? 0) !== expectedRevision) return fail("CONFLICT", "Registration cycle changed");
    if (row && row.status !== "invited" && row.status !== "rejected") {
      return fail("CONFLICT", "Registration already submitted");
    }
    const values = {status:"pending" as const, googleIdentityId:identity.id,
      revision:(row?.revision ?? 0)+1, submittedAt:new Date(), decidedByAdminId:null, decidedAt:null};
    if (row) {
      // Preserve historical invitation attribution on existing rows.
      await tx.update(authorRegistrations).set(values).where(eq(authorRegistrations.userId,userId));
    } else {
      await tx.insert(authorRegistrations).values({userId,invitedByAdminId:null,...values});
    }
    return {status:"pending" as const};
  });
}
export async function manageRegistration(actorAdminId: number, userId: number, action: AdminAction, expectedRevision: number) {
  const conn = await database();
  return conn.transaction(async tx => {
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
    if (!row || row.status !== "pending") return fail("CONFLICT", "Registration state changed");
    if (row.revision !== expectedRevision) return fail("CONFLICT", "Registration cycle changed");
    if (action === "approve") {
      const identity = await db.getAuthIdentityByUserAndProvider(userId, "google", tx);
      if (!identity || identity.id !== row.googleIdentityId) return fail("FORBIDDEN", "Submitted Google identity no longer matches");
      const applied = await db.updateAdminUserFields({userId, expectedRole:"user", role:"author"}, tx);
      if (!applied) return fail("CONFLICT", "Account state changed");
      await db.insertAdminUserAuditLog({
        actorAdminId, targetUserId: userId, action:"update_role",
        reason:"Author registration approved",
        safeMetadata:{fieldChanged:"role",roleBefore:"user",roleAfter:"author",googleConnected:true},
      }, tx);
    }
    const status = action === "approve" ? "approved" as const : "rejected" as const;
    await tx.update(authorRegistrations).set({status, decidedAt: new Date(), decidedByAdminId: actorAdminId})
      .where(eq(authorRegistrations.userId, userId));
    return {status};
  });
}

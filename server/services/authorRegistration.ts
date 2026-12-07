import { and, count, desc, eq, lt, isNotNull } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { authorRegistrations, authorBankProfiles, users } from "../../drizzle/schema";
import { storedAuthorApplicationSchema, type AuthorApplication } from "../../shared/authorRegistration";
import { encryptAuthorApplication, decryptAuthorApplication, encryptAuthorBankDetails, decryptAuthorBankDetails } from "./authorBankProfileCipher";
import * as db from "../db";

type AdminAction = "approve" | "reject";
type RegistrationStatus = typeof authorRegistrations.$inferSelect.status;
const fail = (code: "FORBIDDEN" | "NOT_FOUND" | "CONFLICT", message: string): never => {
  throw new TRPCError({ code, message });
};
async function database() {
  await db.assertDatabaseAvailable();
  const value = await db.getDb();
  if (!value) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
  return value;
}
async function requireAdmin(conn:Awaited<ReturnType<typeof database>>,actorAdminId:number) {
  const [actor] = await conn.select({role: users.role}).from(users).where(eq(users.id,actorAdminId));
  if (actor?.role !== "admin") return fail("FORBIDDEN", "Admin access required");
}
export async function ownRegistration(userId: number) {
  const conn = await database();
  const [row] = await conn.select({ status: authorRegistrations.status, revision: authorRegistrations.revision, googleIdentityId: authorRegistrations.googleIdentityId, complete:isNotNull(authorRegistrations.encryptedApplication) })
    .from(authorRegistrations).where(eq(authorRegistrations.userId, userId));
  const identity = await db.getAuthIdentityByUserAndProvider(userId, "google");
  if (!identity) return {status:"google_required" as const, revision:null};
  const email=identity.emailAtLink;
  if (!row) return {status:"eligible" as const, revision:0,email};
  if (row.status === "invited") return {status:"eligible" as const, revision:row.revision,email};
  if (row.status === "rejected") return {status:"rejected" as const, revision:row.revision,email};
  if (identity.id !== row.googleIdentityId) return {status:"identity_changed" as const, revision:null};
  if (row.status==="pending"&&!row.complete) return {status:"needs_details" as const,revision:row.revision,email};
  return {status:row.status, revision:row.revision};
}
export async function listRegistrations(actorAdminId: number, beforeUserId?: number, status?:RegistrationStatus) {
  const conn = await database();
  await requireAdmin(conn,actorAdminId);
  const rows = await conn.select({
    userId: authorRegistrations.userId, status: authorRegistrations.status, revision: authorRegistrations.revision,
    invitedAt: authorRegistrations.invitedAt, submittedAt: authorRegistrations.submittedAt,
    decidedAt: authorRegistrations.decidedAt, name: users.name, role: users.role,
    complete:isNotNull(authorRegistrations.encryptedApplication),
  }).from(authorRegistrations).innerJoin(users, eq(users.id, authorRegistrations.userId))
    .where(and(beforeUserId === undefined ? undefined : lt(authorRegistrations.userId, beforeUserId),status===undefined?undefined:eq(authorRegistrations.status,status)))
    .orderBy(desc(authorRegistrations.userId)).limit(51);
  return { rows: rows.slice(0, 50).map(row=>({...row,complete:Boolean(row.complete)})), nextCursor: rows.length > 50 ? rows[49].userId : null };
}
export async function pendingRegistrationCount(actorAdminId:number) {
  const conn=await database();
  await requireAdmin(conn,actorAdminId);
  const [row]=await conn.select({pending:count()}).from(authorRegistrations).where(eq(authorRegistrations.status,"pending"));
  return {pending:row.pending};
}
export async function listAuthors(actorAdminId:number,beforeUserId?:number) {
  const conn=await database();
  await requireAdmin(conn,actorAdminId);
  const rows=await conn.select({userId:users.id,name:users.name,penName:users.authorName,bankConfigured:isNotNull(authorBankProfiles.userId)})
    .from(users).leftJoin(authorBankProfiles,eq(authorBankProfiles.userId,users.id))
    .where(and(eq(users.role,"author"),beforeUserId===undefined?undefined:lt(users.id,beforeUserId))).orderBy(desc(users.id)).limit(51);
  return {rows:rows.slice(0,50).map(row=>({...row,bankConfigured:Boolean(row.bankConfigured)})),nextCursor:rows.length>50?rows[49].userId:null};
}
export async function registrationDetails(actorAdminId:number,userId:number,revision:number) {
  const conn=await database();
  return conn.transaction(async tx=>{
    // Serialize the review against role revocation and registration revisions.
    if((await db.lockUserRowForUpdate(actorAdminId,tx))?.role!=="admin")return fail("FORBIDDEN","Admin access required");
    const [row]=await tx.select().from(authorRegistrations).where(eq(authorRegistrations.userId,userId));
    if(!row||row.revision!==revision)return fail("CONFLICT","Registration state changed");
    if(!row.encryptedApplication)return {complete:false as const};
    const data=decryptAuthorApplication(row.encryptedApplication,userId,revision);
    return {complete:true as const,legalName:data.legalName,penName:data.penName,email:data.email,phone:data.phone,
      bankName:data.bank.bankName,accountHolder:data.bank.accountHolder,last4:data.bank.accountNumber.slice(-4),noticeVersion:data.noticeVersion};
  });
}
export async function submitRegistration(userId: number, expectedRevision: number, application:AuthorApplication) {
  const conn = await database();
  return conn.transaction(async tx => {
    const user = await db.lockUserRowForUpdate(userId, tx);
    if (!user || user.role !== "user") return fail("FORBIDDEN", "Author registration unavailable");
    await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);
    const identity = await db.getAuthIdentityByUserAndProvider(userId, "google", tx);
    if (!identity) return fail("FORBIDDEN", "Linked Google account required");
    const [row] = await tx.select().from(authorRegistrations)
      .where(eq(authorRegistrations.userId, userId)).for("update");
    if ((row?.revision ?? 0) !== expectedRevision) return fail("CONFLICT", "Registration cycle changed");
    const incompletePending=row?.status==="pending"&&!row.encryptedApplication;
    if(incompletePending&&row.googleIdentityId!==identity.id)return fail("FORBIDDEN","Submitted Google identity no longer matches");
    if (row && row.status !== "invited" && row.status !== "rejected" && !incompletePending) {
      return fail("CONFLICT", "Registration already submitted");
    }
    // Never silently overwrite unreadable existing application data.
    if(row?.encryptedApplication)decryptAuthorApplication(row.encryptedApplication,userId,row.revision);
    const revision=expectedRevision+1;
    const details=storedAuthorApplicationSchema.parse({...application,email:identity.emailAtLink});
    const encryptedApplication=encryptAuthorApplication(details,userId,revision);
    const values = {status:"pending" as const, googleIdentityId:identity.id, encryptedApplication,
      revision, submittedAt:new Date(), decidedByAdminId:null, decidedAt:null};
    if (row) await tx.update(authorRegistrations).set(values).where(eq(authorRegistrations.userId,userId));
    else await tx.insert(authorRegistrations).values({userId,invitedByAdminId:null,...values});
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
      if(!row.encryptedApplication)return fail("CONFLICT","กรุณาให้ผู้สมัครกรอกใบสมัครให้ครบถ้วนก่อน");
      const application=decryptAuthorApplication(row.encryptedApplication,userId,row.revision);
      const [existingBank]=await tx.select().from(authorBankProfiles).where(eq(authorBankProfiles.userId,userId)).for("update");
      if(existingBank){
        const existing=decryptAuthorBankDetails(existingBank.encryptedDetails,userId,existingBank.revision);
        if(existing.bankName!==application.bank.bankName||existing.accountHolder!==application.bank.accountHolder||existing.accountNumber!==application.bank.accountNumber)return fail("CONFLICT","บัญชีรับเงินเดิมไม่ตรงกับใบสมัคร กรุณาตรวจสอบก่อนอนุมัติ");
      }else{
        await tx.insert(authorBankProfiles).values({userId,revision:1,encryptedDetails:encryptAuthorBankDetails(application.bank,userId,1)});
      }
      const applied = await db.updateAdminUserFields({userId, expectedRole:"user", role:"author"}, tx);
      if (!applied) return fail("CONFLICT", "Account state changed");
      await tx.update(users).set({authorName:application.penName}).where(eq(users.id,userId));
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

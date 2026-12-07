import { eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { users, authorRegistrations, authorBankProfiles } from "../../drizzle/schema";
import * as db from "../db";
import { decryptAuthorApplication, decryptAuthorBankDetails } from "./authorBankProfileCipher";

async function database() {
  await db.assertDatabaseAvailable();
  const conn=await db.getDb();
  if(!conn) throw new TRPCError({code:"SERVICE_UNAVAILABLE"});
  return conn;
}
type Transaction=Parameters<Parameters<Awaited<ReturnType<typeof database>>["transaction"]>[0]>[0];
async function authorize(tx:Transaction,actorAdminId:number,userId:number) {
  // Follow the existing admin role-change lock hierarchy.
  await db.lockAdminRoleRows(tx);
  const locked=new Map<number,Awaited<ReturnType<typeof db.lockUserRowForUpdate>>>();
  for(const id of Array.from(new Set([actorAdminId,userId])).sort((a,b)=>a-b)){
    locked.set(id,await db.lockUserRowForUpdate(id,tx));
  }
  if(locked.get(actorAdminId)?.role!=="admin") throw new TRPCError({code:"FORBIDDEN"});
  if(locked.get(userId)?.role!=="author") throw new TRPCError({code:"NOT_FOUND",message:"ไม่พบบัญชีนักเขียน"});
  await db.assertAccountMergeClassifiedMutationAllowed(actorAdminId,tx);
  await db.assertAccountMergeClassifiedMutationAllowed(userId,tx);
}
export async function getAdminAuthorProfile(actorAdminId:number,userId:number) {
  const conn=await database();
  return conn.transaction(async tx=>{
    await authorize(tx,actorAdminId,userId);
    const [user]=await tx.select({name:users.name,penName:users.authorName}).from(users).where(eq(users.id,userId));
    const identity=await db.getAuthIdentityByUserAndProvider(userId,"google",tx);
    const [registration]=await tx.select().from(authorRegistrations).where(eq(authorRegistrations.userId,userId));
    // Historical application personal data is shown only for the matching approved identity.
    const application=registration?.status==="approved"&&registration.encryptedApplication&&identity?.id===registration.googleIdentityId
      ?decryptAuthorApplication(registration.encryptedApplication,userId,registration.revision):null;
    const [row]=await tx.select().from(authorBankProfiles).where(eq(authorBankProfiles.userId,userId));
    const bank=row?decryptAuthorBankDetails(row.encryptedDetails,userId,row.revision):null;
    return {
      userId,name:user.name,penName:user.penName,googleEmail:identity?.emailAtLink??null,
      legalName:application?.legalName??null,phone:application?.phone??null,
      applicationDetailsAvailable:application!==null,
      bank:row&&bank?{configured:true as const,bankName:bank.bankName,accountHolder:bank.accountHolder,last4:bank.accountNumber.slice(-4),revision:row.revision,updatedAt:row.updatedAt}:{configured:false as const},
    };
  });
}
export async function revealAdminAuthorBankAccount(actorAdminId:number,userId:number,expectedRevision:number) {
  const conn=await database();
  // No account number leaves the transaction unless its audit insert commits.
  return conn.transaction(async tx=>{
    await authorize(tx,actorAdminId,userId);
    const [row]=await tx.select().from(authorBankProfiles).where(eq(authorBankProfiles.userId,userId)).for("update");
    if(!row) throw new TRPCError({code:"NOT_FOUND",message:"นักเขียนยังไม่ได้ตั้งค่าบัญชีรับเงิน"});
    if(row.revision!==expectedRevision) throw new TRPCError({code:"CONFLICT",message:"บัญชีรับเงินเปลี่ยนแปลง กรุณาเปิดข้อมูลล่าสุด"});
    const bank=decryptAuthorBankDetails(row.encryptedDetails,userId,row.revision);
    await db.insertAdminUserAuditLog({
      actorAdminId,targetUserId:userId,action:"view_author_bank_account",
      reason:"Author payout account review",
      safeMetadata:{bankProfileRevision:row.revision,purpose:"payout_review"},
    },tx);
    return {userId,revision:row.revision,accountNumber:bank.accountNumber};
  });
}

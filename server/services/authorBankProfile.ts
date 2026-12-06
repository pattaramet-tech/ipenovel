import { eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { authorBankProfiles } from "../../drizzle/schema";
import type { AuthorBankSave } from "../../shared/authorBankProfile";
import * as db from "../db";
import { decryptAuthorBankDetails, encryptAuthorBankDetails } from "./authorBankProfileCipher";

async function database() {
  await db.assertDatabaseAvailable();
  const conn=await db.getDb();
  if(!conn) throw new TRPCError({code:"SERVICE_UNAVAILABLE"});
  return conn;
}
function requireOwnerRole(user:{role:string}|undefined|null) {
  // Legacy admins can publish novels too; neither role can target another account.
  if(user?.role!=="author" && user?.role!=="admin") throw new TRPCError({code:"FORBIDDEN"});
}
function masked(row:typeof authorBankProfiles.$inferSelect) {
  const details=decryptAuthorBankDetails(row.encryptedDetails,row.userId,row.revision);
  return {configured:true as const,bankName:details.bankName,last4:details.accountNumber.slice(-4),revision:row.revision,updatedAt:row.updatedAt};
}
export async function getOwnAuthorBankProfile(userId:number) {
  const conn=await database();
  return conn.transaction(async tx=>{
    requireOwnerRole(await db.lockUserRowForUpdate(userId,tx));
    await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);
    const [row]=await tx.select().from(authorBankProfiles).where(eq(authorBankProfiles.userId,userId));
    return row?masked(row):{configured:false as const,revision:0};
  });
}
export async function saveOwnAuthorBankProfile(userId:number,input:AuthorBankSave) {
  const conn=await database();
  return conn.transaction(async tx=>{
    requireOwnerRole(await db.lockUserRowForUpdate(userId,tx));
    await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);
    const [row]=await tx.select().from(authorBankProfiles).where(eq(authorBankProfiles.userId,userId)).for("update");
    if((row?.revision??0)!==input.expectedRevision) throw new TRPCError({code:"CONFLICT",message:"ข้อมูลบัญชีมีการเปลี่ยนแปลง กรุณาโหลดข้อมูลล่าสุด"});
    // Fail closed on unavailable/mismatched keys before replacing an existing account.
    if(row) decryptAuthorBankDetails(row.encryptedDetails,userId,row.revision);
    const revision=input.expectedRevision+1;
    const details={bankName:input.bankName,accountHolder:input.accountHolder,accountNumber:input.accountNumber};
    const values={encryptedDetails:encryptAuthorBankDetails(details,userId,revision),revision,updatedAt:new Date()};
    if(row) await tx.update(authorBankProfiles).set(values).where(eq(authorBankProfiles.userId,userId));
    else await tx.insert(authorBankProfiles).values({userId,...values});
    return {configured:true as const,bankName:details.bankName,last4:details.accountNumber.slice(-4),revision,updatedAt:values.updatedAt};
  });
}

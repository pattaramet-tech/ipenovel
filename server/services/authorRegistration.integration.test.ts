import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { authIdentities, users, adminUserAuditLogs, authorRegistrations, authorBankProfiles } from "../../drizzle/schema";
import { appRouter } from "../routers";
import * as databaseQueries from "../db";
import type { TrpcContext } from "../_core/context";
import { ensureVerifiedTestDb } from "../test-helpers/testDb";
import { createTestUser, uniqueTestTag } from "../test-helpers/fixtures";

const rawCaller = (id: number | null, role: "user" | "author" | "admin" = "user") =>
  appRouter.createCaller({
    user: id === null ? null : { id, role } as TrpcContext["user"],
    req: { protocol:"https", headers:{} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  }).authorRegistration;
import { APPLICATION_NOTICE_VERSION } from "../../shared/authorRegistration";
import { decryptAuthorBankDetails, encryptAuthorBankDetails, decryptAuthorApplication } from "./authorBankProfileCipher";
const application={legalName:"Test Applicant",penName:"Test Writer",phone:"0812345678",bank:{bankName:"Test Bank",accountHolder:"Test Applicant",accountNumber:"0012345678"},consent:true as const,noticeVersion:APPLICATION_NOTICE_VERSION};
const caller=(id:number|null,role:"user"|"author"|"admin"="user")=>{
  const raw=rawCaller(id,role), binding={expectedAccountId:id??1};
  return {
    submit:(input:{revision:number})=>raw.submit({...binding,application,...input}),
    status:()=>raw.status(binding),
    list:(input:{beforeUserId?:number;status?:"pending"|"approved"|"rejected"|"invited"})=>raw.list({...binding,...input}),
    manage:(input:Omit<Parameters<typeof raw.manage>[0],"expectedAccountId">)=>raw.manage({...binding,...input}),
    details:(userId:number,revision:number)=>raw.details({...binding,userId,revision}),
    pendingCount:()=>raw.pendingCount(binding),
    authors:()=>raw.authors(binding),
  };
};
const manage = (userId:number, action:"approve"|"reject",revision=1) => ({userId,action,revision,confirmText:action.toUpperCase()+" "+userId});
async function linkedUser() {
  const db=await ensureVerifiedTestDb();
  const {id}=await createTestUser();
  const tag=uniqueTestTag("reg");
  await db.insert(authIdentities).values({userId:id,provider:"google",providerSubject:tag,emailAtLink:tag+"@example.test"});
  return id;
}
async function roleOf(id:number) {
  const db=await ensureVerifiedTestDb();
  const [row]=await db.select({role:users.role}).from(users).where(eq(users.id,id));
  return row.role;
}
describe("self-service author registration with admin approval",()=>{
  let admin:number;
  beforeEach(()=>vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,23).toString("base64")));
  afterEach(()=>vi.unstubAllEnvs());
  beforeAll(async()=>{
    await ensureVerifiedTestDb();
    admin=(await createTestUser({role:"admin"})).id;
  });
  it("denies guests, unlinked accounts, non-admin decisions and spoofed target IDs",async()=>{
    const user=await linkedUser(), unlinked=(await createTestUser()).id, other=await linkedUser();
    await expect(caller(null).submit({revision:0})).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(null).status()).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(unlinked).submit({revision:0})).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await caller(unlinked).status()).toEqual({status:"google_required",revision:null});
    await expect(caller(user).manage(manage(user,"approve"))).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(user).list({})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(other,"admin").list({})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(other,"admin").manage(manage(user,"approve"))).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(user).submit({revision:0,userId:other} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(caller(admin,"admin").manage({...manage(user,"approve"),action:"invite"} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(caller(admin,"admin").manage(manage(user,"approve"))).rejects.toMatchObject({code:"CONFLICT"});
    expect(await caller(user).status()).toMatchObject({status:"eligible",revision:0});
    expect(await roleOf(user)).toBe("user");
  });
  it("submits without an invitation, serializes duplicates, and preserves reader role",async()=>{
    const user=await linkedUser(), other=await linkedUser();
    const attempts=await Promise.allSettled([caller(user).submit({revision:0}),caller(user).submit({revision:0})]);
    expect(attempts.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    expect(await caller(user).status()).toEqual({status:"pending",revision:1});
    expect(await caller(other).status()).toMatchObject({status:"eligible",revision:0});
    await expect(caller(user).submit({revision:1})).rejects.toMatchObject({code:"CONFLICT"});
    const db=await ensureVerifiedTestDb();
    const [row]=await db.select().from(authorRegistrations).where(eq(authorRegistrations.userId,user));
    expect(row).toMatchObject({status:"pending",invitedByAdminId:null,decidedByAdminId:null,revision:1});
    expect(row.submittedAt).not.toBeNull();
    expect(row.encryptedApplication).toBeTruthy();
    expect(row.encryptedApplication).not.toContain(application.legalName);
    expect(row.encryptedApplication).not.toContain(application.bank.accountNumber);
    expect(decryptAuthorApplication(row.encryptedApplication!,user,1).bank).toEqual(application.bank);
    expect(()=>decryptAuthorApplication(row.encryptedApplication!,other,1)).toThrow();
    expect(()=>decryptAuthorBankDetails(row.encryptedApplication!,user,1)).toThrow();
    await expect(caller(other).details(user,1)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(other,"admin").details(user,1)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(rawCaller(admin,"admin").details({expectedAccountId:other,userId:user,revision:1})).rejects.toMatchObject({code:"FORBIDDEN"});
    const detail=await caller(admin,"admin").details(user,1);
    expect(detail).toMatchObject({complete:true,legalName:application.legalName,penName:application.penName,last4:"5678"});
    expect(detail).not.toHaveProperty("accountNumber");
    expect(detail).not.toHaveProperty("bank");
    expect(detail).not.toHaveProperty("encryptedApplication");
    expect(await caller(admin,"admin").pendingCount()).toMatchObject({pending:expect.any(Number)});
    const pending=await caller(admin,"admin").list({status:"pending"});
    expect(pending.rows).toEqual(expect.arrayContaining([expect.objectContaining({userId:user,complete:true,status:"pending"})]));
    expect(pending.rows.find(r=>r.userId===user)).not.toHaveProperty("encryptedApplication");
    const list=await caller(admin,"admin").list({});
    expect(list.rows).toEqual(expect.arrayContaining([expect.objectContaining({userId:user,status:"pending",role:"user"})]));
    expect(list.rows.find(row=>row.userId===user)).not.toHaveProperty("googleIdentityId");
    expect(await roleOf(user)).toBe("user");
  });
  it("approves atomically, audits exactly once, denies author and stale confirmation",async()=>{
    const user=await linkedUser(), other=await linkedUser();
    await caller(user).submit({revision:0});
    await expect(caller(admin,"admin").manage({...manage(user,"approve"),confirmText:"wrong"})).rejects.toMatchObject({code:"BAD_REQUEST"});
    const results=await Promise.allSettled([caller(admin,"admin").manage(manage(user,"approve")),caller(admin,"admin").manage(manage(user,"approve"))]);
    expect(results.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    expect(await roleOf(user)).toBe("author");
    const db=await ensureVerifiedTestDb();
    const [registration]=await db.select().from(authorRegistrations).where(eq(authorRegistrations.userId,user));
    expect(registration).toMatchObject({status:"approved",decidedByAdminId:admin,invitedByAdminId:null});
    const audits=await db.select().from(adminUserAuditLogs).where(eq(adminUserAuditLogs.targetUserId,user));
    expect(audits).toHaveLength(1);
    const [bank]=await db.select().from(authorBankProfiles).where(eq(authorBankProfiles.userId,user));
    expect(decryptAuthorBankDetails(bank.encryptedDetails,user,bank.revision)).toEqual(application.bank);
    const [updatedUser]=await db.select({authorName:users.authorName}).from(users).where(eq(users.id,user));
    expect(updatedUser.authorName).toBe(application.penName);
    expect((await caller(admin,"admin").authors()).rows).toEqual(expect.arrayContaining([expect.objectContaining({userId:user,penName:application.penName,bankConfigured:true})]));
    expect(audits[0]).toMatchObject({action:"update_role",actorAdminId:admin});
    await expect(caller(user,"author").manage(manage(other,"approve"))).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(user,"author").submit({revision:1})).rejects.toMatchObject({code:"FORBIDDEN"});
    const owned=await databaseQueries.findAccountRecoveryUserOwnedData(user,0);
    expect(owned).toContainEqual({table:"authorRegistrations",count:1});
    const inventory=await databaseQueries.findAccountMergeTableInventory(user,other);
    expect(inventory).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorRegistrations",sourceCount:1})]));
    const target=await databaseQueries.getAdminUserDeleteAssessment(user);
    expect(target.blockers).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorRegistrations",category:"user_owned"})]));
    const actor=await databaseQueries.getAdminUserDeleteAssessment(admin);
    expect(actor.blockers).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorRegistrations",category:"audit_or_actor"})]));
  });
  it("permits a new request after rejection but rejects stale decisions and changed Google identity",async()=>{
    const other=await linkedUser();
    await caller(other).submit({revision:0});
    expect(await caller(admin,"admin").manage(manage(other,"reject"))).toEqual({status:"rejected"});
    expect(await caller(other).status()).toMatchObject({status:"rejected",revision:1});
    await expect(caller(other).submit({revision:0})).rejects.toMatchObject({code:"CONFLICT"});
    await caller(other).submit({revision:1});
    await expect(caller(admin,"admin").manage(manage(other,"approve",1))).rejects.toMatchObject({code:"CONFLICT"});
    await expect(caller(admin,"admin").manage(manage(other,"reject",1))).rejects.toMatchObject({code:"CONFLICT"});
    const db=await ensureVerifiedTestDb();
    await db.delete(authIdentities).where(eq(authIdentities.userId,other));
    const tag=uniqueTestTag("changed");
    await db.insert(authIdentities).values({userId:other,provider:"google",providerSubject:tag,emailAtLink:tag+"@example.test"});
    expect(await caller(other).status()).toEqual({status:"identity_changed",revision:null});
    await expect(caller(admin,"admin").manage(manage(other,"approve",2))).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(other).submit({revision:2})).rejects.toMatchObject({code:"CONFLICT"});
    expect(await roleOf(other)).toBe("user");
    expect(await caller(admin,"admin").manage(manage(other,"reject",2))).toEqual({status:"rejected"});
    await caller(other).submit({revision:2});
    expect(await caller(other).status()).toEqual({status:"pending",revision:3});
  });
  it("preserves legacy invitation attribution while accepting self-submission and invalidating old decisions",async()=>{
    const user=await linkedUser(), db=await ensureVerifiedTestDb();
    const [identity]=await db.select().from(authIdentities).where(eq(authIdentities.userId,user));
    await db.insert(authorRegistrations).values({userId:user,googleIdentityId:identity.id,status:"invited",revision:4,invitedByAdminId:admin});
    expect(await caller(user).status()).toMatchObject({status:"eligible",revision:4});
    await expect(caller(admin,"admin").manage(manage(user,"approve",4))).rejects.toMatchObject({code:"CONFLICT"});
    await caller(user).submit({revision:4});
    const [row]=await db.select().from(authorRegistrations).where(eq(authorRegistrations.userId,user));
    expect(row).toMatchObject({status:"pending",revision:5,invitedByAdminId:admin,decidedByAdminId:null});
    await expect(caller(admin,"admin").manage(manage(user,"reject",4))).rejects.toMatchObject({code:"CONFLICT"});
    expect(await roleOf(user)).toBe("user");
  });
  it("requires full form and consent, binds session and fails closed without the key",async()=>{
    const user=await linkedUser(),other=await linkedUser();
    const raw=rawCaller(user);
    await expect(raw.submit({expectedAccountId:user,revision:0} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(raw.submit({expectedAccountId:user,revision:0,application:{...application,consent:false}} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(raw.submit({expectedAccountId:other,revision:0,application})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(rawCaller(other).status({expectedAccountId:user})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(user).pendingCount()).rejects.toMatchObject({code:"FORBIDDEN"});
    vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY","");
    await expect(caller(user).submit({revision:0})).rejects.toMatchObject({code:"SERVICE_UNAVAILABLE"});
    expect(await caller(user).status()).toMatchObject({status:"eligible",revision:0});
    expect(await roleOf(user)).toBe("user");
  });
  it("preserves existing mismatched bank profile and rolls back approval when key is wrong",async()=>{
    const user=await linkedUser(),db=await ensureVerifiedTestDb();
    const original={...application.bank,accountNumber:"0000001111"};
    const encryptedDetails=encryptAuthorBankDetails(original,user,3);
    await db.insert(authorBankProfiles).values({userId:user,revision:3,encryptedDetails});
    await caller(user).submit({revision:0});
    vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,24).toString("base64"));
    await expect(caller(admin,"admin").manage(manage(user,"approve"))).rejects.toMatchObject({code:"SERVICE_UNAVAILABLE"});
    vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,23).toString("base64"));
    await expect(caller(admin,"admin").manage(manage(user,"approve"))).rejects.toMatchObject({code:"CONFLICT"});
    const [bank]=await db.select().from(authorBankProfiles).where(eq(authorBankProfiles.userId,user));
    expect(bank).toMatchObject({revision:3,encryptedDetails});
    expect(await roleOf(user)).toBe("user");
    expect(await caller(user).status()).toEqual({status:"pending",revision:1});
  });
  it("preserves pending requests from the previous release",async()=>{
    const user=await linkedUser(), db=await ensureVerifiedTestDb();
    const [identity]=await db.select().from(authIdentities).where(eq(authIdentities.userId,user));
    await db.insert(authorRegistrations).values({userId:user,googleIdentityId:identity.id,status:"pending",revision:7,invitedByAdminId:admin,submittedAt:new Date()});
    expect(await caller(user).status()).toMatchObject({status:"needs_details",revision:7});
    expect(await caller(admin,"admin").details(user,7)).toEqual({complete:false});
    await expect(caller(admin,"admin").manage(manage(user,"approve",7))).rejects.toMatchObject({code:"CONFLICT"});
    await caller(user).submit({revision:7});
    await expect(caller(admin,"admin").manage(manage(user,"approve",7))).rejects.toMatchObject({code:"CONFLICT"});
    const [updated]=await db.select().from(authorRegistrations).where(eq(authorRegistrations.userId,user));
    expect(updated).toMatchObject({status:"pending",revision:8,invitedByAdminId:admin});
    expect(await caller(admin,"admin").manage(manage(user,"approve",8))).toEqual({status:"approved"});
    expect(await roleOf(user)).toBe("author");
  });
});

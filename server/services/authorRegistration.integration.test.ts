import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { authIdentities, users, adminUserAuditLogs, authorRegistrations } from "../../drizzle/schema";
import { appRouter } from "../routers";
import * as databaseQueries from "../db";
import type { TrpcContext } from "../_core/context";
import { ensureVerifiedTestDb } from "../test-helpers/testDb";
import { createTestUser, uniqueTestTag } from "../test-helpers/fixtures";

const caller = (id: number | null, role: "user" | "author" | "admin" = "user") =>
  appRouter.createCaller({
    user: id === null ? null : { id, role } as TrpcContext["user"],
    req: { protocol:"https", headers:{} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  }).authorRegistration;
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
    expect(await caller(user).status()).toEqual({status:"eligible",revision:0});
    expect(await roleOf(user)).toBe("user");
  });
  it("submits without an invitation, serializes duplicates, and preserves reader role",async()=>{
    const user=await linkedUser(), other=await linkedUser();
    const attempts=await Promise.allSettled([caller(user).submit({revision:0}),caller(user).submit({revision:0})]);
    expect(attempts.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    expect(await caller(user).status()).toEqual({status:"pending",revision:1});
    expect(await caller(other).status()).toEqual({status:"eligible",revision:0});
    await expect(caller(user).submit({revision:1})).rejects.toMatchObject({code:"CONFLICT"});
    const db=await ensureVerifiedTestDb();
    const [row]=await db.select().from(authorRegistrations).where(eq(authorRegistrations.userId,user));
    expect(row).toMatchObject({status:"pending",invitedByAdminId:null,decidedByAdminId:null,revision:1});
    expect(row.submittedAt).not.toBeNull();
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
    expect(await caller(other).status()).toEqual({status:"rejected",revision:1});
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
    expect(await caller(user).status()).toEqual({status:"eligible",revision:4});
    await expect(caller(admin,"admin").manage(manage(user,"approve",4))).rejects.toMatchObject({code:"CONFLICT"});
    await caller(user).submit({revision:4});
    const [row]=await db.select().from(authorRegistrations).where(eq(authorRegistrations.userId,user));
    expect(row).toMatchObject({status:"pending",revision:5,invitedByAdminId:admin,decidedByAdminId:null});
    await expect(caller(admin,"admin").manage(manage(user,"reject",4))).rejects.toMatchObject({code:"CONFLICT"});
    expect(await roleOf(user)).toBe("user");
  });
  it("preserves pending requests from the previous release",async()=>{
    const user=await linkedUser(), db=await ensureVerifiedTestDb();
    const [identity]=await db.select().from(authIdentities).where(eq(authIdentities.userId,user));
    await db.insert(authorRegistrations).values({userId:user,googleIdentityId:identity.id,status:"pending",revision:7,invitedByAdminId:admin,submittedAt:new Date()});
    expect(await caller(user).status()).toEqual({status:"pending",revision:7});
    await expect(caller(user).submit({revision:7})).rejects.toMatchObject({code:"CONFLICT"});
    expect(await caller(admin,"admin").manage(manage(user,"approve",7))).toEqual({status:"approved"});
    expect(await roleOf(user)).toBe("author");
  });
});

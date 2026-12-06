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
const manage = (userId:number, action:"invite"|"approve"|"reject",revision=1) => ({userId,action,revision,confirmText:action.toUpperCase()+" "+userId});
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
describe("restricted author registration",()=>{
  let admin:number, user:number, other:number;
  beforeAll(async()=>{
    await ensureVerifiedTestDb();
    admin=(await createTestUser({role:"admin"})).id;
    user=await linkedUser();
    other=await linkedUser();
  });
  it("denies guest, non-admin and unsolicited applications",async()=>{
    await expect(caller(null).submit({revision:1})).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(user).manage(manage(user,"invite"))).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(user).list({})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(user).submit({revision:1})).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await caller(user).status()).toEqual({status:"not_invited",revision:null});
  });
  it("requires a real linked Google account and explicit admin confirmation",async()=>{
    const unlinked=(await createTestUser()).id;
    await expect(caller(admin,"admin").manage(manage(unlinked,"invite"))).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(admin,"admin").manage({...manage(user,"invite"),confirmText:"wrong"})).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(caller(other,"admin").manage(manage(user,"invite"))).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(other,"admin").list({})).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await roleOf(user)).toBe("user");
  });
  it("invites only the target; approval requires pending; duplicate submit is serialized",async()=>{
    expect(await caller(admin,"admin").manage(manage(user,"invite"))).toEqual({status:"invited"});
    expect(await caller(user).status()).toEqual({status:"invited",revision:1});
    expect(await caller(other).status()).toEqual({status:"not_invited",revision:null});
    await expect(caller(other).submit({revision:1})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(admin,"admin").manage(manage(user,"approve"))).rejects.toMatchObject({code:"CONFLICT"});
    const attempts=await Promise.allSettled([caller(user).submit({revision:1}),caller(user).submit({revision:1})]);
    expect(attempts.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    expect(await caller(user).status()).toEqual({status:"pending",revision:1});
    const list=await caller(admin,"admin").list({});
    expect(list.rows).toEqual(expect.arrayContaining([expect.objectContaining({userId:user,status:"pending",role:"user"})]));
    expect(list.rows.find(row=>row.userId===user)).not.toHaveProperty("googleIdentityId");
    expect(await roleOf(user)).toBe("user");
  });
  it("approves atomically, audits one role change, and prevents duplicate approval",async()=>{
    const results=await Promise.allSettled([caller(admin,"admin").manage(manage(user,"approve")),caller(admin,"admin").manage(manage(user,"approve"))]);
    expect(results.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    expect(await roleOf(user)).toBe("author");
    const db=await ensureVerifiedTestDb();
    const [registration]=await db.select().from(authorRegistrations).where(eq(authorRegistrations.userId,user));
    expect(registration).toMatchObject({status:"approved",decidedByAdminId:admin});
    const audits=await db.select().from(adminUserAuditLogs).where(eq(adminUserAuditLogs.targetUserId,user));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({action:"update_role",actorAdminId:admin});
    await expect(caller(user,"author").manage(manage(other,"invite"))).rejects.toMatchObject({code:"FORBIDDEN"});
  });
  it("classifies applications as account-owned data and preserves admin attribution",async()=>{
    const owned=await databaseQueries.findAccountRecoveryUserOwnedData(user,0);
    expect(owned).toContainEqual({table:"authorRegistrations",count:1});
    const inventory=await databaseQueries.findAccountMergeTableInventory(user,other);
    expect(inventory).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorRegistrations",sourceCount:1})]));
    const target=await databaseQueries.getAdminUserDeleteAssessment(user);
    expect(target.blockers).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorRegistrations",category:"user_owned"})]));
    const actor=await databaseQueries.getAdminUserDeleteAssessment(admin);
    expect(actor.blockers).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorRegistrations",category:"audit_or_actor"})]));
  });
  it("rejects/reopens without changing role; rejects a replaced Google identity",async()=>{
    expect(await caller(admin,"admin").manage(manage(other,"invite"))).toEqual({status:"invited"});
    expect(await caller(admin,"admin").manage(manage(other,"reject"))).toEqual({status:"rejected"});
    await expect(caller(other).submit({revision:1})).rejects.toMatchObject({code:"FORBIDDEN"});
    await caller(admin,"admin").manage(manage(other,"invite"));
    await expect(caller(other).submit({revision:1})).rejects.toMatchObject({code:"CONFLICT"});
    await caller(other).submit({revision:2});
    await expect(caller(admin,"admin").manage(manage(other,"approve",1))).rejects.toMatchObject({code:"CONFLICT"});
    await expect(caller(admin,"admin").manage(manage(other,"reject",1))).rejects.toMatchObject({code:"CONFLICT"});
    const db=await ensureVerifiedTestDb();
    await db.delete(authIdentities).where(eq(authIdentities.userId,other));
    const tag=uniqueTestTag("changed");
    await db.insert(authIdentities).values({userId:other,provider:"google",providerSubject:tag,emailAtLink:tag+"@example.test"});
    expect(await caller(other).status()).toEqual({status:"not_invited",revision:null});
    await expect(caller(admin,"admin").manage(manage(other,"approve",2))).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await roleOf(other)).toBe("user");
    expect(await caller(admin,"admin").manage(manage(other,"reject",2))).toEqual({status:"rejected"});
  });
});

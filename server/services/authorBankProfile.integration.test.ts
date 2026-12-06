import { beforeAll,beforeEach,afterEach,describe,it,expect,vi } from "vitest";
import { eq } from "drizzle-orm";
import { authorBankProfiles, users } from "../../drizzle/schema";
import { appRouter } from "../routers";
import * as dbQueries from "../db";
import type { TrpcContext } from "../_core/context";
import { ensureVerifiedTestDb } from "../test-helpers/testDb";
import { createTestUser } from "../test-helpers/fixtures";

const rawCaller=(id:number|null,role:"user"|"author"|"admin"="author")=>appRouter.createCaller({
  user:id===null?null:{id,role} as TrpcContext["user"],
  req:{protocol:"https",headers:{}} as TrpcContext["req"],
  res:{} as TrpcContext["res"],
}).authorBankProfile;
const caller=(id:number|null,role:"user"|"author"|"admin"="author")=>{
  const raw=rawCaller(id,role);
  return {
    get:(input:object={})=>raw.get({expectedAccountId:id??1,...input}),
    save:(input:Omit<Parameters<typeof raw.save>[0],"expectedAccountId">)=>raw.save({expectedAccountId:id??1,...input}),
  };
};
const details={bankName:"ธนาคารทดสอบ",accountHolder:"นายทดสอบ สมมติ",accountNumber:"0012345678",confirmed:true as const,expectedRevision:0};
describe("self-scoped author bank profile",()=>{
  beforeAll(async()=>{await ensureVerifiedTestDb();});
  beforeEach(()=>vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,19).toString("base64")));
  afterEach(()=>vi.unstubAllEnvs());
  it("rejects guests, readers, stale author/admin roles and targeted inputs",async()=>{
    const reader=(await createTestUser()).id, author=(await createTestUser({role:"author"})).id;
    await expect(caller(null).get()).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(reader,"user").save(details)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(reader).get()).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(reader,"admin").save(details)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(author).save({...details,userId:reader} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(caller(author).get({userId:reader} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(rawCaller(author).get({expectedAccountId:reader})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(rawCaller(author).save({...details,expectedAccountId:reader})).rejects.toMatchObject({code:"FORBIDDEN"});
    const other=(await createTestUser({role:"author"})).id;
    await expect(rawCaller(other).get({expectedAccountId:author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(rawCaller(other).save({...details,expectedAccountId:author})).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await caller(other).get()).toEqual({configured:false,revision:0});
  });
  it("encrypts at rest, masks every response and isolates accounts including legacy admin",async()=>{
    const author=(await createTestUser({role:"author"})).id, other=(await createTestUser({role:"author"})).id, admin=(await createTestUser({role:"admin"})).id;
    expect(await caller(author).get()).toEqual({configured:false,revision:0});
    const result=await caller(author).save(details);
    expect(result).toMatchObject({configured:true,bankName:details.bankName,last4:"5678",revision:1});
    const read=await caller(author).get();
    for(const response of [result,read]){
      expect(response).not.toHaveProperty("accountNumber");
      expect(response).not.toHaveProperty("accountHolder");
      expect(response).not.toHaveProperty("encryptedDetails");
    }
    const db=await ensureVerifiedTestDb();
    const [row]=await db.select().from(authorBankProfiles).where(eq(authorBankProfiles.userId,author));
    expect(row.encryptedDetails).not.toContain(details.accountNumber);
    expect(row.encryptedDetails).not.toContain(details.accountHolder);
    expect(await caller(other).get()).toEqual({configured:false,revision:0});
    expect(await caller(admin,"admin").get()).toEqual({configured:false,revision:0});
    await caller(admin,"admin").save({...details,accountNumber:"0000004321"});
    expect(await caller(author).get()).toMatchObject({last4:"5678"});
    const owned=await dbQueries.findAccountRecoveryUserOwnedData(author,0);
    expect(owned).toContainEqual({table:"authorBankProfiles",count:1});
    const inventory=await dbQueries.findAccountMergeTableInventory(author,other);
    expect(inventory).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorBankProfiles",sourceCount:1})]));
    const assessment=await dbQueries.getAdminUserDeleteAssessment(author);
    expect(assessment.blockers).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorBankProfiles",category:"user_owned"})]));
  });
  it("serializes concurrent replacements and denies writes with stale revisions",async()=>{
    const id=(await createTestUser({role:"author"})).id;
    const a=await Promise.allSettled([caller(id).save(details),caller(id).save(details)]);
    expect(a.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    const next={...details,expectedRevision:1,accountNumber:"0012341111"};
    const b=await Promise.allSettled([caller(id).save(next),caller(id).save(next)]);
    expect(b.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    expect(await caller(id).get()).toMatchObject({last4:"1111",revision:2});
    await expect(caller(id).save(details)).rejects.toMatchObject({code:"CONFLICT"});
  });
  it("fails closed without encryption key and preserves existing data on wrong key or demotion",async()=>{
    const id=(await createTestUser({role:"author"})).id;
    vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY","");
    await expect(caller(id).save(details)).rejects.toMatchObject({code:"SERVICE_UNAVAILABLE"});
    expect(await caller(id).get()).toEqual({configured:false,revision:0});
    vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,19).toString("base64"));
    await caller(id).save(details);
    vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,20).toString("base64"));
    await expect(caller(id).get()).rejects.toMatchObject({code:"SERVICE_UNAVAILABLE"});
    await expect(caller(id).save({...details,expectedRevision:1})).rejects.toMatchObject({code:"SERVICE_UNAVAILABLE"});
    vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,19).toString("base64"));
    expect(await caller(id).get()).toMatchObject({revision:1,last4:"5678"});
    const db=await ensureVerifiedTestDb();
    await db.update(users).set({role:"user"}).where(eq(users.id,id));
    await expect(caller(id).get()).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(id).save({...details,expectedRevision:1})).rejects.toMatchObject({code:"FORBIDDEN"});
  });
});

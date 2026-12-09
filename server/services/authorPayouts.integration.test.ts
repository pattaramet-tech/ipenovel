import {beforeAll,beforeEach,afterEach,describe,it,expect,vi} from "vitest";
import {and,eq} from "drizzle-orm";
import {authorPayoutClaims,authorPayoutEvents,authorPayoutReviews,authorSettlements,authorEarningsLedger,novels,users,walletAccounts,walletTransactions,episodePurchases} from "../../drizzle/schema";
import * as db from "../db";
import {appRouter} from "../routers";
import type {TrpcContext} from "../_core/context";
import {ensureVerifiedTestDb} from "../test-helpers/testDb";
import {seedLegacyAuthorReversal} from "../test-helpers/legacyAuthorReversalFixture";
import {createTestUser,createTestNovel,createTestEpisode} from "../test-helpers/fixtures";
import {purchaseEpisodeWithWallet} from "./episodePurchaseService";
import {digest,periodEnd} from "./authorSettlementDomain";
import {payoutSchedule} from "./authorPayoutPolicy";
const P1="2001-01-01",P2="2001-01-16",P3="2001-02-01";
const at=(period:string)=>new Date(period+"T12:00:00+07:00");
function caller(id:number|null,role:"user"|"author"|"admin"="author",setHeader=vi.fn()){
  return appRouter.createCaller({user:id===null?null:{id,role} as TrpcContext["user"],req:{protocol:"https",headers:{}} as TrpcContext["req"],res:{setHeader} as unknown as TrpcContext["res"]});
}
async function world(){
  const conn=await ensureVerifiedTestDb();
  const author=(await createTestUser({role:"author"})).id,admin=(await createTestUser({role:"admin"})).id,buyer=(await createTestUser()).id;
  const novel=(await createTestNovel()).id;
  await conn.update(novels).set({authorUserId:author}).where(eq(novels.id,novel));
  await db.getOrCreateWalletAccount(buyer);
  await conn.update(walletAccounts).set({balance:"1000.00"}).where(eq(walletAccounts.userId,buyer));
  const owner=caller(author).authorBankProfile;
  await owner.save({expectedAccountId:author,expectedRevision:0,confirmed:true,bankName:"Fixture Bank",accountHolder:"Fixture Author",accountNumber:"0012345678"});
  const api=caller(admin,"admin"),base={expectedAccountId:admin,userId:author};
  return {conn,author,admin,buyer,novel,owner,api,base,p:api.authorPayout};
}
type World=Awaited<ReturnType<typeof world>>;
async function sale(w:World,period=P1,price="100.00"){
  const episode=(await createTestEpisode(w.novel,{price})).id;
  const result=await purchaseEpisodeWithWallet(w.buyer,episode);
  expect(result.success).toBe(true);
  const [l]=await w.conn.select().from(authorEarningsLedger).where(and(eq(authorEarningsLedger.sourceType,"wallet_chapter"),eq(authorEarningsLedger.sourceId,result.episodePurchaseId!)));
  await w.conn.update(authorEarningsLedger).set({periodStart:period,recognizedAt:at(period),createdAt:at(period)}).where(eq(authorEarningsLedger.id,l.id));
  await w.conn.update(walletTransactions).set({createdAt:at(period)}).where(eq(walletTransactions.id,l.walletTransactionId!));
  await w.conn.update(episodePurchases).set({purchasedAt:at(period)}).where(eq(episodePurchases.id,l.sourceId));
  return l;
}
async function close(w:World,period:string){
  const p=await w.api.authorRegistration.settlementPreview({...w.base,periodStart:period});
  expect(p.preview?.blockers).toEqual([]);
  return (await w.api.authorRegistration.settlementClose({...w.base,periodStart:period,expectedDigest:p.preview!.digest,confirmed:true,acknowledgeProspective:true,acknowledgeUnattributed:true})).settlement;
}
async function refund(w:World,l:Awaited<ReturnType<typeof sale>>,period=P2){
  const [wallet]=await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,w.buyer));
  const amount=(Number(l.netSatang)/100).toFixed(2),after=(Number(wallet.balance)+Number(amount)).toFixed(2);
  const [{id}]=await w.conn.insert(walletTransactions).values({userId:w.buyer,type:"refund",amount,balanceBefore:wallet.balance,balanceAfter:after,referenceType:"episode_purchase",referenceId:l.episodeId,createdAt:at(period)}).$returningId();
  await w.conn.update(walletAccounts).set({balance:after}).where(eq(walletAccounts.userId,w.buyer));
  return id;
}
async function importRefund(w:World,id:number){
  const p=await w.api.authorRegistration.refundPreview({expectedAccountId:w.admin,refundTransactionId:id});
  await seedLegacyAuthorReversal(w.admin,id,p);
  expect((await w.api.authorRegistration.refundImport({expectedAccountId:w.admin,refundTransactionId:id,expectedDigest:p.digest,confirmed:true})).replayed).toBe(true);
}
async function review(w:World){
  const p=await w.p.preview(w.base);
  expect(p.blockers).toEqual([]);
  return w.p.review({...w.base,expectedDigest:p.digest,confirmed:true,acknowledgeProspective:true,acknowledgeExternalReview:true,bankVerified:true});
}
function decision(w:World,r:Awaited<ReturnType<typeof review>>){return {...w.base,reviewId:r.id,expectedDigest:r.digest,confirmed:true as const};}
const transfer=(w:World,r:Awaited<ReturnType<typeof review>>,a:Awaited<ReturnType<typeof review>>,ref?:string)=>({...decision(w,r),externalReference:ref??"FIXTURE-"+w.author,paidAt:a.approvedAt!.toISOString(),amountSatang:r.amountSatang,attestExternalTransfer:true as const});
describe("AUTHOR-09 payout records on isolated DB",()=>{
  beforeAll(async()=>{await ensureVerifiedTestDb();});
  beforeEach(()=>{const now=new Date();const date=payoutSchedule(now).nextPayoutDate;vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date(date+"T23:59:59+07:00"));vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,19).toString("base64"));vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","true");});
  afterEach(()=>{vi.useRealTimers();vi.unstubAllEnvs();});
  it("reconciles all signed receipts and records only once, without moving wallet or ledger",async()=>{
    const w=await world();const l=await sale(w);await sale(w,P1,"200.00");const first=await close(w,P1);
    const refundId=await refund(w,l);
    expect((await w.p.preview(w.base)).blockers).toContain("UNRECONCILED_WALLET_REFUND");
    await importRefund(w,refundId);
    expect((await w.p.preview(w.base)).blockers).toContain("UNCLOSED_REVERSALS");
    const second=await close(w,P2);
    expect(first.settledAuthorSatang).toBe("15000");expect(second.settledAuthorSatang).toBe("-5000");
    const p=await w.p.preview(w.base);expect(p.amountSatang).toBe("10000");
    expect(p.bank).toMatchObject({last4:"5678",revision:1});
    expect(p.bank).not.toHaveProperty("accountNumber");
    const r=await review(w);expect(r.amountSatang).toBe("10000");
    expect((await review(w)).id).toBe(r.id);
    await expect(w.p.record({...decision(w,r),externalReference:"FIXTURE-UNAPPROVED",paidAt:new Date(0).toISOString(),amountSatang:r.amountSatang,attestExternalTransfer:true})).rejects.toMatchObject({code:"CONFLICT"});
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","false");
    await expect(w.p.approve(decision(w,r))).rejects.toThrow("PAYOUT_POLICY_DISABLED");
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","true");
    const a=await w.p.approve(decision(w,r));expect(a.status).toBe("approved");
    const walletBefore=await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,w.buyer));
    const ledgersBefore=await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.authorUserId,w.author));
    const payload=transfer(w,r,a);
    await expect(w.p.record({...payload,amountSatang:"10001"})).rejects.toThrow("PAYMENT_EVIDENCE_INVALID");
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","false");
    await expect(w.p.record(payload)).rejects.toThrow("PAYOUT_POLICY_DISABLED");
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","true");
    const records=await Promise.all([w.p.record(payload),w.p.record(payload)]);
    expect(records.every(r=>r.status==="recorded")).toBe(true);
    expect((await w.conn.select().from(authorPayoutClaims).where(eq(authorPayoutClaims.reviewId,r.id))).map(x=>x.settlementId).sort()).toEqual([first.id,second.id].sort());
    expect((await w.p.preview(w.base)).amountSatang).toBe("0");
    expect(await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,w.buyer))).toEqual(walletBefore);
    expect(await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.authorUserId,w.author))).toEqual(ledgersBefore);
    expect(await w.conn.select().from(authorSettlements).where(eq(authorSettlements.authorUserId,w.author))).toEqual([first,second]);
    await expect(w.p.cancel({...decision(w,r),attestNoTransfer:true})).rejects.toThrow("PAYOUT_ALREADY_RECORDED");
    const own=await caller(w.author).authorPayout.mine({expectedAccountId:w.author});
    expect(own.rows[0]).toMatchObject({status:"recorded",amountSatang:"10000"});
    for(const key of ["reviewedBy","approvedBy","terminalBy","bankRevision","digest","externalReference"])expect(own.rows[0]).not.toHaveProperty(key);
    expect(await db.findAccountRecoveryUserOwnedData(w.author,0)).toContainEqual({table:"authorPayoutReviews",count:1});
    expect((await db.getAdminUserDeleteAssessment(w.admin)).blockers).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorPayoutEvents"})]));
    const w2=await world();await sale(w2,P1,"200.00");await close(w2,P1);const r2=await review(w2),a2=await w2.p.approve(decision(w2,r2));
    await expect(w2.p.record(transfer(w2,r2,a2,payload.externalReference))).rejects.toThrow("DUPLICATE_TRANSFER_REFERENCE");
    expect((await w2.p.preview(w2.base)).amountSatang).toBe("10000");
  });
  it("AUTHOR-13 late full reversal after a recorded payout becomes a negative next-round receipt",async()=>{
    const w=await world(),l=await sale(w,P1,"200.00");const first=await close(w,P1);
    const r=await review(w),a=await w.p.approve(decision(w,r));
    await w.p.record(transfer(w,r,a));
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","false");
    const refundPeriod=periodEnd(payoutSchedule(new Date()).businessDate),nextPeriod=periodEnd(refundPeriod);
    vi.setSystemTime(new Date(periodEnd(nextPeriod)+"T12:00:00+07:00"));
    const id=await refund(w,l,refundPeriod);
    const q={expectedAccountId:w.admin,kind:"wallet" as const,refundTransactionId:id};
    const audit=await w.api.authorRegistration.refundAudit(q);
    expect(audit).toMatchObject({status:"FULL_REFUND_RECONCILABLE",lines:[{settlementId:first.id,paid:true}],payoutReady:false});
    expect(+audit.recognizedAt).toBeGreaterThan(+a.approvedAt!);
    expect((await w.p.preview(w.base)).blockers).toContain("UNRECONCILED_WALLET_REFUND");
    await importRefund(w,id);
    expect((await w.p.preview(w.base)).blockers).toContain("UNCLOSED_REVERSALS");
    const negative=await close(w,refundPeriod);expect(negative.settledAuthorSatang).toBe("-10000");
    const balance=await w.p.preview(w.base);expect(balance.amountSatang).toBe("-10000");expect(balance.policyEnabled).toBe(false);
    await sale(w,nextPeriod,"400.00");await close(w,nextPeriod);
    expect((await w.p.preview(w.base)).amountSatang).toBe("10000");
    expect((await w.conn.select().from(authorSettlements).where(eq(authorSettlements.id,first.id)))[0]).toEqual(first);
    expect((await w.conn.select().from(authorPayoutClaims).where(eq(authorPayoutClaims.reviewId,r.id))).map(x=>x.settlementId)).toEqual([first.id]);
  });

  it("rejects stale bank and receipt snapshots, cancels safely, blocks nonpositive balances",async()=>{
    const w=await world();const l=await sale(w,P1,"200.00");await close(w,P1);const r=await review(w);
    await w.owner.save({expectedAccountId:w.author,expectedRevision:1,confirmed:true,bankName:"Fixture Bank",accountHolder:"Fixture Author",accountNumber:"0099999999"});
    await expect(w.p.approve(decision(w,r))).rejects.toThrow("PAYOUT_REVIEW_STALE");
    expect((await w.p.cancel({...decision(w,r),attestNoTransfer:true})).status).toBe("cancelled");
    const r2=await review(w),a=await w.p.approve(decision(w,r2));
    await importRefund(w,await refund(w,l));await close(w,P2);
    await expect(w.p.record(transfer(w,r2,a))).rejects.toThrow("NON_POSITIVE_BALANCE");
    await w.p.cancel({...decision(w,r2),attestNoTransfer:true});
    expect((await w.p.preview(w.base)).blockers).toContain("NON_POSITIVE_BALANCE");
    await sale(w,P3,"200.00");await close(w,P3);
    expect((await review(w)).amountSatang).toBe("10000");
  });
  it("carries subminimum signed balance without creating a review, then enforces Bangkok approval dates",async()=>{
    const w=await world();
    await sale(w,P1,"199.98");await close(w,P1);
    const p=await w.p.preview(w.base);
    expect(p.amountSatang).toBe("9999");expect(p.eligibility.status).toBe("CARRY_FORWARD");
    await expect(w.p.review({...w.base,expectedDigest:p.digest,confirmed:true,acknowledgeProspective:true,acknowledgeExternalReview:true,bankVerified:true})).rejects.toThrow("BELOW_MINIMUM_PAYOUT");
    expect(await w.conn.select().from(authorPayoutReviews).where(eq(authorPayoutReviews.authorUserId,w.author))).toEqual([]);
    await sale(w,P2,"0.02");await close(w,P2);
    const scheduled=new Date();
    vi.setSystemTime(new Date(scheduled.getTime()+1000));
    const r=await review(w);
    expect(r.amountSatang).toBe("10000");
    expect((await w.p.preview(w.base)).eligibility.status).toBe("WAITING_PAYOUT_DAY");
    await expect(w.p.approve(decision(w,r))).rejects.toThrow("PAYOUT_DAY_REQUIRED");
    vi.setSystemTime(new Date(payoutSchedule(new Date()).nextPayoutDate+"T23:59:59+07:00"));
    const a=await w.p.approve(decision(w,r));expect(a.status).toBe("approved");
    // An existing approval remains idempotent after the schedule rolls over.
    vi.setSystemTime(new Date(Date.now()+1000));
    expect((await w.p.approve(decision(w,r))).id).toBe(r.id);
    expect((await w.p.preview(w.base)).amountSatang).toBe("10000");
  });
  it("rejects role spoofing, wrong account, other-author history and strict inputs",async()=>{
    const w=await world();await sale(w,P1,"200.00");await close(w,P1);const r=await review(w);
    const other=(await createTestUser({role:"author"})).id;
    await expect(caller(null).authorPayout.queue({expectedAccountId:1})).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(w.author).authorPayout.preview(w.base)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.p.preview({...w.base,expectedAccountId:other})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.p.approve({...decision(w,r),userId:other})).rejects.toMatchObject({code:"NOT_FOUND"});
    await expect(caller(other).authorPayout.mine({expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(other).authorPayout.mine({expectedAccountId:other,userId:w.author} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
    expect((await caller(other).authorPayout.mine({expectedAccountId:other})).rows).toEqual([]);
    await w.conn.update(users).set({role:"user"}).where(eq(users.id,w.author));
    await expect(caller(w.author).authorPayout.mine({expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await w.conn.update(users).set({role:"user"}).where(eq(users.id,w.admin));
    await expect(w.p.queue({expectedAccountId:w.admin})).rejects.toMatchObject({code:"FORBIDDEN"});
  });
});

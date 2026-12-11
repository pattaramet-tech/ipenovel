import {beforeAll,beforeEach,afterEach,describe,it,expect,vi} from "vitest";
import {and,eq,inArray} from "drizzle-orm";
import * as XLSX from "xlsx";
import {adminUserAuditLogs,accountMergeCases,authorBankProfiles,authorPayoutClaims,authorPayoutEvents,authorPayoutReviews,authorSettlements,authorEarningsLedger,novels,users,walletAccounts,walletTransactions,episodePurchases} from "../../drizzle/schema";
import * as db from "../db";
import {appRouter} from "../routers";
import type {TrpcContext} from "../_core/context";
import {ensureVerifiedTestDb} from "../test-helpers/testDb";
import {seedLegacyAuthorReversal} from "../test-helpers/legacyAuthorReversalFixture";
import {createTestUser,createTestNovel,createTestEpisode,uniqueTestTag} from "../test-helpers/fixtures";
import {purchaseEpisodeWithWallet} from "./episodePurchaseService";
import {digest,periodEnd} from "./authorSettlementDomain";
import {payoutSchedule} from "./authorPayoutPolicy";
import {earningsPeriod} from "./authorEarningsDomain";
import {summarizeResolution} from "../../shared/authorPayoutResolution";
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
  it("projects the same preview balances and blockers without changing any records",async()=>{
    const w=await world();await sale(w,P1,"200.00");await close(w,P1);
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","false");
    const p=await w.p.preview(w.base);
    const before=await w.conn.select().from(authorPayoutReviews);
    const headers=vi.fn();
    const api=caller(w.admin,"admin",headers).authorPayout;
    const start=performance.now(),snapshot=await api.center({expectedAccountId:w.admin});
    console.log("PAYOUT_CENTER_SAMPLE ms="+Math.round(performance.now()-start)+" authors="+snapshot.rows.length);
    expect(snapshot.scopeExceeded).toBe(false);expect(snapshot.policyEnabled).toBe(false);
    expect(snapshot.rows.find(r=>r.userId===w.author)).toMatchObject({amountSatang:p.amountSatang,status:"eligible",blockers:p.blockers});
    expect(snapshot.rows.find(r=>r.userId===w.author)).not.toHaveProperty("bank");
    expect(headers).toHaveBeenCalledWith("Cache-Control","private, no-store");
    expect(await w.conn.select().from(authorPayoutReviews)).toEqual(before);
    await expect(caller(null).authorPayout.center({expectedAccountId:w.admin})).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(w.author).authorPayout.center({expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(api.center({expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(api.center({expectedAccountId:w.admin,userId:w.author} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
    await w.conn.update(users).set({role:"user"}).where(eq(users.id,w.admin));
    await expect(api.center({expectedAccountId:w.admin})).rejects.toMatchObject({code:"FORBIDDEN"});
  });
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
    const negativeCenter=await w.p.center({expectedAccountId:w.admin});
    expect(negativeCenter.rows.find(x=>x.userId===w.author)).toMatchObject({status:"negative",amountSatang:"-10000",resolution:{status:"negative",primaryReason:"NEGATIVE_BALANCE"}});
    await sale(w,nextPeriod,"400.00");await close(w,nextPeriod);
    expect((await w.p.preview(w.base)).amountSatang).toBe("10000");
    expect((await w.conn.select().from(authorSettlements).where(eq(authorSettlements.id,first.id)))[0]).toEqual(first);
    expect((await w.conn.select().from(authorPayoutClaims).where(eq(authorPayoutClaims.reviewId,r.id))).map(x=>x.settlementId)).toEqual([first.id]);
  });

  it("rejects stale bank and receipt snapshots, cancels safely, blocks nonpositive balances",async()=>{
    const w=await world();const l=await sale(w,P1,"200.00");await close(w,P1);const r=await review(w);
    await w.owner.save({expectedAccountId:w.author,expectedRevision:1,confirmed:true,bankName:"Fixture Bank",accountHolder:"Fixture Author",accountNumber:"0099999999"});
    const stale=await w.p.center({expectedAccountId:w.admin});
    expect(stale.rows.find(x=>x.userId===w.author)).toMatchObject({status:"held",blockers:expect.arrayContaining(["PAYOUT_REVIEW_STALE"]),resolution:{status:"held",primaryReason:"PAYOUT_REVIEW_STALE"}});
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
  it("AUTHOR-14C projects actionable reasons from live planner data and refreshes without bypassing financial guards",async()=>{
    const w=await world();vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","false");
    const l=await sale(w,P1,"100.00");
    const get=async()=>{const c=await w.p.center({expectedAccountId:w.admin});return c.rows.find(r=>r.userId===w.author)!;};
    expect(await get()).toMatchObject({amountSatang:"0",resolution:{status:"unsettled",primaryReason:"UNSETTLED_SALES",unsettledSaleCount:1}});
    await close(w,P1);
    expect(await get()).toMatchObject({amountSatang:"5000",resolution:{status:"carry_forward",primaryReason:"BELOW_MINIMUM_PAYOUT",unsettledSaleCount:0}});
    await sale(w,earningsPeriod(new Date()),"200.00");
    expect((await get()).resolution.unsettledSaleCount).toBe(0);
    await w.conn.delete(authorBankProfiles).where(eq(authorBankProfiles.userId,w.author));
    expect(await get()).toMatchObject({resolution:{status:"held",primaryReason:"BANK_NOT_CONFIGURED",reasons:["BANK_NOT_CONFIGURED","BELOW_MINIMUM_PAYOUT"]}});
    const refundId=await refund(w,l,P2);
    const held=await get();
    expect(held.resolution).toMatchObject({primaryReason:"UNRECONCILED_WALLET_REFUND",reasons:expect.arrayContaining(["BANK_NOT_CONFIGURED","BELOW_MINIMUM_PAYOUT"])});
    expect(summarizeResolution([held])).toMatchObject({authorCount:1,amountSatang:"5000",groups:[{reason:"UNRECONCILED_WALLET_REFUND",count:1,unknownCount:0,amountSatang:"5000"}]});
    for(const key of ["bank","bankRevision","bankAccount","encryptedDetails","accountNumber","digest","receipts"])expect(held).not.toHaveProperty(key);
    const before=await Promise.all([w.conn.select().from(authorSettlements),w.conn.select().from(authorPayoutReviews),w.conn.select().from(authorPayoutEvents),w.conn.select().from(authorPayoutClaims),w.conn.select().from(walletAccounts)]);
    await Promise.all([get(),get()]);
    expect(await Promise.all([w.conn.select().from(authorSettlements),w.conn.select().from(authorPayoutReviews),w.conn.select().from(authorPayoutEvents),w.conn.select().from(authorPayoutClaims),w.conn.select().from(walletAccounts)])).toEqual(before);
    await importRefund(w,refundId);
    expect((await get()).resolution.primaryReason).toBe("UNCLOSED_REVERSALS");
    await close(w,P2);
    expect(await get()).toMatchObject({amountSatang:"0",resolution:{primaryReason:"BANK_NOT_CONFIGURED"}});
    await w.owner.save({expectedAccountId:w.author,expectedRevision:0,confirmed:true,bankName:"Fixture Bank",accountHolder:"Fixture Author",accountNumber:"0012345678"});
    expect((await get()).resolution.status).toBe("empty");
    const [{id}]=await w.conn.insert(accountMergeCases).values({originAccountRecoveryRequestId:123458,sourceUserId:w.author,targetUserId:w.buyer,status:"pending",createdByAdminId:w.admin}).$returningId();
    try{
      expect((await get()).resolution).toMatchObject({status:"held",primaryReason:"ACCOUNT_MERGE_GUARD"});
      await expect(w.p.preview(w.base)).rejects.toThrow();
    }finally{await w.conn.delete(accountMergeCases).where(eq(accountMergeCases.id,id));}
    expect((await get()).resolution.status).toBe("empty");
    const [{id:adminGuard}]=await w.conn.insert(accountMergeCases).values({originAccountRecoveryRequestId:123459,sourceUserId:w.admin,targetUserId:w.buyer,status:"pending",createdByAdminId:w.admin}).$returningId();
    try{await expect(get()).rejects.toThrow();}
    finally{await w.conn.delete(accountMergeCases).where(eq(accountMergeCases.id,adminGuard));}
    await expect(caller(null).authorPayout.center({expectedAccountId:w.admin})).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(w.author).authorPayout.center({expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.p.center({expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
  });

  it("AUTHOR-14D atomically reviews and approves batches, validates all targets and replays concurrent requests",async()=>{
    const w=await world(),w2=await world();await sale(w,P1,"200.00");await close(w,P1);await sale(w2,P1,"300.00");await close(w2,P1);
    const p1=await w.p.preview(w.base),p2=await w.p.preview({...w.base,userId:w2.author});
    const items=[{userId:w.author,expectedDigest:p1.digest},{userId:w2.author,expectedDigest:p2.digest}];
    const base={expectedAccountId:w.admin,confirmed:true as const};
    const ack={...base,acknowledgeProspective:true as const,acknowledgeExternalReview:true as const,bankVerified:true as const};
    const before=await w.conn.select().from(authorPayoutReviews);
    const q=await w.p.approvalQueue({expectedAccountId:w.admin});
    expect(q.rows.find(r=>r.userId===w.author)).toMatchObject({approvalStatus:"review",amountSatang:"10000",bankLast4:"5678",expectedDigest:p1.digest,bankRevision:1});
    expect(JSON.stringify(q.rows)).not.toContain("0012345678");
    await expect(w.p.bulkReview({...ack,items:[items[0],{...items[1],expectedDigest:"a".repeat(64)}]})).rejects.toThrow("PAYOUT_PREVIEW_CHANGED");
    await expect(w.p.bulkReview({...ack,items:[items[0],items[0]]})).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(w.p.bulkReview({...ack,items:[]})).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(w.p.bulkReview({...ack,items:Array.from({length:11},()=>items[0])})).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(w.p.bulkReview({...ack,items,bankVerified:false} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(w.p.bulkReview({...ack,items:[items[0],{...items[1],userId:w.buyer}]})).rejects.toMatchObject({code:"NOT_FOUND"});
    expect(await w.conn.select().from(authorPayoutReviews)).toEqual(before);
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","false");
    const reviewed=await Promise.all([w.p.bulkReview({...ack,items}),w.p.bulkReview({...ack,items:[...items].reverse()})]);
    expect(reviewed[0].totalSatang).toBe("25000");expect(reviewed[0].rows.map(r=>r.id)).toEqual(reviewed[1].rows.map(r=>r.id));
    expect((await w.conn.select().from(authorPayoutReviews).where(inArray(authorPayoutReviews.authorUserId,[w.author,w2.author]))).length).toBe(2);
    const decisions=reviewed[0].rows.map(r=>({userId:r.userId,reviewId:r.id,expectedDigest:r.digest}));
    const approval={...base,items:decisions};
    await expect(w.p.bulkApprove(approval)).rejects.toThrow("PAYOUT_POLICY_DISABLED");
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","true");
    await expect(w.p.bulkApprove({...approval,items:[decisions[0],{...decisions[1],reviewId:decisions[0].reviewId}]})).rejects.toMatchObject({code:"NOT_FOUND"});
    await expect(w.p.bulkApprove({...approval,items:[decisions[0],{...decisions[1],expectedDigest:"f".repeat(64)}]})).rejects.toThrow("REVIEW_CHANGED");
    const now=new Date();vi.setSystemTime(new Date(now.getTime()+1000));
    await expect(w.p.bulkApprove(approval)).rejects.toThrow("PAYOUT_DAY_REQUIRED");
    vi.setSystemTime(now);
    const events=()=>w.conn.select().from(authorPayoutEvents).where(inArray(authorPayoutEvents.reviewId,decisions.map(r=>r.reviewId)));
    expect(await events()).toEqual([]);
    const guarded=(await w.conn.insert(accountMergeCases).values({originAccountRecoveryRequestId:123460,sourceUserId:w2.author,targetUserId:w2.buyer,status:"pending",createdByAdminId:w.admin}).$returningId())[0].id;
    try{await expect(w.p.bulkApprove(approval)).rejects.toThrow();expect(await events()).toEqual([]);}
    finally{await w.conn.delete(accountMergeCases).where(eq(accountMergeCases.id,guarded));}
    const result=await Promise.all([w.p.bulkApprove(approval),w.p.bulkApprove({...approval,items:[...decisions].reverse()})]);
    expect(result[0].totalSatang).toBe("25000");expect(result[0].rows.map(r=>r.id)).toEqual(result[1].rows.map(r=>r.id));
    expect((await events()).map(e=>e.kind)).toEqual(["approved","approved"]);
    expect(await w.conn.select().from(authorPayoutClaims).where(inArray(authorPayoutClaims.reviewId,decisions.map(r=>r.reviewId)))).toEqual([]);
    const queue=await w.p.approvalQueue({expectedAccountId:w.admin});expect(queue.rows.filter(r=>[w.author,w2.author].includes(r.userId)).map(r=>r.approvalStatus)).toEqual(["approved","approved"]);
  });
  it("AUTHOR-14D rejects a stale bank or refund in any batch item before writing approvals or export audits",async()=>{
    const w=await world(),w2=await world();await sale(w,P1,"200.00");await close(w,P1);const l=await sale(w2,P1,"200.00");await close(w2,P1);
    const r1=await review(w),r2=await review(w2);
    const items=[{userId:w.author,reviewId:r1.id,expectedDigest:r1.digest},{userId:w2.author,reviewId:r2.id,expectedDigest:r2.digest}];
    const base={expectedAccountId:w.admin,confirmed:true as const,items};
    const payload={...base,format:"csv" as const,attestNoPriorTransfer:true as const,acknowledgeSensitiveFile:true as const};
    await expect(w.p.exportTransfer(payload)).rejects.toThrow("PAYOUT_APPROVAL_REQUIRED");
    await w2.owner.save({expectedAccountId:w2.author,expectedRevision:1,confirmed:true,bankName:"Fixture Bank",accountHolder:"Fixture Author",accountNumber:"0099999999"});
    await expect(w.p.bulkApprove(base)).rejects.toThrow("PAYOUT_REVIEW_STALE");
    expect(await w.conn.select().from(authorPayoutEvents).where(inArray(authorPayoutEvents.reviewId,[r1.id,r2.id]))).toEqual([]);
    await w2.p.cancel({...decision(w2,r2),attestNoTransfer:true});const r3=await review(w2);
    const freshItems=[items[0],{userId:w2.author,reviewId:r3.id,expectedDigest:r3.digest}];
    await w.p.bulkApprove({...base,items:freshItems});
    await refund(w2,l);
    await expect(w.p.exportTransfer({...payload,items:freshItems})).rejects.toThrow("UNRECONCILED_WALLET_REFUND");
    const audit=await w.conn.select().from(adminUserAuditLogs).where(inArray(adminUserAuditLogs.targetUserId,[w.author,w2.author]));
    expect(audit.filter(a=>a.reason.startsWith("Author payout transfer export #"))).toEqual([]);
    expect(await w.conn.select().from(authorPayoutClaims).where(inArray(authorPayoutClaims.reviewId,[r1.id,r3.id]))).toEqual([]);
    const q=await w.p.approvalQueue({expectedAccountId:w.admin});expect(q.rows.find(r=>r.userId===w2.author)).toMatchObject({approvalStatus:"held",expectedDigest:null});
  });
  it("AUTHOR-14D exports exact XLSX/CSV once per approved review, audits atomically and never records a payment",async()=>{
    const w=await world(),w2=await world(),w3=await world();for(const x of [w,w2,w3]){await sale(x,P1,"200.00");await close(x,P1)}
    const r1=await review(w),r2=await review(w2),r3=await review(w3);
    const items=[{userId:w.author,reviewId:r1.id,expectedDigest:r1.digest},{userId:w2.author,reviewId:r2.id,expectedDigest:r2.digest},{userId:w3.author,reviewId:r3.id,expectedDigest:r3.digest}];
    const base={expectedAccountId:w.admin,confirmed:true as const};
    await w.p.bulkApprove({...base,items});
    const payload={...base,items:items.slice(0,2),format:"xlsx" as const,attestNoPriorTransfer:true as const,acknowledgeSensitiveFile:true as const};
    const audit=()=>w.conn.select().from(adminUserAuditLogs).where(inArray(adminUserAuditLogs.targetUserId,[w.author,w2.author,w3.author]));
    const before=await Promise.all([w.conn.select().from(authorPayoutEvents),w.conn.select().from(authorPayoutClaims),w.conn.select().from(authorSettlements),w.conn.select().from(walletAccounts),w.conn.select().from(authorEarningsLedger)]);
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","false");
    await expect(w.p.exportTransfer(payload)).rejects.toThrow("PAYOUT_POLICY_DISABLED");
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","true");
    await expect(caller(null).authorPayout.exportTransfer(payload)).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(w.author).authorPayout.exportTransfer({...payload,expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.p.exportTransfer({...payload,expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.p.exportTransfer({...payload,attestNoPriorTransfer:false} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(w.p.exportTransfer({...payload,items:[items[0],items[0]]})).rejects.toMatchObject({code:"BAD_REQUEST"});
    const now=new Date();vi.setSystemTime(new Date(now.getTime()+1000));await expect(w.p.exportTransfer(payload)).rejects.toThrow("PAYOUT_DAY_REQUIRED");vi.setSystemTime(now);
    expect((await audit()).filter(a=>a.reason.startsWith("Author payout transfer export #"))).toEqual([]);
    // A failed second audit insert must roll back the first and return no file.
    const writeAudit=db.insertAdminUserAuditLog;let writes=0;
    const auditFailure=vi.spyOn(db,"insertAdminUserAuditLog").mockImplementation(async(...args)=>{if(++writes===2)throw new Error("FIXTURE_EXPORT_AUDIT_FAILURE");return writeAudit(...args)});
    try{await expect(w.p.exportTransfer(payload)).rejects.toThrow("FIXTURE_EXPORT_AUDIT_FAILURE");}
    finally{auditFailure.mockRestore();}
    expect((await audit()).filter(a=>a.reason.startsWith("Author payout transfer export #"))).toEqual([]);
    const results=await Promise.allSettled([w.p.exportTransfer(payload),w.p.exportTransfer(payload)]);
    expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    const failure=results.find(r=>r.status==="rejected");expect(String((failure as PromiseRejectedResult).reason)).toContain("PAYOUT_EXPORT_ALREADY_ISSUED");
    const file=(results.find(r=>r.status==="fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof w.p.exportTransfer>>>).value;
    expect(file).toMatchObject({actorAdminId:w.admin,count:2,totalSatang:"20000"});expect(file.fileName.endsWith(".xlsx")).toBe(true);
    const book=XLSX.read(Buffer.from(file.base64,"base64"),{type:"buffer"});
    const sheet=book.Sheets[book.SheetNames[0]];
    const rows=XLSX.utils.sheet_to_json<string[]>(sheet,{header:1,raw:true});
    expect(rows[0]).toEqual(["export_id","payout_date_bangkok","review_id","bank_name","account_holder","account_number","amount_thb"]);
    expect(rows.slice(1).map(r=>r.slice(2))).toEqual([[String(r1.id),"Fixture Bank","Fixture Author","0012345678","100.00"],[String(r2.id),"Fixture Bank","Fixture Author","0012345678","100.00"]]);
    expect(sheet.F2).toMatchObject({t:"s",v:"0012345678"});expect(sheet.F2.f).toBeUndefined();
    const verify={expectedAccountId:w.admin,exportId:file.exportId};
    expect(await w.p.validateExport(verify)).toMatchObject({valid:true,count:2,totalSatang:"20000"});
    await expect(caller(w.author).authorPayout.validateExport({...verify,expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.p.validateExport({...verify,expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","false");expect(await w.p.validateExport(verify)).toMatchObject({valid:false,reason:"PAYOUT_POLICY_DISABLED"});vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","true");
    vi.setSystemTime(new Date(now.getTime()+1000));expect(await w.p.validateExport(verify)).toMatchObject({valid:false,reason:"PAYOUT_EXPORT_EXPIRED"});vi.setSystemTime(now);
    await expect(w.p.exportTransfer({...payload,format:"csv",items:[items[0],items[2]]})).rejects.toThrow("PAYOUT_EXPORT_ALREADY_ISSUED");
    const csv=await w.p.exportTransfer({...payload,format:"csv",items:[items[2]]});
    expect(Buffer.from(csv.base64,"base64").toString("utf8")).toContain('"0012345678","100.00"');
    const logs=(await audit()).filter(a=>a.reason.startsWith("Author payout transfer export #"));expect(logs).toHaveLength(3);
    expect(logs.filter(a=>JSON.parse(a.safeMetadata!).exportId===file.exportId)).toHaveLength(2);
    expect(logs.every(a=>a.actorAdminId===w.admin&&a.action==="view_author_bank_account")).toBe(true);
    expect(JSON.stringify(logs)).not.toContain("0012345678");expect(JSON.stringify(logs)).not.toContain("Fixture Author");expect(JSON.stringify(logs)).not.toContain("Fixture Bank");
    expect(await Promise.all([w.conn.select().from(authorPayoutEvents),w.conn.select().from(authorPayoutClaims),w.conn.select().from(authorSettlements),w.conn.select().from(walletAccounts),w.conn.select().from(authorEarningsLedger)])).toEqual(before);
    const q=await w.p.approvalQueue({expectedAccountId:w.admin});expect(q.rows.filter(r=>items.some(x=>x.userId===r.userId)).map(r=>r.approvalStatus)).toEqual(["exported","exported","exported"]);
    await w.p.cancel({...decision(w,r1),attestNoTransfer:true});
    expect(await w.p.validateExport(verify)).toMatchObject({valid:false,reason:"PAYOUT_EXPORT_STALE",count:1});
    await w3.owner.save({expectedAccountId:w3.author,expectedRevision:1,confirmed:true,bankName:"Fixture Bank",accountHolder:"Fixture Author",accountNumber:"0099999999"});
    expect(await w.p.validateExport({expectedAccountId:w.admin,exportId:csv.exportId})).toMatchObject({valid:false,reason:"PAYOUT_EXPORT_STALE"});
    await expect(w.p.exportTransfer({...payload,items:[items[0]]})).rejects.toThrow("PAYOUT_TERMINAL");
    const a=await w2.p.approve(decision(w2,r2));await w2.p.record(transfer(w2,r2,a));
    await expect(w.p.exportTransfer({...payload,items:[items[1]]})).rejects.toThrow("PAYOUT_TERMINAL");
    expect((await w.p.preview({...w.base,userId:w2.author})).amountSatang).toBe("0");
    const headers=vi.fn();await caller(w.admin,"admin",headers).authorPayout.approvalQueue({expectedAccountId:w.admin});expect(headers).toHaveBeenCalledWith("Cache-Control","private, no-store");
    await expect(caller(w.author).authorPayout.approvalQueue({expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
  });

  it("bounds the whole center at 100 authors and refuses partial receipt totals",async()=>{
    const w=await world();
    vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","false");
    const current=await w.conn.select({id:users.id}).from(users).where(eq(users.role,"author"));
    expect(current.length).toBeLessThan(100);
    const tag=uniqueTestTag("center");
    const added=await w.conn.insert(users).values(Array.from({length:100-current.length},(_,i)=>({openId:tag+"-"+i,name:"Scale Author "+i,role:"author" as const}))).$returningId();
    const ids=added.map(r=>r.id);
    let extra:number|undefined;
    try{
      const records=ids.flatMap((authorUserId,i)=>Array.from({length:i===0?1001:10},(_,j)=>{
        const month=Math.floor(j/2),periodStart=(2000+Math.floor(month/12))+"-"+String(month%12+1).padStart(2,"0")+"-"+(j%2===0?"01":"16");
        return {authorUserId,actorAdminId:w.admin,periodStart,periodEnd:periodEnd(periodStart),coverage:"prospective_only",digest:digest({authorUserId,j}),firstCapturedAt:at(P1),saleCount:1,reversalCount:0,lateCount:0,unresolvedAttributionCount:0,grossSatang:"20000",couponSatang:"0",pointsSatang:"0",netSatang:"20000",authorSatang:"10000",websiteSatang:"10000",refundSatang:"0",reversedAuthorSatang:"0",reversedWebsiteSatang:"0",settledAuthorSatang:"10000"};
      }));
      for(let i=0;i<records.length;i+=200)await w.conn.insert(authorSettlements).values(records.slice(i,i+200));
      const start=performance.now(),snapshot=await w.p.center({expectedAccountId:w.admin});
      const ms=Math.round(performance.now()-start);
      console.log("PAYOUT_CENTER_SCALE authors="+snapshot.rows.length+" receipts="+records.length+" ms="+ms);
      expect(snapshot.scopeExceeded).toBe(false);expect(snapshot.rows).toHaveLength(100);
      expect(snapshot.rows.find(r=>r.userId===ids[0])).toMatchObject({amountSatang:null,status:"held",blockers:expect.arrayContaining(["PAYOUT_BATCH_LIMIT"]),resolution:{status:"held",primaryReason:"PAYOUT_BATCH_LIMIT"}});
      expect(snapshot.summary).toMatchObject({totals:null,eligibleCount:null,unknownCount:1});
      expect(summarizeResolution(snapshot.rows)).toMatchObject({authorCount:100,unknownCount:1,amountSatang:null});
      if(ids.length>1)expect(snapshot.rows.find(r=>r.userId===ids[1])).toMatchObject({amountSatang:"100000",status:"held",blockers:expect.arrayContaining(["BANK_NOT_CONFIGURED"])});
      expect(ms).toBeLessThan(5000);
      const qa=performance.now(),approvalQueue=await w.p.approvalQueue({expectedAccountId:w.admin});
      const approvalMs=Math.round(performance.now()-qa);
      console.log("PAYOUT_APPROVAL_SCALE authors="+approvalQueue.rows.length+" receipts="+records.length+" ms="+approvalMs);
      expect(approvalQueue.rows).toHaveLength(100);expect(approvalMs).toBeLessThan(5000);
      expect(approvalQueue.rows.find(r=>r.userId===ids[0])).toMatchObject({approvalStatus:"held",amountSatang:null,expectedDigest:null});
      extra=(await createTestUser({role:"author"})).id;
      expect(await w.p.center({expectedAccountId:w.admin})).toMatchObject({scopeExceeded:true,summary:null,rows:[]});
      expect(await w.p.approvalQueue({expectedAccountId:w.admin})).toMatchObject({scopeExceeded:true,rows:[]});
    }finally{
      // Only rows created by this disposable test are removed.
      await w.conn.delete(authorSettlements).where(inArray(authorSettlements.authorUserId,ids));
      await w.conn.delete(users).where(inArray(users.id,extra?[...ids,extra]:ids));
    }
  },30000);
});

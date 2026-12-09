import {afterEach,beforeAll,describe,it,expect,vi} from "vitest";
import {and,eq} from "drizzle-orm";
import {authorEarningsLedger,authorEarningsReversals,authorSettlements,authorAdjustmentEvents,authorAdjustmentLines,authorAdjustmentClaims,authorAdjustmentSettlementEntries,authorPayoutReviews,authorPayoutClaims,novels,episodes,users,walletAccounts,walletTransactions,episodePurchases,purchases,pointsTransactions,orders} from "../../drizzle/schema";
import * as db from "../db";
import {appRouter} from "../routers";
import type {TrpcContext} from "../_core/context";
import {ensureVerifiedTestDb} from "../test-helpers/testDb";
import {createTestUser,createTestNovel,createTestEpisode,createTestCoupon} from "../test-helpers/fixtures";
import {purchaseEpisodeWithWallet} from "./episodePurchaseService";
import {earningsPeriod} from "./authorEarningsDomain";
import {periodEnd} from "./authorSettlementDomain";
import {allocateEarnedPoints,type AdjustmentInput} from "./authorAdjustmentDomain";
const B=BigInt,hash="a".repeat(64);
const at=(p:string)=>new Date(p+"T12:00:00+07:00");
const caller=(id:number|null,role:"user"|"author"|"admin"="user")=>appRouter.createCaller({user:id===null?null:{id,role} as TrpcContext["user"],req:{protocol:"https",headers:{}} as TrpcContext["req"],res:{setHeader:vi.fn()} as unknown as TrpcContext["res"]});
async function world(){
 const conn=await ensureVerifiedTestDb(),author=(await createTestUser({role:"author"})).id,admin=(await createTestUser({role:"admin"})).id,buyer=(await createTestUser()).id;
 const novel=(await createTestNovel()).id;await conn.update(novels).set({authorUserId:author}).where(eq(novels.id,novel));
 await db.getOrCreateWalletAccount(buyer);await conn.update(walletAccounts).set({balance:"1000.00"}).where(eq(walletAccounts.userId,buyer));
 const api=caller(admin,"admin");return {conn,author,admin,buyer,novel,api,ar:api.authorRegistration,base:{expectedAccountId:admin,userId:author}};
}
type W=Awaited<ReturnType<typeof world>>;
type L=typeof authorEarningsLedger.$inferSelect;
async function chapter(w:W,price="100.00"){
 const episode=(await createTestEpisode(w.novel,{price})).id;
 const r=await purchaseEpisodeWithWallet(w.buyer,episode);expect(r.success).toBe(true);
 const [l]=await w.conn.select().from(authorEarningsLedger).where(and(eq(authorEarningsLedger.sourceType,"wallet_chapter"),eq(authorEarningsLedger.sourceId,r.episodePurchaseId!)));
 return l;
}
const manifest=(kind:"cancel"|"compensate",lines:AdjustmentInput["lines"],walletRefundIds:number[],extra:Partial<AdjustmentInput>={}):AdjustmentInput=>({kind,lines,walletRefundIds,pointRefundIds:[],pointClawbackIds:[],evidenceSha256:hash,reason:"verified synthetic refund fixture",...extra});
async function refund(w:W,l:L,cash:string,when:Date){
 const [a]=await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,w.buyer));
 const baht=(Number(cash)/100).toFixed(2),after=(Number(a.balance)+Number(baht)).toFixed(2);
 const [{id}]=await w.conn.insert(walletTransactions).values({userId:w.buyer,type:"refund",amount:baht,balanceBefore:a.balance,balanceAfter:after,referenceType:l.sourceType==="order_item"?"order":"episode_purchase",referenceId:l.orderId??l.episodeId,createdAt:when}).$returningId();
 await w.conn.update(walletAccounts).set({balance:after}).where(eq(walletAccounts.userId,w.buyer));return id;
}
async function pointMove(w:W,orderId:number,kind:"refund"|"adjust",hundredths:string,when:Date){
 const before=Number(await db.getUserPointsBalance(w.buyer)),delta=Number(hundredths)/100;
 const [{id}]=await w.conn.insert(pointsTransactions).values({userId:w.buyer,type:kind,amount:delta.toFixed(2),balanceAfter:(before+delta).toFixed(2),referenceType:"order",referenceId:orderId,createdAt:when}).$returningId();return id;
}
function setPeriod(p:string){vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(at(p));}
async function close(w:W,periodStart:string,userId=w.author){
 const input={...w.base,userId,periodStart},p=await w.ar.settlementPreview(input);expect(p.preview?.blockers).toEqual([]);
 return w.ar.settlementClose({...input,expectedDigest:p.preview!.digest,confirmed:true,acknowledgeProspective:true,acknowledgeUnattributed:true});
}
async function preview(w:W,m:AdjustmentInput){const r=await w.ar.adjustmentPreview({expectedAccountId:w.admin,manifest:m});expect(r.plan).toBeTruthy();return r.plan!;}
const req=(w:W,m:AdjustmentInput,digest:string)=>({expectedAccountId:w.admin,manifest:m,expectedDigest:digest,confirmed:true as const});
describe("AUTHOR-13R2 verified append-only adjustments (isolated database)",()=>{
 beforeAll(async()=>{await ensureVerifiedTestDb()});afterEach(()=>{vi.useRealTimers();vi.unstubAllEnvs();});
 it("preserves author share for compensation; concurrent replay and conflicting duplicate; later cancellation carries negative balance",async()=>{
  const w=await world(),l=await chapter(w),p1=l.periodStart,p2=periodEnd(p1),p3=periodEnd(p2),p4=periodEnd(p3);
  setPeriod(p2);const first=await close(w,p1);expect(first.settlement.settledAuthorSatang).toBe("5000");
  const id=await refund(w,l,"2000",new Date());const m=manifest("compensate",[{ledgerId:l.id,cashSatang:"2000"}],[id]);
  const p=await preview(w,m);expect(p.lines[0]).toMatchObject({authorReversalSatang:"0",websiteReversalSatang:"2000"});
  const baseline=await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,w.buyer));
  await expect(w.ar.adjustmentRecord(req(w,m,"b".repeat(64)))).rejects.toMatchObject({message:"ADJUSTMENT_PREVIEW_CHANGED"});
  const competing={...m,reason:"a different synthetic request"};
  const q=await preview(w,competing);
  const race=await Promise.allSettled([w.ar.adjustmentRecord(req(w,m,p.digest)),w.ar.adjustmentRecord(req(w,m,p.digest)),w.ar.adjustmentRecord(req(w,competing,q.digest))]);
  const ok=race.filter(r=>r.status==="fulfilled");expect(ok.length).toBeGreaterThanOrEqual(1);
  const events=await w.conn.select().from(authorAdjustmentLines).where(eq(authorAdjustmentLines.ledgerId,l.id));expect(events).toHaveLength(1);
  const eventId=events[0].eventId;expect(await w.conn.select().from(authorAdjustmentClaims).where(eq(authorAdjustmentClaims.eventId,eventId))).toHaveLength(1);
  expect(await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,w.buyer))).toEqual(baseline);
  expect((await w.api.authorPayout.preview(w.base)).blockers).toContain("UNCLOSED_ADJUSTMENTS");
  expect((await w.api.authorPayout.preview(w.base)).blockers).not.toContain("UNRECONCILED_WALLET_REFUND");
  await expect(w.ar.adjustmentPreview({expectedAccountId:w.admin,manifest:{...m,kind:"cancel"}})).rejects.toMatchObject({code:"CONFLICT"});
  await expect(caller(w.author,"author").authorRegistration.adjustmentPreview({expectedAccountId:w.author,manifest:m})).rejects.toMatchObject({code:"FORBIDDEN"});
  await expect(caller(null).authorRegistration.adjustmentPreview({expectedAccountId:w.admin,manifest:m})).rejects.toMatchObject({code:"UNAUTHORIZED"});
  await expect(w.ar.adjustmentPreview({expectedAccountId:w.author,manifest:m})).rejects.toMatchObject({code:"FORBIDDEN"});
  setPeriod(p3);const comp=await close(w,p2);expect(comp.adjustment).toMatchObject({effectiveSettledAuthorSatang:"0",adjustmentCashSatang:"2000",adjustmentAuthorSatang:"0",adjustmentWebsiteSatang:"2000"});
  // Isolated synthetic proof: original purchase has actually been cancelled.
  await w.conn.delete(episodePurchases).where(eq(episodePurchases.id,l.sourceId));
  const id2=await refund(w,l,"8000",new Date()),m2=manifest("cancel",[{ledgerId:l.id,cashSatang:"8000"}],[id2]);
  const pCancel=await preview(w,m2);expect(pCancel.lines[0]).toMatchObject({authorReversalSatang:"5000",websiteReversalSatang:"3000"});
  await w.ar.adjustmentRecord(req(w,m2,pCancel.digest));
  await expect(w.ar.adjustmentPreview({expectedAccountId:w.admin,manifest:{...m2,reason:"a second cancellation attempt"}})).rejects.toMatchObject({message:"SOURCE_ALREADY_CANCELLED"});
  setPeriod(p4);const cancelled=await close(w,p3);expect(cancelled.adjustment).toMatchObject({effectiveSettledAuthorSatang:"-5000",adjustmentAuthorSatang:"5000"});
  expect((await w.api.authorPayout.preview(w.base)).amountSatang).toBe("0");
  expect((await w.ar.settlementPreview({...w.base,periodStart:p1})).closed).toEqual(first.settlement);
  expect((await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.id,l.id)))[0]).toEqual(l);
  expect(await w.conn.select().from(authorEarningsReversals).where(eq(authorEarningsReversals.ledgerId,l.id))).toEqual([]);
  const own=await caller(w.author,"author").authorDashboard.overview({expectedAccountId:w.author,periodStart:p3});expect(own.totals.recognizedAuthorSatang).toBe("-5000");expect(own.closed?.settledAuthorSatang).toBe("-5000");
  const details=await w.ar.settlementDetails({...w.base,settlementId:cancelled.settlement.id});expect(details.adjustmentRows[0].line.ledgerId).toBe(l.id);
  expect((await w.conn.select().from(authorAdjustmentSettlementEntries).where(eq(authorAdjustmentSettlementEntries.lineId,details.adjustmentRows[0].line.id)))).toHaveLength(1);
 });
 it("reverses only a cancelled discounted order line with verified redeemed and earned points; signed website reversal",async()=>{
  const w=await world();const other=(await createTestUser({role:"author"})).id,otherNovel=(await createTestNovel()).id;
  await w.conn.update(novels).set({authorUserId:other}).where(eq(novels.id,otherNovel));
  const a=(await createTestEpisode(w.novel,{price:"200.00"})).id,b=(await createTestEpisode(otherNovel,{price:"100.00"})).id;
  await w.conn.update(episodes).set({saleMode:"package",episodeNumber:"1 - 10"}).where(eq(episodes.id,a));await w.conn.update(episodes).set({saleMode:"package",episodeNumber:"1 - 10"}).where(eq(episodes.id,b));
  await db.recordPointsTransaction({userId:w.buyer,type:"earn",amount:"100.00",balanceAfter:"100.00",referenceType:"test"});
  const coupon=await createTestCoupon({discountType:"flat",discountValue:"80.00"}),buyer=caller(w.buyer);
  await buyer.cart.add({episodeId:a});await buyer.cart.add({episodeId:b});
  const {order}=await buyer.checkout.walletCheckout({couponCode:coupon.code,pointsToRedeem:"20"});
  const rows=await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id));
  expect(rows).toHaveLength(2);const l=rows.find(x=>x.episodeId===a)!,untouched=rows.find(x=>x.episodeId===b)!;
  expect(l.authorSatang).toBe("10000");expect(l.pointsSatang).not.toBe("0");
  const award=allocateEarnedPoints("200",rows).get(l.id)!;
  const p2=periodEnd(l.periodStart),p3=periodEnd(p2);setPeriod(p2);
  await close(w,l.periodStart);await close(w,l.periodStart,other);
  await w.conn.delete(purchases).where(and(eq(purchases.orderId,order.id),eq(purchases.episodeId,a)));
  const cash=await refund(w,l,l.netSatang,new Date());
  const incomplete=manifest("cancel",[{ledgerId:l.id,cashSatang:l.netSatang}],[cash]);
  await expect(w.ar.adjustmentPreview({expectedAccountId:w.admin,manifest:incomplete})).rejects.toMatchObject({message:"ADJUSTMENT_EVIDENCE_AMOUNT_MISMATCH"});
  const points=await pointMove(w,order.id,"refund",l.pointsSatang,new Date());
  const clawback=await pointMove(w,order.id,"adjust",String(-B(award)),new Date());
  const m={...incomplete,pointRefundIds:[points],pointClawbackIds:[clawback]};
  const p=await preview(w,m);expect(p.lines).toEqual([expect.objectContaining({ledgerId:l.id,authorReversalSatang:"10000",pointReturnHundredths:l.pointsSatang,pointClawbackHundredths:award,websiteReversalSatang:String(B(l.netSatang)-B(l.authorSatang))})]);
  const walletBefore=await w.conn.select().from(walletTransactions).where(eq(walletTransactions.userId,w.buyer)),pointBefore=await w.conn.select().from(pointsTransactions).where(eq(pointsTransactions.userId,w.buyer));
  await w.ar.adjustmentRecord(req(w,m,p.digest));
  expect(await w.conn.select().from(walletTransactions).where(eq(walletTransactions.userId,w.buyer))).toEqual(walletBefore);
  expect(await w.conn.select().from(pointsTransactions).where(eq(pointsTransactions.userId,w.buyer))).toEqual(pointBefore);
  expect((await w.conn.select().from(purchases).where(and(eq(purchases.orderId,order.id),eq(purchases.episodeId,b)))).length).toBe(1);
  expect(await w.conn.select().from(authorAdjustmentLines).where(eq(authorAdjustmentLines.ledgerId,untouched.id))).toEqual([]);
  const otherPayout=await w.api.authorPayout.preview({...w.base,userId:other});expect(otherPayout.blockers).not.toContain("UNRECONCILED_WALLET_REFUND");expect(otherPayout.blockers).not.toContain("UNRECONCILED_POINTS_REFUND");
  setPeriod(p3);const closed=await close(w,p2);expect(closed.adjustment.effectiveSettledAuthorSatang).toBe("-10000");
  expect((await w.api.authorPayout.preview(w.base)).amountSatang).toBe("0");
  expect((await w.api.authorPayout.preview({...w.base,userId:other})).amountSatang).toBe(untouched.authorSatang);
 });
 it("blocks old reversal path and carries an already paid author balance",async()=>{
  const w=await world();vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,19).toString("base64"));
  const author=caller(w.author,"author");await author.authorBankProfile.save({expectedAccountId:w.author,expectedRevision:0,confirmed:true,bankName:"Fixture Bank",accountHolder:"Fixture Author",accountNumber:"0012345678"});
  const l=await chapter(w,"200.00"),p1=l.periodStart,p2=periodEnd(p1),p3=periodEnd(p2),p4=periodEnd(p3);
  setPeriod(p2);const first=await close(w,p1);
  const ready=await w.api.authorPayout.preview(w.base);expect(ready.amountSatang).toBe("10000");
  const r=await w.api.authorPayout.review({...w.base,expectedDigest:ready.digest,confirmed:true,acknowledgeProspective:true,acknowledgeExternalReview:true,bankVerified:true});
  vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","true");const a=await w.api.authorPayout.approve({...w.base,reviewId:r.id,expectedDigest:r.digest,confirmed:true});
  // Record only synthetic external evidence in the disposable database.
  await w.api.authorPayout.record({...w.base,reviewId:r.id,expectedDigest:r.digest,confirmed:true,externalReference:"AUTHOR13R2-FIXTURE-"+w.author,paidAt:a.approvedAt!.toISOString(),amountSatang:"10000",attestExternalTransfer:true});vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","false");
  setPeriod(p3);const id=await refund(w,l,"20000",new Date());
  const legacy=await w.ar.refundPreview({expectedAccountId:w.admin,refundTransactionId:id});
  await expect(w.ar.refundImport({expectedAccountId:w.admin,refundTransactionId:id,expectedDigest:legacy.digest,confirmed:true})).rejects.toMatchObject({message:"ADJUSTMENT_V2_REQUIRED"});
  await w.conn.delete(episodePurchases).where(eq(episodePurchases.id,l.sourceId));
  const m=manifest("cancel",[{ledgerId:l.id,cashSatang:"20000"}],[id]),p=await preview(w,m);
  await w.ar.adjustmentRecord(req(w,m,p.digest));setPeriod(p4);const second=await close(w,p3);
  expect(second.adjustment.effectiveSettledAuthorSatang).toBe("-10000");
  expect((await w.api.authorPayout.preview(w.base))).toMatchObject({amountSatang:"-10000",policyEnabled:false});
  expect((await w.conn.select().from(authorPayoutClaims).where(eq(authorPayoutClaims.reviewId,r.id))).map(x=>x.settlementId)).toEqual([first.settlement.id]);
  expect((await w.conn.select().from(authorSettlements).where(eq(authorSettlements.id,first.settlement.id)))[0]).toEqual(first.settlement);
 });
 it("records a discounted cancellation with negative website reversal and invalidates stale payout and settlement previews",async()=>{
  const w=await world();vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,19).toString("base64"));
  await caller(w.author,"author").authorBankProfile.save({expectedAccountId:w.author,expectedRevision:0,confirmed:true,bankName:"Fixture Bank",accountHolder:"Fixture Author",accountNumber:"0012345678"});
  const extra=await chapter(w,"200.00");
  const ep=(await createTestEpisode(w.novel,{price:"100.00"})).id;
  await w.conn.update(episodes).set({saleMode:"package",episodeNumber:"1 - 10"}).where(eq(episodes.id,ep));
  const coupon=await createTestCoupon({discountType:"flat",discountValue:"80.00"}),buyer=caller(w.buyer);
  await buyer.cart.add({episodeId:ep});
  const {order}=await buyer.checkout.walletCheckout({couponCode:coupon.code});
  const [l]=await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id));
  expect(l).toMatchObject({netSatang:"2000",authorSatang:"5000",websiteSatang:"-3000"});
  const p2=periodEnd(l.periodStart),p3=periodEnd(p2);
  setPeriod(p2);const first=await close(w,l.periodStart);
  const ready=await w.api.authorPayout.preview(w.base);expect(ready.amountSatang).toBe("15000");
  const review=await w.api.authorPayout.review({...w.base,expectedDigest:ready.digest,confirmed:true,acknowledgeProspective:true,acknowledgeExternalReview:true,bankVerified:true});
  await w.conn.delete(purchases).where(and(eq(purchases.orderId,order.id),eq(purchases.episodeId,ep)));
  const id=await refund(w,l,"2000",new Date()),m=manifest("cancel",[{ledgerId:l.id,cashSatang:"2000"}],[id]);
  const plan=await preview(w,m);expect(plan.lines[0]).toMatchObject({authorReversalSatang:"5000",websiteReversalSatang:"-3000"});
  setPeriod(p3);
  // New policy records the accounting event in the actual posting period.
  await expect(w.ar.adjustmentRecord(req(w,m,plan.digest))).rejects.toMatchObject({message:"ADJUSTMENT_PREVIEW_CHANGED"});
  setPeriod(p2);await w.ar.adjustmentRecord(req(w,m,plan.digest));
  vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","true");
  await expect(w.api.authorPayout.approve({...w.base,reviewId:review.id,expectedDigest:review.digest,confirmed:true})).rejects.toMatchObject({message:"UNCLOSED_ADJUSTMENTS"});
  vi.stubEnv("AUTHOR_PAYOUT_RECORD_ENABLED","false");
  setPeriod(p3);const second=await close(w,p2);
  expect(second.adjustment).toMatchObject({effectiveSettledAuthorSatang:"-5000",adjustmentWebsiteSatang:"-3000"});
  expect((await w.api.authorPayout.preview(w.base)).amountSatang).toBe("10000");
  expect((await w.conn.select().from(authorSettlements).where(eq(authorSettlements.id,first.settlement.id)))[0]).toEqual(first.settlement);
  expect((await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.id,extra.id)))[0]).toEqual(extra);
 });

});

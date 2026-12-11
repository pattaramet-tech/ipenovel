import {beforeAll,describe,it,expect} from "vitest";
import {and,eq,inArray} from "drizzle-orm";
import {accountMergeCases,authorEarningsLedger,authorEarningsReversals,authorSettlements,authorSettlementEntries,novels,episodes,users,walletAccounts,walletTransactions,episodePurchases,orders,payments,pointsTransactions} from "../../drizzle/schema";
import * as db from "../db";
import {appRouter} from "../routers";
import type {TrpcContext} from "../_core/context";
import {ensureVerifiedTestDb} from "../test-helpers/testDb";
import {seedLegacyAuthorReversal} from "../test-helpers/legacyAuthorReversalFixture";
import {createTestUser,createTestNovel,createTestEpisode,createTestCoupon} from "../test-helpers/fixtures";
import {purchaseEpisodeWithWallet} from "./episodePurchaseService";
import {earningsPeriod} from "./authorEarningsDomain";
const caller=(id:number|null,role:"user"|"author"|"admin"="user")=>appRouter.createCaller({user:id===null?null:{id,role} as TrpcContext["user"],req:{protocol:"https",headers:{}} as TrpcContext["req"],res:{} as TrpcContext["res"]});
const P1="2001-01-01",P2="2001-01-16",P3="2001-02-01";
const at=(period:string)=>new Date(period+"T12:00:00+07:00");
async function world(){
  const conn=await ensureVerifiedTestDb();
  const author=(await createTestUser({role:"author"})).id,admin=(await createTestUser({role:"admin"})).id;
  const novel=(await createTestNovel()).id;
  await conn.update(novels).set({authorUserId:author}).where(eq(novels.id,novel));
  return {conn,author,admin,novel,api:caller(admin,"admin").authorRegistration};
}
type World=Awaited<ReturnType<typeof world>>;
// Isolated fixture only: exercise actual purchase, then date the synthetic
// receipt/debit/purchase to a closed period. Never mutate real ledger data.
async function sale(w:World,period=P1,price="100.00"){
  const buyer=(await createTestUser()).id;
  const episode=(await createTestEpisode(w.novel,{price})).id;
  await db.getOrCreateWalletAccount(buyer);
  await w.conn.update(walletAccounts).set({balance:"300.00"}).where(eq(walletAccounts.userId,buyer));
  const result=await purchaseEpisodeWithWallet(buyer,episode);
  expect(result.success).toBe(true);
  const [l]=await w.conn.select().from(authorEarningsLedger).where(and(eq(authorEarningsLedger.sourceType,"wallet_chapter"),eq(authorEarningsLedger.sourceId,result.episodePurchaseId!)));
  expect(l.authorUserId).toBe(w.author);
  await w.conn.update(authorEarningsLedger).set({periodStart:period,recognizedAt:at(period),createdAt:at(period)}).where(eq(authorEarningsLedger.id,l.id));
  await w.conn.update(walletTransactions).set({createdAt:at(period)}).where(eq(walletTransactions.id,l.walletTransactionId!));
  await w.conn.update(episodePurchases).set({purchasedAt:at(period)}).where(eq(episodePurchases.id,l.sourceId));
  const [ledger]=await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.id,l.id));
  return {buyer,episode,ledger};
}
async function refund(w:World,s:Awaited<ReturnType<typeof sale>>,period=P2,amount="100.00"){
  const [wallet]=await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,s.buyer));
  const after=(Number(wallet.balance)+Number(amount)).toFixed(2);
  // Fixture represents a previously completed wallet refund, not a refund API.
  const [{id}]=await w.conn.insert(walletTransactions).values({userId:s.buyer,type:"refund",amount,balanceBefore:wallet.balance,balanceAfter:after,referenceType:"episode_purchase",referenceId:s.episode,createdAt:at(period)}).$returningId();
  await w.conn.update(walletAccounts).set({balance:after}).where(eq(walletAccounts.userId,s.buyer));
  return id;
}
const input=(w:World,periodStart=P1)=>({expectedAccountId:w.admin,userId:w.author,periodStart});
const closeInput=(w:World,expectedDigest:string,periodStart=P1)=>({...input(w,periodStart),expectedDigest,confirmed:true as const,acknowledgeProspective:true as const,acknowledgeUnattributed:true as const});
async function close(w:World,period=P1){
  const {preview}=await w.api.settlementPreview(input(w,period));
  expect(preview?.blockers).toEqual([]);
  return w.api.settlementClose(closeInput(w,preview!.digest,period));
}
describe("AUTHOR-07 settlement on real isolated DB",()=>{
  beforeAll(async()=>{await ensureVerifiedTestDb();});
  it("closes only captured evidence, stale preview rejected, concurrent close idempotent, late sales carry forward",async()=>{
    const w=await world();
    const s=await sale(w);
    const first=await w.api.settlementPreview(input(w));
    expect(first.preview).toMatchObject({coverage:"prospective_only",saleCount:1,settledAuthorSatang:"5000",blockers:[],payoutReady:false});
    const s2=await sale(w,P1,"20.00");
    await expect(w.api.settlementClose(closeInput(w,first.preview!.digest))).rejects.toMatchObject({code:"CONFLICT",message:"SETTLEMENT_PREVIEW_CHANGED"});
    const next=await w.api.settlementPreview(input(w));
    const confirm=closeInput(w,next.preview!.digest);
    const results=await Promise.all([w.api.settlementClose(confirm),w.api.settlementClose(confirm)]);
    expect(results.filter(r=>!r.replayed)).toHaveLength(1);
    expect(results[0].settlement.id).toBe(results[1].settlement.id);
    const receipt=results[0].settlement;
    expect(receipt).toMatchObject({authorUserId:w.author,saleCount:2,settledAuthorSatang:"6000",actorAdminId:w.admin,coverage:"prospective_only"});
    const evidence=await w.api.settlementDetails({expectedAccountId:w.admin,userId:w.author,settlementId:receipt.id});
    expect(evidence.rows.map(r=>r.entry.ledgerId).sort()).toEqual([s.ledger.id,s2.ledger.id].sort());
    const late=await sale(w,P1,"40.00");
    const later=await close(w,P2);
    expect(later.settlement).toMatchObject({saleCount:1,lateCount:1,settledAuthorSatang:"2000"});
    expect((await w.api.settlementDetails({expectedAccountId:w.admin,userId:w.author,settlementId:later.settlement.id})).rows[0].entry.ledgerId).toBe(late.ledger.id);
    expect((await w.api.settlementPreview(input(w))).closed).toEqual(receipt);
    await expect(w.conn.insert(authorSettlementEntries).values({settlementId:later.settlement.id,ledgerId:s.ledger.id})).rejects.toThrow();
    expect(await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.id,s.ledger.id))).toEqual([s.ledger]);
    expect(await db.findAccountRecoveryUserOwnedData(w.author,0)).toContainEqual({table:"authorSettlements",count:1});
    expect((await db.getAdminUserDeleteAssessment(w.author)).blockers).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorSettlements"})]));
    expect((await db.getAdminUserDeleteAssessment(w.admin)).blockers).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorSettlements"})]));
  });
  it("replays historical full wallet reversal and preserves prior close and wallet balance",async()=>{
    const w=await world(),s=await sale(w);
    const first=(await close(w)).settlement;
    const refundId=await refund(w,s);
    const before=await w.api.settlementPreview(input(w,P2));
    expect(before.preview?.blockers).toContain("UNRECONCILED_WALLET_REFUND");
    const p=await w.api.refundPreview({expectedAccountId:w.admin,refundTransactionId:refundId});
    expect(p.rows).toEqual([{ledgerId:s.ledger.id,authorUserId:w.author,refundSatang:"10000",authorSatang:"5000",websiteSatang:"5000"}]);
    const req={expectedAccountId:w.admin,refundTransactionId:refundId,expectedDigest:p.digest,confirmed:true as const};
    await expect(w.api.refundImport({...req,expectedDigest:"a".repeat(64)})).rejects.toMatchObject({code:"CONFLICT"});
    const walletBefore=await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,s.buyer));
    await expect(w.api.refundImport(req)).rejects.toMatchObject({message:"ADJUSTMENT_V2_REQUIRED"});
    await seedLegacyAuthorReversal(w.admin,refundId,p);
    const results=await Promise.all([w.api.refundImport(req),w.api.refundImport(req)]);
    expect(results.every(r=>r.replayed)).toBe(true);
    const reversals=await w.conn.select().from(authorEarningsReversals).where(eq(authorEarningsReversals.ledgerId,s.ledger.id));
    expect(reversals).toHaveLength(1);
    expect(reversals[0]).toMatchObject({actorAdminId:w.admin,refundTransactionId:refundId,periodStart:P2,authorSatang:"5000"});
    const second=(await close(w,P2)).settlement;
    expect(second).toMatchObject({saleCount:0,reversalCount:1,settledAuthorSatang:"-5000"});
    expect((await w.api.settlementPreview(input(w))).closed).toEqual(first);
    expect(await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,s.buyer))).toEqual(walletBefore);
    expect(await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.id,s.ledger.id))).toEqual([s.ledger]);
    expect((await w.api.settlementPreview(input(w,P3))).preview?.blockers).toContain("NO_UNALLOCATED_EVIDENCE");
  });
  it("holds partial and duplicate refunds, rejects an uncaptured legacy debit",async()=>{
    const w=await world(),s=await sale(w);
    const id=await refund(w,s,P1,"25.00");
    await expect(w.api.refundPreview({expectedAccountId:w.admin,refundTransactionId:id})).rejects.toMatchObject({code:"CONFLICT",message:"PARTIAL_OR_UNVERIFIED_REFUND"});
    const p=await w.api.settlementPreview(input(w));
    expect(p.preview?.blockers).toContain("UNRECONCILED_WALLET_REFUND");
    await expect(w.api.settlementClose(closeInput(w,p.preview!.digest))).rejects.toMatchObject({code:"CONFLICT"});
    await refund(w,s,P1,"75.00");
    await expect(w.api.refundPreview({expectedAccountId:w.admin,refundTransactionId:id})).rejects.toMatchObject({message:"REFUND_SOURCE_AMBIGUOUS"});
    const [{id:legacy}]=await w.conn.insert(walletTransactions).values({userId:s.buyer,type:"debit",amount:"10.00",balanceBefore:"100.00",balanceAfter:"90.00",referenceType:"episode_purchase",referenceId:987654321,createdAt:at(P1)}).$returningId();
    const [{id:legacyRefund}]=await w.conn.insert(walletTransactions).values({userId:s.buyer,type:"refund",amount:"10.00",balanceBefore:"90.00",balanceAfter:"100.00",referenceType:"episode_purchase",referenceId:987654321,createdAt:at(P2)}).$returningId();
    expect(legacy).toBeGreaterThan(0);
    await expect(w.api.refundPreview({expectedAccountId:w.admin,refundTransactionId:legacyRefund})).rejects.toMatchObject({message:"REFUND_OUTSIDE_CAPTURED_LEDGER"});
    expect(await w.conn.select().from(authorEarningsReversals).where(eq(authorEarningsReversals.ledgerId,s.ledger.id))).toEqual([]);
  });
  it("full multi-author wallet order reversal is atomic and never recalculates the original share",async()=>{
    const w=await world(),other=(await createTestUser({role:"author"})).id;
    const otherNovel=(await createTestNovel()).id;
    await w.conn.update(novels).set({authorUserId:other}).where(eq(novels.id,otherNovel));
    const a=(await createTestEpisode(w.novel,{price:"100.00"})).id,b=(await createTestEpisode(otherNovel,{price:"60.00"})).id;
    await w.conn.update(episodes).set({saleMode:"package",episodeNumber:"1 - 10"}).where(eq(episodes.id,a));
    await w.conn.update(episodes).set({saleMode:"package",episodeNumber:"1 - 10"}).where(eq(episodes.id,b));
    const buyer=(await createTestUser()).id;
    await db.getOrCreateWalletAccount(buyer);
    await w.conn.update(walletAccounts).set({balance:"300.00"}).where(eq(walletAccounts.userId,buyer));
    const api=caller(buyer);
    await api.cart.add({episodeId:a});await api.cart.add({episodeId:b});
    const result=await api.checkout.walletCheckout({});
    expect(result.success).toBe(true);
    const orderId=result.order.id;
    const rows=await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,orderId));
    expect(rows).toHaveLength(2);
    await w.conn.update(authorEarningsLedger).set({periodStart:P1,recognizedAt:at(P1),createdAt:at(P1)}).where(eq(authorEarningsLedger.orderId,orderId));
    await w.conn.update(walletTransactions).set({createdAt:at(P1)}).where(eq(walletTransactions.id,rows[0].walletTransactionId!));
    const [{id}]=await w.conn.insert(walletTransactions).values({userId:buyer,type:"refund",amount:"160.00",balanceBefore:"140.00",balanceAfter:"300.00",referenceType:"order",referenceId:orderId,createdAt:at(P2)}).$returningId();
    await w.conn.update(walletAccounts).set({balance:"300.00"}).where(eq(walletAccounts.userId,buyer));
    const p=await w.api.refundPreview({expectedAccountId:w.admin,refundTransactionId:id});
    await w.conn.update(payments).set({approvedAt:at(P1)}).where(eq(payments.orderId,orderId));
    const audit=await w.api.refundAudit({expectedAccountId:w.admin,kind:"wallet",refundTransactionId:id});
    expect(audit).toMatchObject({status:"FULL_REFUND_RECONCILABLE",totals:{grossSatang:"16000",originalAuthorSatang:"8000",walletRefundSatang:"16000"}});
    expect(audit.lines.map(l=>l.authorUserId).sort()).toEqual([w.author,other].sort());
    const proof=await w.api.refundPreview({expectedAccountId:w.admin,refundTransactionId:id});
    expect(p.rows).toHaveLength(2);
    expect(p.rows.map(r=>Number(r.authorSatang)).sort((a,b)=>a-b)).toEqual([3000,5000]);
    // Ownership can change later; reverse the original author evidence only.
    await w.conn.update(novels).set({authorUserId:other}).where(eq(novels.id,w.novel));
    await seedLegacyAuthorReversal(w.admin,id,proof);
    const result2=await w.api.refundImport({expectedAccountId:w.admin,refundTransactionId:id,expectedDigest:proof.digest,confirmed:true});
    expect(result2).toMatchObject({count:2,replayed:true,payoutReady:false});
    expect((await close(w,P2)).settlement).toMatchObject({saleCount:1,reversalCount:1,settledAuthorSatang:"0",refundSatang:"10000"});
    const otherWorld={...w,author:other};
    expect((await close(otherWorld,P2)).settlement).toMatchObject({saleCount:1,reversalCount:1,settledAuthorSatang:"0",refundSatang:"6000"});
  });
  it("discounted order refunds are held instead of guessing author clawback",async()=>{
    const w=await world();
    const ep=(await createTestEpisode(w.novel,{price:"100.00"})).id;
    await w.conn.update(episodes).set({saleMode:"package",episodeNumber:"1 - 10"}).where(eq(episodes.id,ep));
    const buyer=(await createTestUser()).id;
    await db.getOrCreateWalletAccount(buyer);
    await w.conn.update(walletAccounts).set({balance:"300.00"}).where(eq(walletAccounts.userId,buyer));
    const coupon=await createTestCoupon({discountType:"flat",discountValue:"20.00"});
    const api=caller(buyer);
    await api.cart.add({episodeId:ep});
    const {order}=await api.checkout.walletCheckout({couponCode:coupon.code});
    const [row]=await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id));
    expect(row).toMatchObject({couponSatang:"2000",netSatang:"8000",authorSatang:"5000"});
    await w.conn.update(authorEarningsLedger).set({periodStart:P1,recognizedAt:at(P1),createdAt:at(P1)}).where(eq(authorEarningsLedger.id,row.id));
    await w.conn.update(walletTransactions).set({createdAt:at(P1)}).where(eq(walletTransactions.id,row.walletTransactionId!));
    const [{id:pointRefund}]=await w.conn.insert(pointsTransactions).values({userId:buyer,type:"refund",amount:"1.00",balanceAfter:"1.00",referenceType:"order",referenceId:order.id,createdAt:new Date("2001-01-15T17:00:00Z")}).$returningId();
    expect((await w.api.settlementPreview(input(w,P1))).preview?.blockers).toEqual([]);
    expect((await w.api.settlementPreview(input(w,P2))).preview?.blockers).toContain("UNRECONCILED_POINTS_REFUND");
    await w.conn.update(pointsTransactions).set({createdAt:new Date("2001-01-15T16:59:59Z")}).where(eq(pointsTransactions.id,pointRefund));
    expect((await w.api.settlementPreview(input(w,P1))).preview?.blockers).toContain("UNRECONCILED_POINTS_REFUND");
    const [{id}]=await w.conn.insert(walletTransactions).values({userId:buyer,type:"refund",amount:"80.00",balanceBefore:"220.00",balanceAfter:"300.00",referenceType:"order",referenceId:order.id,createdAt:at(P2)}).$returningId();
    await w.conn.update(payments).set({approvedAt:at(P1)}).where(eq(payments.orderId,order.id));
    const audit=await w.api.refundAudit({expectedAccountId:w.admin,kind:"wallet",refundTransactionId:id});
    expect(audit).toMatchObject({status:"REVIEW_REQUIRED",totals:{grossSatang:"10000",couponSatang:"2000",netSatang:"8000",originalAuthorSatang:"5000",walletRefundSatang:"8000"}});
    expect(audit.blockers).toContain("DISCOUNT_REFUND_POLICY_REQUIRED");
    const points=await w.api.refundAudit({expectedAccountId:w.admin,kind:"points",refundTransactionId:pointRefund});
    expect(points.blockers).toEqual(expect.arrayContaining(["POINTS_OVER_REFUND","DISCOUNT_REFUND_POLICY_REQUIRED"]));
    expect(points.totals?.returnedPointHundredths).toBe("100");
    await expect(w.api.refundPreview({expectedAccountId:w.admin,refundTransactionId:id})).rejects.toMatchObject({message:"REFUND_POLICY_REVIEW_REQUIRED"});
    expect((await w.api.settlementPreview(input(w,P2))).preview?.blockers).toContain("UNRECONCILED_WALLET_REFUND");
    expect(await w.conn.select().from(authorEarningsReversals).where(eq(authorEarningsReversals.ledgerId,row.id))).toEqual([]);
  });
  it("refund cutoff is half-open at Bangkok midnight and legacy fixtures cannot allocate stale totals",async()=>{
    const w=await world(),s=await sale(w);
    const prior=await w.api.settlementPreview(input(w));
    const id=await refund(w,s,P2);
    await w.conn.update(walletTransactions).set({createdAt:new Date("2001-01-15T17:00:00Z")}).where(eq(walletTransactions.id,id));
    const boundary=await w.api.settlementPreview(input(w));
    expect(boundary.preview?.digest).toBe(prior.preview?.digest);
    expect(boundary.preview?.blockers).toEqual([]);
    // One second before the boundary is a refund in P1, not P2.
    await w.conn.update(walletTransactions).set({createdAt:new Date("2001-01-15T16:59:59Z")}).where(eq(walletTransactions.id,id));
    const blocked=await w.api.settlementPreview(input(w));
    expect(blocked.preview?.blockers).toContain("UNRECONCILED_WALLET_REFUND");
    const proof=await w.api.refundPreview({expectedAccountId:w.admin,refundTransactionId:id});
    expect(proof.periodStart).toBe(P1);
    await expect(w.api.settlementClose(closeInput(w,prior.preview!.digest))).rejects.toMatchObject({code:"CONFLICT"});
    await seedLegacyAuthorReversal(w.admin,id,proof);
    await expect(w.api.settlementClose(closeInput(w,prior.preview!.digest))).rejects.toMatchObject({code:"CONFLICT",message:"SETTLEMENT_PREVIEW_CHANGED"});
    const result=await close(w);
    expect(result.settlement).toMatchObject({saleCount:1,reversalCount:1,settledAuthorSatang:"0"});
    expect((await w.api.settlementPreview(input(w,P2))).preview?.blockers).toContain("NO_UNALLOCATED_EVIDENCE");
  });
  it("qualifies bounded 5000-entry preview and close, rejects 5001 without allocating",async()=>{
    const w=await world(),s=await sale(w);
    const {id:unused,...template}=s.ledger;
    // Synthetic scale fixture: real source-key shape and linked purchase/debit
    // rows, no external effects. IDs are isolated to this disposable database.
    let remaining=5000;
    while(remaining){
      const n=Math.min(250,remaining),offset=5000-remaining;
      await w.conn.transaction(async tx=>{
        const moves=Array.from({length:n},(_,i)=>({
          userId:s.buyer,type:"debit" as const,amount:"1.00",balanceBefore:"1.00",balanceAfter:"0.00",
          referenceType:"episode_purchase",referenceId:1900000000+offset+i,createdAt:at(P1)
        }));
        const debits=await tx.insert(walletTransactions).values(moves).$returningId();
        const purchases=await tx.insert(episodePurchases).values(moves.map((m,i)=>({userId:s.buyer,novelId:w.novel,episodeId:m.referenceId,pricePaid:"1.00",walletTransactionId:debits[i].id,purchasedAt:at(P1),createdAt:at(P1)}))).$returningId();
        await tx.insert(authorEarningsLedger).values(moves.map((m,i)=>({...template,sourceId:purchases[i].id,episodeId:m.referenceId,walletTransactionId:debits[i].id,grossSatang:"100",netSatang:"100",authorSatang:"50",websiteSatang:"50"})));
      });
      remaining-=n;
    }
    await expect(w.api.settlementPreview(input(w))).rejects.toMatchObject({message:"SETTLEMENT_BATCH_LIMIT"});
    expect(await w.conn.select().from(authorSettlements).where(eq(authorSettlements.authorUserId,w.author))).toEqual([]);
    // Move one synthetic line to next period to exercise exactly 5000.
    await w.conn.update(authorEarningsLedger).set({periodStart:P2,recognizedAt:at(P2)}).where(and(eq(authorEarningsLedger.authorUserId,w.author),eq(authorEarningsLedger.episodeId,1900004999)));
    const start=performance.now();
    const preview=await w.api.settlementPreview(input(w));
    const previewMs=Math.round(performance.now()-start);
    expect(preview.preview).toMatchObject({saleCount:5000,settledAuthorSatang:"254950",blockers:[]});
    // Bound a full page and the combined batch across individually valid previews.
    const other=await world();await sale(other,P1,"20.00");
    const extra=await Promise.all(Array.from({length:9},()=>createTestUser({role:"author"})));
    const pageStart=performance.now();
    const page=await w.api.settlementPeriodPage({expectedAccountId:w.admin,periodStart:P1,afterId:w.author-1});
    const pageMs=Math.round(performance.now()-pageStart);
    console.log(JSON.stringify({AUTHOR14B_PAGE_SCALE:page.rows.length,ledgerEntries:5001,pageMs}));
    expect(page.rows).toHaveLength(10);
    expect(page.nextCursor).not.toBeNull();
    expect(pageMs).toBeLessThan(5000);
    const next=await w.api.settlementPeriodPage({expectedAccountId:w.admin,periodStart:P1,afterId:page.nextCursor!});
    expect(next.rows).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
    expect(new Set([...page.rows,...next.rows].map(r=>r.userId))).toEqual(new Set([w.author,other.author,...extra.map(r=>r.id)]));
    const items=[w.author,other.author].map(userId=>({userId,expectedDigest:page.rows.find(r=>r.userId===userId)!.expectedDigest!}));
    await expect(w.api.settlementBulkClose({expectedAccountId:w.admin,periodStart:P1,items,confirmed:true,acknowledgeProspective:true,acknowledgeUnattributed:true})).rejects.toMatchObject({message:"SETTLEMENT_BULK_ENTRY_LIMIT"});
    expect(await w.conn.select().from(authorSettlements).where(inArray(authorSettlements.authorUserId,[w.author,other.author]))).toEqual([]);
    const closeStart=performance.now();
    const result=await w.api.settlementClose(closeInput(w,preview.preview!.digest));
    const closeMs=Math.round(performance.now()-closeStart);
    console.log(JSON.stringify({AUTHOR07_SCALE:5000,previewMs,closeMs}));
    expect(result.settlement).toMatchObject({saleCount:5000,settledAuthorSatang:"254950"});
    const memberships=await w.conn.select({id:authorSettlementEntries.id}).from(authorSettlementEntries).where(eq(authorSettlementEntries.settlementId,result.settlement.id));
    expect(memberships).toHaveLength(5000);
    expect((await close(w,P2)).settlement).toMatchObject({saleCount:1,settledAuthorSatang:"50"});
  });
  it("AUTHOR-13 audits partial, cumulative excess and stale evidence without financial writes",async()=>{
    const w=await world(),s=await sale(w);
    const first=(await close(w)).settlement;
    const id=await refund(w,s,P2,"25.00");
    const base={expectedAccountId:w.admin,kind:"wallet" as const,refundTransactionId:id};
    const snapshot=async()=>Promise.all([w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.id,s.ledger.id)),w.conn.select().from(authorEarningsReversals).where(eq(authorEarningsReversals.ledgerId,s.ledger.id)),w.conn.select().from(authorSettlements).where(eq(authorSettlements.authorUserId,w.author)),w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,s.buyer)),w.conn.select().from(walletTransactions).where(eq(walletTransactions.userId,s.buyer))]);
    const before=await snapshot(),p=await w.api.refundAudit(base);
    expect(p).toMatchObject({status:"REVIEW_REQUIRED",persisted:false,payoutReady:false,totals:{grossSatang:"10000",walletRefundSatang:"2500",originalAuthorSatang:"5000"}});
    expect(p.lines[0]).toMatchObject({settlementId:first.id,paid:false});
    expect(p.blockers).toContain("PARTIAL_REFUND_POLICY_REQUIRED");expect(p.supportedReversal).toBeNull();expect(await snapshot()).toEqual(before);
    expect((await w.api.settlementPreview(input(w,P2))).preview?.blockers).toContain("UNRECONCILED_WALLET_REFUND");
    await refund(w,s,P2,"80.00");
    const next=await w.api.refundAudit(base);expect(next.blockers).toEqual(expect.arrayContaining(["WALLET_OVER_REFUND","MULTIPLE_REFUNDS_REVIEW"]));expect(next.digest).not.toBe(p.digest);
    expect((await caller(w.admin,"admin").authorPayout.preview({expectedAccountId:w.admin,userId:w.author})).blockers).toContain("UNRECONCILED_WALLET_REFUND");
    await expect(caller(null).authorRegistration.refundAudit(base)).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(w.author,"author").authorRegistration.refundAudit({...base,expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.api.refundAudit({...base,expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await w.conn.update(users).set({role:"user"}).where(eq(users.id,w.admin));
    await expect(w.api.refundAudit(base)).rejects.toMatchObject({code:"FORBIDDEN"});
  });
  it("AUTHOR-13 recognizes full direct refund and an already recorded reversal",async()=>{
    const w=await world(),s=await sale(w);
    const id=await refund(w,s);
    const base={expectedAccountId:w.admin,kind:"wallet" as const,refundTransactionId:id};
    const p=await w.api.refundAudit(base);
    expect(p).toMatchObject({status:"FULL_REFUND_RECONCILABLE",blockers:[],supportedReversal:{rows:[{ledgerId:s.ledger.id,authorSatang:"5000",websiteSatang:"5000",refundSatang:"10000"}]}});
    const before=await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,s.buyer));
    const req={expectedAccountId:w.admin,refundTransactionId:id,expectedDigest:p.supportedReversal!.digest,confirmed:true as const};
    await seedLegacyAuthorReversal(w.admin,id,{periodStart:p.periodStart,rows:p.supportedReversal!.rows});expect((await w.api.refundImport(req)).replayed).toBe(true);
    expect((await w.api.refundAudit(base))).toMatchObject({status:"ALREADY_RECORDED",supportedReversal:null,lines:[{reversal:{refundTransactionId:id,actorAdminId:w.admin}}]});
    expect(await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,s.buyer))).toEqual(before);
  });

  it("requires live Admin, exact account binding, explicit confirmation and ended period",async()=>{
    const w=await world(),s=await sale(w);
    const valid=input(w);
    await expect(caller(null).authorRegistration.settlementPreview(valid)).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(w.author,"author").authorRegistration.settlementPreview({...valid,expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.api.settlementPreview({...valid,expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.api.settlementPreview({...valid,periodStart:"2001-01-02"})).rejects.toMatchObject({code:"BAD_REQUEST"});
    const current=earningsPeriod(new Date());
    const p=await w.api.settlementPreview(input(w,current));
    expect(p.preview?.blockers).toContain("PERIOD_OPEN");
    await expect(w.api.settlementClose(closeInput(w,p.preview!.digest,current))).rejects.toMatchObject({message:"PERIOD_OPEN"});
    const historical=await w.api.settlementPreview(valid);
    await expect(w.api.settlementClose({...closeInput(w,historical.preview!.digest),confirmed:false as true})).rejects.toMatchObject({code:"BAD_REQUEST"});
    const receipt=(await close(w)).settlement;
    const other=(await createTestUser({role:"author"})).id;
    await expect(w.api.settlementDetails({expectedAccountId:w.admin,userId:other,settlementId:receipt.id})).rejects.toMatchObject({code:"NOT_FOUND"});
    await w.conn.update(users).set({role:"user"}).where(eq(users.id,w.admin));
    await expect(w.api.settlementHistory({expectedAccountId:w.admin,userId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await w.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.id,s.ledger.id))).toEqual([s.ledger]);
  });
  it("AUTHOR-14B closes an explicitly previewed batch atomically, preserves signed receipts and replays concurrent requests",async()=>{
    const w=await world(),other=(await createTestUser({role:"author"})).id,novel=(await createTestNovel()).id;
    await w.conn.update(novels).set({authorUserId:other}).where(eq(novels.id,novel));
    const w2={...w,author:other,novel};
    const a=await sale(w,P1,"100.00"),b=await sale(w2,P1,"40.00");
    const base={expectedAccountId:w.admin,periodStart:P1};
    const start=performance.now(),page=await w.api.settlementPeriodPage({...base,afterId:w.author-1});
    console.log("PAYOUT_PERIOD_PAGE rows="+page.rows.length+" ms="+Math.round(performance.now()-start));
    expect(page).toMatchObject({periodStart:P1,periodEnd:P2,canClose:true,payoutReady:false});
    expect(page.rows.find(r=>r.userId===w.author)).toMatchObject({status:"ready",amountSatang:"5000",grossSatang:"10000"});
    expect(page.rows.find(r=>r.userId===other)).toMatchObject({status:"ready",amountSatang:"2000"});
    const items=[other,w.author].map(userId=>({userId,expectedDigest:page.rows.find(r=>r.userId===userId)!.expectedDigest!}));
    const req={...base,items,confirmed:true as const,acknowledgeProspective:true as const,acknowledgeUnattributed:true as const};
    const wallets=await w.conn.select().from(walletAccounts).where(inArray(walletAccounts.userId,[a.buyer,b.buyer]));
    const receipts=()=>w.conn.select().from(authorSettlements).where(inArray(authorSettlements.authorUserId,[w.author,other]));
    await expect(w.api.settlementBulkClose({...req,items:[items[0],items[0]]})).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(w.api.settlementBulkClose({...req,items:[items[0],{...items[1],expectedDigest:"f".repeat(64)}]})).rejects.toMatchObject({message:"SETTLEMENT_PREVIEW_CHANGED"});
    expect(await receipts()).toEqual([]);
    // Concurrent single/bulk share locks and membership uniqueness.
    const [first,second,single]=await Promise.all([w.api.settlementBulkClose(req),w.api.settlementBulkClose({...req,items:[...items].reverse()}),w.api.settlementClose(closeInput(w,items.find(i=>i.userId===w.author)!.expectedDigest))]);
    expect([...first.rows,...second.rows,single].filter(r=>!r.replayed)).toHaveLength(2);
    expect(first.rows.map(r=>r.settlementId)).toEqual(second.rows.map(r=>r.settlementId));
    expect(first.rows.find(r=>r.userId===w.author)!.settlementId).toBe(single.settlement.id);
    expect(await receipts()).toHaveLength(2);
    expect(await w.conn.select().from(walletAccounts).where(inArray(walletAccounts.userId,[a.buyer,b.buyer]))).toEqual(wallets);
    expect((await w.api.settlementPeriodPage({...base,afterId:w.author-1})).rows.find(r=>r.userId===w.author)).toMatchObject({status:"closed",expectedDigest:null,amountSatang:"5000"});
    const carry=await caller(w.admin,"admin").authorPayout.preview({expectedAccountId:w.admin,userId:w.author});
    expect(carry).toMatchObject({amountSatang:"5000",transferSupported:false});
    // Old authors remain visible after a role change; immutable receipt remains intact.
    await w.conn.update(users).set({role:"user"}).where(eq(users.id,other));
    expect((await w.api.settlementPeriodPage({...base,afterId:w.author-1})).rows.find(r=>r.userId===other)).toMatchObject({status:"closed",amountSatang:"2000"});
    const current=await w.api.settlementPeriodPage({...base,periodStart:earningsPeriod(new Date()),afterId:w.author-1});
    expect(current.canClose).toBe(false);
    const currentRow=current.rows.find(r=>r.userId===w.author)!;
    expect(currentRow.blockers).toContain("PERIOD_OPEN");
    await expect(w.api.settlementBulkClose({...req,periodStart:current.periodStart,items:[{userId:w.author,expectedDigest:currentRow.expectedDigest!}]})).rejects.toMatchObject({message:"PERIOD_OPEN"});
    await expect(caller(null).authorRegistration.settlementPeriodPage(base)).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(w.author,"author").authorRegistration.settlementPeriodPage({...base,expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.api.settlementBulkClose({...req,expectedAccountId:other})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(w.author,"author").authorRegistration.settlementBulkClose({...req,expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.api.settlementBulkClose({...req,confirmed:false as true})).rejects.toMatchObject({code:"BAD_REQUEST"});
    await w.conn.update(users).set({role:"user"}).where(eq(users.id,w.admin));
    await expect(w.api.settlementPeriodPage(base)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(w.api.settlementBulkClose(req)).rejects.toMatchObject({code:"FORBIDDEN"});
  });
  it("AUTHOR-14B keeps negative and below-minimum receipts in the existing carry-forward planner",async()=>{
    const w=await world(),s=await sale(w,P1,"100.00");
    const first=await close(w,P1);
    const r=await refund(w,s,P2);
    const preview=await w.api.refundPreview({expectedAccountId:w.admin,refundTransactionId:r});
    await seedLegacyAuthorReversal(w.admin,r,preview);
    const p=await w.api.settlementPeriodPage({expectedAccountId:w.admin,periodStart:P2,afterId:w.author-1});
    const row=p.rows.find(x=>x.userId===w.author)!;
    expect(row).toMatchObject({status:"ready",amountSatang:"-5000"});
    const closed=await w.api.settlementBulkClose({expectedAccountId:w.admin,periodStart:P2,items:[{userId:w.author,expectedDigest:row.expectedDigest!}],confirmed:true,acknowledgeProspective:true,acknowledgeUnattributed:true});
    expect(closed.rows[0].amountSatang).toBe("-5000");
    expect((await w.api.settlementPreview(input(w,P1))).closed).toEqual(first.settlement);
    expect((await caller(w.admin,"admin").authorPayout.preview({expectedAccountId:w.admin,userId:w.author})).amountSatang).toBe("0");
  });
  it("AUTHOR-14B holds a guarded target and refuses any batch or overview for a guarded admin",async()=>{
    const w=await world();await sale(w);
    const target=(await createTestUser()).id;
    const pageInput={expectedAccountId:w.admin,periodStart:P1,afterId:w.author-1};
    const p=await w.api.settlementPeriodPage(pageInput),row=p.rows.find(r=>r.userId===w.author)!;
    const request={expectedAccountId:w.admin,periodStart:P1,items:[{userId:w.author,expectedDigest:row.expectedDigest!}],confirmed:true as const,acknowledgeProspective:true as const,acknowledgeUnattributed:true as const};
    const [{id}]=await w.conn.insert(accountMergeCases).values({originAccountRecoveryRequestId:123456,sourceUserId:w.author,targetUserId:target,status:"pending",createdByAdminId:w.admin}).$returningId();
    try{
      const blocked=(await w.api.settlementPeriodPage(pageInput)).rows.find(r=>r.userId===w.author);
      expect(blocked).toMatchObject({status:"held",amountSatang:null,expectedDigest:null,blockers:["ACCOUNT_MERGE_GUARD"]});
      await expect(w.api.settlementBulkClose(request)).rejects.toThrow();
      expect(await w.conn.select().from(authorSettlements).where(eq(authorSettlements.authorUserId,w.author))).toEqual([]);
    }finally{await w.conn.delete(accountMergeCases).where(eq(accountMergeCases.id,id));}
    const [{id:adminGuard}]=await w.conn.insert(accountMergeCases).values({originAccountRecoveryRequestId:123457,sourceUserId:w.admin,targetUserId:target,status:"pending",createdByAdminId:w.admin}).$returningId();
    try{
      await expect(w.api.settlementPeriodPage(pageInput)).rejects.toThrow();
      await expect(w.api.settlementBulkClose(request)).rejects.toThrow();
      expect(await w.conn.select().from(authorSettlements).where(eq(authorSettlements.authorUserId,w.author))).toEqual([]);
    }finally{await w.conn.delete(accountMergeCases).where(eq(accountMergeCases.id,adminGuard));}
  });
});

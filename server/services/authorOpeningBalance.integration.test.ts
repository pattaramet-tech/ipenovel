import {beforeAll,describe,it,expect,vi} from "vitest";
import {eq} from "drizzle-orm";
import {appRouter} from "../routers";
import type {TrpcContext} from "../_core/context";
import {ensureVerifiedTestDb} from "../test-helpers/testDb";
import {createTestUser,createTestNovel,createTestEpisode} from "../test-helpers/fixtures";
import {users,novels,orders,orderItems,payments,purchases,episodePurchases,walletTransactions,authorEarningsLedger,authorPayoutReviews,authorPayoutEvents,authorPayoutClaims,authorSettlements} from "../../drizzle/schema";
const at=new Date("2026-01-01T00:00:00Z"),hash="a".repeat(64);
function caller(id:number|null,role:"admin"|"author"|"user"="admin"){
 return appRouter.createCaller({user:id===null?null:{id,role} as TrpcContext["user"],req:{protocol:"https",headers:{}} as TrpcContext["req"],res:{setHeader:vi.fn()} as unknown as TrpcContext["res"]});
}
async function world(){
 const conn=await ensureVerifiedTestDb();
 const admin=(await createTestUser({role:"admin"})).id,author=(await createTestUser({role:"author"})).id,other=(await createTestUser({role:"author"})).id,buyer=(await createTestUser()).id;
 const novel=(await createTestNovel()).id;
 // Deliberately different present owner: no reconstruction from current owner.
 await conn.update(novels).set({authorUserId:other}).where(eq(novels.id,novel));
 const episode=(await createTestEpisode(novel,{price:"999.00"})).id,episode2=(await createTestEpisode(novel,{price:"999.00"})).id;
 const [{id:order}]=await conn.insert(orders).values({userId:buyer,orderNumber:"AUTHOR12-"+buyer,subtotal:"200.00",discountAmount:"0.00",pointsDiscountAmount:"0.00",totalAmount:"200.00",status:"approved",paymentStatus:"approved",createdAt:at}).$returningId();
 const [{id:item}]=await conn.insert(orderItems).values({orderId:order,novelId:novel,episodeId:episode,unitPrice:"200.00",discountAmount:"0.00",finalPrice:"200.00",createdAt:at}).$returningId();
 const [{id:payment}]=await conn.insert(payments).values({orderId:order,status:"approved",ocrConfidence:0,approvalSource:"manual",approvedAt:at,createdAt:at}).$returningId();
 await conn.insert(purchases).values({orderId:order,userId:buyer,novelId:novel,episodeId:episode,grantedAt:at,createdAt:at});
 const [{id:debit}]=await conn.insert(walletTransactions).values({userId:buyer,type:"debit",amount:"100.00",balanceBefore:"200.00",balanceAfter:"100.00",referenceType:"episode_purchase",referenceId:episode2,createdAt:at}).$returningId();
 const [{id:chapter}]=await conn.insert(episodePurchases).values({userId:buyer,novelId:novel,episodeId:episode2,pricePaid:"100.00",walletTransactionId:debit,purchasedAt:at,createdAt:at}).$returningId();
 const manifest={cutoffAt:"2026-02-01T00:00:00+07:00",asOfAt:"2026-03-01T00:00:00+07:00",cutoverEvidenceSha256:hash,coverageEvidenceSha256:hash,priorPaymentReconciliationSha256:hash,sales:[{sourceType:"order_item" as const,sourceId:item,authorSatang:"10000",ownershipRateEvidenceSha256:hash,financialEvidenceSha256:hash},{sourceType:"wallet_chapter" as const,sourceId:chapter,authorSatang:"5000",ownershipRateEvidenceSha256:hash,financialEvidenceSha256:hash}],priorTransfers:[{reference:"historical-"+buyer,paidAt:"2026-02-10T00:00:00+07:00",amountSatang:"4000",evidenceSha256:hash}],unresolved:[]};
 const base={expectedAccountId:admin,userId:author,manifest},api=caller(admin).authorPayout;
 return {conn,admin,author,other,buyer,novel,episode,episode2,order,item,payment,debit,chapter,base,api};
}
describe("AUTHOR-12 read-only historical audit on isolated DB",()=>{
 beforeAll(async()=>{await ensureVerifiedTestDb()});
 it("uses persisted source amounts, no current attribution, preserves financial rows and permits signed draft only",async()=>{
  const w=await world();
  const snapshot=async()=>Promise.all([w.conn.select().from(authorEarningsLedger),w.conn.select().from(authorSettlements),w.conn.select().from(authorPayoutReviews),w.conn.select().from(authorPayoutEvents),w.conn.select().from(authorPayoutClaims),w.conn.select().from(walletTransactions).where(eq(walletTransactions.userId,w.buyer)),w.conn.select().from(orders).where(eq(orders.id,w.order))]);
  const before=await snapshot(),r=await w.api.openingBalancePreview(w.base);
  expect(r).toMatchObject({status:"DRAFT_RECONCILED",candidateOpeningBalanceSatang:"11000",persisted:false,payoutReady:false});
  expect(r.sourceChecks.map(s=>s.evidence?.grossSatang)).toEqual(["20000","10000"]);
  expect(await snapshot()).toEqual(before);
  expect((await w.api.preview({expectedAccountId:w.admin,userId:w.author})).amountSatang).toBe("0");
 });
 it("blocks a captured source even for another author, known refund and already-recorded payment reference",async()=>{
  const w=await world();
  await w.conn.insert(authorEarningsLedger).values({sourceType:"order_item",sourceId:w.item,orderId:w.order,paymentId:w.payment,novelId:w.novel,episodeId:w.episode,authorUserId:w.other,attribution:"author",shareBps:5000,grossSatang:"20000",couponSatang:"0",pointsSatang:"0",netSatang:"20000",authorSatang:"10000",websiteSatang:"10000",periodStart:"2026-01-01",recognizedAt:at,createdAt:at,methodology:"prospective-v1"});
  await w.conn.insert(walletTransactions).values({userId:w.buyer,type:"refund",amount:"100.00",balanceBefore:"100.00",balanceAfter:"200.00",referenceType:"episode_purchase",referenceId:w.episode2,createdAt:at});
  const [{id:reviewId}]=await w.conn.insert(authorPayoutReviews).values({authorUserId:w.other,actorAdminId:w.admin,amountSatang:"4000",bankRevision:1,settlementIds:"[]",digest:hash}).$returningId();
  await w.conn.insert(authorPayoutEvents).values({reviewId,stage:"terminal",kind:"recorded",actorAdminId:w.admin,externalReference:w.base.manifest.priorTransfers[0].reference.toUpperCase(),paidAt:at});
  const r=await w.api.openingBalancePreview(w.base);
  expect(r.status).toBe("BLOCKED");expect(r.candidateOpeningBalanceSatang).toBeNull();expect(r.sourceChecks[0].issues).toContain("PROSPECTIVE_LEDGER_OVERLAP");expect(r.sourceChecks[1].issues).toContain("REFUND_POLICY_REVIEW_REQUIRED");expect(r.paidChecks[0].issues).toContain("PROSPECTIVE_PAYOUT_REFERENCE_OVERLAP");
 });
 it("rejects anonymous, reader, author, wrong actor binding and role change",async()=>{
  const w=await world();
  await expect(caller(null).authorPayout.openingBalancePreview(w.base)).rejects.toMatchObject({code:"UNAUTHORIZED"});
  for(const [id,role] of [[w.author,"author"],[w.buyer,"user"]] as const)await expect(caller(id,role).authorPayout.openingBalancePreview({...w.base,expectedAccountId:id})).rejects.toMatchObject({code:"FORBIDDEN"});
  await expect(w.api.openingBalancePreview({...w.base,expectedAccountId:w.other})).rejects.toMatchObject({code:"FORBIDDEN"});
  await w.conn.update(users).set({role:"user"}).where(eq(users.id,w.admin));
  await expect(w.api.openingBalancePreview(w.base)).rejects.toMatchObject({code:"FORBIDDEN"});
 });
});

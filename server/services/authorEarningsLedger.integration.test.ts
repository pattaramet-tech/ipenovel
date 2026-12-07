import {beforeAll,describe,it,expect} from "vitest";
import {and,eq} from "drizzle-orm";
import {authorEarningsLedger,authorRevenueRateChanges,novels,episodes,orders,payments,purchases,users,walletAccounts,walletTransactions,episodePurchases} from "../../drizzle/schema";
import * as db from "../db";
import {appRouter} from "../routers";
import type {TrpcContext} from "../_core/context";
import {ensureVerifiedTestDb} from "../test-helpers/testDb";
import {createTestUser,createTestNovel,createTestEpisode,createTestOrder,createTestOrderItem,createTestPayment,createTestCoupon,uniqueTestTag} from "../test-helpers/fixtures";
import {approvePayment,createOrderFromCart} from "./orderService";
import {purchaseEpisodeWithWallet} from "./episodePurchaseService";
import {recordOrderEarnings,recordChapterEarnings} from "./authorEarningsLedger";
import {earningsPeriod} from "./authorEarningsDomain";
import {quotePackageUpgrade,executePackageUpgrade} from "./packageUpgradeService";
const caller=(id:number|null,role:"user"|"author"|"admin"="user")=>appRouter.createCaller({user:id===null?null:{id,role} as TrpcContext["user"],req:{protocol:"https",headers:{}} as TrpcContext["req"],res:{} as TrpcContext["res"]});
async function world(){
  const conn=await ensureVerifiedTestDb();
  const author=(await createTestUser({role:"author"})).id,buyer=(await createTestUser()).id,admin=(await createTestUser({role:"admin"})).id;
  const novel=(await createTestNovel()).id;
  await conn.update(novels).set({authorUserId:author}).where(eq(novels.id,novel));
  const episode=(await createTestEpisode(novel,{price:"100.00"})).id;
  return {conn,author,buyer,admin,novel,episode};
}
describe("prospective earnings ledger on actual transaction paths",()=>{
  beforeAll(async()=>{await ensureVerifiedTestDb();});
  it("manual approval snapshots gross, coupon, points and historical rate; replay and changed ownership do not rewrite",async()=>{
    const {conn,author,buyer,admin,novel,episode}=await world();
    await conn.insert(authorRevenueRateChanges).values({userId:author,actorAdminId:admin,effectiveDate:"2000-01-01",shareBps:6000});
    const [rate]=await conn.select().from(authorRevenueRateChanges).where(eq(authorRevenueRateChanges.userId,author));
    const coupon=await createTestCoupon({discountType:"flat",discountValue:"20.00"});
    await db.recordPointsTransaction({userId:buyer,type:"earn",amount:"10.00",balanceAfter:"10.00",referenceType:"test"});
    const order=await conn.transaction(tx=>createOrderFromCart(String(buyer),[{novelId:novel,episodeId:episode,price:"100.00"}],coupon.code,"10",undefined,tx));
    const payment=await db.getPaymentByOrderId(order.id);
    expect(payment).toBeTruthy();
    await approvePayment(payment!.id,String(admin));
    const [row]=await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id));
    expect(row).toMatchObject({sourceType:"order_item",authorUserId:author,attribution:"author",rateChangeId:rate.id,shareBps:6000,grossSatang:"10000",couponSatang:"2000",pointsSatang:"1000",netSatang:"7000",authorSatang:"6000",websiteSatang:"1000"});
    const other=(await createTestUser({role:"author"})).id;
    await conn.update(novels).set({authorUserId:other}).where(eq(novels.id,novel));
    await conn.insert(authorRevenueRateChanges).values({userId:author,actorAdminId:admin,effectiveDate:"2000-01-01",shareBps:9000});
    await approvePayment(payment!.id,String(admin));
    await conn.transaction(tx=>recordOrderEarnings(tx,order.id));
    expect(await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id))).toEqual([row]);
    const input={expectedAccountId:admin,userId:author,periodStart:row.periodStart};
    const api=caller(admin,"admin").authorRegistration;
    const result=await api.earningsLedger(input);
    expect(result).toMatchObject({coverage:"prospective_only",payoutReady:false,totals:{authorSatang:"6000"},rows:[row]});
    expect((await api.earningsLedger({...input,userId:other})).rows).toEqual([]);
    await expect(caller(null).authorRegistration.earningsLedger(input)).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(author,"author").authorRegistration.earningsLedger({...input,expectedAccountId:author})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(api.earningsLedger({...input,expectedAccountId:other})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(api.earningsLedger({...input,periodStart:"2026-12-02"})).rejects.toMatchObject({code:"BAD_REQUEST"});
    expect(await db.findAccountRecoveryUserOwnedData(author,0)).toContainEqual({table:"authorEarningsLedger",count:1});
    expect(await db.findAccountMergeTableInventory(author,other)).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorEarningsLedger",sourceCount:1})]));
    expect((await db.getAdminUserDeleteAssessment(author)).blockers).toEqual(expect.arrayContaining([expect.objectContaining({table:"authorEarningsLedger"})]));
    await conn.update(users).set({role:"user"}).where(eq(users.id,admin));
    await expect(api.earningsLedger(input)).rejects.toMatchObject({code:"FORBIDDEN"});
  });
  it("real direct wallet purchase is captured once; replay and rejected purchase do not create earnings",async()=>{
    const {conn,author,buyer,novel,episode}=await world();
    await db.getOrCreateWalletAccount(buyer);
    await conn.update(walletAccounts).set({balance:"200.00"}).where(eq(walletAccounts.userId,buyer));
    const result=await purchaseEpisodeWithWallet(buyer,episode);
    expect(result.success).toBe(true);
    const purchaseId=result.episodePurchaseId!;
    const [row]=await conn.select().from(authorEarningsLedger).where(and(eq(authorEarningsLedger.sourceType,"wallet_chapter"),eq(authorEarningsLedger.sourceId,purchaseId)));
    expect(row).toMatchObject({authorUserId:author,shareBps:5000,grossSatang:"10000",authorSatang:"5000",websiteSatang:"5000"});
    await conn.transaction(tx=>recordChapterEarnings(tx,purchaseId));
    expect((await purchaseEpisodeWithWallet(buyer,episode)).success).toBe(false);
    expect(await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.novelId,novel))).toEqual([row]);
  });
  it("wallet checkout recognizes order lines, not debit and purchase entitlements as extra sales",async()=>{
    const {conn,author,buyer,novel,episode}=await world();
    await db.getOrCreateWalletAccount(buyer);
    await conn.update(walletAccounts).set({balance:"200.00"}).where(eq(walletAccounts.userId,buyer));
    await conn.update(episodes).set({episodeNumber:"1 - 10",saleMode:"package"}).where(eq(episodes.id,episode));
    const api=caller(buyer);
    await api.cart.add({episodeId:episode});
    const result=await api.checkout.walletCheckout({});
    expect(result.success).toBe(true);
    const rows=await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.novelId,novel));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({sourceType:"order_item",authorUserId:author,grossSatang:"10000",authorSatang:"5000"});
    expect(rows[0].walletTransactionId).not.toBeNull();
  });
  it("unapproved and rolled-back sources cannot leave earnings; DB enforces immutable source identity",async()=>{
    const {conn,author,buyer,admin,novel,episode}=await world();
    const order=await createTestOrder(buyer);
    await createTestOrderItem({orderId:order.id,novelId:novel,episodeId:episode});
    const payment=await createTestPayment(order.id);
    await expect(conn.transaction(tx=>recordOrderEarnings(tx,order.id))).rejects.toThrow("EARNINGS_ORDER_NOT_APPROVED");
    await expect(conn.transaction(async tx=>{await approvePayment(payment.id,String(admin),undefined,tx);throw Error("TEST_ROLLBACK");})).rejects.toThrow("TEST_ROLLBACK");
    expect(await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id))).toEqual([]);
    const [status]=await conn.select().from(orders).where(eq(orders.id,order.id));
    expect(status.status).toBe("pending");
    await approvePayment(payment.id,String(admin));
    const [row]=await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id));
    expect(row.authorUserId).toBe(author);
    const {id,...duplicate}=row;
    await expect(conn.insert(authorEarningsLedger).values(duplicate)).rejects.toThrow();
  });
  it("real package upgrade recognizes only incremental amount after previously recognized chapter credit",async()=>{
    const {conn,author,buyer,novel,episode}=await world();
    await conn.update(episodes).set({episodeNumber:"1",price:"5.00"}).where(eq(episodes.id,episode));
    const pack=(await createTestEpisode(novel,{price:"30.00"})).id;
    await conn.update(episodes).set({episodeNumber:"1 - 10",saleMode:"package"}).where(eq(episodes.id,pack));
    await db.getOrCreateWalletAccount(buyer);
    await conn.update(walletAccounts).set({balance:"100.00"}).where(eq(walletAccounts.userId,buyer));
    const chapter=await purchaseEpisodeWithWallet(buyer,episode);
    expect(chapter.success).toBe(true);
    const old=process.env.PACKAGE_UPGRADE_ENABLED;
    process.env.PACKAGE_UPGRADE_ENABLED="true";
    try{
      const quote=await quotePackageUpgrade(buyer,pack);
      expect(quote.creditAmount).toBe("5.00");
      const result=await executePackageUpgrade(buyer,{upgradeId:quote.upgradeId,method:"wallet",idempotencyKey:uniqueTestTag("author06-upgrade"),expectedFinalTotal:quote.payableAmount});
      expect(result.orderStatus).toBe("approved");
      const rows=await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.novelId,novel));
      expect(rows).toHaveLength(2);
      expect(rows.every(r=>r.authorUserId===author)).toBe(true);
      expect(rows.find(r=>r.sourceType==="order_item")).toMatchObject({grossSatang:"2500",authorSatang:"1250"});
      expect(rows.reduce((n,r)=>n+Number(r.grossSatang),0)).toBe(3000);
    }finally{if(old===undefined)delete process.env.PACKAGE_UPGRADE_ENABLED;else process.env.PACKAGE_UPGRADE_ENABLED=old;}
  });
  it("cross-channel duplicate entitlement is held for review, not recognized twice",async()=>{
    const {conn,author,buyer,admin,novel,episode}=await world();
    const order=await createTestOrder(buyer);
    await createTestOrderItem({orderId:order.id,novelId:novel,episodeId:episode});
    const payment=await createTestPayment(order.id);
    await db.getOrCreateWalletAccount(buyer);
    await conn.update(walletAccounts).set({balance:"200.00"}).where(eq(walletAccounts.userId,buyer));
    expect((await purchaseEpisodeWithWallet(buyer,episode)).success).toBe(true);
    await approvePayment(payment.id,String(admin));
    const rows=await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.novelId,novel));
    expect(rows).toHaveLength(2);
    expect(rows.find(r=>r.sourceType==="order_item")).toMatchObject({attribution:"review",reviewReason:"DUPLICATE_ENTITLEMENT_SOURCE",authorSatang:"0"});
    expect(rows.find(r=>r.sourceType==="wallet_chapter")).toMatchObject({authorUserId:author,authorSatang:"5000"});
    const review=await caller(admin,"admin").authorRegistration.earningsReview({expectedAccountId:admin,periodStart:earningsPeriod(new Date())});
    expect(review.rows).toEqual(expect.arrayContaining([expect.objectContaining({orderId:order.id,reviewReason:"DUPLICATE_ENTITLEMENT_SOURCE"})]));
  });
  it("concurrent reciprocal author purchases and independent buyers reconcile once",async()=>{
    const a=await world(),b=await world();
    const conn=a.conn;
    for(const buyer of [a.author,b.author,a.buyer,b.buyer]){
      await db.getOrCreateWalletAccount(buyer);
      await conn.update(walletAccounts).set({balance:"300.00"}).where(eq(walletAccounts.userId,buyer));
    }
    const start=performance.now();
    const results=await Promise.all([
      purchaseEpisodeWithWallet(a.author,b.episode),
      purchaseEpisodeWithWallet(b.author,a.episode),
      purchaseEpisodeWithWallet(a.buyer,a.episode),
      purchaseEpisodeWithWallet(b.buyer,b.episode),
    ]);
    const elapsed=Math.round(performance.now()-start);
    console.log("AUTHOR06_CONCURRENT_MS="+elapsed);
    expect(results.map(r=>r.success)).toEqual([true,true,true,true]);
    for(const w of [a,b]){
      const rows=await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.novelId,w.novel));
      expect(rows).toHaveLength(2);
      expect(rows.every(r=>r.authorUserId===w.author&&r.authorSatang==="5000")).toBe(true);
    }
    for(const buyer of [a.author,b.author,a.buyer,b.buyer]){
      const [wallet]=await conn.select().from(walletAccounts).where(eq(walletAccounts.userId,buyer));
      expect(wallet.balance).toBe("200.00");
    }
  });
  it("missing owner is not assigned retroactively after later ownership change",async()=>{
    const {conn,author,buyer,admin,novel,episode}=await world();
    await conn.update(novels).set({authorUserId:null}).where(eq(novels.id,novel));
    const order=await createTestOrder(buyer);
    await createTestOrderItem({orderId:order.id,novelId:novel,episodeId:episode});
    const payment=await createTestPayment(order.id);
    await approvePayment(payment.id,String(admin));
    const [row]=await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id));
    expect(row).toMatchObject({authorUserId:null,attribution:"unattributed",authorSatang:"0"});
    await conn.update(novels).set({authorUserId:author}).where(eq(novels.id,novel));
    await conn.transaction(tx=>recordOrderEarnings(tx,order.id));
    expect(await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id))).toEqual([row]);
  });
});

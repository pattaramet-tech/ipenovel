import {beforeAll,describe,it,expect,vi} from "vitest";
import {and,eq} from "drizzle-orm";
import {authorEarningsLedger,authorSettlements,authorRevenueRateChanges,novels,episodes,users,walletAccounts,walletTransactions,episodePurchases} from "../../drizzle/schema";
import * as db from "../db";
import {appRouter} from "../routers";
import type {TrpcContext} from "../_core/context";
import {ensureVerifiedTestDb} from "../test-helpers/testDb";
import {seedLegacyAuthorReversal} from "../test-helpers/legacyAuthorReversalFixture";
import {createTestUser,createTestNovel,createTestEpisode,createTestCoupon} from "../test-helpers/fixtures";
import {purchaseEpisodeWithWallet} from "./episodePurchaseService";
import {earningsPeriod} from "./authorEarningsDomain";
import {nextAuthorRateDate} from "./authorRevenueRatePolicy";

const P1="2001-01-01",P2="2001-01-16";
const at=(period:string)=>new Date(period+"T12:00:00+07:00");
function caller(id:number|null,role:"user"|"author"|"admin"="author",setHeader=vi.fn()){
  return appRouter.createCaller({user:id===null?null:{id,role} as TrpcContext["user"],req:{protocol:"https",headers:{}} as TrpcContext["req"],res:{setHeader} as unknown as TrpcContext["res"]});
}
async function world(){
  const conn=await ensureVerifiedTestDb();
  const author=(await createTestUser({role:"author"})).id,other=(await createTestUser({role:"author"})).id,admin=(await createTestUser({role:"admin"})).id;
  const novel=(await createTestNovel()).id;
  await conn.update(novels).set({authorUserId:author}).where(eq(novels.id,novel));
  const buyer=(await createTestUser()).id;
  await db.getOrCreateWalletAccount(buyer);
  await conn.update(walletAccounts).set({balance:"500.00"}).where(eq(walletAccounts.userId,buyer));
  return {conn,author,other,admin,novel,buyer,api:caller(author).authorDashboard,adminApi:caller(admin,"admin").authorRegistration};
}
type World=Awaited<ReturnType<typeof world>>;
async function chapter(w:World,price="100.00",period=P1){
  const episode=(await createTestEpisode(w.novel,{price})).id;
  const result=await purchaseEpisodeWithWallet(w.buyer,episode);
  expect(result.success).toBe(true);
  const [row]=await w.conn.select().from(authorEarningsLedger).where(and(eq(authorEarningsLedger.sourceType,"wallet_chapter"),eq(authorEarningsLedger.sourceId,result.episodePurchaseId!)));
  await w.conn.update(authorEarningsLedger).set({periodStart:period,recognizedAt:at(period),createdAt:at(period)}).where(eq(authorEarningsLedger.id,row.id));
  await w.conn.update(walletTransactions).set({createdAt:at(period)}).where(eq(walletTransactions.id,row.walletTransactionId!));
  await w.conn.update(episodePurchases).set({purchasedAt:at(period)}).where(eq(episodePurchases.id,row.sourceId));
  return row;
}
const input=(w:World,periodStart=P1)=>({expectedAccountId:w.author,periodStart});
describe("AUTHOR-08 self-scoped dashboard on isolated DB",()=>{
  beforeAll(async()=>{await ensureVerifiedTestDb();});
  it("reconciles direct chapters, discounted orders, late refund and immutable settlement history",async()=>{
    const w=await world(),sale=await chapter(w);
    const ep=(await createTestEpisode(w.novel,{price:"60.00"})).id;
    await w.conn.update(episodes).set({saleMode:"package",episodeNumber:"1 - 10"}).where(eq(episodes.id,ep));
    const coupon=await createTestCoupon({discountType:"flat",discountValue:"10.00"});
    const buyer=caller(w.buyer,"user");
    await buyer.cart.add({episodeId:ep});
    const {order}=await buyer.checkout.walletCheckout({couponCode:coupon.code});
    await w.conn.update(authorEarningsLedger).set({periodStart:P1,recognizedAt:at(P1),createdAt:at(P1)}).where(eq(authorEarningsLedger.orderId,order.id));
    const q=await w.api.overview(input(w));
    expect(q.totals).toMatchObject({saleCount:2,grossSatang:"16000",couponSatang:"1000",netSatang:"15000",authorSatang:"8000",recognizedAuthorSatang:"8000"});
    expect(q.bySource).toEqual(expect.arrayContaining([expect.objectContaining({sourceType:"wallet_chapter",recognizedAuthorSatang:"5000"}),expect.objectContaining({sourceType:"order_item",recognizedAuthorSatang:"3000"})]));
    expect(q.payoutReady).toBe(false);
    const novel=await w.api.novels(input(w));
    expect(novel.rows).toHaveLength(1);
    expect(novel.rows[0]).toMatchObject({id:w.novel,recognizedAuthorSatang:"8000"});
    const detail=await w.api.novels({...input(w),novelId:w.novel});
    expect(detail.rows).toHaveLength(2);
    const p=await w.adminApi.settlementPreview({expectedAccountId:w.admin,userId:w.author,periodStart:P1});
    const closed=await w.adminApi.settlementClose({expectedAccountId:w.admin,userId:w.author,periodStart:P1,expectedDigest:p.preview!.digest,confirmed:true,acknowledgeProspective:true,acknowledgeUnattributed:true});
    expect(closed.settlement.settledAuthorSatang).toBe("8000");
    const [wallet]=await w.conn.select().from(walletAccounts).where(eq(walletAccounts.userId,w.buyer));
    const after=(Number(wallet.balance)+100).toFixed(2);
    const [{id}]=await w.conn.insert(walletTransactions).values({userId:w.buyer,type:"refund",amount:"100.00",balanceBefore:wallet.balance,balanceAfter:after,referenceType:"episode_purchase",referenceId:sale.episodeId,createdAt:at(P2)}).$returningId();
    await w.conn.update(walletAccounts).set({balance:after}).where(eq(walletAccounts.userId,w.buyer));
    const refund=await w.adminApi.refundPreview({expectedAccountId:w.admin,refundTransactionId:id});
    await seedLegacyAuthorReversal(w.admin,id,refund);
    expect((await w.adminApi.refundImport({expectedAccountId:w.admin,refundTransactionId:id,expectedDigest:refund.digest,confirmed:true})).replayed).toBe(true);
    const next=await w.api.overview(input(w,P2));
    expect(next.totals).toMatchObject({saleCount:0,reversalCount:1,refundSatang:"10000",reversedAuthorSatang:"5000",recognizedAuthorSatang:"-5000"});
    expect(next.closedTotalSatang).toBe("8000");
    expect((await w.api.overview(input(w))).closed?.settledAuthorSatang).toBe("8000");
    expect((await w.api.settlements({expectedAccountId:w.author})).rows).toEqual([expect.objectContaining({settledAuthorSatang:"8000",saleCount:2})]);
    expect((await w.api.novels(input(w,P2))).rows[0]).toMatchObject({id:w.novel,recognizedAuthorSatang:"-5000"});
    await w.conn.update(novels).set({authorUserId:w.other,title:"Private changed title"}).where(eq(novels.id,w.novel));
    expect((await w.api.novels(input(w))).rows[0]).toMatchObject({id:w.novel,title:null,recognizedAuthorSatang:"8000"});
    expect((await caller(w.other).authorDashboard.novels({expectedAccountId:w.other,periodStart:P1,novelId:w.novel})).rows).toEqual([]);
    expect(JSON.stringify(detail)).not.toContain("walletTransactionId");
    expect(JSON.stringify(detail)).not.toContain("paymentId");
    expect(JSON.stringify(detail)).not.toContain("buyerId");
  });
  it("rejects arbitrary account scope, stale author role, guests and invalid periods; returns masked bank only",async()=>{
    const w=await world();
    await chapter(w);
    const header=vi.fn();
    const scoped=caller(w.author,"author",header).authorDashboard;
    expect((await scoped.overview(input(w))).accountId).toBe(w.author);
    expect(header).toHaveBeenCalledWith("Cache-Control","private, no-store");
    await expect(caller(null).authorDashboard.overview(input(w))).rejects.toMatchObject({code:"UNAUTHORIZED"});
    await expect(caller(w.buyer,"user").authorDashboard.overview({expectedAccountId:w.buyer})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller(w.admin,"admin").authorDashboard.overview({expectedAccountId:w.admin})).rejects.toMatchObject({code:"FORBIDDEN"});
    for(const method of ["overview","novels","settlements"] as const){
      await expect(caller(w.other).authorDashboard[method]({expectedAccountId:w.author})).rejects.toMatchObject({code:"FORBIDDEN"});
      await expect(w.api[method]({expectedAccountId:w.author,userId:w.other} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
    }
    await expect(w.api.overview(input(w,"2001-01-02"))).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(w.api.overview(input(w,"2099-01-01"))).rejects.toMatchObject({code:"BAD_REQUEST"});
    const rate=await w.api.overview(input(w));
    expect(rate.rate.current.shareBps).toBe(5000);
    await w.conn.insert(authorRevenueRateChanges).values({userId:w.author,actorAdminId:w.admin,shareBps:6500,effectiveDate:nextAuthorRateDate(new Date())});
    expect((await w.api.overview(input(w))).rate.next.shareBps).toBe(6500);
    expect((await w.api.overview(input(w))).totals.authorSatang).toBe("5000");
    vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,19).toString("base64"));
    try{
      const own=caller(w.author).authorBankProfile;
      await own.save({expectedAccountId:w.author,expectedRevision:0,confirmed:true,bankName:"Test Bank",accountHolder:"Test Account",accountNumber:"0012345678"});
      const bank=await own.get({expectedAccountId:w.author});
      expect(bank).toMatchObject({configured:true,last4:"5678"});
      expect(bank).not.toHaveProperty("accountNumber");
      expect(bank).not.toHaveProperty("accountHolder");
      expect(await caller(w.other).authorBankProfile.get({expectedAccountId:w.other})).toMatchObject({configured:false});
    }finally{vi.unstubAllEnvs();}
    await w.conn.update(users).set({role:"user"}).where(eq(users.id,w.author));
    await expect(w.api.overview(input(w))).rejects.toMatchObject({code:"FORBIDDEN"});
  });
  it("aggregates 5000 synthetic lines exactly and pages all episode IDs",async()=>{
    const w=await world(),s=await chapter(w);
    const {id:unused,...template}=s;
    for(let offset=0;offset<5000;offset+=250){
      await w.conn.insert(authorEarningsLedger).values(Array.from({length:250},(_,i)=>({...template,sourceType:"order_item" as const,sourceId:1000000000+w.author*5000+offset+i,episodeId:1900000000+offset+i,walletTransactionId:null,orderId:null,paymentId:null,grossSatang:"100",netSatang:"100",authorSatang:"50",websiteSatang:"50",periodStart:P1,recognizedAt:at(P1),createdAt:at(P1)})));
    }
    const t=performance.now(),q=await w.api.overview(input(w)),overviewMs=Math.round(performance.now()-t);
    expect(q.totals).toMatchObject({saleCount:5001,recognizedAuthorSatang:"255000"});
    const a=performance.now(),list=await w.api.novels({...input(w),novelId:w.novel}),detailMs=Math.round(performance.now()-a);
    expect(list.rows).toHaveLength(20);
    expect(list.nextCursor).not.toBeNull();
    const page2=await w.api.novels({...input(w),novelId:w.novel,afterId:list.nextCursor!});
    expect(page2.rows).toHaveLength(20);
    expect(page2.rows[0].id).toBeGreaterThan(list.rows[19].id);
    expect((await w.api.novels(input(w))).rows[0].recognizedAuthorSatang).toBe("255000");
    console.log(JSON.stringify({AUTHOR08_SCALE:5001,overviewMs,detailMs}));
  });
});

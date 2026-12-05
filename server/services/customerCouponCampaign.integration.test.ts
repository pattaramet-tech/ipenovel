import {describe,it,expect,afterAll,beforeAll,vi} from "vitest";
import {sql,eq,inArray,and} from "drizzle-orm";
import {randomUUID} from "node:crypto";
import {coupons,couponUsages,users,orders,orderItems,payments,novels,episodes,accountMergeCases,carts,cartItems} from "../../drizzle/schema";
import {ensureVerifiedTestDb} from "../test-helpers/testDb";
import {createTestUser,createTestNovel,createTestEpisode} from "../test-helpers/fixtures";
import {previewCustomerCampaign,applyCustomerCampaign,readCampaignHistory,__setCampaignInsertFaultForTests} from "./customerCouponCampaign";
import type {CampaignInput} from "./customerCouponCampaignDomain";
import {validateAndApplyCoupon,createOrderFromCart,quoteCartPricing} from "./orderService";
import {resolveQrAmount} from "../payments/qrService";
import {getActiveCouponsForCart,recordCouponUsage,updateCoupon,deleteCoupon,assertAccountMergeClassifiedMutationAllowed} from "../db";
import {appRouter} from "../routers";
import type {TrpcContext} from "../_core/context";
import {getBangkokBusinessDate} from "../_core/timezone";
const today=getBangkokBusinessDate();
const tomorrow=getBangkokBusinessDate(new Date(Date.now()+86400000));
const now=new Date();
const month="2002-05";
const stamp=sql`FROM_UNIXTIME(${Date.parse("2002-05-10T05:00:00Z")/1000})`;
const tag="campaign-"+randomUUID().slice(0,12);
let database:Awaited<ReturnType<typeof ensureVerifiedTestDb>>,admin:number,a:number,b:number,c:number,novel:number,episode:number;
const allUsers:number[]=[],allOrders:number[]=[],allCoupons:number[]=[],mergeCases:number[]=[];
const insertId=(r:any)=>Number(r[0].insertId);
async function sale(uid:number,amount:string){
 const id=insertId(await database.insert(orders).values({orderNumber:tag+"-"+allOrders.length,userId:uid,subtotal:amount,totalAmount:amount,status:"approved",paymentStatus:"approved",createdAt:stamp}));allOrders.push(id);
 await database.insert(orderItems).values({orderId:id,novelId:novel,episodeId:episode,unitPrice:amount,finalPrice:amount});
 await database.insert(payments).values({orderId:id,status:"approved",approvalSource:"manual",approvedAt:stamp,ocrConfidence:0});
 return id;
}
function request(selected:number[],overrides:Partial<CampaignInput>={}):CampaignInput{return {month,name:tag,startDate:today,endDate:tomorrow,selected:selected.map(userId=>({userId,rule:{type:"percentage",value:"20",cap:"25",minimum:"50"}})),...overrides};}
const preview=(input:CampaignInput,actor=admin)=>previewCustomerCampaign(database,input,actor,now);
const apply=(input:CampaignInput,hash:string,actor=admin)=>applyCustomerCampaign(database,input,actor,hash,true,now);
function context(id:number,role:"user"|"admin"):TrpcContext{return {user:{id,role,openId:tag+"-"+id,name:"Fixture",email:null,loginMethod:"test",createdAt:now,updatedAt:now,lastSignedIn:now},req:{protocol:"https",headers:{}} as any,res:{} as any} as TrpcContext;}
describe.sequential("SALES-04 campaign on real isolated schema",()=>{
 beforeAll(async()=>{
   database=await ensureVerifiedTestDb();
   for(const role of ["admin","user","user","user"] as const)allUsers.push((await createTestUser({role})).id);
   [admin,a,b,c]=allUsers;
   novel=(await createTestNovel()).id;episode=(await createTestEpisode(novel)).id;
   await sale(a,"1000.00");await sale(b,"800.00");await sale(c,"600.00");
 });
 afterAll(async()=>{
   if(!database)return;
   if(mergeCases.length)await database.delete(accountMergeCases).where(inArray(accountMergeCases.id,mergeCases));
   const awards=await database.select({id:coupons.id}).from(coupons).where(and(eq(coupons.campaignMonth,month),inArray(coupons.ownerUserId,allUsers)));
   const couponIds=[...new Set([...awards.map(x=>x.id),...allCoupons])];
   if(couponIds.length){await database.delete(couponUsages).where(inArray(couponUsages.couponId,couponIds));await database.delete(coupons).where(inArray(coupons.id,couponIds));}
   if(allOrders.length){await database.delete(payments).where(inArray(payments.orderId,allOrders));await database.delete(orderItems).where(inArray(orderItems.orderId,allOrders));await database.delete(orders).where(inArray(orders.id,allOrders));}
   if(episode)await database.delete(episodes).where(eq(episodes.id,episode));if(novel)await database.delete(novels).where(eq(novels.id,novel));
   if(allUsers.length)await database.delete(users).where(inArray(users.id,allUsers));
 });
 it("physical migration is nullable and enforces a unique monthly owner key",async()=>{
   const r=await database.execute(sql`SELECT COLUMN_NAME AS name,IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='coupons' AND COLUMN_NAME IN ('startsAt','campaignMonth','campaignPlanHash','campaignReceipt','campaignCreatedByAdminId')`);
   expect((r[0] as any[]).length).toBe(5);expect((r[0] as any[]).every(x=>x.nullable==="YES")).toBe(true);
   const i=await database.execute(sql`SELECT NON_UNIQUE AS nonUnique,COLUMN_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='coupons' AND INDEX_NAME='coupons_campaign_month_owner_uq' ORDER BY SEQ_IN_INDEX`);
   expect(i[0]).toEqual([{nonUnique:0,name:"campaignMonth"},{nonUnique:0,name:"ownerUserId"}]);
 });
 it("stale financial ranking fails without a partial award, and role authorization fails",async()=>{
   const input=request([a,b]);const p=await preview(input);expect(p.canApply).toBe(true);expect(p.budget).toBe(5000);
   await sale(c,"700.00");
   await expect(apply(input,p.planHash)).rejects.toThrow("CAMPAIGN_PREVIEW_STALE");
   expect((await readCampaignHistory(database,month,now)).campaigns).toHaveLength(0);
   await expect(apply(input,(await preview(input,b)).planHash,b)).rejects.toThrow("CAMPAIGN_ADMIN_REQUIRED");
   const caller=appRouter.createCaller(context(a,"user"));
   await expect(caller.admin.analytics.couponCampaignPreview(input)).rejects.toThrow();
   await expect(caller.admin.analytics.couponCampaignHistory({month})).rejects.toThrow();
   await expect(caller.admin.analytics.couponCampaignApply({campaign:input,planHash:p.planHash,confirmed:true,financialReconciled:true})).rejects.toThrow();
 });
 it("rolls back every award if a fault happens after the first insert",async()=>{
   const input=request([a,b]);const plan=await preview(input);expect(plan.canApply).toBe(true);
   __setCampaignInsertFaultForTests(true);
   try{await expect(apply(input,plan.planHash)).rejects.toThrow("CAMPAIGN_TEST_INSERT_FAULT");}
   finally{__setCampaignInsertFaultForTests(false);}
   expect((await readCampaignHistory(database,month,now)).campaigns).toHaveLength(0);
   expect((await preview(input)).planHash).toBe(plan.planHash);
 });
 it("denies a recipient whose account becomes merge guarded after preview",async()=>{
   const input=request([a,b]);const p=await preview(input);expect(p.canApply).toBe(true);
   const id=insertId(await database.insert(accountMergeCases).values({originAccountRecoveryRequestId:123456,sourceUserId:a,targetUserId:c,status:"pending",createdByAdminId:admin}));
   mergeCases.push(id);
   try{
     const blocked=await preview(input);
     expect(blocked.canApply).toBe(false);
     await expect(apply(input,p.planHash)).rejects.toThrow();
     expect((await readCampaignHistory(database,month,now)).campaigns).toHaveLength(0);
   }finally{await database.delete(accountMergeCases).where(eq(accountMergeCases.id,id));}
 });
 it("concurrent identical applies return one issuance and one replay; same-month new plan is denied",async()=>{
   const input=request([a,b]);const p=await preview(input);expect(p.canApply).toBe(true);
   const results=await Promise.all([apply(input,p.planHash),apply(input,p.planHash)]);
   expect(results.map(x=>x.replayed).sort()).toEqual([false,true]);
   expect(results[0].couponIds).toEqual(results[1].couponIds);expect(results[0].count).toBe(2);
   const next=await preview(request([a],{name:"Different name"}));expect(next.canApply).toBe(false);
   expect(next.recipients.find(x=>x.userId===a)?.reason).toBe("ALREADY_ISSUED");
   await expect(apply(request([a],{name:"Different name"}),next.planHash)).rejects.toThrow("CAMPAIGN_NOT_ELIGIBLE");
   const [award]=await database.select().from(coupons).where(and(eq(coupons.campaignMonth,month),eq(coupons.ownerUserId,a)));
   expect(award).toMatchObject({scope:"user",maxUsageCount:1,discountValue:"20.00",maxDiscountAmount:"25.00",minPurchaseAmount:"50.00"});
   await expect(updateCoupon(award.id,{discountValue:"99.00"})).rejects.toThrow("immutable");
   await expect(deleteCoupon(award.id)).rejects.toThrow("cannot be deleted");
   await expect(database.insert(coupons).values({code:tag+"-dup",scope:"user",ownerUserId:a,discountType:"flat",discountValue:"1.00",campaignMonth:month})).rejects.toThrow();
 });
 it("existing checkout validation respects owner, minimum, cap and future start; ordinary coupons remain nullable",async()=>{
   const [award]=await database.select().from(coupons).where(and(eq(coupons.campaignMonth,month),eq(coupons.ownerUserId,a)));
   expect((await validateAndApplyCoupon(award.code,"300.00",undefined,a)).discountAmount).toBe("25.00");
   await expect(validateAndApplyCoupon(award.code,"49.00",undefined,a)).rejects.toThrow("Minimum");
   await expect(validateAndApplyCoupon(award.code,"300.00",undefined,c)).rejects.toThrow();
   expect((await getActiveCouponsForCart("300",a)).map(x=>x.id)).toContain(award.id);
   expect((await getActiveCouponsForCart("300",c)).map(x=>x.id)).not.toContain(award.id);
   const [legacy]=await database.insert(coupons).values({code:tag+"-legacy",discountType:"flat",discountValue:"10.00"});allCoupons.push(Number(legacy.insertId));
   expect((await validateAndApplyCoupon(tag+"-legacy","100.00",undefined,c)).discountAmount).toBe("10.00");
   const input=request([c],{startDate:tomorrow,endDate:tomorrow,selected:[{userId:c,rule:{type:"flat",value:"15.00",cap:"15.00",minimum:"0"}}]});const p=await preview(input);expect(p.budget).toBe(1500);const result=await apply(input,p.planHash);
   const [future]=await database.select().from(coupons).where(eq(coupons.id,result.couponIds[0]));
   expect(future).toMatchObject({discountType:"flat",discountValue:"15.00",maxDiscountAmount:null});
   await expect(validateAndApplyCoupon(future.code,"100.00",undefined,c)).rejects.toThrow("not started");
   await expect(recordCouponUsage(future.id,c,allOrders[0])).rejects.toThrow("validity period");
 });
 it("reserves a campaign award before a transfer QR and denies a second persisted order",async()=>{
   const [award]=await database.select().from(coupons).where(and(eq(coupons.campaignMonth,month),eq(coupons.ownerUserId,a)));
   const cartId=insertId(await database.insert(carts).values({userId:a}));
   const items=[{novelId:novel,episodeId:episode,price:"100.00"}];
   await database.insert(cartItems).values({cartId,...items[0]});
   const qr={kind:"cart" as const,couponCode:award.code};
   const create=(slip?:string)=>database.transaction(async tx=>{
     await assertAccountMergeClassifiedMutationAllowed(a,tx);
     return createOrderFromCart(String(a),items,award.code,undefined,slip,tx);
   });
   try{
     const quote=await quoteCartPricing(String(a),items,award.code);
     expect(quote).toMatchObject({requiresOrderBeforePayment:true,totalAmount:80});
     await expect(resolveQrAmount(a,qr)).rejects.toMatchObject({code:"BAD_REQUEST"});
     await expect(create("synthetic-slip-not-uploaded")).rejects.toThrow("ก่อนชำระเงิน");
     const results=await Promise.allSettled([create(),create()]);
     const successes=results.filter((r):r is PromiseFulfilledResult<any>=>r.status==="fulfilled");
     for(const r of successes)allOrders.push(r.value.id);
     expect(successes).toHaveLength(1);
     expect(results.filter(r=>r.status==="rejected")).toHaveLength(1);
     const order=successes[0].value;
     expect(order).toMatchObject({status:"pending",paymentStatus:"unpaid",totalAmount:"80.00"});
     expect(await resolveQrAmount(a,{kind:"order",orderId:order.id})).toBe(8000);
     await expect(resolveQrAmount(b,{kind:"order",orderId:order.id})).rejects.toMatchObject({code:"NOT_FOUND"});
     await expect(validateAndApplyCoupon(award.code,"100.00",undefined,a)).rejects.toThrow("คำสั่งซื้อเดิม");
     expect((await getActiveCouponsForCart("100",a)).map(x=>x.id)).not.toContain(award.id);
     const afterExpiry=new Date(+award.expiresAt!+86400000);
     const history=await readCampaignHistory(database,month,afterExpiry);
     const group=history.campaigns.find(g=>g.recipients.some(r=>r.couponId===award.id));
     expect(group).toMatchObject({reserved:1,remainingBudget:2500});
     expect(group?.recipients.find(r=>r.couponId===award.id)?.state).toBe("reserved");
     // Rejected orders can receive replacement slips and must retain the hold.
     await database.update(orders).set({status:"rejected",paymentStatus:"rejected"}).where(eq(orders.id,order.id));
     await expect(create()).rejects.toThrow("คำสั่งซื้อเดิม");
     // Only terminal cancellation makes the unused award available again.
     await database.update(orders).set({status:"cancelled"}).where(eq(orders.id,order.id));
     expect((await validateAndApplyCoupon(award.code,"100.00",undefined,a)).discountAmount).toBe("20.00");
   }finally{await database.delete(cartItems).where(eq(cartItems.cartId,cartId));await database.delete(carts).where(eq(carts.id,cartId));}
 });
 it("real coupon usage is consumed once and history uses the approved order's exact discount",async()=>{
   const [award]=await database.select().from(coupons).where(and(eq(coupons.campaignMonth,month),eq(coupons.ownerUserId,a)));
   const id=await sale(a,"100.00"),second=await sale(a,"100.00");
   // A TIMESTAMP(0) column rounds fractional input on MySQL and may
   // truncate on MariaDB. Reproduce the exact sub-second approval race.
   const logicalNow=new Date(Math.floor(Date.now()/1000)*1000+750);
   for(const oid of [id,second]){
     await database.update(orders).set({discountAmount:"20.00",totalAmount:"80.00",couponCodeSnapshot:award.code,createdAt:logicalNow}).where(eq(orders.id,oid));
     await database.update(payments).set({approvedAt:logicalNow}).where(eq(payments.orderId,oid));
   }
   const raw=await database.execute(sql`SELECT UNIX_TIMESTAMP(createdAt) AS epoch FROM orders WHERE id=${id}`);
   const orderEpoch=Number((raw[0] as any[])[0].epoch);
   const clock=vi.spyOn(Date,"now").mockReturnValue(logicalNow.getTime());
   let race:PromiseSettledResult<Awaited<ReturnType<typeof recordCouponUsage>>>[];
   try{
     // A genuinely future-dated order within the coupon window is still denied.
     await database.update(orders).set({createdAt:new Date(logicalNow.getTime()+60000)}).where(eq(orders.id,id));
     await expect(recordCouponUsage(award.id,a,id)).rejects.toThrow("order proof");
     await database.update(orders).set({createdAt:logicalNow}).where(eq(orders.id,id));
     race=await Promise.allSettled([recordCouponUsage(award.id,a,id),recordCouponUsage(award.id,a,second)]);
   }finally{clock.mockRestore();}
   expect(race.filter(x=>x.status==="fulfilled"),JSON.stringify({orderEpoch,logicalNow:logicalNow.getTime()/1000,results:race.map(x=>x.status==="rejected"?String(x.reason):x.value)})).toHaveLength(1);
   const usage=await database.select().from(couponUsages).where(eq(couponUsages.couponId,award.id));expect(usage).toHaveLength(1);
   const history=await readCampaignHistory(database,month,logicalNow);
   const group=history.campaigns.find(x=>x.recipients.some(r=>r.couponId===award.id));
   expect(group).toMatchObject({issued:2,used:1,unused:1,actualDiscount:2000,budget:5000,remainingBudget:2500});
 });
 it("rejects new expired checkout, accepts only an already priced in-window order at delayed approval",async()=>{
   const [award]=await database.select().from(coupons).where(and(eq(coupons.campaignMonth,month),eq(coupons.ownerUserId,b)));
   const start=new Date(Date.now()-3*86400000),end=new Date(Date.now()-86400000),within=new Date(Date.now()-2*86400000);
   await database.update(coupons).set({startsAt:start,expiresAt:end}).where(eq(coupons.id,award.id));
   await expect(validateAndApplyCoupon(award.code,"100.00",undefined,b)).rejects.toThrow("expired");
   expect((await getActiveCouponsForCart("100",b)).map(x=>x.id)).not.toContain(award.id);
   const id=await sale(b,"100.00");
   await database.update(orders).set({discountAmount:"20.00",totalAmount:"80.00",couponCodeSnapshot:award.code,createdAt:new Date()}).where(eq(orders.id,id));
   await expect(recordCouponUsage(award.id,b,id)).rejects.toThrow("order proof");
   await database.update(orders).set({createdAt:within,couponCodeSnapshot:"WRONG"}).where(eq(orders.id,id));
   await expect(recordCouponUsage(award.id,b,id)).rejects.toThrow("order proof");
   await database.update(orders).set({couponCodeSnapshot:award.code}).where(eq(orders.id,id));
   expect(await recordCouponUsage(award.id,b,id)).toEqual({recorded:true});
   expect(await recordCouponUsage(award.id,b,id)).toEqual({alreadyRecorded:true});
 });
});

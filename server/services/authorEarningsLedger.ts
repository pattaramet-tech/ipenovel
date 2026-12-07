import {and,asc,desc,eq,inArray,isNull,lt,sql} from "drizzle-orm";
import {TRPCError} from "@trpc/server";
import {authorEarningsLedger,episodePurchases,novels,orders,orderItems,payments,purchases,users,walletTransactions} from "../../drizzle/schema";
import * as db from "../db";
import {satang} from "./financialAnalyticsDomain";
import {allocateEarningsOrder,earningsPeriod,EARNINGS_METHODOLOGY,splitEarnings} from "./authorEarningsDomain";
import {resolveAuthorRevenueRate} from "./authorRevenueRates";

type Database=NonNullable<Awaited<ReturnType<typeof db.getDb>>>;
type Transaction=Parameters<Parameters<Database["transaction"]>[0]>[0];
type Entry=typeof authorEarningsLedger.$inferInsert;
type Owner={authorUserId:number|null;attribution:"author"|"platform"|"unattributed"|"review";reviewReason:string|null;rateChangeId:number|null;shareBps:number};

async function ownerSnapshots(tx:Transaction,novelIds:number[],at:Date):Promise<Map<number,Owner>>{
  const ids=Array.from(new Set(novelIds)).sort((a,b)=>a-b);
  const novelsAtSale=await tx.select({id:novels.id,owner:novels.authorUserId}).from(novels).where(inArray(novels.id,ids)).orderBy(asc(novels.id)).for("update");
  const ownerIds=Array.from(new Set(novelsAtSale.flatMap(n=>n.owner===null?[]:[n.owner]))).sort((a,b)=>a-b);
  const owners=new Map<number,Owner>();
  for(const userId of ownerIds){
    // Current row and classified-write guard protect financial attribution
    // against concurrent role change, merge, deletion and rate scheduling.
    const user=await db.lockUserRowForUpdate(userId,tx);
    if(user?.role==="author"){
      await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);
      const rate=await resolveAuthorRevenueRate(tx,userId,at,true);
      owners.set(userId,{authorUserId:userId,attribution:"author",reviewReason:null,rateChangeId:rate.changeId,shareBps:rate.shareBps});
    }else if(user?.role==="admin"){
      owners.set(userId,{authorUserId:null,attribution:"platform",reviewReason:null,rateChangeId:null,shareBps:0});
    }
  }
  const out=new Map<number,Owner>();
  for(const n of novelsAtSale){
    out.set(n.id,n.owner===null?{authorUserId:null,attribution:"unattributed",reviewReason:"NO_AUTHOR_AT_SALE",rateChangeId:null,shareBps:0}:owners.get(n.owner)??{authorUserId:null,attribution:"review",reviewReason:"OWNER_NOT_AUTHOR_OR_ADMIN",rateChangeId:null,shareBps:0});
  }
  return out;
}
const held=(reason:string):Owner=>({authorUserId:null,attribution:"review",reviewReason:reason,rateChangeId:null,shareBps:0});
function entry(owner:Owner,at:Date,gross:number,coupon:number,points:number,source:Pick<Entry,"sourceType"|"sourceId"|"orderId"|"paymentId"|"walletTransactionId"|"novelId"|"episodeId">):Entry{
  return {...source,...owner,...splitEarnings(gross,coupon,points,owner.shareBps),recognizedAt:at,periodStart:earningsPeriod(at),methodology:EARNINGS_METHODOLOGY};
}

/** Called only from a new, already-finalized order's existing transaction.
 * The order lock plus unique source key make a replay a no-op, even if
 * ownership, account role or rate changed. No reconstruction of old orders.
 */
export async function recordOrderEarnings(tx:Transaction,orderId:number){
  const [order]=await tx.select().from(orders).where(eq(orders.id,orderId)).for("update");
  if(!order||order.status!=="approved"||order.paymentStatus!=="approved"||order.userId===null)throw Error("EARNINGS_ORDER_NOT_APPROVED");
  const items=await tx.select().from(orderItems).where(eq(orderItems.orderId,orderId)).orderBy(asc(orderItems.id)).for("update");
  // The source row is already locked; avoid locking an absent ledger-key gap
  // before inserting. Concurrent sources otherwise deadlock on insert intent.
  // If a preexisting transaction snapshot misses a replay, the UNIQUE source
  // constraint still rolls the entire attempted write back (never double pay).
  const existing=await tx.select({sourceId:authorEarningsLedger.sourceId}).from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,orderId));
  if(existing.length){
    if(existing.length!==items.length||items.some(i=>!existing.some(e=>e.sourceId===i.id)))throw Error("EARNINGS_PARTIAL_ORDER");
    return;
  }
  const [payment]=await tx.select().from(payments).where(eq(payments.orderId,orderId)).for("update");
  if(!payment||payment.status!=="approved")throw Error("EARNINGS_PAYMENT_NOT_APPROVED");
  const at=payment.approvedAt??new Date();
  const allocation=allocateEarningsOrder(order,items);
  const wallet=await tx.select({id:walletTransactions.id,amount:walletTransactions.amount,userId:walletTransactions.userId,type:walletTransactions.type}).from(walletTransactions)
    .where(and(eq(walletTransactions.userId,order.userId),eq(walletTransactions.referenceType,"order"),eq(walletTransactions.referenceId,orderId),eq(walletTransactions.type,"debit"))).for("update");
  const amount=satang(order.totalAmount);
  const walletValid=payment.approvalSource==="wallet"?(amount===0?(wallet.length===0||(wallet.length===1&&satang(wallet[0].amount)===0)):(wallet.length===1&&satang(wallet[0].amount)===amount)):wallet.length===0;
  const verifiedSource=payment.approvedAt!==null&&["manual","auto","wallet"].includes(payment.approvalSource??"")&&walletValid;
  const owners=await ownerSnapshots(tx,items.map(i=>i.novelId),at);
  const grants=await tx.select({novelId:purchases.novelId,episodeId:purchases.episodeId}).from(purchases).where(and(eq(purchases.orderId,orderId),eq(purchases.userId,order.userId))).for("update");
  const direct=await tx.select({episodeId:episodePurchases.episodeId}).from(episodePurchases).where(and(eq(episodePurchases.userId,order.userId),inArray(episodePurchases.episodeId,items.map(i=>i.episodeId)))).for("update");
  const directEpisodes=new Set(direct.map(r=>r.episodeId));
  const records=allocation.map(({item,grossSatang,couponSatang,pointsSatang})=>{
    const owner=!verifiedSource?held("PAYMENT_EVIDENCE_UNVERIFIED"):!grants.some(g=>g.novelId===item.novelId&&g.episodeId===item.episodeId)?held("ENTITLEMENT_NOT_FROM_ORDER"):directEpisodes.has(item.episodeId)?held("DUPLICATE_ENTITLEMENT_SOURCE"):owners.get(item.novelId)??held("NOVEL_NOT_FOUND");
    return entry(owner,at,grossSatang,couponSatang,pointsSatang,{sourceType:"order_item",sourceId:item.id,orderId,paymentId:payment.id,walletTransactionId:wallet.length===1?wallet[0].id:null,novelId:item.novelId,episodeId:item.episodeId});
  });
  await tx.insert(authorEarningsLedger).values(records);
}

/** Direct wallet chapter only. Uses persisted purchase and debit, not a
 * caller-provided price, buyer or author. Never treats topup as a sale. */
export async function recordChapterEarnings(tx:Transaction,purchaseId:number){
  const [purchase]=await tx.select().from(episodePurchases).where(eq(episodePurchases.id,purchaseId)).for("update");
  if(!purchase)throw Error("EARNINGS_CHAPTER_MISSING");
  const existing=await tx.select({id:authorEarningsLedger.id}).from(authorEarningsLedger).where(and(eq(authorEarningsLedger.sourceType,"wallet_chapter"),eq(authorEarningsLedger.sourceId,purchaseId)));
  if(existing.length)return;
  const price=satang(purchase.pricePaid);
  if(price<=0)throw Error("EARNINGS_CHAPTER_AMOUNT");
  const [debit]=purchase.walletTransactionId===null?[]:await tx.select().from(walletTransactions).where(eq(walletTransactions.id,purchase.walletTransactionId)).for("update");
  const at=purchase.purchasedAt;
  const valid=debit&&debit.userId===purchase.userId&&debit.type==="debit"&&debit.referenceType==="episode_purchase"&&debit.referenceId===purchase.episodeId&&satang(debit.amount)===price;
  // The direct-debit producer creates a unique debit for each purchase.
  // If the same evidence has already been used, do not allocate again.
  const reused=debit?await tx.select({id:authorEarningsLedger.id}).from(authorEarningsLedger).where(and(eq(authorEarningsLedger.sourceType,"wallet_chapter"),eq(authorEarningsLedger.walletTransactionId,debit.id))):[];
  const priorOrder=await tx.select({id:purchases.id}).from(purchases).innerJoin(orders,eq(orders.id,purchases.orderId)).where(and(eq(purchases.userId,purchase.userId),eq(purchases.episodeId,purchase.episodeId),eq(orders.status,"approved"),eq(orders.paymentStatus,"approved"))).limit(1).for("update");
  const owners=await ownerSnapshots(tx,[purchase.novelId],at);
  const owner=!valid||reused.length?held("CHAPTER_DEBIT_UNVERIFIED"):priorOrder.length?held("DUPLICATE_ENTITLEMENT_SOURCE"):owners.get(purchase.novelId)??held("NOVEL_NOT_FOUND");
  await tx.insert(authorEarningsLedger).values(entry(owner,at,price,0,0,{sourceType:"wallet_chapter",sourceId:purchase.id,orderId:null,paymentId:null,walletTransactionId:debit?.id??null,novelId:purchase.novelId,episodeId:purchase.episodeId}));
}

/** Read-only, account-bound admin inspection, not a payout balance.
 * Historical ownership is taken from immutable rows, even after role change.
 */
export async function readAdminAuthorEarnings(actorAdminId:number,input:{userId:number;periodStart:string;beforeId?:number}){
  await db.assertDatabaseAvailable();
  const conn=await db.getDb();
  if(!conn)throw new TRPCError({code:"SERVICE_UNAVAILABLE"});
  return conn.transaction(async tx=>{
    const actor=await db.lockUserRowForUpdate(actorAdminId,tx);
    if(actor?.role!=="admin")throw new TRPCError({code:"FORBIDDEN"});
    await db.assertAccountMergeClassifiedMutationAllowed(actorAdminId,tx);
    const {userId,periodStart,beforeId}=input;
    const base=and(eq(authorEarningsLedger.authorUserId,userId),eq(authorEarningsLedger.periodStart,periodStart));
    const rows=await tx.select().from(authorEarningsLedger).where(and(base,beforeId===undefined?undefined:lt(authorEarningsLedger.id,beforeId))).orderBy(desc(authorEarningsLedger.id)).limit(51);
    const [totals]=await tx.select({count:sql<number>`COUNT(*)`,grossSatang:sql<string>`COALESCE(SUM(${authorEarningsLedger.grossSatang}),0)`,couponSatang:sql<string>`COALESCE(SUM(${authorEarningsLedger.couponSatang}),0)`,pointsSatang:sql<string>`COALESCE(SUM(${authorEarningsLedger.pointsSatang}),0)`,netSatang:sql<string>`COALESCE(SUM(${authorEarningsLedger.netSatang}),0)`,authorSatang:sql<string>`COALESCE(SUM(${authorEarningsLedger.authorSatang}),0)`,websiteSatang:sql<string>`COALESCE(SUM(${authorEarningsLedger.websiteSatang}),0)`}).from(authorEarningsLedger).where(base);
    return {methodology:EARNINGS_METHODOLOGY,periodStart,coverage:"prospective_only" as const,payoutReady:false as const,totals,rows:rows.slice(0,50),nextCursor:rows.length>50?rows[49].id:null};
  });
}

/** Explicitly expose held/unattributed evidence for reconciliation, not payout. */
export async function readAdminEarningsReview(actorAdminId:number,input:{periodStart:string;beforeId?:number}){
  await db.assertDatabaseAvailable();
  const conn=await db.getDb();
  if(!conn)throw new TRPCError({code:"SERVICE_UNAVAILABLE"});
  return conn.transaction(async tx=>{
    const actor=await db.lockUserRowForUpdate(actorAdminId,tx);
    if(actor?.role!=="admin")throw new TRPCError({code:"FORBIDDEN"});
    await db.assertAccountMergeClassifiedMutationAllowed(actorAdminId,tx);
    const base=and(isNull(authorEarningsLedger.authorUserId),eq(authorEarningsLedger.periodStart,input.periodStart),inArray(authorEarningsLedger.attribution,["review","unattributed"]));
    const rows=await tx.select().from(authorEarningsLedger).where(and(base,input.beforeId===undefined?undefined:lt(authorEarningsLedger.id,input.beforeId))).orderBy(desc(authorEarningsLedger.id)).limit(51);
    return {methodology:EARNINGS_METHODOLOGY,payoutReady:false as const,rows:rows.slice(0,50),nextCursor:rows.length>50?rows[49].id:null};
  });
}

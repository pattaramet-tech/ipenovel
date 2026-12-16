import {and,asc,desc,eq,inArray,isNull,lte,lt,gt,or,exists,sql} from "drizzle-orm";
import {TRPCError} from "@trpc/server";
import {authorEarningsLedger as ledger,authorEarningsReversals,authorSettlements,authorSettlementEntries,episodePurchases,orders,orderItems,payments,walletTransactions,pointsTransactions,authorPayoutClaims,authorAdjustmentLines,authorAdjustmentSettlementEntries,authorAdjustmentEvents,users} from "../../drizzle/schema";
import * as db from "../db";
import {satang} from "./financialAnalyticsDomain";
import {earningsPeriod,allocateEarningsOrder} from "./authorEarningsDomain";
import {assessRefundEvidence,MAX_REFUND_EVIDENCE,type RefundEvidence} from "./authorRefundEvidenceDomain";
import {canClosePeriod,digest,MAX_SETTLEMENT_ENTRIES,periodEnd,SETTLEMENT_COVERAGE,settlementTotals} from "./authorSettlementDomain";
import {adjustmentTotals,effectiveReceipt,unallocatedAdjustments,walletClaimMatch,pointClaimMatch} from "./authorAdjustmentSettlement";
import {payoutSchedule} from "./authorPayoutPolicy";
import {SETTLEMENT_PAGE_SIZE,SETTLEMENT_BULK_LIMIT} from "../../shared/authorPayoutPeriods";
import {retryEarningsDeadlock} from "./earningsDeadlockRetry";

type Database=NonNullable<Awaited<ReturnType<typeof db.getDb>>>;
type Transaction=Parameters<Parameters<Database["transaction"]>[0]>[0];
function conflict(message:string):never{throw new TRPCError({code:"CONFLICT",message});}
async function database(){
  await db.assertDatabaseAvailable();
  const conn=await db.getDb();
  if(!conn)throw new TRPCError({code:"SERVICE_UNAVAILABLE"});
  return conn;
}
// Same actor/target lock ordering as rate management. Every earnings
// producer takes the attributed author's users row before appending.
async function authorize(tx:Transaction,actorAdminId:number,userIds:number[]){
  await db.lockAdminRoleRows(tx);
  const locked=new Map<number,Awaited<ReturnType<typeof db.lockUserRowForUpdate>>>();
  for(const userId of Array.from(new Set([actorAdminId,...userIds])).sort((a,b)=>a-b)){
    locked.set(userId,await db.lockUserRowForUpdate(userId,tx));
  }
  if(locked.get(actorAdminId)?.role!=="admin")throw new TRPCError({code:"FORBIDDEN"});
  for(const userId of Array.from(locked.keys())){
    if(!locked.get(userId))throw new TRPCError({code:"NOT_FOUND"});
    await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);
  }
}
function validPeriod(start:string){try{return periodEnd(start);}catch{throw new TRPCError({code:"BAD_REQUEST",message:"INVALID_PERIOD"});}}
// Bind an epoch, not a raw JS Date (mysql2 raw SQL can encode local
// wall-clock time while Drizzle timestamp columns encode UTC).
const cutoffSeconds=(end:string)=>new Date(end+"T00:00:00+07:00").getTime()/1000;
async function previewInTx(tx:Transaction,userId:number,periodStart:string,now:Date){
  const end=validPeriod(periodStart);
  const [closed]=await tx.select().from(authorSettlements).where(and(eq(authorSettlements.authorUserId,userId),eq(authorSettlements.periodStart,periodStart))).limit(1);
  if(closed)return {closed,preview:null,sales:[],reversals:[],adjustments:[]};
  const [last]=await tx.select({periodStart:authorSettlements.periodStart}).from(authorSettlements).where(eq(authorSettlements.authorUserId,userId)).orderBy(desc(authorSettlements.periodStart)).limit(1);
  const [first]=await tx.select({createdAt:ledger.createdAt}).from(ledger).where(eq(ledger.authorUserId,userId)).orderBy(asc(ledger.createdAt),asc(ledger.id)).limit(1);
  // Select only unallocated entries; late commits or imported reversals
  // retain original recognition period but are included in the next close.
  const sales=(await tx.select({sale:ledger}).from(ledger).leftJoin(authorSettlementEntries,eq(authorSettlementEntries.ledgerId,ledger.id)).where(and(eq(ledger.authorUserId,userId),eq(ledger.attribution,"author"),lte(ledger.periodStart,periodStart),isNull(authorSettlementEntries.id))).orderBy(asc(ledger.id)).limit(MAX_SETTLEMENT_ENTRIES+1)).map(r=>r.sale);
  const reversals=(await tx.select({rev:authorEarningsReversals}).from(authorEarningsReversals).innerJoin(ledger,eq(ledger.id,authorEarningsReversals.ledgerId)).leftJoin(authorSettlementEntries,eq(authorSettlementEntries.reversalLedgerId,authorEarningsReversals.ledgerId)).where(and(eq(ledger.authorUserId,userId),eq(ledger.attribution,"author"),lte(authorEarningsReversals.periodStart,periodStart),isNull(authorSettlementEntries.id))).orderBy(asc(authorEarningsReversals.ledgerId)).limit(MAX_SETTLEMENT_ENTRIES+1)).map(r=>r.rev);
  const adjustments=await unallocatedAdjustments(tx,userId,periodStart,MAX_SETTLEMENT_ENTRIES+1);
  if(sales.length+reversals.length+adjustments.length>MAX_SETTLEMENT_ENTRIES)conflict("SETTLEMENT_BATCH_LIMIT");
  // Inspect ALL of the author's historical sales, including already settled.
  // Unknown, partial or duplicate wallet refunds remain blockers.
  // Equivalent disjoint reference branches, as in the payout planner.
  // Start with refund movements instead of joining every debit against every sale.
  const [refunds]=((await tx.execute(sql`
    SELECT COUNT(DISTINCT refundId) AS count FROM (
      SELECT r.id AS refundId FROM walletTransactions r
      STRAIGHT_JOIN authorEarningsLedger l ON l.sourceType='order_item' AND l.orderId=r.referenceId
      LEFT JOIN orders o ON o.id=l.orderId
      LEFT JOIN walletTransactions d ON d.id=l.walletTransactionId
      LEFT JOIN authorEarningsReversals rev ON rev.ledgerId=l.id AND rev.refundTransactionId=r.id
      WHERE r.type='refund' AND r.referenceType='order' AND r.userId=COALESCE(d.userId,o.userId)
        AND l.authorUserId=${userId} AND l.periodStart<=${periodStart} AND r.createdAt<FROM_UNIXTIME(${cutoffSeconds(end)}) AND rev.ledgerId IS NULL AND ${walletClaimMatch}
      UNION ALL
      SELECT r.id AS refundId FROM walletTransactions r
      STRAIGHT_JOIN authorEarningsLedger l ON l.sourceType='wallet_chapter' AND l.episodeId=r.referenceId
      LEFT JOIN episodePurchases ep ON ep.id=l.sourceId
      LEFT JOIN walletTransactions d ON d.id=l.walletTransactionId
      LEFT JOIN authorEarningsReversals rev ON rev.ledgerId=l.id AND rev.refundTransactionId=r.id
      WHERE r.type='refund' AND r.referenceType='episode_purchase' AND r.userId=COALESCE(d.userId,ep.userId)
        AND l.authorUserId=${userId} AND l.periodStart<=${periodStart} AND r.createdAt<FROM_UNIXTIME(${cutoffSeconds(end)}) AND rev.ledgerId IS NULL AND ${walletClaimMatch}
    ) AS matches
  `))[0] as unknown as {count:number|string}[]);
  const [pointRefunds]=((await tx.execute(sql`
    SELECT COUNT(DISTINCT p.id) AS count FROM authorEarningsLedger l
    JOIN orders o ON o.id=l.orderId
    JOIN pointsTransactions p ON p.userId=o.userId AND p.referenceType='order' AND p.referenceId=o.id AND (p.type='refund' OR (p.type='adjust' AND p.amount<0))
    WHERE l.authorUserId=${userId} AND l.periodStart<=${periodStart} AND p.createdAt<FROM_UNIXTIME(${cutoffSeconds(end)}) AND ${pointClaimMatch}
  `))[0] as unknown as {count:number|string}[]);
  const [unresolved]=await tx.select({count:sql<number>`COUNT(*)`}).from(ledger).where(and(inArray(ledger.attribution,["review","unattributed"]),lte(ledger.periodStart,periodStart)));
  const totals=settlementTotals(periodStart,sales,reversals);
  const blockers:string[]=[];
  if(!canClosePeriod(periodStart,now))blockers.push("PERIOD_OPEN");
  if(last&&periodStart<=last.periodStart)blockers.push("PERIOD_OUT_OF_SEQUENCE");
  if(!first||!sales.length&&!reversals.length&&!adjustments.length)blockers.push("NO_UNALLOCATED_EVIDENCE");
  if(Number(refunds?.count??0)>0)blockers.push("UNRECONCILED_WALLET_REFUND");
  if(Number(pointRefunds?.count??0)>0)blockers.push("UNRECONCILED_POINTS_REFUND");
  const data={authorUserId:userId,periodStart,periodEnd:end,coverage:SETTLEMENT_COVERAGE,firstCapturedAt:first?.createdAt??null,...totals,unresolvedAttributionCount:Number(unresolved?.count??0),unreconciledWalletRefundCount:Number(refunds?.count??0),unreconciledPointsRefundCount:Number(pointRefunds?.count??0),previousPeriod:last?.periodStart??null};
  const supplement=adjustmentTotals(adjustments.map(a=>a.line));
  const details={...supplement,effectiveSettledAuthorSatang:String(BigInt(data.settledAuthorSatang)-BigInt(supplement.adjustmentAuthorSatang))};
  return {closed:null,preview:{...data,...details,blockers,digest:digest(adjustments.length?{data,sales,reversals,adjustments}:{data,sales,reversals}),payoutReady:false as const},sales,reversals,adjustments};
}
export async function previewAuthorSettlement(actorAdminId:number,userId:number,periodStart:string){
  const conn=await database();
  return conn.transaction(async tx=>{
    await authorize(tx,actorAdminId,[userId]);
    const p=await previewInTx(tx,userId,periodStart,new Date());
    return {closed:p.closed,closedAdjustment:p.closed?await effectiveReceipt(tx,p.closed):null,preview:p.preview,payoutReady:false as const};
  });
}
type CloseConfirmation={confirmed:true;acknowledgeProspective:true;acknowledgeUnattributed:true};
type PreparedSettlement=Awaited<ReturnType<typeof previewInTx>>;
function assertConfirmation(input:CloseConfirmation){
  if(input.confirmed!==true||input.acknowledgeProspective!==true||input.acknowledgeUnattributed!==true)throw new TRPCError({code:"BAD_REQUEST"});
}
function validateClose(p:PreparedSettlement,expectedDigest:string){
  if(p.closed){
    if(p.closed.digest!==expectedDigest)conflict("PERIOD_ALREADY_CLOSED");
    return;
  }
  const v=p.preview!;
  if(v.blockers.length)conflict(v.blockers[0]);
  if(v.digest!==expectedDigest)conflict("SETTLEMENT_PREVIEW_CHANGED");
  if(!v.firstCapturedAt)conflict("NO_UNALLOCATED_EVIDENCE");
}
async function persistClose(tx:Transaction,actorAdminId:number,p:PreparedSettlement,expectedDigest:string){
  validateClose(p,expectedDigest);
    if(p.closed){
      return {settlement:p.closed,adjustment:await effectiveReceipt(tx,p.closed),replayed:true,payoutReady:false as const};
    }
    const v=p.preview!;
    if(!v.firstCapturedAt)conflict("NO_UNALLOCATED_EVIDENCE");
    const {blockers,payoutReady,previousPeriod,unreconciledWalletRefundCount,unreconciledPointsRefundCount,adjustmentCount,adjustmentCashSatang,adjustmentAuthorSatang,adjustmentWebsiteSatang,adjustmentPointReturnHundredths,adjustmentPointClawbackHundredths,effectiveSettledAuthorSatang,...receipt}=v;
    const [{id}]=await tx.insert(authorSettlements).values({...receipt,firstCapturedAt:v.firstCapturedAt,actorAdminId}).$returningId();
    const entries=[...p.sales.map(s=>({settlementId:id,ledgerId:s.id,reversalLedgerId:null})),...p.reversals.map(r=>({settlementId:id,ledgerId:null,reversalLedgerId:r.ledgerId}))];
    for(let i=0;i<entries.length;i+=250)await tx.insert(authorSettlementEntries).values(entries.slice(i,i+250));
    for(let i=0;i<p.adjustments.length;i+=250)await tx.insert(authorAdjustmentSettlementEntries).values(p.adjustments.slice(i,i+250).map(a=>({lineId:a.line.id,settlementId:id})));
    const [saved]=await tx.select().from(authorSettlements).where(eq(authorSettlements.id,id));
    return {settlement:saved,adjustment:await effectiveReceipt(tx,saved),replayed:false,payoutReady:false as const};
}
export async function closeAuthorSettlement(actorAdminId:number,input:CloseConfirmation&{userId:number;periodStart:string;expectedDigest:string}){
  assertConfirmation(input);
  const conn=await database();
  return retryEarningsDeadlock(()=>conn.transaction(async tx=>{
    await authorize(tx,actorAdminId,[input.userId]);
    const p=await previewInTx(tx,input.userId,input.periodStart,new Date());
    return persistClose(tx,actorAdminId,p,input.expectedDigest);
  }));
}
// All-or-nothing batch: same canonical receipt writer, sorted account locks,
// fresh previews under those locks, and a combined entry budget before writes.
export async function closeAuthorSettlementBulk(actorAdminId:number,input:CloseConfirmation&{periodStart:string;items:{userId:number;expectedDigest:string}[]}){
  assertConfirmation(input);
  validPeriod(input.periodStart);
  const items=[...input.items].sort((a,b)=>a.userId-b.userId);
  if(!items.length||items.length>SETTLEMENT_BULK_LIMIT||new Set(items.map(i=>i.userId)).size!==items.length||items.some(i=>!Number.isSafeInteger(i.userId)||i.userId<1||i.userId>2147483647||!/^[a-f0-9]{64}$/.test(i.expectedDigest)))throw new TRPCError({code:"BAD_REQUEST",message:"INVALID_SETTLEMENT_BATCH"});
  const conn=await database();
  return retryEarningsDeadlock(()=>conn.transaction(async tx=>{
    await authorize(tx,actorAdminId,items.map(i=>i.userId));
    const now=new Date(),prepared:{item:typeof items[number];p:PreparedSettlement}[]=[];
    let entryCount=0;
    for(const item of items){
      const p=await previewInTx(tx,item.userId,input.periodStart,now);
      validateClose(p,item.expectedDigest);
      entryCount+=p.sales.length+p.reversals.length+p.adjustments.length;
      if(entryCount>MAX_SETTLEMENT_ENTRIES)conflict("SETTLEMENT_BULK_ENTRY_LIMIT");
      prepared.push({item,p});
    }
    const rows=[];
    for(const {item,p} of prepared){
      const result=await persistClose(tx,actorAdminId,p,item.expectedDigest);
      rows.push({userId:item.userId,settlementId:result.settlement.id,replayed:result.replayed,amountSatang:result.adjustment.effectiveSettledAuthorSatang});
    }
    return {periodStart:input.periodStart,rows,payoutReady:false as const};
  }));
}
export async function authorSettlementPeriodPage(actorAdminId:number,input:{periodStart?:string;afterId?:number}){
  const now=new Date(),currentPeriod=earningsPeriod(now);
  const previousPeriod=earningsPeriod(new Date(new Date(currentPeriod+"T00:00:00+07:00").getTime()-1));
  const periodStart=input.periodStart??previousPeriod,end=validPeriod(periodStart);
  const conn=await database();
  // Do not hide historic receipts or former authors simply because their role changed.
  const candidates=await conn.transaction(async tx=>{
    await authorize(tx,actorAdminId,[]);
    return tx.select({userId:users.id,name:users.name,penName:users.authorName}).from(users)
      .where(and(input.afterId===undefined?undefined:gt(users.id,input.afterId),or(eq(users.role,"author"),
        exists(tx.select({id:ledger.id}).from(ledger).where(and(eq(ledger.authorUserId,users.id),eq(ledger.attribution,"author")))),
        exists(tx.select({id:authorSettlements.id}).from(authorSettlements).where(eq(authorSettlements.authorUserId,users.id))))))
      .orderBy(asc(users.id)).limit(SETTLEMENT_PAGE_SIZE+1);
  });
  const visible=candidates.slice(0,SETTLEMENT_PAGE_SIZE);
  const rows=[];
  // Each author uses the canonical preview authorization and transaction.
  // This is a paged inspection, NOT a cross-author accounting snapshot.
  // Bulk confirmation must revalidate all selected digests atomically.
  for(const author of visible){
    try{
      const p=await retryEarningsDeadlock(()=>previewAuthorSettlement(actorAdminId,author.userId,periodStart));
      const v=p.closedAdjustment??p.preview;
      rows.push({...author,settlementId:p.closed?.id??null,
        status:p.closed?"closed" as const:p.preview!.blockers.length?"held" as const:"ready" as const,
        grossSatang:v?.grossSatang??null,couponSatang:v?.couponSatang??null,pointsSatang:v?.pointsSatang??null,netSatang:v?.netSatang??null,amountSatang:v?.effectiveSettledAuthorSatang??null,
        saleCount:v?.saleCount??null,reversalCount:v?.reversalCount??null,adjustmentCount:v?.adjustmentCount??null,
        unresolvedAttributionCount:v?.unresolvedAttributionCount??null,
        blockers:p.preview?.blockers??[],expectedDigest:p.closed?null:p.preview?.digest??null});
    }catch(e){
      const targetGuard=author.userId!==actorAdminId&&((e instanceof db.AccountMergeWriteGuardError&&e.sourceUserId===author.userId)||(e instanceof db.AccountMergeCompensationDonorGuardError&&e.donorUserId===author.userId));
      const known=targetGuard?"ACCOUNT_MERGE_GUARD":
        e instanceof TRPCError&&e.code==="CONFLICT"&&e.message==="SETTLEMENT_BATCH_LIMIT"?e.message:null;
      if(!known)throw e;
      // Never turn an unknown/limited amount into zero.
      rows.push({...author,settlementId:null,status:"held" as const,grossSatang:null,couponSatang:null,pointsSatang:null,netSatang:null,amountSatang:null,saleCount:null,reversalCount:null,adjustmentCount:null,unresolvedAttributionCount:null,blockers:[known],expectedDigest:null});
    }
  }
  return {periodStart,periodEnd:end,currentPeriod,previousPeriod,canClose:canClosePeriod(periodStart,now),schedule:payoutSchedule(now),rows,nextCursor:candidates.length>SETTLEMENT_PAGE_SIZE?visible[visible.length-1].userId:null,payoutReady:false as const};
}
export async function listAuthorSettlements(actorAdminId:number,userId:number,beforeId?:number){
  const conn=await database();
  return conn.transaction(async tx=>{
    await authorize(tx,actorAdminId,[userId]);
    const rows=await tx.select().from(authorSettlements).where(and(eq(authorSettlements.authorUserId,userId),beforeId===undefined?undefined:lt(authorSettlements.id,beforeId))).orderBy(desc(authorSettlements.id)).limit(51);
    return {rows:await Promise.all(rows.slice(0,50).map(r=>effectiveReceipt(tx,r))),nextCursor:rows.length>50?rows[49].id:null,payoutReady:false as const};
  });
}

// Only existing wallet movements are evidence; this never sends money or
// revokes access. Full undiscounted sale reversals only, until refund
// allocation/coupon/points policy is explicitly decided.
async function refundPlan(conn:Database|Transaction,refundTransactionId:number){
  const [r]=await conn.select().from(walletTransactions).where(eq(walletTransactions.id,refundTransactionId));
  if(!r||r.type!=="refund"||r.referenceId===null||!(r.referenceType==="order"||r.referenceType==="episode_purchase")||r.createdAt>new Date())conflict("REFUND_EVIDENCE_UNVERIFIED");
  const amount=satang(r.amount);
  if(amount<=0||satang(r.balanceAfter)-satang(r.balanceBefore)!==amount)conflict("REFUND_AMOUNT_UNVERIFIED");
  const refs=and(eq(walletTransactions.userId,r.userId),eq(walletTransactions.referenceType,r.referenceType),eq(walletTransactions.referenceId,r.referenceId));
  const moves=await conn.select().from(walletTransactions).where(and(refs,inArray(walletTransactions.type,["debit","refund"]))).limit(3);
  const debits=moves.filter(w=>w.type==="debit"),refunds=moves.filter(w=>w.type==="refund");
  if(debits.length!==1||refunds.length!==1||moves.length!==2||refunds[0].id!==r.id)conflict("REFUND_SOURCE_AMBIGUOUS");
  const d=debits[0];
  if(d.createdAt>r.createdAt||satang(d.amount)!==amount||satang(d.balanceBefore)-satang(d.balanceAfter)!==amount)conflict("PARTIAL_OR_UNVERIFIED_REFUND");
  const rows=await conn.select().from(ledger).where(eq(ledger.walletTransactionId,d.id)).orderBy(asc(ledger.id)).limit(MAX_SETTLEMENT_ENTRIES+1);
  if(!rows.length||rows.length>MAX_SETTLEMENT_ENTRIES)conflict("REFUND_OUTSIDE_CAPTURED_LEDGER");
  if((await conn.select({id:authorAdjustmentLines.id}).from(authorAdjustmentLines).where(inArray(authorAdjustmentLines.ledgerId,rows.map(l=>l.id))).limit(1)).length)conflict("ADJUSTMENT_ALREADY_RECORDED");
  if(rows.some(s=>s.recognizedAt>r.createdAt||BigInt(s.couponSatang)!==BigInt(0)||BigInt(s.pointsSatang)!==BigInt(0)||BigInt(s.netSatang)<=BigInt(0)||!["author","platform"].includes(s.attribution)))conflict("REFUND_POLICY_REVIEW_REQUIRED");
  if(r.referenceType==="order"){
    if(rows.some(s=>s.sourceType!=="order_item"||s.orderId!==r.referenceId))conflict("REFUND_SOURCE_MISMATCH");
    const [o]=await conn.select().from(orders).where(eq(orders.id,r.referenceId));
    const [p]=await conn.select().from(payments).where(eq(payments.orderId,r.referenceId));
    const pointRefunds=await conn.select({id:pointsTransactions.id}).from(pointsTransactions).where(and(eq(pointsTransactions.userId,r.userId),eq(pointsTransactions.referenceType,"order"),eq(pointsTransactions.referenceId,r.referenceId),eq(pointsTransactions.type,"refund"))).limit(1);
    if(pointRefunds.length)conflict("REFUND_POLICY_REVIEW_REQUIRED");
    const items=await conn.select({id:orderItems.id}).from(orderItems).where(eq(orderItems.orderId,r.referenceId)).limit(MAX_SETTLEMENT_ENTRIES+1);
    if(!o||o.userId!==r.userId||satang(o.totalAmount)!==amount||!p||p.approvalSource!=="wallet"||p.status!=="approved"||rows.some(s=>s.paymentId!==p.id)||items.length!==rows.length||items.some(i=>!rows.some(s=>s.sourceId===i.id)))conflict("REFUND_SOURCE_MISMATCH");
  }else{
    if(rows.length!==1||rows[0].sourceType!=="wallet_chapter"||rows[0].episodeId!==r.referenceId)conflict("REFUND_SOURCE_AMBIGUOUS");
    const [p]=await conn.select().from(episodePurchases).where(eq(episodePurchases.id,rows[0].sourceId));
    if(!p||p.userId!==r.userId||p.episodeId!==r.referenceId||p.walletTransactionId!==d.id||satang(p.pricePaid)!==amount)conflict("REFUND_SOURCE_MISMATCH");
  }
  if(rows.reduce((sum,s)=>sum+BigInt(s.netSatang),BigInt(0))!==BigInt(amount))conflict("REFUND_AMOUNT_UNVERIFIED");
  const authorIds=Array.from(new Set(rows.flatMap(s=>s.authorUserId===null?[]:[s.authorUserId]))).sort((a,b)=>a-b);
  const periodStart=earningsPeriod(r.createdAt);
  return {r,d,rows,authorIds,periodStart,digest:digest({refundTransactionId:r.id,amount,at:r.createdAt,debitId:d.id,rows})};
}
export async function previewAuthorRefund(actorAdminId:number,refundTransactionId:number){
  const conn=await database();
  return conn.transaction(async tx=>{
    await authorize(tx,actorAdminId,[]);
    const p=await refundPlan(tx,refundTransactionId);
    return {refundTransactionId,periodStart:p.periodStart,digest:p.digest,rows:p.rows.map(s=>({ledgerId:s.id,authorUserId:s.authorUserId,refundSatang:s.netSatang,authorSatang:s.authorSatang,websiteSatang:s.websiteSatang})),payoutReady:false as const};
  });
}
export async function importAuthorRefund(actorAdminId:number,input:{refundTransactionId:number;expectedDigest:string;confirmed:true}){
  if(input.confirmed!==true)throw new TRPCError({code:"BAD_REQUEST"});
  const conn=await database();
  // Authorize before inspecting evidence. Preflight determines sorted author
  // lock set; fresh evidence under those locks must match exactly.
  const initial=await conn.transaction(async tx=>{await authorize(tx,actorAdminId,[]);return refundPlan(tx,input.refundTransactionId);});
  if(initial.digest!==input.expectedDigest)conflict("REFUND_PREVIEW_CHANGED");
  return retryEarningsDeadlock(()=>conn.transaction(async tx=>{
    await authorize(tx,actorAdminId,[...initial.authorIds,initial.r.userId]);
    await tx.select({id:walletTransactions.id}).from(walletTransactions).where(inArray(walletTransactions.id,[initial.d.id,initial.r.id])).orderBy(asc(walletTransactions.id)).for("update");
    const p=await refundPlan(tx,input.refundTransactionId);
    if(p.digest!==initial.digest)conflict("REFUND_PREVIEW_CHANGED");
    const existing=await tx.select().from(authorEarningsReversals).where(inArray(authorEarningsReversals.ledgerId,p.rows.map(s=>s.id)));
    if(existing.length){
      if(existing.length!==p.rows.length||existing.some(e=>e.refundTransactionId!==p.r.id))conflict("REFUND_ALREADY_ALLOCATED");
      return {replayed:true,count:existing.length,payoutReady:false as const};
    }
    // Legacy reversal writes cannot distinguish compensation from cancellation.
    // Preserve old receipts and exact replay, but all new postings use policy v2.
    conflict("ADJUSTMENT_V2_REQUIRED");
  }));
}

export async function readSettlementEntries(actorAdminId:number,input:{userId:number;settlementId:number;beforeId?:number;beforeAdjustmentId?:number}){
  const conn=await database();
  return conn.transaction(async tx=>{
    await authorize(tx,actorAdminId,[input.userId]);
    const [settlement]=await tx.select().from(authorSettlements).where(and(eq(authorSettlements.id,input.settlementId),eq(authorSettlements.authorUserId,input.userId)));
    if(!settlement)throw new TRPCError({code:"NOT_FOUND"});
    const rows=await tx.select({entry:authorSettlementEntries,sale:ledger,reversal:authorEarningsReversals}).from(authorSettlementEntries)
      .leftJoin(authorEarningsReversals,eq(authorEarningsReversals.ledgerId,authorSettlementEntries.reversalLedgerId))
      .innerJoin(ledger,sql`${ledger.id}=COALESCE(${authorSettlementEntries.ledgerId},${authorSettlementEntries.reversalLedgerId})`)
      .where(and(eq(authorSettlementEntries.settlementId,settlement.id),eq(ledger.authorUserId,input.userId),input.beforeId===undefined?undefined:lt(authorSettlementEntries.id,input.beforeId)))
      .orderBy(desc(authorSettlementEntries.id)).limit(51);
    const adjustmentRows=await tx.select({line:authorAdjustmentLines,event:authorAdjustmentEvents}).from(authorAdjustmentSettlementEntries).innerJoin(authorAdjustmentLines,eq(authorAdjustmentLines.id,authorAdjustmentSettlementEntries.lineId)).innerJoin(authorAdjustmentEvents,eq(authorAdjustmentEvents.id,authorAdjustmentLines.eventId)).innerJoin(ledger,eq(ledger.id,authorAdjustmentLines.ledgerId)).where(and(eq(authorAdjustmentSettlementEntries.settlementId,settlement.id),eq(ledger.authorUserId,input.userId),input.beforeAdjustmentId===undefined?undefined:lt(authorAdjustmentLines.id,input.beforeAdjustmentId))).orderBy(desc(authorAdjustmentLines.id)).limit(51);
    return {settlement,adjustment:await effectiveReceipt(tx,settlement),adjustmentRows:adjustmentRows.slice(0,50),adjustmentNextCursor:adjustmentRows.length>50?adjustmentRows[49].line.id:null,rows:rows.slice(0,50),nextCursor:rows.length>50?rows[49].entry.id:null,payoutReady:false as const};
  });
}
// AUTHOR-13: inspect refund evidence without recording a new financial adjustment.
export async function auditAuthorRefund(actorAdminId:number,input:{kind:"wallet"|"points";refundTransactionId:number}){
  const conn=await database();
  return conn.transaction(async tx=>{
    await authorize(tx,actorAdminId,[]);
    const [event]=input.kind==="wallet"?
      await tx.select().from(walletTransactions).where(eq(walletTransactions.id,input.refundTransactionId)):
      await tx.select().from(pointsTransactions).where(eq(pointsTransactions.id,input.refundTransactionId));
    if(!event||event.type!=="refund"||event.referenceId===null||!(event.referenceType==="order"||input.kind==="wallet"&&event.referenceType==="episode_purchase"))conflict("REFUND_EVIDENCE_UNVERIFIED");
    const ref=event.referenceId,buyer=event.userId,isOrder=event.referenceType==="order",cap=MAX_REFUND_EVIDENCE+1;
    const moves=await tx.select().from(walletTransactions).where(and(eq(walletTransactions.userId,buyer),eq(walletTransactions.referenceType,event.referenceType!),eq(walletTransactions.referenceId,ref),inArray(walletTransactions.type,["debit","refund"]))).orderBy(asc(walletTransactions.id)).limit(cap);
    const pts=isOrder?await tx.select().from(pointsTransactions).where(and(eq(pointsTransactions.userId,buyer),eq(pointsTransactions.referenceType,"order"),eq(pointsTransactions.referenceId,ref),inArray(pointsTransactions.type,["refund","redeem"]))).orderBy(asc(pointsTransactions.id)).limit(cap):[];
    const debits=moves.filter(m=>m.type==="debit");
    const refunds=moves.filter(m=>m.type==="refund");
    const debitValid=(m:typeof moves[number],amount:number)=>satang(m.amount)===amount&&satang(m.balanceBefore)-satang(m.balanceAfter)===amount&&m.createdAt<=event.createdAt;
    let sourceVerified=false,truncated=moves.length>=cap||pts.length>=cap;
    let rows:typeof ledger.$inferSelect[]=[];
    if(isOrder){
      const [order]=await tx.select().from(orders).where(eq(orders.id,ref));
      const [payment]=await tx.select().from(payments).where(eq(payments.orderId,ref));
      const items=await tx.select().from(orderItems).where(eq(orderItems.orderId,ref)).orderBy(asc(orderItems.id)).limit(cap);
      rows=await tx.select().from(ledger).where(eq(ledger.orderId,ref)).orderBy(asc(ledger.id)).limit(cap);
      truncated ||= rows.length>=cap||items.length>=cap;
      if(order&&payment&&order.userId===buyer&&order.status==="approved"&&order.paymentStatus==="approved"&&payment.status==="approved"&&payment.approvedAt!==null&&payment.approvedAt<=event.createdAt&&["wallet","manual","auto"].includes(payment.approvalSource??"")){
        try{
          const allocation=allocateEarningsOrder(order,items);
          const amount=satang(order.totalAmount);
          const validDebit=payment.approvalSource==="wallet"?(amount===0?debits.length===0||debits.length===1&&debitValid(debits[0],0):debits.length===1&&debitValid(debits[0],amount)):debits.length===0;
          sourceVerified=validDebit&&rows.length===allocation.length&&rows.every(l=>{
            const a=allocation.find(x=>x.item.id===l.sourceId);
            return !!a&&l.sourceType==="order_item"&&l.paymentId===payment.id&&l.walletTransactionId===(debits[0]?.id??null)&&l.novelId===a.item.novelId&&l.episodeId===a.item.episodeId&&l.grossSatang===String(a.grossSatang)&&l.couponSatang===String(a.couponSatang)&&l.pointsSatang===String(a.pointsSatang)&&l.netSatang===String(a.netSatang);
          });
        }catch{sourceVerified=false;}
      }
    }else{
      const purchases=await tx.select().from(episodePurchases).where(and(eq(episodePurchases.userId,buyer),eq(episodePurchases.episodeId,ref))).limit(2);
      if(purchases.length===1){
        const p=purchases[0];
        rows=await tx.select().from(ledger).where(and(eq(ledger.sourceType,"wallet_chapter"),eq(ledger.sourceId,p.id))).orderBy(asc(ledger.id)).limit(cap);
        sourceVerified=debits.length===1&&p.walletTransactionId===debits[0].id&&p.purchasedAt<=event.createdAt&&debitValid(debits[0],satang(p.pricePaid))&&rows.length===1&&rows[0].walletTransactionId===p.walletTransactionId&&rows[0].episodeId===ref&&rows[0].novelId===p.novelId&&rows[0].netSatang===String(satang(p.pricePaid));
      }
    }
    const ids=rows.map(r=>r.id);
    const reversals=ids.length?await tx.select().from(authorEarningsReversals).where(inArray(authorEarningsReversals.ledgerId,ids)):[];
    const memberships=ids.length?await tx.select({ledgerId:authorSettlementEntries.ledgerId,settlementId:authorSettlementEntries.settlementId,claimed:authorPayoutClaims.settlementId}).from(authorSettlementEntries).leftJoin(authorPayoutClaims,eq(authorPayoutClaims.settlementId,authorSettlementEntries.settlementId)).where(inArray(authorSettlementEntries.ledgerId,ids)):[];
    const lines=rows.map(l=>{
      const r=reversals.find(r=>r.ledgerId===l.id),m=memberships.find(m=>m.ledgerId===l.id);
      return {id:l.id,authorUserId:l.authorUserId,attribution:l.attribution,grossSatang:l.grossSatang,couponSatang:l.couponSatang,pointsSatang:l.pointsSatang,netSatang:l.netSatang,authorSatang:l.authorSatang,websiteSatang:l.websiteSatang,shareBps:l.shareBps,recognizedAt:l.recognizedAt,
        reversal:r?{refundTransactionId:r.refundTransactionId,authorSatang:r.authorSatang,refundSatang:r.refundSatang,websiteSatang:r.websiteSatang,actorAdminId:r.actorAdminId,recognizedAt:r.recognizedAt}:null,settlementId:m?.settlementId??null,paid:m?.claimed!=null};
    });
    let legacyImport:RefundEvidence["legacyImport"]=null,legacyReason:string|null=null;
    if(input.kind==="wallet"&&!truncated){
      try{
        const p=await refundPlan(tx,input.refundTransactionId);
        legacyImport={digest:p.digest,rows:p.rows.map(s=>({ledgerId:s.id,authorUserId:s.authorUserId,refundSatang:s.netSatang,authorSatang:s.authorSatang,websiteSatang:s.websiteSatang}))};
      }catch(e){if(e instanceof TRPCError&&e.code==="CONFLICT")legacyReason=e.message;else throw e;}
    }
    return assessRefundEvidence({kind:input.kind,id:event.id,recognizedAt:event.createdAt,lines,sourceVerified,truncated,legacyImport,legacyReason,
      walletRefunds:refunds.map(m=>({id:m.id,amountSatang:String(satang(m.amount)),createdAt:m.createdAt,valid:satang(m.balanceAfter)-satang(m.balanceBefore)===satang(m.amount)})),
      pointsRefunds:pts.filter(m=>m.type==="refund").map(m=>({id:m.id,amountSatang:String(satang(m.amount)),createdAt:m.createdAt,valid:satang(m.balanceAfter)>=0})),
      pointsRedemptions:pts.filter(m=>m.type==="redeem").map(m=>({id:m.id,amountSatang:String(Math.abs(satang(m.amount))),createdAt:m.createdAt,valid:satang(m.balanceAfter)>=0}))
    },actorAdminId,new Date());
  });
}

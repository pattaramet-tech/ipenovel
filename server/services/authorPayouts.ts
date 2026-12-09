import {and,asc,desc,eq,inArray,isNull,lt,sql} from "drizzle-orm";
import {TRPCError} from "@trpc/server";
import {authorPayoutReviews,authorPayoutEvents,authorPayoutClaims,authorSettlements,authorBankProfiles,users} from "../../drizzle/schema";
import * as db from "../db";
import {digest} from "./authorSettlementDomain";
import {effectiveSettlementAmount,walletClaimMatch,pointClaimMatch} from "./authorAdjustmentSettlement";
import {payoutBalance,normalizePayoutEvidence} from "../../shared/authorPayoutDomain";
import {decryptAuthorBankDetails} from "./authorBankProfileCipher";
import {retryEarningsDeadlock} from "./earningsDeadlockRetry";
import {MIN_PAYOUT_SATANG,payoutEligibility,payoutSchedule} from "./authorPayoutPolicy";

type DB=NonNullable<Awaited<ReturnType<typeof db.getDb>>>;
type Tx=Parameters<Parameters<DB["transaction"]>[0]>[0];
type Review=typeof authorPayoutReviews.$inferSelect;
const MAX=1000;
const enabled=()=>process.env.AUTHOR_PAYOUT_RECORD_ENABLED==="true";
function conflict(message:string):never{throw new TRPCError({code:"CONFLICT",message});}
async function database(){await db.assertDatabaseAvailable();const c=await db.getDb();if(!c)throw new TRPCError({code:"SERVICE_UNAVAILABLE"});return c;}
async function admin<T>(actor:number,target:number|undefined,run:(tx:Tx)=>Promise<T>){
  const c=await database();
  return retryEarningsDeadlock(()=>c.transaction(async tx=>{
    await db.lockAdminRoleRows(tx);
    for(const userId of Array.from(new Set([actor,...(target===undefined?[]:[target])])).sort((a,b)=>a-b)){
      const row=await db.lockUserRowForUpdate(userId,tx);
      if(userId===actor&&row?.role!=="admin")throw new TRPCError({code:"FORBIDDEN"});
      if(userId===target&&row?.role!=="author")throw new TRPCError({code:"NOT_FOUND"});
      await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);
    }
    return run(tx);
  }));
}
type RawCount={count:string|number};
async function count(tx:Tx,query:ReturnType<typeof sql>){const [r]=(await tx.execute(query))[0] as unknown as RawCount[];return Number(r?.count??0);}
async function plan(tx:Tx,userId:number){
  const receipts=await tx.select({id:authorSettlements.id,amount:effectiveSettlementAmount,digest:authorSettlements.digest,coverage:authorSettlements.coverage,periodStart:authorSettlements.periodStart})
    .from(authorSettlements).leftJoin(authorPayoutClaims,eq(authorPayoutClaims.settlementId,authorSettlements.id))
    .where(and(eq(authorSettlements.authorUserId,userId),isNull(authorPayoutClaims.settlementId))).orderBy(asc(authorSettlements.id)).limit(MAX+1);
  const blockers:string[]=[];
  if(receipts.length>MAX)blockers.push("PAYOUT_BATCH_LIMIT");
  const {amountSatang:amount,positive,fits}=payoutBalance(receipts);
  if(!positive)blockers.push("NON_POSITIVE_BALANCE");
  else if(BigInt(amount)<BigInt(MIN_PAYOUT_SATANG))blockers.push("BELOW_MINIMUM_PAYOUT");
  if(!fits)blockers.push("AMOUNT_OUT_OF_RANGE");
  if(receipts.some(r=>r.coverage!=="prospective_only"))blockers.push("UNKNOWN_COVERAGE");
  // Do not ignore negative evidence awaiting a subsequent close.
  const unclosed=await count(tx,sql`SELECT COUNT(*) AS count FROM authorEarningsReversals r JOIN authorEarningsLedger l ON l.id=r.ledgerId LEFT JOIN authorSettlementEntries e ON e.reversalLedgerId=r.ledgerId WHERE l.authorUserId=${userId} AND e.id IS NULL`);
  if(unclosed)blockers.push("UNCLOSED_REVERSALS");
  const unclosedAdjustments=await count(tx,sql`SELECT COUNT(*) AS count FROM authorAdjustmentLines a JOIN authorEarningsLedger l ON l.id=a.ledgerId LEFT JOIN authorAdjustmentSettlementEntries m ON m.lineId=a.id WHERE l.authorUserId=${userId} AND m.lineId IS NULL`);
  if(unclosedAdjustments)blockers.push("UNCLOSED_ADJUSTMENTS");
  // Same matching contract as settlement, across all captured periods.
  const walletRefunds=await count(tx,sql`SELECT COUNT(DISTINCT r.id) AS count FROM authorEarningsLedger l
    LEFT JOIN orders o ON l.sourceType='order_item' AND o.id=l.orderId
    LEFT JOIN episodePurchases ep ON l.sourceType='wallet_chapter' AND ep.id=l.sourceId
    LEFT JOIN walletTransactions d ON d.id=l.walletTransactionId
    JOIN walletTransactions r ON r.type='refund' AND ((l.sourceType='order_item' AND r.referenceType='order' AND r.referenceId=l.orderId AND r.userId=COALESCE(d.userId,o.userId))
    OR (l.sourceType='wallet_chapter' AND r.referenceType='episode_purchase' AND r.referenceId=l.episodeId AND r.userId=COALESCE(d.userId,ep.userId)))
    LEFT JOIN authorEarningsReversals rev ON rev.ledgerId=l.id AND rev.refundTransactionId=r.id
    WHERE l.authorUserId=${userId} AND rev.ledgerId IS NULL AND ${walletClaimMatch}`);
  const pointRefunds=await count(tx,sql`SELECT COUNT(DISTINCT p.id) AS count FROM authorEarningsLedger l JOIN orders o ON o.id=l.orderId JOIN pointsTransactions p ON p.userId=o.userId AND p.referenceType='order' AND p.referenceId=o.id AND (p.type='refund' OR (p.type='adjust' AND p.amount<0)) WHERE l.authorUserId=${userId} AND ${pointClaimMatch}`);
  if(walletRefunds)blockers.push("UNRECONCILED_WALLET_REFUND");
  if(pointRefunds)blockers.push("UNRECONCILED_POINTS_REFUND");
  const [row]=await tx.select().from(authorBankProfiles).where(eq(authorBankProfiles.userId,userId)).limit(1);
  let bank:{bankName:string;last4:string;revision:number}|null=null;
  if(row){try{const b=decryptAuthorBankDetails(row.encryptedDetails,userId,row.revision);bank={bankName:b.bankName,last4:b.accountNumber.slice(-4),revision:row.revision};}catch{blockers.push("BANK_UNAVAILABLE");}}
  else blockers.push("BANK_NOT_CONFIGURED");
  const data={userId,receipts,amountSatang:amount,bankRevision:row?.revision??0,unclosed,walletRefunds,pointRefunds,...(unclosedAdjustments?{unclosedAdjustments}:{})};
  return {...data,bank,blockers,eligibility:payoutEligibility(amount,blockers,new Date()),digest:digest(data),policyEnabled:enabled(),coverage:"prospective_only" as const,transferSupported:false as const};
}
async function active(tx:Tx,userId:number){
  const rows=await tx.select({id:authorPayoutReviews.id}).from(authorPayoutReviews)
    .leftJoin(authorPayoutEvents,and(eq(authorPayoutEvents.reviewId,authorPayoutReviews.id),eq(authorPayoutEvents.stage,"terminal")))
    .where(and(eq(authorPayoutReviews.authorUserId,userId),isNull(authorPayoutEvents.reviewId))).limit(2);
  if(rows.length>1)conflict("MULTIPLE_ACTIVE_REVIEWS");
  return rows[0]?.id??null;
}
async function load(tx:Tx,userId:number,reviewId:number){
  const [review]=await tx.select().from(authorPayoutReviews).where(and(eq(authorPayoutReviews.id,reviewId),eq(authorPayoutReviews.authorUserId,userId)));
  if(!review)throw new TRPCError({code:"NOT_FOUND"});
  const events=await tx.select().from(authorPayoutEvents).where(eq(authorPayoutEvents.reviewId,reviewId));
  return {review,approval:events.find(e=>e.stage==="approval"),terminal:events.find(e=>e.stage==="terminal")};
}
function safe(review:Review,approval?:{createdAt:Date;actorAdminId:number},terminal?:{kind:string;createdAt:Date;paidAt:Date|null;actorAdminId:number;externalReference:string|null}){
  return {id:review.id,userId:review.authorUserId,amountSatang:review.amountSatang,bankRevision:review.bankRevision,digest:review.digest,
    settlementCount:(JSON.parse(review.settlementIds) as number[]).length,createdAt:review.createdAt,reviewedBy:review.actorAdminId,
    approvedAt:approval?.createdAt??null,approvedBy:approval?.actorAdminId??null,terminalAt:terminal?.createdAt??null,terminalBy:terminal?.actorAdminId??null,
    status:terminal?.kind==="recorded"?"recorded" as const:terminal?.kind==="cancelled"?"cancelled" as const:approval?"approved" as const:"reviewed" as const,
    paidAt:terminal?.paidAt??null,externalReference:terminal?.externalReference??null};
}
async function history(tx:Tx,userId:number,beforeId?:number){
  const rows=await tx.select().from(authorPayoutReviews).where(and(eq(authorPayoutReviews.authorUserId,userId),beforeId===undefined?undefined:lt(authorPayoutReviews.id,beforeId))).orderBy(desc(authorPayoutReviews.id)).limit(21);
  // Bounded page, two decision events per review.
  const visible=rows.slice(0,20);
  const events=visible.length?await tx.select().from(authorPayoutEvents).where(inArray(authorPayoutEvents.reviewId,visible.map(r=>r.id))):[];
  const result=visible.map(review=>safe(review,events.find(e=>e.reviewId===review.id&&e.stage==="approval"),events.find(e=>e.reviewId===review.id&&e.stage==="terminal")));
  return {rows:result,nextCursor:rows.length>20?rows[19].id:null};
}
export function queue(actor:number,afterId?:number){
  return admin(actor,undefined,async tx=>{
    const rows=(await tx.execute(sql`SELECT u.id AS userId,u.name,u.authorName AS penName,COUNT(s.id) AS unpaidCount,CAST(COALESCE(SUM(s.settledAuthorSatang-COALESCE((SELECT SUM(a.authorReversalSatang) FROM authorAdjustmentSettlementEntries m JOIN authorAdjustmentLines a ON a.id=m.lineId WHERE m.settlementId=s.id),0)),0) AS CHAR) AS amountSatang FROM users u LEFT JOIN authorSettlements s ON s.authorUserId=u.id AND NOT EXISTS(SELECT 1 FROM authorPayoutClaims c WHERE c.settlementId=s.id) WHERE u.role='author' AND u.id>${afterId??0} AND EXISTS(SELECT 1 FROM authorSettlements h WHERE h.authorUserId=u.id) GROUP BY u.id,u.name,u.authorName ORDER BY u.id LIMIT 21`))[0] as unknown as {userId:number;name:string|null;penName:string|null;unpaidCount:number|string;amountSatang:string}[];
    return {rows:rows.slice(0,20).map(r=>({...r,unpaidCount:Number(r.unpaidCount),amountSatang:String(r.amountSatang)})),nextCursor:rows.length>20?rows[19].userId:null,policyEnabled:enabled()};
  });
}
export function preview(actor:number,userId:number){
  return admin(actor,userId,async tx=>{const p=await plan(tx,userId);const id=await active(tx,userId);const a=id===null?null:await load(tx,userId,id);return {...p,active:a?safe(a.review,a.approval,a.terminal):null};});
}
export function review(actor:number,input:{userId:number;expectedDigest:string;confirmed:true;acknowledgeProspective:true;acknowledgeExternalReview:true;bankVerified:true}){
  return admin(actor,input.userId,async tx=>{
    const p=await plan(tx,input.userId);
    if(!input.confirmed||!input.acknowledgeProspective||!input.acknowledgeExternalReview||!input.bankVerified)throw new TRPCError({code:"BAD_REQUEST"});
    if(p.blockers.length)conflict(p.blockers[0]);
    if(p.digest!==input.expectedDigest)conflict("PAYOUT_PREVIEW_CHANGED");
    const a=await active(tx,input.userId);
    if(a!==null){const r=await load(tx,input.userId,a);if(r.review.digest===p.digest)return safe(r.review,r.approval,r.terminal);conflict("ACTIVE_REVIEW_EXISTS");}
    const [{id}]=await tx.insert(authorPayoutReviews).values({authorUserId:input.userId,actorAdminId:actor,amountSatang:p.amountSatang,bankRevision:p.bankRevision,settlementIds:JSON.stringify(p.receipts.map(r=>r.id)),digest:p.digest}).$returningId();
    return safe((await load(tx,input.userId,id)).review);
  });
}
type Decision={userId:number;reviewId:number;expectedDigest:string;confirmed:true};
function bindReview(r:Review,input:Decision){if(!input.confirmed||r.digest!==input.expectedDigest)conflict("REVIEW_CHANGED");}
async function fresh(tx:Tx,r:Review){
  const p=await plan(tx,r.authorUserId);
  if(p.blockers.length)conflict(p.blockers[0]);
  if(p.digest!==r.digest||p.amountSatang!==r.amountSatang||p.bankRevision!==r.bankRevision||JSON.stringify(p.receipts.map(s=>s.id))!==r.settlementIds)conflict("PAYOUT_REVIEW_STALE");
  return p;
}
export function approve(actor:number,input:Decision){
  return admin(actor,input.userId,async tx=>{
    if(!enabled())conflict("PAYOUT_POLICY_DISABLED");
    const a=await load(tx,input.userId,input.reviewId);bindReview(a.review,input);
    if(a.terminal)conflict("PAYOUT_TERMINAL");
    await fresh(tx,a.review);
    if(!a.approval){
      if(!payoutSchedule(new Date()).isPayoutDay)conflict("PAYOUT_DAY_REQUIRED");
      await tx.insert(authorPayoutEvents).values({reviewId:a.review.id,stage:"approval",kind:"approved",actorAdminId:actor});
    }
    const r=await load(tx,input.userId,a.review.id);return safe(r.review,r.approval,r.terminal);
  });
}
export function cancel(actor:number,input:Decision&{attestNoTransfer:true}){
  return admin(actor,input.userId,async tx=>{
    if(!input.attestNoTransfer)throw new TRPCError({code:"BAD_REQUEST"});
    const a=await load(tx,input.userId,input.reviewId);bindReview(a.review,input);
    if(a.terminal?.kind==="recorded")conflict("PAYOUT_ALREADY_RECORDED");
    if(!a.terminal)await tx.insert(authorPayoutEvents).values({reviewId:a.review.id,stage:"terminal",kind:"cancelled",actorAdminId:actor});
    const r=await load(tx,input.userId,a.review.id);return safe(r.review,r.approval,r.terminal);
  });
}
export function record(actor:number,input:Decision&{externalReference:string;paidAt:string;amountSatang:string;attestExternalTransfer:true}){
  return admin(actor,input.userId,async tx=>{
    if(!enabled())conflict("PAYOUT_POLICY_DISABLED");
    const a=await load(tx,input.userId,input.reviewId);bindReview(a.review,input);
    const evidence=normalizePayoutEvidence(input,a.review.amountSatang);
    if(!evidence)conflict("PAYMENT_EVIDENCE_INVALID");
    const {reference,paidAt}=evidence;
    if(a.terminal){if(a.terminal.kind==="recorded"&&a.terminal.externalReference===reference&&a.terminal.paidAt?.getTime()===paidAt.getTime())return safe(a.review,a.approval,a.terminal);conflict("PAYOUT_TERMINAL");}
    if(!a.approval||paidAt<a.approval.createdAt||paidAt>new Date())conflict("PAYMENT_DATE_INVALID");
    const p=await fresh(tx,a.review);
    const [duplicate]=await tx.select({reviewId:authorPayoutEvents.reviewId}).from(authorPayoutEvents).where(eq(authorPayoutEvents.externalReference,reference)).limit(1);
    if(duplicate)conflict("DUPLICATE_TRANSFER_REFERENCE");
    // The unique reference and settlement PK also protect cross-author races.
    await tx.insert(authorPayoutEvents).values({reviewId:a.review.id,stage:"terminal",kind:"recorded",actorAdminId:actor,externalReference:reference,paidAt});
    for(let i=0;i<p.receipts.length;i+=250)await tx.insert(authorPayoutClaims).values(p.receipts.slice(i,i+250).map(s=>({settlementId:s.id,reviewId:a.review.id})));
    const r=await load(tx,input.userId,a.review.id);return safe(r.review,r.approval,r.terminal);
  });
}
export function adminHistory(actor:number,userId:number,beforeId?:number){return admin(actor,userId,tx=>history(tx,userId,beforeId));}
export async function ownHistory(userId:number,beforeId?:number){
  const c=await database();
  return c.transaction(async tx=>{
    if((await db.lockUserRowForUpdate(userId,tx))?.role!=="author")throw new TRPCError({code:"FORBIDDEN"});
    await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);
    const h=await history(tx,userId,beforeId);
    // Author receives only own amounts/status/time, no actors, bank revision, digest or evidence reference.
    return {accountId:userId,nextCursor:h.nextCursor,rows:h.rows.map(r=>({id:r.id,amountSatang:r.amountSatang,status:r.status,createdAt:r.createdAt,approvedAt:r.approvedAt,paidAt:r.paidAt,settlementCount:r.settlementCount})),transferSupported:false as const};
  });
}

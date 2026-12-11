import {and,asc,desc,eq,inArray,isNull,lt,sql} from "drizzle-orm";
import {TRPCError} from "@trpc/server";
import {adminUserAuditLogs,authorPayoutReviews,authorPayoutEvents,authorPayoutClaims,authorSettlements,authorBankProfiles,users} from "../../drizzle/schema";
import * as db from "../db";
import {digest} from "./authorSettlementDomain";
import {effectiveSettlementAmount,walletClaimMatch,pointClaimMatch} from "./authorAdjustmentSettlement";
import {payoutBalance,normalizePayoutEvidence} from "../../shared/authorPayoutDomain";
import {decryptAuthorBankDetails} from "./authorBankProfileCipher";
import {retryEarningsDeadlock} from "./earningsDeadlockRetry";
import {MIN_PAYOUT_SATANG,payoutEligibility,payoutSchedule} from "./authorPayoutPolicy";

import {PAYOUT_CENTER_LIMIT,centerStatus,summarizeCenter} from "../../shared/authorPayoutCenter";
import {resolvePayoutRow,type ResolutionRow} from "../../shared/authorPayoutResolution";
import {earningsPeriod} from "./authorEarningsDomain";
import {randomUUID} from "node:crypto";
import {transferFile,type TransferRow} from "./authorPayoutTransferFile";
import {PAYOUT_ACTION_LIMIT,PAYOUT_ACTION_RECEIPT_LIMIT,type PayoutSelection,type PayoutDecisionSelection,type PayoutExportFormat,type ApprovalRow,type ExportInfo} from "../../shared/authorPayoutApproval";

type DB=NonNullable<Awaited<ReturnType<typeof db.getDb>>>;
type Tx=Parameters<Parameters<DB["transaction"]>[0]>[0];
type Review=typeof authorPayoutReviews.$inferSelect;
const MAX=1000;
const enabled=()=>process.env.AUTHOR_PAYOUT_RECORD_ENABLED==="true";
function conflict(message:string):never{throw new TRPCError({code:"CONFLICT",message});}
async function database(){await db.assertDatabaseAvailable();const c=await db.getDb();if(!c)throw new TRPCError({code:"SERVICE_UNAVAILABLE"});return c;}
async function admin<T>(actor:number,target:number|readonly number[]|undefined,run:(tx:Tx)=>Promise<T>,snapshot=false){
  const c=await database();
  const targets=typeof target==="number"?[target]:target??[];
  return retryEarningsDeadlock(()=>c.transaction(async tx=>{
    await db.lockAdminRoleRows(tx);
    for(const userId of Array.from(new Set([actor,...targets])).sort((a,b)=>a-b)){
      const row=await db.lockUserRowForUpdate(userId,tx);
      if(userId===actor&&row?.role!=="admin")throw new TRPCError({code:"FORBIDDEN"});
      if(targets.includes(userId)&&row?.role!=="author")throw new TRPCError({code:"NOT_FOUND"});
      await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);
    }
    return run(tx);
  },snapshot?{isolationLevel:"repeatable read"}:undefined));
}
type Receipt={id:number;amount:string;digest:string;coverage:string;periodStart:string};
type BankRow=typeof authorBankProfiles.$inferSelect;
type RawCount={userId:number;count:string|number};
const idList=(ids:number[])=>sql.join(ids.map(id=>sql`${id}`),sql`,`);
async function groupedCounts(tx:Tx,query:ReturnType<typeof sql>){
  const rows=(await tx.execute(query))[0] as unknown as RawCount[];
  return new Map(rows.map(r=>[Number(r.userId),Number(r.count)]));
}
function buildPlan(userId:number,receipts:Receipt[],row:BankRow|undefined,unclosed:number,unclosedAdjustments:number,walletRefunds:number,pointRefunds:number,now:Date){
  const blockers:string[]=[];
  if(receipts.length>MAX)blockers.push("PAYOUT_BATCH_LIMIT");
  const {amountSatang:amount,positive,fits}=payoutBalance(receipts);
  if(!positive)blockers.push("NON_POSITIVE_BALANCE");
  else if(BigInt(amount)<BigInt(MIN_PAYOUT_SATANG))blockers.push("BELOW_MINIMUM_PAYOUT");
  if(!fits)blockers.push("AMOUNT_OUT_OF_RANGE");
  if(receipts.some(r=>r.coverage!=="prospective_only"))blockers.push("UNKNOWN_COVERAGE");
  if(unclosed)blockers.push("UNCLOSED_REVERSALS");
  if(unclosedAdjustments)blockers.push("UNCLOSED_ADJUSTMENTS");
  if(walletRefunds)blockers.push("UNRECONCILED_WALLET_REFUND");
  if(pointRefunds)blockers.push("UNRECONCILED_POINTS_REFUND");
  let bank:{bankName:string;last4:string;revision:number}|null=null;
  if(row){try{const b=decryptAuthorBankDetails(row.encryptedDetails,userId,row.revision);bank={bankName:b.bankName,last4:b.accountNumber.slice(-4),revision:row.revision};}catch{blockers.push("BANK_UNAVAILABLE");}}
  else blockers.push("BANK_NOT_CONFIGURED");
  const data={userId,receipts,amountSatang:amount,bankRevision:row?.revision??0,unclosed,walletRefunds,pointRefunds,...(unclosedAdjustments?{unclosedAdjustments}:{})};
  return {...data,bank,blockers,eligibility:payoutEligibility(amount,blockers,now),digest:digest(data),policyEnabled:enabled(),coverage:"prospective_only" as const,transferSupported:false as const};
}
// The same bounded input loader and policy are used by both preview/approval and the center.
// Grouped queries avoid a network round trip per author. The window retains exactly
// the first MAX+1 unpaid receipts per author; never count a truncated balance as complete.
async function plans(tx:Tx,userIds:number[],now:Date){
  const result=new Map<number,ReturnType<typeof buildPlan>>();
  if(!userIds.length)return result;
  const ids=idList(userIds),receiptMap=new Map<number,Receipt[]>();
  if(userIds.length===1){
    const userId=userIds[0];
    receiptMap.set(userId,await tx.select({id:authorSettlements.id,amount:effectiveSettlementAmount,digest:authorSettlements.digest,coverage:authorSettlements.coverage,periodStart:authorSettlements.periodStart})
      .from(authorSettlements).leftJoin(authorPayoutClaims,eq(authorPayoutClaims.settlementId,authorSettlements.id))
      .where(and(eq(authorSettlements.authorUserId,userId),isNull(authorPayoutClaims.settlementId))).orderBy(asc(authorSettlements.id)).limit(MAX+1));
  }else{
    const rows=(await tx.execute(sql`SELECT userId,id,amount,digest,coverage,periodStart FROM (
      SELECT authorSettlements.authorUserId AS userId,authorSettlements.id AS id,${effectiveSettlementAmount} AS amount,authorSettlements.digest AS digest,authorSettlements.coverage AS coverage,authorSettlements.periodStart AS periodStart,
      ROW_NUMBER() OVER (PARTITION BY authorSettlements.authorUserId ORDER BY authorSettlements.id) AS rn
      FROM authorSettlements LEFT JOIN authorPayoutClaims ON authorPayoutClaims.settlementId=authorSettlements.id
      WHERE authorSettlements.authorUserId IN (${ids}) AND authorPayoutClaims.settlementId IS NULL
    ) AS bounded WHERE rn<=${MAX+1} ORDER BY userId,id`))[0] as unknown as (Receipt&{userId:number})[];
    for(const {userId,...r} of rows){const id=Number(userId),bucket=receiptMap.get(id)??[];bucket.push({...r,id:Number(r.id),amount:String(r.amount)});receiptMap.set(id,bucket);}
  }
  const unclosed=await groupedCounts(tx,sql`SELECT l.authorUserId AS userId,COUNT(*) AS count FROM authorEarningsReversals r JOIN authorEarningsLedger l ON l.id=r.ledgerId LEFT JOIN authorSettlementEntries e ON e.reversalLedgerId=r.ledgerId WHERE l.authorUserId IN (${ids}) AND e.id IS NULL GROUP BY l.authorUserId`);
  const unclosedAdjustments=await groupedCounts(tx,sql`SELECT l.authorUserId AS userId,COUNT(*) AS count FROM authorAdjustmentLines a JOIN authorEarningsLedger l ON l.id=a.ledgerId LEFT JOIN authorAdjustmentSettlementEntries m ON m.lineId=a.id WHERE l.authorUserId IN (${ids}) AND m.lineId IS NULL GROUP BY l.authorUserId`);
  // Start from actual refunds, not the potentially huge debit x ledger join.
  // The two disjoint reference types preserve the original ownership fallback
  // and shared claim match contract; COUNT DISTINCT keeps multi-line refunds exact.
  const walletRefunds=await groupedCounts(tx,sql`SELECT userId,COUNT(DISTINCT refundId) AS count FROM (
    SELECT l.authorUserId AS userId,r.id AS refundId FROM walletTransactions r
    STRAIGHT_JOIN authorEarningsLedger l ON l.sourceType='order_item' AND l.orderId=r.referenceId
    LEFT JOIN orders o ON o.id=l.orderId
    LEFT JOIN walletTransactions d ON d.id=l.walletTransactionId
    LEFT JOIN authorEarningsReversals rev ON rev.ledgerId=l.id AND rev.refundTransactionId=r.id
    WHERE r.type='refund' AND r.referenceType='order' AND l.authorUserId IN (${ids})
      AND r.userId=COALESCE(d.userId,o.userId) AND rev.ledgerId IS NULL AND ${walletClaimMatch}
    UNION ALL
    SELECT l.authorUserId AS userId,r.id AS refundId FROM walletTransactions r
    STRAIGHT_JOIN authorEarningsLedger l ON l.sourceType='wallet_chapter' AND l.episodeId=r.referenceId
    LEFT JOIN episodePurchases ep ON ep.id=l.sourceId
    LEFT JOIN walletTransactions d ON d.id=l.walletTransactionId
    LEFT JOIN authorEarningsReversals rev ON rev.ledgerId=l.id AND rev.refundTransactionId=r.id
    WHERE r.type='refund' AND r.referenceType='episode_purchase' AND l.authorUserId IN (${ids})
      AND r.userId=COALESCE(d.userId,ep.userId) AND rev.ledgerId IS NULL AND ${walletClaimMatch}
  ) AS matches GROUP BY userId`);
  const pointRefunds=await groupedCounts(tx,sql`SELECT l.authorUserId AS userId,COUNT(DISTINCT p.id) AS count FROM authorEarningsLedger l JOIN orders o ON o.id=l.orderId JOIN pointsTransactions p ON p.userId=o.userId AND p.referenceType='order' AND p.referenceId=o.id AND (p.type='refund' OR (p.type='adjust' AND p.amount<0)) WHERE l.authorUserId IN (${ids}) AND ${pointClaimMatch} GROUP BY l.authorUserId`);
  const banks=new Map((await tx.select().from(authorBankProfiles).where(inArray(authorBankProfiles.userId,userIds))).map(r=>[r.userId,r]));
  for(const id of userIds)result.set(id,buildPlan(id,receiptMap.get(id)??[],banks.get(id),unclosed.get(id)??0,unclosedAdjustments.get(id)??0,walletRefunds.get(id)??0,pointRefunds.get(id)??0,now));
  return result;
}
type Plan=ReturnType<typeof buildPlan>;
async function plan(tx:Tx,userId:number,now=new Date()){return (await plans(tx,[userId],now)).get(userId)!;}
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
  requireReviewAck(input);
  return admin(actor,input.userId,async tx=>persistReview(tx,actor,await prepareReview(tx,await plan(tx,input.userId),input.expectedDigest)));
}
type Decision={userId:number;reviewId:number;expectedDigest:string;confirmed:true};
function bindReview(r:Review,input:Decision){if(!input.confirmed||r.digest!==input.expectedDigest)conflict("REVIEW_CHANGED");}
function assertFreshPlan(p:Plan,r:Review){
  if(p.blockers.length)conflict(p.blockers[0]);
  if(p.digest!==r.digest||p.amountSatang!==r.amountSatang||p.bankRevision!==r.bankRevision||JSON.stringify(p.receipts.map(s=>s.id))!==r.settlementIds)conflict("PAYOUT_REVIEW_STALE");
}
async function fresh(tx:Tx,r:Review){
  const p=await plan(tx,r.authorUserId);assertFreshPlan(p,r);return p;
}
export function approve(actor:number,input:Decision){
  return admin(actor,input.userId,async tx=>{
    if(!enabled())conflict("PAYOUT_POLICY_DISABLED");
    const a=await prepareDecision(tx,await plan(tx,input.userId),input);
    if(!a.approval&&!payoutSchedule(new Date()).isPayoutDay)conflict("PAYOUT_DAY_REQUIRED");
    return persistApproval(tx,actor,a);
  });
}
type BulkReviewInput={items:PayoutSelection[];confirmed:true;acknowledgeProspective:true;acknowledgeExternalReview:true;bankVerified:true};
type BulkDecisionInput={items:PayoutDecisionSelection[];confirmed:true};
function batch<T extends PayoutSelection>(items:T[]){
 if(!items.length||items.length>PAYOUT_ACTION_LIMIT||new Set(items.map(r=>r.userId)).size!==items.length)throw new TRPCError({code:"BAD_REQUEST",message:"PAYOUT_BATCH_INVALID"});
 return [...items].sort((a,b)=>a.userId-b.userId);
}
function checkBatchReceipts(all:Map<number,Plan>){
 if(Array.from(all.values()).reduce((n,p)=>n+p.receipts.length,0)>PAYOUT_ACTION_RECEIPT_LIMIT)conflict("PAYOUT_ACTION_RECEIPT_LIMIT");
}
function validateReview(p:Plan,expectedDigest:string){
 if(p.blockers.length)conflict(p.blockers[0]);
 if(p.digest!==expectedDigest)conflict("PAYOUT_PREVIEW_CHANGED");
}
async function prepareReview(tx:Tx,p:Plan,expectedDigest:string){
 validateReview(p,expectedDigest);
 const id=await active(tx,p.userId);
 const existing=id===null?null:await load(tx,p.userId,id);
 if(existing){if(existing.review.digest!==p.digest)conflict("ACTIVE_REVIEW_EXISTS");assertFreshPlan(p,existing.review);}
 return {p,existing};
}
async function persistReview(tx:Tx,actor:number,prepared:Awaited<ReturnType<typeof prepareReview>>){
 const {p,existing}=prepared;
 if(existing)return safe(existing.review,existing.approval,existing.terminal);
 const [{id}]=await tx.insert(authorPayoutReviews).values({authorUserId:p.userId,actorAdminId:actor,amountSatang:p.amountSatang,bankRevision:p.bankRevision,settlementIds:JSON.stringify(p.receipts.map(r=>r.id)),digest:p.digest}).$returningId();
 return safe((await load(tx,p.userId,id)).review);
}
function requireReviewAck(input:Omit<BulkReviewInput,"items">){
 if(!input.confirmed||!input.acknowledgeProspective||!input.acknowledgeExternalReview||!input.bankVerified)throw new TRPCError({code:"BAD_REQUEST"});
}
export function bulkReview(actor:number,input:BulkReviewInput){
 requireReviewAck(input);const items=batch(input.items);
 return admin(actor,items.map(r=>r.userId),async tx=>{
  const all=await plans(tx,items.map(r=>r.userId),new Date());checkBatchReceipts(all);
  const prepared=[];for(const r of items)prepared.push(await prepareReview(tx,all.get(r.userId)!,r.expectedDigest));
  const rows=[];for(const r of prepared)rows.push(await persistReview(tx,actor,r));
  return {rows,totalSatang:rows.reduce((n,r)=>n+BigInt(r.amountSatang),BigInt(0)).toString()};
 });
}
async function prepareDecision(tx:Tx,p:Plan,input:PayoutDecisionSelection&{confirmed:true}){
 const a=await load(tx,input.userId,input.reviewId);bindReview(a.review,input);
 if(a.terminal)conflict("PAYOUT_TERMINAL");
 if(await active(tx,input.userId)!==input.reviewId)conflict("ACTIVE_REVIEW_CHANGED");
 assertFreshPlan(p,a.review);return a;
}
async function persistApproval(tx:Tx,actor:number,a:Awaited<ReturnType<typeof load>>){
 if(!a.approval)await tx.insert(authorPayoutEvents).values({reviewId:a.review.id,stage:"approval",kind:"approved",actorAdminId:actor});
 const r=await load(tx,a.review.authorUserId,a.review.id);return safe(r.review,r.approval,r.terminal);
}
export function bulkApprove(actor:number,input:BulkDecisionInput){
 if(!input.confirmed)throw new TRPCError({code:"BAD_REQUEST"});
 const items=batch(input.items);
 return admin(actor,items.map(r=>r.userId),async tx=>{
  if(!enabled())conflict("PAYOUT_POLICY_DISABLED");
  const now=new Date(),all=await plans(tx,items.map(r=>r.userId),now);checkBatchReceipts(all);
  const prepared=[];for(const r of items)prepared.push(await prepareDecision(tx,all.get(r.userId)!,{...r,confirmed:true}));
  if(prepared.some(r=>!r.approval)&&!payoutSchedule(now).isPayoutDay)conflict("PAYOUT_DAY_REQUIRED");
  const rows=[];for(const r of prepared)rows.push(await persistApproval(tx,actor,r));
  return {rows,totalSatang:rows.reduce((n,r)=>n+BigInt(r.amountSatang),BigInt(0)).toString()};
 });
}
// A bank disclosure audit is also the issuance marker. The existing user/admin
// lock hierarchy serializes every issuance for an author, including different formats.
// No plaintext bank details or file bytes are stored. An ambiguous response must
// be reconciled manually; never automatically reissue a potentially delivered file.
const exportReason=(reviewId:number)=>"Author payout transfer export #"+reviewId;
type ExportManifestRow={userId:number;reviewId:number;digest:string;bankRevision:number;amountSatang:string};
function exportManifestDigest(rows:ExportManifestRow[]){
 return digest([...rows].sort((a,b)=>a.userId-b.userId).map(r=>({userId:r.userId,reviewId:r.reviewId,digest:r.digest,bankRevision:r.bankRevision,amountSatang:r.amountSatang})));
}
function exportInfo(raw:string|null):ExportInfo|null{
 try{
  const x=JSON.parse(raw??"null");
  if(!x||x.purpose!=="payout_transfer_export"||typeof x.exportId!=="string"||!/^[a-f0-9-]{36}$/.test(x.exportId)||typeof x.businessDate!=="string"||!/^\d{4}-\d{2}-(01|16)$/.test(x.businessDate)||!Number.isInteger(x.batchCount)||x.batchCount<1||x.batchCount>PAYOUT_ACTION_LIMIT||typeof x.manifestDigest!=="string"||!/^[a-f0-9]{64}$/.test(x.manifestDigest))return null;
  return {exportId:x.exportId,businessDate:x.businessDate,batchCount:x.batchCount,manifestDigest:x.manifestDigest};
 }catch{return null}
}
async function alreadyExported(tx:Tx,userId:number,reviewId:number){
 const [row]=await tx.select({id:adminUserAuditLogs.id}).from(adminUserAuditLogs).where(and(eq(adminUserAuditLogs.targetUserId,userId),eq(adminUserAuditLogs.action,"view_author_bank_account"),eq(adminUserAuditLogs.reason,exportReason(reviewId)))).limit(1);
 return !!row;
}
export function exportTransfer(actor:number,input:BulkDecisionInput&{format:PayoutExportFormat;attestNoPriorTransfer:true;acknowledgeSensitiveFile:true}){
 if(!input.confirmed||!input.attestNoPriorTransfer||!input.acknowledgeSensitiveFile||!["csv","xlsx"].includes(input.format))throw new TRPCError({code:"BAD_REQUEST"});
 const items=batch(input.items);
 return admin(actor,items.map(r=>r.userId),async tx=>{
  if(!enabled())conflict("PAYOUT_POLICY_DISABLED");
  const now=new Date(),schedule=payoutSchedule(now);
  if(!schedule.isPayoutDay)conflict("PAYOUT_DAY_REQUIRED");
  const all=await plans(tx,items.map(r=>r.userId),now);checkBatchReceipts(all);
  const rows:TransferRow[]=[],prepared=[];
  for(const item of items){
   const a=await prepareDecision(tx,all.get(item.userId)!,{...item,confirmed:true});
   if(!a.approval)conflict("PAYOUT_APPROVAL_REQUIRED");
   if(await alreadyExported(tx,item.userId,item.reviewId))conflict("PAYOUT_EXPORT_ALREADY_ISSUED");
   const [bank]=await tx.select().from(authorBankProfiles).where(eq(authorBankProfiles.userId,item.userId)).for("update");
   if(!bank||bank.revision!==a.review.bankRevision)conflict("PAYOUT_REVIEW_STALE");
   const details=decryptAuthorBankDetails(bank.encryptedDetails,item.userId,bank.revision);
   rows.push({reviewId:item.reviewId,...details,amountSatang:a.review.amountSatang});prepared.push(a.review);
  }
  const exportId=randomUUID(),file=transferFile(input.format,exportId,schedule.businessDate,rows);
  const manifestDigest=exportManifestDigest(prepared.map(r=>({userId:r.authorUserId,reviewId:r.id,digest:r.digest,bankRevision:r.bankRevision,amountSatang:r.amountSatang})));
  for(const r of prepared)await db.insertAdminUserAuditLog({actorAdminId:actor,targetUserId:r.authorUserId,action:"view_author_bank_account",reason:exportReason(r.id),safeMetadata:{purpose:"payout_transfer_export",exportId,reviewId:r.id,bankProfileRevision:r.bankRevision,digest:r.digest,amountSatang:r.amountSatang,format:input.format,businessDate:schedule.businessDate,batchCount:prepared.length,manifestDigest}},tx);
  return {...file,exportId,actorAdminId:actor,issuedAt:now.toISOString(),count:rows.length,totalSatang:rows.reduce((n,r)=>n+BigInt(r.amountSatang),BigInt(0)).toString()};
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

async function centerSnapshot(actor:number,includeApproval:boolean){
  return admin(actor,undefined,async tx=>{
    const now=new Date(),schedule=payoutSchedule(now),policyEnabled=enabled();
    // Limit the whole snapshot, not the displayed page. Never report truncated totals.
    const authors=await tx.select({userId:users.id,name:users.name,penName:users.authorName}).from(users).where(eq(users.role,"author")).orderBy(asc(users.id)).limit(PAYOUT_CENTER_LIMIT+1);
    if(authors.length>PAYOUT_CENTER_LIMIT)return {scopeExceeded:true as const,limit:PAYOUT_CENTER_LIMIT,rows:[] as (ResolutionRow&{approval?:ApprovalRow})[],summary:null,schedule,policyEnabled};
    const rows:(ResolutionRow&{approval?:ApprovalRow})[]=[];
    const userIds=authors.map(a=>a.userId);
    if(userIds.length){
      const ids=idList(userIds);
      // Current role and merge checks are bounded and batched. Shared user locks
      // are the same merge contact point used by the delivery guard; no account writes.
      const current=(await tx.execute(sql`SELECT id FROM users WHERE id IN (${ids}) AND role='author' ORDER BY id LOCK IN SHARE MODE`))[0] as unknown as {id:number}[];
      if(current.length!==userIds.length)conflict("PAYOUT_CENTER_REFRESH_REQUIRED");
      const mergeCases=(await tx.execute(sql`SELECT sourceUserId AS userId FROM accountMergeCases WHERE sourceUserId IN (${ids}) LOCK IN SHARE MODE`))[0] as unknown as {userId:number}[];
      const donors=(await tx.execute(sql`SELECT donorUserId AS userId FROM accountMergeCompensations WHERE donorUserId IN (${ids}) AND status='completed' LOCK IN SHARE MODE`))[0] as unknown as {userId:number}[];
      const guarded=new Set<number>();
      for(const id of Array.from(new Set([...mergeCases,...donors].map(r=>Number(r.userId))))){
        if((await db.readAccountMergeDeliveryBlock(id,tx)).blocked)guarded.add(id);
      }
      const all=await plans(tx,userIds,now);
      // Read-only diagnostic, independent of the payout digest/eligibility.
      // Only completed-period unallocated attributed sales, never current-period revenue.
      const unsettled=await groupedCounts(tx,sql`SELECT l.authorUserId AS userId,COUNT(*) AS count FROM authorEarningsLedger l LEFT JOIN authorSettlementEntries e ON e.ledgerId=l.id WHERE l.authorUserId IN (${ids}) AND l.attribution='author' AND l.periodStart<${earningsPeriod(now)} AND e.id IS NULL GROUP BY l.authorUserId`);
      const activeRows=(await tx.execute(sql`SELECT r.authorUserId AS userId,COUNT(*) AS count,MIN(r.id) AS reviewId,MIN(r.digest) AS digest,MAX(CASE WHEN approval.reviewId IS NULL THEN 0 ELSE 1 END) AS approved
        FROM authorPayoutReviews r LEFT JOIN authorPayoutEvents terminal ON terminal.reviewId=r.id AND terminal.stage='terminal'
        LEFT JOIN authorPayoutEvents approval ON approval.reviewId=r.id AND approval.stage='approval'
        WHERE r.authorUserId IN (${ids}) AND terminal.reviewId IS NULL GROUP BY r.authorUserId`))[0] as unknown as {userId:number;count:number|string;reviewId:number;digest:string;approved:number|string}[];
      const activeByUser=new Map(activeRows.map(r=>[Number(r.userId),r]));
      const exportReasons=includeApproval?activeRows.filter(r=>Number(r.count)===1).map(r=>exportReason(Number(r.reviewId))):[];
      const issued=new Map<string,ExportInfo|null>();
      if(exportReasons.length){
        const logs=await tx.select({userId:adminUserAuditLogs.targetUserId,reason:adminUserAuditLogs.reason,metadata:adminUserAuditLogs.safeMetadata}).from(adminUserAuditLogs).where(and(inArray(adminUserAuditLogs.targetUserId,userIds),eq(adminUserAuditLogs.action,"view_author_bank_account"),inArray(adminUserAuditLogs.reason,exportReasons)));
        for(const log of logs){const k=log.userId+":"+log.reason;issued.set(k,issued.has(k)?null:exportInfo(log.metadata));}
      }
      for(const author of authors){
        const p=all.get(author.userId)!,review=activeByUser.get(author.userId),blockers=[...p.blockers];
        if(guarded.has(author.userId))blockers.push("ACCOUNT_MERGE_GUARD");
        if(review&&Number(review.count)>1)blockers.push("MULTIPLE_ACTIVE_REVIEWS");
        if(review&&review.digest!==p.digest)blockers.push("PAYOUT_REVIEW_STALE");
        const partial=blockers.includes("PAYOUT_BATCH_LIMIT");
        const row:ResolutionRow&{approval?:ApprovalRow}=resolvePayoutRow({...author,amountSatang:partial?null:p.amountSatang,unpaidCount:p.receipts.length,status:partial?"held":centerStatus(p.amountSatang,p.eligibility.status,blockers),blockers,activeStatus:review?(Number(review.approved)?"approved":"reviewed"):null},p.eligibility.status,unsettled.get(author.userId)??0);
        if(includeApproval){
          const reviewId=review&&Number(review.count)===1?Number(review.reviewId):null;
          const key=reviewId===null?"":author.userId+":"+exportReason(reviewId);
          const exported=issued.has(key);
          const approvalStatus=blockers.length?"held":exported?"exported":review?Number(review.approved)?"approved":"reviewed":"review";
          const {resolution,...base}=row;
          row.approval={...base,approvalStatus,expectedDigest:blockers.length?null:p.digest,reviewId,bankName:guarded.has(author.userId)?null:p.bank?.bankName??null,bankLast4:guarded.has(author.userId)?null:p.bank?.last4??null,bankRevision:guarded.has(author.userId)?null:p.bank?.revision??null,exported,exportInfo:issued.get(key)??null};
        }
        rows.push(row);
      }
    }
    return {scopeExceeded:false as const,limit:PAYOUT_CENTER_LIMIT,rows,summary:summarizeCenter(rows),schedule,policyEnabled};
  },true);
}

export async function center(actor:number){
 const d=await centerSnapshot(actor,false);
 return {...d,rows:d.rows.map(({approval,...row})=>row)};
}
export async function approvalQueue(actor:number){
 const d=await centerSnapshot(actor,true);
 return {scopeExceeded:d.scopeExceeded,limit:d.limit,policyEnabled:d.policyEnabled,schedule:d.schedule,rows:d.rows.map(r=>r.approval!)};
}
// Verify the whole issued batch, not merely one surviving row. The audit
// manifest binds every approved review, bank revision and exact satang amount.
// A terminal/removed author, changed digest, blocker, day, or disabled flag
// makes verification fail closed. This is a point-in-time check, not a transfer.
export async function validateExport(actor:number,exportId:string){
 const d=await approvalQueue(actor);
 const rows=d.rows.filter(r=>r.exportInfo?.exportId===exportId),first=rows[0]?.exportInfo;
 const invalid=(reason:string)=>({valid:false as const,reason,exportId,count:rows.length,businessDate:d.schedule.businessDate});
 if(d.scopeExceeded)return invalid("PAYOUT_CENTER_LIMIT");
 if(!d.policyEnabled)return invalid("PAYOUT_POLICY_DISABLED");
 if(!first)return invalid("PAYOUT_EXPORT_NOT_CURRENT");
 if(!d.schedule.isPayoutDay||first.businessDate!==d.schedule.businessDate)return invalid("PAYOUT_EXPORT_EXPIRED");
 if(rows.length!==first.batchCount||rows.some(r=>r.approvalStatus!=="exported"||r.activeStatus!=="approved"||r.blockers.length||r.reviewId===null||r.expectedDigest===null||r.bankRevision===null||r.amountSatang===null||r.exportInfo?.manifestDigest!==first.manifestDigest||r.exportInfo?.batchCount!==first.batchCount||r.exportInfo?.businessDate!==first.businessDate))return invalid("PAYOUT_EXPORT_STALE");
 const current=exportManifestDigest(rows.map(r=>({userId:r.userId,reviewId:r.reviewId!,digest:r.expectedDigest!,bankRevision:r.bankRevision!,amountSatang:r.amountSatang!})));
 if(current!==first.manifestDigest)return invalid("PAYOUT_EXPORT_STALE");
 return {valid:true as const,reason:null,exportId,count:rows.length,businessDate:d.schedule.businessDate,totalSatang:rows.reduce((n,r)=>n+BigInt(r.amountSatang!),BigInt(0)).toString()};
}
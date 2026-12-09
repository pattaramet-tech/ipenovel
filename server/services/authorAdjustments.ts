import {and,asc,desc,eq,inArray,lt,or} from "drizzle-orm";
import {TRPCError} from "@trpc/server";
import {authorEarningsLedger as ledger,authorEarningsReversals,authorAdjustmentEvents,authorAdjustmentLines,authorAdjustmentClaims,orders,orderItems,payments,purchases,episodePurchases,walletTransactions,pointsTransactions,packageUpgradeCreditItems,packageUpgrades} from "../../drizzle/schema";
import * as db from "../db";
import {allocateEarningsOrder,earningsPeriod,splitEarnings} from "./authorEarningsDomain";
import {satang} from "./financialAnalyticsDomain";
import {allocateEarnedPoints,planAdjustment,type AdjustmentInput,type AdjustmentMove,type AdjustmentSale} from "./authorAdjustmentDomain";
import {digest} from "./authorSettlementDomain";
import {retryEarningsDeadlock} from "./earningsDeadlockRetry";

type DB=NonNullable<Awaited<ReturnType<typeof db.getDb>>>;
type Tx=Parameters<Parameters<DB["transaction"]>[0]>[0];
type Line=typeof ledger.$inferSelect;
const MAX=200;
const B=BigInt;
const sum=(values:string[])=>values.reduce((a,b)=>a+B(b),B(0));
const amount=(v:unknown)=>String(satang(v));
function conflict(message:string):never{throw new TRPCError({code:"CONFLICT",message});}
async function database(){await db.assertDatabaseAvailable();const conn=await db.getDb();if(!conn)throw new TRPCError({code:"SERVICE_UNAVAILABLE"});return conn;}
async function lockUsers(tx:Tx,actor:number,ids:number[]){
 for(const id of Array.from(new Set([actor,...ids])).sort((a,b)=>a-b)){
   const u=await db.lockUserRowForUpdate(id,tx);
   if(!u||id===actor&&u.role!=="admin")throw new TRPCError({code:"FORBIDDEN"});
   await db.assertAccountMergeClassifiedMutationAllowed(id, tx);
 }
}
function canonical(input:AdjustmentInput){return {...input,lines:[...input.lines].sort((a,b)=>a.ledgerId-b.ledgerId),walletRefundIds:[...input.walletRefundIds].sort((a,b)=>a-b),pointRefundIds:[...input.pointRefundIds].sort((a,b)=>a-b),pointClawbackIds:[...input.pointClawbackIds].sort((a,b)=>a-b)};}
async function group(tx:Tx,input:AdjustmentInput){
 const [first]=await tx.select().from(ledger).where(eq(ledger.id,input.lines[0].ledgerId));
 if(!first)conflict("SOURCE_NOT_FOUND");
 const isOrder=first.sourceType==="order_item";
 if(isOrder&&first.orderId===null||!isOrder&&first.walletTransactionId===null)conflict("SOURCE_UNVERIFIED");
 const rows=await tx.select().from(ledger).where(isOrder?eq(ledger.orderId,first.orderId!):eq(ledger.walletTransactionId,first.walletTransactionId!)).orderBy(asc(ledger.id)).limit(MAX+1);
 if(!rows.length||rows.length>MAX||rows.some(l=>l.sourceType!==first.sourceType||l.attribution!=="author"&&l.attribution!=="platform"||(l.attribution==="author")!==(l.authorUserId!==null)))conflict("SOURCE_UNVERIFIED");
 const [order]=isOrder?await tx.select().from(orders).where(eq(orders.id,first.orderId!)):[];
 const [debit]=first.walletTransactionId===null?[]:await tx.select().from(walletTransactions).where(eq(walletTransactions.id,first.walletTransactionId));
 const buyer=isOrder?order?.userId:debit?.userId;
 if(buyer==null)conflict("SOURCE_UNVERIFIED");
 return {rows,first,isOrder,order,debit,buyer,ref:isOrder?first.orderId!:first.episodeId,refType:isOrder?"order":"episode_purchase"};
}
async function pointDelta(tx:Tx,p:typeof pointsTransactions.$inferSelect,delta:number){
 const [prev]=await tx.select({balanceAfter:pointsTransactions.balanceAfter}).from(pointsTransactions).where(and(eq(pointsTransactions.userId,p.userId),or(lt(pointsTransactions.createdAt,p.createdAt),and(eq(pointsTransactions.createdAt,p.createdAt),lt(pointsTransactions.id,p.id))))).orderBy(desc(pointsTransactions.createdAt),desc(pointsTransactions.id)).limit(1);
 const before=satang(prev?.balanceAfter??"0"),after=satang(p.balanceAfter);
 return before>=0&&after>=0&&after-before===delta;
}
async function sourcePlan(tx:Tx,actor:number,input:AdjustmentInput,g:Awaited<ReturnType<typeof group>>,now:Date){
 const {rows,first,isOrder,order,debit,buyer,ref,refType}=g,ids=rows.map(l=>l.id);
 if(rows.some(l=>l.methodology!=="prospective-v1"||l.recognizedAt>now||l.authorSatang!==splitEarnings(Number(l.grossSatang),Number(l.couponSatang),Number(l.pointsSatang),l.shareBps).authorSatang))conflict("SOURCE_UNVERIFIED");
 const oldReversals=await tx.select({id:authorEarningsReversals.ledgerId}).from(authorEarningsReversals).where(inArray(authorEarningsReversals.ledgerId,ids)).limit(1);
 if(oldReversals.length)conflict("LEGACY_REVERSAL_OVERLAP");
 const moves=await tx.select().from(walletTransactions).where(and(eq(walletTransactions.userId,buyer),eq(walletTransactions.referenceType,refType),eq(walletTransactions.referenceId,ref),inArray(walletTransactions.type,["debit","refund"]))).orderBy(asc(walletTransactions.id)).limit(MAX+1);
 const pts=isOrder?await tx.select().from(pointsTransactions).where(and(eq(pointsTransactions.userId,buyer),eq(pointsTransactions.referenceType,"order"),eq(pointsTransactions.referenceId,ref))).orderBy(asc(pointsTransactions.id)).limit(MAX+1):[];
 const prior=await tx.select().from(authorAdjustmentLines).where(inArray(authorAdjustmentLines.ledgerId,ids)).orderBy(asc(authorAdjustmentLines.id)).limit(MAX+1);
 if([moves,pts,prior].some(a=>a.length>MAX))conflict("ADJUSTMENT_EVIDENCE_LIMIT");
 const net=sum(rows.map(l=>l.netSatang)),points=sum(rows.map(l=>l.pointsSatang)),debits=moves.filter(m=>m.type==="debit");
 const validDebit=()=>debits.length===1&&debit?.id===debits[0].id&&B(amount(debit.amount))===net&&satang(debit.balanceBefore)-satang(debit.balanceAfter)===satang(debit.amount)&&debit.createdAt<=first.recognizedAt&&rows.every(l=>l.walletTransactionId===debit.id);
 let earn="0";
 if(isOrder){
   const [p]=await tx.select().from(payments).where(eq(payments.orderId,ref));
   const items=await tx.select().from(orderItems).where(eq(orderItems.orderId,ref)).orderBy(asc(orderItems.id)).limit(MAX+1);
   if(!order||order.status!=="approved"||order.paymentStatus!=="approved"||!p||p.status!=="approved"||!p.approvedAt||p.approvedAt>now||!["manual","auto","wallet"].includes(p.approvalSource??"")||items.length>MAX)conflict("SOURCE_UNVERIFIED");
   if(p.approvalSource==="wallet"?(net===B(0)?!(debits.length===0&&rows.every(l=>l.walletTransactionId===null)||validDebit()):!validDebit()):debits.length!==0||rows.some(l=>l.walletTransactionId!==null))conflict("SOURCE_UNVERIFIED");
   const alloc=allocateEarningsOrder(order,items);
   if(alloc.length!==rows.length||rows.some(l=>{const a=alloc.find(x=>x.item.id===l.sourceId);return !a||l.paymentId!==p.id||l.novelId!==a.item.novelId||l.episodeId!==a.item.episodeId||l.grossSatang!==String(a.grossSatang)||l.couponSatang!==String(a.couponSatang)||l.pointsSatang!==String(a.pointsSatang)||l.netSatang!==String(a.netSatang)||+l.recognizedAt!==+p.approvedAt!;}))conflict("SOURCE_UNVERIFIED");
   const redemption=pts.filter(x=>x.type==="redeem"),awards=pts.filter(x=>x.type==="earn");
   const expectedAward=(net/B(10000))*B(100);
   if(redemption.length>1||awards.length>1||sum(redemption.map(x=>amount(x.amount)))!==points||sum(awards.map(x=>amount(x.amount)))!==expectedAward)conflict("POINT_ORIGINAL_EVIDENCE_UNVERIFIED");
   for(const x of [...redemption,...awards]){
     const n=satang(x.amount);if(n<=0||x.createdAt>now||!await pointDelta(tx,x,x.type==="redeem"?-n:n))conflict("POINT_ORIGINAL_EVIDENCE_UNVERIFIED");
   }
   earn=String(expectedAward);
   const [upgrade]=await tx.select({id:packageUpgrades.id}).from(packageUpgrades).where(eq(packageUpgrades.orderId,ref)).limit(1);
   if(upgrade)conflict("UPGRADE_CREDIT_REVIEW_REQUIRED");
 }else if(rows.length!==1||!validDebit()||points!==B(0)||first.grossSatang!==first.netSatang||first.couponSatang!=="0")conflict("SOURCE_UNVERIFIED");
 const awardAllocation=allocateEarnedPoints(earn,rows);
 const sales:AdjustmentSale[]=[];
 for(const l of rows){
   if(!input.lines.some(x=>x.ledgerId===l.id))continue;
   const [credit]=await tx.select({id:packageUpgradeCreditItems.id}).from(packageUpgradeCreditItems).where(and(eq(packageUpgradeCreditItems.source,isOrder?"approved_order":"wallet_purchase"),eq(packageUpgradeCreditItems.sourceRefId,l.sourceId))).limit(1);
   if(credit)conflict("UPGRADE_CREDIT_REVIEW_REQUIRED");
   let active=false;
   if(isOrder){
     const [grant]=await tx.select().from(purchases).where(and(eq(purchases.userId,buyer),eq(purchases.episodeId,l.episodeId)));
     if(grant&&(grant.orderId!==ref||grant.novelId!==l.novelId))conflict("ENTITLEMENT_SOURCE_AMBIGUOUS");
     active=!!grant;
   }else{
     const [grant]=await tx.select().from(episodePurchases).where(and(eq(episodePurchases.userId,buyer),eq(episodePurchases.episodeId,l.episodeId)));
     if(grant&&(grant.id!==l.sourceId||grant.walletTransactionId!==debit?.id||grant.novelId!==l.novelId||amount(grant.pricePaid)!==l.netSatang))conflict("ENTITLEMENT_SOURCE_AMBIGUOUS");
     active=!!grant;
   }
   // Do not perform cancellation. The original grant must already have been removed,
   // and the admin supplies an independently reviewed evidence hash for that operation.
   sales.push({...l,earnedPointHundredths:awardAllocation.get(l.id)!,cancelledEvidence:!active});
 }
 const refunds=moves.filter(m=>m.type==="refund");
 const pointRefunds=pts.filter(p=>p.type==="refund"),clawbacks=pts.filter(p=>p.type==="adjust"&&satang(p.amount)<0);
 if(pts.some(p=>p.type==="adjust"&&satang(p.amount)>=0))conflict("POINT_ADJUSTMENT_AMBIGUOUS");
 if(sum(refunds.map(r=>amount(r.amount)))>net||sum(pointRefunds.map(r=>amount(r.amount)))>points||sum(clawbacks.map(r=>String(-satang(r.amount))))>B(earn))conflict("OBSERVED_OVER_REFUND");
 const evidence:AdjustmentMove[]=[];
 const validAt=(d:Date)=>d>=first.recognizedAt&&d<=now;
 for(const r of refunds){
   const [claim]=await tx.select({id:authorAdjustmentClaims.id}).from(authorAdjustmentClaims).where(eq(authorAdjustmentClaims.walletTransactionId,r.id));
   const n=satang(r.amount);
   if(n<=0||!validAt(r.createdAt)||satang(r.balanceAfter)-satang(r.balanceBefore)!==n)conflict("WALLET_REFUND_EVIDENCE_UNVERIFIED");
   evidence.push({kind:"wallet",id:r.id,amount:String(n),verified:true,claimed:!!claim});
 }
 for(const r of [...pointRefunds,...clawbacks]){
   const [claim]=await tx.select({id:authorAdjustmentClaims.id}).from(authorAdjustmentClaims).where(eq(authorAdjustmentClaims.pointsTransactionId,r.id));
   const delta=satang(r.amount),n=Math.abs(delta);
   if(!validAt(r.createdAt)||n<=0||r.type==="refund"&&delta<0||!await pointDelta(tx,r,delta))conflict("POINT_REFUND_EVIDENCE_UNVERIFIED");
   evidence.push({kind:r.type==="refund"?"points_refund":"points_clawback",id:r.id,amount:String(n),verified:true,claimed:!!claim});
 }
 let result:ReturnType<typeof planAdjustment>;
 try{result=planAdjustment(input,sales,prior,evidence);}catch(e){conflict(e instanceof Error?e.message:"ADJUSTMENT_INVALID");}
 const periodStart=earningsPeriod(now);
 return {...result,periodStart,digest:digest({actor,periodStart,result,source:rows,prior,evidence,sales:sales.map(s=>({id:s.id,cancelledEvidence:s.cancelledEvidence,earnedPointHundredths:s.earnedPointHundredths}))}),payoutReady:false as const};
}
async function processAdjustment(actor:number,manifest:AdjustmentInput,expectedDigest?:string){
 const conn=await database(),input=canonical(manifest),requestDigest=digest({actor,input});
 return retryEarningsDeadlock(()=>conn.transaction(async tx=>{
   await db.lockAdminRoleRows(tx);
   // Verify current actor before touching source evidence.
   if((await db.lockUserRowForUpdate(actor,tx))?.role!=="admin")throw new TRPCError({code:"FORBIDDEN"});
   await db.assertAccountMergeClassifiedMutationAllowed(actor,tx);
   const [saved]=await tx.select().from(authorAdjustmentEvents).where(eq(authorAdjustmentEvents.requestDigest,requestDigest));
   if(saved){
     if(expectedDigest!==undefined&&saved.planDigest!==expectedDigest)conflict("ADJUSTMENT_PREVIEW_CHANGED");
     return {eventId:saved.id,replayed:true,plan:null,payoutReady:false as const};
   }
   const initial=await group(tx,input);
   await lockUsers(tx,actor,[initial.buyer,...initial.rows.flatMap(l=>l.authorUserId===null?[]:[l.authorUserId])]);
   const g=await group(tx,input);
   if(digest(g)!==digest(initial))conflict("ADJUSTMENT_SOURCE_CHANGED");
   const now=new Date(),plan=await sourcePlan(tx,actor,input,g,now);
   if(expectedDigest===undefined)return {eventId:null,replayed:false,plan,payoutReady:false as const};
   if(expectedDigest!==plan.digest)conflict("ADJUSTMENT_PREVIEW_CHANGED");
   const [{id}]=await tx.insert(authorAdjustmentEvents).values({actorAdminId:actor,kind:plan.kind,policy:plan.policy,requestDigest,planDigest:plan.digest,evidenceSha256:plan.evidenceSha256,reason:plan.reason,periodStart:plan.periodStart,recognizedAt:now}).$returningId();
   await tx.insert(authorAdjustmentLines).values(plan.lines.map(({authorUserId,couponRestoredSatang,...l})=>({...l,eventId:id})));
   if(plan.evidence.length)await tx.insert(authorAdjustmentClaims).values(plan.evidence.map(e=>({eventId:id,kind:e.kind,amount:e.amount,walletTransactionId:e.kind==="wallet"?e.id:null,pointsTransactionId:e.kind==="wallet"?null:e.id})));
   return {eventId:id,replayed:false,plan,payoutReady:false as const};
 },{isolationLevel:"read committed"}));
}
export const previewAdjustment=(actor:number,input:AdjustmentInput)=>processAdjustment(actor,input);
export const recordAdjustment=(actor:number,input:AdjustmentInput,expectedDigest:string)=>processAdjustment(actor,input,expectedDigest);

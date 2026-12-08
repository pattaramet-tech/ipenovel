import {sql} from "drizzle-orm";
import {TRPCError} from "@trpc/server";
import * as db from "../db";
import {bahtInputToSatang} from "../../shared/authorPayoutDomain";
import {reconcileOpeningBalance,type OpeningBalanceInput,type OpeningSourceAudit} from "./authorOpeningBalanceDomain";
type DB=NonNullable<Awaited<ReturnType<typeof db.getDb>>>;
type Tx=Parameters<Parameters<DB["transaction"]>[0]>[0];
type RawSource={id:number;grossBaht:string;recognizedEpoch:string|number|null;verified:number|string;captured:number|string;duplicateEntitlement:number|string;refund:number|string};
function fromRaw(sourceType:OpeningSourceAudit["sourceType"],r:RawSource):OpeningSourceAudit{
  const epoch=r.recognizedEpoch===null?NaN:Number(r.recognizedEpoch);
  return {sourceType,sourceId:r.id,grossSatang:bahtInputToSatang(String(r.grossBaht)),recognizedAt:Number.isFinite(epoch)&&epoch>0?new Date(epoch*1000).toISOString():null,verified:Number(r.verified)===1,captured:Number(r.captured)===1,duplicateEntitlement:Number(r.duplicateEntitlement)===1,refund:Number(r.refund)===1};
}
async function sourceRows(tx:Tx,input:OpeningBalanceInput){
  const orderIds=input.sales.filter(s=>s.sourceType==="order_item").map(s=>s.sourceId),chapterIds=input.sales.filter(s=>s.sourceType==="wallet_chapter").map(s=>s.sourceId);
  const result:OpeningSourceAudit[]=[];
  if(orderIds.length){
    const [rows]=await tx.execute(sql`SELECT i.id,i.unitPrice AS grossBaht,UNIX_TIMESTAMP(p.approvedAt) AS recognizedEpoch,
      (o.status='approved' AND o.paymentStatus='approved' AND o.userId IS NOT NULL AND p.status='approved' AND p.approvedAt IS NOT NULL AND p.approvalSource IN ('manual','auto','wallet')
      AND i.unitPrice>=0 AND i.finalPrice>=0 AND i.finalPrice<=i.unitPrice
      AND EXISTS(SELECT 1 FROM purchases g WHERE g.orderId=o.id AND g.userId=o.userId AND g.novelId=i.novelId AND g.episodeId=i.episodeId)
      AND (CASE WHEN p.approvalSource='wallet' THEN
        ((o.totalAmount=0 AND NOT EXISTS(SELECT 1 FROM walletTransactions d WHERE d.userId=o.userId AND d.referenceType='order' AND d.referenceId=o.id AND d.type='debit'))
         OR (SELECT COUNT(*) FROM walletTransactions d WHERE d.userId=o.userId AND d.referenceType='order' AND d.referenceId=o.id AND d.type='debit')=1
          AND EXISTS(SELECT 1 FROM walletTransactions d WHERE d.userId=o.userId AND d.referenceType='order' AND d.referenceId=o.id AND d.type='debit' AND d.amount=o.totalAmount AND d.balanceBefore-d.balanceAfter=d.amount))
        ELSE NOT EXISTS(SELECT 1 FROM walletTransactions d WHERE d.userId=o.userId AND d.referenceType='order' AND d.referenceId=o.id AND d.type='debit') END)) AS verified,
      EXISTS(SELECT 1 FROM authorEarningsLedger l WHERE l.orderId=i.orderId OR (l.sourceType='order_item' AND l.sourceId=i.id)) AS captured,
      EXISTS(SELECT 1 FROM episodePurchases e WHERE e.userId=o.userId AND e.episodeId=i.episodeId) AS duplicateEntitlement,
      (EXISTS(SELECT 1 FROM walletTransactions w WHERE w.userId=o.userId AND w.type='refund' AND w.referenceType='order' AND w.referenceId=o.id)
      OR EXISTS(SELECT 1 FROM pointsTransactions w WHERE w.userId=o.userId AND w.type='refund' AND w.referenceType='order' AND w.referenceId=o.id)) AS refund
      FROM orderItems i LEFT JOIN orders o ON o.id=i.orderId LEFT JOIN payments p ON p.orderId=o.id
      WHERE i.id IN (${sql.join(orderIds.map(id=>sql`${id}`),sql`,`)})`);
    result.push(...(rows as unknown as RawSource[]).map(r=>fromRaw("order_item",r)));
  }
  if(chapterIds.length){
    const [rows]=await tx.execute(sql`SELECT e.id,e.pricePaid AS grossBaht,UNIX_TIMESTAMP(e.purchasedAt) AS recognizedEpoch,
      (e.pricePaid>0 AND d.id IS NOT NULL AND d.userId=e.userId AND d.type='debit' AND d.referenceType='episode_purchase' AND d.referenceId=e.episodeId AND d.amount=e.pricePaid AND d.balanceBefore-d.balanceAfter=d.amount AND d.createdAt<=e.purchasedAt) AS verified,
      EXISTS(SELECT 1 FROM authorEarningsLedger l WHERE (l.sourceType='wallet_chapter' AND l.sourceId=e.id) OR (d.id IS NOT NULL AND l.walletTransactionId=d.id)) AS captured,
      (EXISTS(SELECT 1 FROM purchases g JOIN orders o ON o.id=g.orderId WHERE g.userId=e.userId AND g.episodeId=e.episodeId AND o.status='approved' AND o.paymentStatus='approved')
      OR EXISTS(SELECT 1 FROM episodePurchases e2 WHERE e2.walletTransactionId=e.walletTransactionId AND e2.id<>e.id)) AS duplicateEntitlement,
      EXISTS(SELECT 1 FROM walletTransactions w WHERE w.userId=e.userId AND w.type='refund' AND w.referenceType='episode_purchase' AND w.referenceId=e.episodeId) AS refund
      FROM episodePurchases e LEFT JOIN walletTransactions d ON d.id=e.walletTransactionId WHERE e.id IN (${sql.join(chapterIds.map(id=>sql`${id}`),sql`,`)})`);
    result.push(...(rows as unknown as RawSource[]).map(r=>fromRaw("wallet_chapter",r)));
  }
  return result;
}
// A read-only draft. No current novel ownership/rate reconstruction and no write to financial tables.
export async function previewHistoricalOpeningBalance(actorAdminId:number,authorUserId:number,input:OpeningBalanceInput){
  await db.assertDatabaseAvailable();const conn=await db.getDb();
  if(!conn)throw new TRPCError({code:"SERVICE_UNAVAILABLE"});
  return conn.transaction(async tx=>{
    await db.lockAdminRoleRows(tx);
    for(const id of Array.from(new Set([actorAdminId,authorUserId])).sort((a,b)=>a-b)){
      const row=await db.lockUserRowForUpdate(id,tx);
      if(id===actorAdminId&&row?.role!=="admin")throw new TRPCError({code:"FORBIDDEN"});
      if(id===authorUserId&&row?.role!=="author")throw new TRPCError({code:"NOT_FOUND"});
      await db.assertAccountMergeClassifiedMutationAllowed(id,tx);
    }
    const audit=await sourceRows(tx,input);
    const refs=input.priorTransfers.map(t=>t.reference);
    const recorded:string[]=refs.length?((await tx.execute(sql`SELECT externalReference FROM authorPayoutEvents WHERE externalReference IN (${sql.join(refs.map(ref=>sql`${ref}`),sql`,`)})`))[0] as unknown as {externalReference:string}[]).map(r=>r.externalReference):[];
    return reconcileOpeningBalance(input,authorUserId,actorAdminId,audit,recorded,new Date());
  });
}

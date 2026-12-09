import {and,asc,eq,isNull,lte,sql} from "drizzle-orm";
import {authorAdjustmentLines,authorAdjustmentEvents,authorAdjustmentSettlementEntries,authorEarningsLedger,authorSettlements} from "../../drizzle/schema";
import type * as db from "../db";
type DB=NonNullable<Awaited<ReturnType<typeof db.getDb>>>;
type Tx=Parameters<Parameters<DB["transaction"]>[0]>[0];
export const effectiveSettlementAmount=sql<string>`CAST((authorSettlements.settledAuthorSatang-COALESCE((SELECT SUM(a.authorReversalSatang) FROM authorAdjustmentSettlementEntries m JOIN authorAdjustmentLines a ON a.id=m.lineId WHERE m.settlementId=authorSettlements.id),0)) AS CHAR)`;
// Claim matches the same source group, even if the refund was allocated to
// a different item of a multi-author order. Never clear a mismatched movement.
export const walletClaimMatch=sql`NOT EXISTS(SELECT 1 FROM authorAdjustmentClaims ac JOIN authorAdjustmentLines al ON al.eventId=ac.eventId JOIN authorEarningsLedger sl ON sl.id=al.ledgerId WHERE ac.walletTransactionId=r.id AND ac.kind='wallet' AND ac.amount=r.amount*100 AND (sl.id=l.id OR (l.sourceType='order_item' AND sl.sourceType='order_item' AND sl.orderId=l.orderId)))`;
export const pointClaimMatch=sql`NOT EXISTS(SELECT 1 FROM authorAdjustmentClaims ac JOIN authorAdjustmentLines al ON al.eventId=ac.eventId JOIN authorEarningsLedger sl ON sl.id=al.ledgerId WHERE ac.pointsTransactionId=p.id AND ac.kind=CASE WHEN p.type='refund' THEN 'points_refund' ELSE 'points_clawback' END AND ac.amount=ABS(p.amount)*100 AND sl.sourceType='order_item' AND sl.orderId=l.orderId)`;
export async function unallocatedAdjustments(tx:Tx,authorId:number,period:string,limit:number){
 return tx.select({line:authorAdjustmentLines,periodStart:authorAdjustmentEvents.periodStart}).from(authorAdjustmentLines).innerJoin(authorAdjustmentEvents,eq(authorAdjustmentEvents.id,authorAdjustmentLines.eventId)).innerJoin(authorEarningsLedger,eq(authorEarningsLedger.id,authorAdjustmentLines.ledgerId)).leftJoin(authorAdjustmentSettlementEntries,eq(authorAdjustmentSettlementEntries.lineId,authorAdjustmentLines.id)).where(and(eq(authorEarningsLedger.authorUserId,authorId),eq(authorEarningsLedger.attribution,"author"),lte(authorAdjustmentEvents.periodStart,period),isNull(authorAdjustmentSettlementEntries.lineId))).orderBy(asc(authorAdjustmentLines.id)).limit(limit);
}
type Row=typeof authorAdjustmentLines.$inferSelect;
export function adjustmentTotals(rows:Row[]){
 const sum=(key:"cashSatang"|"authorReversalSatang"|"websiteReversalSatang"|"pointReturnHundredths"|"pointClawbackHundredths")=>rows.reduce((n,l)=>n+BigInt(l[key]),BigInt(0)).toString();
 return {adjustmentCount:rows.length,adjustmentCashSatang:sum("cashSatang"),adjustmentAuthorSatang:sum("authorReversalSatang"),adjustmentWebsiteSatang:sum("websiteReversalSatang"),adjustmentPointReturnHundredths:sum("pointReturnHundredths"),adjustmentPointClawbackHundredths:sum("pointClawbackHundredths")};
}
export async function effectiveReceipt(tx:Tx,receipt:typeof authorSettlements.$inferSelect){
 // Receipt membership is immutable once closed. Existing receipts get no new rows.
 const [r]=await tx.select({count:sql<number>`COUNT(*)`,cash:sql<string>`COALESCE(SUM(${authorAdjustmentLines.cashSatang}),0)`,author:sql<string>`COALESCE(SUM(${authorAdjustmentLines.authorReversalSatang}),0)`,website:sql<string>`COALESCE(SUM(${authorAdjustmentLines.websiteReversalSatang}),0)`,returned:sql<string>`COALESCE(SUM(${authorAdjustmentLines.pointReturnHundredths}),0)`,clawed:sql<string>`COALESCE(SUM(${authorAdjustmentLines.pointClawbackHundredths}),0)`}).from(authorAdjustmentSettlementEntries).innerJoin(authorAdjustmentLines,eq(authorAdjustmentLines.id,authorAdjustmentSettlementEntries.lineId)).where(eq(authorAdjustmentSettlementEntries.settlementId,receipt.id));
 return {...receipt,adjustmentCount:Number(r.count),adjustmentCashSatang:String(r.cash),adjustmentAuthorSatang:String(r.author),adjustmentWebsiteSatang:String(r.website),adjustmentPointReturnHundredths:String(r.returned),adjustmentPointClawbackHundredths:String(r.clawed),effectiveSettledAuthorSatang:String(BigInt(receipt.settledAuthorSatang)-BigInt(r.author))};
}

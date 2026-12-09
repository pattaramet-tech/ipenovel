import {and,desc,eq,gt,lt,sql} from "drizzle-orm";
import {TRPCError} from "@trpc/server";
import {authorEarningsLedger as ledger,authorSettlements,authorRevenueRateChanges} from "../../drizzle/schema";
import * as db from "../db";
import {earningsPeriod} from "./authorEarningsDomain";
import {periodEnd} from "./authorSettlementDomain";
import {effectiveSettlementAmount} from "./authorAdjustmentSettlement";
import {resolveAuthorRevenueRate} from "./authorRevenueRates";
import {authorRateDate,nextAuthorRateDate} from "./authorRevenueRatePolicy";

type DB=NonNullable<Awaited<ReturnType<typeof db.getDb>>>;
type Tx=Parameters<Parameters<DB["transaction"]>[0]>[0];
type Input={periodStart?:string};
const ZERO="0";
const PAGE=20;
async function own<T>(accountId:number,run:(tx:Tx,now:Date)=>Promise<T>){
  await db.assertDatabaseAvailable();
  const conn=await db.getDb();
  if(!conn)throw new TRPCError({code:"SERVICE_UNAVAILABLE"});
  return conn.transaction(async tx=>{
    if((await db.lockUserRowForUpdate(accountId,tx))?.role!=="author")throw new TRPCError({code:"FORBIDDEN"});
    await db.assertAccountMergeClassifiedMutationAllowed(accountId,tx);
    return run(tx,new Date());
  });
}
function period(input:Input,now:Date){
  const current=earningsPeriod(now),start=input.periodStart??current;
  try{periodEnd(start);}catch{throw new TRPCError({code:"BAD_REQUEST",message:"INVALID_PERIOD"});}
  if(start>current)throw new TRPCError({code:"BAD_REQUEST",message:"FUTURE_PERIOD"});
  return start;
}
// Two event streams, each scoped using the immutable author snapshot.
// Reversals are recognized in their own period, not the original sale period.
function events(accountId:number,start:string,novelId?:number,afterId?:number){
  const scope=sql`l.authorUserId=${accountId} AND l.attribution='author'
    ${novelId===undefined?sql``:sql` AND l.novelId=${novelId}`}
    ${afterId===undefined?sql``:sql` AND l.novelId>${afterId}`}`;
  return sql`SELECT l.novelId,l.episodeId,l.sourceType,1 AS saleCount,0 AS reversalCount,
      l.grossSatang,l.couponSatang,l.pointsSatang,l.netSatang,l.authorSatang,
      0 AS refundSatang,0 AS reversedAuthorSatang
    FROM authorEarningsLedger l WHERE ${scope} AND l.periodStart=${start}
    UNION ALL
    SELECT l.novelId,l.episodeId,l.sourceType,0,1,0,0,0,0,0,r.refundSatang,r.authorSatang
    FROM authorEarningsLedger l INNER JOIN authorEarningsReversals r ON r.ledgerId=l.id
    WHERE ${scope} AND r.periodStart=${start}
    UNION ALL
    SELECT l.novelId,l.episodeId,l.sourceType,0,1,0,0,0,0,0,a.cashSatang,a.authorReversalSatang
    FROM authorEarningsLedger l JOIN authorAdjustmentLines a ON a.ledgerId=l.id JOIN authorAdjustmentEvents e ON e.id=a.eventId
    WHERE ${scope} AND e.periodStart=${start}`;
}
const aggregate=sql`COALESCE(SUM(saleCount),0) AS saleCount,COALESCE(SUM(reversalCount),0) AS reversalCount,
  COALESCE(SUM(grossSatang),0) AS grossSatang,COALESCE(SUM(couponSatang),0) AS couponSatang,
  COALESCE(SUM(pointsSatang),0) AS pointsSatang,COALESCE(SUM(netSatang),0) AS netSatang,
  COALESCE(SUM(authorSatang),0) AS authorSatang,COALESCE(SUM(refundSatang),0) AS refundSatang,
  COALESCE(SUM(reversedAuthorSatang),0) AS reversedAuthorSatang`;
type RawMoney={saleCount:string|number;reversalCount:string|number;grossSatang:string;couponSatang:string;pointsSatang:string;netSatang:string;authorSatang:string;refundSatang:string;reversedAuthorSatang:string};
function money(r:RawMoney){
  const fields={grossSatang:String(r.grossSatang),couponSatang:String(r.couponSatang),pointsSatang:String(r.pointsSatang),netSatang:String(r.netSatang),authorSatang:String(r.authorSatang),refundSatang:String(r.refundSatang),reversedAuthorSatang:String(r.reversedAuthorSatang)};
  return {...fields,saleCount:Number(r.saleCount),reversalCount:Number(r.reversalCount),
    recognizedAuthorSatang:(BigInt(fields.authorSatang)-BigInt(fields.reversedAuthorSatang)).toString()};
}
function rows<T>(result:unknown):T[]{return (result as [T[],unknown])[0];}
export function getAuthorDashboard(accountId:number,input:Input){
  return own(accountId,async(tx,now)=>{
    const start=period(input,now);
    const [total]=rows<RawMoney>(await tx.execute(sql`SELECT ${aggregate} FROM (${events(accountId,start)}) e`));
    const bySource=rows<RawMoney&{sourceType:"order_item"|"wallet_chapter"}>(await tx.execute(sql`SELECT sourceType,${aggregate} FROM (${events(accountId,start)}) e GROUP BY sourceType ORDER BY sourceType`));
    const [first]=await tx.select({periodStart:ledger.periodStart}).from(ledger).where(and(eq(ledger.authorUserId,accountId),eq(ledger.attribution,"author"))).orderBy(ledger.periodStart,ledger.id).limit(1);
    const [closed]=await tx.select({id:authorSettlements.id,settledAuthorSatang:effectiveSettlementAmount,closedAt:authorSettlements.closedAt}).from(authorSettlements).where(and(eq(authorSettlements.authorUserId,accountId),eq(authorSettlements.periodStart,start)));
    const [allClosed]=await tx.select({total:sql<string>`COALESCE(SUM(CAST(${effectiveSettlementAmount} AS DECIMAL(22,0))),0)`}).from(authorSettlements).where(eq(authorSettlements.authorUserId,accountId));
    const current=await resolveAuthorRevenueRate(tx,accountId,now);
    const [pending]=await tx.select({shareBps:authorRevenueRateChanges.shareBps,effectiveDate:authorRevenueRateChanges.effectiveDate}).from(authorRevenueRateChanges).where(and(eq(authorRevenueRateChanges.userId,accountId),gt(authorRevenueRateChanges.effectiveDate,authorRateDate(now)))).orderBy(desc(authorRevenueRateChanges.effectiveDate),desc(authorRevenueRateChanges.id)).limit(1);
    return {accountId,periodStart:start,periodEnd:periodEnd(start),currentPeriod:earningsPeriod(now),firstCapturedPeriod:first?.periodStart??null,
      coverage:"prospective_only" as const,payoutReady:false as const,totals:money(total),bySource:bySource.map(r=>({sourceType:r.sourceType,...money(r)})),
      closed:closed??null,closedTotalSatang:String(allClosed?.total??ZERO),
      rate:{current:{shareBps:current.shareBps,effectiveDate:current.effectiveDate},next:pending??{shareBps:current.shareBps,effectiveDate:nextAuthorRateDate(now)}}};
  });
}
export function getAuthorNovelAnalytics(accountId:number,input:Input&{afterId?:number;novelId?:number}){
  return own(accountId,async(tx,now)=>{
    const start=period(input,now);
    // Historical IDs remain visible, but current private titles are scoped
    // to current ownership. Never join episode content or buyer records.
    const isDetail=input.novelId!==undefined;
    const key=isDetail?sql`e.episodeId`:sql`e.novelId`;
    const data=rows<RawMoney&{itemId:number;title:string|null;sourceType:string|null}>(await tx.execute(sql`
      SELECT ${key} AS itemId,MAX(${isDetail?sql`ep.title`:sql`n.title`}) AS title,${isDetail?sql`e.sourceType`:sql`NULL`} AS sourceType,${aggregate}
      FROM (${events(accountId,start,input.novelId,isDetail?undefined:input.afterId)}) e
      LEFT JOIN novels n ON n.id=e.novelId AND n.authorUserId=${accountId}
      ${isDetail?sql`LEFT JOIN episodes ep ON ep.id=e.episodeId AND ep.novelId=n.id`:sql``}
      ${isDetail&&input.afterId!==undefined?sql`WHERE e.episodeId>${input.afterId}`:sql``}
      GROUP BY ${key}${isDetail?sql`,e.sourceType`:sql``}
      ORDER BY ${key}${isDetail?sql`,e.sourceType`:sql``}
      LIMIT ${isDetail?PAGE*2+1:PAGE+1}
    `));
    // Detail grouping may have both sources for one episode. Keep pages
    // on whole episode boundaries so a source can never disappear.
    const ids=Array.from(new Set(data.map(r=>r.itemId)));
    const visible=ids.slice(0,PAGE);
    return {accountId,periodStart:start,rows:data.filter(r=>visible.includes(r.itemId)).map(r=>({id:r.itemId,title:r.title,sourceType:r.sourceType,...money(r)})),
      nextCursor:ids.length>PAGE?visible[visible.length-1]:null,payoutReady:false as const};
  });
}
export function getAuthorSettlementHistory(accountId:number,input:{beforeId?:number}){
  return own(accountId,async tx=>{
    const data=await tx.select({id:authorSettlements.id,periodStart:authorSettlements.periodStart,periodEnd:authorSettlements.periodEnd,
      saleCount:authorSettlements.saleCount,reversalCount:authorSettlements.reversalCount,lateCount:authorSettlements.lateCount,
      settledAuthorSatang:effectiveSettlementAmount,closedAt:authorSettlements.closedAt,coverage:authorSettlements.coverage})
      .from(authorSettlements).where(and(eq(authorSettlements.authorUserId,accountId),input.beforeId===undefined?undefined:lt(authorSettlements.id,input.beforeId))).orderBy(desc(authorSettlements.id)).limit(PAGE+1);
    return {accountId,rows:data.slice(0,PAGE),nextCursor:data.length>PAGE?data[PAGE-1].id:null,payoutReady:false as const};
  });
}

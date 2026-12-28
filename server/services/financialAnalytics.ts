import { sql, type SQL } from "drizzle-orm";
import type { getDb } from "../db";
import { aggregateSales, previousSalesRange, salesRange, type SalesSelection, type SalesRange, type SalesInput, type OrderFact, type TopupFact, type ChapterFact, type LedgerFact, type PointFact, type SaleItem, type MergeFact, type GiftFact } from "./financialAnalyticsDomain";

type Database=NonNullable<Awaited<ReturnType<typeof getDb>>>;
type Executor=Pick<Database,"execute">;
// Refuse an incomplete report rather than silently truncating an audit total.
const MAX_ROWS=150000;
async function rows<T>(db:Executor,statement:SQL):Promise<T[]>{
  const result=await db.execute(sql`${statement} LIMIT ${MAX_ROWS+1}`);
  const list=result[0] as unknown as T[];
  if(list.length>MAX_ROWS)throw new Error("SALES_REPORT_TOO_LARGE");
  return list;
}
function epoch(value:unknown):number|null {
  if(value===null||value===undefined)return null;
  const n=Number(value);return Number.isFinite(n)?n:null;
}
function inRange(column:SQL,r:SalesRange):SQL{
  // TIMESTAMP -> Unix epoch on the database connection. No mysql2 Date
  // interpretation or dependence on the Node/Windows timezone.
  // Numeric comparisons remain exact even on servers with DST timezones.
  return r.start===null?sql`UNIX_TIMESTAMP(${column}) < ${r.end}`:sql`UNIX_TIMESTAMP(${column}) >= ${r.start} AND UNIX_TIMESTAMP(${column}) < ${r.end}`;
}
function group<T>(values:T[],key:(v:T)=>number):Map<number,T[]>{
  const m=new Map<number,T[]>();for(const v of values){const id=key(v),a=m.get(id)??[];a.push(v);m.set(id,a);}return m;
}
type RawLedger=Omit<LedgerFact,"at">&{at:unknown};
function ledger(w:RawLedger):LedgerFact{return {...w,at:epoch(w.at)};}
const orderJoin=sql`FROM orders o LEFT JOIN payments p ON p.orderId=o.id`;
const orderApproved=sql`(o.status='approved' OR o.paymentStatus='approved' OR p.status='approved')`;
function refs(column:SQL,values:number[]):SQL{
  const ids=Array.from(new Set(values));
  if(ids.length>10000)throw new Error("SALES_REPORT_TOO_LARGE");
  return ids.length?sql`${column} IN (${sql.join(ids.map(id=>sql`${id}`),sql`, `)})`:sql`FALSE`;
}
function orderFilter(r:SalesRange,refundIds:number[]):SQL{
  return sql`${orderApproved} AND (p.approvedAt IS NULL OR (${inRange(sql`p.approvedAt`,r)}) OR (${refs(sql`o.id`,refundIds)}))`;
}
function topupFilter(r:SalesRange,creditIds:number[]):SQL{
  return sql`t.status='approved' AND (t.approvedAt IS NULL OR (${inRange(sql`t.approvedAt`,r)}) OR (${refs(sql`t.id`,creditIds)}))`;
}
function chapterFilter(r:SalesRange,refundEpisodeIds:number[]):SQL{
  return sql`ep.pricePaid <> 0 AND ((${inRange(sql`ep.purchasedAt`,r)}) OR (${inRange(sql`w.createdAt`,r)}) OR (${refs(sql`ep.episodeId`,refundEpisodeIds)}))`;
}
const ledgerFields=sql`w.id,w.userId,w.type,w.referenceType,w.referenceId,w.amount,UNIX_TIMESTAMP(w.createdAt) AS at`;

export async function loadSalesInput(db:Executor,r:SalesRange):Promise<SalesInput>{
  // Materialize in-window ledger references once. Avoid correlated
  // wallet scans for every order on MySQL (no reference-type composite index).
  const windowLedger=(await rows<RawLedger>(db,sql`SELECT ${ledgerFields} FROM walletTransactions w
    WHERE w.type IN ('debit','refund','adjust','topup_approved') AND ${inRange(sql`w.createdAt`,r)}`)).map(ledger);
  const windowPoints=(await rows<Omit<PointFact,"at">&{at:unknown;orderId:number|null}>(db,sql`
    SELECT id,userId,type,amount,referenceId AS orderId,UNIX_TIMESTAMP(createdAt) AS at
    FROM pointsTransactions WHERE type IN ('redeem','refund') AND referenceType='order' AND ${inRange(sql`createdAt`,r)}`)).map(p=>({...p,at:epoch(p.at)}));
  const movementIds=(referenceType:string,types:string[])=>windowLedger.filter(w=>types.includes(w.type)&&w.referenceType===referenceType&&w.referenceId!==null).map(w=>w.referenceId!);
  // Ordinary in-period IDs must not consume the exceptional-reference cap.
  // Fetch dated sources first; expand only for ledger entries whose source is
  // outside the date window. Reuse the expanded predicate for item/ledger joins.
  const orderSelect=sql`SELECT o.id,o.userId,o.subtotal,o.discountAmount,o.pointsDiscountAmount,o.totalAmount,o.status,o.paymentStatus,
      p.status AS paymentState,p.approvalSource AS source,UNIX_TIMESTAMP(p.approvedAt) AS at ${orderJoin}`;
  type RawOrder=Omit<OrderFact,"items"|"wallet"|"points"|"at">&{at:unknown};
  const orderRows=await rows<RawOrder>(db,sql`${orderSelect} WHERE ${orderFilter(r,[])}`);
  const orderSeen=new Set(orderRows.map(o=>o.id));
  const missingOrders=Array.from(new Set([...movementIds("order",["debit","refund"]),...windowPoints.flatMap(p=>p.orderId===null?[]:[p.orderId])])).filter(id=>!orderSeen.has(id));
  if(missingOrders.length)orderRows.push(...await rows<RawOrder>(db,sql`${orderSelect} WHERE ${orderApproved} AND ${refs(sql`o.id`,missingOrders)}`));
  if(orderRows.length>MAX_ROWS)throw new Error("SALES_REPORT_TOO_LARGE");
  const of=orderFilter(r,missingOrders),
    cf=chapterFilter(r,movementIds("episode_purchase",["refund"]));
  const items=group(await rows<SaleItem&{orderId:number}>(db,sql`
    SELECT i.id,i.orderId,i.novelId,i.episodeId,i.unitPrice,i.discountAmount,i.finalPrice
    ${orderJoin} INNER JOIN orderItems i ON i.orderId=o.id WHERE ${of}`),x=>x.orderId);
  const orderLedger=group((await rows<RawLedger>(db,sql`
    SELECT ${ledgerFields} ${orderJoin}
    INNER JOIN walletTransactions w ON w.referenceType='order' AND w.referenceId=o.id
    WHERE ${of} AND w.type IN ('debit','refund') AND UNIX_TIMESTAMP(w.createdAt) <= ${r.asOf}`)).map(ledger),w=>w.referenceId!);
  const points=group((await rows<Omit<PointFact,"at">&{at:unknown;orderId:number}>(db,sql`
    SELECT pt.id,pt.userId,pt.type,pt.amount,pt.referenceId AS orderId,UNIX_TIMESTAMP(pt.createdAt) AS at
    ${orderJoin} INNER JOIN pointsTransactions pt ON pt.referenceType='order' AND pt.referenceId=o.id
    WHERE ${of} AND pt.type IN ('redeem','refund') AND UNIX_TIMESTAMP(pt.createdAt) <= ${r.asOf}`)).map(p=>({...p,at:epoch(p.at)})),p=>p.orderId);
  type RawTopup=Omit<TopupFact,"at"|"wallet">&{at:unknown};
  const topupSelect=sql`SELECT t.id,t.userId,t.requestedAmount,t.bonusAmount,t.creditedAmount,t.status,UNIX_TIMESTAMP(t.approvedAt) AS at FROM walletTopups t`;
  const topupRows=await rows<RawTopup>(db,sql`${topupSelect} WHERE ${topupFilter(r,[])}`);
  const topupSeen=new Set(topupRows.map(t=>t.id));
  const missingTopups=Array.from(new Set([...movementIds("topup",["topup_approved"]),...movementIds("wallet_topup",["topup_approved"])])).filter(id=>!topupSeen.has(id));
  if(missingTopups.length)topupRows.push(...await rows<RawTopup>(db,sql`${topupSelect} WHERE t.status='approved' AND ${refs(sql`t.id`,missingTopups)}`));
  if(topupRows.length>MAX_ROWS)throw new Error("SALES_REPORT_TOO_LARGE");
  const tf=topupFilter(r,missingTopups);
  const topupLedger=group((await rows<RawLedger>(db,sql`
    SELECT ${ledgerFields} FROM walletTopups t
    INNER JOIN walletTransactions w ON w.referenceType IN ('topup','wallet_topup') AND w.referenceId=t.id
    WHERE ${tf} AND w.type='topup_approved' AND UNIX_TIMESTAMP(w.createdAt) <= ${r.asOf}`)).map(ledger),w=>w.referenceId!);
  const chapters=await rows<Omit<ChapterFact,"debit"|"at">&{at:unknown;debitId:number|null;debitUserId:number;debitType:string;debitReferenceType:string|null;debitReferenceId:number|null;debitAmount:unknown;debitAt:unknown}>(db,sql`
    SELECT ep.id,ep.userId,ep.novelId,ep.episodeId,ep.pricePaid,ep.walletTransactionId,UNIX_TIMESTAMP(ep.purchasedAt) AS at,
      w.id AS debitId,w.userId AS debitUserId,w.type AS debitType,w.referenceType AS debitReferenceType,
      w.referenceId AS debitReferenceId,w.amount AS debitAmount,UNIX_TIMESTAMP(w.createdAt) AS debitAt
    FROM episodePurchases ep LEFT JOIN walletTransactions w ON w.id=ep.walletTransactionId WHERE ${cf}`);
  // All earlier refunds for any selected chapter are needed to cap cumulative
  // refunds. The DISTINCT removes fan-out if corrupt legacy records share a key.
  const historicalRefunds=(await rows<RawLedger>(db,sql`
    SELECT DISTINCT rf.id,rf.userId,rf.type,rf.referenceType,rf.referenceId,rf.amount,UNIX_TIMESTAMP(rf.createdAt) AS at
    FROM episodePurchases ep INNER JOIN walletTransactions w ON w.id=ep.walletTransactionId
    INNER JOIN walletTransactions rf ON rf.referenceType='episode_purchase' AND rf.referenceId=ep.episodeId AND rf.userId=w.userId AND rf.type='refund'
    WHERE ${cf} AND UNIX_TIMESTAMP(rf.createdAt) <= ${r.asOf}`)).map(ledger);
  const merges=await rows<MergeFact>(db,sql`
    SELECT m.sourceUserId,m.targetUserId,m.status,d.id AS dataReceipt,f.id AS financialReceipt
    FROM accountMergeCases m
    LEFT JOIN accountMergeDataReconciliations d ON d.mergeCaseId=m.id AND d.sourceUserId=m.sourceUserId AND d.targetUserId=m.targetUserId
    LEFT JOIN accountMergeFinancialReconciliations f ON f.mergeCaseId=m.id AND f.sourceUserId=m.sourceUserId AND f.targetUserId=m.targetUserId
    WHERE m.status<>'cancelled'`);
  const gifts=(await rows<Omit<GiftFact,"at">&{at:unknown}>(db,sql`SELECT g.id,g.entitlementCount,UNIX_TIMESTAMP(g.createdAt) AS at FROM adminGiftWalletAdjustments g WHERE g.action='NOVEL_GIFT' AND ${inRange(sql`g.createdAt`,r)}`)).map(g=>({...g,at:epoch(g.at)}));
  return {
    gifts,windowPoints,orders:orderRows.map(o=>({...o,at:epoch(o.at),items:items.get(o.id)??[],wallet:orderLedger.get(o.id)??[],points:points.get(o.id)??[]})),
    topups:topupRows.map(t=>({...t,at:epoch(t.at),wallet:topupLedger.get(t.id)??[]})),
    chapters:chapters.map(c=>({id:c.id,userId:c.userId,novelId:c.novelId,episodeId:c.episodeId,pricePaid:c.pricePaid,at:epoch(c.at),walletTransactionId:c.walletTransactionId,debit:c.debitId===null?null:{id:c.debitId,userId:c.debitUserId,type:c.debitType,referenceType:c.debitReferenceType,referenceId:c.debitReferenceId,amount:c.debitAmount,at:epoch(c.debitAt)}})),
    ledger:Array.from(new Map([...windowLedger,...historicalRefunds].map(w=>[w.id,w])).values()),merges,
  };
}
/** Reusable internal read model. Customers and source records are never sent to public Home. */
export async function readSalesSnapshot(db:Executor,range:SalesRange,detailDay?:string,options:{verifiedNovelRanking?:boolean}={}){
  return aggregateSales(await loadSalesInput(db,range),range,detailDay,options);
}
type Snapshot=Awaited<ReturnType<typeof readSalesSnapshot>>;
async function enrichRanking(db:Executor,snapshot:Snapshot,limit:number){
  const top=snapshot.ranking.slice(0,limit);
  if(!top.length)return [];
  const ids=sql.join(top.map(n=>sql`${n.novelId}`),sql`, `);
  const metadata=await rows<{novelId:number;novelTitle:string;coverImageUrl:string|null;wishlistCount:number|string;createdAt:Date}>(db,sql`
    SELECT n.id AS novelId,n.title AS novelTitle,n.coverImageUrl,n.createdAt,
      (SELECT COUNT(DISTINCT w.userId) FROM wishlists w WHERE w.novelId=n.id) AS wishlistCount
    FROM novels n WHERE n.id IN (${ids})`);
  const byId=new Map(metadata.map(n=>[n.novelId,n]));
  return top.map((r,index)=>{
    const n=byId.get(r.novelId);
    return {...r,rank:index+1,novelTitle:n?.novelTitle??`นิยาย #${r.novelId} (ไม่มีข้อมูล)`,coverImageUrl:n?.coverImageUrl??null,createdAt:n?.createdAt??null,wishlistCount:Number(n?.wishlistCount??0),totalRevenue:r.net/100};
  });
}
export async function readFinancialDashboard(database:Database,input:SalesSelection,options:{now?:Date;limit?:number;compare?:boolean;detailDay?:string}={}){
  const range=salesRange(input,options.now),previous=options.compare?previousSalesRange(range):null;
  return database.transaction(async tx=>{
    // Load one combined snapshot for both periods; do not repeat the same
    // expensive order/ledger joins or use a stale financial cache.
    const combined=previous?{...range,start:previous.start,startDate:previous.startDate}:range;
    const facts=await loadSalesInput(tx,combined);
    const snapshot=aggregateSales(facts,range,options.detailDay);
    const novels=await enrichRanking(tx,snapshot,options.limit??20);
    const prior=previous?aggregateSales(facts,previous):null;
    const {customers:_,ranking:__,monthly:___,...report}=snapshot;
    return {...report,novels,previous:prior?{range:prior.range,totals:prior.totals,issues:prior.issues}:null,
      stats:{totalRevenue:report.totals.novelNet/100,totalPurchases:snapshot.ranking.reduce((n,x)=>n+x.purchaseCount,0),novelCount:snapshot.ranking.filter(x=>x.purchaseCount>0).length},
      methodology:"sales-v1",timezone:"Asia/Bangkok" as const};
  },{isolationLevel:"repeatable read",accessMode:"read only"});
}

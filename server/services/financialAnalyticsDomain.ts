import { getBangkokBusinessDate, getNextBangkokDayStart } from "../_core/timezone";

/** All public report money fields are integer satang; never sum floating baht. */
export type SalesPeriod = "all" | "today" | "yesterday" | "7d" | "week" | "lastWeek" | "month" | "lastMonth" | "custom";
export type SalesSelection = { period: SalesPeriod; startDate?: string; endDate?: string };
const DAY = 86400000;
export const MAX_REPORT_DAYS = 366;
export type SalesRange = { start: number | null; end: number; startDate: string | null; endDate: string; asOf: number };
function validDay(s: string | undefined): s is string {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return Number.isFinite(+d) && d.toISOString().slice(0,10) === s && s >= "2000-01-01" && s <= "2099-12-31";
}
function shift(day: string, n: number) { return new Date(+new Date(day+"T00:00:00Z")+n*DAY).toISOString().slice(0,10); }
function startOf(day:string) { return (+getNextBangkokDayStart(day)-DAY)/1000; }
export function salesRange(input: SalesSelection, now = new Date()): SalesRange {
  const today = getBangkokBusinessDate(now);
  const asOf = +now/1000;
  const weekday = new Date(today+"T00:00:00Z").getUTCDay();
  const monday = shift(today,-((weekday+6)%7));
  const month = today.slice(0,7)+"-01";
  let startDate:string|null = today, endDate=today;
  switch(input.period) {
    case "all": startDate=null; break;
    case "today": break;
    case "yesterday": startDate=endDate=shift(today,-1); break;
    case "7d": startDate=shift(today,-6); break;
    case "week": startDate=monday; endDate=shift(monday,6); break;
    case "lastWeek": startDate=shift(monday,-7); endDate=shift(monday,-1); break;
    case "month": startDate=month; endDate=shift(shift(month,32).slice(0,7)+"-01",-1); break;
    case "lastMonth": endDate=shift(month,-1); startDate=endDate.slice(0,7)+"-01"; break;
    case "custom":
      if(!validDay(input.startDate)||!validDay(input.endDate)||input.startDate>input.endDate||input.startDate>today) throw new Error("INVALID_SALES_RANGE");
      startDate=input.startDate;endDate=input.endDate;
      if((startOf(endDate)-startOf(startDate))/86400+1>MAX_REPORT_DAYS)throw new Error("INVALID_SALES_RANGE");
      break;
  }
  // A half-open interval. Cap live periods at the request's fixed instant.
  return {start:startDate===null?null:startOf(startDate),end:Math.min(+getNextBangkokDayStart(endDate)/1000,asOf),startDate,endDate,asOf};
}
export function previousSalesRange(r:SalesRange): SalesRange|null {
  if(r.start===null||r.startDate===null)return null;
  const effectiveEnd=Math.min(r.end,+getNextBangkokDayStart(r.endDate)/1000);
  const elapsed=effectiveEnd-r.start;
  if(elapsed<=0)return null;
  const days=(startOf(r.endDate)-r.start)/86400+1;
  const previousStart=shift(r.startDate,-days);
  // Compare the same elapsed portion of the immediately preceding equal-length calendar window.
  return {start:startOf(previousStart),end:startOf(previousStart)+elapsed,startDate:previousStart,endDate:shift(r.startDate,-1),asOf:r.asOf};
}
export function inSalesRange(at:number|null,r:SalesRange):boolean {return at!==null&&Number.isFinite(at)&&(r.start===null||at>=r.start)&&at<r.end;}
export function satang(v:unknown): number {
  const m=/^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(v));
  if(!m)throw new Error("INVALID_FINANCIAL_DECIMAL");
  const n=Number(m[2])*100+Number((m[3]??"").padEnd(2,"0"));
  if(!Number.isSafeInteger(n))throw new Error("INVALID_FINANCIAL_DECIMAL");
  return m[1]==="-"?-n:n;
}
function sum(values:number[]) {let n=0;for(const x of values){n+=x;if(!Number.isSafeInteger(n))throw new Error("FINANCIAL_OVERFLOW");}return n;}
/** Deterministic largest-remainder allocation, sorted by stable input item id. */
export function allocateSatang(total:number,weights:number[]):number[] {
  const base=sum(weights);
  if(!Number.isSafeInteger(total)||total<0||weights.some(w=>!Number.isSafeInteger(w)||w<0)||total>base)throw new Error("INVALID_ALLOCATION");
  if(!base)return weights.map(()=>0);
  const denominator=BigInt(base);
  const exact=weights.map(w=>BigInt(total)*BigInt(w));
  const result=exact.map(n=>Number(n/denominator));
  const order=exact.map((n,i)=>({i,remainder:n%denominator})).sort((a,b)=>a.remainder===b.remainder?a.i-b.i:a.remainder>b.remainder?-1:1);
  let rest=total-sum(result);
  for(const {i} of order)if(rest&&result[i]<weights[i]){result[i]++;rest--;}
  if(rest)throw new Error("INVALID_ALLOCATION");
  return result;
}
export type CustomerSales = {
  userId: number; directOrders: number; topupPrincipal: number; novelNet: number;
  orderNet: number; walletOrders: number; chapterSpend: number; walletRefund: number;
  pointsDiscount: number; couponDiscount: number; topupBonus: number;
  orders: number; topups: number; chapters: number;
};
export type SaleItem={id:number;novelId:number;episodeId:number;unitPrice:unknown;discountAmount:unknown;finalPrice:unknown};
export type OrderFact={id:number;userId:number|null;subtotal:unknown;discountAmount:unknown;pointsDiscountAmount:unknown;totalAmount:unknown;status:string;paymentStatus:string;paymentState:string|null;source:string|null;at:number|null;items:SaleItem[];wallet:LedgerFact[];points:PointFact[]};
export type LedgerFact={id:number;userId:number;type:string;referenceType:string|null;referenceId:number|null;amount:unknown;at:number|null};
export type PointFact={id:number;userId:number;type:string;amount:unknown;at:number|null;orderId?:number|null};
export type TopupFact={id:number;userId:number;requestedAmount:unknown;bonusAmount:unknown;creditedAmount:unknown;status:string;at:number|null;wallet:LedgerFact[]};
export type ChapterFact={id:number;userId:number;novelId:number;episodeId:number;pricePaid:unknown;at:number|null;walletTransactionId:number|null;debit:LedgerFact|null};
export type MergeFact={sourceUserId:number;targetUserId:number;status:string;dataReceipt:number|null;financialReceipt:number|null};
export type GiftFact={id:number;at:number|null;entitlementCount:number|null};
export type SalesInput={orders:OrderFact[];topups:TopupFact[];chapters:ChapterFact[];ledger:LedgerFact[];merges:MergeFact[];gifts?:GiftFact[];windowPoints?:PointFact[]};
export const moneyKeys=["orderGross","couponDiscount","pointsDiscount","pointsUsed","pointsRefunded","orderNet","directOrders","walletOrders","unknownChannelOrders","chapterSpend","walletRefund","chapterRefund","orderRefund","topupPrincipal","topupBonus","adminAdjustment","internalAdjustment","otherAdjustment","novelNet","cashReceipts"] as const;
type MoneyKey=typeof moneyKeys[number];
export type SalesTotals=Record<MoneyKey,number>&{orders:number;chapters:number;buyers:number;topups:number;gifts:number;giftEntitlements:number};
function totals():SalesTotals {return {...Object.fromEntries(moneyKeys.map(k=>[k,0])) as Record<MoneyKey,number>,orders:0,chapters:0,buyers:0,topups:0,gifts:0,giftEntitlements:0};}
type Issue={code:string;count:number;amount:number};
export type SalesDetail={kind:string;id:number;day:string;amount:number;userId:number|null};
type Bucket={totals:SalesTotals;buyers:Set<number>};
function bucket():Bucket{return {totals:totals(),buyers:new Set()};}
function add(t:SalesTotals,k:keyof SalesTotals,n:number){t[k]=sum([t[k],n]);}
export function orderAllocation(o:OrderFact) {
  const gross=satang(o.subtotal), coupon=satang(o.discountAmount), points=satang(o.pointsDiscountAmount), net=satang(o.totalAmount);
  if(Math.min(gross,coupon,points,net)<0||gross-coupon-points!==net||!o.items.length)throw new Error("ORDER_MONEY_MISMATCH");
  const items=[...o.items].sort((a,b)=>a.id-b.id);
  if(new Set(items.map(i=>i.id)).size!==items.length||items.some(i=>i.novelId<=0||i.episodeId<=0))throw new Error("ORDER_ITEMS_INVALID");
  const prices=items.map(i=>satang(i.finalPrice));
  const units=items.map(i=>satang(i.unitPrice));
  const discounts=items.map(i=>satang(i.discountAmount));
  if([...prices,...units,...discounts].some(x=>x<0))throw new Error("ORDER_ITEMS_INVALID");
  if(sum(prices)===gross&&items.every((_,i)=>units[i]-discounts[i]===prices[i])){
    const cp=allocateSatang(coupon,prices), after=prices.map((v,i)=>v-cp[i]), pt=allocateSatang(points,after);
    return {gross,coupon,points,net,items:items.map((item,i)=>({...item,net:after[i]-pt[i]}))};
  }
  // Historical preallocated line discounts: prove the exact totals before accepting.
  if(sum(prices)===net&&sum(units)===gross&&sum(discounts)===coupon+points&&items.every((_,i)=>units[i]-discounts[i]===prices[i])){
    return {gross,coupon,points,net,items:items.map((item,i)=>({...item,net:prices[i]}))};
  }
  throw new Error("ORDER_ITEMS_MISMATCH");
}
export function aggregateSales(input:SalesInput,range:SalesRange,detailDay?:string,options:{verifiedNovelRanking?:boolean;monthlyBreakdown?:boolean}={}) {
  const overall=bucket(), days=new Map<string,Bucket>(), issues=new Map<string,Issue>(), details:SalesDetail[]=[];
  const monthlyBuyers=new Map<string,Set<number>>();
  const novels=new Map<number,{novelId:number;net:number;purchaseCount:number;episodes:Set<number>;buyers:Set<number>}>();
  const customers=new Map<number,CustomerSales>();
  const links=new Map<number,number>(), unresolved=new Set<number>();
  for(const m of input.merges){
    if(m.status==="cancelled")continue;
    if(m.status!=="completed"||m.dataReceipt===null||m.financialReceipt===null){unresolved.add(m.sourceUserId);continue;}
    const prior=links.get(m.sourceUserId);
    if(prior!==undefined&&prior!==m.targetUserId)unresolved.add(m.sourceUserId);
    else links.set(m.sourceUserId,m.targetUserId);
  }
  const canonical=(id:number|null):number|null=>{
    if(id===null||!Number.isInteger(id)||id<=0)return null;
    const seen=new Set<number>();
    while(links.has(id)){if(seen.has(id)||unresolved.has(id))return null;seen.add(id);id=links.get(id)!;}
    return unresolved.has(id)?null:id;
  };
  const same=(a:number|null,b:number|null)=>canonical(a)!==null&&canonical(a)===canonical(b);
  const issue=(code:string,amount=0)=>{const i=issues.get(code)??{code,count:0,amount:0};i.count++;i.amount=sum([i.amount,amount]);issues.set(code,i);};
  const safeAmount=(v:unknown)=>{try{return satang(v)}catch{return 0}};
  const dayCache=new Map<number,string>();
  const dayOf=(at:number)=>{const key=Math.floor(at);let day=dayCache.get(key);if(day===undefined){day=getBangkokBusinessDate(new Date(at*1000));dayCache.set(key,day);}return day;};
  const emit=(at:number,values:Partial<SalesTotals>,buyer:number|null,kind:string,id:number,amount:number)=>{
    if(!inSalesRange(at,range))return;
    const day=dayOf(at);const d=days.get(day)??bucket();days.set(day,d);
    for(const [k,v] of Object.entries(values))if(v!==undefined){add(overall.totals,k as keyof SalesTotals,v);add(d.totals,k as keyof SalesTotals,v);}
    if(buyer!==null){overall.buyers.add(buyer);d.buyers.add(buyer);
      if(options.monthlyBreakdown){const key=day.slice(0,7);const buyers=monthlyBuyers.get(key)??new Set<number>();buyers.add(buyer);monthlyBuyers.set(key,buyers);}
    }
    if(detailDay===day)details.push({kind,id,day,amount,userId:buyer});
  };
  const customer=(uid:number|null,values:Partial<Omit<CustomerSales,"userId">>)=>{
    if(uid===null)return;
    const c=customers.get(uid)??{userId:uid,directOrders:0,topupPrincipal:0,novelNet:0,orderNet:0,walletOrders:0,chapterSpend:0,walletRefund:0,pointsDiscount:0,couponDiscount:0,topupBonus:0,orders:0,topups:0,chapters:0};
    for(const [k,v] of Object.entries(values))if(v!==undefined){const key=k as keyof Omit<CustomerSales,"userId">;c[key]=sum([c[key],v]);}
    customers.set(uid,c);
  };
  const novel=(novelId:number,episodeId:number,amount:number,uid:number|null,purchase:boolean)=>{const n=novels.get(novelId)??{novelId,net:0,purchaseCount:0,episodes:new Set<number>(),buyers:new Set<number>()};n.net=sum([n.net,amount]);if(purchase){n.purchaseCount++;n.episodes.add(episodeId);if(uid!==null&&amount>0)n.buyers.add(uid);}novels.set(novelId,n);};
  const accounted=new Set<number>(), accountedPoints=new Set<number>(), seenOrders=new Set<number>(), seenTopups=new Set<number>(), seenChapters=new Set<number>();
  for(const o of input.orders) {
    if(seenOrders.has(o.id))throw new Error("DUPLICATE_ORDER_SOURCE");seenOrders.add(o.id);
    const approved=o.status==="approved"&&o.paymentStatus==="approved"&&o.paymentState==="approved";
    const relevant=inSalesRange(o.at,range);
    if(!approved){if([o.status,o.paymentStatus,o.paymentState].includes("approved")&&(relevant||o.at===null))issue("ORDER_APPROVAL_MISMATCH",safeAmount(o.totalAmount));continue;}
    if(o.at===null){issue("ORDER_APPROVAL_DATE_UNKNOWN",safeAmount(o.totalAmount));continue;}
    if(!relevant&&!o.wallet.some(w=>inSalesRange(w.at,range))&&!o.points.some(p=>inSalesRange(p.at,range)))continue;
    let a:ReturnType<typeof orderAllocation>;
    try{a=orderAllocation(o);}catch(e){if(relevant)issue(e instanceof Error?e.message:"ORDER_INVALID",safeAmount(o.totalAmount));continue;}
    const uid=canonical(o.userId);
    if(uid===null&&relevant)issue("CUSTOMER_IDENTITY_UNKNOWN",a.net);
    const orderWallet=o.wallet.filter(w=>w.referenceType==="order"&&w.referenceId===o.id);
    const debits=orderWallet.filter(w=>w.type==="debit");
    const verifiedDebit=debits.length===1&&same(debits[0].userId,o.userId)&&safeAmount(debits[0].amount)===a.net&&debits[0].at!==null&&debits[0].at<=range.asOf;
    const wallet=o.source==="wallet"&&(a.net===0?debits.length===0||verifiedDebit:verifiedDebit);
    const direct=["manual","auto"].includes(o.source??"")&&debits.length===0;
    if(wallet&&debits.length)accounted.add(debits[0].id);
    const redeems=o.points.filter(p=>p.type==="redeem");
    const pointsOk=a.points===0?redeems.length===0:redeems.length===1&&same(redeems[0].userId,o.userId)&&safeAmount(redeems[0].amount)===a.points&&redeems[0].at!==null&&redeems[0].at<=range.asOf;
    if(pointsOk&&redeems.length)accountedPoints.add(redeems[0].id);
    if(relevant){
      if(!wallet&&!direct&&a.net>0)issue("ORDER_CHANNEL_UNVERIFIED",a.net);
      if(!pointsOk)issue("ORDER_POINTS_LEDGER_MISMATCH",a.points);
      emit(o.at,{orderGross:a.gross,couponDiscount:a.coupon,pointsDiscount:a.points,pointsUsed:pointsOk?a.points:0,orderNet:a.net,directOrders:direct?a.net:0,walletOrders:wallet?a.net:0,unknownChannelOrders:!wallet&&!direct?a.net:0,novelNet:a.net,cashReceipts:direct?a.net:0,orders:1},a.net>0?uid:null,"order",o.id,a.net);
      customer(uid,{directOrders:direct?a.net:0,novelNet:a.net,orderNet:a.net,walletOrders:wallet?a.net:0,pointsDiscount:a.points,couponDiscount:a.coupon,orders:1});
      if(!options.verifiedNovelRanking||(uid!==null&&(wallet||direct)&&pointsOk))for(const i of a.items)novel(i.novelId,i.episodeId,i.net,uid,true);
    }
    // Refunds are dated ledger movements, never inferred from order status.
    const refunds=orderWallet.filter(w=>w.type==="refund"&&w.at!==null&&w.at<=range.asOf).sort((x,y)=>x.at!-y.at!||x.id-y.id);
    let refundable=a.net;let remaining=a.items.map(i=>i.net);
    for(const w of refunds){
      const amount=safeAmount(w.amount);const ok=wallet&&same(w.userId,o.userId)&&w.at!>=o.at&&amount>0&&amount<=refundable;
      if(!ok){if(inSalesRange(w.at,range))issue("ORDER_REFUND_UNVERIFIED",amount);continue;}
      accounted.add(w.id);const alloc=allocateSatang(amount,remaining);remaining=remaining.map((v,i)=>v-alloc[i]);refundable-=amount;
      if(inSalesRange(w.at,range)){emit(w.at!,{walletRefund:amount,orderRefund:amount,novelNet:-amount},null,"order_refund",w.id,amount);customer(uid,{novelNet:-amount,walletRefund:amount});a.items.forEach((i,j)=>novel(i.novelId,i.episodeId,-alloc[j],null,false));}
    }
    let pointsRemaining=pointsOk?a.points:0;
    for(const p of o.points.filter(p=>p.type==="refund"&&p.at!==null&&p.at<=range.asOf).sort((a,b)=>a.at!-b.at!||a.id-b.id)){
      const n=safeAmount(p.amount);
      if(n<=0||n>pointsRemaining||!same(p.userId,o.userId)||p.at!<o.at){if(inSalesRange(p.at,range))issue("ORDER_POINTS_REFUND_UNVERIFIED",n);continue;}
      pointsRemaining-=n;accountedPoints.add(p.id);if(inSalesRange(p.at,range))emit(p.at!,{pointsRefunded:n},null,"points_refund",p.id,n);
    }
  }
  for(const t of input.topups){
    if(seenTopups.has(t.id))throw new Error("DUPLICATE_TOPUP_SOURCE");seenTopups.add(t.id);
    if(t.status!=="approved")continue;
    if(t.at===null){issue("TOPUP_APPROVAL_DATE_UNKNOWN",safeAmount(t.requestedAmount));continue;}
    const relevant=inSalesRange(t.at,range);
    if(!relevant&&!t.wallet.some(w=>inSalesRange(w.at,range)))continue;
    const principal=safeAmount(t.requestedAmount),bonus=safeAmount(t.bonusAmount),credits=t.wallet.filter(w=>w.type==="topup_approved"&&(w.referenceType==="topup"||w.referenceType==="wallet_topup")&&w.referenceId===t.id);
    const uid=canonical(t.userId);
    if(principal<=0||bonus<0||t.creditedAmount===null||safeAmount(t.creditedAmount)!==principal+bonus||credits.length!==1||!same(credits[0].userId,t.userId)||safeAmount(credits[0].amount)!==principal+bonus||credits[0].at===null||credits[0].at>range.asOf){
      if(relevant||t.wallet.some(w=>inSalesRange(w.at,range)))issue("TOPUP_CREDIT_UNVERIFIED",principal);continue;
    }
    accounted.add(credits[0].id);
    if(relevant){emit(t.at,{topupPrincipal:principal,topupBonus:bonus,cashReceipts:principal,topups:1},null,"topup",t.id,principal);customer(uid,{topupPrincipal:principal,topupBonus:bonus,topups:1});}
  }
  // One actual debit can back at most one paid chapter record; detect legacy duplicates.
  const debitUses=new Map<number,number>(), chapterByRef=new Map<string,ChapterFact[]>();
  for(const c of input.chapters){if(c.walletTransactionId!==null)debitUses.set(c.walletTransactionId,(debitUses.get(c.walletTransactionId)??0)+1);if(c.debit){const key=c.debit.userId+":"+c.episodeId;const list=chapterByRef.get(key)??[];list.push(c);chapterByRef.set(key,list);}}
  const refundsByRef=new Map<string,LedgerFact[]>();
  for(const w of input.ledger)if(w.type==="refund"&&w.referenceType==="episode_purchase"){const key=w.userId+":"+w.referenceId;const list=refundsByRef.get(key)??[];list.push(w);refundsByRef.set(key,list);}
  for(const c of input.chapters){
    if(seenChapters.has(c.id))throw new Error("DUPLICATE_CHAPTER_SOURCE");seenChapters.add(c.id);
    const amount=safeAmount(c.pricePaid);if(amount===0)continue;
    const w=c.debit;const at=w?.at??c.at;
    const valid=amount>0&&w!==null&&w.type==="debit"&&w.referenceType==="episode_purchase"&&w.referenceId===c.episodeId&&same(w.userId,c.userId)&&safeAmount(w.amount)===amount&&w.at!==null&&w.at<=range.asOf&&debitUses.get(w.id)===1;
    if(!valid){if(inSalesRange(at,range))issue("CHAPTER_DEBIT_UNVERIFIED",amount);continue;}
    accounted.add(w.id);const uid=canonical(c.userId);
    if(inSalesRange(w.at,range)){emit(w.at!,{chapterSpend:amount,novelNet:amount,chapters:1},uid,"chapter",c.id,amount);customer(uid,{novelNet:amount,chapterSpend:amount,chapters:1});novel(c.novelId,c.episodeId,amount,uid,true);}
    const key=w.userId+":"+c.episodeId;
    let refundable=amount;
    for(const refund of (refundsByRef.get(key)??[]).sort((a,b)=>a.at!-b.at!||a.id-b.id)){
      if(refund.at===null||refund.at>range.asOf)continue;
      const n=safeAmount(refund.amount);
      if(chapterByRef.get(key)?.length!==1||refund.at<w.at!||n<=0||n>refundable){if(inSalesRange(refund.at,range))issue("CHAPTER_REFUND_UNVERIFIED",n);continue;}
      refundable-=n;accounted.add(refund.id);
      if(inSalesRange(refund.at,range)){emit(refund.at,{walletRefund:n,chapterRefund:n,novelNet:-n},null,"chapter_refund",refund.id,n);customer(uid,{novelNet:-n,walletRefund:n});novel(c.novelId,c.episodeId,-n,null,false);}
    }
  }
  // Explicit audit trail for unclassified movements (including merged-away purchase records).
  for(const w of input.ledger){
    if(!inSalesRange(w.at,range)||accounted.has(w.id))continue;
    const n=safeAmount(w.amount);
    if(w.type==="adjust"){
      const k=["admin_adjust","admin_wallet_credit","admin_wallet_clawback"].includes(w.referenceType??"")?"adminAdjustment":w.referenceType==="account_merge"||w.referenceType==="account_merge_financial"?"internalAdjustment":"otherAdjustment";
      emit(w.at!,{[k]:n},null,"adjustment",w.id,n);
    }else if(["debit","refund","topup_approved"].includes(w.type)&&n!==0)issue("UNMATCHED_WALLET_MOVEMENT",n);
  }
  for(const p of input.windowPoints??[])if(inSalesRange(p.at,range)&&!accountedPoints.has(p.id))issue("UNMATCHED_ORDER_POINTS_MOVEMENT",safeAmount(p.amount));
  for(const g of input.gifts??[])if(inSalesRange(g.at,range))emit(g.at!,{gifts:1,giftEntitlements:Math.max(0,g.entitlementCount??0)},null,"gift",g.id,0);
  overall.totals.buyers=overall.buyers.size;
  // Empty dates are represented as zero in bounded periods; all-time stays sparse.
  if(range.startDate!==null)for(let day=range.startDate;day<=range.endDate&&startOf(day)<range.end;day=shift(day,1))if(!days.has(day))days.set(day,bucket());
  const daily=Array.from(days).sort(([a],[b])=>a.localeCompare(b)).map(([day,d])=>({...d.totals,day,buyers:d.buyers.size}));
  // Monthly distinct buyers cannot be obtained by summing daily counts.
  const monthRows=new Map<string,SalesTotals&{month:string;firstDay:string;lastDay:string}>();
  if(options.monthlyBreakdown)for(const d of daily){
    const month=d.day.slice(0,7);
    const m=monthRows.get(month)??{...totals(),month,firstDay:d.day,lastDay:d.day};
    for(const key of Object.keys(totals()) as (keyof SalesTotals)[])if(key!=="buyers")add(m,key,d[key]);
    m.buyers=monthlyBuyers.get(month)?.size??0;m.lastDay=d.day;monthRows.set(month,m);
  }
  const monthly=Array.from(monthRows.values());
  const ranking=Array.from(novels.values()).map(n=>({novelId:n.novelId,net:n.net,purchaseCount:n.purchaseCount,soldEpisodesCount:n.episodes.size,buyers:n.buyers.size})).sort((a,b)=>b.net-a.net||b.buyers-a.buyers||a.novelId-b.novelId);
  return {range,totals:overall.totals,daily,monthly,ranking,customers:Array.from(customers.values()).map(c=>({...c,cashReceipts:sum([c.directOrders,c.topupPrincipal])})),issues:Array.from(issues.values()).sort((a,b)=>a.code.localeCompare(b.code)),detailCount:details.length,details:details.sort((a,b)=>a.kind.localeCompare(b.kind)||a.id-b.id).slice(0,200)};
}

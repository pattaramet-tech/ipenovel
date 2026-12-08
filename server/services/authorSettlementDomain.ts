import {createHash} from "node:crypto";
import {earningsPeriod} from "./authorEarningsDomain";

export const SETTLEMENT_COVERAGE="prospective_only" as const;
export const MAX_SETTLEMENT_ENTRIES=5000;
export function periodEnd(start:string){
  if(!/^\d{4}-(?:0[1-9]|1[0-2])-(?:01|16)$/.test(start)||start.slice(0,4)<"2000"||start.slice(0,4)>"2099")throw Error("INVALID_PERIOD");
  if(start.endsWith("-01"))return start.slice(0,7)+"-16";
  const [year,month]=start.split("-").map(Number);
  return new Date(Date.UTC(year,month,1)).toISOString().slice(0,10);
}
export function canClosePeriod(start:string,now:Date){return periodEnd(start)<=earningsPeriod(now);}
export function digest(value:unknown){return createHash("sha256").update(JSON.stringify(value)).digest("hex");}
type Sale={id:number;periodStart:string;grossSatang:string;couponSatang:string;pointsSatang:string;netSatang:string;authorSatang:string;websiteSatang:string};
type Reversal={ledgerId:number;periodStart:string;refundSatang:string;authorSatang:string;websiteSatang:string};
export function settlementTotals(period:string,sales:Sale[],reversals:Reversal[]){
  const totals={grossSatang:BigInt(0),couponSatang:BigInt(0),pointsSatang:BigInt(0),netSatang:BigInt(0),authorSatang:BigInt(0),websiteSatang:BigInt(0),refundSatang:BigInt(0),reversedAuthorSatang:BigInt(0),reversedWebsiteSatang:BigInt(0),settledAuthorSatang:BigInt(0)};
  if(new Set(sales.map(s=>s.id)).size!==sales.length||new Set(reversals.map(r=>r.ledgerId)).size!==reversals.length)throw Error("DUPLICATE_SETTLEMENT_SOURCE");
  for(const sale of sales){
    if(sale.periodStart>period)throw Error("FUTURE_SETTLEMENT_SOURCE");
    const g=BigInt(sale.grossSatang),c=BigInt(sale.couponSatang),p=BigInt(sale.pointsSatang),n=BigInt(sale.netSatang),a=BigInt(sale.authorSatang),w=BigInt(sale.websiteSatang);
    if([g,c,p,n,a].some(x=>x<BigInt(0))||g!==c+p+n||n!==a+w)throw Error("INVALID_SETTLEMENT_SALE");
    totals.grossSatang+=g;totals.couponSatang+=c;totals.pointsSatang+=p;totals.netSatang+=n;totals.authorSatang+=a;totals.websiteSatang+=w;
  }
  for(const rev of reversals){
    if(rev.periodStart>period)throw Error("FUTURE_SETTLEMENT_SOURCE");
    const n=BigInt(rev.refundSatang),a=BigInt(rev.authorSatang),w=BigInt(rev.websiteSatang);
    if(n<=BigInt(0)||a<BigInt(0)||w<BigInt(0)||n!==a+w)throw Error("INVALID_SETTLEMENT_REVERSAL");
    totals.refundSatang+=n;totals.reversedAuthorSatang+=a;totals.reversedWebsiteSatang+=w;
  }
  totals.settledAuthorSatang=totals.authorSatang-totals.reversedAuthorSatang;
  return {...Object.fromEntries(Object.entries(totals).map(([k,v])=>[k,v.toString()])) as {[K in keyof typeof totals]:string},saleCount:sales.length,reversalCount:reversals.length,lateCount:sales.filter(s=>s.periodStart<period).length+reversals.filter(r=>r.periodStart<period).length};
}

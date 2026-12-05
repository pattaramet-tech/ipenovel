import { getBangkokBusinessDate } from "../_core/timezone";
import { salesRange, type CustomerSales } from "./financialAnalyticsDomain";

export const CUSTOMER_RANK_LIMIT = 10;
export type CustomerRankMetric = "cashReceipts" | "novelNet" | "topupPrincipal";
export type RankedCustomerSource = CustomerSales & {cashReceipts:number};
export type CustomerIdentity = {id:number;name:string|null};
export function customerMonthRange(month:string,now=new Date()){
  if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||month<"2000-01"||month>"2099-12"||month>getBangkokBusinessDate(now).slice(0,7))
    throw new Error("INVALID_CUSTOMER_MONTH");
  const [year,m]=month.split("-").map(Number);
  return salesRange({period:"custom",startDate:month+"-01",endDate:new Date(Date.UTC(year,m,0)).toISOString().slice(0,10)},now);
}
/** Read-only analytical ranking, not authorization to issue a coupon. */
export function rankMonthlyCustomers(customers:RankedCustomerSource[],identities:CustomerIdentity[],metric:CustomerRankMetric){
  const byId=new Map(identities.map(u=>[u.id,u]));
  const seen=new Set<number>();
  let attributedCash=0,missingIdentityCash=0,missingIdentityCount=0;
  const eligible:RankedCustomerSource[]=[];
  for(const c of customers){
    if(seen.has(c.userId))throw new Error("DUPLICATE_CUSTOMER_SOURCE");
    seen.add(c.userId);
    if(!byId.has(c.userId)){
      missingIdentityCash+=c.cashReceipts;missingIdentityCount++;continue;
    }
    attributedCash+=c.cashReceipts;
    if(c[metric]>0)eligible.push(c);
  }
  eligible.sort((a,b)=>b[metric]-a[metric]||a.userId-b.userId);
  return {metric,eligibleCount:eligible.length,attributedCash,missingIdentityCash,missingIdentityCount,
    customers:eligible.slice(0,CUSTOMER_RANK_LIMIT).map((c,i)=>({...c,rank:i+1,name:byId.get(c.userId)?.name??null}))};
}

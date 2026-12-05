import type { getDb } from "../db";
import { aggregateSales, moneyKeys, previousSalesRange, salesRange, type SalesInput, type SalesRange, type SalesTotals } from "./financialAnalyticsDomain";
import { loadSalesInput } from "./financialAnalytics";
import { z } from "zod";

type Database=NonNullable<Awaited<ReturnType<typeof getDb>>>;
export const historicalSalesInputSchema=z.object({
  startDate:z.string().length(10),endDate:z.string().length(10),compare:z.boolean().default(true),
}).strict();
export type HistoricalSalesInput=z.infer<typeof historicalSalesInputSchema>;
export function historicalSalesRange(input:HistoricalSalesInput,now=new Date()){
  return salesRange({period:"custom",startDate:input.startDate,endDate:input.endDate},now);
}
function reconcile(snapshot:ReturnType<typeof aggregateSales>){
  const additive=[...moneyKeys,"orders","chapters","topups","gifts","giftEntitlements"] as const;
  for(const key of additive){
    const expected=BigInt(snapshot.totals[key]);
    for(const rows of [snapshot.daily,snapshot.monthly]){
      if(rows.reduce((s,r)=>s+BigInt(r[key]),BigInt(0))!==expected)throw new Error("HISTORICAL_REPORT_RECONCILIATION_FAILED");
    }
  }
  const distinct=(rows:SalesTotals[])=>rows.every(r=>r.buyers<=snapshot.totals.buyers);
  if(!distinct(snapshot.daily)||!distinct(snapshot.monthly))throw new Error("HISTORICAL_REPORT_RECONCILIATION_FAILED");
}
export function historicalReportPeriod(facts:SalesInput,range:SalesRange){
  const snapshot=aggregateSales(facts,range,undefined,{monthlyBreakdown:true});
  reconcile(snapshot);
  // No customer rows, raw transaction IDs, or payment evidence ever leave this report.
  return {range:snapshot.range,totals:snapshot.totals,daily:snapshot.daily,monthly:snapshot.monthly,issues:snapshot.issues};
}
export async function readHistoricalSalesReport(database:Database,input:HistoricalSalesInput,now=new Date()){
  const range=historicalSalesRange(input,now);
  const previous=input.compare?previousSalesRange(range):null;
  return database.transaction(async tx=>{
    const combined=previous?{...range,start:previous.start,startDate:previous.startDate}:range;
    const facts=await loadSalesInput(tx,combined);
    return {timezone:"Asia/Bangkok" as const,methodology:"sales-v1" as const,
      comparison:"equal-elapsed-preceding-window" as const,
      current:historicalReportPeriod(facts,range),previous:previous?historicalReportPeriod(facts,previous):null};
  },{isolationLevel:"repeatable read",accessMode:"read only"});
}

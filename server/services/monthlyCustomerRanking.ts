import {sql} from "drizzle-orm";
import {getBangkokBusinessDate} from "../_core/timezone";
import type {getDb} from "../db";
import {readSalesSnapshot} from "./financialAnalytics";
import {customerMonthRange,rankMonthlyCustomers,type CustomerIdentity,type CustomerRankMetric} from "./monthlyCustomerRankingDomain";
type Database=NonNullable<Awaited<ReturnType<typeof getDb>>>;
type Executor=Pick<Database,"execute">;

export async function readMonthlyCustomerSnapshot(db:Executor,month:string,metric:CustomerRankMetric,now=new Date()){
  const range=customerMonthRange(month,now);
  const snapshot=await readSalesSnapshot(db,range);
  const ids=snapshot.customers.map(c=>c.userId);
  const identities:CustomerIdentity[]=[];
  // Only the primary key and display name. Never retrieve email, password,
  // payment references, or other account details for the leaderboard.
  for(let i=0;i<ids.length;i+=1000){
    const part=sql.join(ids.slice(i,i+1000).map(id=>sql`${id}`),sql`, `);
    const result=await db.execute(sql`SELECT id,name FROM users WHERE id IN (${part})`);
    identities.push(...(result[0] as unknown as CustomerIdentity[]));
  }
  const ranking=rankMonthlyCustomers(snapshot.customers,identities,metric);
  return {month,range,timezone:"Asia/Bangkok" as const,methodology:"customer-sales-v1" as const,
    isClosedMonth:month<getBangkokBusinessDate(now).slice(0,7),
    ...ranking,systemCashReceipts:snapshot.totals.cashReceipts,
    unattributedCash:snapshot.totals.cashReceipts-ranking.attributedCash,
    issues:snapshot.issues};
}
export async function readMonthlyCustomerRanking(db:Database,month:string,metric:CustomerRankMetric,now=new Date()){
  return db.transaction(tx=>readMonthlyCustomerSnapshot(tx,month,metric,now),{isolationLevel:"repeatable read",accessMode:"read only"});
}

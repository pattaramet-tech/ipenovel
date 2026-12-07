import { and,desc,eq,gt,lte,sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { authorRevenueRateChanges } from "../../drizzle/schema";
import * as db from "../db";
import { authorRateDate,DEFAULT_AUTHOR_SHARE_BPS,nextAuthorRateDate } from "./authorRevenueRatePolicy";

async function database(){
  await db.assertDatabaseAvailable();
  const conn=await db.getDb();
  if(!conn)throw new TRPCError({code:"SERVICE_UNAVAILABLE"});
  return conn;
}
type Transaction=Parameters<Parameters<Awaited<ReturnType<typeof database>>["transaction"]>[0]>[0];
async function authorize(tx:Transaction,actorAdminId:number,userId:number){
  await db.lockAdminRoleRows(tx);
  const locked=new Map<number,Awaited<ReturnType<typeof db.lockUserRowForUpdate>>>();
  for(const id of Array.from(new Set([actorAdminId,userId])).sort((a,b)=>a-b)){
    locked.set(id,await db.lockUserRowForUpdate(id,tx));
  }
  if(locked.get(actorAdminId)?.role!=="admin")throw new TRPCError({code:"FORBIDDEN"});
  if(locked.get(userId)?.role!=="author")throw new TRPCError({code:"NOT_FOUND"});
  await db.assertAccountMergeClassifiedMutationAllowed(actorAdminId, tx);
  await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);
}
// The ledger in AUTHOR-06 must resolve the rate at the actual business date
// and snapshot the returned changeId/shareBps, never recalculate a settled entry.
export async function resolveAuthorRevenueRate(tx:Transaction,userId:number,at:Date,currentRead=false){
  const query=tx.select().from(authorRevenueRateChanges)
    .where(and(eq(authorRevenueRateChanges.userId,userId),lte(authorRevenueRateChanges.effectiveDate,authorRateDate(at))))
    .orderBy(desc(authorRevenueRateChanges.effectiveDate),desc(authorRevenueRateChanges.id)).limit(1);
  // The caller already holds the author account lock, which serializes rate
  // scheduling. Use a portable shared current read, not an exclusive range
  // lock spanning adjacent authors with no effective rate agreement.
  const [row]=currentRead?((await tx.execute(sql`SELECT id, shareBps, effectiveDate FROM authorRevenueRateChanges WHERE userId=${userId} AND effectiveDate<=${authorRateDate(at)} ORDER BY effectiveDate DESC,id DESC LIMIT 1 LOCK IN SHARE MODE`))[0] as unknown as {id:number;shareBps:number;effectiveDate:string}[]):await query;
  return row?{shareBps:row.shareBps,changeId:row.id,effectiveDate:row.effectiveDate}:{shareBps:DEFAULT_AUTHOR_SHARE_BPS,changeId:null,effectiveDate:null};
}
async function state(tx:Transaction,userId:number,now:Date){
  const current=await resolveAuthorRevenueRate(tx,userId,now);
  const [pending]=await tx.select().from(authorRevenueRateChanges)
    .where(and(eq(authorRevenueRateChanges.userId,userId),gt(authorRevenueRateChanges.effectiveDate,authorRateDate(now))))
    .orderBy(desc(authorRevenueRateChanges.effectiveDate),desc(authorRevenueRateChanges.id)).limit(1);
  const history=await tx.select().from(authorRevenueRateChanges).where(eq(authorRevenueRateChanges.userId,userId)).orderBy(desc(authorRevenueRateChanges.id)).limit(21);
  return {current,pending:pending??null,revision:history[0]?.id??0,nextEffectiveDate:nextAuthorRateDate(now),history:history.slice(0,20),hasMore:history.length>20};
}
export async function getAdminAuthorRate(actorAdminId:number,userId:number){
  const conn=await database();
  return conn.transaction(async tx=>{await authorize(tx,actorAdminId,userId);return state(tx,userId,new Date());});
}
export async function scheduleAuthorRate(actorAdminId:number,input:{userId:number;shareBps:number;expectedRevision:number;expectedEffectiveDate:string;confirmed:true}){
  const conn=await database();
  return conn.transaction(async tx=>{
    const {userId}=input;
    await authorize(tx,actorAdminId,userId);
    // Server clock evaluated AFTER locks; stale confirmations cannot silently
    // move to a later period at midnight. No client-selected effective date.
    const now=new Date();
    const before=await state(tx,userId,now);
    if(input.confirmed!==true||!Number.isInteger(input.shareBps)||input.shareBps<0||input.shareBps>10000)throw new TRPCError({code:"BAD_REQUEST"});
    if(before.revision!==input.expectedRevision||before.nextEffectiveDate!==input.expectedEffectiveDate)throw new TRPCError({code:"CONFLICT",message:"ข้อมูลอัตราหรืองวดเปลี่ยนแปลง กรุณายืนยันใหม่"});
    // Append-only revisions: a later agreement can supersede a scheduled
    // rate for the same future period; effective historical rows never change.
    if((before.pending?.shareBps??before.current.shareBps)===input.shareBps)return before;
    await tx.insert(authorRevenueRateChanges).values({userId,actorAdminId,shareBps:input.shareBps,effectiveDate:before.nextEffectiveDate,createdAt:now});
    return state(tx,userId,now);
  });
}

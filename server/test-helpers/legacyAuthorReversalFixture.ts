// Historical compatibility fixtures ONLY. New runtime legacy writes are disabled.
import {eq} from "drizzle-orm";
import {authorEarningsReversals,walletTransactions} from "../../drizzle/schema";
import {ensureVerifiedTestDb} from "./testDb";
export async function seedLegacyAuthorReversal(actorAdminId:number,refundTransactionId:number,preview:{periodStart:string;rows:{ledgerId:number;authorUserId:number|null;refundSatang:string;authorSatang:string;websiteSatang:string}[]}){
 const conn=await ensureVerifiedTestDb();
 const [refund]=await conn.select().from(walletTransactions).where(eq(walletTransactions.id,refundTransactionId));
 if(!refund||refund.type!=="refund"||!preview.rows.length)throw Error("INVALID_LEGACY_TEST_FIXTURE");
 await conn.insert(authorEarningsReversals).values(preview.rows.map(({authorUserId,...row})=>({...row,actorAdminId,refundTransactionId,periodStart:preview.periodStart,recognizedAt:refund.createdAt})));
}

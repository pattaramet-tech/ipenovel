// Local, fresh disposable-schema upgrade qualification. No reset/drop path.
import mysql from "mysql2/promise";
import {drizzle} from "drizzle-orm/mysql2";
import {strict as assert} from "node:assert";
import {resolve} from "node:path";
import {createHash} from "node:crypto";
import {buildTestDbConnectionOptions} from "../server/test-helpers/testDbConnectionOptions";
import {assertLiveTestDatabaseName} from "../server/test-helpers/liveTestDatabaseCheck";
import {runMigrationsWithLogging,consoleMigrationLogger} from "../server/test-helpers/migrateTestDbWithLogging";
import {closeMysqlConnectionSafely} from "../server/test-helpers/closeMysqlConnectionSafely";
import {users,novels,episodes,orders,orderItems,payments,authorRevenueRateChanges,authorEarningsLedger,walletTransactions} from "../drizzle/schema";
import {sql} from "drizzle-orm";

async function main(){
  const url=process.env.TEST_DATABASE_URL;
  if(!url)throw Error("TEST_DATABASE_URL_REQUIRED");
  const u=new URL(url);
  if(u.hostname!=="127.0.0.1"||!["13350","13351"].includes(u.port)||u.pathname!=="/ipenovel_test")throw Error("AUTHOR07_LOCAL_FRESH_DB_ONLY");
  const conn=await mysql.createConnection(buildTestDbConnectionOptions(url));
  try{
    const db=drizzle({client:conn});
    await assertLiveTestDatabaseName(db);
    const [[empty]]=await conn.query<any[]>("SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema=DATABASE()");
    assert.equal(Number(empty.count),0,"Fresh isolated schema required");
    const folder=resolve("drizzle");
    const logger=consoleMigrationLogger("[author07-cutover]");
    await runMigrationsWithLogging(conn,folder,logger,{untilTag:"0079_author_earnings_ledger"});
    const [{id:author}]=await db.insert(users).values({openId:"author07-cutover-author",role:"author"}).$returningId();
    const [{id:admin}]=await db.insert(users).values({openId:"author07-cutover-admin",role:"admin"}).$returningId();
    const [{id:buyer}]=await db.insert(users).values({openId:"author07-cutover-buyer",role:"user"}).$returningId();
    const [{id:novel}]=await db.insert(novels).values({title:"Synthetic cutover",slug:"author07-cutover",authorUserId:author}).$returningId();
    const [{id:episode}]=await db.insert(episodes).values({novelId:novel,title:"Synthetic chapter",episodeNumber:"1",price:"100.00"}).$returningId();
    const [{id:rate}]=await db.insert(authorRevenueRateChanges).values({userId:author,actorAdminId:admin,effectiveDate:"2026-01-01",shareBps:6000}).$returningId();
    const legacyAt=new Date("2026-10-01T01:00:00Z");
    const capturedAt=new Date("2026-11-16T01:00:00Z");
    for(const [label,at,capture] of [["legacy",legacyAt,false],["captured",capturedAt,true]] as const){
      const [{id:order}]=await db.insert(orders).values({orderNumber:"TEST-"+label,userId:buyer,subtotal:"100.00",discountAmount:"0.00",pointsDiscountAmount:"0.00",totalAmount:"100.00",status:"approved",paymentStatus:"approved",createdAt:at}).$returningId();
      const [{id:item}]=await db.insert(orderItems).values({orderId:order,novelId:novel,episodeId:episode,unitPrice:"100.00",discountAmount:"0.00",finalPrice:"100.00"}).$returningId();
      const [{id:payment}]=await db.insert(payments).values({orderId:order,ocrConfidence:0,status:"approved",approvalSource:"wallet",approvedAt:at}).$returningId();
      const [{id:debit}]=await db.insert(walletTransactions).values({userId:buyer,type:"debit",amount:"100.00",balanceBefore:"200.00",balanceAfter:"100.00",referenceType:"order",referenceId:order,createdAt:at}).$returningId();
      if(capture)await db.insert(authorEarningsLedger).values({sourceType:"order_item",sourceId:item,orderId:order,paymentId:payment,walletTransactionId:debit,novelId:novel,episodeId:episode,authorUserId:author,attribution:"author",rateChangeId:rate,shareBps:6000,grossSatang:"10000",couponSatang:"0",pointsSatang:"0",netSatang:"10000",authorSatang:"6000",websiteSatang:"4000",periodStart:"2026-11-16",recognizedAt:at,createdAt:at,methodology:"prospective-v1"});
    }
    const tables=["users","novels","episodes","orders","orderItems","payments","walletTransactions","authorRevenueRateChanges","authorEarningsLedger"];
    async function snapshot(){
      const state:Record<string,unknown>={};
      for(const table of tables){const [rows]=await conn.query("SELECT * FROM `"+table+"` ORDER BY id");state[table]=rows;}
      return createHash("sha256").update(JSON.stringify(state)).digest("hex");
    }
    const before=await snapshot();
    await runMigrationsWithLogging(conn,folder,logger);
    const after=await snapshot();
    assert.equal(after,before,"Existing 0079 rows changed");
    const [count]=await db.select({count:sql<number>`COUNT(*)`}).from(authorEarningsLedger);
    assert.equal(Number(count.count),1,"No retroactive earnings");
    for(const table of ["authorSettlements","authorSettlementEntries","authorEarningsReversals"]){
      const [[row]]=await conn.query<any[]>("SELECT COUNT(*) AS count FROM `"+table+"`");
      assert.equal(Number(row.count),0,"No retroactive settlement");
    }
    console.log(JSON.stringify({result:"AUTHOR07_CUTOVER_PASS",preservedTables:tables.length,existingCapturedEntries:1,uncapturedLegacyOrders:1,settlementRows:0,before,after}));
  }finally{await closeMysqlConnectionSafely(conn);}
}
main().catch(error=>{console.error(error instanceof Error?error.message:"AUTHOR07_CUTOVER_FAILED");process.exitCode=1;});

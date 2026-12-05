import {describe,it,expect,beforeAll,afterAll,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {sql,eq,inArray} from "drizzle-orm";
import {ensureVerifiedTestDb} from "../test-helpers/testDb";
import {users,novels,episodes,orders,orderItems,payments} from "../../drizzle/schema";
import {readPublicWeeklyNovels,readAdminWeeklyNovels} from "./weeklyNovelRanking";
import {appRouter} from "../routers";
import type {TrpcContext} from "../_core/context";
const tag="weekly-"+randomUUID().slice(0,12);
const week="2003-06-02",first=new Date("2003-06-08T23:40:00+07:00"),boundary=new Date("2003-06-09T00:00:00+07:00");
const at=Date.parse("2003-06-02T00:00:00+07:00")/1000;
let db:Awaited<ReturnType<typeof ensureVerifiedTestDb>>,a:number,b:number,admin:number;
const userIds:number[]=[],novelIds:number[]=[],episodeIds:number[]=[],orderIds:number[]=[];
const id=(r:any)=>Number(r[0].insertId);
async function sale(n:number,amount:string,uid=a,epoch=at,source:"manual"|"legacy"="manual",status:"approved"|"pending"="approved"){
  const date=sql`FROM_UNIXTIME(${epoch})`;
  const oid=id(await db.insert(orders).values({userId:uid,orderNumber:tag+"-"+orderIds.length,subtotal:amount,totalAmount:amount,status,paymentStatus:status==="approved"?"approved":"unpaid",createdAt:date}));orderIds.push(oid);
  await db.insert(orderItems).values({orderId:oid,novelId:novelIds[n],episodeId:episodeIds[n],unitPrice:amount,finalPrice:amount});
  await db.insert(payments).values({orderId:oid,approvalSource:source,status,approvedAt:date,ocrConfidence:0});
}
const context=(uid:number,role:"admin"|"user")=>({user:{id:uid,role,openId:tag+"-"+uid,name:"Fixture",email:null,loginMethod:"test",createdAt:new Date(),updatedAt:new Date(),lastSignedIn:new Date()},req:{protocol:"https",headers:{}},res:{}} as unknown as TrpcContext);
describe.sequential("weekly novel rankings on disposable real DB",()=>{
  beforeAll(async()=>{
    db=await ensureVerifiedTestDb();
    for(const role of ["user","user","admin"] as const)userIds.push(id(await db.insert(users).values({openId:tag+"-"+userIds.length,name:"Weekly fixture",role})));
    [a,b,admin]=userIds;
    for(let n=0;n<15;n++){
      novelIds.push(id(await db.insert(novels).values({title:"Weekly fixture "+n,slug:tag+"-"+n,publicationStatus:n===0?"archived":"published"})));
      episodeIds.push(id(await db.insert(episodes).values({novelId:novelIds[n],episodeNumber:"1",title:"Fixture",isPublished:true})));
    }
    await sale(0,"900.00");
    await sale(1,"100.00");await sale(2,"50.00");await sale(2,"50.00",b);
    for(let n=3;n<=12;n++)await sale(n,String(100-n)+".00");
    await sale(13,"10000.00",a,at,"legacy");
    await sale(14,"20000.00",a,at,"manual","pending");
    // Before and after the selected week: must not count in its ranking.
    await sale(1,"10000.00",a,at-1);
    await sale(12,"999.00",a,+boundary/1000);
  });
  afterAll(async()=>{
    if(!db)return;
    if(orderIds.length){await db.delete(payments).where(inArray(payments.orderId,orderIds));await db.delete(orderItems).where(inArray(orderItems.orderId,orderIds));await db.delete(orders).where(inArray(orders.id,orderIds));}
    if(episodeIds.length)await db.delete(episodes).where(inArray(episodes.id,episodeIds));
    if(novelIds.length)await db.delete(novels).where(inArray(novels.id,novelIds));
    if(userIds.length)await db.delete(users).where(inArray(users.id,userIds));
  });
  it("admin history retains archive and excludes unknown sources; public has precisely ten published novels and no financial fields",async()=>{
    const adminResult=await readAdminWeeklyNovels(db,week,first);
    expect(adminResult.novels.map(n=>n.novelId)).toEqual([0,2,1,3,4,5,6,7,8,9].map(n=>novelIds[n]));
    expect(adminResult.novels[0]).toMatchObject({net:90000,publicationStatus:"archived"});
    expect(adminResult.issues.some(i=>i.code==="ORDER_CHANNEL_UNVERIFIED")).toBe(true);
    const p=await readPublicWeeklyNovels(db,first);
    expect(p.novels.map(n=>n.id)).toEqual([2,1,3,4,5,6,7,8,9,10].map(n=>novelIds[n]));
    expect(p.novels.map(n=>n.rank)).toEqual(Array.from({length:10},(_,i)=>i+1));
    expect(Object.keys(p).sort()).toEqual(["asOf","novels","weekEnd","weekEndsAt","weekStart"]);
    for(const row of p.novels)expect(Object.keys(row).sort()).toEqual(["coverImageUrl","id","rank","slug","title"]);
  });
  it("warm cache rechecks publication and metadata, backfills archive, expires after 15 minutes",async()=>{
    await db.update(novels).set({publicationStatus:"archived"}).where(eq(novels.id,novelIds[2]));
    await db.update(novels).set({title:"Renamed public fixture"}).where(eq(novels.id,novelIds[1]));
    await sale(12,"1000.00",a,+first/1000+5);
    const warm=await readPublicWeeklyNovels(db,new Date(+first+60_000));
    expect(warm.asOf).toBe(first.toISOString());expect(warm.novels[0]).toMatchObject({id:novelIds[1],title:"Renamed public fixture"});
    expect(warm.novels.map(n=>n.id)).toEqual([1,3,4,5,6,7,8,9,10,11].map(n=>novelIds[n]));
    const refreshed=await readPublicWeeklyNovels(db,new Date(+first+15*60_000));
    expect(refreshed.novels[0].id).toBe(novelIds[12]);expect(refreshed.asOf).not.toBe(first.toISOString());
  });
  it("resets precisely at Thai Monday despite cache, then sees new-week purchases after TTL",async()=>{
    const next=await readPublicWeeklyNovels(db,boundary);
    expect(next.weekStart).toBe("2003-06-09");expect(next.novels).toEqual([]);
    const later=await readPublicWeeklyNovels(db,new Date(+boundary+15*60_000));
    expect(later.novels.map(n=>n.id)).toEqual([novelIds[12]]);
  });
  it("coalesces concurrent cache misses for the same week into one financial snapshot",async()=>{
    const spy=vi.spyOn(db,"transaction");
    try{
      const results=await Promise.all(Array.from({length:12},()=>readPublicWeeklyNovels(db,first)));
      expect(spy).toHaveBeenCalledTimes(1);
      expect(results.every(r=>JSON.stringify(r)===JSON.stringify(results[0]))).toBe(true);
      expect(results[0].novels).toHaveLength(10);
    }finally{spy.mockRestore();}
  });
  it("public router is anonymous-safe and admin historical RPC rejects normal users",async()=>{
    const guest=appRouter.createCaller({user:null,req:{protocol:"https",headers:{}},res:{}} as unknown as TrpcContext);
    const publicResult=await guest.home.weeklyTopNovels();
    for(const row of publicResult.novels)expect(Object.keys(row).sort()).toEqual(["coverImageUrl","id","rank","slug","title"]);
    await expect(guest.admin.analytics.weeklyTopNovels({weekStart:week})).rejects.toThrow();
    await expect(appRouter.createCaller(context(a,"user")).admin.analytics.weeklyTopNovels({weekStart:week})).rejects.toThrow();
    const result=await appRouter.createCaller(context(admin,"admin")).admin.analytics.weeklyTopNovels({weekStart:week});
    expect(result.weekStart).toBe(week);expect(result.novels.length).toBe(10);
  });
});

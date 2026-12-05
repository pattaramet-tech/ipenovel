import { sql } from "drizzle-orm";
import type { getDb } from "../db";
import { getNextBangkokDayStart } from "../_core/timezone";
import { salesRange, type SalesRange } from "./financialAnalyticsDomain";
import { readSalesSnapshot } from "./financialAnalytics";

type Database = NonNullable<Awaited<ReturnType<typeof getDb>>>;
type Executor = Pick<Database, "execute">;
type Rank = Awaited<ReturnType<typeof readSalesSnapshot>>["ranking"][number];
type Metadata = { id: number; title: string; slug: string; coverImageUrl: string | null; publicationStatus: string };
const LIMIT = 10;
const CACHE_MS = 15 * 60 * 1000;
export function weeklyNovelRange(weekStart?: string, now = new Date()): SalesRange {
  if (weekStart === undefined) return salesRange({ period: "week" }, now);
  const date = new Date(weekStart + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || !Number.isFinite(+date) ||
      date.toISOString().slice(0, 10) !== weekStart || date.getUTCDay() !== 1)
    throw new Error("INVALID_WEEK_START");
  const endDate = new Date(+date + 6 * 86400000).toISOString().slice(0, 10);
  return salesRange({ period: "custom", startDate: weekStart, endDate }, now);
}
function weekInfo(range: SalesRange) {
  return { weekStart: range.startDate!, weekEnd: range.endDate,
    weekEndsAt: getNextBangkokDayStart(range.endDate).toISOString() };
}
export function positiveWeeklyRanking(ranking: Rank[]) {
  return ranking.filter(r => r.net > 0).sort((a,b) => b.net-a.net || b.buyers-a.buyers || a.novelId-b.novelId);
}
async function metadata(db: Executor, ids: number[], publishedOnly: boolean): Promise<Metadata[]> {
  if (!ids.length) return [];
  const list = sql.join(ids.map(id => sql`${id}`), sql`, `);
  const result = await db.execute(sql`SELECT id,title,slug,coverImageUrl,publicationStatus FROM novels
    WHERE id IN (${list}) ${publishedOnly ? sql`AND publicationStatus='published'` : sql``}`);
  return result[0] as unknown as Metadata[];
}
export async function readWeeklyNovelSnapshot(db: Executor, range: SalesRange) {
  const snapshot = await readSalesSnapshot(db, range, undefined, { verifiedNovelRanking: true });
  return { ranking: positiveWeeklyRanking(snapshot.ranking), issues: snapshot.issues };
}
export async function readAdminWeeklyNovels(database: Database, weekStart?: string, now = new Date()) {
  const range = weeklyNovelRange(weekStart, now);
  return database.transaction(async tx => {
    const {ranking,issues} = await readWeeklyNovelSnapshot(tx, range);
    const top = ranking.slice(0, LIMIT);
    const records = new Map((await metadata(tx,top.map(r=>r.novelId),false)).map(n=>[n.id,n]));
    return {...weekInfo(range), asOf: now.toISOString(), issues,
      novels: top.map((r,i) => ({...r, rank:i+1, title:records.get(r.novelId)?.title ?? "นิยาย #"+r.novelId,
        publicationStatus:records.get(r.novelId)?.publicationStatus ?? "missing"}))};
  }, {isolationLevel:"repeatable read",accessMode:"read only"});
}
type CachedIds = {weekStart:string;expiresAt:number;asOf:string;ids:number[]};
type Slot = {entry?:CachedIds;flight?:{weekStart:string;asOf:number;promise:Promise<CachedIds>}};
// One bounded entry per database instance. No financial amounts or personal data cached.
const cache = new WeakMap<Database,Slot>();
async function rankedIds(database:Database, range:SalesRange, now:Date) {
  let slot=cache.get(database);
  if(!slot){slot={};cache.set(database,slot);}
  const weekStart=range.startDate!;
  if(slot.entry?.weekStart===weekStart && Date.parse(slot.entry.asOf)<=+now && slot.entry.expiresAt>+now)return slot.entry;
  if(slot.flight?.weekStart===weekStart&&slot.flight.asOf<=+now)return slot.flight.promise;
  const promise=database.transaction(async tx=>{
    const {ranking}=await readWeeklyNovelSnapshot(tx,range);
    return {weekStart,expiresAt:Math.min(+now+CACHE_MS,+getNextBangkokDayStart(range.endDate)),
      asOf:now.toISOString(),ids:ranking.map(r=>r.novelId)};
  },{isolationLevel:"repeatable read",accessMode:"read only"});
  const flight={weekStart,asOf:+now,promise};slot.flight=flight;
  try {
    const entry=await promise;
    if(slot.flight===flight)slot.entry=entry;
    return entry;
  } finally { if(slot.flight===flight)slot.flight=undefined; }
}
export async function readPublicWeeklyNovels(database:Database,now=new Date()) {
  const range=weeklyNovelRange(undefined,now);
  const entry=await rankedIds(database,range,now);
  const novels:{id:number;slug:string;title:string;coverImageUrl:string|null;rank:number}[]=[];
  // Recheck publication and fresh public metadata on EVERY response, even
  // from a warm financial ranking. Backfill archived/deleted positions.
  for(let offset=0;offset<entry.ids.length&&novels.length<LIMIT;offset+=200){
    const ids=entry.ids.slice(offset,offset+200);
    const byId=new Map((await metadata(database,ids,true)).map(n=>[n.id,n]));
    for(const id of ids){
      const n=byId.get(id);
      if(n){novels.push({id:n.id,slug:n.slug,title:n.title,coverImageUrl:n.coverImageUrl,rank:novels.length+1});}
      if(novels.length===LIMIT)break;
    }
  }
  // Explicit allow-list; never return net, buyers, issues, customer IDs or source rows.
  return {...weekInfo(range),asOf:entry.asOf,novels};
}

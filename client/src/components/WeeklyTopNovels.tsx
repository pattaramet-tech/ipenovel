import { useEffect, useState } from "react";
import { trpc } from "@/lib/trpc";
import NovelCard from "@/components/NovelCard";
import { Skeleton } from "@/components/ui/skeleton";

export default function WeeklyTopNovels({language}:{language:string}){
  const th=language==="th";
  const query=trpc.home.weeklyTopNovels.useQuery(undefined,{
    staleTime:0, refetchOnWindowFocus:true, refetchInterval:60_000, retry:false,
  });
  const expires=query.data?Date.parse(query.data.weekEndsAt):0;
  const [tick,setTick]=useState(0);
  useEffect(()=>{
    if(!expires)return;
    const remaining=expires-Date.now();
    if(remaining<=0)return;
    const timer=setTimeout(()=>{setTick(t=>t+1);void query.refetch();},remaining);
    return ()=>clearTimeout(timer);
  },[expires,query.refetch]);
  const current=query.data&&!query.isError&&expires>Date.now()?query.data:undefined;
  const format=(day:string)=>new Intl.DateTimeFormat(th?"th-TH":"en-GB",{day:"numeric",month:"short",year:"numeric",timeZone:"UTC"}).format(new Date(day+"T00:00:00Z"));
  return <section aria-labelledby="weekly-novel-title" className="mb-10 sm:mb-14" data-testid="weekly-top-novels" data-week-tick={tick}>
    <header className="mb-4">
      <h2 id="weekly-novel-title" className="ipe-section-title text-2xl sm:text-3xl">{th?"10 นิยายยอดนิยมประจำสัปดาห์":"Weekly top 10 novels"}</h2>
      <p className="text-sm text-muted-foreground">{th?"จัดอันดับตามยอดซื้อนิยายสุทธิในสัปดาห์ (จันทร์–อาทิตย์ เวลาไทย)":"Ranked by weekly net novel purchases (Monday–Sunday, Bangkok time)"}</p>
      {current&&<p className="text-xs text-muted-foreground mt-1">{format(current.weekStart)} – {format(current.weekEnd)}</p>}
    </header>
    {query.isLoading?<div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">{Array.from({length:5},(_,i)=><Skeleton key={i} className="h-48 rounded-xl"/>)}</div>:
      current?.novels.length?<div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 sm:gap-4">
        {current.novels.map(n=><NovelCard key={n.id} id={n.id} title={n.title} coverImageUrl={n.coverImageUrl}
          badges={[{label:th?"อันดับ "+n.rank:"#"+n.rank,className:"bg-amber-500 text-slate-950"}]}/>)}
      </div>:<p className="text-sm text-muted-foreground rounded-xl border p-4" role="status">
        {query.isError?th?"ยังโหลดอันดับสัปดาห์นี้ไม่ได้":"Weekly ranking unavailable":!current?th?"กำลังอัปเดตอันดับสัปดาห์ใหม่":"Updating the weekly ranking":th?"ยังไม่มีรายการซื้อที่เข้าเกณฑ์ในสัปดาห์นี้":"No qualifying purchases this week"}
      </p>}
  </section>;
}

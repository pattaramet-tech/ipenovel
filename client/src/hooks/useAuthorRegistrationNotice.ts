import { useEffect,useRef } from "react";
import { trpc } from "@/lib/trpc";
import { toast } from "sonner";

export function useAuthorRegistrationNotice(accountId:number|null){
  const query=trpc.authorRegistration.pendingCount.useQuery({expectedAccountId:accountId??1},{enabled:accountId!==null,refetchInterval:30000,refetchOnWindowFocus:true,staleTime:10000,gcTime:0});
  const prior=useRef<{accountId:number;count:number}|null>(null);
  const count=accountId!==null&&query.isSuccess?query.data.pending:undefined;
  useEffect(()=>{
    if(accountId===null){prior.current=null;return;}
    if(count===undefined)return;
    if(prior.current?.accountId===accountId&&count>prior.current.count)toast.info("มีคำขอสมัครนักเขียนใหม่ "+(count-prior.current.count)+" รายการ");
    prior.current={accountId,count};
  },[accountId,count]);
  return count;
}

import { useEffect,useRef,useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { toast } from "sonner";

function revealError(error:unknown){
  const code=(error as {data?:{code?:string}}|null)?.data?.code;
  switch(code){
    case "CONFLICT":return "บัญชีรับเงินมีการเปลี่ยนแปลง กรุณาตรวจสอบข้อมูลล่าสุดและยืนยันใหม่";
    case "FORBIDDEN":case "UNAUTHORIZED":return "ไม่มีสิทธิ์เปิดเลขบัญชี กรุณาตรวจสอบบัญชี Admin ที่เข้าสู่ระบบ";
    case "NOT_FOUND":return "ไม่พบบัญชีรับเงินปัจจุบัน";
    case "SERVICE_UNAVAILABLE":return "ระบบข้อมูลบัญชีรับเงินไม่พร้อมใช้งาน";
    default:return "เปิดเลขบัญชีไม่สำเร็จ กรุณาลองใหม่";
  }
}

export default function AdminAuthorProfilePanel({accountId,userId,close}:{accountId:number;userId:number;close:()=>void}){
  const utils=trpc.useUtils();
  const query=trpc.authorRegistration.authorProfile.useQuery({expectedAccountId:accountId,userId},{gcTime:0,staleTime:0,refetchOnMount:"always",retry:false});
  const [revealed,setRevealed]=useState<{revision:number;accountNumber:string}|null>(null);
  const [confirmation,setConfirmation]=useState<number|null>(null);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState<string|null>(null);
  const active=useRef(true),request=useRef(0),inFlight=useRef(false);
  const revision=query.data?.bank.configured?query.data.bank.revision:null;
  const hide=()=>{request.current++;setRevealed(null);setConfirmation(null);};
  useEffect(()=>{
    active.current=true;
    const clear=()=>{request.current++;setRevealed(null);setConfirmation(null);};
    window.addEventListener("blur",clear);
    window.addEventListener("pagehide",clear);
    document.addEventListener("visibilitychange",clear);
    return ()=>{active.current=false;request.current++;window.removeEventListener("blur",clear);window.removeEventListener("pagehide",clear);document.removeEventListener("visibilitychange",clear);};
  },[]);
  useEffect(()=>{hide();},[revision,query.isError,query.isFetching]);
  useEffect(()=>{
    if(!revealed)return;
    const timeout=window.setTimeout(hide,30000);
    return ()=>window.clearTimeout(timeout);
  },[revealed]);
  const beginConfirmation=()=>{
    if(inFlight.current||query.isFetching||!query.isSuccess||revision===null)return;
    setMessage(null);setConfirmation(revision);
  };
  const reveal=async()=>{
    if(inFlight.current||query.isFetching||!query.isSuccess||revision===null||confirmation!==revision||document.hidden)return;
    setConfirmation(null);
    inFlight.current=true;setBusy(true);setRevealed(null);setMessage(null);
    const attempt=++request.current;
    try{
      // Direct client call: the full number is never in the React Query mutation cache.
      const result=await utils.client.authorRegistration.revealAuthorBankAccount.mutate({expectedAccountId:accountId,userId,expectedRevision:revision,confirmed:true,purpose:"payout_review"});
      if(active.current&&request.current===attempt&&result.userId===userId&&result.revision===revision&&!document.hidden){
        setRevealed({revision:result.revision,accountNumber:result.accountNumber});
      }else if(active.current){
        setMessage("การเปิดเลขบัญชีถูกยกเลิกเพื่อความปลอดภัย กรุณายืนยันใหม่");
      }
    }catch(error){
      if(active.current&&request.current===attempt){
        setRevealed(null);const message=revealError(error);setMessage(message);toast.error(message);
        if((error as {data?:{code?:string}}|null)?.data?.code==="CONFLICT")void query.refetch();
      }
    }finally{
      inFlight.current=false;if(active.current)setBusy(false);
    }
  };
  const profile=query.data;
  return <Card className="space-y-4 border-primary p-4" aria-label="ข้อมูลนักเขียน">
    <div className="flex items-center justify-between gap-2"><h2 className="font-bold">ข้อมูลนักเขียน #{userId}</h2><Button variant="outline" onClick={close}>ปิดข้อมูล</Button></div>
    {query.isError?<div role="alert"><p>ไม่สามารถโหลดข้อมูลนักเขียนได้</p><Button variant="outline" onClick={()=>query.refetch()}>ลองใหม่</Button></div>:query.isFetching||!profile?<p>กำลังโหลดข้อมูลล่าสุด...</p>:<>
      <dl className="grid gap-3 break-words sm:grid-cols-2">{Object.entries({"ชื่อบัญชีผู้ใช้":profile.name??"–","ชื่อ–นามสกุลจริง":profile.legalName??"ไม่มีข้อมูลใบสมัคร","นามปากกา":profile.penName??"–","Google ที่เชื่อมไว้":profile.googleEmail??"ไม่ได้เชื่อม","เบอร์โทรศัพท์":profile.phone??"ไม่มีข้อมูลใบสมัคร"}).map(([label,value])=><div key={label}><dt className="text-sm text-muted-foreground">{label}</dt><dd>{value}</dd></div>)}</dl>
      {!profile.applicationDetailsAvailable&&<p className="text-sm text-muted-foreground">นักเขียนเดิมอาจไม่มีข้อมูลส่วนตัวจากใบสมัคร แต่สามารถดูบัญชีรับเงินปัจจุบันได้</p>}
      <section className="space-y-3 border-t pt-3">
        <h3 className="font-semibold">บัญชีรับเงินปัจจุบัน</h3>
        {profile.bank.configured?<><dl className="grid gap-3 break-words sm:grid-cols-2">{Object.entries({"ธนาคาร":profile.bank.bankName,"ชื่อเจ้าของบัญชี":profile.bank.accountHolder,"เลขบัญชี":revealed?.revision===profile.bank.revision?revealed.accountNumber:"•••• "+profile.bank.last4,"อัปเดตล่าสุด":new Date(profile.bank.updatedAt).toLocaleString("th-TH")}).map(([label,value])=><div key={label}><dt className="text-sm text-muted-foreground">{label}</dt><dd>{value}</dd></div>)}</dl>
          {revealed?.revision===profile.bank.revision?<Button variant="outline" onClick={hide}>ซ่อนเลขบัญชี</Button>:confirmation===profile.bank.revision?<div className="space-y-2 rounded-md border p-3" role="group" aria-label="ยืนยันเปิดเลขบัญชี">
            <p className="text-sm">ยืนยันเปิดเลขบัญชีเต็มของนักเขียน #{userId} เพื่อพิจารณาการจ่ายรายได้? ระบบจะบันทึกประวัติการเข้าถึง</p>
            <div className="flex flex-wrap gap-2"><Button type="button" disabled={busy||!query.isSuccess} onClick={()=>void reveal()}>ยืนยันเปิดเลขบัญชี</Button><Button type="button" variant="outline" onClick={hide}>ยกเลิก</Button></div>
          </div>:<Button type="button" variant="outline" disabled={busy||!query.isSuccess} onClick={beginConfirmation}>{busy?"กำลังตรวจสอบ...":"แสดงเลขบัญชีเต็ม"}</Button>}
          {message&&<p role="alert" className="text-sm text-muted-foreground">{message}</p>}
          <p className="text-xs text-muted-foreground">เลขเต็มแสดงชั่วคราว 30 วินาทีและบันทึก Audit Log ทุกครั้งที่เปิดดู ใช้สำหรับตรวจสอบการจ่ายรายได้เท่านั้น</p>
        </>:<p>ยังไม่ได้ตั้งค่าบัญชีรับเงิน</p>}
      </section>
    </>}
  </Card>;
}

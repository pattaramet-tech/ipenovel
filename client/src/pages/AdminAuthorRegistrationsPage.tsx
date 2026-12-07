import { useState } from "react";
import AdminLayout from "@/components/AdminLayout";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { toast } from "sonner";
import AdminAuthorProfilePanel from "./AdminAuthorProfilePanel";
import AdminAuthorRatePanel from "./AdminAuthorRatePanel";

type Filter="pending"|"approved"|"rejected"|"all"|"authors";
const labels={invited:"ยังไม่ได้ส่งคำขอ (ข้อมูลเดิม)",pending:"รออนุมัติ",approved:"อนุมัติแล้ว",rejected:"ปฏิเสธ"};
function RegistrationManager({accountId}:{accountId:number}) {
  const [filter,setFilter]=useState<Filter>("pending");
  const [cursors,setCursors]=useState<(number|undefined)[]>([undefined]);
  const [selected,setSelected]=useState<{userId:number;revision:number}|null>(null);
  const [selectedAuthor,setSelectedAuthor]=useState<number|null>(null);
  const [selectedRate,setSelectedRate]=useState<number|null>(null);
  const utils=trpc.useUtils();
  const beforeUserId=cursors[cursors.length-1];
  const list=trpc.authorRegistration.list.useQuery({expectedAccountId:accountId,beforeUserId,status:filter==="all"||filter==="authors"?undefined:filter},{enabled:filter!=="authors",refetchOnMount:"always",refetchInterval:30000,gcTime:0});
  const authors=trpc.authorRegistration.authors.useQuery({expectedAccountId:accountId,beforeUserId},{enabled:filter==="authors",refetchOnMount:"always",gcTime:0});
  const count=trpc.authorRegistration.pendingCount.useQuery({expectedAccountId:accountId},{refetchInterval:30000,refetchOnMount:"always",gcTime:0});
  const details=trpc.authorRegistration.details.useQuery({expectedAccountId:accountId,userId:selected?.userId??1,revision:selected?.revision??1},{enabled:!!selected&&filter!=="authors",refetchOnMount:"always",staleTime:0,gcTime:0});
  const manage=trpc.authorRegistration.manage.useMutation({
    onSuccess:async()=>{setSelected(null);await Promise.all([utils.authorRegistration.list.invalidate(),utils.authorRegistration.pendingCount.invalidate(),utils.authorRegistration.authors.invalidate()]);toast.success("บันทึกสำเร็จ");},
    onError:()=>{setSelected(null);toast.error("ดำเนินการไม่สำเร็จ กรุณาตรวจสอบข้อมูลล่าสุดหรือบัญชีรับเงินเดิม");void list.refetch();},
  });
  const changeFilter=(next:Filter)=>{setFilter(next);setCursors([undefined]);setSelected(null);setSelectedAuthor(null);setSelectedRate(null);};
  const row=list.data?.rows.find(r=>r.userId===selected?.userId&&r.revision===selected.revision);
  const act=(action:"approve"|"reject")=>{
    if(!selected||!row||row.status!=="pending"||row.role!=="user"||manage.isPending||details.isFetching||!details.isSuccess)return;
    if(action==="approve"&&!details.data?.complete)return;
    if(window.confirm((action==="approve"?"อนุมัติใบสมัครและเปิดสิทธิ์นักเขียน":"ปฏิเสธใบสมัคร")+" สำหรับ #"+row.userId+"?"))manage.mutate({expectedAccountId:accountId,userId:row.userId,revision:row.revision,action,confirmText:action.toUpperCase()+" "+row.userId});
  };
  const current=filter==="authors"?authors:list;
  const next=current.data?.nextCursor;
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3"><h1 className="text-2xl font-bold">จัดการนักเขียน</h1><Button variant="outline" onClick={()=>{setSelected(null);setSelectedAuthor(null);setSelectedRate(null);void current.refetch();void count.refetch();}}>อัปเดตรายการ</Button></div>
    <Card className="space-y-2 p-4"><p className="font-semibold">คำขอรออนุมัติ: {count.isError?"ตรวจสอบไม่ได้":count.data?.pending??"…"}</p><p className="text-sm">ส่งลิงก์ /register ให้ผู้สมัครได้โดยไม่ต้องเปิดสิทธิ์ล่วงหน้า</p></Card>
    <div className="flex flex-wrap gap-2">{([["pending","รออนุมัติ"],["approved","อนุมัติแล้ว"],["rejected","ปฏิเสธ"],["all","คำขอทั้งหมด"],["authors","รายชื่อนักเขียน"]] as const).map(([value,label])=><Button key={value} variant={filter===value?"default":"outline"} onClick={()=>changeFilter(value)}>{label}</Button>)}</div>
    {current.isError?<p role="alert">โหลดรายการไม่สำเร็จ</p>:current.isLoading?<p>กำลังโหลด...</p>:current.data?.rows.length===0?<p>ยังไม่มีรายการ</p>:null}
    {filter==="authors"?authors.data?.rows.map(a=><Card key={a.userId} className="p-4"><p className="font-semibold">#{a.userId} {a.penName||a.name||"ไม่มีชื่อ"}</p><p className="text-sm">บัญชีรับเงิน: {a.bankConfigured?"ตั้งค่าแล้ว":"ยังไม่ได้ตั้งค่า"}</p><Button className="mt-2" variant="outline" onClick={()=>{setSelectedRate(null);setSelectedAuthor(a.userId);}}>ดูข้อมูลนักเขียน</Button><Button className="mt-2 ml-2" variant="outline" onClick={()=>{setSelectedAuthor(null);setSelectedRate(a.userId);}}>กำหนดส่วนแบ่ง</Button></Card>):list.data?.rows.map(r=><Card key={r.userId} className="flex flex-wrap items-center justify-between gap-3 p-4">
      <div><p className="font-semibold">#{r.userId} {r.name??"ไม่มีชื่อ"}</p><p className="text-sm">{labels[r.status]} · {r.complete?"ใบสมัครครบ":"ข้อมูลใบสมัครเดิมไม่ครบ"} · {r.submittedAt?new Date(r.submittedAt).toLocaleString("th-TH"):"–"}</p></div>
      <Button variant="outline" disabled={manage.isPending} onClick={()=>setSelected({userId:r.userId,revision:r.revision})}>ตรวจรายละเอียด</Button>
    </Card>)}
    {filter==="authors"&&selectedAuthor!==null&&<AdminAuthorProfilePanel key={accountId+":"+selectedAuthor} accountId={accountId} userId={selectedAuthor} close={()=>setSelectedAuthor(null)}/>}
    {filter==="authors"&&selectedRate!==null&&<AdminAuthorRatePanel key={accountId+":"+selectedRate} accountId={accountId} userId={selectedRate} close={()=>setSelectedRate(null)}/>}
    {selected&&filter!=="authors"&&<Card className="space-y-3 p-4 border-primary" aria-label="รายละเอียดใบสมัคร">
      <div className="flex items-center justify-between gap-2"><h2 className="font-semibold">รายละเอียดใบสมัคร #{selected.userId}</h2><Button variant="outline" onClick={()=>setSelected(null)}>ปิด</Button></div>
      {!row?<p>รายการเปลี่ยนแปลง กรุณาเลือกรายการล่าสุด</p>:details.isError?<p>ไม่สามารถเปิดรายละเอียดได้ กรุณาลองใหม่</p>:details.isFetching?<p>กำลังโหลดรายละเอียด...</p>:details.data?.complete?<dl className="grid gap-2 text-sm break-words sm:grid-cols-2">
        {Object.entries({"ชื่อ–นามสกุล":details.data.legalName,"นามปากกา":details.data.penName,"อีเมล Google":details.data.email,"โทรศัพท์":details.data.phone,"ธนาคาร":details.data.bankName,"ชื่อเจ้าของบัญชี":details.data.accountHolder,"เลขบัญชี":"•••• "+details.data.last4}).map(([label,value])=><div key={label}><dt className="text-muted-foreground">{label}</dt><dd>{value}</dd></div>)}
      </dl>:<p>ใบสมัครเดิมยังไม่ครบ ให้ผู้สมัครกลับไปที่ /register เพื่อกรอกเพิ่มเติม</p>}
      {row?.status==="pending"&&row.role==="user"&&<div className="flex gap-2"><Button disabled={manage.isPending||details.isFetching||!details.data?.complete||details.isError} onClick={()=>act("approve")}>อนุมัติ</Button><Button variant="outline" disabled={manage.isPending||details.isFetching||!details.isSuccess} onClick={()=>act("reject")}>ปฏิเสธ</Button></div>}
    </Card>}
    <div className="flex gap-2"><Button variant="outline" disabled={cursors.length<=1} onClick={()=>{setSelected(null);setSelectedAuthor(null);setSelectedRate(null);setCursors(c=>c.slice(0,-1));}}>ก่อนหน้า</Button><Button variant="outline" disabled={!next} onClick={()=>{if(next){setSelected(null);setSelectedAuthor(null);setSelectedRate(null);setCursors(c=>[...c,next]);}}}>ถัดไป</Button></div>
  </div>;
}
export default function AdminAuthorRegistrationsPage(){
  const {user,loading}=useAuth();
  return <AdminLayout>{!loading&&user?.role==="admin"?<RegistrationManager key={user.id} accountId={user.id}/>:null}</AdminLayout>;
}

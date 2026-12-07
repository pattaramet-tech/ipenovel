import { useState, useRef } from "react";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Link } from "wouter";
import { toast } from "sonner";
import { useDocumentHead } from "@/hooks/useDocumentHead";
import { authorApplicationSchema, APPLICATION_NOTICE_VERSION } from "@shared/authorRegistration";

function ApplicationForm({accountId,revision,email,onSaved,busy}:{accountId:number;revision:number;email:string;onSaved:()=>Promise<unknown>;busy:boolean}) {
  const [fields,setFields]=useState({legalName:"",penName:"",phone:"",bankName:"",accountHolder:"",accountNumber:""});
  const [consent,setConsent]=useState(false);
  const [saving,setSaving]=useState(false);
  const inFlight=useRef(false);
  const utils=trpc.useUtils();
  const parsed=authorApplicationSchema.safeParse({legalName:fields.legalName,penName:fields.penName,phone:fields.phone,bank:{bankName:fields.bankName,accountHolder:fields.accountHolder,accountNumber:fields.accountNumber},consent,noticeVersion:APPLICATION_NOTICE_VERSION});
  const update=(field:keyof typeof fields,value:string)=>{setFields(f=>({...f,[field]:value}));setConsent(false);};
  const submit=async()=>{
    if(inFlight.current||busy||!parsed.success)return;
    inFlight.current=true;setSaving(true);
    try {
      await utils.client.authorRegistration.submit.mutate({expectedAccountId:accountId,revision,application:parsed.data});
      setFields({legalName:"",penName:"",phone:"",bankName:"",accountHolder:"",accountNumber:""});setConsent(false);
      toast.success("ส่งใบสมัครเรียบร้อย");
      await onSaved();
    }catch{
      setFields(f=>({...f,accountNumber:""}));setConsent(false);
      toast.error("ส่งใบสมัครไม่สำเร็จ กรุณาตรวจสอบข้อมูลและลองใหม่");
      await onSaved();
    }finally{inFlight.current=false;setSaving(false);}
  };
  const input=(field:keyof typeof fields,label:string,maxLength:number,type="text")=><label className="block space-y-1">
    <span>{label}</span><Input required type={type} autoComplete="off" inputMode={field==="phone"||field==="accountNumber"?"numeric":undefined} maxLength={maxLength} value={fields[field]} disabled={saving} onChange={e=>update(field,e.target.value)}/>
  </label>;
  return <form className="space-y-5" autoComplete="off" onSubmit={e=>{e.preventDefault();void submit();}}>
    <section className="space-y-3">
      <h2 className="font-semibold">ข้อมูลส่วนตัว</h2>
      {input("legalName","ชื่อ–นามสกุลจริง",160)}
      {input("penName","นามปากกา",120)}
      <label className="block space-y-1"><span>อีเมล Google ที่เชื่อมบัญชี</span><Input readOnly value={email}/></label>
      {input("phone","เบอร์โทรศัพท์ (9–10 หลัก)",10,"tel")}
    </section>
    <section className="space-y-3 border-t pt-4">
      <h2 className="font-semibold">บัญชีรับรายได้</h2>
      {input("bankName","ชื่อธนาคาร",100)}
      {input("accountHolder","ชื่อเจ้าของบัญชี (ตามสมุดบัญชี)",160)}
      {input("accountNumber","เลขบัญชี (8–16 หลัก)",16,"password")}
      <p className="text-xs text-muted-foreground">ข้อมูลใบสมัครและบัญชีรับเงินจัดเก็บแบบเข้ารหัส ผู้ดูแลตรวจข้อมูลเพื่อพิจารณาสิทธิ์นักเขียน การอนุมัติไม่ใช่การยืนยันเจ้าของบัญชีธนาคารหรือการรับประกันการจ่ายเงิน</p>
    </section>
    <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={consent} disabled={saving} onChange={e=>setConsent(e.target.checked)}/><span>ยืนยันว่าข้อมูลถูกต้องและยินยอมให้ผู้ดูแลใช้ข้อมูลเพื่อพิจารณาใบสมัครและจัดเตรียมบัญชีรับรายได้</span></label>
    <Button className="w-full" type="submit" disabled={busy||saving||!parsed.success}>{saving?"กำลังส่งใบสมัคร...":"ส่งใบสมัคร"}</Button>
  </form>;
}
export default function AuthorRegisterPage() {
  useDocumentHead({robots:"noindex,nofollow"});
  const {user,loading,refresh}=useAuth();
  const status=trpc.authorRegistration.status.useQuery({expectedAccountId:user?.id??1},{enabled:!loading&&user?.role==="user",refetchOnMount:"always",staleTime:0,gcTime:0});
  const data=status.data;
  const canApply=data?.status==="eligible"||data?.status==="rejected"||data?.status==="needs_details";
  return <main className="mx-auto max-w-xl px-4 py-8"><Card className="space-y-4 p-5 sm:p-6">
    <h1 className="text-2xl font-bold">สมัครเป็นนักเขียน</h1>
    {loading?<p>กำลังตรวจสอบบัญชี...</p>:!user?<><p>เข้าสู่ระบบด้วย Google แล้วกลับมาที่ /register เพื่อสมัครนักเขียน</p><Button asChild><Link href="/login">เข้าสู่ระบบ</Link></Button></>:
    user.role!=="user"?<><p>บัญชีนี้มีสิทธิ์นักเขียนอยู่แล้ว</p><Link className="underline" href="/admin/novels">จัดการนิยาย</Link><Link className="underline" href="/admin/author-bank-profile">บัญชีรับเงิน</Link></>:
    status.isError?<><p>ตรวจสอบสถานะไม่สำเร็จ</p><Button onClick={()=>status.refetch()}>ลองใหม่</Button></>:
    !data?<p>กำลังตรวจสอบสถานะ...</p>:
    canApply&&"email" in data&&data.email&&typeof data.revision==="number"?<>
      <p className="text-sm">{data.status==="needs_details"?"คำขอเดิมของคุณยังอยู่ กรุณากรอกข้อมูลให้ครบเพื่อให้ผู้ดูแลพิจารณา":data.status==="rejected"?"คำขอก่อนหน้าไม่ได้รับอนุมัติ สามารถส่งใบสมัครใหม่ได้":"กรอกข้อมูลให้ครบ ผู้ดูแลจะตรวจสอบก่อนเปิดสิทธิ์นักเขียน"}</p>
      <ApplicationForm key={user.id+":"+data.revision} accountId={user.id} revision={data.revision} email={data.email} busy={status.isFetching} onSaved={()=>status.refetch()}/>
    </>:data.status==="pending"?<><p>ส่งใบสมัครแล้ว รอผู้ดูแลอนุมัติ</p><Button variant="outline" onClick={async()=>{await refresh();await status.refetch();}}>ตรวจสอบสถานะล่าสุด</Button></>:
    data.status==="approved"?<><p>คำขอได้รับอนุมัติแล้ว</p><Button onClick={()=>refresh()}>ตรวจสอบสิทธิ์</Button></>:
    data.status==="google_required"?<><p>กรุณาเชื่อมบัญชี Google ก่อนสมัครนักเขียน</p><Button asChild><Link href="/account/upgrade-login">เชื่อมบัญชี Google</Link></Button></>:
    <p>บัญชี Google ของคำขอเดิมไม่ตรงกับบัญชีปัจจุบัน กรุณาติดต่อผู้ดูแล</p>}
  </Card></main>;
}

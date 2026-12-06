import { useState, useRef } from "react";
import AdminLayout from "@/components/AdminLayout";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Link } from "wouter";
import { toast } from "sonner";
import { authorBankDetailsSchema } from "@shared/authorBankProfile";

function BankProfileForm({accountId}:{accountId:number}) {
  const query=trpc.authorBankProfile.get.useQuery({expectedAccountId:accountId},{refetchOnMount:"always",staleTime:0,gcTime:0});
  const [bankName,setBankName]=useState("");
  const [accountHolder,setAccountHolder]=useState("");
  const [accountNumber,setAccountNumber]=useState("");
  // The revision belongs to the draft, not a background-refreshed query.
  const [draftRevision,setDraftRevision]=useState<number|null>(null);
  const [confirmed,setConfirmed]=useState(false);
  const [saving,setSaving]=useState(false);
  const inFlight=useRef(false);
  const utils=trpc.useUtils();
  const parsed=authorBankDetailsSchema.safeParse({bankName,accountHolder,accountNumber});
  const stale=draftRevision!==null&&draftRevision!==query.data?.revision;
  const busy=query.isFetching||saving;
  const clearDraft=()=>{setBankName("");setAccountHolder("");setAccountNumber("");setConfirmed(false);setDraftRevision(null);};
  const edited=()=>{
    if(draftRevision===null&&query.isSuccess) setDraftRevision(query.data.revision);
    setConfirmed(false);
  };
  const save=async()=>{
    if(inFlight.current||busy||stale||!query.isSuccess||!confirmed||!parsed.success||draftRevision===null)return;
    inFlight.current=true;
    setSaving(true);
    try {
      // Do not retain full bank details in React Query's mutation cache.
      await utils.client.authorBankProfile.save.mutate({...parsed.data,expectedRevision:draftRevision,expectedAccountId:accountId,confirmed:true});
      clearDraft();
      toast.success("บันทึกบัญชีรับเงินแล้ว");
    } catch {
      clearDraft();
      toast.error("บันทึกไม่สำเร็จ กรุณาโหลดข้อมูลล่าสุดและกรอกใหม่");
    } finally {
      await utils.authorBankProfile.get.invalidate({expectedAccountId:accountId});
      inFlight.current=false;
      setSaving(false);
    }
  };
  return <div className="mx-auto max-w-2xl space-y-4">
    <h1 className="text-2xl font-bold">ข้อมูลนักเขียนและบัญชีรับเงิน</h1>
    <Card className="space-y-2 p-4"><p>นามปากกาใช้ข้อมูลเดิมของบัญชี</p><Link className="underline" href="/admin/author-analytics">แก้ไขนามปากกา</Link></Card>
    <Card className="space-y-4 p-5">
      <h2 className="font-semibold">บัญชีธนาคารสำหรับรับรายได้</h2>
      <p className="text-sm">ข้อมูลบัญชีจัดเก็บแบบเข้ารหัส ยังไม่ใช่การยืนยันเจ้าของบัญชีหรือการอนุมัติจ่ายเงิน</p>
      {query.isError?<><p>โหลดข้อมูลไม่สำเร็จ</p><Button variant="outline" onClick={()=>query.refetch()}>ลองใหม่</Button></>:query.isFetching?<p>กำลังโหลดข้อมูล...</p>:query.data?.configured?<p>บัญชีที่บันทึกไว้: {query.data.bankName} ·•••• {query.data.last4} (ฉบับ {query.data.revision})</p>:<p>ยังไม่ได้ตั้งค่าบัญชีรับเงิน</p>}
      {stale&&<div role="alert"><p>ข้อมูลบัญชีเปลี่ยนแปลงแล้ว กรุณาเริ่มกรอกข้อมูลใหม่</p><Button type="button" variant="outline" onClick={clearDraft}>เริ่มใหม่</Button></div>}
      <form className="space-y-3" autoComplete="off" onSubmit={e=>{e.preventDefault();void save();}}>
        <label className="block space-y-1"><span>ชื่อธนาคาร</span><Input autoComplete="off" value={bankName} maxLength={100} disabled={busy||stale||!query.isSuccess} onChange={e=>{edited();setBankName(e.target.value);}} required/></label>
        <label className="block space-y-1"><span>ชื่อเจ้าของบัญชี (ตามสมุดบัญชี)</span><Input autoComplete="off" value={accountHolder} maxLength={160} disabled={busy||stale||!query.isSuccess} onChange={e=>{edited();setAccountHolder(e.target.value);}} required/></label>
        <label className="block space-y-1"><span>เลขบัญชี (8–16 หลัก)</span><Input type="password" inputMode="numeric" autoComplete="off" value={accountNumber} maxLength={16} disabled={busy||stale||!query.isSuccess} onChange={e=>{edited();setAccountNumber(e.target.value);}} required/></label>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} disabled={busy||stale||!parsed.success||draftRevision===null} onChange={e=>setConfirmed(e.target.checked)}/><span>ยืนยันว่าข้อมูลถูกต้องและเป็นบัญชีที่ต้องการรับรายได้</span></label>
        <Button type="submit" disabled={busy||stale||!query.isSuccess||!parsed.success||!confirmed||draftRevision===null}>บันทึกบัญชีรับเงิน</Button>
      </form>
    </Card>
  </div>;
}
export default function AdminAuthorBankProfilePage() {
  const {user,loading}=useAuth();
  return <AdminLayout>{!loading&&(user?.role==="author"||user?.role==="admin")?<BankProfileForm key={user.id} accountId={user.id}/>:null}</AdminLayout>;
}

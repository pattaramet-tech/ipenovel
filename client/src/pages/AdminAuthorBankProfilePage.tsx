import { useState } from "react";
import AdminLayout from "@/components/AdminLayout";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Link } from "wouter";
import { toast } from "sonner";
import { authorBankDetailsSchema } from "@shared/authorBankProfile";

function BankProfileForm() {
  const query=trpc.authorBankProfile.get.useQuery(undefined,{refetchOnMount:"always",staleTime:0,gcTime:0});
  const [bankName,setBankName]=useState("");
  const [accountHolder,setAccountHolder]=useState("");
  const [accountNumber,setAccountNumber]=useState("");
  const [confirmed,setConfirmed]=useState(false);
  const utils=trpc.useUtils();
  const save=trpc.authorBankProfile.save.useMutation({
    gcTime:0,
    onSuccess:async()=>{setBankName("");setAccountHolder("");setAccountNumber("");setConfirmed(false);await utils.authorBankProfile.get.invalidate();toast.success("บันทึกบัญชีรับเงินแล้ว");},
    onError:()=>{toast.error("บันทึกไม่สำเร็จ กรุณาตรวจสอบข้อมูลและลองใหม่");void query.refetch();},
    onSettled:():void=>{save.reset();},
  });
  const parsed=authorBankDetailsSchema.safeParse({bankName,accountHolder,accountNumber});
  const busy=query.isFetching||save.isPending;
  return <div className="mx-auto max-w-2xl space-y-4">
    <h1 className="text-2xl font-bold">ข้อมูลนักเขียนและบัญชีรับเงิน</h1>
    <Card className="space-y-2 p-4"><p>นามปากกาใช้ข้อมูลเดิมของบัญชี</p><Link className="underline" href="/admin/author-analytics">แก้ไขนามปากกา</Link></Card>
    <Card className="space-y-4 p-5">
      <h2 className="font-semibold">บัญชีธนาคารสำหรับรับรายได้</h2>
      <p className="text-sm">ข้อมูลบัญชีจัดเก็บแบบเข้ารหัส ยังไม่ใช่การยืนยันเจ้าของบัญชีหรือการอนุมัติจ่ายเงิน</p>
      {query.isError?<><p>โหลดข้อมูลไม่สำเร็จ</p><Button variant="outline" onClick={()=>query.refetch()}>ลองใหม่</Button></>:query.isFetching?<p>กำลังโหลดข้อมูล...</p>:query.data?.configured?<p>บัญชีที่บันทึกไว้: {query.data.bankName} ·•••• {query.data.last4} (ฉบับ {query.data.revision})</p>:<p>ยังไม่ได้ตั้งค่าบัญชีรับเงิน</p>}
      <form className="space-y-3" autoComplete="off" onSubmit={e=>{e.preventDefault();if(parsed.success&&confirmed&&!busy&&query.isSuccess)save.mutate({...parsed.data,expectedRevision:query.data.revision,confirmed:true});}}>
        <label className="block space-y-1"><span>ชื่อธนาคาร</span><Input autoComplete="off" value={bankName} maxLength={100} disabled={busy} onChange={e=>{setBankName(e.target.value);setConfirmed(false);}} required/></label>
        <label className="block space-y-1"><span>ชื่อเจ้าของบัญชี (ตามสมุดบัญชี)</span><Input autoComplete="off" value={accountHolder} maxLength={160} disabled={busy} onChange={e=>{setAccountHolder(e.target.value);setConfirmed(false);}} required/></label>
        <label className="block space-y-1"><span>เลขบัญชี (8–16 หลัก)</span><Input type="password" inputMode="numeric" autoComplete="off" value={accountNumber} maxLength={16} disabled={busy} onChange={e=>{setAccountNumber(e.target.value);setConfirmed(false);}} required/></label>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} disabled={busy} onChange={e=>setConfirmed(e.target.checked)}/><span>ยืนยันว่าข้อมูลถูกต้องและเป็นบัญชีที่ต้องการรับรายได้</span></label>
        <Button type="submit" disabled={busy||!query.isSuccess||!parsed.success||!confirmed}>บันทึกบัญชีรับเงิน</Button>
      </form>
    </Card>
  </div>;
}
export default function AdminAuthorBankProfilePage() {
  const {user,loading}=useAuth();
  return <AdminLayout>{!loading&&(user?.role==="author"||user?.role==="admin")?<BankProfileForm key={user.id}/>:null}</AdminLayout>;
}

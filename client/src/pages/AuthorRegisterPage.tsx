import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Link } from "wouter";
import { toast } from "sonner";

export default function AuthorRegisterPage() {
  const {user, loading, refresh} = useAuth();
  const utils = trpc.useUtils();
  const status = trpc.authorRegistration.status.useQuery(undefined,{enabled: user?.role === "user"});
  const submit = trpc.authorRegistration.submit.useMutation({
    onSuccess: async () => { await utils.authorRegistration.status.invalidate(); },
    onError: error => toast.error(error.message),
  });
  return <main className="mx-auto max-w-lg px-4 py-10">
    <Card className="space-y-4 p-6">
      <h1 className="text-xl font-bold">สมัครนักเขียน</h1>
      {loading ? <p>กำลังตรวจสอบบัญชี...</p> : !user ?
        <><p>เข้าสู่ระบบด้วยบัญชีที่เชื่อม Google แล้วกลับมาที่ /register</p><Button asChild><Link href="/login">เข้าสู่ระบบ</Link></Button></> :
        user.role !== "user" ? <><p>บัญชีนี้มีสิทธิ์อยู่แล้ว</p><Link href="/admin/novels">จัดการนิยาย</Link></> :
        status.isError ? <><p>ตรวจสอบสิทธิ์ไม่สำเร็จ</p><Button onClick={()=>status.refetch()}>ลองใหม่</Button></> :
        status.isLoading ? <p>กำลังตรวจสอบสิทธิ์...</p> :
        status.data?.status === "invited" ? <><p>คุณได้รับสิทธิ์ยื่นสมัครนักเขียน กดส่งคำขอเพื่อรอ Admin อนุมัติ</p><Button disabled={submit.isPending} onClick={()=>{if(status.data?.revision)submit.mutate({revision:status.data.revision});}}>ส่งคำขอสมัคร</Button></> :
        status.data?.status === "pending" ? <><p>ส่งคำขอแล้ว รอ Admin อนุมัติ</p><Button variant="outline" onClick={async()=>{await refresh();await status.refetch();}}>ตรวจสอบสถานะล่าสุด</Button></> :
        status.data?.status === "approved" ? <><p>คำขอได้รับอนุมัติแล้ว กรุณาตรวจสอบสิทธิ์บัญชีล่าสุด</p><Button variant="outline" onClick={()=>refresh()}>ตรวจสอบสิทธิ์</Button></> :
        status.data?.status === "rejected" ? <p>คำขอไม่ได้รับอนุมัติ กรุณาติดต่อผู้ดูแล</p> :
        <p>บัญชีนี้ยังไม่มีสิทธิ์สมัครนักเขียน กรุณาติดต่อผู้ดูแล</p>}
    </Card>
  </main>;
}

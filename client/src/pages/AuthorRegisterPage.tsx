import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Link } from "wouter";
import { toast } from "sonner";

export default function AuthorRegisterPage() {
  const {user, loading, refresh} = useAuth();
  const utils = trpc.useUtils();
  const status = trpc.authorRegistration.status.useQuery(undefined,{enabled: user?.role === "user",refetchOnMount:"always"});
  const submit = trpc.authorRegistration.submit.useMutation({
    onSuccess: async () => { await utils.authorRegistration.status.invalidate(); },
    onError: error => {toast.error(error.message);void status.refetch();},
  });
  const apply = () => {
    const revision = status.data?.revision;
    if (typeof revision === "number") submit.mutate({revision});
  };
  return <main className="mx-auto max-w-lg px-4 py-10">
    <Card className="space-y-4 p-6">
      <h1 className="text-xl font-bold">สมัครนักเขียน</h1>
      {loading ? <p>กำลังตรวจสอบบัญชี...</p> : !user ?
        <><p>เข้าสู่ระบบด้วย Google แล้วกลับมาที่ /register เพื่อส่งคำขอสมัครนักเขียน</p><Button asChild><Link href="/login">เข้าสู่ระบบ</Link></Button></> :
        user.role !== "user" ? <><p>บัญชีนี้มีสิทธิ์อยู่แล้ว</p><Link href="/admin/novels">จัดการนิยาย</Link></> :
        status.isError ? <><p>ตรวจสอบสถานะไม่สำเร็จ</p><Button onClick={()=>status.refetch()}>ลองใหม่</Button></> :
        status.isLoading || status.isFetching ? <p>กำลังตรวจสอบสถานะ...</p> :
        status.data?.status === "eligible" ? <><p>ส่งคำขอสมัครนักเขียนได้ทันที เมื่อผู้ดูแลอนุมัติจึงจะได้รับสิทธิ์นักเขียน</p><Button disabled={submit.isPending} onClick={apply}>ส่งคำขอสมัคร</Button></> :
        status.data?.status === "pending" ? <><p>ส่งคำขอแล้ว รอ Admin อนุมัติ</p><Button variant="outline" onClick={async()=>{await refresh();await status.refetch();}}>ตรวจสอบสถานะล่าสุด</Button></> :
        status.data?.status === "approved" ? <><p>คำขอได้รับอนุมัติแล้ว กรุณาตรวจสอบสิทธิ์บัญชีล่าสุด</p><Button variant="outline" onClick={()=>refresh()}>ตรวจสอบสิทธิ์</Button></> :
        status.data?.status === "rejected" ? <><p>คำขอก่อนหน้าไม่ได้รับอนุมัติ สามารถส่งคำขอใหม่เพื่อให้ผู้ดูแลพิจารณาอีกครั้ง</p><Button disabled={submit.isPending} onClick={apply}>ส่งคำขอใหม่</Button></> :
        status.data?.status === "google_required" ? <><p>กรุณาเชื่อมบัญชี Google ก่อนสมัครนักเขียน</p><Button asChild><Link href="/account/upgrade-login">เชื่อมบัญชี Google</Link></Button></> :
        <p>บัญชี Google ของคำขอเดิมไม่ตรงกับบัญชีปัจจุบัน กรุณาติดต่อผู้ดูแลเพื่อตรวจสอบ</p>}
    </Card>
  </main>;
}

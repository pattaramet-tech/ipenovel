import { useState } from "react";
import AdminLayout from "@/components/AdminLayout";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { toast } from "sonner";

export default function AdminAuthorRegistrationsPage() {
  const {user} = useAuth();
  const [cursors,setCursors] = useState<(number|undefined)[]>([undefined]);
  const utils = trpc.useUtils();
  const list = trpc.authorRegistration.list.useQuery({beforeUserId:cursors[cursors.length-1]}, {enabled:user?.role === "admin"});
  const manage = trpc.authorRegistration.manage.useMutation({
    onSuccess: async () => { await utils.authorRegistration.list.invalidate(); toast.success("บันทึกสำเร็จ"); },
    onError: error => {toast.error(error.message);void list.refetch();},
  });
  const act = (userId: number, action:"approve"|"reject", revision:number) => {
    const text = action === "approve" ? "อนุมัติ Role นักเขียน" : "ปฏิเสธคำขอ";
    if (window.confirm(text + " สำหรับ User ID " + userId + "?")) {
      manage.mutate({userId,action,revision,confirmText:action.toUpperCase()+" "+userId});
    }
  };
  const labels = {invited:"ยังไม่ได้ส่งคำขอ (ข้อมูลเดิม)",pending:"รออนุมัติ",approved:"อนุมัติแล้ว",rejected:"ปฏิเสธ"};
  return <AdminLayout><div className="space-y-4">
    <h1 className="text-2xl font-bold">คำขอสมัครนักเขียน</h1>
    <Card className="flex flex-wrap items-center justify-between gap-2 p-4">
      <p>ส่งลิงก์ /register ให้ผู้สมัครได้เลย ผู้ใช้ที่เชื่อม Google สามารถส่งคำขอโดยไม่ต้องเปิดสิทธิ์ล่วงหน้า</p>
      <Button variant="outline" disabled={list.isFetching} onClick={()=>list.refetch()}>อัปเดตรายการ</Button>
    </Card>
    {list.isError ? <p>โหลดรายการไม่สำเร็จ <Button onClick={()=>list.refetch()}>ลองใหม่</Button></p> : list.isLoading ? <p>กำลังโหลด...</p> : null}
    {list.data?.rows.map(row=><Card className="flex flex-wrap items-center justify-between gap-3 p-4" key={row.userId}>
      <div><p className="font-semibold">#{row.userId} {row.name ?? "ไม่มีชื่อ"}</p><p className="text-sm">{labels[row.status]} · Role: {row.role}</p></div>
      <div className="flex flex-wrap gap-2">
        {row.role==="user" && row.status==="pending" && <><Button disabled={manage.isPending} onClick={()=>act(row.userId,"approve",row.revision)}>อนุมัติ</Button><Button variant="outline" disabled={manage.isPending} onClick={()=>act(row.userId,"reject",row.revision)}>ปฏิเสธ</Button></>}
      </div>
    </Card>)}
    {list.data?.rows.length===0 && <p>ยังไม่มีคำขอ</p>}
    <div className="flex gap-2">
      <Button variant="outline" disabled={cursors.length<=1} onClick={()=>setCursors(c=>c.slice(0,-1))}>ก่อนหน้า</Button>
      <Button variant="outline" disabled={!list.data?.nextCursor} onClick={()=>{const next=list.data?.nextCursor;if(next)setCursors(c=>[...c,next]);}}>ถัดไป</Button>
    </div>
  </div></AdminLayout>;
}

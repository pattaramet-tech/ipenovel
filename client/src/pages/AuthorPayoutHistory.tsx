import {useState} from "react";
import {trpc} from "@/lib/trpc";
import {Card} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {formatAuthorMoney} from "./authorMoney";
const labels={reviewed:"อยู่ระหว่างตรวจสอบ",approved:"อนุมัติรายการแล้ว (ยังไม่ใช่หลักฐานการโอน)",recorded:"บันทึกการโอนภายนอกแล้ว",cancelled:"ยกเลิก"};
export default function AuthorPayoutHistory({accountId}:{accountId:number}){
  const [beforeId,setBeforeId]=useState<number|undefined>();
  const q=trpc.authorPayout.mine.useQuery({expectedAccountId:accountId,beforeId},{gcTime:0,staleTime:0,retry:false,refetchOnMount:"always"});
  return <section className="space-y-3" aria-label="สถานะการจ่ายเงิน"><h2 className="text-lg font-semibold">สถานะการจ่ายเงิน</h2><p className="text-xs text-muted-foreground">แสดงสถานะตามหลักฐานที่ Admin บันทึก ไม่ใช่การตรวจสอบจากธนาคารอัตโนมัติ</p>{q.isError?<p role="alert">โหลดสถานะไม่สำเร็จ <Button variant="outline" onClick={()=>void q.refetch()}>ลองใหม่</Button></p>:q.isFetching||q.data?.accountId!==accountId?<p>กำลังโหลดสถานะ...</p>:q.data.rows.length===0?<Card className="p-4">ยังไม่มีรายการตรวจสอบการจ่าย</Card>:<div className="grid gap-2 sm:grid-cols-2">{q.data.rows.map(r=><Card key={r.id} className="p-4 space-y-1 min-w-0"><p className="font-semibold">{labels[r.status]}</p><p className="text-lg break-all">{formatAuthorMoney(r.amountSatang)}</p><p className="text-xs">{r.settlementCount} ใบปิดงวด · {new Date(r.createdAt).toLocaleDateString("th-TH",{timeZone:"Asia/Bangkok"})}</p>{r.paidAt&&<p className="text-xs">วันที่โอนตามที่บันทึก: {new Date(r.paidAt).toLocaleString("th-TH",{timeZone:"Asia/Bangkok"})}</p>}</Card>)}</div>}
    <div className="flex gap-2"><Button variant="outline" disabled={!beforeId} onClick={()=>setBeforeId(undefined)}>ล่าสุด</Button><Button variant="outline" disabled={!q.data?.nextCursor||q.isFetching} onClick={()=>setBeforeId(q.data?.nextCursor??undefined)}>รายการเก่า</Button></div>
  </section>;
}

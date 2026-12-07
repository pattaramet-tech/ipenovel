import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
const percent=(bps:number)=>(bps/100).toFixed(2).replace(/\.?0+$/,"");
export default function AdminAuthorRatePanel({accountId,userId,close}:{accountId:number;userId:number;close:()=>void}){
  const utils=trpc.useUtils();
  const query=trpc.authorRegistration.authorRate.useQuery({expectedAccountId:accountId,userId},{gcTime:0,staleTime:0,refetchOnMount:"always",retry:false});
  const [draft,setDraft]=useState<{value:string;revision:number;effectiveDate:string}|null>(null);
  const [confirm,setConfirm]=useState(false);
  const [error,setError]=useState<string|null>(null);
  const save=trpc.authorRegistration.scheduleRate.useMutation({
    onSuccess:async()=>{setDraft(null);setConfirm(false);setError(null);await utils.authorRegistration.authorRate.invalidate({expectedAccountId:accountId,userId});},
    onError:()=>{setDraft(null);setConfirm(false);setError("บันทึกไม่สำเร็จ กรุณาตรวจสอบอัตราล่าสุดและยืนยันใหม่");void query.refetch();},
  });
  const data=query.data;
  const validDraft=draft&&data&&draft.revision===data.revision&&draft.effectiveDate===data.nextEffectiveDate;
  const raw=validDraft?draft.value:percent(data?.pending?.shareBps??data?.current.shareBps??5000);
  const bps=/^\d{1,3}(?:\.\d{1,2})?$/.test(raw)?Math.round(Number(raw)*100):NaN;
  const valid=Number.isInteger(bps)&&bps>=0&&bps<=10000;
  const busy=save.isPending||query.isFetching;
  return <Card className="space-y-4 p-4 border-primary" aria-label="ส่วนแบ่งรายได้นักเขียน">
    <div className="flex justify-between items-center gap-2"><h2 className="font-bold">ส่วนแบ่งรายได้นักเขียน #{userId}</h2><Button variant="outline" onClick={close}>ปิดอัตราส่วนแบ่ง</Button></div>
    {query.isError?<p role="alert">โหลดอัตราไม่สำเร็จ <Button variant="outline" onClick={()=>query.refetch()}>ลองใหม่</Button></p>:!data||query.isFetching?<p>กำลังโหลดอัตราล่าสุด...</p>:<>
      <div className="grid gap-3 sm:grid-cols-2"><div><p className="text-sm text-muted-foreground">อัตราปัจจุบัน</p><p className="font-semibold">นักเขียน {percent(data.current.shareBps)}% / เว็บไซต์ {percent(10000-data.current.shareBps)}%</p></div><div><p className="text-sm text-muted-foreground">งวดถัดไป {data.nextEffectiveDate}</p><p>{data.pending?("นักเขียน "+percent(data.pending.shareBps)+"% / เว็บไซต์ "+percent(10000-data.pending.shareBps)+"%"):"ใช้อัตราปัจจุบัน"}</p></div></div>
      <label className="block text-sm font-medium">ส่วนแบ่งนักเขียน (%)<input className="ml-2 rounded border bg-background px-2 py-1 w-24" inputMode="decimal" value={raw} disabled={busy} onChange={e=>{setDraft({value:e.target.value,revision:data.revision,effectiveDate:data.nextEffectiveDate});setConfirm(false);setError(null);}}/></label>
      <p className="text-sm">ส่วนแบ่งเว็บไซต์: {valid?percent(10000-bps)+"%":"–"} · มีผลวันที่ {data.nextEffectiveDate} เวลา 00:00 น. (ไทย) ไม่ย้อนหลัง</p>
      {validDraft&&confirm&&valid?<div className="border rounded p-3 space-y-2"><p>ยืนยันอัตรานักเขียน {percent(bps)}% ตั้งแต่งวด {data.nextEffectiveDate}?</p><div className="flex gap-2"><Button disabled={busy} onClick={()=>save.mutate({expectedAccountId:accountId,userId,shareBps:bps,expectedRevision:data.revision,expectedEffectiveDate:data.nextEffectiveDate,confirmed:true})}>ยืนยันบันทึกอัตรา</Button><Button variant="outline" onClick={()=>setConfirm(false)}>ยกเลิก</Button></div></div>:<Button disabled={busy||!valid||!validDraft||bps===(data.pending?.shareBps??data.current.shareBps)} onClick={()=>setConfirm(true)}>กำหนดอัตรางวดถัดไป</Button>}
      {error&&<p role="alert">{error}</p>}
      <p className="text-sm text-muted-foreground">ค่าเริ่มต้น 50/50 เว็บไซต์รับภาระคูปองและคะแนนส่วนลด (ระบบคำนวณยอดจะแยกพัฒนา)</p>
      <h3 className="font-semibold">ประวัติการกำหนดอัตรา (ล่าสุด 20 รายการ)</h3>
      {!data.history.length?<p>ยังไม่มีการเปลี่ยนแปลง</p>:<div className="overflow-auto"><table className="w-full text-sm"><thead><tr className="text-left"><th>มีผลวันที่</th><th>นักเขียน</th><th>เว็บไซต์</th><th>Admin</th><th>เวลาบันทึก (ไทย)</th></tr></thead><tbody>{data.history.map(r=><tr className="border-t" key={r.id}><td>{r.effectiveDate}</td><td>{percent(r.shareBps)}%</td><td>{percent(10000-r.shareBps)}%</td><td>#{r.actorAdminId}</td><td>{new Date(r.createdAt).toLocaleString("th-TH",{timeZone:"Asia/Bangkok"})}</td></tr>)}</tbody></table></div>}
      {data.hasMore&&<p className="text-sm text-muted-foreground">มีประวัติเพิ่มเติมเก็บไว้ในระบบ</p>}
    </>}
  </Card>;
}

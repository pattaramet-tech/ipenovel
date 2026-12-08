import {useState} from "react";
import {trpc} from "@/lib/trpc";
import {Button} from "@/components/ui/button";
import {Card} from "@/components/ui/card";
import {formatAuthorMoney} from "./authorMoney";

export default function AdminAuthorOpeningBalance({accountId}:{accountId:number}){
  const [userId,setUserId]=useState(""),[manifest,setManifest]=useState(""),[invalid,setInvalid]=useState(false);
  const preview=trpc.authorPayout.openingBalancePreview.useMutation();
  const report=preview.data;
  const busy=preview.isPending;
  function calculate(){
    preview.reset();setInvalid(false);
    const id=Number(userId);
    if(!/^[1-9][0-9]*$/.test(userId)||!Number.isSafeInteger(id)||id>2147483647||manifest.length>500000){setInvalid(true);return;}
    try{const parsed=JSON.parse(manifest);preview.mutate({expectedAccountId:accountId,userId:id,manifest:parsed});}catch{setInvalid(true);}
  }
  function download(){
    if(!report||report.actorAdminId!==accountId||report.authorUserId!==Number(userId))return;
    const url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:"application/json"}));
    try{const a=document.createElement("a");a.href=url;a.download="opening-balance-DRAFT-"+report.authorUserId+".json";a.click();}finally{URL.revokeObjectURL(url);}
  }
  const visible=report?.actorAdminId===accountId&&report.authorUserId===Number(userId)?report:null;
  return <Card className="space-y-3 p-4" aria-label="กระทบยอดย้อนหลัง">
    <h2 className="font-semibold">กระทบยอดย้อนหลัง (ร่างเท่านั้น)</h2>
    <p className="text-sm">ตรวจหลักฐานก่อน Cutover และยอดที่เคยจ่ายแล้ว ไม่บันทึกยอดเจ้าหนี้ ไม่สร้างสิทธิ์จ่ายเงิน และไม่แก้ Ledger เดิม</p>
    <label className="block text-sm">รหัสนักเขียน<input className="block w-full rounded border bg-background p-2" inputMode="numeric" value={userId} disabled={busy} onChange={e=>{preview.reset();setInvalid(false);setUserId(e.target.value);}}/></label>
    <label className="block text-sm">เอกสารกระทบยอด JSON<textarea className="block w-full rounded border bg-background p-2 font-mono text-xs" rows={8} maxLength={500000} value={manifest} disabled={busy} onChange={e=>{preview.reset();setInvalid(false);setManifest(e.target.value);}}/></label>
    <p className="text-xs text-muted-foreground">ใช้เฉพาะรหัสรายการและ SHA-256 ของหลักฐาน ไม่ใส่เลขบัญชี ข้อมูลผู้ซื้อ หรือเอกสารส่วนบุคคล</p>
    <Button disabled={busy||!userId||!manifest} onClick={calculate}>ตรวจร่างยอดยกมา</Button>
    {invalid&&<p role="alert">รหัสนักเขียนหรือ JSON ไม่ถูกต้อง</p>}
    {preview.isError&&<p role="alert">ตรวจร่างไม่สำเร็จ ตรวจรูปแบบเอกสารและสิทธิ์ก่อนลองอีกครั้ง</p>}
    {busy&&<p role="status">กำลังตรวจหลักฐาน...</p>}
    {visible&&<div className="space-y-2 rounded border p-3">
      <p role="status">{visible.status==="BLOCKED"?"ร่างยังไม่ผ่านการกระทบยอด":"ร่างผ่านการตรวจเงื่อนไขระบบ — ยังไม่รับรองสิทธิ์จ่าย"}</p>
      <p>รายการขาย {visible.sourceChecks.length} · ประวัติโอน {visible.paidChecks.length}</p>
      {visible.candidateOpeningBalanceSatang!==null&&<><p>รายได้ย้อนหลัง {formatAuthorMoney(visible.earnedSatang!)}</p><p>เคยจ่าย {formatAuthorMoney(visible.previouslyPaidSatang!)}</p><p className="font-semibold">ยอดยกมาฉบับร่าง {formatAuthorMoney(visible.candidateOpeningBalanceSatang)}</p></>}
      {visible.blockers.map(b=><p key={b} role="alert">{b}</p>)}
      <details><summary>ผลตรวจรายรายการ</summary><div className="max-h-64 overflow-auto">{visible.sourceChecks.map((s,i)=><p className="text-xs break-words" key={i}>{s.sourceType}:{s.sourceId} · {s.issues.join(", ")||"ตรวจเงื่อนไขผ่าน"}</p>)}{visible.paidChecks.map((t,i)=><p className="text-xs break-words" key={i}>รายการโอน {i+1} · {t.issues.join(", ")||"ไม่พบรายการซ้ำในระบบ"}</p>)}</div></details>
      <p className="text-xs break-all">Digest: {visible.digest}</p>
      <Button variant="outline" onClick={download}>ส่งออกร่าง JSON</Button>
    </div>}
  </Card>;
}

import {filterCenter,type CenterRow} from "./authorPayoutCenter";

// Presentation only. Never feed these categories into approval or settlement.
export const RESOLUTION_REASONS=[
 "ACCOUNT_MERGE_GUARD","PAYOUT_BATCH_LIMIT","AMOUNT_OUT_OF_RANGE","UNKNOWN_COVERAGE","MULTIPLE_ACTIVE_REVIEWS","PAYOUT_REVIEW_STALE",
 "UNRECONCILED_WALLET_REFUND","UNRECONCILED_POINTS_REFUND","UNCLOSED_ADJUSTMENTS","UNCLOSED_REVERSALS","BANK_UNAVAILABLE","BANK_NOT_CONFIGURED","OTHER_BLOCKER",
 "NEGATIVE_BALANCE","BELOW_MINIMUM_PAYOUT","WAITING_PAYOUT_DAY","READY_FOR_APPROVAL","UNSETTLED_SALES","NO_BALANCE"
] as const;
export type ResolutionReason=typeof RESOLUTION_REASONS[number];
export type ResolutionStatus="held"|"negative"|"carry_forward"|"waiting"|"ready"|"unsettled"|"empty";
export type ResolutionAction="account"|"detail"|"refund"|"adjustment"|"periods"|"bank";
export const resolutionReasonInfo:Record<ResolutionReason,{label:string;guidance:string;action:ResolutionAction|null}>={
 ACCOUNT_MERGE_GUARD:{label:"บัญชีติดข้อจำกัดการรวมบัญชี",guidance:"ตรวจสถานะและหลักฐานที่หน้ากู้คืนบัญชี ห้ามปลด Guard เพื่อจ่ายเงิน",action:"account"},
 PAYOUT_BATCH_LIMIT:{label:"ใบปิดงวดเกินขอบเขต",guidance:"ระบบยังรับรองยอดรวมไม่ได้ ตรวจรายการและประสานผู้ดูแลระบบ ห้ามใช้ยอดบางส่วน",action:"detail"},
 AMOUNT_OUT_OF_RANGE:{label:"ยอดเกินช่วงที่ระบบรองรับ",guidance:"ตรวจข้อมูลและขอบเขตจำนวนเงินกับผู้ดูแลระบบ",action:"detail"},
 UNKNOWN_COVERAGE:{label:"ขอบเขตรายได้ไม่รองรับ",guidance:"ตรวจใบปิดงวดและหลักฐานย้อนหลัง ไม่ปรับยอดโดยประมาณ",action:"detail"},
 MULTIPLE_ACTIVE_REVIEWS:{label:"มีรายการตรวจสอบค้างหลายรายการ",guidance:"ตรวจประวัติและประสานผู้ดูแลระบบ ห้ามอนุมัติรายการซ้ำ",action:"detail"},
 PAYOUT_REVIEW_STALE:{label:"ข้อมูลเปลี่ยนหลังตรวจสอบยอด",guidance:"ตรวจยอดและบัญชีล่าสุด ยกเลิกรายการเดิมได้เฉพาะเมื่อยืนยันว่าไม่ได้โอน",action:"detail"},
 UNRECONCILED_WALLET_REFUND:{label:"คืนเงิน Wallet ยังไม่กระทบยอด",guidance:"ตรวจหลักฐานธุรกรรมคืนเงินก่อนบันทึกปรับยอด",action:"refund"},
 UNRECONCILED_POINTS_REFUND:{label:"คืนคะแนนยังไม่กระทบยอด",guidance:"ตรวจหลักฐานคืนคะแนนก่อนบันทึกปรับยอด",action:"refund"},
 UNCLOSED_ADJUSTMENTS:{label:"รายการปรับยอดยังไม่ปิดงวด",guidance:"ตรวจรายการปรับยอดและปิดงวดที่สิ้นสุดแล้วตาม Engine เดิม",action:"periods"},
 UNCLOSED_REVERSALS:{label:"รายการกลับยอดยังไม่ปิดงวด",guidance:"ตรวจและปิดงวดที่สิ้นสุดแล้วตาม Engine เดิม",action:"periods"},
 BANK_UNAVAILABLE:{label:"ข้อมูลบัญชีธนาคารตรวจสอบไม่ได้",guidance:"ตรวจข้อมูลผ่านหน้านักเขียน ให้เจ้าของบัญชีแก้ไขหรือประสานผู้ดูแลระบบ",action:"bank"},
 BANK_NOT_CONFIGURED:{label:"ยังไม่มีบัญชีธนาคาร",guidance:"ให้นักเขียนตั้งค่าบัญชีรับเงินของตนเอง แล้วโหลดสถานะใหม่",action:"bank"},
 OTHER_BLOCKER:{label:"ข้อมูลหรือเงื่อนไขอื่นยังไม่พร้อม",guidance:"ตรวจรายละเอียดจาก Engine และประสานผู้ดูแลระบบ",action:"detail"},
 NEGATIVE_BALANCE:{label:"ยอดติดลบ",guidance:"ยอดติดลบสะสมข้ามรอบตามนโยบายเดิม ไม่ปลดหรือหักล้างเอง",action:"detail"},
 BELOW_MINIMUM_PAYOUT:{label:"ยอดต่ำกว่าขั้นต่ำ 100 บาท",guidance:"สะสมยอดไปยังรอบถัดไป ไม่ต้องปลดพักจ่าย",action:null},
 WAITING_PAYOUT_DAY:{label:"รอรอบจ่ายวันที่ 1 หรือ 16",guidance:"รอวันจ่ายตามเวลาไทย ไม่ใช่ข้อผิดพลาด",action:null},
 READY_FOR_APPROVAL:{label:"เข้าเกณฑ์ตรวจสอบ",guidance:"ตรวจสอบรายละเอียดตามกระบวนการเดิม ไม่ใช่อนุญาตให้โอนเงิน",action:"detail"},
 UNSETTLED_SALES:{label:"รายการขายงวดที่สิ้นสุดยังไม่ปิด",guidance:"ตรวจงวดล่าสุดที่สิ้นสุดแล้ว รายการตกค้างอาจอยู่ในงวดถัดไป ไม่รวมยอดนี้ในยอดใบปิดงวด",action:"periods"},
 NO_BALANCE:{label:"ไม่มียอดใบปิดงวดค้างจ่าย",guidance:"ยังไม่มีเงินค้างจากใบปิดงวด ไม่ใช่ยอดพักจ่าย",action:null}
};
export const resolutionStatusLabels:Record<ResolutionStatus,string>={held:"ต้องแก้ไขก่อนจ่าย",negative:"ยอดติดลบ",carry_forward:"สะสมยอด",waiting:"รอวันจ่าย",ready:"เข้าเกณฑ์ตรวจสอบ",unsettled:"รอปิดงวด",empty:"ไม่มียอดค้างจ่าย"};
export const resolutionActionLabels:Record<ResolutionAction,string>={account:"ตรวจข้อจำกัดบัญชี",detail:"ตรวจรายละเอียด",refund:"ตรวจหลักฐานคืนเงิน",adjustment:"ปรับยอดตามหลักฐาน",periods:"จัดการรอบปิดงวด",bank:"ตรวจข้อมูลนักเขียน"};
type ResolutionFacts={status:ResolutionStatus;primaryReason:ResolutionReason;reasons:ResolutionReason[];unsettledSaleCount:number};
export type ResolutionRow=CenterRow&{resolution:ResolutionFacts};
const hardReasons=RESOLUTION_REASONS.slice(0,13);
export function resolvePayoutRow(row:CenterRow,eligibility:string,unsettledSaleCount:number):ResolutionRow{
 const hard=hardReasons.filter(r=>r!=="OTHER_BLOCKER"&&row.blockers.includes(r));
 if(row.blockers.some(b=>b!=="NON_POSITIVE_BALANCE"&&b!=="BELOW_MINIMUM_PAYOUT"&&!hard.includes(b as ResolutionReason)))hard.push("OTHER_BLOCKER");
 // Keep unknown balances out of sums even if a malformed projection omits a reason.
 if(row.amountSatang===null&&!hard.includes("PAYOUT_BATCH_LIMIT"))hard.unshift("OTHER_BLOCKER");
 const n=row.amountSatang===null?null:BigInt(row.amountSatang);
 const normal:ResolutionReason=n!==null&&n<BigInt(0)?"NEGATIVE_BALANCE":row.blockers.includes("BELOW_MINIMUM_PAYOUT")?"BELOW_MINIMUM_PAYOUT":
 n===BigInt(0)?"NO_BALANCE":eligibility==="WAITING_PAYOUT_DAY"?"WAITING_PAYOUT_DAY":eligibility==="READY_FOR_APPROVAL"?"READY_FOR_APPROVAL":"OTHER_BLOCKER";
 // Signed negative balances retain their own bucket; secondary blockers remain actionable.
 const primaryReason:ResolutionReason=n!==null&&n<BigInt(0)?"NEGATIVE_BALANCE":hard[0]??(n===BigInt(0)&&unsettledSaleCount>0?"UNSETTLED_SALES":normal);
 const status:ResolutionStatus=primaryReason==="NEGATIVE_BALANCE"?"negative":primaryReason==="BELOW_MINIMUM_PAYOUT"?"carry_forward":primaryReason==="WAITING_PAYOUT_DAY"?"waiting":primaryReason==="READY_FOR_APPROVAL"?"ready":primaryReason==="UNSETTLED_SALES"?"unsettled":primaryReason==="NO_BALANCE"?"empty":"held";
 // Only show policy-normal reasons when applicable. An unsettled sale is informational
 // and must NOT imply already-closed receipts are blocked by it.
 const reasons=Array.from(new Set<ResolutionReason>([primaryReason,...hard,...(normal==="BELOW_MINIMUM_PAYOUT"||normal==="NEGATIVE_BALANCE"?[normal]:[]),...(unsettledSaleCount>0?["UNSETTLED_SALES" as const]:[])]));
 return {...row,resolution:{status,primaryReason,reasons,unsettledSaleCount}};
}
export function summarizeResolution(rows:readonly ResolutionRow[]){
 const group=new Map<ResolutionReason,{count:number;unknownCount:number;sum:bigint}>();
 let sum=BigInt(0),unknownCount=0;
 for(const r of rows){
   const reason=r.resolution.primaryReason,g=group.get(reason)??{count:0,unknownCount:0,sum:BigInt(0)};
   g.count++;if(r.amountSatang===null){g.unknownCount++;unknownCount++;}else{const n=BigInt(r.amountSatang);g.sum+=n;sum+=n;}
   group.set(reason,g);
 }
 return {authorCount:rows.length,unknownCount,amountSatang:unknownCount?null:sum.toString(),groups:RESOLUTION_REASONS.flatMap(reason=>{
   const g=group.get(reason);return g?[{reason,count:g.count,unknownCount:g.unknownCount,amountSatang:g.unknownCount?null:g.sum.toString()}]:[];
 })};
}
export function filterResolution(rows:readonly ResolutionRow[],search:string,status:ResolutionStatus|"all",reason:ResolutionReason|"all",sort:"amount_desc"|"amount_asc"|"name"){
 return filterCenter(rows,search,"all",sort).map(r=>r as ResolutionRow).filter(r=>
   (status==="all"||r.resolution.status===status)&&(reason==="all"||r.resolution.reasons.includes(reason)));
}

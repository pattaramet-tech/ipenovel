import {z} from "zod";
import {digest} from "./authorSettlementDomain";
export const ADJUSTMENT_POLICY="author-refund-v2" as const;
const id=z.number().int().positive().max(2147483647);
const money=z.string().regex(/^(0|[1-9][0-9]{0,13})$/);
const sha=z.string().regex(/^[a-f0-9]{64}$/).refine(s=>!/^0+$/.test(s));
export const adjustmentInput=z.object({
  kind:z.enum(["cancel","compensate"]),
  lines:z.array(z.object({ledgerId:id,cashSatang:money}).strict()).min(1).max(200),
  walletRefundIds:z.array(id).max(200),
  pointRefundIds:z.array(id).max(200),
  pointClawbackIds:z.array(id).max(200),
  evidenceSha256:sha,reason:z.string().trim().min(8).max(500),
}).strict();
export type AdjustmentInput=z.output<typeof adjustmentInput>;
export type AdjustmentSale={id:number;authorUserId:number|null;grossSatang:string;couponSatang:string;pointsSatang:string;netSatang:string;authorSatang:string;websiteSatang:string;earnedPointHundredths:string;cancelledEvidence:boolean};
export type AdjustmentPrior={ledgerId:number;cashSatang:string;cancelled:boolean;authorReversalSatang:string;websiteReversalSatang:string;pointReturnHundredths:string;pointClawbackHundredths:string};
export type AdjustmentMove={kind:"wallet"|"points_refund"|"points_clawback";id:number;amount:string;verified:boolean;claimed:boolean};
const B=BigInt,zero=B(0);
function fail(code:string):never{throw Error(code);}
const sum=(a:bigint[])=>a.reduce((x,y)=>x+y,zero);
const uniq=(a:number[])=>new Set(a).size===a.length;
// Apportion actual earned points once over original net lines, largest remainder,
// deterministic stable ledger ID. Never recompute the original order reward.
export function allocateEarnedPoints(total:string,lines:{id:number;netSatang:string}[]){
 const t=B(total),weight=sum(lines.map(l=>B(l.netSatang)));
 if(t<zero||weight<zero||lines.some(l=>B(l.netSatang)<zero)||!uniq(lines.map(l=>l.id))||weight===zero&&t!==zero)fail("POINT_AWARD_UNVERIFIED");
 const a=lines.map(l=>({id:l.id,amount:weight===zero?zero:t*B(l.netSatang)/weight,rem:weight===zero?zero:t*B(l.netSatang)%weight}));
 let left=t-sum(a.map(l=>l.amount));
 a.sort((x,y)=>x.rem===y.rem?x.id-y.id:x.rem>y.rem?-1:1);
 for(const l of a){if(left===zero)break;l.amount++;left--;}
 return new Map(a.map(l=>[l.id,String(l.amount)]));
}
export function planAdjustment(input:AdjustmentInput,sales:AdjustmentSale[],prior:AdjustmentPrior[],moves:AdjustmentMove[]){
 if(!uniq(input.lines.map(l=>l.ledgerId))||!uniq(input.walletRefundIds)||!uniq(input.pointRefundIds)||!uniq(input.pointClawbackIds)||input.pointRefundIds.some(id=>input.pointClawbackIds.includes(id)))fail("DUPLICATE_ADJUSTMENT_EVIDENCE");
 if(!uniq(sales.map(l=>l.id)))fail("SOURCE_AMBIGUOUS");
 const selected=[...input.lines].sort((a,b)=>a.ledgerId-b.ledgerId);
 const lines=selected.map(l=>{
   const s=sales.find(s=>s.id===l.ledgerId);if(!s)fail("SOURCE_OUTSIDE_GROUP");
   const g=B(s.grossSatang),c=B(s.couponSatang),p=B(s.pointsSatang),n=B(s.netSatang),a=B(s.authorSatang),w=B(s.websiteSatang),earned=B(s.earnedPointHundredths);
   if([g,c,p,n,a,earned].some(x=>x<zero)||a>g||g!==n+c+p||n!==a+w)fail("INVALID_ORIGINAL_LEDGER");
   const old=prior.filter(r=>r.ledgerId===l.ledgerId);
   if(old.some(r=>r.cancelled))fail("SOURCE_ALREADY_CANCELLED");
   const used=sum(old.map(r=>B(r.cashSatang))),cash=B(l.cashSatang);
   if(used<zero||used+cash>n||old.some(r=>B(r.cashSatang)<=zero||B(r.authorReversalSatang)!==zero||B(r.websiteReversalSatang)!==B(r.cashSatang)||B(r.pointReturnHundredths)!==zero||B(r.pointClawbackHundredths)!==zero))fail("CUMULATIVE_REFUND_LIMIT");
   const cancel=input.kind==="cancel";
   if(cancel&&(!s.cancelledEvidence||cash!==n-used))fail("CANCELLATION_EVIDENCE_REQUIRED");
   if(!cancel&&(cash<=zero||s.cancelledEvidence))fail("COMPENSATION_REQUIRES_ACTIVE_PURCHASE");
   const author=cancel?a:zero;
   return {ledgerId:s.id,authorUserId:s.authorUserId,cancelled:cancel,cashSatang:String(cash),authorReversalSatang:String(author),websiteReversalSatang:String(cash-author),pointReturnHundredths:String(cancel?p:zero),pointClawbackHundredths:String(cancel?earned:zero),couponRestoredSatang:"0"};
 });
 const requested=[...input.walletRefundIds.map(id=>({kind:"wallet",id} as const)),...input.pointRefundIds.map(id=>({kind:"points_refund",id} as const)),...input.pointClawbackIds.map(id=>({kind:"points_clawback",id} as const))].sort((a,b)=>a.kind.localeCompare(b.kind)||a.id-b.id);
 const evidence=requested.map(r=>{const found=moves.filter(m=>m.kind===r.kind&&m.id===r.id);if(found.length!==1||!found[0].verified||found[0].claimed||B(found[0].amount)<=zero)fail("EVIDENCE_UNVERIFIED_OR_CLAIMED");return found[0];});
 const total=(key:"cashSatang"|"pointReturnHundredths"|"pointClawbackHundredths")=>sum(lines.map(l=>B(l[key])));
 const amount=(kind:AdjustmentMove["kind"])=>sum(evidence.filter(m=>m.kind===kind).map(m=>B(m.amount)));
 if(total("cashSatang")!==amount("wallet")||total("pointReturnHundredths")!==amount("points_refund")||total("pointClawbackHundredths")!==amount("points_clawback"))fail("ADJUSTMENT_EVIDENCE_AMOUNT_MISMATCH");
 const result={policy:ADJUSTMENT_POLICY,kind:input.kind,lines,evidence,reason:input.reason,evidenceSha256:input.evidenceSha256};
 return {...result,digest:digest(result)};
}

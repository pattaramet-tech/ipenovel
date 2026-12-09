import {digest} from "./authorSettlementDomain";
import {earningsPeriod} from "./authorEarningsDomain";
export const MAX_REFUND_EVIDENCE=200;
export type EvidenceLine={id:number;authorUserId:number|null;attribution:string;grossSatang:string;couponSatang:string;pointsSatang:string;netSatang:string;authorSatang:string;websiteSatang:string;shareBps:number;recognizedAt:Date;reversal:{refundTransactionId:number;authorSatang:string;refundSatang:string;websiteSatang:string;actorAdminId:number;recognizedAt:Date}|null;settlementId:number|null;paid:boolean};
export type EvidenceMove={id:number;amountSatang:string;createdAt:Date;valid:boolean};
export type RefundEvidence={kind:"wallet"|"points";id:number;recognizedAt:Date;lines:EvidenceLine[];walletRefunds:EvidenceMove[];pointsRefunds:EvidenceMove[];pointsRedemptions:EvidenceMove[];sourceVerified:boolean;truncated:boolean;legacyImport:{digest:string;rows:{ledgerId:number;authorUserId:number|null;refundSatang:string;authorSatang:string;websiteSatang:string}[]}|null;legacyReason:string|null};
const sum=(xs:string[])=>xs.reduce((n,s)=>n+BigInt(s),BigInt(0));
export function assessRefundEvidence(e:RefundEvidence,actorAdminId:number,now:Date){
  const lines=[...e.lines].sort((a,b)=>a.id-b.id);
  const wallet=[...e.walletRefunds].sort((a,b)=>a.id-b.id);
  const points=[...e.pointsRefunds].sort((a,b)=>a.id-b.id);
  const redemptions=[...e.pointsRedemptions].sort((a,b)=>a.id-b.id);
  const blockers:string[]=[];
  const add=(code:string)=>{if(!blockers.includes(code))blockers.push(code);};
  const gross=sum(lines.map(l=>l.grossSatang)),coupon=sum(lines.map(l=>l.couponSatang)),pointDiscount=sum(lines.map(l=>l.pointsSatang)),net=sum(lines.map(l=>l.netSatang)),author=sum(lines.map(l=>l.authorSatang)),website=sum(lines.map(l=>l.websiteSatang));
  const refunded=sum(wallet.map(r=>r.amountSatang)),returnedPoints=sum(points.map(r=>r.amountSatang)),redeemedPoints=sum(redemptions.map(r=>r.amountSatang));
  if(e.truncated)add("REFUND_EVIDENCE_LIMIT");
  if(!e.sourceVerified||!lines.length)add("REFUND_SOURCE_UNVERIFIED");
  if(lines.some(l=>!["author","platform"].includes(l.attribution)||(l.attribution==="author")!==(l.authorUserId!==null)))add("UNRESOLVED_ATTRIBUTION");
  if(new Set(lines.map(l=>l.id)).size!==lines.length||lines.some(l=>{
    const g=BigInt(l.grossSatang),c=BigInt(l.couponSatang),p=BigInt(l.pointsSatang),n=BigInt(l.netSatang),a=BigInt(l.authorSatang),w=BigInt(l.websiteSatang);
    return [g,c,p,n,a].some(x=>x<BigInt(0))||a>g||g!==c+p+n||n!==a+w;
  }))add("INVALID_LEDGER_AMOUNT");
  const moves=[...wallet,...points,...redemptions];
  if(moves.some(m=>!m.valid||BigInt(m.amountSatang)<=BigInt(0)||m.createdAt>now||lines.some(l=>m.createdAt<l.recognizedAt)&&!redemptions.includes(m)))add("REFUND_MOVEMENT_UNVERIFIED");
  if(!((e.kind==="wallet"?wallet:points).some(m=>m.id===e.id)))add("REFUND_EVIDENCE_MISSING");
  if(refunded>net)add("WALLET_OVER_REFUND");
  // Points use hundredths of a point, never assume they equal currency.
  if(returnedPoints>redeemedPoints)add("POINTS_OVER_REFUND");
  if(wallet.length>1||points.length>1)add("MULTIPLE_REFUNDS_REVIEW");
  if(coupon>BigInt(0)||pointDiscount>BigInt(0)||points.length>0)add("DISCOUNT_REFUND_POLICY_REQUIRED");
  if(refunded<net&&wallet.length>0)add("PARTIAL_REFUND_POLICY_REQUIRED");
  const allocated=lines.filter(l=>l.reversal!==null);
  const alreadyRecorded=e.kind==="wallet"&&lines.length>0&&allocated.length===lines.length&&allocated.every(l=>l.reversal?.refundTransactionId===e.id);
  if(allocated.length&&!alreadyRecorded)add("REFUND_ALREADY_ALLOCATED");
  if(alreadyRecorded&&lines.some(l=>l.reversal!.refundSatang!==l.netSatang||l.reversal!.authorSatang!==l.authorSatang||l.reversal!.websiteSatang!==l.websiteSatang||+l.reversal!.recognizedAt!==+e.recognizedAt))add("RECORDED_REVERSAL_MISMATCH");
  if(e.legacyReason)add(e.legacyReason);
  const supported=!!e.legacyImport&&blockers.length===0&&!alreadyRecorded;
  const recorded=alreadyRecorded&&blockers.length===0&&!!e.legacyImport;
  const status=recorded?"ALREADY_RECORDED":supported?"FULL_REFUND_RECONCILABLE":"REVIEW_REQUIRED";
  const report={version:"refund-evidence-v1",actorAdminId,kind:e.kind,refundTransactionId:e.id,recognizedAt:e.recognizedAt,periodStart:earningsPeriod(e.recognizedAt),status,blockers,lines,walletRefunds:wallet,pointsRefunds:points,pointsRedemptions:redemptions,
    totals:e.truncated?null:{grossSatang:String(gross),couponSatang:String(coupon),pointsDiscountSatang:String(pointDiscount),netSatang:String(net),originalAuthorSatang:String(author),originalWebsiteSatang:String(website),walletRefundSatang:String(refunded),returnedPointHundredths:String(returnedPoints),redeemedPointHundredths:String(redeemedPoints)},
    supportedReversal:supported?e.legacyImport:null,persisted:false,payoutReady:false,transferSupported:false} as const;
  return {...report,digest:digest(report)};
}

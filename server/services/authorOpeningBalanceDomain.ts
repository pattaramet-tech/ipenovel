import {z} from "zod";
import {digest} from "./authorSettlementDomain";

const id=z.number().int().positive().max(2147483647);
const sha=z.string().regex(/^[a-f0-9]{64}$/).refine(s=>!/^0+$/.test(s));
const instant=z.iso.datetime({offset:true}).refine(s=>Number.isFinite(Date.parse(s))).transform(s=>new Date(s).toISOString());
const amount=z.string().regex(/^(0|[1-9][0-9]{0,21})$/);
const positive=amount.refine(s=>s!=="0");
const reference=z.string().trim().toUpperCase().regex(/^[-A-Z0-9_.:/]{6,100}$/);
export const openingBalanceInput=z.object({
  cutoffAt:instant,asOfAt:instant,cutoverEvidenceSha256:sha,coverageEvidenceSha256:sha,
  priorPaymentReconciliationSha256:sha,
  sales:z.array(z.object({sourceType:z.enum(["order_item","wallet_chapter"]),sourceId:id,authorSatang:amount,ownershipRateEvidenceSha256:sha,financialEvidenceSha256:sha}).strict()).max(200),
  priorTransfers:z.array(z.object({reference,paidAt:instant,amountSatang:positive,evidenceSha256:sha}).strict()).max(200),
  unresolved:z.array(z.object({code:z.enum(["OWNERSHIP","RATE","PAYMENT","REFUND","COVERAGE","OTHER"]),evidenceSha256:sha}).strict()).max(200),
}).strict();
export type OpeningBalanceInput=z.output<typeof openingBalanceInput>;
type Sale=OpeningBalanceInput["sales"][number];
export type OpeningSourceAudit={sourceType:Sale["sourceType"];sourceId:number;recognizedAt:string|null;grossSatang:string|null;verified:boolean;captured:boolean;duplicateEntitlement:boolean;refund:boolean};
const key=(s:Pick<Sale,"sourceType"|"sourceId">)=>s.sourceType+":"+s.sourceId;
const sortKey=(a:string,b:string)=>a<b?-1:a>b?1:0;
export function reconcileOpeningBalance(input:OpeningBalanceInput,authorUserId:number,actorAdminId:number,audit:OpeningSourceAudit[],recordedRefs:string[],now:Date){
  const sales=[...input.sales].sort((a,b)=>sortKey(key(a),key(b)));
  const transfers=[...input.priorTransfers].sort((a,b)=>sortKey(a.reference,b.reference));
  const unresolved=[...input.unresolved].sort((a,b)=>sortKey(a.code+a.evidenceSha256,b.code+b.evidenceSha256));
  const blockers:string[]=[];
  if(Date.parse(input.cutoffAt)>Date.parse(input.asOfAt)||Date.parse(input.asOfAt)>+now)blockers.push("INVALID_COVERAGE_WINDOW");
  if(!sales.length&&!transfers.length)blockers.push("NO_HISTORICAL_EVIDENCE");
  if(new Set(sales.map(key)).size!==sales.length)blockers.push("DUPLICATE_SOURCE");
  if(new Set(transfers.map(t=>t.reference)).size!==transfers.length)blockers.push("DUPLICATE_TRANSFER_REFERENCE");
  if(unresolved.length)blockers.push("UNRESOLVED_HISTORICAL_EVIDENCE");
  const lookup=new Map(audit.map(a=>[key(a),a]));
  const sourceChecks=sales.map(s=>{
    const evidence=lookup.get(key(s)),issues:string[]=[];
    if(!evidence)issues.push("SOURCE_NOT_FOUND");
    else {
      if(!evidence.verified)issues.push("SOURCE_EVIDENCE_UNVERIFIED");
      if(evidence.captured)issues.push("PROSPECTIVE_LEDGER_OVERLAP");
      if(evidence.duplicateEntitlement)issues.push("DUPLICATE_ENTITLEMENT");
      if(evidence.refund)issues.push("REFUND_POLICY_REVIEW_REQUIRED");
      if(!evidence.recognizedAt||!Number.isFinite(Date.parse(evidence.recognizedAt))||Date.parse(evidence.recognizedAt)>=Date.parse(input.cutoffAt))issues.push("SOURCE_OUTSIDE_CUTOVER");
      if(evidence.grossSatang===null||BigInt(s.authorSatang)>BigInt(evidence.grossSatang))issues.push("AUTHOR_AMOUNT_UNVERIFIED");
    }
    return {...s,evidence:evidence??null,issues};
  });
  const paidChecks=transfers.map(t=>({...t,issues:[...(recordedRefs.includes(t.reference)?["PROSPECTIVE_PAYOUT_REFERENCE_OVERLAP"]:[]),...(Date.parse(t.paidAt)>Date.parse(input.asOfAt)?["TRANSFER_AFTER_AS_OF"]:[])]}));
  if(sourceChecks.some(s=>s.issues.length))blockers.push("HISTORICAL_SOURCE_REVIEW_REQUIRED");
  if(paidChecks.some(s=>s.issues.length))blockers.push("HISTORICAL_TRANSFER_REVIEW_REQUIRED");
  const earned=sales.reduce((sum,s)=>sum+BigInt(s.authorSatang),BigInt(0)),paid=transfers.reduce((sum,t)=>sum+BigInt(t.amountSatang),BigInt(0));
  const max=BigInt("10000000000000000000000");
  if(earned>=max||paid>=max)blockers.push("AMOUNT_OUT_OF_RANGE");
  const report={version:"historical-opening-draft-v1",authorUserId,actorAdminId,cutoffAt:input.cutoffAt,asOfAt:input.asOfAt,cutoverEvidenceSha256:input.cutoverEvidenceSha256,coverageEvidenceSha256:input.coverageEvidenceSha256,priorPaymentReconciliationSha256:input.priorPaymentReconciliationSha256,sourceChecks,paidChecks,unresolved,blockers,earnedSatang:blockers.length?null:String(earned),previouslyPaidSatang:blockers.length?null:String(paid),candidateOpeningBalanceSatang:blockers.length?null:String(earned-paid),status:blockers.length?"BLOCKED":"DRAFT_RECONCILED",payoutReady:false,persisted:false} as const;
  return {...report,digest:digest(report)};
}

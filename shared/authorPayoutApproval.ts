import {filterCenter,type CenterRow} from "./authorPayoutCenter";
export const PAYOUT_ACTION_LIMIT=10;
export const PAYOUT_ACTION_RECEIPT_LIMIT=5000;
export const APPROVAL_STATUSES=["review","reviewed","approved","exported","held"] as const;
export type ApprovalStatus=typeof APPROVAL_STATUSES[number];
export type ExportInfo={exportId:string;businessDate:string;batchCount:number;manifestDigest:string};
export type ApprovalRow=CenterRow&{
 approvalStatus:ApprovalStatus;expectedDigest:string|null;reviewId:number|null;bankName:string|null;bankLast4:string|null;bankRevision:number|null;exported:boolean;exportInfo?:ExportInfo|null;
};
export type PayoutSelection={userId:number;expectedDigest:string};
export type PayoutDecisionSelection=PayoutSelection&{reviewId:number};
export type PayoutExportFormat="csv"|"xlsx";
export function filterApprovalRows(rows:readonly ApprovalRow[],search:string,status:ApprovalStatus|"all",sort:"amount_desc"|"amount_asc"|"name"){
 return filterCenter(rows,search,"all",sort).map(r=>r as ApprovalRow).filter(r=>status==="all"||r.approvalStatus===status);
}
export function selectedPayoutTotal(rows:readonly ApprovalRow[]){
 return rows.some(r=>r.amountSatang===null)?null:rows.reduce((total,r)=>total+BigInt(r.amountSatang!),BigInt(0)).toString();
}

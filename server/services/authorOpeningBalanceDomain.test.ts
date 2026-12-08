import {describe,it,expect} from "vitest";
import {openingBalanceInput,reconcileOpeningBalance,type OpeningSourceAudit} from "./authorOpeningBalanceDomain";
const hash="a".repeat(64),now=new Date("2026-12-08T12:00:00Z");
const input=()=>openingBalanceInput.parse({cutoffAt:"2026-12-01T00:00:00+07:00",asOfAt:"2026-12-08T00:00:00+07:00",cutoverEvidenceSha256:hash,coverageEvidenceSha256:hash,priorPaymentReconciliationSha256:hash,sales:[{sourceType:"order_item",sourceId:1,authorSatang:"10000",ownershipRateEvidenceSha256:hash,financialEvidenceSha256:hash}],priorTransfers:[{reference:" bank-001 ",paidAt:"2026-12-02T00:00:00+07:00",amountSatang:"4000",evidenceSha256:hash}],unresolved:[]});
const source:OpeningSourceAudit={sourceType:"order_item",sourceId:1,recognizedAt:"2026-11-30T16:59:59Z",grossSatang:"20000",verified:true,captured:false,duplicateEntitlement:false,refund:false};
const check=(i=input(),a:OpeningSourceAudit[]=[source],refs:string[]=[])=>reconcileOpeningBalance(i,21,3,a,refs,now);
describe("AUTHOR-12 historical draft",()=>{
  it("subtracts verified prior payments, preserves the signed draft and never authorizes payout",()=>{
    expect(check()).toMatchObject({status:"DRAFT_RECONCILED",earnedSatang:"10000",previouslyPaidSatang:"4000",candidateOpeningBalanceSatang:"6000",payoutReady:false,persisted:false});
    const i=input();i.priorTransfers[0].amountSatang="15000";expect(check(i).candidateOpeningBalanceSatang).toBe("-5000");
  });
  it.each([["captured",{captured:true},"PROSPECTIVE_LEDGER_OVERLAP"],["refund",{refund:true},"REFUND_POLICY_REVIEW_REQUIRED"],["duplicate",{duplicateEntitlement:true},"DUPLICATE_ENTITLEMENT"],["cutoff",{recognizedAt:"2026-11-30T17:00:00Z"},"SOURCE_OUTSIDE_CUTOVER"],["missing timestamp",{recognizedAt:null},"SOURCE_OUTSIDE_CUTOVER"],["amount",{grossSatang:"9999"},"AUTHOR_AMOUNT_UNVERIFIED"],["unverified",{verified:false},"SOURCE_EVIDENCE_UNVERIFIED"]] as const)("blocks %s and suppresses partial totals",(_label,patch,reason)=>{
    const p=check(input(),[{...source,...patch}]);expect(p.status).toBe("BLOCKED");expect(p.candidateOpeningBalanceSatang).toBeNull();expect(p.sourceChecks[0].issues).toContain(reason);
  });
  it("blocks missing sources, duplicate sources and normalized reference duplicates",()=>{
    expect(check(input(),[]).sourceChecks[0].issues).toContain("SOURCE_NOT_FOUND");
    const i=input();i.sales.push({...i.sales[0]});i.priorTransfers.push({...i.priorTransfers[0]});expect(check(i).blockers).toEqual(expect.arrayContaining(["DUPLICATE_SOURCE","DUPLICATE_TRANSFER_REFERENCE"]));
  });
  it("blocks already-recorded payout references, future transfers, unresolved coverage and empty evidence",()=>{
    expect(check(input(),[source],["BANK-001"]).paidChecks[0].issues).toContain("PROSPECTIVE_PAYOUT_REFERENCE_OVERLAP");
    const i=input();i.priorTransfers[0].paidAt="2026-12-09T00:00:00Z";i.unresolved.push({code:"REFUND",evidenceSha256:hash});expect(check(i).blockers).toContain("UNRESOLVED_HISTORICAL_EVIDENCE");expect(check(i).paidChecks[0].issues).toContain("TRANSFER_AFTER_AS_OF");
    const e=input();e.sales=[];e.priorTransfers=[];expect(check(e,[]).blockers).toContain("NO_HISTORICAL_EVIDENCE");
    const f=input();f.asOfAt="2026-12-09T00:00:00Z";expect(check(f).blockers).toContain("INVALID_COVERAGE_WINDOW");
  });
  it("canonicalizes ordering and binds author, actor and evidence",()=>{
    const i=input();i.sales.push({...i.sales[0],sourceId:2});const a=[source,{...source,sourceId:2}];const first=check(i,a).digest;i.sales.reverse();expect(check(i,a.reverse()).digest).toBe(first);expect(reconcileOpeningBalance(i,22,3,a,[],now).digest).not.toBe(first);i.sales[0].ownershipRateEvidenceSha256="b".repeat(64);expect(check(i,a).digest).not.toBe(first);
  });
  it("rejects unbounded or ambiguous amounts, proof-free inputs and unexpected fields",()=>{
    const i=input();for(const bad of ["-1","01","1.01","1e3","10000000000000000000000"])expect(openingBalanceInput.safeParse({...i,sales:[{...i.sales[0],authorSatang:bad}]}).success).toBe(false);
    expect(openingBalanceInput.safeParse({...i,cutoverEvidenceSha256:"0".repeat(64)}).success).toBe(false);
    expect(openingBalanceInput.safeParse({...i,sales:Array(201).fill(i.sales[0])}).success).toBe(false);
    expect(openingBalanceInput.safeParse({...i,bankAccount:"fixture"}).success).toBe(false);
  });
});

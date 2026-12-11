import {describe,it,expect} from "vitest";
import {bahtInputToSatang,payoutBalance,normalizePayoutEvidence} from "../../shared/authorPayoutDomain";
describe("payout exact money and evidence",()=>{
  it("nets all signed receipts without floating point, preserves a negative balance",()=>{
    expect(payoutBalance([{amount:"15000"},{amount:"-5000"}])).toEqual({amountSatang:"10000",positive:true,fits:true});
    expect(payoutBalance([{amount:"100"},{amount:"-101"}])).toMatchObject({amountSatang:"-1",positive:false});
    expect(payoutBalance([])).toMatchObject({amountSatang:"0",positive:false});
    expect(payoutBalance([{amount:"9999999999999999999999"},{amount:"1"}]).fits).toBe(false);
  });
  it("converts baht strings precisely and rejects ambiguous/invalid amounts",()=>{
    expect(bahtInputToSatang("123.45")).toBe("12345");
    expect(bahtInputToSatang("0.1")).toBe("10");
    expect(bahtInputToSatang("99999999999999999999.99")).toBe("9999999999999999999999");
    for(const invalid of ["-1","1e4","1.001","1,000","01","", " 1", "100000000000000000000"])expect(bahtInputToSatang(invalid)).toBeNull();
  });
  it("requires exact amount, attestation, a normalized reference and whole seconds",()=>{
    const p={externalReference:" abc-123 ",paidAt:"2026-12-08T12:00:00+07:00",amountSatang:"10000",attestExternalTransfer:true};
    expect(normalizePayoutEvidence(p,"10000")).toEqual({reference:"ABC-123",paidAt:new Date("2026-12-08T05:00:00Z")});
    for(const change of [{attestExternalTransfer:false},{amountSatang:"10001"},{externalReference:"short"},{externalReference:"ref with spaces"},{paidAt:"bad"},{paidAt:"2026-12-08T12:00:00.123+07:00"}])expect(normalizePayoutEvidence({...p,...change},"10000")).toBeNull();
    expect(normalizePayoutEvidence({...p,amountSatang:"0"},"0")).toBeNull();
  });
});

import {centerStatus,summarizeCenter,filterCenter,type CenterRow} from "../../shared/authorPayoutCenter";
describe("payout center projections",()=>{
 const row=(userId:number,amountSatang:string|null,status:CenterRow["status"]):CenterRow=>({userId,name:"Author "+userId,penName:null,amountSatang,status,unpaidCount:1,blockers:[],activeStatus:null});
 it("uses exact signed integer totals and disjoint buckets",()=>{
 const rows=[row(1,"10000","eligible"),row(2,"9999","carry_forward"),row(3,"20000","held"),row(4,"-5000","negative"),row(5,"0","empty")];
 expect(summarizeCenter(rows)).toEqual({authorCount:5,eligibleCount:1,unknownCount:0,totals:{accumulated:"34999",eligible:"10000",carryForward:"9999",held:"20000",negative:"-5000"}});
 expect(centerStatus("10000","WAITING_PAYOUT_DAY",[])).toBe("eligible");
 expect(centerStatus("10000","READY_FOR_APPROVAL",["PAYOUT_REVIEW_STALE"])).toBe("held");
 expect(centerStatus("-1","NON_POSITIVE_BALANCE",["NON_POSITIVE_BALANCE"])).toBe("negative");
 expect(centerStatus("9999","CARRY_FORWARD",["BELOW_MINIMUM_PAYOUT"])).toBe("carry_forward");
 expect(centerStatus("0","NON_POSITIVE_BALANCE",["NON_POSITIVE_BALANCE"])).toBe("empty");
 expect(summarizeCenter([...rows,row(6,null,"held")])).toMatchObject({totals:null,eligibleCount:null,unknownCount:1});
 });
 it("searches globally and sorts large signed amounts without Number coercion",()=>{
 const rows=[row(1,"9007199254740993","eligible"),row(2,"9007199254740992","eligible"),row(3,"-1","negative"),row(4,null,"held")];
 expect(filterCenter(rows,"","all","amount_desc").map(x=>x.userId)).toEqual([1,2,3,4]);
 expect(filterCenter(rows,"","all","amount_asc").map(x=>x.userId)).toEqual([3,2,1,4]);
 expect(filterCenter(rows,"author 2","eligible","name").map(x=>x.userId)).toEqual([2]);
 });
});
import {resolvePayoutRow,summarizeResolution,filterResolution} from "../../shared/authorPayoutResolution";
describe("AUTHOR-14C resolution presentation",()=>{
 const row=(userId:number,amountSatang:string|null,blockers:string[],eligibility:string,unsettled=0)=>resolvePayoutRow({userId,name:"Author "+userId,penName:null,amountSatang,status:"held",unpaidCount:1,blockers,activeStatus:null},eligibility,unsettled);
 it("groups once by deterministic primary reason and retains secondary filters",()=>{
   const rows=[row(1,"20000",["BANK_NOT_CONFIGURED","UNRECONCILED_WALLET_REFUND"],"RECONCILIATION_REQUIRED",2),row(2,"9999",["BELOW_MINIMUM_PAYOUT"],"CARRY_FORWARD"),row(3,"-5000",["NON_POSITIVE_BALANCE","BANK_NOT_CONFIGURED"],"NON_POSITIVE_BALANCE"),row(4,"10000",[],"WAITING_PAYOUT_DAY"),row(5,"0",["NON_POSITIVE_BALANCE"],"NON_POSITIVE_BALANCE",1)];
   expect(rows.map(r=>r.resolution.status)).toEqual(["held","carry_forward","negative","waiting","unsettled"]);
   expect(rows[0].resolution).toMatchObject({primaryReason:"UNRECONCILED_WALLET_REFUND",reasons:["UNRECONCILED_WALLET_REFUND","BANK_NOT_CONFIGURED","UNSETTLED_SALES"],unsettledSaleCount:2});
   const s=summarizeResolution(rows);
   expect(s.amountSatang).toBe("34999");
   expect(s.groups.reduce((n,g)=>n+g.count,0)).toBe(5);
   expect(s.groups.reduce((n,g)=>n+BigInt(g.amountSatang!),BigInt(0))).toBe(BigInt(34999));
   expect(filterResolution(rows,"","all","BANK_NOT_CONFIGURED","amount_desc").map(r=>r.userId)).toEqual([1,3]);
   expect(filterResolution(rows,"author 3","negative","BANK_NOT_CONFIGURED","name").map(r=>r.userId)).toEqual([3]);
 });
 it("distinguishes normal schedule, no balance and informational unclosed sales without inventing holds",()=>{
   expect(row(1,"10000",[],"READY_FOR_APPROVAL",4).resolution).toMatchObject({status:"ready",primaryReason:"READY_FOR_APPROVAL",reasons:["READY_FOR_APPROVAL","UNSETTLED_SALES"]});
   expect(row(2,"0",["NON_POSITIVE_BALANCE"],"NON_POSITIVE_BALANCE").resolution.status).toBe("empty");
   expect(row(3,"9999",["BELOW_MINIMUM_PAYOUT","BANK_UNAVAILABLE"],"RECONCILIATION_REQUIRED").resolution).toMatchObject({status:"held",primaryReason:"BANK_UNAVAILABLE",reasons:["BANK_UNAVAILABLE","BELOW_MINIMUM_PAYOUT"]});
   expect(row(4,"10000",["NEW_UNKNOWN_BLOCKER"],"RECONCILIATION_REQUIRED").resolution.primaryReason).toBe("OTHER_BLOCKER");
   expect(row(5,"10000",["ACCOUNT_MERGE_GUARD","BANK_UNAVAILABLE"],"RECONCILIATION_REQUIRED").resolution.primaryReason).toBe("ACCOUNT_MERGE_GUARD");
 });
 it("never reports a truncated total, sorts exact signed integers, and deduplicates reasons",()=>{
   const rows=[row(1,null,["PAYOUT_BATCH_LIMIT","PAYOUT_BATCH_LIMIT"],"RECONCILIATION_REQUIRED"),row(2,"9007199254740993",[],"READY_FOR_APPROVAL"),row(3,"9007199254740992",[],"READY_FOR_APPROVAL")];
   expect(rows[0].resolution.reasons).toEqual(["PAYOUT_BATCH_LIMIT"]);
   expect(summarizeResolution(rows)).toMatchObject({unknownCount:1,amountSatang:null,groups:expect.arrayContaining([{reason:"PAYOUT_BATCH_LIMIT",count:1,unknownCount:1,amountSatang:null},{reason:"READY_FOR_APPROVAL",count:2,unknownCount:0,amountSatang:"18014398509481985"}])});
   expect(filterResolution(rows,"","all","all","amount_desc").map(r=>r.userId)).toEqual([2,3,1]);
 });
});
import {transferFile} from "./authorPayoutTransferFile";
import * as XLSX from "xlsx";
import {filterApprovalRows,selectedPayoutTotal,type ApprovalRow} from "../../shared/authorPayoutApproval";
describe("AUTHOR-14D exact transfer files and selection",()=>{
 it("keeps exact account digits and money, neutralizes CSV formula prefixes, writes literal XLSX cells",()=>{
  const rows=[{reviewId:1,bankName:"-Fixture Bank",accountHolder:"-Fixture Holder",accountNumber:"0000123456789012",amountSatang:"9999999999999999999999"}];
  const csv=transferFile("csv","fixture","2026-12-16",rows);
  expect(Buffer.from(csv.base64,"base64").toString("utf8")).toContain('"\'-Fixture Bank","\'-Fixture Holder","0000123456789012","99999999999999999999.99"'.replace(/\\'/g,"'"));
  const file=transferFile("xlsx","fixture","2026-12-16",rows);
  const book=XLSX.read(Buffer.from(file.base64,"base64"),{type:"buffer"}),s=book.Sheets[book.SheetNames[0]];
  expect(s.D2).toMatchObject({t:"s",v:"-Fixture Bank"});expect(s.D2.f).toBeUndefined();
  expect(s.F2).toMatchObject({t:"s",v:"0000123456789012"});expect(s.G2).toMatchObject({t:"s",v:"99999999999999999999.99"});
 });
 it("filters globally and sums integer strings without rounding",()=>{
  const row=(userId:number,amountSatang:string|null,approvalStatus:ApprovalRow["approvalStatus"]):ApprovalRow=>({userId,name:"Author "+userId,penName:null,amountSatang,status:"eligible",unpaidCount:1,blockers:[],activeStatus:null,approvalStatus,expectedDigest:"a".repeat(64),reviewId:null,bankName:null,bankLast4:null,bankRevision:null,exported:false});
  const rows=[row(1,"9007199254740993","review"),row(2,"9007199254740992","review"),row(3,null,"held")];
  expect(filterApprovalRows(rows,"","review","amount_desc").map(r=>r.userId)).toEqual([1,2]);
  expect(filterApprovalRows(rows,"author 2","all","name").map(r=>r.userId)).toEqual([2]);
  expect(selectedPayoutTotal(rows.slice(0,2))).toBe("18014398509481985");expect(selectedPayoutTotal(rows)).toBeNull();
 });
});
import {describe,it,expect} from "vitest";
import {payoutEligibility,payoutSchedule} from "./authorPayoutPolicy";
import {payoutBalance} from "../../shared/authorPayoutDomain";
const due=new Date("2026-12-15T17:00:00Z");
describe("AUTHOR-11 payout policy",()=>{
  it.each([["9999","CARRY_FORWARD"],["10000","READY_FOR_APPROVAL"],["10001","READY_FOR_APPROVAL"],["0","NON_POSITIVE_BALANCE"],["-1","NON_POSITIVE_BALANCE"]])("classifies %s satang",(amount,status)=>{
    expect(payoutEligibility(amount,[],due).status).toBe(status);
  });
  it("carries all signed receipts and does not select only positive ones",()=>{
    expect(payoutEligibility(payoutBalance([{amount:"15000"},{amount:"-5001"}]).amountSatang,[],due).status).toBe("CARRY_FORWARD");
    expect(payoutEligibility(payoutBalance([{amount:"6000"},{amount:"5000"}]).amountSatang,[],due).status).toBe("READY_FOR_APPROVAL");
    expect(payoutEligibility("10000",["UNCLOSED_REVERSALS"],due).status).toBe("RECONCILIATION_REQUIRED");
  });
  it.each([
    ["2026-12-15T16:59:59Z","2026-12-15",false,"2026-12-16"],
    ["2026-12-15T17:00:00Z","2026-12-16",true,"2026-12-16"],
    ["2026-12-16T16:59:59Z","2026-12-16",true,"2026-12-16"],
    ["2026-12-16T17:00:00Z","2026-12-17",false,"2027-01-01"],
    ["2026-12-31T16:59:59Z","2026-12-31",false,"2027-01-01"],
    ["2026-12-31T17:00:00Z","2027-01-01",true,"2027-01-01"],
    ["2028-02-29T17:00:00Z","2028-03-01",true,"2028-03-01"]
  ])("uses Bangkok boundary %s",(instant,businessDate,isPayoutDay,nextPayoutDate)=>{
    expect(payoutSchedule(new Date(instant as string))).toEqual({businessDate,isPayoutDay,nextPayoutDate});
  });
  it("waits for next payout day while review can be prepared",()=>{
    expect(payoutEligibility("10000",[],new Date("2026-12-17T00:00:00Z")).status).toBe("WAITING_PAYOUT_DAY");
  });
});

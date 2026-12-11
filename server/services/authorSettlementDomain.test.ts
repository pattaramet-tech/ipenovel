import {describe,it,expect} from "vitest";
import {canClosePeriod,periodEnd,settlementTotals,digest} from "./authorSettlementDomain";
const sale={id:1,periodStart:"2026-12-01",grossSatang:"10000",couponSatang:"2000",pointsSatang:"1000",netSatang:"7000",authorSatang:"5000",websiteSatang:"2000"};
describe("settlement accounting",()=>{
  it.each([["2026-12-01","2026-12-16"],["2026-12-16","2027-01-01"],["2028-02-16","2028-03-01"]])("period %s ends %s",(start,end)=>expect(periodEnd(start)).toBe(end));
  it("closes at Bangkok midnight not UTC",()=>{
    expect(canClosePeriod("2026-12-01",new Date("2026-12-15T16:59:59Z"))).toBe(false);
    expect(canClosePeriod("2026-12-01",new Date("2026-12-15T17:00:00Z"))).toBe(true);
    expect(canClosePeriod("2026-12-16",new Date("2026-12-31T17:00:00Z"))).toBe(true);
  });
  it.each(["2026-12-02","2026-13-16","0000-01-01","2100-01-01"])("rejects %s",p=>expect(()=>periodEnd(p)).toThrow());
  it("preserves site discount subsidy and carries late entries",()=>{
    expect(settlementTotals("2026-12-16",[sale],[])).toMatchObject({grossSatang:"10000",couponSatang:"2000",pointsSatang:"1000",netSatang:"7000",authorSatang:"5000",websiteSatang:"2000",settledAuthorSatang:"5000",lateCount:1});
    expect(settlementTotals("2026-12-16",[{...sale,netSatang:"0",couponSatang:"9000",websiteSatang:"-5000"}],[]).websiteSatang).toBe("-5000");
  });
  it("keeps signed negative reversal balance",()=>{
    const rev={ledgerId:1,periodStart:"2026-12-16",refundSatang:"10000",authorSatang:"5000",websiteSatang:"5000"};
    expect(settlementTotals("2026-12-16",[],[rev])).toMatchObject({settledAuthorSatang:"-5000",reversedAuthorSatang:"5000",refundSatang:"10000"});
  });
  it("rejects duplicate, future and unreconciled evidence",()=>{
    expect(()=>settlementTotals("2026-12-16",[sale,sale],[])).toThrow("DUPLICATE");
    expect(()=>settlementTotals("2026-11-16",[sale],[])).toThrow("FUTURE");
    expect(()=>settlementTotals("2026-12-16",[{...sale,netSatang:"1"}],[])).toThrow("INVALID");
    expect(()=>settlementTotals("2026-12-16",[],[{ledgerId:1,periodStart:"2026-12-01",refundSatang:"1",authorSatang:"2",websiteSatang:"1"}])).toThrow("INVALID");
  });
  it("digest binds exact evidence",()=>{
    expect(digest([sale])).toBe(digest([sale]));
    expect(digest([sale])).not.toBe(digest([{...sale,id:2}]));
  });
});

import {settlementPeriodInput} from "../../shared/authorPayoutPeriods";
describe("AUTHOR-14B period picker",()=>{
 it("accepts only half-month boundaries in the existing supported range",()=>{
  expect(settlementPeriodInput("2026-12","16")).toBe("2026-12-16");
  expect(settlementPeriodInput("2026-12","01")).toBe("2026-12-01");
  for(const [m,h] of [["1999-12","01"],["2100-01","16"],["2026-13","01"],["2026-12","15"],["","01"]])expect(settlementPeriodInput(m,h)).toBeNull();
 });
});
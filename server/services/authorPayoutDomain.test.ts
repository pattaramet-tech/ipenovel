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

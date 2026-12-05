import {describe,it,expect} from "vitest";
import {weeklyNovelRange,positiveWeeklyRanking} from "./weeklyNovelRanking";
import {aggregateSales,type SalesInput,type OrderFact,type LedgerFact} from "./financialAnalyticsDomain";
const now=new Date("2026-12-06T23:59:59.999+07:00");
const range=weeklyNovelRange(undefined,now);
const at=range.start!+10;
const order=(id:number,novelId:number,overrides:Partial<OrderFact>={}):OrderFact=>({id,userId:1,subtotal:"100.00",discountAmount:"0.00",pointsDiscountAmount:"0.00",totalAmount:"100.00",status:"approved",paymentStatus:"approved",paymentState:"approved",source:"manual",at,items:[{id,novelId,episodeId:id,unitPrice:"100.00",discountAmount:"0.00",finalPrice:"100.00"}],wallet:[],points:[],...overrides});
const input=(overrides:Partial<SalesInput>):SalesInput=>({orders:[],chapters:[],topups:[],ledger:[],merges:[],...overrides});
describe("weekly ranking calendar",()=>{
  it("uses Thai Monday midnight and inclusive Sunday, with an exclusive next Monday",()=>{
    expect(range.startDate).toBe("2026-11-30");expect(range.endDate).toBe("2026-12-06");
    expect(range.start).toBe(Date.parse("2026-11-29T17:00:00Z")/1000);
    const next=weeklyNovelRange(undefined,new Date("2026-12-06T17:00:00Z"));
    expect(next.startDate).toBe("2026-12-07");expect(next.end).toBe(next.start);
    expect(weeklyNovelRange("2026-11-30",new Date("2026-12-07T00:00:00+07:00")).end).toBe(next.start);
  });
  it("handles year rollover and refuses invalid/future/non-Monday dates",()=>{
    const r=weeklyNovelRange(undefined,new Date("2027-01-01T05:00:00+07:00"));
    expect(r.startDate).toBe("2026-12-28");expect(r.endDate).toBe("2027-01-03");
    for(const invalid of ["2026-12-01","2026-02-30","2026-12-14","2026-2-2","1999-12-27"])
      expect(()=>weeklyNovelRange(invalid,now)).toThrow();
  });
});
describe("weekly ranking financial evidence",()=>{
  it("keeps financial dashboard totals unchanged but excludes unverified rank sources",()=>{
    const facts=input({orders:[order(1,1),order(2,2,{source:"legacy"}),order(3,3,{source:"wallet"}),
      order(4,4,{pointsDiscountAmount:"10.00",totalAmount:"90.00"}),order(5,5,{userId:null}),
      order(6,6,{status:"pending",paymentStatus:"unpaid",paymentState:"pending"}),order(7,7,{at:null}),
      order(8,8,{at:range.start!-1}),order(9,9,{at:Date.parse("2026-12-07T00:00:00+07:00")/1000})]});
    const normal=aggregateSales(facts,range),strict=aggregateSales(facts,range,undefined,{verifiedNovelRanking:true});
    expect(strict.totals).toEqual(normal.totals);expect(strict.customers).toEqual(normal.customers);
    expect(strict.issues).toEqual(normal.issues);expect(normal.ranking.length).toBe(5);
    expect(positiveWeeklyRanking(strict.ranking).map(n=>n.novelId)).toEqual([1]);
  });
  it("allocates discounts and subtracts only verified refunds in their own week",()=>{
    const debit:LedgerFact={id:1,userId:1,type:"debit",referenceType:"order",referenceId:1,amount:"80.00",at:range.start!-10};
    const refund:LedgerFact={...debit,id:2,type:"refund",amount:"30.00",at};
    const old=order(1,1,{source:"wallet",at:debit.at,discountAmount:"20.00",totalAmount:"80.00",wallet:[debit,refund]});
    const fresh=order(2,1,{subtotal:"200.00",discountAmount:"20.00",pointsDiscountAmount:"10.00",totalAmount:"170.00",
      items:[{id:2,novelId:1,episodeId:2,unitPrice:"100.00",finalPrice:"100.00",discountAmount:"0.00"},{id:3,novelId:2,episodeId:3,unitPrice:"100.00",finalPrice:"100.00",discountAmount:"0.00"}],
      points:[{id:3,userId:1,type:"redeem",amount:"10.00",at}]});
    const r=aggregateSales(input({orders:[old,fresh],ledger:[refund]}),range,undefined,{verifiedNovelRanking:true});
    expect(positiveWeeklyRanking(r.ranking).map(n=>[n.novelId,n.net])).toEqual([[2,8500],[1,5500]]);
  });
  it("sorts ties by paid distinct buyers then stable novel ID, excludes zero and negative net",()=>{
    const rows=[{novelId:9,net:100,buyers:2},{novelId:2,net:100,buyers:1},{novelId:3,net:100,buyers:2},{novelId:1,net:0,buyers:10},{novelId:4,net:-100,buyers:1}].map(n=>({...n,purchaseCount:1,soldEpisodesCount:1}));
    expect(positiveWeeklyRanking(rows).map(n=>n.novelId)).toEqual([3,9,2]);
  });
});

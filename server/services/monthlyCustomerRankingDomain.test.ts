import {describe,it,expect} from "vitest";
import {customerMonthRange,rankMonthlyCustomers,type RankedCustomerSource} from "./monthlyCustomerRankingDomain";
const customer=(userId:number,directOrders:number,topupPrincipal:number,novelNet=0):RankedCustomerSource=>({
  userId,directOrders,topupPrincipal,novelNet,cashReceipts:directOrders+topupPrincipal,
  orderNet:directOrders,walletOrders:0,chapterSpend:0,walletRefund:0,pointsDiscount:0,couponDiscount:0,topupBonus:0,orders:0,topups:0,chapters:0,
});
const identity=(id:number)=>({id,name:"Fixture "+id});
describe("monthly customer ranking",()=>{
  it("caps at ten, uses verified direct + principal, deterministic ties, and ignores input ordering",()=>{
    const rows=[...Array.from({length:12},(_,i)=>customer(i+1,100,100,50000-i)),customer(13,0,0,100000)];
    const ids=rows.map(c=>identity(c.userId));
    const r=rankMonthlyCustomers(rows.reverse(),ids,"cashReceipts");
    expect(r.customers.map(c=>[c.rank,c.userId,c.cashReceipts])).toEqual(Array.from({length:10},(_,i)=>[i+1,i+1,200]));
    expect(r.eligibleCount).toBe(12);expect(r.attributedCash).toBe(2400);
  });
  it("supports independent spend and topup rankings without summing wallet usage twice",()=>{
    const a=customer(1,100,100,10000),b=customer(2,0,500,20),c=customer(3,0,0,-100);
    a.topupBonus=999999;a.walletOrders=9000;
    const ids=[1,2,3].map(identity);
    expect(rankMonthlyCustomers([a,b,c],ids,"cashReceipts").customers.map(c=>c.userId)).toEqual([2,1]);
    expect(rankMonthlyCustomers([a,b,c],ids,"novelNet").customers.map(c=>c.userId)).toEqual([1,2]);
    expect(rankMonthlyCustomers([a,b,c],ids,"topupPrincipal").customers.map(c=>c.userId)).toEqual([2,1]);
  });
  it("excludes nonexistent identities and reports their cash separately, not at the expense of a top ten slot",()=>{
    const rows=[customer(9,50000,0),customer(1,100,100)];
    const r=rankMonthlyCustomers(rows,[identity(1)],"cashReceipts");
    expect(r.customers.map(c=>c.userId)).toEqual([1]);
    expect(r).toMatchObject({missingIdentityCount:1,missingIdentityCash:50000,attributedCash:200});
    expect(()=>rankMonthlyCustomers([rows[1],rows[1]],[identity(1)],"cashReceipts")).toThrow("DUPLICATE_CUSTOMER_SOURCE");
  });
  it("uses Bangkok month boundaries, leap years, and caps the current month at the request instant",()=>{
    const now=new Date("2028-02-29T17:00:00Z");
    const feb=customerMonthRange("2028-02",now);
    expect(feb.start).toBe(Date.parse("2028-02-01T00:00:00+07:00")/1000);
    expect(feb.end).toBe(Date.parse("2028-03-01T00:00:00+07:00")/1000);
    expect(feb.endDate).toBe("2028-02-29");
    expect(customerMonthRange("2028-03",new Date("2028-03-01T05:15:00+07:00")).end-customerMonthRange("2028-03",now).start!).toBe(18900);
    for(const m of ["2028-00","2028-13","2028-4","2028-04","1999-12","abcd-01"])expect(()=>customerMonthRange(m,now)).toThrow("INVALID_CUSTOMER_MONTH");
  });
});

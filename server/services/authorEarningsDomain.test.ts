import {describe,it,expect} from "vitest";
import {allocateEarningsOrder,earningsPeriod,splitEarnings} from "./authorEarningsDomain";
const item=(id:number,price:string)=>({id,novelId:id,episodeId:id,unitPrice:price,discountAmount:"0.00",finalPrice:price});
describe("author earnings accounting",()=>{
  it("website absorbs coupon and points, even a negative residual",()=>{
    expect(splitEarnings(10000,2000,1000,5000)).toEqual({grossSatang:"10000",couponSatang:"2000",pointsSatang:"1000",netSatang:"7000",authorSatang:"5000",websiteSatang:"2000"});
    expect(splitEarnings(10000,9000,1000,5000)).toMatchObject({netSatang:"0",authorSatang:"5000",websiteSatang:"-5000"});
  });
  it("allocates exact satang deterministically across all lines",()=>{
    const rows=allocateEarningsOrder({subtotal:"3.03",discountAmount:"0.01",pointsDiscountAmount:"0.02",totalAmount:"3.00"},[item(3,"1.01"),item(1,"1.01"),item(2,"1.01")]);
    expect(rows.map(x=>[x.item.id,x.couponSatang,x.pointsSatang,x.netSatang])).toEqual([[1,1,0,100],[2,0,1,100],[3,0,1,100]]);
  });
  it("package incremental price is the base, never full catalog price",()=>{
    const [line]=allocateEarningsOrder({subtotal:"25.00",discountAmount:"5.00",pointsDiscountAmount:"0.00",totalAmount:"20.00"},[item(1,"25.00")]);
    expect(splitEarnings(line.grossSatang,line.couponSatang,line.pointsSatang,6000)).toMatchObject({authorSatang:"1500",websiteSatang:"500"});
  });
  it("rejects unreconciled, duplicate and ambiguous item amounts",()=>{
    const order={subtotal:"10.00",discountAmount:"1.00",pointsDiscountAmount:"0.00",totalAmount:"9.00"};
    expect(()=>allocateEarningsOrder({...order,totalAmount:"8.00"},[item(1,"10.00")])).toThrow();
    expect(()=>allocateEarningsOrder(order,[item(1,"5.00"),item(1,"5.00")])).toThrow();
    expect(()=>allocateEarningsOrder(order,[{...item(1,"10.00"),discountAmount:"1.00",finalPrice:"9.00"}])).toThrow();
    expect(()=>splitEarnings(100,0,0,10001)).toThrow();
  });
  it("rounds each line exactly, handles zero/full rate and maximum order amounts",()=>{
    expect(splitEarnings(1,0,0,5000).authorSatang).toBe("1");
    expect(splitEarnings(100,0,0,0).authorSatang).toBe("0");
    expect(splitEarnings(100,10,0,10000).websiteSatang).toBe("-10");
    expect(splitEarnings(999999999999,0,0,10000).authorSatang).toBe("999999999999");
  });
  it.each([["2026-12-15T16:59:59Z","2026-12-01"],["2026-12-15T17:00:00Z","2026-12-16"],["2026-12-31T17:00:00Z","2027-01-01"]])("uses Bangkok period for %s",(date,period)=>expect(earningsPeriod(new Date(date))).toBe(period));
});

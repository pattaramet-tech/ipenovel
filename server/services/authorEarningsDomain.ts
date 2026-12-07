import {getBangkokBusinessDate} from "../_core/timezone";
import {allocateSatang,satang} from "./financialAnalyticsDomain";
export const EARNINGS_METHODOLOGY="prospective-v1";
export function earningsPeriod(at:Date){
  const day=getBangkokBusinessDate(at);
  return day.slice(0,7)+(Number(day.slice(8))<16?"-01":"-16");
}
type MoneyInput={subtotal:unknown;discountAmount:unknown;pointsDiscountAmount:unknown;totalAmount:unknown};
type Item={id:number;novelId:number;episodeId:number;unitPrice:unknown;discountAmount:unknown;finalPrice:unknown};
export function allocateEarningsOrder(order:MoneyInput,input:Item[]){
  const items=[...input].sort((a,b)=>a.id-b.id);
  const gross=satang(order.subtotal),coupon=satang(order.discountAmount),points=satang(order.pointsDiscountAmount),net=satang(order.totalAmount);
  if(Math.min(gross,coupon,points,net)<0||gross-coupon-points!==net||!items.length||new Set(items.map(i=>i.id)).size!==items.length)throw Error("EARNINGS_ORDER_MISMATCH");
  // Current checkout stores the incremental post-upgrade-credit price as
  // unitPrice/finalPrice, and header-only coupon and points discounts.
  // Do not guess the coupon/points split for historical preallocated items.
  const bases=items.map(i=>{
    const price=satang(i.finalPrice);
    if(price<0||satang(i.unitPrice)!==price||satang(i.discountAmount)!==0||i.id<=0||i.novelId<=0||i.episodeId<=0)throw Error("EARNINGS_ITEM_MISMATCH");
    return price;
  });
  if(bases.reduce((a,b)=>a+b,0)!==gross)throw Error("EARNINGS_ORDER_MISMATCH");
  const cp=allocateSatang(coupon,bases),after=bases.map((v,i)=>v-cp[i]),pt=allocateSatang(points,after);
  return items.map((item,i)=>({item,grossSatang:bases[i],couponSatang:cp[i],pointsSatang:pt[i],netSatang:after[i]-pt[i]}));
}
export function splitEarnings(grossSatang:number,couponSatang:number,pointsSatang:number,shareBps:number){
  if([grossSatang,couponSatang,pointsSatang,shareBps].some(x=>!Number.isSafeInteger(x)||x<0)||shareBps>10000||couponSatang+pointsSatang>grossSatang)throw Error("EARNINGS_INVALID_AMOUNT");
  // Round half up at the immutable source line. Never float baht.
  const authorSatang=Number((BigInt(grossSatang)*BigInt(shareBps)+BigInt(5000))/BigInt(10000));
  const netSatang=grossSatang-couponSatang-pointsSatang;
  return {grossSatang:String(grossSatang),couponSatang:String(couponSatang),pointsSatang:String(pointsSatang),netSatang:String(netSatang),authorSatang:String(authorSatang),websiteSatang:String(netSatang-authorSatang)};
}

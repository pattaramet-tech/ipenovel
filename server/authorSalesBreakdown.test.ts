import { describe, expect, it } from "vitest";
import { addAuthorSalesBreakdowns, orderSalesBreakdown, walletSalesBreakdown } from "./authorSalesBreakdown";
import { splitEarnings } from "./services/authorEarningsDomain";

describe("Author Analytics sales breakdown", () => {
  it("separates coupon and points, without changing author share", () => {
    expect(orderSalesBreakdown({ grossBeforeDiscount: "100.00", afterCoupon: "98.00", revenue: "95.00", unknownDiscounts: 0 }))
      .toEqual({ gross: 10000, coupon: 200, points: 300, net: 9500 });
    expect(splitEarnings(10000, 200, 300, 5000)).toMatchObject({ authorSatang: "5000", websiteSatang: "4500" });
  });
  it("preserves cent reconciliation across rounding and direct Wallet sales", () => {
    const order = orderSalesBreakdown({ grossBeforeDiscount: "1.00", afterCoupon: "0.67", revenue: "0.33", unknownDiscounts: "0" });
    const sum = addAuthorSalesBreakdowns(order, walletSalesBreakdown(30));
    expect(sum).toEqual({ gross: 3100, coupon: 33, points: 34, net: 3033 });
  });
  it("does not present unreconciled historical discounts as zero or verified", () => {
    const order = orderSalesBreakdown({ grossBeforeDiscount: "100.00", afterCoupon: "99.00", revenue: "95.00", unknownDiscounts: 1 });
    expect(addAuthorSalesBreakdowns(order, walletSalesBreakdown(30))).toEqual({ gross: 13000, coupon: null, points: null, net: 12500 });
  });
});

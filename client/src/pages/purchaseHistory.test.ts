import { describe, expect, it } from "vitest";
import { purchaseActionHref, isReceiptId, formatPurchaseMoney } from "@shared/purchaseHistory";

describe("purchase receipt navigation", () => {
  it("builds only fixed internal routes from qualified ids", () => {
    expect(purchaseActionHref({ kind: "chapter", id: 12 })).toBe("/orders/chapters/12");
    expect(purchaseActionHref({ kind: "order", id: 15 })).toBe("/orders/15");
    for (const target of [{kind:"chapter",id:"12"}, {kind:"order",id:-1}, {kind:"https://evil.example",id:1}, {kind:"chapter",id:2147483648}, {kind:"order",id:NaN}, null]) {
      expect(purchaseActionHref(target)).toBeNull();
    }
    expect(isReceiptId(0)).toBe(false);
    expect(formatPurchaseMoney("2.00")).toBe("2.00");
  });
});

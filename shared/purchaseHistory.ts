/** Only these self-owned receipt identifiers can produce a purchase deep link.
 * Never accept arbitrary URLs or event payload URLs. */
export type PurchaseAction = { kind: "chapter" | "order"; id: number };

export function isReceiptId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
}

export function isPurchaseAction(value: unknown): value is PurchaseAction {
  if (!value || typeof value !== "object") return false;
  const action = value as Partial<PurchaseAction>;
  return (action.kind === "chapter" || action.kind === "order") && isReceiptId(action.id);
}

export function purchaseActionHref(action: unknown): string | null {
  if (!isPurchaseAction(action)) return null;
  return action.kind === "chapter" ? `/orders/chapters/${action.id}` : `/orders/${action.id}`;
}

export function formatPurchaseMoney(value: string | number): string {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—";
}

export function formatPurchaseTime(value: Date | string): string {
  return new Date(value).toLocaleString("th-TH", { timeZone: "Asia/Bangkok" });
}

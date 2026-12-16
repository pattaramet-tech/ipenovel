export type AuthorSalesBreakdown = {
  gross: number;
  coupon: number | null;
  points: number | null;
  net: number;
};

// Analytics values are integer satang, from the same per-novel rounding
// boundary as legacy net revenue. These are not settlement ledger amounts.
export const emptyAuthorSalesBreakdown: AuthorSalesBreakdown = {
  gross: 0, coupon: 0, points: 0, net: 0,
};
const satang = (baht: number | string) => Math.round(Number(baht) * 100);

export function orderSalesBreakdown(row: {
  grossBeforeDiscount: string; afterCoupon: string; revenue: string; unknownDiscounts: number | string;
}): AuthorSalesBreakdown {
  const gross = satang(row.grossBeforeDiscount);
  const net = satang(row.revenue);
  const afterCoupon = satang(row.afterCoupon);
  if (Number(row.unknownDiscounts) !== 0 || gross < afterCoupon || afterCoupon < net) {
    return { gross, net, coupon: null, points: null };
  }
  return { gross, net, coupon: gross - afterCoupon, points: afterCoupon - net };
}

export function walletSalesBreakdown(revenue: number): AuthorSalesBreakdown {
  const amount = satang(revenue);
  return { ...emptyAuthorSalesBreakdown, gross: amount, net: amount };
}

export function addAuthorSalesBreakdowns(a: AuthorSalesBreakdown, b: AuthorSalesBreakdown): AuthorSalesBreakdown {
  return {
    gross: a.gross + b.gross,
    net: a.net + b.net,
    coupon: a.coupon === null || b.coupon === null ? null : a.coupon + b.coupon,
    points: a.points === null || b.points === null ? null : a.points + b.points,
  };
}

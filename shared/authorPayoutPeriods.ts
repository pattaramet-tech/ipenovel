export const SETTLEMENT_PAGE_SIZE=10;
export const SETTLEMENT_BULK_LIMIT=10;
export const SETTLEMENT_PERIOD_MIN="2000-01";
export const SETTLEMENT_PERIOD_MAX="2099-12";
export function settlementPeriodInput(month:string,half:string):string|null{
  if(!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)||month<SETTLEMENT_PERIOD_MIN||month>SETTLEMENT_PERIOD_MAX||!["01","16"].includes(half))return null;
  return month+"-"+half;
}
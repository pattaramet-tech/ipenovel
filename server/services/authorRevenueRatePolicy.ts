import { getBangkokBusinessDate } from "../_core/timezone";
export const DEFAULT_AUTHOR_SHARE_BPS=5000;
export function nextAuthorRateDate(now:Date){
  const today=getBangkokBusinessDate(now);
  const [year,month,day]=today.split("-").map(Number);
  if(day<16)return today.slice(0,7)+"-16";
  return new Date(Date.UTC(year,month,1)).toISOString().slice(0,10);
}
export function authorRateDate(now:Date){return getBangkokBusinessDate(now);}

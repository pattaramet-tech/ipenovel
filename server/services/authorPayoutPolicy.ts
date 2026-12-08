import {getBangkokBusinessDate} from "../_core/timezone";
import {nextAuthorRateDate} from "./authorRevenueRatePolicy";

export const MIN_PAYOUT_SATANG="10000";
export function payoutSchedule(now:Date){
  const businessDate=getBangkokBusinessDate(now);
  const isPayoutDay=businessDate.endsWith("-01")||businessDate.endsWith("-16");
  return {businessDate,isPayoutDay,nextPayoutDate:isPayoutDay?businessDate:nextAuthorRateDate(now)};
}
export function payoutEligibility(amountSatang:string,blockers:readonly string[],now:Date){
  const schedule=payoutSchedule(now);
  const amount=BigInt(amountSatang);
  const status=amount<=BigInt(0)?"NON_POSITIVE_BALANCE":
    blockers.some(b=>b!=="BELOW_MINIMUM_PAYOUT")?"RECONCILIATION_REQUIRED":
    amount<BigInt(MIN_PAYOUT_SATANG)?"CARRY_FORWARD":
    !schedule.isPayoutDay?"WAITING_PAYOUT_DAY":"READY_FOR_APPROVAL";
  return {...schedule,minimumSatang:MIN_PAYOUT_SATANG,status} as const;
}

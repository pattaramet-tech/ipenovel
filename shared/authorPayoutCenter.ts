// Dashboard presentation of the existing payout plan, never a second settlement engine.
export const PAYOUT_CENTER_LIMIT=100;
export type CenterStatus="eligible"|"carry_forward"|"held"|"negative"|"empty";
export type CenterRow={userId:number;name:string|null;penName:string|null;amountSatang:string|null;unpaidCount:number;status:CenterStatus;blockers:string[];activeStatus:"reviewed"|"approved"|null};
export function centerStatus(amountSatang:string,eligibility:string,blockers:readonly string[]):CenterStatus{
  if(BigInt(amountSatang)<BigInt(0))return "negative";
  if(blockers.some(b=>b!=="BELOW_MINIMUM_PAYOUT"&&b!=="NON_POSITIVE_BALANCE"))return "held";
  if(BigInt(amountSatang)===BigInt(0))return "empty";
  return eligibility==="READY_FOR_APPROVAL"||eligibility==="WAITING_PAYOUT_DAY"?"eligible":eligibility==="CARRY_FORWARD"?"carry_forward":"held";
}
export function summarizeCenter(rows:readonly CenterRow[]){
  const totals={accumulated:BigInt(0),eligible:BigInt(0),carryForward:BigInt(0),held:BigInt(0),negative:BigInt(0)};
  let eligibleCount=0,unknownCount=0;
  for(const r of rows){
    if(r.amountSatang===null){unknownCount++;continue;}
    const n=BigInt(r.amountSatang);totals.accumulated+=n;
    if(r.status==="eligible"){totals.eligible+=n;eligibleCount++;}
    if(r.status==="carry_forward")totals.carryForward+=n;
    if(r.status==="held")totals.held+=n;
    if(r.status==="negative")totals.negative+=n;
  }
  // A batch-limited author makes every aggregate potentially incomplete.
  return {authorCount:rows.length,eligibleCount:unknownCount?null:eligibleCount,unknownCount,totals:unknownCount?null:{accumulated:totals.accumulated.toString(),eligible:totals.eligible.toString(),carryForward:totals.carryForward.toString(),held:totals.held.toString(),negative:totals.negative.toString()}};
}
export function filterCenter(rows:readonly CenterRow[],search:string,status:CenterStatus|"all",sort:"amount_desc"|"amount_asc"|"name"){
  const q=search.trim().toLocaleLowerCase("th");
  return rows.filter(r=>(status==="all"||r.status===status)&&(!q||[String(r.userId),r.name??"",r.penName??""].some(v=>v.toLocaleLowerCase("th").includes(q)))).sort((a,b)=>{
    if(sort==="name")return (a.penName??a.name??"").localeCompare(b.penName??b.name??"","th")||a.userId-b.userId;
    if(a.amountSatang===null||b.amountSatang===null)return (a.amountSatang===null?1:0)-(b.amountSatang===null?1:0)||a.userId-b.userId;
    const x=BigInt(a.amountSatang),y=BigInt(b.amountSatang);
    return (x===y?0:x>y?1:-1)*(sort==="amount_desc"?-1:1)||a.userId-b.userId;
  });
}

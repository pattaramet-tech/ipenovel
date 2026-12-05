import {createHash} from "node:crypto";
import {z} from "zod";
import {getBangkokBusinessDate} from "../_core/timezone";
import {customerMonthRange} from "./monthlyCustomerRankingDomain";
import {satang} from "./financialAnalyticsDomain";

export const campaignRuleSchema=z.object({
  type:z.enum(["flat","percentage"]),
  value:z.string().regex(/^\d{1,8}(\.\d{1,2})?$/),
  cap:z.string().regex(/^\d{1,8}(\.\d{1,2})?$/),
  minimum:z.string().regex(/^\d{1,8}(\.\d{1,2})?$/),
}).strict();
export const campaignInputSchema=z.object({
  month:z.string().length(7),name:z.string().trim().min(1).max(100),
  startDate:z.string().length(10),endDate:z.string().length(10),
  selected:z.array(z.object({userId:z.number().int().positive(),rule:campaignRuleSchema}).strict()).max(10),
}).strict();
export type CampaignInput=z.infer<typeof campaignInputSchema>;
export class CampaignError extends Error {}
export function digest(value:unknown){return createHash("sha256").update(JSON.stringify(value)).digest("hex");}
export function money(n:number){return (n/100).toFixed(2);}
function day(s:string){
  const n=Date.parse(s+"T00:00:00+07:00");
  if(!/^\d{4}-\d{2}-\d{2}$/.test(s)||!Number.isFinite(n)||getBangkokBusinessDate(new Date(n))!==s)throw new CampaignError("INVALID_CAMPAIGN_DATE");
  return n;
}
export function normalizeCampaign(raw:CampaignInput,now:Date){
  const input=campaignInputSchema.parse(raw);
  try{customerMonthRange(input.month,now)}catch{throw new CampaignError("INVALID_CAMPAIGN_MONTH")}
  if(input.month>=getBangkokBusinessDate(now).slice(0,7))throw new CampaignError("CAMPAIGN_MONTH_NOT_CLOSED");
  const start=day(input.startDate),end=day(input.endDate)+86400000;
  // MySQL/MariaDB TIMESTAMP portable range, inclusive Thai end day.
  if(end<=start||end-start>366*86400000||end>2147483647000)throw new CampaignError("INVALID_CAMPAIGN_DATE");
  const seen=new Set<number>();
  const selected=input.selected.map(({userId,rule})=>{
    if(seen.has(userId))throw new CampaignError("DUPLICATE_CAMPAIGN_RECIPIENT");seen.add(userId);
    const value=satang(rule.value),cap=satang(rule.cap),minimum=satang(rule.minimum);
    if(value<=0||cap<=0||minimum<0||value>9999999999||cap>9999999999||minimum>9999999999||
       (rule.type==="percentage"&&value>10000)||(rule.type==="flat"&&cap!==value))throw new CampaignError("INVALID_CAMPAIGN_RULE");
    return {userId,rule:{type:rule.type,value,cap,minimum}};
  }).sort((a,b)=>a.userId-b.userId);
  return {month:input.month,name:input.name,startDate:input.startDate,endDate:input.endDate,start,end,selected};
}
export type NormalizedCampaign=ReturnType<typeof normalizeCampaign>;
export type CampaignRule=NormalizedCampaign["selected"][number]["rule"];

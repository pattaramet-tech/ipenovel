import {describe,it,expect} from "vitest";
import {normalizeCampaign,digest,type CampaignInput} from "./customerCouponCampaignDomain";
const now=new Date("2026-12-05T12:00:00+07:00");
const raw:CampaignInput={month:"2026-11",name:"Reward",startDate:"2026-12-05",endDate:"2026-12-06",selected:[{userId:2,rule:{type:"percentage",value:"20",cap:"100",minimum:"50"}},{userId:1,rule:{type:"flat",value:"25.00",cap:"25",minimum:"0"}}]};
describe("campaign plan domain",()=>{
 it("normalizes exact satang and Thai inclusive end date",()=>{
   const p=normalizeCampaign(raw,now);
   expect(p.start).toBe(Date.parse("2026-12-05T00:00:00+07:00"));
   expect(p.end).toBe(Date.parse("2026-12-07T00:00:00+07:00"));
   expect(p.selected.map(s=>[s.userId,s.rule.value,s.rule.cap])).toEqual([[1,2500,2500],[2,2000,10000]]);
   expect(digest(p)).toBe(digest(normalizeCampaign({...raw,selected:[...raw.selected].reverse()},now)));
 });
 it("rejects current or future months, duplicate recipients and invalid calendar dates",()=>{
   for(const bad of [{...raw,month:"2026-12"},{...raw,month:"2026-13"},{...raw,startDate:"2026-02-30"},{...raw,endDate:"2026-12-04"},{...raw,selected:[raw.selected[0],raw.selected[0]]}])expect(()=>normalizeCampaign(bad,now)).toThrow();
 });
 it("requires bounded positive percentage/flat rules with exact cap",()=>{
   for(const rule of [{type:"percentage",value:"101",cap:"100",minimum:"0"},{type:"percentage",value:"10",cap:"0",minimum:"0"},{type:"flat",value:"50",cap:"49",minimum:"0"},{type:"flat",value:"0",cap:"0",minimum:"0"},{type:"flat",value:"10.001",cap:"10.001",minimum:"0"}] as CampaignInput["selected"][number]["rule"][])expect(()=>normalizeCampaign({...raw,selected:[{userId:1,rule}]},now)).toThrow();
 });
});

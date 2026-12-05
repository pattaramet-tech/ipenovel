import {randomBytes} from "node:crypto";
import {sql,eq} from "drizzle-orm";
import {coupons,users} from "../../drizzle/schema";
import {getDb,assertAccountMergeClassifiedMutationsAllowed,lockAccountMergeUserRows} from "../db";
import {getBangkokBusinessDate} from "../_core/timezone";
import {readMonthlyCustomerSnapshot} from "./monthlyCustomerRanking";
import {CampaignError,digest,money,normalizeCampaign,type CampaignInput,type NormalizedCampaign} from "./customerCouponCampaignDomain";
import {satang} from "./financialAnalyticsDomain";
type Database=NonNullable<Awaited<ReturnType<typeof getDb>>>;
type Executor=Pick<Database,"execute">;
async function rows<T>(db:Executor,statement:ReturnType<typeof sql>):Promise<T[]>{
  return (await db.execute(statement))[0] as unknown as T[];
}
function ids(values:number[]){return sql.join(values.map(id=>sql`${id}`),sql`, `);}
function validTime(input:NormalizedCampaign,now:Date){
  const today=Date.parse(getBangkokBusinessDate(now)+"T00:00:00+07:00");
  return input.start>=today&&input.end>+now;
}
// Failure injection is only available inside the test process, never via RPC.
let failAfterFirstInsertForTests=false;
export function __setCampaignInsertFaultForTests(enabled:boolean){
  if(process.env.NODE_ENV!=="test")throw new Error("TEST_ONLY");
  failAfterFirstInsertForTests=enabled;
}
type Account={id:number;role:string};
type Award={id:number;ownerUserId:number;campaignMonth:string;usageCount:number};
async function buildPlan(db:Executor,input:NormalizedCampaign,actor:number,now:Date){
  const rank=await readMonthlyCustomerSnapshot(db,input.month,"cashReceipts",now);
  const userIds=rank.customers.map(c=>c.userId);
  const accounts=userIds.length?await rows<Account>(db,sql`SELECT id,role FROM users WHERE id IN (${ids(userIds)})`):[];
  const participants=userIds.length?await rows<{sourceUserId:number;targetUserId:number;status:string}>(db,sql`
    SELECT sourceUserId,targetUserId,status FROM accountMergeCases WHERE status<>'cancelled'
    AND (sourceUserId IN (${ids(userIds)}) OR targetUserId IN (${ids(userIds)}))`):[];
  const donors=userIds.length?await rows<{donorUserId:number}>(db,sql`SELECT donorUserId FROM accountMergeCompensations
    WHERE status IN ('pending','in_progress','completed','failed') AND donorUserId IN (${ids(userIds)})`):[];
  const awards=userIds.length?await rows<Award>(db,sql`SELECT id,ownerUserId,campaignMonth,usageCount FROM coupons WHERE campaignMonth IS NOT NULL AND ownerUserId IN (${ids(userIds)}) ORDER BY id`):[];
  const rules=new Map(input.selected.map(s=>[s.userId,s.rule]));
  const globalIssues:string[]=[];
  if(rank.issues.length||rank.unattributedCash!==0||rank.missingIdentityCount>0)globalIssues.push("FINANCIAL_EVIDENCE_INCOMPLETE");
  if(!validTime(input,now))globalIssues.push("INVALID_CAMPAIGN_DATE");
  if(input.selected.some(s=>!userIds.includes(s.userId)))globalIssues.push("RECIPIENT_NOT_IN_TOP10");
  const recipients=rank.customers.map(c=>{
    const a=accounts.find(a=>a.id===c.userId);
    const prior=awards.filter(a=>a.ownerUserId===c.userId);
    const accountStatus=!a?"ACCOUNT_MISSING":a.role!=="user"?"ACCOUNT_NOT_CUSTOMER":
      participants.some(p=>p.sourceUserId===c.userId||(p.targetUserId===c.userId&&p.status!=="completed"))||donors.some(d=>d.donorUserId===c.userId)?"ACCOUNT_MERGE_REVIEW":"ELIGIBLE";
    const alreadyIssued=prior.some(p=>p.campaignMonth===input.month);
    const reason=accountStatus!=="ELIGIBLE"?accountStatus:alreadyIssued?"ALREADY_ISSUED":null;
    return {...c,accountStatus,alreadyIssued,priorAwards:prior.length,priorUsed:prior.filter(p=>p.usageCount>0).length,reason,rule:rules.get(c.userId)??null};
  });
  const selected=recipients.filter(r=>r.rule!==null);
  const budget=selected.filter(r=>!r.reason).reduce((n,r)=>n+r.rule!.cap,0);
  const canApply=globalIssues.length===0&&selected.length>0&&selected.length===input.selected.length&&selected.every(r=>!r.reason);
  const planHash=digest({v:1,actor,input,recipients,globalIssues,issues:rank.issues,systemCashReceipts:rank.systemCashReceipts,attributedCash:rank.attributedCash});
  return {month:input.month,name:input.name,startDate:input.startDate,endDate:input.endDate,recipients,globalIssues,issues:rank.issues,
    systemCashReceipts:rank.systemCashReceipts,unattributedCash:rank.unattributedCash,budget,createCount:canApply?selected.length:0,canApply,planHash};
}
export async function previewCustomerCampaign(db:Database,input:CampaignInput,actor:number,now=new Date()){
  const normalized=normalizeCampaign(input,now);
  return db.transaction(tx=>buildPlan(tx,normalized,actor,now),{isolationLevel:"repeatable read",accessMode:"read only"});
}
export async function applyCustomerCampaign(db:Database,raw:CampaignInput,actor:number,planHash:string,confirmed:boolean,now=new Date()){
  if(!confirmed||!/^([a-f0-9]{64})$/.test(planHash))throw new CampaignError("CONFIRM_CAMPAIGN_REQUIRED");
  const input=normalizeCampaign(raw,now);
  if(!input.selected.length)throw new CampaignError("NO_CAMPAIGN_RECIPIENTS");
  const inputDigest=digest(input);
  return db.transaction(async tx=>{
    // Serialize with existing account-merge, user role and classified mutation paths.
    // No consistent read before acquiring the user locks.
    await lockAccountMergeUserRows([actor,...input.selected.map(s=>s.userId)],tx);
    const actorRows=await rows<Account>(tx,sql`SELECT id,role FROM users WHERE id=${actor} FOR UPDATE`);
    if(actorRows[0]?.role!=="admin")throw new CampaignError("CAMPAIGN_ADMIN_REQUIRED");
    const replay=await rows<{id:number;campaignReceipt:string;campaignCreatedByAdminId:number}>(tx,sql`
      SELECT id,campaignReceipt,campaignCreatedByAdminId FROM coupons WHERE campaignPlanHash=${planHash} ORDER BY id FOR UPDATE`);
    if(replay.length){
      if(replay.length!==input.selected.length||replay.some(r=>r.campaignCreatedByAdminId!==actor||JSON.parse(r.campaignReceipt).inputDigest!==inputDigest))
        throw new CampaignError("CAMPAIGN_REPLAY_MISMATCH");
      return {replayed:true,count:replay.length,couponIds:replay.map(r=>r.id)};
    }
    await assertAccountMergeClassifiedMutationsAllowed(input.selected.map(s=>s.userId),tx);
    const plan=await buildPlan(tx,input,actor,now);
    if(plan.planHash!==planHash)throw new CampaignError("CAMPAIGN_PREVIEW_STALE");
    if(!plan.canApply)throw new CampaignError("CAMPAIGN_NOT_ELIGIBLE");
    const couponIds:number[]=[];
    for(const recipient of plan.recipients.filter(r=>r.rule!==null)){
      const rule=recipient.rule!;
      // Immutable receipt retains issuance-time identity even if a qualified
      // account merge later transfers the coupon to its canonical owner.
      const receipt=JSON.stringify({v:1,inputDigest,name:input.name,financialReconciliationAttested:true,originalUserId:recipient.userId,rank:recipient.rank,
        cashReceipts:recipient.cashReceipts,directOrders:recipient.directOrders,topupPrincipal:recipient.topupPrincipal,
        rule,startDate:input.startDate,endDate:input.endDate});
      const result=await tx.insert(coupons).values({code:"LOYAL-"+randomBytes(16).toString("hex").toUpperCase(),
        scope:"user",ownerUserId:recipient.userId,discountType:rule.type,discountValue:money(rule.value),
        maxDiscountAmount:rule.type==="percentage"?money(rule.cap):null,minPurchaseAmount:money(rule.minimum),
        maxUsageCount:1,usageCount:0,isActive:true,startsAt:new Date(input.start),expiresAt:new Date(input.end),
        campaignMonth:input.month,campaignPlanHash:planHash,campaignReceipt:receipt,campaignCreatedByAdminId:actor});
      const id=Number(result[0].insertId);if(!Number.isSafeInteger(id)||id<=0)throw new Error("CAMPAIGN_INSERT_FAILED");couponIds.push(id);
      if(failAfterFirstInsertForTests&&couponIds.length===1)throw new Error("CAMPAIGN_TEST_INSERT_FAULT");
    }
    return {replayed:false,count:couponIds.length,couponIds};
  },{isolationLevel:"repeatable read"});
}
type HistoryRow={id:number;ownerUserId:number;campaignPlanHash:string;campaignReceipt:string;campaignCreatedByAdminId:number;createdAt:number;startsAt:number;expiresAt:number;usageCount:number;isActive:number;discountType:string;discountValue:string;maxDiscountAmount:string|null};
type UsageRow={couponId:number;usageId:number;usageUserId:number|null;orderUserId:number|null;orderId:number|null;discountAmount:string|null;status:string|null;paymentStatus:string|null;paymentState:string|null;approvedAt:number|null;codeMatches:number};
export async function readCampaignHistory(db:Database,month:string,now=new Date()){
  if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))throw new CampaignError("INVALID_CAMPAIGN_MONTH");
  return db.transaction(async tx=>{
    const awards=await rows<HistoryRow>(tx,sql`SELECT id,ownerUserId,campaignPlanHash,campaignReceipt,campaignCreatedByAdminId,
      UNIX_TIMESTAMP(createdAt) AS createdAt,UNIX_TIMESTAMP(startsAt) AS startsAt,UNIX_TIMESTAMP(expiresAt) AS expiresAt,
      usageCount,isActive,discountType,discountValue,maxDiscountAmount FROM coupons WHERE campaignMonth=${month} ORDER BY id LIMIT 1001`);
    if(awards.length>1000)throw new CampaignError("CAMPAIGN_HISTORY_TOO_LARGE");
    const usages=awards.length?await rows<UsageRow>(tx,sql`SELECT u.couponId,u.id AS usageId,u.userId AS usageUserId,o.userId AS orderUserId,o.id AS orderId,
      o.discountAmount,o.status,o.paymentStatus,p.status AS paymentState,UNIX_TIMESTAMP(p.approvedAt) AS approvedAt,(o.couponCodeSnapshot=c.code) AS codeMatches
      FROM couponUsages u INNER JOIN coupons c ON c.id=u.couponId LEFT JOIN orders o ON o.id=u.orderId LEFT JOIN payments p ON p.orderId=o.id
      WHERE c.campaignMonth=${month} LIMIT 10001`):[];
    if(usages.length>10000)throw new CampaignError("CAMPAIGN_HISTORY_TOO_LARGE");
    const holds=awards.length?await rows<{couponId:number;status:string}>(tx,sql`SELECT c.id AS couponId,o.status FROM coupons c INNER JOIN orders o ON o.userId=c.ownerUserId AND o.couponCodeSnapshot=c.code WHERE c.campaignMonth=${month} AND o.status<>'cancelled' LIMIT 10001`):[];
    if(holds.length>10000)throw new CampaignError("CAMPAIGN_HISTORY_TOO_LARGE");
    const byPlan=new Map<string,{planHash:string;name:string;createdByAdminId:number;createdAt:number;issued:number;used:number;unused:number;expired:number;scheduled:number;reserved:number;unknown:number;budget:number;actualDiscount:number;remainingBudget:number;recipients:{couponId:number;originalUserId:number;ownerUserId:number;rank:number;state:string;actualDiscount:number}[]}>();
    for(const a of awards){
      const receipt=JSON.parse(a.campaignReceipt);
      const cap=satang(a.discountType==="flat"?a.discountValue:a.maxDiscountAmount);
      const used=usages.filter(u=>u.couponId===a.id);
      let actual=0;let state="unused";
      if(used.length===1&&a.usageCount===1&&used[0].orderId!==null&&used[0].usageUserId===a.ownerUserId&&used[0].orderUserId===a.ownerUserId&&Number(used[0].codeMatches)===1&&used[0].status==="approved"&&used[0].paymentStatus==="approved"&&used[0].paymentState==="approved"&&used[0].approvedAt!==null&&Number(used[0].approvedAt)<=Math.round(+now/1000)){
        actual=satang(used[0].discountAmount);
        if(actual>=0&&actual<=cap)state="used";else {actual=0;state="unknown";}
      }else if(used.length||a.usageCount!==0)state="unknown";
      else {
        const claims=holds.filter(h=>h.couponId===a.id);
        // Existing priced orders may settle after the coupon expiry.
        // Keep their entire cap reserved until use or terminal cancellation.
        if(claims.length)state=claims.length===1&&["pending","rejected"].includes(claims[0].status)?"reserved":"unknown";
        else if(!a.isActive||Number(a.expiresAt)<=+now/1000)state="expired";
        else if(Number(a.startsAt)>+now/1000)state="scheduled";
      }
      const g=byPlan.get(a.campaignPlanHash)??{planHash:a.campaignPlanHash,name:String(receipt.name),createdByAdminId:a.campaignCreatedByAdminId,createdAt:Number(a.createdAt),issued:0,used:0,unused:0,expired:0,scheduled:0,reserved:0,unknown:0,budget:0,actualDiscount:0,remainingBudget:0,recipients:[]};
      g.issued++;g[state as "used"|"unused"|"expired"|"scheduled"|"reserved"|"unknown"]++;
      g.budget+=cap;g.actualDiscount+=actual;
      // Unknown usage remains a reserved exposure, never treated as zero spend.
      if(state==="unused"||state==="scheduled"||state==="reserved"||state==="unknown")g.remainingBudget+=cap;
      g.recipients.push({couponId:a.id,originalUserId:receipt.originalUserId,ownerUserId:a.ownerUserId,rank:receipt.rank,state,actualDiscount:actual});
      byPlan.set(a.campaignPlanHash,g);
    }
    return {month,campaigns:Array.from(byPlan.values()).reverse()};
  },{isolationLevel:"repeatable read",accessMode:"read only"});
}

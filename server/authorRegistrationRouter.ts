import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { adminProcedure, mergeAwareAuthenticatedProcedure, router } from "./_core/trpc";
import { authorApplicationSubmitSchema } from "../shared/authorRegistration";
import { listRegistrations, manageRegistration, ownRegistration, submitRegistration, pendingRegistrationCount, registrationDetails, listAuthors } from "./services/authorRegistration";

import { getAdminAuthorProfile, revealAdminAuthorBankAccount } from "./services/adminAuthorProfile";

import { getAdminAuthorRate,scheduleAuthorRate } from "./services/authorRevenueRates";
import {readAdminAuthorEarnings,readAdminEarningsReview} from "./services/authorEarningsLedger";

import {previewAuthorSettlement,closeAuthorSettlement,listAuthorSettlements,previewAuthorRefund,importAuthorRefund,readSettlementEntries,auditAuthorRefund,authorSettlementPeriodPage,closeAuthorSettlementBulk} from "./services/authorSettlements";
import {adjustmentInput} from "./services/authorAdjustmentDomain";
import {previewAdjustment,recordAdjustment} from "./services/authorAdjustments";
import {SETTLEMENT_BULK_LIMIT} from "../shared/authorPayoutPeriods";
const settlementPeriod=z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])-(?:01|16)$/);
const receiptDigest=z.string().regex(/^[a-f0-9]{64}$/);

const binding=z.object({expectedAccountId:z.number().int().positive()}).strict();
function bind(ctx:{user:{id:number},res:{setHeader?: (name:string,value:string)=>unknown}},expected:number) {
  if(ctx.user.id!==expected)throw new TRPCError({code:"FORBIDDEN",message:"บัญชีที่เข้าสู่ระบบมีการเปลี่ยนแปลง"});
  ctx.res.setHeader?.("Cache-Control","private, no-store");
}
export const authorRegistrationRouter = router({
  status: mergeAwareAuthenticatedProcedure.input(binding).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return ownRegistration(ctx.user.id);}),
  submit: mergeAwareAuthenticatedProcedure.input(authorApplicationSubmitSchema)
    .mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return submitRegistration(ctx.user.id,input.revision,input.application);}),
  list: adminProcedure.input(binding.extend({beforeUserId: z.number().int().positive().optional(),status:z.enum(["invited","pending","approved","rejected"]).optional()}))
    .query(({input,ctx})=>{bind(ctx,input.expectedAccountId);return listRegistrations(ctx.user.id,input.beforeUserId,input.status);}),
  pendingCount:adminProcedure.input(binding).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return pendingRegistrationCount(ctx.user.id);}),
  authors:adminProcedure.input(binding.extend({beforeUserId:z.number().int().positive().optional()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return listAuthors(ctx.user.id,input.beforeUserId);}),
  details:adminProcedure.input(binding.extend({userId:z.number().int().positive(),revision:z.number().int().positive()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return registrationDetails(ctx.user.id,input.userId,input.revision);}),
  authorProfile:adminProcedure.input(binding.extend({userId:z.number().int().positive()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return getAdminAuthorProfile(ctx.user.id,input.userId);}),
  revealAuthorBankAccount:adminProcedure.input(binding.extend({userId:z.number().int().positive(),expectedRevision:z.number().int().positive().max(2147483647),confirmed:z.literal(true),purpose:z.literal("payout_review")})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return revealAdminAuthorBankAccount(ctx.user.id,input.userId,input.expectedRevision);}),
  authorRate:adminProcedure.input(binding.extend({userId:z.number().int().positive()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return getAdminAuthorRate(ctx.user.id,input.userId);}),
  scheduleRate:adminProcedure.input(binding.extend({userId:z.number().int().positive(),shareBps:z.number().int().min(0).max(10000),expectedRevision:z.number().int().min(0).max(2147483647),expectedEffectiveDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),confirmed:z.literal(true)})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return scheduleAuthorRate(ctx.user.id,input);}),
  earningsLedger:adminProcedure.input(binding.extend({userId:z.number().int().positive(),periodStart:z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])-(?:01|16)$/),beforeId:z.number().int().positive().optional()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return readAdminAuthorEarnings(ctx.user.id,input);}),
  earningsReview:adminProcedure.input(binding.extend({periodStart:z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])-(?:01|16)$/),beforeId:z.number().int().positive().optional()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return readAdminEarningsReview(ctx.user.id,input);}),
  settlementPeriodPage:adminProcedure.input(binding.extend({periodStart:settlementPeriod.optional(),afterId:z.number().int().positive().max(2147483647).optional()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return authorSettlementPeriodPage(ctx.user.id,input);}),
  settlementBulkClose:adminProcedure.input(binding.extend({periodStart:settlementPeriod,items:z.array(z.object({userId:z.number().int().positive().max(2147483647),expectedDigest:receiptDigest}).strict()).min(1).max(SETTLEMENT_BULK_LIMIT),confirmed:z.literal(true),acknowledgeProspective:z.literal(true),acknowledgeUnattributed:z.literal(true)})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return closeAuthorSettlementBulk(ctx.user.id,input);}),
  settlementPreview:adminProcedure.input(binding.extend({userId:z.number().int().positive(),periodStart:settlementPeriod})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return previewAuthorSettlement(ctx.user.id,input.userId,input.periodStart);}),
  settlementClose:adminProcedure.input(binding.extend({userId:z.number().int().positive(),periodStart:settlementPeriod,expectedDigest:receiptDigest,confirmed:z.literal(true),acknowledgeProspective:z.literal(true),acknowledgeUnattributed:z.literal(true)})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return closeAuthorSettlement(ctx.user.id,input);}),
  settlementHistory:adminProcedure.input(binding.extend({userId:z.number().int().positive(),beforeId:z.number().int().positive().optional()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return listAuthorSettlements(ctx.user.id,input.userId,input.beforeId);}),
  settlementDetails:adminProcedure.input(binding.extend({userId:z.number().int().positive(),settlementId:z.number().int().positive(),beforeId:z.number().int().positive().optional(),beforeAdjustmentId:z.number().int().positive().optional()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return readSettlementEntries(ctx.user.id,input);}),
  adjustmentPreview:adminProcedure.input(binding.extend({manifest:adjustmentInput})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return previewAdjustment(ctx.user.id,input.manifest);}),
  adjustmentRecord:adminProcedure.input(binding.extend({manifest:adjustmentInput,expectedDigest:receiptDigest,confirmed:z.literal(true)})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return recordAdjustment(ctx.user.id,input.manifest,input.expectedDigest);}),
  refundAudit:adminProcedure.input(binding.extend({kind:z.enum(["wallet","points"]),refundTransactionId:z.number().int().positive().max(2147483647)})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return auditAuthorRefund(ctx.user.id,input);}),
  refundPreview:adminProcedure.input(binding.extend({refundTransactionId:z.number().int().positive()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return previewAuthorRefund(ctx.user.id,input.refundTransactionId);}),
  refundImport:adminProcedure.input(binding.extend({refundTransactionId:z.number().int().positive(),expectedDigest:receiptDigest,confirmed:z.literal(true)})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return importAuthorRefund(ctx.user.id,input);}),
  manage: adminProcedure.input(binding.extend({
    userId: z.number().int().positive(), action: z.enum(["approve","reject"]),
    confirmText: z.string(), revision: z.number().int().positive(),
  }).refine(input => input.confirmText === `${input.action.toUpperCase()} ${input.userId}`, {
    message: "Confirmation text does not match",
  })).mutation(({input,ctx})=>{bind(ctx,input.expectedAccountId);return manageRegistration(ctx.user.id,input.userId,input.action,input.revision);}),
});

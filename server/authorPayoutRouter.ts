import {z} from "zod";
import {TRPCError} from "@trpc/server";
import {router,adminProcedure,mergeAwareAuthenticatedProcedure} from "./_core/trpc";
import * as payout from "./services/authorPayouts";
import {openingBalanceInput} from "./services/authorOpeningBalanceDomain";
import {previewHistoricalOpeningBalance} from "./services/authorOpeningBalance";
import {PAYOUT_ACTION_LIMIT} from "../shared/authorPayoutApproval";
const id=z.number().int().positive().max(2147483647);
const binding=z.object({expectedAccountId:id}).strict();
const target=binding.extend({userId:id});
const expectedDigest=z.string().regex(/^[a-f0-9]{64}$/);
const selection=z.object({userId:id,expectedDigest}).strict();
const selectedDecision=selection.extend({reviewId:id});
const bulkReview=binding.extend({items:z.array(selection).min(1).max(PAYOUT_ACTION_LIMIT),confirmed:z.literal(true),acknowledgeProspective:z.literal(true),acknowledgeExternalReview:z.literal(true),bankVerified:z.literal(true)});
const bulkDecision=binding.extend({items:z.array(selectedDecision).min(1).max(PAYOUT_ACTION_LIMIT),confirmed:z.literal(true)});
const decision=target.extend({reviewId:id,expectedDigest,confirmed:z.literal(true)});
function bind(ctx:{user:{id:number};res:{setHeader?:(n:string,v:string)=>unknown}},expected:number){
  if(ctx.user.id!==expected)throw new TRPCError({code:"FORBIDDEN"});
  ctx.res.setHeader?.("Cache-Control","private, no-store");
}
export const authorPayoutRouter=router({
  openingBalancePreview:adminProcedure.input(target.extend({manifest:openingBalanceInput})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return previewHistoricalOpeningBalance(ctx.user.id,input.userId,input.manifest);}),
  center:adminProcedure.input(binding).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.center(ctx.user.id);}),
  approvalQueue:adminProcedure.input(binding).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.approvalQueue(ctx.user.id);}),
  bulkReview:adminProcedure.input(bulkReview).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.bulkReview(ctx.user.id,input);}),
  bulkApprove:adminProcedure.input(bulkDecision).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.bulkApprove(ctx.user.id,input);}),
  validateExport:adminProcedure.input(binding.extend({exportId:z.uuid()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.validateExport(ctx.user.id,input.exportId);}),
  exportTransfer:adminProcedure.input(bulkDecision.extend({format:z.enum(["csv","xlsx"]),attestNoPriorTransfer:z.literal(true),acknowledgeSensitiveFile:z.literal(true)})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.exportTransfer(ctx.user.id,input);}),
  queue:adminProcedure.input(binding.extend({afterId:id.optional()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.queue(ctx.user.id,input.afterId);}),
  preview:adminProcedure.input(target).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.preview(ctx.user.id,input.userId);}),
  review:adminProcedure.input(target.extend({expectedDigest,confirmed:z.literal(true),acknowledgeProspective:z.literal(true),acknowledgeExternalReview:z.literal(true),bankVerified:z.literal(true)})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.review(ctx.user.id,input);}),
  approve:adminProcedure.input(decision).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.approve(ctx.user.id,input);}),
  cancel:adminProcedure.input(decision.extend({attestNoTransfer:z.literal(true)})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.cancel(ctx.user.id,input);}),
  record:adminProcedure.input(decision.extend({externalReference:z.string().trim().min(6).max(100),paidAt:z.iso.datetime({offset:true}),amountSatang:z.string().regex(/^[1-9][0-9]{0,21}$/),attestExternalTransfer:z.literal(true)})).mutation(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.record(ctx.user.id,input);}),
  history:adminProcedure.input(target.extend({beforeId:id.optional()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);return payout.adminHistory(ctx.user.id,input.userId,input.beforeId);}),
  mine:mergeAwareAuthenticatedProcedure.input(binding.extend({beforeId:id.optional()})).query(({ctx,input})=>{bind(ctx,input.expectedAccountId);if(ctx.user.role!=="author")throw new TRPCError({code:"FORBIDDEN"});return payout.ownHistory(ctx.user.id,input.beforeId);}),
});

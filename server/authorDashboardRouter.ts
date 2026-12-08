import {z} from "zod";
import {TRPCError} from "@trpc/server";
import {router,mergeAwareAuthenticatedProcedure} from "./_core/trpc";
import {getAuthorDashboard,getAuthorNovelAnalytics,getAuthorSettlementHistory} from "./services/authorDashboard";

const self=mergeAwareAuthenticatedProcedure.use(({ctx,next})=>{
  if(ctx.user.role!=="author")throw new TRPCError({code:"FORBIDDEN"});
  ctx.res.setHeader?.("Cache-Control","private, no-store");
  return next({ctx});
});
const id=z.number().int().positive().max(2147483647);
const binding=z.object({expectedAccountId:id}).strict();
const window=binding.extend({periodStart:z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])-(?:01|16)$/).optional()});
function bind(actual:number,expected:number){
  if(actual!==expected)throw new TRPCError({code:"FORBIDDEN",message:"บัญชีที่เข้าสู่ระบบมีการเปลี่ยนแปลง"});
}
export const authorDashboardRouter=router({
  overview:self.input(window).query(({ctx,input})=>{bind(ctx.user.id,input.expectedAccountId);return getAuthorDashboard(ctx.user.id,input);}),
  novels:self.input(window.extend({afterId:id.optional(),novelId:id.optional()})).query(({ctx,input})=>{bind(ctx.user.id,input.expectedAccountId);return getAuthorNovelAnalytics(ctx.user.id,input);}),
  settlements:self.input(binding.extend({beforeId:id.optional()})).query(({ctx,input})=>{bind(ctx.user.id,input.expectedAccountId);return getAuthorSettlementHistory(ctx.user.id,input);}),
});

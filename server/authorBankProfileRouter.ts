import { z } from "zod";
import { router, mergeAwareAuthenticatedProcedure } from "./_core/trpc";
import { TRPCError } from "@trpc/server";
import { authorBankSaveSchema } from "../shared/authorBankProfile";
import { getOwnAuthorBankProfile, saveOwnAuthorBankProfile } from "./services/authorBankProfile";

const accountBinding=z.object({expectedAccountId:z.number().int().positive()}).strict();
const ownerProcedure=mergeAwareAuthenticatedProcedure.use(({ctx,next})=>{
  if(ctx.user.role!=="author" && ctx.user.role!=="admin") throw new TRPCError({code:"FORBIDDEN"});
  return next({ctx});
});
function assertAccountBinding(actual:number,expected:number) {
  if(actual!==expected) throw new TRPCError({code:"FORBIDDEN",message:"บัญชีที่เข้าสู่ระบบมีการเปลี่ยนแปลง"});
}
export const authorBankProfileRouter=router({
  get:ownerProcedure.input(accountBinding).query(({ctx,input})=>{
    assertAccountBinding(ctx.user.id,input.expectedAccountId);
    ctx.res.setHeader?.("Cache-Control","private, no-store");
    return getOwnAuthorBankProfile(ctx.user.id);
  }),
  save:ownerProcedure.input(authorBankSaveSchema.extend(accountBinding.shape)).mutation(({ctx,input})=>{
    assertAccountBinding(ctx.user.id,input.expectedAccountId);
    ctx.res.setHeader?.("Cache-Control","private, no-store");
    return saveOwnAuthorBankProfile(ctx.user.id,input);
  }),
});

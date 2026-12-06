import { z } from "zod";
import { router, mergeAwareAuthenticatedProcedure } from "./_core/trpc";
import { TRPCError } from "@trpc/server";
import { authorBankSaveSchema } from "../shared/authorBankProfile";
import { getOwnAuthorBankProfile, saveOwnAuthorBankProfile } from "./services/authorBankProfile";

const ownerProcedure=mergeAwareAuthenticatedProcedure.use(({ctx,next})=>{
  if(ctx.user.role!=="author" && ctx.user.role!=="admin") throw new TRPCError({code:"FORBIDDEN"});
  return next({ctx});
});
export const authorBankProfileRouter=router({
  get:ownerProcedure.input(z.void()).query(({ctx})=>getOwnAuthorBankProfile(ctx.user.id)),
  save:ownerProcedure.input(authorBankSaveSchema).mutation(({ctx,input})=>saveOwnAuthorBankProfile(ctx.user.id,input)),
});

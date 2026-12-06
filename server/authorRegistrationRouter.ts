import { z } from "zod";
import { adminProcedure, mergeAwareAuthenticatedProcedure, router } from "./_core/trpc";
import { listRegistrations, manageRegistration, ownRegistration, submitRegistration } from "./services/authorRegistration";

export const authorRegistrationRouter = router({
  status: mergeAwareAuthenticatedProcedure.query(({ctx}) => ownRegistration(ctx.user.id)),
  submit: mergeAwareAuthenticatedProcedure.input(z.object({revision:z.number().int().positive()}))
    .mutation(({ctx,input}) => submitRegistration(ctx.user.id,input.revision)),
  list: adminProcedure.input(z.object({beforeUserId: z.number().int().positive().optional()}))
    .query(({input,ctx}) => listRegistrations(ctx.user.id,input.beforeUserId)),
  manage: adminProcedure.input(z.object({
    userId: z.number().int().positive(), action: z.enum(["invite","approve","reject"]),
    confirmText: z.string(), revision: z.number().int().positive().optional(),
  }).refine(input => input.confirmText === `${input.action.toUpperCase()} ${input.userId}`, {
    message: "Confirmation text does not match",
  })).mutation(({input,ctx}) => manageRegistration(ctx.user.id,input.userId,input.action,input.revision)),
});

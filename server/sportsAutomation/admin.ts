import { voteStatsRouter } from "./voteStats";
import { releaseStatus, emergencyRelease } from "./releaseRuntime";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, adminProcedure, protectedProcedure } from "../_core/trpc";
import { leagues } from "./footballData";
import { getLocalSports } from "./simulationRuntime";
import type { createMonitor } from "./monitor";

const league = z.enum(leagues);
type Monitor = ReturnType<typeof createMonitor>;

export function buildMonitorRouter(get: () => Monitor | undefined) {
  const version = z.number().int().nonnegative();
  async function command(action: (m: Monitor) => void | Promise<void>) {
    const monitor = get();
    if (!monitor)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "SPORTS_SIM_DISABLED",
      });
    try {
      await action(monitor);
      return { ok: true };
    } catch (error) {
      const msg = error instanceof Error ? error.message : "";
      const message =
        msg === "Too early"
          ? "SPORTS_SIM_COOLDOWN"
          : msg === "Simulation failed"
            ? "SPORTS_SIM_FAILED"
            : "SPORTS_SIM_REFRESH";
      throw new TRPCError({ code: "CONFLICT", message });
    }
  }
  return router({
    voteStats: voteStatsRouter(() => get()?.statsTrial() ?? null),
    releaseStatus: adminProcedure.query(() => releaseStatus()),
    stopRelease: adminProcedure.mutation(async () => {
      try {
        return await emergencyRelease();
      } catch {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "SPORTS_STOP_UNCONFIRMED",
        });
      }
    }),
    trial: adminProcedure.query(
      ({ ctx }) => get()?.trial(ctx.user.id, true) ?? null
    ),
    activate: adminProcedure
      .input(z.object({ version }).strict())
      .mutation(({ ctx, input }) =>
        command(m => m.activate(ctx.user.id, input.version))
      ),
    toggleTeam: adminProcedure
      .input(
        z.object({ version, league, id: z.number().int().positive() }).strict()
      )
      .mutation(({ ctx, input }) =>
        command(m =>
          m.toggle(ctx.user.id, input.version, input.league, input.id)
        )
      ),
    status: adminProcedure.query(() => {
      try {
        return get()?.status() ?? null;
      } catch {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "SPORTS_SIM_UNAVAILABLE",
        });
      }
    }),
    poll: adminProcedure.mutation(({ ctx }) =>
      command(m => m.poll(ctx.user.id))
    ),
    emergencyStop: adminProcedure.mutation(({ ctx }) =>
      command(m => m.emergencyStop(ctx.user.id))
    ),
    releaseStop: adminProcedure
      .input(z.object({ version }).strict())
      .mutation(({ ctx, input }) =>
        command(m => m.releaseStop(input.version, ctx.user.id))
      ),
    schedule: adminProcedure
      .input(z.object({ enabled: z.boolean(), version }).strict())
      .mutation(({ ctx, input }) =>
        command(m => m.setEnabled(input.enabled, input.version, ctx.user.id))
      ),
    review: adminProcedure
      .input(
        z
          .object({
            key: z.string().regex(/^[a-f0-9]{64}$/),
            choice: z.enum(["accept", "defer"]),
            version,
          })
          .strict()
      )
      .mutation(({ ctx, input }) =>
        command(m =>
          m.review(input.key, input.choice, input.version, ctx.user.id)
        )
      ),
  });
}
export function buildTrialRouter(get: () => Monitor | undefined) {
  return router({
    board: protectedProcedure.query(
      ({ ctx }) => get()?.trial(ctx.user.id, false) ?? null
    ),
    vote: protectedProcedure
      .input(
        z
          .object({
            version: z.number().int().nonnegative(),
            id: z.number().int().positive(),
            prediction: z.enum(["home_win", "draw", "away_win"]),
          })
          .strict()
      )
      .mutation(({ ctx, input }) => {
        const monitor = get();
        if (!monitor)
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "SPORTS_SIM_DISABLED",
          });
        try {
          monitor.vote(ctx.user.id, input.version, input.id, input.prediction);
          return { ok: true };
        } catch {
          throw new TRPCError({
            code: "CONFLICT",
            message: "SPORTS_SIM_REFRESH",
          });
        }
      }),
  });
}
export const sportsTrialRouter = buildTrialRouter(getLocalSports);
export const sportsMonitorRouter = buildMonitorRouter(getLocalSports);

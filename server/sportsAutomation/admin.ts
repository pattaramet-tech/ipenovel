import { voteStatsRouter } from "./voteStats";
import { releaseStatus, emergencyRelease } from "./releaseRuntime";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, adminProcedure, protectedProcedure } from "../_core/trpc";
import { createHash } from "node:crypto";
import { simulationTarget, readSportsSource } from "./appSource";
import { leagues, footballData } from "./footballData";
import { reward } from "./engine";
import { createMonitor } from "./monitor";

const league = z.enum(leagues);
const config = z
  .object({
    profile: z.string().regex(/^[a-z][a-z0-9-]{0,32}$/),
    season: z.number().int().min(2000).max(2099),
    mappings: z
      .array(
        z.object({
          league,
          localId: z.number().int().positive(),
          externalId: z.number().int().positive(),
        })
      )
      .max(800),
    newRewards: z.partialRecord(league, reward),
    newCosts: z.partialRecord(
      league,
      z.string().regex(/^\d{1,8}(?:\.\d{1,2})?$/)
    ),
  })
  .strict();
type Monitor = ReturnType<typeof createMonitor>;
let instance: Monitor | undefined;
let closeDb: (() => void) | undefined;

// Explicit opt-in for isolated local or verified production-staging simulation. No dotenv, network or timer on import.
let initializing: Promise<void> | undefined;
let generation = 0;
export async function startLocalSports() {
  if (!initializing)
    initializing = initialize(generation).finally(() => {
      initializing = undefined;
    });
  return initializing;
}
async function initialize(expected: number) {
  const target = simulationTarget(process.env);
  if (!target || instance) return;
  const token = process.env.FOOTBALL_DATA_TOKEN;
  if (!token) throw Error("Provider unavailable");
  const settings = config.parse(
    JSON.parse(process.env.SPORTS_SIM_SETTINGS ?? "{}")
  );
  for (const code of leagues)
    if (settings.newRewards[code] && settings.newCosts[code] === undefined)
      throw Error("Missing cost");
  const { getDb } = await import("../db");
  const db = await getDb();
  if (!db) throw Error("DB unavailable");
  const read = () => {
    const active = simulationTarget(process.env);
    if (
      !active ||
      active.scope !== target.scope ||
      active.schema !== target.schema ||
      active.identity !== target.identity
    )
      throw Error("Simulation target changed");
    return readSportsSource(db, settings.mappings, target.schema);
  };
  await read();
  const { openSandbox } = await import("./automation");
  if (generation !== expected) return;
  const profile =
    target.scope === "admin"
      ? "admin-" + settings.profile
      : "stage-" +
        createHash("sha256")
          .update(target.identity + ":" + settings.profile)
          .digest("hex")
          .slice(0, 40);
  const store = openSandbox(profile);
  try {
    const monitor = createMonitor(
      store,
      read,
      footballData(token),
      settings,
      Date.now,
      () => {
        const now = simulationTarget(process.env);
        return (
          process.env.SPORTS_SIM_UAT === "1" &&
          !!now &&
          now.scope === target.scope &&
          now.schema === target.schema &&
          now.identity === target.identity
        );
      }
    );
    monitor.resume();
    instance = monitor;
    closeDb = () => store.close();
  } catch {
    store.close();
    throw Error("Simulation unavailable");
  }
}
export function stopLocalSports() {
  generation++;
  instance?.stop();
  instance = undefined;
  closeDb?.();
  closeDb = undefined;
}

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
export const sportsTrialRouter = buildTrialRouter(() => instance);
export const sportsMonitorRouter = buildMonitorRouter(() => instance);

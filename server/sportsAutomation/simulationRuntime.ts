import { z } from "zod";
import { createHash } from "node:crypto";
import { simulationTarget, readSportsSource } from "./appSource";
import { leagues, footballData } from "./footballData";
import { reward } from "./engine";
import { storageWitness } from "./simulationStorage";
import { createMonitor } from "./monitor";
import {
  probeSimulationSource,
  openSimulationStore,
  probeWorkerState,
} from "./startupRecovery";
import { backgroundWork } from "../_core/shutdown";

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
let startup: AbortController | undefined;
let draining = false;
let targetValid: (() => boolean) | undefined;

function simulationRequired() {
  const env = process.env;
  return (
    env.SPORTS_SIM_STAGING === "1" ||
    (env.NODE_ENV === "development" && env.SPORTS_SIM_LOCAL === "1")
  );
}

// Opt-in only after the Staging proxy has a per-backend readiness check.
// The existing target guard rejects mixed live flags and mismatched databases.
export function stagingProxyWithdrawalEnabled(env: NodeJS.ProcessEnv) {
  return (
    env.STAGING_PROXY_WITHDRAWAL_ENABLED === "1" &&
    simulationTarget(env)?.scope === "staging"
  );
}

export function localSportsReady() {
  return probeWorkerState(
    () =>
      !draining &&
      (!simulationRequired() || (!!targetValid?.() && !!instance?.ready()))
  );
}

export async function startLocalSports() {
  if (draining || instance) return;
  if (!initializing) {
    const controller = new AbortController();
    startup = controller;
    initializing = backgroundWork
      .run(() => initialize(controller.signal))
      .finally(() => {
        initializing = undefined;
        startup = undefined;
      });
  }
  return initializing;
}
async function initialize(signal: AbortSignal) {
  const target = simulationTarget(process.env);
  if (!target) {
    if (simulationRequired()) throw Error("Invalid simulation target");
    return;
  }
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
  const sameTarget = () => {
    const active = simulationTarget(process.env);
    return (
      !!active &&
      active.scope === target.scope &&
      active.schema === target.schema &&
      active.identity === target.identity
    );
  };
  const read = (beforeCommit?: () => void) => {
    if (!sameTarget()) throw Error("Simulation target changed");
    return readSportsSource(db, settings.mappings, target.schema, beforeCommit);
  };
  await probeSimulationSource(read, signal);
  const { openSandbox } = await import("./automation");
  signal.throwIfAborted();
  if (!sameTarget()) throw Error("Simulation target changed");
  const profile =
    target.scope === "admin"
      ? "admin-" + settings.profile
      : "stage-" +
        createHash("sha256")
          .update(target.identity + ":" + settings.profile)
          .digest("hex")
          .slice(0, 40);
  // Bootstrap only creates missing tables / the singleton with INSERT OR IGNORE.
  // Neither resume nor any poll, vote or settlement belongs in the retry loop.
  const { monitor, store } = await openSimulationStore(() => {
    if (!sameTarget()) throw Error("Simulation target changed");
    const store = openSandbox(profile);
    try {
      const shared =
        target.scope === "staging"
          ? storageWitness(store, target.identity)
          : () => true;
      const monitor = createMonitor(
        store,
        read,
        footballData(token),
        settings,
        Date.now,
        () => process.env.SPORTS_SIM_UAT === "1" && sameTarget(),
        () => sameTarget() && shared()
      );
      return { monitor, store };
    } catch (error) {
      store.close();
      throw error;
    }
  }, signal);
  try {
    signal.throwIfAborted();
    if (!sameTarget()) throw Error("Simulation target changed");
    monitor.watchScheduler(sameTarget);
    targetValid = sameTarget;
    instance = monitor;
    closeDb = () => store.close();
  } catch {
    monitor.stop();
    store.close();
    throw Error("Simulation unavailable");
  }
}
export function beginLocalSportsDrain() {
  draining = true;
  startup?.abort();
  instance?.beginDrain();
}

export function stopLocalSports() {
  startup?.abort();
  targetValid = undefined;
  instance?.stop();
  instance = undefined;
  closeDb?.();
  closeDb = undefined;
}

export function getLocalSports() {
  return instance;
}

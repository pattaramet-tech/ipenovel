import { backgroundWork } from "../_core/shutdown";
import {
  activationPlan,
  currentPlan,
  latchStop,
  type Plan,
} from "./activationGate";
import {
  footballData,
  leagues,
  type Fixture,
  type League,
} from "./footballData";
import { readSportsSource, type SportsSource } from "./appSource";
import { simulate, minute, type Snapshot } from "./engine";
import { createScheduler } from "./scheduler";
import {
  addMatchdayWithReport,
  type NextMatchdayRejection,
} from "./nextMatchday";
import type { deployedSportsWorker } from "../db";

type Worker = Awaited<ReturnType<typeof deployedSportsWorker>>;
export function evaluateRound(
  source: SportsSource,
  feed: Fixture[],
  plan: Plan,
  at: number,
  observations: Snapshot["observations"]
) {
  const { snapshot, rewarded } = source;
  const { actions, state } = simulate({ ...snapshot, observations }, feed, {
    observeOnLink: true,
    now: new Date(at).toISOString(),
    season: plan.cfg.season,
    newRewards: {},
  });
  const byId = new Map(snapshot.matches.map(m => [m.id, m]));
  const existing = new Set(rewarded);
  const preview = actions
    .filter(x => x.action === "settle" && x.matchId && !existing.has(x.matchId))
    .map(x => {
      const reward = byId.get(x.matchId!)!.reward!;
      const winners = x.winners ?? 0;
      return {
        matchId: x.matchId!,
        fixture: x.externalId,
        score: x.score,
        winners,
        points:
          reward.kind === "points"
            ? (Math.round(Number(reward.amount) * 100) * winners) / 100
            : 0,
        coupons: reward.kind === "coupon" ? winners : 0,
      };
    });
  const review = actions
    .filter(
      x =>
        x.action === "hold" &&
        (!!x.matchId ||
          x.reason === "duplicate-id" ||
          x.reason === "duplicate-pair")
    )
    .map(x => ({
      matchId: x.matchId,
      fixture: x.externalId,
      reason: x.reason,
    }));
  for (const matchId of rewarded)
    review.push({ matchId, fixture: 0, reason: "reward-exists" });
  const summary = leagues.map(league => {
    const ms = snapshot.matches.filter(m => m.league === league && m.active);
    const fixtures = feed.filter(f => f.competition.code === league);
    const teams = new Set(
      snapshot.teams
        .filter(t => t.active && t.league === league)
        .map(t => t.externalId)
    );
    return {
      league,
      fixtures: fixtures.length,
      open: ms.filter(m => m.status === "open" && Date.parse(m.deadline) > at)
        .length,
      pending: ms.filter(
        m =>
          ["open", "closed"].includes(m.status) && Date.parse(m.deadline) <= at
      ).length,
      unmapped: fixtures.filter(
        f => !teams.has(f.homeTeam.id ?? 0) || !teams.has(f.awayTeam.id ?? 0)
      ).length,
    };
  });
  return {
    observations: state.observations,
    view: {
      at,
      summary,
      preview,
      review,
      skipped: [] as (NextMatchdayRejection & { league: League })[],
    },
  };
}
type View = ReturnType<typeof evaluateRound>["view"];
type Event = { at: number; status: string; matchId?: number };
let runtime: ReturnType<typeof controller> | undefined;
let invalid = false;
function controller(plan: Plan) {
  const { cfg, flags } = plan;
  const api = footballData(process.env.FOOTBALL_DATA_TOKEN ?? "");
  const events: Event[] = [];
  const record = (status: string, matchId?: number) => {
    events.unshift({ at: Date.now(), status, matchId });
    events.length = Math.min(60, events.length);
  };
  const workers = new Map<League, Worker>();
  let halted = false,
    last = 0,
    view: View | null = null,
    obs: Snapshot["observations"] = [];
  function guard() {
    if (halted) throw Error("Stopped");
    currentPlan(plan);
  }
  function halt() {
    halted = true;
    timer.stop();
    for (const w of Array.from(workers.values())) w.stop();
    workers.clear();
    obs = [];
  }
  function emergency() {
    halt();
    record("stop");
  }
  let writing = false;
  async function run() {
    guard();
    writing = false;
    last = Date.now();
    const { deployedSportsDatabase, deployedSportsWorker } =
      await import("../db");
    const db = await deployedSportsDatabase(plan);
    const feed: Fixture[] = [];
    for (const league of leagues) {
      guard();
      const rows = await api(league, cfg.season);
      if (!rows.length) throw Error("Missing feed");
      feed.push(...rows);
    }
    if (new Set(feed.map(x => x.id)).size !== feed.length)
      throw Error("Duplicate fixture");
    guard();
    const source = await readSportsSource(db, cfg.mappings, plan.schema);
    const at = Date.now();
    if (at - last >= minute) throw Error("Stale sports snapshot");
    const r = evaluateRound(source, feed, plan, at, obs);
    guard();
    view = r.view;
    obs = r.observations;
    if (flags.shadow) {
      record("shadow");
      return;
    }
    const check = () => {
      guard();
      if (Date.now() - last >= minute) throw Error("Stale feed");
    };
    writing = true;
    for (const round of cfg.rounds) {
      check();
      const { created, skipped } = await addMatchdayWithReport(
        db,
        {
          ...round,
          season: cfg.season,
          mappings: cfg.mappings.filter(x => x.league === round.league),
        },
        feed.filter(f => f.competition.code === round.league),
        check
      );
      view.skipped.push(
        ...skipped.map(item => ({ ...item, league: round.league }))
      );
      if (created) record("created " + created);
      if (skipped.length)
        record(round.league + " · ข้าม " + skipped.length + " คู่");
    }
    for (const league of Array.from(new Set(cfg.bindings.map(x => x.league)))) {
      check();
      if (!workers.has(league)) {
        workers.set(
          league,
          await deployedSportsWorker(plan, league, async (code, season) => {
            check();
            if (code !== league || season !== cfg.season) throw Error("Scope");
            return currentFeed.filter(f => f.competition.code === league);
          })
        );
      }
      currentFeed = feed;
      const outcomes = await workers.get(league)!();
      for (const x of outcomes) {
        record(x.state, x.matchId);
        if (x.state === "held")
          view.review.push({
            matchId: x.matchId,
            fixture:
              cfg.bindings.find(b => b.matchId === x.matchId)?.externalId ?? 0,
            reason: "settlement-held",
          });
      }
    }
    record("complete");
  }
  let currentFeed: Fixture[] = [];
  const timer = createScheduler(
    run,
    () => {
      obs = [];
      for (const w of Array.from(workers.values())) w.stop();
      workers.clear();
      record("failed");
      // A write may have committed without an ACK. Never replay on an uncertain result.
      if (writing && !flags.shadow) {
        // Fence this scheduler synchronously even if the shared stop cannot be persisted.
        halt();
        writing = false;
        void backgroundWork.run(emergencyRelease).catch(() => {
          invalid = true;
          record("stop-storage-error");
        });
      }
    },
    () => Math.max(0, last + 15 * minute - Date.now())
  );
  function status() {
    try {
      guard();
    } catch {
      halt();
    }
    return {
      mode: flags.shadow ? "Shadow" : "Live",
      flags,
      halted,
      last,
      next: halted ? null : last + 15 * minute,
      view,
      events,
    };
  }
  return {
    halt,
    drain: () => timer.stop(),
    emergency,
    status,
    start() {
      guard();
      timer.start(true);
    },
  };
}
export function startRelease() {
  if (runtime) return;
  invalid = false;
  try {
    const plan = activationPlan(process.env);
    if (!plan) return;
    runtime = controller(plan);
    runtime.start();
  } catch {
    invalid = true;
    runtime?.halt();
  }
}
export function beginReleaseDrain() {
  runtime?.drain();
}
export function stopRelease() {
  runtime?.halt();
  runtime = undefined;
}
export function releaseStatus() {
  return { invalid, state: runtime?.status() ?? null };
}
export async function emergencyRelease() {
  const e = process.env;
  if (
    e.NODE_ENV !== "production" ||
    e.SPORTS_AUTO_ENABLED !== "1" ||
    !["production", "production-staging"].includes(
      e.DEPLOYMENT_ENVIRONMENT ?? ""
    )
  )
    throw Error("Disabled");
  let persisted = false;
  try {
    latchStop();
    persisted = true;
  } catch {
    invalid = true;
  }
  runtime?.emergency();
  // Revoke the SQL permit independently of a running timer or a valid file permit.
  if (
    e.DEPLOYMENT_ENVIRONMENT === "production" &&
    e.SPORTS_AUTO_SHADOW !== "1"
  ) {
    try {
      const { revokeSportsPermit } = await import("../db");
      await revokeSportsPermit();
    } catch {
      invalid = true;
      throw Error("SQL stop not confirmed");
    }
  }
  if (!persisted) throw Error("Stop storage unavailable");
  return { stopped: true };
}

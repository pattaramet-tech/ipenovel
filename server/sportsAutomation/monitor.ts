import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type SportsSource } from "./appSource";
import { simulate, minute, type Snapshot, type Policy } from "./engine";
import { interval, type FetchSeason } from "./worker";
import {
  leagues,
  parseSeason,
  type League,
  type Fixture,
} from "./footballData";
import { validatePair, type Confirmation } from "./confirmation";
import { createSimulationLease } from "./simulationLease";
import { createScheduler } from "./scheduler";

type Rule = Pick<Policy, "season" | "newCosts" | "newRewards">;
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export type ReviewChoice = "accept" | "defer";
type Proposal = {
  key: string;
  matchId: number;
  externalId: number;
  league: League;
  pair: string;
  before: string | null;
  after: string;
  status: string;
  votes: number | null;
  localStatus: string;
  canAccept: boolean;
  choice?: ReviewChoice;
};
type Sample = {
  at: number;
  errors: League[];
  proposals: Proposal[];
  held: number;
  awaitingTime: number;
  voided: number[];
  issues: { externalId: number; matchId?: number; reason: string }[];
  observing: number;
  confirmed: number;
  winners: number;
  leagues: {
    code: League;
    fixtures: number;
    unmapped: number;
    drafts: number;
    rounds: number[];
  }[];
};
type Confirmed = {
  externalId: number;
  matchId: number;
  score: string;
  winners: number;
  signature: string;
  // Absent for pre-R1 history. Never invent observation times on upgrade.
  proof?: { first: Confirmation; second: Confirmation };
};
import {
  refreshTrial,
  activateTrial,
  trialVote,
  toggleTrial,
  trialBoard,
  type Trial,
  type PickSide,
} from "./trial";
type State = {
  trial?: Trial;
  trialError?: boolean;
  halted?: boolean;
  enabled: boolean;
  version: number;
  owner?: string;
  pollTerm?: string;
  attempt?: number;
  failed: boolean;
  sample?: Sample;
  observations: Snapshot["observations"];
  choices: Record<string, ReviewChoice>;
  confirmed: Confirmed[];
};
const empty = (): State => ({
  enabled: false,
  version: 0,
  failed: false,
  observations: [],
  choices: {},
  confirmed: [],
});

function inspect(
  source: SportsSource,
  feed: Fixture[],
  errors: League[],
  state: State,
  rules: Rule,
  at: number
) {
  const view = structuredClone(source.snapshot);
  const policy = {
    ...rules,
    now: new Date(at).toISOString(),
    observeOnLink: true,
  };
  const counts = new Map<number, number>();
  for (const v of view.votes)
    counts.set(v.matchId, (counts.get(v.matchId) ?? 0) + 1);
  const paid = new Set(source.rewarded);
  const byMatch = new Map(view.matches.map(m => [m.id, m]));
  const byExt = new Map(feed.map(f => [f.id, f]));
  const proposals: Proposal[] = [];
  const approved = new Set<number>();
  const prior = state.confirmed;
  // No external identities are inferred from names. Only a single unambiguous home/away candidate qualifies.
  const first = simulate(view, feed, policy);
  for (const d of first.actions) {
    if (
      !d.matchId ||
      ![
        "possible-reschedule",
        "provider-POSTPONED",
        "provider-SUSPENDED",
        "provider-CANCELLED",
      ].includes(d.reason)
    )
      continue;
    const m = byMatch.get(d.matchId),
      f = byExt.get(d.externalId);
    if (!m || !f) continue;
    const votes = counts.get(m.id) ?? 0;
    const key = digest([
      m,
      f.id,
      f.competition.code,
      f.stage,
      f.matchday,
      f.homeTeam.id,
      f.awayTeam.id,
      f.utcDate,
      f.status,
      f.score,
      votes,
      paid.has(m.id),
    ]);
    const canAccept =
      d.reason === "possible-reschedule" &&
      !!m.kickoff &&
      !!m.active &&
      ["open", "closed"].includes(m.status) &&
      m.result === null &&
      !votes &&
      !paid.has(m.id) &&
      ["TIMED", "FINISHED"].includes(f.status) &&
      Math.abs(Date.parse(m.kickoff) - Date.parse(f.utcDate)) <=
        30 * 1440 * minute &&
      !prior.some(x => x.matchId === m.id || x.externalId === f.id);
    const choice = state.choices[key];
    proposals.push({
      key,
      matchId: m.id,
      externalId: f.id,
      league: f.competition.code,
      pair: [
        f.homeTeam.name ?? f.homeTeam.id,
        f.awayTeam.name ?? f.awayTeam.id,
      ].join(" – "),
      before: m.kickoff,
      after: f.utcDate,
      status: f.status,
      localStatus: m.status,
      votes: ["open", "closed"].includes(m.status) ? votes : null,
      canAccept,
      choice,
    });
    if (choice === "accept" && canAccept) {
      m.kickoff = f.utcDate;
      m.deadline = new Date(
        Math.min(Date.parse(m.deadline), Date.parse(f.utcDate) - 30 * minute)
      ).toISOString();
      approved.add(m.id);
    }
  }
  for (const m of view.matches) if (paid.has(m.id)) m.active = false;
  view.observations = state.observations.filter(o => byMatch.has(o.matchId));
  const result = simulate(view, feed, policy);
  const blocked = new Set(
    proposals.filter(p => !approved.has(p.matchId)).map(p => p.matchId)
  );
  const holds = new Map<number, Sample["issues"][number]>(),
    pending = new Set<number>();
  for (const d of result.actions) {
    if (d.action !== "hold") continue;
    if (d.reason === "provider-SCHEDULED" && !d.matchId)
      pending.add(d.externalId);
    else
      holds.set(d.externalId, {
        externalId: d.externalId,
        matchId: d.matchId,
        reason: d.reason,
      });
  }
  const voided = (state.sample?.proposals ?? [])
    .filter(
      p =>
        p.choice === "accept" &&
        !proposals.some(q => q.key === p.key && q.canAccept) &&
        !prior.some(x => x.matchId === p.matchId)
    )
    .map(p => p.matchId);
  // Derive sample two independently from the fresh feed. A reviewed reschedule
  // changes the copy after the first pass, so re-observe that view without history.
  const fresh =
    result.actions.some(item => item.action === "settle") &&
    (approved.size || source.snapshot.observations.length)
      ? simulate({ ...view, observations: [] }, feed, policy)
      : first;
  const samples = new Map(fresh.state.observations.map(o => [o.externalId, o]));
  for (const item of result.actions) {
    if (item.action !== "settle" || !item.matchId || !item.score) continue;
    const existing = prior.find(
      x => x.externalId === item.externalId || x.matchId === item.matchId
    );
    if (existing || blocked.has(item.matchId)) continue;
    const observation = state.observations.find(
      o => o.externalId === item.externalId && o.matchId === item.matchId
    );
    const sample = samples.get(item.externalId);
    if (
      !observation ||
      sample?.matchId !== item.matchId ||
      Date.parse(sample.at) !== at
    )
      throw Error("Unconfirmed simulation");
    const signature = digest(observation.signature);
    const proof = {
      first: { at: Date.parse(observation.at), digest: signature },
      second: { at, digest: digest(sample.signature) },
    };
    if (!validatePair(proof.first, proof.second))
      throw Error("Invalid confirmation window");
    prior.push({
      matchId: item.matchId,
      externalId: item.externalId,
      score: item.score,
      winners: item.winners ?? 0,
      signature,
      proof,
    });
  }
  for (const previous of prior) {
    const proof = previous.proof;
    if (
      proof &&
      (!validatePair(proof.first, proof.second) ||
        proof.first.digest !== previous.signature ||
        proof.second.at > at)
    ) {
      holds.set(previous.externalId, {
        externalId: previous.externalId,
        matchId: previous.matchId,
        reason: "invalid-confirmation",
      });
      continue;
    }
    const observation = result.state.observations.find(
      o =>
        o.matchId === previous.matchId || o.externalId === previous.externalId
    );
    if (
      observation &&
      (observation.matchId !== previous.matchId ||
        observation.externalId !== previous.externalId ||
        digest(observation.signature) !== previous.signature)
    )
      holds.set(previous.externalId, {
        externalId: previous.externalId,
        matchId: previous.matchId,
        reason: "confirmed-drift",
      });
  }
  state.observations = result.state.observations.filter(
    o =>
      !blocked.has(o.matchId) &&
      !prior.some(x => x.matchId === o.matchId || x.externalId === o.externalId)
  );
  state.choices = Object.fromEntries(
    proposals.filter(p => p.choice).map(p => [p.key, p.choice!])
  );
  state.sample = {
    at,
    errors,
    proposals,
    held: holds.size,
    awaitingTime: pending.size,
    voided,
    issues: Array.from(holds.values())
      .filter(d => !proposals.some(p => p.externalId === d.externalId))
      .sort((a, b) => Number(!!b.matchId) - Number(!!a.matchId)),
    observing: state.observations.length,
    confirmed: prior.length,
    winners: prior.reduce((sum, x) => sum + x.winners, 0),
    leagues: leagues.map(code => {
      const rows = feed.filter(f => f.competition.code === code);
      const fresh = result.newFixtures.filter(f => f.competition.code === code);
      const unmapped = result.actions.filter(
        d =>
          d.reason === "team-mapping" &&
          byExt.get(d.externalId)?.competition.code === code
      ).length;
      return {
        code,
        fixtures: rows.length,
        unmapped,
        drafts: fresh.length,
        rounds: Array.from(
          new Set(fresh.flatMap(f => (f.matchday ? [f.matchday] : [])))
        ),
      };
    }),
  };
}

export function createMonitor(
  db: DatabaseSync,
  source: () => Promise<SportsSource>,
  read: FetchSeason,
  rules: Rule,
  clock = Date.now,
  trialEnabled: () => boolean = () => false,
  permitted: () => boolean = () => true
) {
  db.exec(`CREATE TABLE IF NOT EXISTS sport_review (id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL,policy TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS sport_events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor INTEGER, kind TEXT NOT NULL, match_id INTEGER, stamp TEXT);`);
  const policy = digest(rules);
  db.prepare("INSERT OR IGNORE INTO sport_review VALUES(1,?,?)").run(
    JSON.stringify(empty()),
    policy
  );
  const lease = createSimulationLease(db, clock);
  function current(): State {
    const row = db.prepare("SELECT * FROM sport_review WHERE id=1").get()!;
    if (row.policy !== policy) throw Error("Review settings changed");
    return JSON.parse(String(row.body));
  }
  function edit(
    change: (s: State) => void,
    kind: string,
    actor: number | null,
    id?: number,
    stamp?: string
  ) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const state = current();
      if (state.halted && kind !== "released" && kind !== "halted")
        throw Error("Halted");
      change(state);
      if (kind === "disabled" || kind === "halted") lease.invalidate();
      state.version++;
      db.prepare("UPDATE sport_review SET body=? WHERE id=1").run(
        JSON.stringify(state)
      );
      db.prepare(
        "INSERT INTO sport_events(at,actor,kind,match_id,stamp) VALUES(?,?,?,?,?)"
      ).run(clock(), actor, kind, id ?? null, stamp ?? null);
      // Bound only the sandbox event stream. Confirmations and decisions live in sport_review.
      db.prepare(
        "DELETE FROM sport_events WHERE id <= (SELECT id FROM sport_events ORDER BY id DESC LIMIT 1 OFFSET 500)"
      ).run();
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  const status = () => {
    const {
      trialError,
      enabled,
      version,
      attempt,
      owner,
      sample,
      failed,
      halted = false,
    } = current();
    const history = db
      .prepare(
        "SELECT at,kind,match_id FROM sport_events WHERE kind!='begin' ORDER BY id DESC LIMIT 20"
      )
      .all()
      .map(e => ({
        at: Number(e.at),
        kind: String(e.kind),
        matchId: e.match_id === null ? null : Number(e.match_id),
      }));
    const now = clock();
    return {
      enabled,
      version,
      halted,
      schedulerPermitted: permitted(),
      schedulerRole:
        !enabled || halted
          ? "off"
          : draining || stopping
            ? "draining"
            : lease.owns(lease.term()) && scheduler.running()
              ? "active"
              : lease.watching()
                ? "standby"
                : "unavailable",
      serverTime: now,
      trialAvailable: trialEnabled(),
      trialError: trialEnabled() && !!trialError,
      reviewable:
        !halted &&
        !!sample &&
        !owner &&
        !failed &&
        now >= sample.at &&
        now - sample.at < interval,
      busy: !!owner && clock() - (attempt ?? 0) < interval,
      allowedAt: attempt === undefined ? 0 : attempt + interval,
      failed,
      sample,
      history,
      season: rules.season,
    };
  };
  async function poll(actor: number | null) {
    const at = clock(),
      owner = randomUUID();
    const term = actor === null ? lease.term() : null;
    const fenced = () => !permitted() || (term !== null && !lease.owns(term));
    const expired = (s: State) =>
      stopping ||
      s.owner !== owner ||
      clock() < at ||
      clock() - at >= interval ||
      fenced();
    edit(
      s => {
        if (draining || stopping) throw Error("Stopped");
        if (fenced() || (actor === null && !s.enabled)) throw Error("Disabled");
        if (s.attempt !== undefined && at - s.attempt < interval)
          throw Error("Too early");
        if (s.owner) s.observations = [];
        s.owner = owner;
        if (term) s.pollTerm = term;
        else delete s.pollTerm;
        s.attempt = at;
      },
      "begin",
      actor
    );
    try {
      const assertOwner = () => {
        if (expired(current())) throw Error("Expired poll");
      };
      const errors: League[] = [],
        feed: Fixture[] = [];
      for (const league of leagues) {
        assertOwner();
        try {
          const rows = parseSeason(
            { matches: await read(league, rules.season) },
            league,
            rules.season
          );
          if (!rows.length) throw Error("No fixtures");
          feed.push(...rows);
        } catch {
          errors.push(league);
        }
      }
      assertOwner();
      const data = await source();
      assertOwner();
      edit(
        s => {
          if (expired(s)) throw Error("Expired poll");
          inspect(data, feed, errors, s, rules, at);
          if (trialEnabled()) {
            s.trialError = true;
            if (!errors.length) {
              try {
                s.trial = refreshTrial(s.trial, feed, rules.season, at);
                s.trialError = false;
              } catch {
                /* Reject ambiguous trial feeds without losing the audit of the application scan. */
              }
            }
            if (s.trialError && s.trial) s.trial.seed.observations = [];
          }
          if (expired(s)) throw Error("Expired poll");
          delete s.owner;
          delete s.pollTerm;
          s.failed = errors.length > 0;
        },
        errors.length ? "partial" : "complete",
        actor
      );
    } catch {
      if (!expired(current()))
        edit(
          s => {
            if (expired(s)) throw Error("Expired poll");
            delete s.owner;
            delete s.pollTerm;
            s.observations = [];
            s.failed = true;
          },
          "failed",
          actor
        );
      throw Error("Simulation failed");
    }
  }
  let stopping = false;
  let draining = false;
  const scheduler = createScheduler(
    async () => {
      if (current().enabled && clock() >= status().allowedAt) await poll(null);
    },
    () => scheduler.stop(),
    () => Math.max(0, status().allowedAt - clock())
  );
  function reconcile() {
    if (stopping) return;
    if (draining) {
      // Keep the current term while an accepted poll drains, never re-elect.
      if (permitted() && lease.owns(lease.term())) lease.acquire();
      return;
    }
    const state = current();
    if (
      state.halted ||
      state.enabled !== true ||
      !permitted() ||
      !lease.acquire()
    ) {
      scheduler.stop();
      return;
    }
    if (state.owner && state.pollTerm && state.pollTerm !== lease.term()) {
      // Fence the abandoned attempt. Keep its deadline and never replay it.
      edit(
        s => {
          if (
            !permitted() ||
            !lease.owns(lease.term()) ||
            s.owner !== state.owner ||
            s.pollTerm !== state.pollTerm
          )
            throw Error("Stale takeover");
          delete s.owner;
          delete s.pollTerm;
          s.failed = true;
          s.observations = [];
          if (s.trial) s.trial.seed.observations = [];
        },
        "failed",
        null
      );
    }
    scheduler.start(
      state.attempt === undefined || clock() >= state.attempt + interval
    );
  }
  function emergencyStop(actor: number) {
    // Ignore stale versions for the stop command, including during an in-flight poll.
    scheduler.stop();
    if (current().halted) return;
    edit(
      s => {
        s.halted = true;
        if (s.trial) s.trial.seed.observations = [];
        s.enabled = false;
        delete s.owner;
        delete s.pollTerm;
        s.observations = [];
      },
      "halted",
      actor
    );
  }
  function releaseStop(version: number, actor: number) {
    edit(
      s => {
        if (!s.halted || s.version !== version) throw Error("Stale");
        s.halted = false;
        s.enabled = false;
        // Never act on observations or a sample captured before the emergency.
        delete s.sample;
        s.failed = false;
      },
      "released",
      actor
    );
  }
  function setEnabled(enabled: boolean, version: number, actor: number) {
    if (draining || stopping) throw Error("Stopped");
    edit(
      s => {
        if (version !== s.version) throw Error("Stale");
        if (enabled && !permitted())
          throw Error("Unverified simulation storage");
        s.enabled = enabled;
        if (!enabled && s.trial) s.trial.seed.observations = [];
        if (!enabled) {
          delete s.owner;
          delete s.pollTerm;
          s.observations = [];
        }
      },
      enabled ? "enabled" : "disabled",
      actor
    );
    if (!enabled) scheduler.stop();
    // The intent has already committed. A busy lease is retried by the watcher.
    try {
      reconcile();
    } catch {
      scheduler.stop();
    }
  }
  function review(
    key: string,
    choice: ReviewChoice,
    version: number,
    actor: number
  ) {
    const row = current().sample?.proposals.find(p => p.key === key);
    if (!row) throw Error("Missing review");
    edit(
      s => {
        if (
          s.owner ||
          s.failed ||
          version !== s.version ||
          !s.sample ||
          clock() < s.sample.at ||
          clock() - s.sample.at >= interval ||
          (choice === "accept" && !row.canAccept) ||
          row.choice === choice
        )
          throw Error("Expired or restricted");
        s.choices[key] = choice;
        s.sample.proposals.find(p => p.key === key)!.choice = choice;
        s.observations = s.observations.filter(o => o.matchId !== row.matchId);
      },
      choice,
      actor,
      row.matchId,
      key
    );
  }
  const fresh = (s: State) =>
    !!s.trial &&
    !s.trialError &&
    !s.owner &&
    !s.halted &&
    !s.failed &&
    s.sample?.at === s.trial.updated &&
    clock() >= s.trial.updated &&
    clock() - s.trial.updated < interval;
  function changeTrial(
    actor: number,
    version: number,
    kind: string,
    fn: (t: Trial) => void,
    id?: number
  ) {
    if (!trialEnabled()) throw Error("Unavailable");
    edit(
      s => {
        if (!s.trial || !fresh(s) || s.version !== version)
          throw Error("Stale");
        fn(s.trial);
      },
      kind,
      actor,
      id
    );
  }
  return {
    // Internal only. Never attach the vote roster to the public trial board.
    statsTrial() {
      if (!trialEnabled()) return null;
      const state = current();
      return state.trialError ? null : (state.trial ?? null);
    },
    trial(actor: number, admin: boolean) {
      if (!trialEnabled()) return null;
      const s = current();
      if (!s.trial) return null;
      return {
        ...trialBoard(s.trial, actor, admin),
        halted: !!s.halted,
        stale: !fresh(s),
        version: s.version,
      };
    },
    activate: (actor: number, v: number) =>
      changeTrial(actor, v, "activated", t => activateTrial(t, clock())),
    toggle: (actor: number, v: number, l: string, id: number) =>
      changeTrial(actor, v, "mapping", t => toggleTrial(t, l, id), id),
    vote: (actor: number, v: number, id: number, p: PickSide) =>
      changeTrial(
        actor,
        v,
        "ballot",
        t => trialVote(t, id, actor, p, clock()),
        id
      ),
    status,
    poll,
    emergencyStop,
    releaseStop,
    setEnabled,
    review,
    ready() {
      if (draining || stopping) return false;
      const state = current();
      return (
        !!state.halted ||
        state.enabled === false ||
        (state.enabled === true &&
          permitted() &&
          (lease.owns(lease.term()) ? scheduler.running() : lease.watching()))
      );
    },
    beginDrain() {
      draining = true;
      scheduler.stop();
    },
    resume() {
      if (draining || stopping) return;
      reconcile();
    },
    watchScheduler(valid: () => boolean) {
      if (draining || stopping) return;
      lease.watch(() => {
        if (!valid()) {
          scheduler.stop();
          throw Error("Simulation target changed");
        }
        reconcile();
      });
    },
    stop: () => {
      stopping = true;
      lease.stop();
      scheduler.stop();
    },
  };
}

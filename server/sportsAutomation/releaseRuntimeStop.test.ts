import { expect, it, vi } from "vitest";
import { releaseStatus, startRelease, stopRelease } from "./releaseRuntime";

const timer = vi.hoisted(() => ({
  stop: vi.fn(),
  tick: async () => {},
}));
const writer = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error("Lost commit acknowledgement");
  })
);
vi.mock("./activationGate", () => ({
  activationPlan: () => ({
    flags: { shadow: false },
    cfg: {
      rounds: [{ league: "PL" }],
      mappings: [],
      bindings: [],
      season: 2026,
    },
  }),
  currentPlan: () => {},
  latchStop: vi.fn(),
}));
vi.mock("./scheduler", () => ({
  createScheduler(run: () => Promise<void>, fail: () => void) {
    timer.tick = async () => {
      await run().catch(err => {
        if (
          err.message !== "Lost commit acknowledgement" &&
          err.message !== "Stopped"
        )
          throw err;
        fail();
      });
    };
    return { start: vi.fn(), stop: timer.stop };
  },
}));
vi.mock("../db", () => ({
  deployedSportsWorker: vi.fn(),
  deployedSportsDatabase: async () => ({}),
}));
vi.mock("./footballData", () => ({
  leagues: ["PL"],
  footballData: () => async () => [
    {
      id: 101,
      competition: { code: "PL" },
      homeTeam: { id: 1 },
      awayTeam: { id: 2 },
    },
  ],
}));
vi.mock("./appSource", () => ({
  readSportsSource: async () => ({
    snapshot: { matches: [], teams: [] },
    rewarded: [],
  }),
}));
vi.mock("./engine", () => ({
  simulate: () => ({ actions: [], state: { observations: [] } }),
  minute: 60000,
}));
vi.mock("./nextMatchday", () => ({ addMatchdayWithReport: writer }));

it("stops this scheduler on an uncertain write even when the emergency endpoint rejects the environment", async () => {
  // Leave NODE_ENV in test. The real emergency endpoint rejects before any I/O.
  try {
    startRelease();
    await timer.tick();
    expect(writer).toHaveBeenCalledOnce();
    expect(timer.stop).toHaveBeenCalled();
    expect(releaseStatus()).toMatchObject({
      invalid: true,
      state: { halted: true, next: null },
    });
    // Even a tick already queued when stop occurred must not retry the write.
    await timer.tick();
    expect(writer).toHaveBeenCalledOnce();
  } finally {
    stopRelease();
  }
});

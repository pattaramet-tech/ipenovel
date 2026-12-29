import {
  leagues,
  type Fixture,
  type League,
  attribution,
  parseSeason,
} from "./footballData";
import { minute, simulate, type Policy, type Snapshot } from "./engine";
import { catalogPreview } from "./catalog";

export type FetchSeason = (
  league: League,
  season: number
) => Promise<Fixture[]>;
export const interval = 15 * minute;

// Single-process local worker. A tick consumes one independent fetch per league.
// A failed or absent league cannot reuse the preceding successful observation.
export function worker(
  initial: Snapshot,
  read: FetchSeason,
  settings: Omit<Policy, "now">
) {
  let state = structuredClone(initial),
    busy = false;
  return async (time = new Date()) => {
    if (busy) throw new Error("Concurrent poll");
    if (state.asOf && time.getTime() - Date.parse(state.asOf) < interval)
      throw new Error("Poll too early");
    busy = true;
    try {
      const now = time.toISOString();
      const errors: League[] = [],
        feed: Fixture[] = [];
      for (const league of leagues) {
        try {
          const rows = await read(league, settings.season);
          feed.push(...parseSeason({ matches: rows }, league, settings.season));
        } catch {
          errors.push(league);
        }
      }
      const result = simulate(state, feed, { ...settings, now });
      const catalog = catalogPreview(feed, result.state);
      state = result.state;
      return {
        mode: "simulation" as const,
        attribution,
        now,
        errors,
        catalog,
        actions: result.actions,
        state: structuredClone(state),
      };
    } finally {
      busy = false;
    }
  };
}

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

const heartbeat = 1000;
const lifetime = 8000;

// One local SQLite file shared by the two simulation processes. This must
// never coordinate Live work or rely on locks across network filesystems.
export function createSimulationLease(db: DatabaseSync, now: () => number) {
  db.exec(`CREATE TABLE IF NOT EXISTS sport_scheduler (
    id INTEGER PRIMARY KEY CHECK(id=1), term TEXT NOT NULL, expires INTEGER NOT NULL
  )`);
  const read = db.prepare(
    "SELECT term, expires FROM sport_scheduler WHERE id=1"
  );
  const claim = db.prepare(`INSERT INTO sport_scheduler(id,term,expires)
    SELECT 1, ?, ? FROM sport_review WHERE id=1
      AND json_type(body,'$.enabled')='true'
      AND coalesce(json_type(body,'$.halted'),'false')='false'
    ON CONFLICT(id) DO UPDATE SET term=excluded.term, expires=excluded.expires
      WHERE sport_scheduler.expires <= ?
      OR (sport_scheduler.term=? AND sport_scheduler.expires > ?)`);
  let token: string = randomUUID();
  let watcher: ReturnType<typeof setInterval> | undefined;
  let checked: number | undefined;

  function owns(term: string) {
    const row = read.get();
    return row?.term === term && Number(row.expires) > now();
  }
  function acquire() {
    const at = now();
    const row = read.get();
    if (row && Number(row.expires) > at) {
      if (row.term !== token) return false;
      if (Number(row.expires) - at > lifetime / 2) return true;
    } else {
      // Never revive an expired token, even if the same process takes over.
      token = randomUUID();
    }
    return claim.run(token, at + lifetime, at, token, at).changes === 1;
  }
  function stopWatching() {
    if (watcher) clearInterval(watcher);
    watcher = undefined;
    checked = undefined;
  }
  return {
    acquire,
    term: () => token,
    owns,
    // Called inside the transaction that disables or halts the simulation.
    invalidate: () => db.exec("DELETE FROM sport_scheduler WHERE id=1"),
    watch(reconcile: () => void) {
      if (watcher) return;
      const tick = () => {
        try {
          reconcile();
          checked = now();
        } catch {
          // No blind replay. Contention is retried on the next heartbeat.
          // Writes always require a valid term, even during transient errors.
        }
      };
      watcher = setInterval(tick, heartbeat);
      tick();
      watcher.unref?.();
    },
    watching() {
      return (
        !!watcher &&
        checked !== undefined &&
        now() >= checked &&
        now() - checked < lifetime / 2
      );
    },
    stop() {
      stopWatching();
      try {
        db.prepare("DELETE FROM sport_scheduler WHERE id=1 AND term=?").run(
          token
        );
      } catch {
        // If busy during shutdown, the standby takes over on expiry.
      }
    },
  };
}

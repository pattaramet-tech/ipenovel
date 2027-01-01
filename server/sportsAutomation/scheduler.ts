import { backgroundWork } from "../_core/shutdown";
import { interval } from "./worker";

// Re-check the persisted deadline if the timer fires a few milliseconds early.
// Keep one timer even across stop/start during an in-flight poll.
export function createScheduler(
  run: () => Promise<void>,
  onFailure: () => void = () => {},
  remaining: () => number = () => 0
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  function arm(delay: number) {
    timer = setTimeout(() => void backgroundWork.run(tick), delay);
    timer.unref?.();
  }
  async function tick() {
    if (!timer) return;
    if (busy) {
      arm(interval);
      return;
    }
    try {
      const wait = remaining();
      if (wait > 0) {
        arm(Math.min(interval, Math.max(1, wait)));
        return;
      }
    } catch {
      arm(interval);
      onFailure();
      return;
    }
    arm(interval);
    busy = true;
    try {
      await run();
    } catch {
      onFailure();
    } finally {
      busy = false;
    }
  }
  return {
    start(immediate = false) {
      if (!timer) {
        const wait = remaining();
        arm(immediate ? 0 : wait > 0 ? Math.min(interval, wait) : interval);
      }
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    running: () => timer !== undefined,
  };
}

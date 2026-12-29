import { interval } from "./worker";

// Explicit startup only. A slow request never overlaps the next poll.
export function createScheduler(
  run: () => Promise<void>,
  onFailure: () => void = () => {}
) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let busy = false;
  let initial: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => {
    if (busy || !timer) return;
    busy = true;
    try {
      await run();
    } catch {
      onFailure();
    } finally {
      busy = false;
    }
  };
  return {
    start(immediate = false) {
      if (timer || initial) return;
      const arm = () => {
        initial = undefined;
        timer = setInterval(() => {
          void poll();
        }, interval);
        timer.unref?.();
        if (immediate) void poll();
      };
      if (immediate) {
        initial = setTimeout(arm, 0);
        initial.unref?.();
      } else arm();
    },
    stop() {
      if (initial) clearTimeout(initial);
      initial = undefined;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    running: () => timer !== undefined || initial !== undefined,
  };
}

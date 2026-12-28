import { afterEach, expect } from "vitest";

// Vitest 2.1 JSON forwards task.meta but omits the assertion count. Mirror
// its runner: reading context.expect eagerly would create a fresh local one.
afterEach((context) => {
  const local = (context as { _local?: boolean })._local;
  const { assertionCalls } = (local ? context.expect : expect).getState();
  Object.assign(context.task.meta, { qaAssertions: assertionCalls });
});

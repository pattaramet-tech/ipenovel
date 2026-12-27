import { defineConfig } from "vitest/config";
import base from "./vitest.config";
import { scratch } from "./scripts/lib/qaProjects.mjs";

// Both scratch suites verify their own fixed loopback URL and schema name.
// Never install the shared integration DB override in these workers.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    name: "qa-scratch",
    fileParallelism: false,
    include: Object.keys(scratch),
    expect: { requireAssertions: true },
  },
});

import legacy from "./scripts/lib/qaLegacyDbFiles.json";
import { defineConfig } from "vitest/config";
import integration from "./vitest.integration.config";

// Use the verified DB injection for the legacy catalog tests instead of
// pointing the default unit project at a live DATABASE_URL.
export default defineConfig({
  ...integration,
  test: {
    ...integration.test,
    name: "qa-legacy",
    include: Object.keys(legacy),
    expect: { requireAssertions: true },
    setupFiles: ["./vitest.integration.setupfile.ts", "./vitest.setup.qa.ts"],
  },
});

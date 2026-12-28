import financial from "./scripts/lib/qaFinancialFiles.json";
import { defineConfig } from "vitest/config";
import integration from "./vitest.integration.config";

// Use the verified DB injection for the legacy payment tests instead of
// pointing the default unit project at a live DATABASE_URL.
export default defineConfig({
  ...integration,
  test: {
    ...integration.test,
    name: "qa-disposable",
    include: Object.keys(financial),
    expect: { requireAssertions: true },
    setupFiles: ["./vitest.integration.setupfile.ts", "./vitest.setup.qa.ts"],
  },
});

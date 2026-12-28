import { defineConfig } from "vitest/config";
import base from "./vitest.config";
import { dbCases } from "./scripts/lib/qaProjects.mjs";

// Only the full coordinator may combine this project's evidence with SQL.
// The default release gate keeps its complete inventory and original floors.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    name: "qa-unit",
    exclude: [...(base.test?.exclude ?? []), ...dbCases],
  },
});

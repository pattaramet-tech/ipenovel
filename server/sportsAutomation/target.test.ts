import { expect, it, describe } from "vitest";
import { databaseIdentityFingerprint } from "../../scripts/lib/databaseIdentity.mjs";
import { simulationTarget } from "./appSource";

const url = "mysql://isolated.invalid:3306/test_staging";
const staging: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  DEPLOYMENT_ENVIRONMENT: "production-staging",
  SPORTS_SIM_STAGING: "1",
  DATABASE_URL: url,
  PRODUCTION_STAGING_DB_FINGERPRINT: databaseIdentityFingerprint(url),
  PRODUCTION_DB_FINGERPRINT: databaseIdentityFingerprint(
    "mysql://protected.invalid/protected"
  ),
};
describe("sports isolated target", () => {
  it("accepts only the explicit verified staging profile and keeps local isolated", () => {
    expect(simulationTarget(staging)).toMatchObject({
      scope: "staging",
      schema: "test_staging",
    });
    expect(
      simulationTarget({
        NODE_ENV: "development",
        SPORTS_SIM_LOCAL: "1",
        DATABASE_URL: "mysql://localhost/ipenovel_test",
      })
    ).toEqual({ scope: "admin", schema: "ipenovel_test" });
  });
  it.each([
    { DEPLOYMENT_ENVIRONMENT: "production" },
    { DEPLOYMENT_ENVIRONMENT: "preview" },
    { DEPLOYMENT_ENVIRONMENT: "staging" },
    { DEPLOYMENT_ENVIRONMENT: undefined },
    { NODE_ENV: "test" },
    { SPORTS_SIM_STAGING: undefined },
    { SPORTS_AUTO_ENABLED: "1" },
    { SPORTS_AUTO_SETTLE_ENABLED: "1" },
    { SPORTS_AUTO_POINTS_ENABLED: "1" },
    { SPORTS_AUTO_COUPONS_ENABLED: "1" },
    { SPORTS_AUTO_ENABLED: "true" },
    { SPORTS_SIM_LOCAL: "1" },
    { PRODUCTION_STAGING_DB_FINGERPRINT: undefined },
    { PRODUCTION_DB_FINGERPRINT: undefined },
    { PRODUCTION_DB_FINGERPRINT: "bad" },
    { PRODUCTION_DB_FINGERPRINT: staging.PRODUCTION_STAGING_DB_FINGERPRINT },
    { DATABASE_URL: "mysql://protected.invalid/protected" },
    { DATABASE_URL: "mysql://wrong.invalid/test_staging" },
    { DATABASE_URL: url + "?database=other" },
    { DATABASE_URL: url + "?socketPath=/tmp/db" },
    { DATABASE_URL: url + "#fragment" },
    { DATABASE_URL: "not a connection string" },
  ])("rejects unsafe or ambiguous target %#", overrides => {
    expect(simulationTarget({ ...staging, ...overrides })).toBeUndefined();
  });
  it("cannot opt in locally on deployed targets even with a loopback test URL", () => {
    for (const name of ["production", "production-staging", "preview"])
      expect(
        simulationTarget({
          DEPLOYMENT_ENVIRONMENT: name,
          NODE_ENV: "development",
          SPORTS_SIM_LOCAL: "1",
          DATABASE_URL: "mysql://127.0.0.1/ipenovel_test",
        })
      ).toBeUndefined();
  });
});

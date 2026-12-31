import { describe, expect, it } from "vitest";
import { assertSettlementGate } from "./settlementGate";

const DISABLED_MESSAGE = "Automatic settlement disabled";
const VALID_TEST_DATABASE_URL =
  "mysql://root:secret@127.0.0.1:3306/ipenovel_test";

const invalidEnabledValues = [
  "0",
  "true",
  "TRUE",
  "yes",
  "01",
  "1 ",
  " 1",
  "",
  "2",
  null,
  undefined,
];

const invalidStopValues = [
  "1",
  "false",
  "FALSE",
  "true",
  "00",
  "0 ",
  " 0",
  "",
  "2",
  null,
  undefined,
];

function baseEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    DEPLOYMENT_ENVIRONMENT: "local",
    TEST_DATABASE_URL: VALID_TEST_DATABASE_URL,
    SPORTS_AUTO_ENABLED: "1",
    SPORTS_AUTO_SETTLE_ENABLED: "1",
    SPORTS_AUTO_STOP: "0",
    SPORTS_AUTO_POINTS_ENABLED: "1",
    SPORTS_AUTO_COUPONS_ENABLED: "1",
  };
}

function withValue(key: string, value: unknown): NodeJS.ProcessEnv {
  const env: Record<string, unknown> = { ...baseEnv() };
  env[key] = value;
  return env as NodeJS.ProcessEnv;
}

function withoutKey(key: string): NodeJS.ProcessEnv {
  const env: Record<string, unknown> = { ...baseEnv() };
  delete env[key];
  return env as NodeJS.ProcessEnv;
}

function expectAllowed(
  env: NodeJS.ProcessEnv,
  kind: "points" | "coupon" = "points"
): void {
  expect(() => assertSettlementGate(env, kind)).not.toThrow();
}

function expectDisabled(
  env: NodeJS.ProcessEnv,
  kind: unknown = "points"
): void {
  try {
    assertSettlementGate(env, kind as "points" | "coupon");
  } catch (error) {
    if (!(error instanceof Error)) {
      throw new Error(`Expected Error, received: ${String(error)}`);
    }
    expect(error.message).toBe(DISABLED_MESSAGE);
    return;
  }

  throw new Error("Expected assertSettlementGate to throw");
}

describe("assertSettlementGate", () => {
  describe("valid local test configurations", () => {
    it("allows points settlement with a complete safe configuration", () => {
      expectAllowed(baseEnv(), "points");
    });

    it("allows coupon settlement with a complete safe configuration", () => {
      expectAllowed(baseEnv(), "coupon");
    });

    it.each([
      "mysql://127.0.0.1/ipenovel_test",
      "mysql://127.0.0.1:3306/ipenovel_test",
      "mysql://root:secret@127.0.0.1:3306/ipenovel_test",
      "mysql://root:p%40ss@127.0.0.1:3306/ipenovel_test",
      "mysql://localhost/ipenovel_test",
      "mysql://root@localhost:3306/ipenovel_test",
      "mysql://[::1]/ipenovel_test",
      "mysql://root:secret@[::1]:3306/ipenovel_test",
    ])("accepts safe TEST_DATABASE_URL %s", url => {
      expectAllowed(withValue("TEST_DATABASE_URL", url), "points");
    });
  });

  describe("NODE_ENV", () => {
    it.each([
      "production",
      "development",
      "staging",
      "TEST",
      "test ",
      "",
      null,
      undefined,
    ])("rejects NODE_ENV=%s", value => {
      expectDisabled(withValue("NODE_ENV", value), "points");
    });

    it("rejects when NODE_ENV is absent", () => {
      expectDisabled(withoutKey("NODE_ENV"), "coupon");
    });
  });

  describe("DEPLOYMENT_ENVIRONMENT", () => {
    it("allows absent or undefined deployment environment", () => {
      expectAllowed(withoutKey("DEPLOYMENT_ENVIRONMENT"), "points");
      expectAllowed(withValue("DEPLOYMENT_ENVIRONMENT", undefined), "coupon");
    });

    it("allows exactly local", () => {
      expectAllowed(withValue("DEPLOYMENT_ENVIRONMENT", "local"), "coupon");
    });

    it.each([
      "production",
      "staging",
      "development",
      "LOCAL",
      "Local",
      "local ",
      " local",
      "",
      null,
    ])("rejects DEPLOYMENT_ENVIRONMENT=%s", value => {
      expectDisabled(withValue("DEPLOYMENT_ENVIRONMENT", value), "points");
    });
  });

  describe("TEST_DATABASE_URL", () => {
    it("rejects when absent or not a string", () => {
      expectDisabled(withoutKey("TEST_DATABASE_URL"), "points");
      for (const value of [undefined, null, 123, true, {}]) {
        expectDisabled(withValue("TEST_DATABASE_URL", value), "points");
      }
    });

    it.each([
      "",
      "not-a-url",
      "postgres://localhost/ipenovel_test",
      "mysql2://localhost/ipenovel_test",
      "MYSQL://localhost/ipenovel_test",
      "mysql:/localhost/ipenovel_test",
      "mysql:///ipenovel_test",
      "mysql://",
    ])("rejects malformed or non-mysql URL %s", url => {
      expectDisabled(withValue("TEST_DATABASE_URL", url), "points");
    });

    it.each([
      "mysql://127.0.0.1.evil.invalid/ipenovel_test",
      "mysql://root:secret@127.0.0.1.evil.invalid:3306/ipenovel_test",
      "mysql://localhost.evil.invalid/ipenovel_test",
      "mysql://db.example.com/ipenovel_test",
      "mysql://127.0.0.2/ipenovel_test",
      "mysql://10.0.0.1/ipenovel_test",
      "mysql://127.0.0.1@evil.invalid/ipenovel_test",
      "mysql://localhost@127.0.0.1.evil.invalid/ipenovel_test",
      "mysql://[::2]/ipenovel_test",
    ])("rejects non-loopback or suffix-confused host %s", url => {
      expectDisabled(withValue("TEST_DATABASE_URL", url), "points");
    });

    it.each([
      "mysql://127.1/ipenovel_test",
      "mysql://127.0.0.01/ipenovel_test",
      "mysql://127.000.000.001/ipenovel_test",
      "mysql://2130706433/ipenovel_test",
      "mysql://0x7f000001/ipenovel_test",
      "mysql://0x7f.0.0.1/ipenovel_test",
      "mysql://localhost./ipenovel_test",
      "mysql://127.0.0.1./ipenovel_test",
      "mysql://LOCALHOST/ipenovel_test",
      "mysql://LocalHost/ipenovel_test",
      "mysql://localhost%2e/ipenovel_test",
      "mysql://[0:0:0:0:0:0:0:1]/ipenovel_test",
      "mysql://[::ffff:127.0.0.1]/ipenovel_test",
    ])("rejects noncanonical host alias %s", url => {
      expectDisabled(withValue("TEST_DATABASE_URL", url), "points");
    });

    it.each([
      "mysql://localhost",
      "mysql://localhost/",
      "mysql://localhost/ipenovel",
      "mysql://localhost/ipenovel_prod",
      "mysql://localhost/ipenovel_test2",
      "mysql://localhost/ipenovel_test_",
      "mysql://localhost/IPENOVEL_TEST",
      "mysql://localhost/ipenovel_test/",
      "mysql://localhost/ipenovel_test/extra",
      "mysql://localhost//ipenovel_test",
      "mysql://localhost/foo/../ipenovel_test",
      "mysql://localhost/ipenovel_test/../ipenovel_test",
      "mysql://localhost/ipenovel_test/./ipenovel_test",
      "mysql://localhost/ipenovel_test/%2e%2e/ipenovel_test",
      "mysql://localhost/ipenovel_test%2f..%2fipenovel_prod",
      "mysql://localhost/ipenovel_test%3fignored=true",
    ])("rejects wrong or traversing path %s", url => {
      expectDisabled(withValue("TEST_DATABASE_URL", url), "points");
    });

    it.each([
      "mysql://localhost/ipenovel_test?ssl=true",
      "mysql://localhost/ipenovel_test?",
      "mysql://localhost/ipenovel_test#fragment",
      "mysql://localhost/ipenovel_test#",
      "mysql://localhost/ipenovel_test?ssl=true#fragment",
      "mysql://root:pa?ss@localhost/ipenovel_test",
      "mysql://root:pa#ss@localhost/ipenovel_test",
    ])("rejects query or hash %s", url => {
      expectDisabled(withValue("TEST_DATABASE_URL", url), "points");
    });

    it.each([
      "mysql://localhost/ipenovel_test\\..\\ipenovel_prod",
      "mysql://localhost\\evil/ipenovel_test",
      "mysql://localhost\\@evil.invalid/ipenovel_test",
      "mysql:\\localhost/ipenovel_test",
      " mysql://localhost/ipenovel_test",
      "mysql://localhost/ipenovel_test ",
      "mysql://localhost/ipenovel_test\n",
      "mysql://localhost/ipenovel_test\r",
      "mysql://localhost/\tipenovel_test",
      "mysql://local host/ipenovel_test",
      "mysql://localhost/ipenovel test",
    ])("rejects backslashes or whitespace %s", url => {
      expectDisabled(withValue("TEST_DATABASE_URL", url), "points");
    });

    it.each([
      "mysql://localhost:abc/ipenovel_test",
      "mysql://localhost:-1/ipenovel_test",
      "mysql://localhost:0/ipenovel_test",
      "mysql://localhost:03306/ipenovel_test",
      "mysql://localhost:65536/ipenovel_test",
      "mysql://localhost:99999/ipenovel_test",
      "mysql://localhost:/ipenovel_test",
      "mysql://localhost:3306:3306/ipenovel_test",
      "mysql://localhost:3306.0/ipenovel_test",
    ])("rejects malformed port %s", url => {
      expectDisabled(withValue("TEST_DATABASE_URL", url), "points");
    });
  });

  describe("DATABASE_URL", () => {
    it("allows DATABASE_URL to be absent", () => {
      expectAllowed(withoutKey("DATABASE_URL"), "points");
      expectAllowed(withValue("DATABASE_URL", undefined), "coupon");
    });

    it("allows DATABASE_URL equal to TEST_DATABASE_URL", () => {
      expectAllowed(
        withValue("DATABASE_URL", VALID_TEST_DATABASE_URL),
        "points"
      );
      const env = baseEnv();
      env.DATABASE_URL = VALID_TEST_DATABASE_URL;
      expectAllowed(env, "coupon");
    });

    it.each([
      "mysql://root:secret@127.0.0.1:3307/ipenovel_test",
      "mysql://root:secret@localhost:3306/ipenovel_test",
      "mysql://root:secret@127.0.0.1:3306/ipenovel",
      "",
      null,
      123,
    ])(
      "rejects DATABASE_URL that differs from TEST_DATABASE_URL: %s",
      value => {
        expectDisabled(withValue("DATABASE_URL", value), "points");
      }
    );
  });

  describe("SPORTS_AUTO_ENABLED", () => {
    it.each(invalidEnabledValues)("rejects %s", value => {
      expectDisabled(withValue("SPORTS_AUTO_ENABLED", value), "points");
    });

    it.each([1, true, false])("rejects non-string %s", value => {
      expectDisabled(withValue("SPORTS_AUTO_ENABLED", value), "coupon");
    });

    it("rejects when absent for both kinds", () => {
      expectDisabled(withoutKey("SPORTS_AUTO_ENABLED"), "points");
      expectDisabled(withoutKey("SPORTS_AUTO_ENABLED"), "coupon");
    });
  });

  describe("SPORTS_AUTO_SETTLE_ENABLED", () => {
    it.each(invalidEnabledValues)("rejects %s", value => {
      expectDisabled(withValue("SPORTS_AUTO_SETTLE_ENABLED", value), "points");
    });

    it.each([1, true, false])("rejects non-string %s", value => {
      expectDisabled(withValue("SPORTS_AUTO_SETTLE_ENABLED", value), "coupon");
    });

    it("rejects when absent for both kinds", () => {
      expectDisabled(withoutKey("SPORTS_AUTO_SETTLE_ENABLED"), "points");
      expectDisabled(withoutKey("SPORTS_AUTO_SETTLE_ENABLED"), "coupon");
    });
  });

  describe("SPORTS_AUTO_STOP emergency fail closed", () => {
    it.each(["points", "coupon"])(
      "blocks %s settlement when emergency stop is active",
      kind => {
        expectDisabled(withValue("SPORTS_AUTO_STOP", "1"), kind);
      }
    );

    it.each(invalidStopValues)("rejects %s", value => {
      expectDisabled(withValue("SPORTS_AUTO_STOP", value), "points");
    });

    it.each([0, true, false])("rejects non-string %s", value => {
      expectDisabled(withValue("SPORTS_AUTO_STOP", value), "coupon");
    });

    it("rejects when absent for both kinds", () => {
      expectDisabled(withoutKey("SPORTS_AUTO_STOP"), "points");
      expectDisabled(withoutKey("SPORTS_AUTO_STOP"), "coupon");
    });
  });

  describe("SPORTS_AUTO_POINTS_ENABLED", () => {
    it.each(invalidEnabledValues)("rejects points settlement for %s", value => {
      expectDisabled(withValue("SPORTS_AUTO_POINTS_ENABLED", value), "points");
    });

    it.each([1, true, false])(
      "rejects points settlement for non-string %s",
      value => {
        expectDisabled(
          withValue("SPORTS_AUTO_POINTS_ENABLED", value),
          "points"
        );
      }
    );

    it("rejects points settlement when absent", () => {
      expectDisabled(withoutKey("SPORTS_AUTO_POINTS_ENABLED"), "points");
    });

    it("does not block coupon settlement when absent or zero", () => {
      expectAllowed(withoutKey("SPORTS_AUTO_POINTS_ENABLED"), "coupon");
      expectAllowed(withValue("SPORTS_AUTO_POINTS_ENABLED", "0"), "coupon");
    });
  });

  describe("SPORTS_AUTO_COUPONS_ENABLED", () => {
    it.each(invalidEnabledValues)("rejects coupon settlement for %s", value => {
      expectDisabled(withValue("SPORTS_AUTO_COUPONS_ENABLED", value), "coupon");
    });

    it.each([1, true, false])(
      "rejects coupon settlement for non-string %s",
      value => {
        expectDisabled(
          withValue("SPORTS_AUTO_COUPONS_ENABLED", value),
          "coupon"
        );
      }
    );

    it("rejects coupon settlement when absent", () => {
      expectDisabled(withoutKey("SPORTS_AUTO_COUPONS_ENABLED"), "coupon");
    });

    it("does not block points settlement when absent or zero", () => {
      expectAllowed(withoutKey("SPORTS_AUTO_COUPONS_ENABLED"), "points");
      expectAllowed(withValue("SPORTS_AUTO_COUPONS_ENABLED", "0"), "points");
    });
  });

  describe("kind isolation", () => {
    it("allows only points when only SPORTS_AUTO_POINTS_ENABLED is enabled", () => {
      const env = withoutKey("SPORTS_AUTO_COUPONS_ENABLED");
      expectAllowed(env, "points");
      expectDisabled(env, "coupon");
    });

    it("allows only coupon when only SPORTS_AUTO_COUPONS_ENABLED is enabled", () => {
      const env = withoutKey("SPORTS_AUTO_POINTS_ENABLED");
      expectAllowed(env, "coupon");
      expectDisabled(env, "points");
    });
  });

  describe("kind validation", () => {
    it.each([
      "refund",
      "Points",
      "COUPON",
      "point",
      "coupons",
      "points ",
      "",
      null,
      undefined,
      1,
    ])("rejects unknown kind %s even when every switch is enabled", kind => {
      expect(() =>
        assertSettlementGate(baseEnv(), kind as "points" | "coupon")
      ).toThrow(DISABLED_MESSAGE);
    });
  });
});

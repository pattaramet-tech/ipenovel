import { describe, it, expect } from "vitest";
import { calculateBonus } from "./db";
import { getWalletBonusConfig, saveWalletBonusConfig } from "./services/walletBonusService";
import {
  createQaFinancialWorld,
  disposeQaFinancialWorld,
  readQaSetting,
  restoreQaSetting,
} from "./test-helpers/qaFinancialFixture";

const CONFIG_KEY = "wallet_topup_bonus_config";

/**
 * The two-tier table the "500 and above" case is stated for: every amount from
 * 500 up earns 20.
 */
const TWO_TIER_CONFIG = {
  enabled: true,
  tiers: [
    { minAmount: 250, bonusAmount: 10, label: "เติมครบ 250 รับโบนัส 10" },
    { minAmount: 500, bonusAmount: 20, label: "เติมครบ 500 รับโบนัส 20" },
  ],
};

describe("Wallet Bonus System", () => {
  describe("calculateBonus() function", () => {
    it("should return 0 bonus for amounts less than 250", async () => {
      expect(await calculateBonus(100)).toBe("0.00");
      expect(await calculateBonus(249.99)).toBe("0.00");
      expect(await calculateBonus("200")).toBe("0.00");
    });

    it("should return 10 bonus for amounts 250-499", async () => {
      expect(await calculateBonus(250)).toBe("10.00");
      expect(await calculateBonus(300)).toBe("10.00");
      expect(await calculateBonus(499.99)).toBe("10.00");
      expect(await calculateBonus("350")).toBe("10.00");
    });

    it("should return 20 bonus for amounts 500 and above", async () => {
      // IPE-QA-01D: the shipped default grew a third tier (1000 -> 60, commit
      // 393b416), so "20 for everything from 500 up" is a property of the
      // two-tier table rather than of the default. This case states exactly that
      // property, so it activates the two-tier table for its own duration and
      // puts back whatever was stored before. The default table itself is
      // pinned in wallet-dynamic-bonus.test.ts ("should have 250 and 500 tiers
      // by default").
      const world = await createQaFinancialWorld();
      try {
        const settingBefore = await readQaSetting(world, CONFIG_KEY);
        await saveWalletBonusConfig(TWO_TIER_CONFIG);
        expect((await getWalletBonusConfig()).tiers.map((t) => [t.minAmount, t.bonusAmount])).toEqual([
          [250, 10],
          [500, 20],
        ]);

        expect(await calculateBonus(500)).toBe("20.00");
        expect(await calculateBonus(1000)).toBe("20.00");
        expect(await calculateBonus(999.99)).toBe("20.00");
        expect(await calculateBonus("5000")).toBe("20.00");

        await restoreQaSetting(world, CONFIG_KEY, settingBefore);
      } finally {
        await disposeQaFinancialWorld(world);
      }
    });

    it("should handle string and number inputs consistently", async () => {
      expect(await calculateBonus("300")).toBe(await calculateBonus(300));
      expect(await calculateBonus("500")).toBe(await calculateBonus(500));
      expect(await calculateBonus("100")).toBe(await calculateBonus(100));
    });
  });

  describe("Bonus Tier Boundaries", () => {
    it("should correctly handle tier boundaries", async () => {
      // Boundary: 250
      expect(await calculateBonus(249.99)).toBe("0.00");
      expect(await calculateBonus(250.00)).toBe("10.00");
      expect(await calculateBonus(250.01)).toBe("10.00");

      // Boundary: 500
      expect(await calculateBonus(499.99)).toBe("10.00");
      expect(await calculateBonus(500.00)).toBe("20.00");
      expect(await calculateBonus(500.01)).toBe("20.00");
    });
  });

  describe("Bonus Calculation Precision", () => {
    it("should return properly formatted decimal strings", async () => {
      const bonus = await calculateBonus(300);
      expect(bonus).toMatch(/^\d+\.\d{2}$/);
      expect(bonus).toBe("10.00");
    });

    it("should handle floating point amounts correctly", async () => {
      expect(await calculateBonus(250.50)).toBe("10.00");
      expect(await calculateBonus(500.75)).toBe("20.00");
      expect(await calculateBonus(99.99)).toBe("0.00");
    });
  });
});

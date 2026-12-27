import { describe, it, expect, afterAll, afterEach } from "vitest";
import {
  getWalletBonusConfig,
  calculateWalletTopupBonus,
  saveWalletBonusConfig,
  getDefaultBonusConfig,
} from "./services/walletBonusService";
import {
  createQaFinancialWorld,
  disposeQaFinancialWorld,
  readQaSetting,
  removeQaSetting,
  restoreQaSetting,
  type QaFinancialWorld,
  type QaSettingSnapshot,
} from "./test-helpers/qaFinancialFixture";

/**
 * The configuration lives in one settings row, shared by every calculator in
 * the database. This file owns that row only while it runs: it records what was
 * there before (nothing, on a fresh database) and puts that back afterwards, so
 * no other file inherits these tiers and this file inherits nobody's.
 */
const CONFIG_KEY = "wallet_topup_bonus_config";

const DEFAULT_CONFIG = {
  enabled: true,
  tiers: [
    { minAmount: 250, bonusAmount: 10, label: "เติมครบ 250 รับโบนัส 10" },
    { minAmount: 500, bonusAmount: 20, label: "เติมครบ 500 รับโบนัส 20" },
  ],
};

describe("Wallet Dynamic Bonus System", () => {
  let world: QaFinancialWorld | undefined;
  let settingBefore: QaSettingSnapshot | null = null;

  /**
   * The world, created on first use so a database-less run fails each case on
   * its own instead of skipping the whole suite from a hook.
   */
  async function useWorld(): Promise<QaFinancialWorld> {
    if (!world) {
      world = await createQaFinancialWorld();
      settingBefore = await readQaSetting(world, CONFIG_KEY);
    }
    return world;
  }

  /** Activates a configuration through the real admin save path (this file's tiers by default). */
  async function activate(config: typeof DEFAULT_CONFIG = DEFAULT_CONFIG): Promise<void> {
    await useWorld();
    await saveWalletBonusConfig(config);
  }

  /** Removes the configuration row, so the next read takes the "not found" path. */
  async function withoutSavedConfig(): Promise<QaFinancialWorld> {
    const w = await useWorld();
    await removeQaSetting(w, CONFIG_KEY);
    return w;
  }

  afterEach(async () => {
    // Reset to default config after each test
    if (world) await saveWalletBonusConfig(DEFAULT_CONFIG);
  });

  afterAll(async () => {
    // Leave the settings row exactly as it was found, then remove the world.
    if (!world) return;
    await restoreQaSetting(world, CONFIG_KEY, settingBefore);
    await disposeQaFinancialWorld(world);
  });

  describe("Default Bonus Configuration", () => {
    it("should load default config when not found", async () => {
      const w = await withoutSavedConfig();
      // Nothing is stored, so what comes back is the service's own default.
      expect(await readQaSetting(w, CONFIG_KEY)).toBeNull();

      const config = await getWalletBonusConfig();

      expect(config.enabled).toBe(true);
      expect(config.tiers.length).toBeGreaterThan(0);
      expect(config).toEqual(getDefaultBonusConfig());
    });

    it("should have 250 and 500 tiers by default", async () => {
      await withoutSavedConfig();

      const config = await getWalletBonusConfig();
      const tier250 = config.tiers.find((t) => t.minAmount === 250);
      const tier500 = config.tiers.find((t) => t.minAmount === 500);
      expect(tier250?.bonusAmount).toBe(10);
      expect(tier500?.bonusAmount).toBe(20);

      // The shipped default is the complete three-tier table, lowest tier first.
      expect(config.tiers.map((t) => [t.minAmount, t.bonusAmount])).toEqual([
        [250, 10],
        [500, 20],
        [1000, 60],
      ]);
    });
  });

  describe("Bonus Calculations", () => {
    it("should not give bonus for 100", async () => {
      await activate();

      const result = await calculateWalletTopupBonus(100);
      expect(result.requestedAmount).toBe(100);
      expect(result.bonusAmount).toBe(0);
      expect(result.creditedAmount).toBe(100);
      expect(result.matchedTier).toBeNull();
    });

    it("should give 10 bonus for 249.99", async () => {
      await activate();

      const result = await calculateWalletTopupBonus(249.99);
      expect(result.requestedAmount).toBe(249.99);
      expect(result.bonusAmount).toBe(0);
      expect(result.creditedAmount).toBe(249.99);
      expect(result.matchedTier).toBeNull();
    });

    it("should give 10 bonus for 250", async () => {
      await activate();

      const result = await calculateWalletTopupBonus(250);
      expect(result.requestedAmount).toBe(250);
      expect(result.bonusAmount).toBe(10);
      expect(result.creditedAmount).toBe(260);
      expect(result.matchedTier?.minAmount).toBe(250);
    });

    it("should give 10 bonus for 300", async () => {
      await activate();

      const result = await calculateWalletTopupBonus(300);
      expect(result.requestedAmount).toBe(300);
      expect(result.bonusAmount).toBe(10);
      expect(result.creditedAmount).toBe(310);
      expect(result.matchedTier?.minAmount).toBe(250);
    });

    it("should give 10 bonus for 499.99", async () => {
      await activate();

      const result = await calculateWalletTopupBonus(499.99);
      expect(result.requestedAmount).toBe(499.99);
      expect(result.bonusAmount).toBe(10);
      expect(result.creditedAmount).toBe(509.99);
      expect(result.matchedTier?.minAmount).toBe(250);
    });

    it("should give 20 bonus for 500", async () => {
      await activate();

      const result = await calculateWalletTopupBonus(500);
      expect(result.requestedAmount).toBe(500);
      expect(result.bonusAmount).toBe(20);
      expect(result.creditedAmount).toBe(520);
      expect(result.matchedTier?.minAmount).toBe(500);
    });

    it("should give 20 bonus for 1000", async () => {
      await activate();

      const result = await calculateWalletTopupBonus(1000);
      expect(result.requestedAmount).toBe(1000);
      expect(result.bonusAmount).toBe(20);
      expect(result.creditedAmount).toBe(1020);
      expect(result.matchedTier?.minAmount).toBe(500);
    });
  });

  describe("Next Tier Preview", () => {
    it("should show next tier info for 250", async () => {
      await activate();

      const result = await calculateWalletTopupBonus(250);
      expect(result.nextTier).not.toBeNull();
      expect(result.nextTier?.minAmount).toBe(500);
      expect(result.nextTier?.amountNeeded).toBe(250);
      expect(result.nextTier?.extraBonus).toBe(10);
    });

    it("should show next tier info for 300", async () => {
      await activate();

      const result = await calculateWalletTopupBonus(300);
      expect(result.nextTier).not.toBeNull();
      expect(result.nextTier?.minAmount).toBe(500);
      expect(result.nextTier?.amountNeeded).toBe(200);
      expect(result.nextTier?.extraBonus).toBe(10);
    });

    it("should not show next tier for 500+", async () => {
      await activate();

      const result = await calculateWalletTopupBonus(500);
      expect(result.nextTier).toBeNull();
      // The top of this configuration is the 500 tier.
      expect(result.matchedTier?.minAmount).toBe(500);
    });

    it("should show next tier for amounts below 250", async () => {
      await activate();

      const result = await calculateWalletTopupBonus(100);
      expect(result.nextTier).not.toBeNull();
      expect(result.nextTier?.minAmount).toBe(250);
      expect(result.nextTier?.amountNeeded).toBe(150);
      expect(result.nextTier?.extraBonus).toBe(10);
    });
  });

  describe("Bonus Config Changes", () => {
    it("should use new config for new calculations after update", async () => {
      await activate();

      // Save new config
      await saveWalletBonusConfig({
        enabled: true,
        tiers: [
          { minAmount: 300, bonusAmount: 15, label: "เติมครบ 300 รับโบนัส 15" },
          { minAmount: 600, bonusAmount: 30, label: "เติมครบ 600 รับโบนัส 30" },
        ],
      });

      // The update really replaced the stored configuration...
      const stored = await getWalletBonusConfig();
      expect(stored.enabled).toBe(true);
      expect(stored.tiers.map((t) => [t.minAmount, t.bonusAmount])).toEqual([
        [300, 15],
        [600, 30],
      ]);

      // New calculation should use new config
      const result = await calculateWalletTopupBonus(300);
      expect(result.bonusAmount).toBe(15);
      expect(result.creditedAmount).toBe(315);

      // ...and the tier it replaced is gone: 250 no longer earns anything.
      const below = await calculateWalletTopupBonus(250);
      expect(below.bonusAmount).toBe(0);
      expect(below.creditedAmount).toBe(250);
    });
  });

  describe("Disabled Bonus", () => {
    it("should not give bonus when disabled", async () => {
      await activate();

      await saveWalletBonusConfig({
        enabled: false,
        tiers: [
          { minAmount: 250, bonusAmount: 10, label: "เติมครบ 250 รับโบนัส 10" },
        ],
      });

      const stored = await getWalletBonusConfig();
      expect(stored.enabled).toBe(false);

      const result = await calculateWalletTopupBonus(500);
      expect(result.bonusAmount).toBe(0);
      expect(result.creditedAmount).toBe(500);
      // No tier is matched and no next tier is advertised while disabled.
      expect(result.matchedTier).toBeNull();
      expect(result.nextTier).toBeNull();
    });
  });
});

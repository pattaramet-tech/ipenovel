import { describe, it, expect } from "vitest";
import * as db from "./db";

// IPE-QA-01D: calculateBonus is async - it resolves the stored bonus
// configuration before pricing a tier - so every case awaits it. Against a
// database it reads the settings row (absent on a fresh one, so the shipped
// default tiers apply); without one the service falls back to that same default.
describe("Wallet System - Behavior & Regression Tests", () => {
  describe("Bonus Calculation", () => {
    it("should calculate 0 bonus for amounts below 250", async () => {
      const bonus = await db.calculateBonus("100.00");
      expect(bonus).toBe("0.00");
    });

    it("should calculate 10 bonus for amounts 250-499", async () => {
      const bonus = await db.calculateBonus("250.00");
      expect(bonus).toBe("10.00");
    });

    it("should calculate 20 bonus for amounts 500+", async () => {
      const bonus = await db.calculateBonus("500.00");
      expect(bonus).toBe("20.00");
    });

    it("should handle edge case: 249.99", async () => {
      const bonus = await db.calculateBonus("249.99");
      expect(bonus).toBe("0.00");
    });

    it("should handle edge case: 250.00", async () => {
      const bonus = await db.calculateBonus("250.00");
      expect(bonus).toBe("10.00");
    });

    it("should handle edge case: 499.99", async () => {
      const bonus = await db.calculateBonus("499.99");
      expect(bonus).toBe("10.00");
    });

    it("should handle edge case: 500.00", async () => {
      const bonus = await db.calculateBonus("500.00");
      expect(bonus).toBe("20.00");
    });
  });
});

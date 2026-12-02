import { describe, expect, it } from "vitest";
import { bangkokPackageScanDay, isPackageScanDay, packageScanDateBounds } from "../shared/packageSplitScanDates";

describe("package scan calendar dates (Bangkok)", () => {
  it("includes the whole last day using an exclusive next-midnight bound", () => {
    const bounds = packageScanDateBounds("2026-12-01", "2026-12-03");
    expect(bounds.start?.toISOString()).toBe("2026-11-30T17:00:00.000Z");
    expect(bounds.endExclusive?.toISOString()).toBe("2026-12-03T17:00:00.000Z");
    expect(packageScanDateBounds(undefined, "2026-12-31").endExclusive?.toISOString())
      .toBe("2026-12-31T17:00:00.000Z");
    expect(packageScanDateBounds()).toEqual({ start: undefined, endExclusive: undefined });
  });
  it("rejects impossible, malformed, and reversed dates", () => {
    expect(isPackageScanDay("2024-02-29")).toBe(true);
    for (const day of ["2026-02-29", "2026-02-30", "2026-13-01", "2026-1-01", "2026-12-01T00:00:00Z"]) {
      expect(isPackageScanDay(day)).toBe(false);
      expect(() => packageScanDateBounds(day)).toThrow(RangeError);
    }
    expect(() => packageScanDateBounds("2026-12-03", "2026-12-01")).toThrow(RangeError);
  });
  it("derives quick dates independently of the host timezone", () => {
    const now = new Date("2026-12-01T17:00:00Z");
    expect(bangkokPackageScanDay(0, now)).toBe("2026-12-02");
    expect(bangkokPackageScanDay(1, now)).toBe("2026-12-01");
    expect(bangkokPackageScanDay(6, now)).toBe("2026-11-26");
  });
});

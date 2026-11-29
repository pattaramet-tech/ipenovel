import { describe, expect, it, vi } from "vitest";
import { formatContentTimestamp } from "./formatContentTimestamp";

describe("formatContentTimestamp", () => {
  it("uses Bangkok timezone instead of the device's timezone", () => {
    const text = formatContentTimestamp("2026-11-06T08:42:00.000Z");
    expect(text).toContain("15:42");
    expect(text).toContain("2569");
  });

  it("formats the Bangkok day boundary correctly", () => {
    const before = formatContentTimestamp("2026-11-01T16:59:00Z");
    const after = formatContentTimestamp("2026-11-01T17:00:00Z");
    expect(before).toContain("23:59");
    expect(after).toContain("00:00");
    expect(before).toMatch(/^1\s/);
    expect(after).toMatch(/^2\s/);
  });

  it("hides null and invalid values", () => {
    expect(formatContentTimestamp(null)).toBeNull();
    expect(formatContentTimestamp("not-a-date")).toBeNull();
  });

  it.each([-24, 24])("formats server metadata regardless of client clock (%i hours)", (hours) => {
    const serverTime = new Date("2026-11-04T10:00:00Z");
    const authoritative = new Date("2026-11-04T09:00:00Z");
    const expected = formatContentTimestamp(authoritative);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(serverTime.getTime() + hours * 3600000));
      expect(formatContentTimestamp(authoritative)).toBe(expected);
      expect(formatContentTimestamp(authoritative.toISOString())).toBe(expected);
      // Server null and missing legacy DTO fields remain hidden, never guessed.
      expect(formatContentTimestamp(null)).toBeNull();
      expect(formatContentTimestamp(undefined)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

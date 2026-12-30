import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { confirmationDigest, validatePair } from "./confirmation";

const digest = "a".repeat(64);
const base = 1_700_000_000_000;
const pair = (at: number, d = digest) => ({ at, digest: d });

describe("confirmationDigest", () => {
  it("returns deterministic lowercase SHA-256 hex", () => {
    const out = confirmationDigest("sample-value");
    expect(out).toBe(createHash("sha256").update("sample-value").digest("hex"));
    expect(out).toMatch(/^[0-9a-f]{64}$/);
    expect(out).toBe(confirmationDigest("sample-value"));
  });

  it("is not the raw input and differs across values", () => {
    const out = confirmationDigest("sample-value");
    expect(out).not.toBe("sample-value");
    expect(out).not.toBe(confirmationDigest("other-value"));
  });
});

describe("validatePair", () => {
  it("accepts identical digests across the inclusive window", () => {
    expect(validatePair(pair(base), pair(base + 900_000))).toBe(true);
    expect(validatePair(pair(base), pair(base + 1_800_000))).toBe(true);
    expect(validatePair(pair(base), pair(base + 2_700_000))).toBe(true);
  });

  it("rejects timestamps outside the window", () => {
    expect(validatePair(pair(base), pair(base + 899_999))).toBe(false);
    expect(validatePair(pair(base), pair(base + 2_700_001))).toBe(false);
  });

  it("rejects reversed and equal timestamps", () => {
    expect(validatePair(pair(base + 1_800_000), pair(base))).toBe(false);
    expect(validatePair(pair(base), pair(base))).toBe(false);
  });

  it("rejects non-positive, non-integer, non-finite, and unsafe times", () => {
    expect(validatePair(pair(0), pair(900_000))).toBe(false);
    expect(validatePair(pair(-1), pair(900_000))).toBe(false);
    expect(validatePair(pair(1.5), pair(900_000.5))).toBe(false);
    expect(validatePair(pair(Number.NaN), pair(base + 900_000))).toBe(false);
    expect(validatePair(pair(base), pair(Number.POSITIVE_INFINITY))).toBe(
      false
    );
    expect(validatePair(pair(base), pair(Number.MAX_SAFE_INTEGER + 1))).toBe(
      false
    );
  });

  it("rejects changed, wrong-length, uppercase, and bogus digests", () => {
    expect(validatePair(pair(base), pair(base + 900_000, "b".repeat(64)))).toBe(
      false
    );
    expect(
      validatePair(
        pair(base, "a".repeat(63)),
        pair(base + 900_000, "a".repeat(63))
      )
    ).toBe(false);
    expect(
      validatePair(
        pair(base, "A".repeat(64)),
        pair(base + 900_000, "A".repeat(64))
      )
    ).toBe(false);
    expect(
      validatePair(
        pair(base, "g".repeat(64)),
        pair(base + 900_000, "g".repeat(64))
      )
    ).toBe(false);
  });
});

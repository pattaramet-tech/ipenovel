import { describe, expect, it } from "vitest";
import { resolveNovelDisplayUpdatedAt, resolvePublishedEpisodeDisplayUpdatedAt } from "./novelDisplayTimestamp";

describe("resolveNovelDisplayUpdatedAt", () => {
  const novelTime = new Date("2026-11-01T10:00:00.000Z");
  const fixedClock = new Date("2026-11-10T00:00:00Z");

  it("keeps the novel creation time when no published episode exists", () => {
    expect(resolveNovelDisplayUpdatedAt(novelTime, null)).toEqual(novelTime);
  });

  it("takes the latest published episode timestamp when newer", () => {
    expect(resolveNovelDisplayUpdatedAt(novelTime, "2026-11-06T12:00:00.000Z", fixedClock).toISOString())
      .toBe("2026-11-06T12:00:00.000Z");
  });

  it("does not move the time backwards for older episode updates", () => {
    expect(resolveNovelDisplayUpdatedAt(novelTime, new Date("2026-10-01T12:00:00Z")))
      .toEqual(novelTime);
  });

  it("ignores future activity but accepts the exact cutoff", () => {
    const asOf = new Date("2026-11-04T10:00:00Z");
    expect(resolveNovelDisplayUpdatedAt(novelTime, "2026-11-05T10:00:00Z", asOf)).toEqual(novelTime);
    expect(resolveNovelDisplayUpdatedAt(novelTime, asOf, asOf)).toEqual(asOf);
  });

  it("ignores invalid timestamp values", () => {
    expect(resolveNovelDisplayUpdatedAt(novelTime, "invalid")).toEqual(novelTime);
  });

  it("does not treat a novel-row metadata edit as an episode update", () => {
    const novelCreatedAt = new Date("2026-10-01T00:00:00Z");
    const latestPublishedEpisodeActivityAt = new Date("2026-11-01T00:00:00Z");
    // The UI calculation does not take novels.updatedAt at all.
    expect(resolveNovelDisplayUpdatedAt(novelCreatedAt, latestPublishedEpisodeActivityAt, fixedClock))
      .toEqual(latestPublishedEpisodeActivityAt);
  });
});

describe("resolvePublishedEpisodeDisplayUpdatedAt (server cutoff)", () => {
  const fixedClock = new Date("2026-11-10T00:00:00Z");
  it("uses publication time when draft preparation predates publishing", () => {
    const at = resolvePublishedEpisodeDisplayUpdatedAt({
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-02T00:00:00Z",
      publishedAt: "2026-11-06T12:00:00Z",
    }, fixedClock);
    expect(at?.toISOString()).toBe("2026-11-06T12:00:00.000Z");
  });

  it("shows later content update after publication", () => {
    const at = resolvePublishedEpisodeDisplayUpdatedAt({
      createdAt: "2026-10-01T00:00:00Z",
      publishedAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-06T12:00:00Z",
    }, fixedClock);
    expect(at?.toISOString()).toBe("2026-11-06T12:00:00.000Z");
  });

  it("excludes future publication, including legacy future creation, without changing visibility", () => {
    const asOf = new Date("2026-11-04T10:00:00Z");
    expect(resolvePublishedEpisodeDisplayUpdatedAt({
      createdAt: "2026-11-01T10:00:00Z",
      updatedAt: "2026-11-03T10:00:00Z",
      publishedAt: "2026-11-05T10:00:00Z",
    }, asOf)).toBeNull();
    expect(resolvePublishedEpisodeDisplayUpdatedAt({
      createdAt: "2026-11-05T10:00:00Z", publishedAt: null,
    }, asOf)).toBeNull();
    expect(resolvePublishedEpisodeDisplayUpdatedAt({ publishedAt: asOf }, asOf)).toEqual(asOf);
  });

  it("ignores a future edit without replacing the publication time with now", () => {
    const asOf = new Date("2026-11-04T10:00:00Z");
    expect(resolvePublishedEpisodeDisplayUpdatedAt({
      publishedAt: "2026-11-02T10:00:00Z",
      updatedAt: "2026-11-05T10:00:00Z",
    }, asOf)?.toISOString()).toBe("2026-11-02T10:00:00.000Z");
    expect(resolvePublishedEpisodeDisplayUpdatedAt({ updatedAt: "2026-11-05T10:00:00Z" }, asOf)).toBeNull();
  });

  it("falls back to createdAt when publishedAt is null, and ignores invalid inputs", () => {
    expect(resolvePublishedEpisodeDisplayUpdatedAt({
      createdAt: "2026-10-01T00:00:00Z",
      publishedAt: null,
      updatedAt: "not-a-date",
    }, fixedClock)?.toISOString()).toBe("2026-10-01T00:00:00.000Z");
    expect(resolvePublishedEpisodeDisplayUpdatedAt({ createdAt: "bad", updatedAt: "bad" }, fixedClock)).toBeNull();
  });
  it("never advances the publication at a future edit cutoff", () => {
    const cutoff = new Date("2026-11-04T10:00:00Z");
    const publishedAt = new Date("2026-11-03T10:00:00Z");
    expect(resolvePublishedEpisodeDisplayUpdatedAt({ publishedAt, updatedAt: cutoff }, cutoff)).toEqual(cutoff);
    expect(resolvePublishedEpisodeDisplayUpdatedAt({
      publishedAt, updatedAt: new Date(cutoff.getTime() + 1),
    }, cutoff)).toEqual(publishedAt);
  });
});

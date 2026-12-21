import { describe, expect, it } from "vitest";
import { isFirstDraftPublish, isReaderOffer } from "./wishlistPublication";
import { wishlistSummary } from "./wishlistSummary";
import { readNotificationRuntimeFlags, wishlistEnabled } from "./runtimeGate";
import { mayCaptureNotification, resolveNotificationSwitches } from "./operationsPolicy";

describe("Wishlist first-publication scope", () => {
  const draft = { draftProvenance: "tracked", firstPublishedAt: null, publishedAt: null,
    isPublished: false, price: "10.00", saleMode: "chapter" } as const;
  it("accepts only proven never-published drafts", () => {
    expect(isFirstDraftPublish(draft)).toBe(true);
    expect(isFirstDraftPublish({ ...draft, draftProvenance: "untracked" })).toBe(false);
    expect(isFirstDraftPublish({ ...draft, isPublished: true })).toBe(false);
    expect(isFirstDraftPublish({ ...draft, firstPublishedAt: new Date() })).toBe(false);
    expect(isFirstDraftPublish({ ...draft, publishedAt: new Date() })).toBe(false);
  });
  it("does not advertise legacy buyer-only packs", () => {
    expect(isReaderOffer("package", "9999.00")).toBe(false);
    expect(isReaderOffer("package", "10000")).toBe(false);
    expect(isReaderOffer("package", "0")).toBe(true);
  });
  it("keeps the broadcast gate closed in wishlist-only mode", () => {
    const env = { NOTIFICATIONS_ENABLED: "true", NOTIFICATIONS_WISHLIST_ENABLED: "true" };
    expect(wishlistEnabled(readNotificationRuntimeFlags(env))).toBe(true);
    expect(mayCaptureNotification("novel_published", resolveNotificationSwitches(env))).toBe(false);
    expect(wishlistEnabled(readNotificationRuntimeFlags({ NOTIFICATIONS_WISHLIST_ENABLED: "true" }))).toBe(false);
    for (const value of ["false", "1", "TRUE", ""]) {
      const config = { ...env, NOTIFICATIONS_CATALOG_FANOUT_ENABLED: "true", NOTIFICATIONS_WISHLIST_ENABLED: value };
      expect(wishlistEnabled(readNotificationRuntimeFlags(config))).toBe(false);
      expect(mayCaptureNotification("wishlist_episodes_published", resolveNotificationSwitches(config))).toBe(false);
    }
  });
  it("preserves gaps, package labels and the inbox limit", () => {
    expect(wishlistSummary("เรื่อง", ["104", "101", "102", "102"])).toBe("เรื่อง อัปเดตตอนที่ 101–102, 104");
    expect(wishlistSummary("เรื่อง", ["1-50", "51-100"])).toContain("1-50, 51-100");
    expect(wishlistSummary("ก".repeat(300), ["ข".repeat(100)])).toHaveLength(125 + " อัปเดต 1 รายการ".length);
  });
});

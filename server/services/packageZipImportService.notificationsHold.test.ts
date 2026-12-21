import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Single-novel ZIP still commits per row. Only Multi-Novel has the
// per-novel atomic boundary needed to release one completed digest.
const zipImportSource = readFileSync(
  fileURLToPath(new URL("./packageZipImportService.ts", import.meta.url)),
  "utf8",
);

const FORBIDDEN_NOTIFICATION_REFERENCES = [
  "episodePublicationProducer",
  "novelPublicationProducer",
  "recordEpisodeFirstPublicationIfEnabled",
  "recordEpisodeCreationNotificationIfEnabled",
  "insertQualifiedNotification",
  "createTransactionalEventOutboxAdapter",
  "notificationPublicationMarkers",
  "notificationEvents",
  "notificationOutbox",
  "notificationDigestEpisodes",
  "wishlist_episodes_published",
];

describe("ZIP notification boundaries", () => {
  it("never calls the single-episode producer or writes notification tables directly", () => {
    for (const banned of FORBIDDEN_NOTIFICATION_REFERENCES) {
      expect(zipImportSource, `forbidden notification reference: ${banned}`).not.toContain(banned);
    }
  });

  it("queues exactly once outside the Multi-Novel write loop and never for preview or single ZIP", () => {
    const [other, multi] = zipImportSource.split("export async function importMultiNovelPackageRows(");
    expect(other).not.toContain("publishImportDigest(");
    expect(multi.match(/publishImportDigest\(/g)).toHaveLength(1);
    expect(multi).toMatch(/}\s*await publishImportDigest\(tx, novelId, published, startedAt\);\s*return written;/);
    // The only episode write remains db.createEpisode/createEpisode payload
    // construction - no notification write may appear next to it.
    expect(zipImportSource).toContain("createEpisode");
    expect(zipImportSource.match(/createEpisode/g)?.length ?? 0).toBe(
      zipImportSource.match(/db\.createEpisode/g)?.length ?? 0,
    );
  });
});

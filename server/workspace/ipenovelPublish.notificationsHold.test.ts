import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Only a witnessed first publication can join a digest. The Workspace
// provider must never emit a per-episode event or notify a replacement.
const GUARDED_SOURCES = [
  "ipenovelPublish.provider.ts",
  "editorialPublish.service.ts",
  "editorialApproval.service.ts",
  "publishLockOrder.ts",
] as const;

const FORBIDDEN_NOTIFICATION_REFERENCES = [
  "episodePublicationProducer",
  "novelPublicationProducer",
  "recordEpisodeFirstPublicationIfEnabled",
  "recordEpisodeCreationNotificationIfEnabled",
  "recordNovelFirstPublicationIfEnabled",
  "insertQualifiedNotification",
  "createTransactionalEventOutboxAdapter",
  "notificationPublicationMarkers",
  "notificationEvents",
  "notificationOutbox",
  "notificationDigestEpisodes",
  "wishlist_episodes_published",
];

describe("Workspace digest boundaries", () => {
  it("binds draft evidence to insert, membership to the provider and release to successful finalization", () => {
    const source = (name: string) => readFileSync(new URL("./" + name, import.meta.url), "utf8");
    expect(source("editorialApproval.service.ts")).toContain("await witnessWorkspaceDraft(tx, episodeId)");
    expect(source("ipenovelPublish.provider.ts")).toMatch(/if \(!replacementStage\) \{\s*await collectWorkspacePublication\(tx,/);
    expect(source("publishExecution.service.ts")).toMatch(/if \(status === "published"\) \{\s*if .*\{\s*await finalizeWorkspaceDigest\(tx,/);
  });
  for (const file of GUARDED_SOURCES) {
    it(`keeps ${file} free of out-of-scope notification producer wiring`, () => {
      const source = readFileSync(
        fileURLToPath(new URL(`./${file}`, import.meta.url)),
        "utf8",
      );
      for (const banned of FORBIDDEN_NOTIFICATION_REFERENCES) {
        expect(source, `forbidden notification reference in ${file}: ${banned}`).not.toContain(banned);
      }
    });
  }
});

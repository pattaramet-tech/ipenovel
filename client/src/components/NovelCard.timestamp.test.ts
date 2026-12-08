import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const source = (relativePath: string) =>
  readFileSync(path.join(root, relativePath), "utf8").replace(/\r\n/g, "\n");

describe("IpeNovel public/admin timestamp display contract", () => {
  it("public cover cards show updated timestamp, not creation metadata", () => {
    const card = source("client/src/components/NovelCard.tsx");
    expect(card).toContain("updatedAt?: Date | string | null");
    expect(card).toContain("อัปเดตล่าสุด: {updatedLabel}");
    expect(card).not.toContain("สร้าง:");
  });

  it("home and catalog forward effective novel timestamps and episode updates", () => {
    const home = source("client/src/pages/Home.tsx");
    const catalog = source("client/src/pages/NovelsPage.tsx");
    const detail = source("client/src/pages/NovelDetailPage.tsx");
    expect(home).toContain("updatedAt={episode.displayUpdatedAt}");
    expect(home).toContain("updatedAt={novel.displayUpdatedAt}");
    expect(catalog).toContain("updatedAt={novel.displayUpdatedAt}");
    expect(detail).toContain("formatContentTimestamp(novel.novel.displayUpdatedAt)");
    expect(detail).toContain("formatContentTimestamp(episode.displayUpdatedAt)");
    expect(detail).not.toContain("formatContentTimestamp(episode.createdAt)");
  });

  it("server supplies authoritative timestamps and the public client never recomputes them", () => {
    const router = source("server/routers.ts");
    const home = source("client/src/pages/Home.tsx");
    const detail = source("client/src/pages/NovelDetailPage.tsx");
    const catalog = source("client/src/pages/NovelsPage.tsx");
    expect(router).toContain("displayUpdatedAt: resolvePublishedEpisodeDisplayUpdatedAt(episode, asOf)");
    expect(router).toContain("displayUpdatedAt: resolvePublishedEpisodeDisplayUpdatedAt(ep, asOf)");
    expect(router).toContain("], asOf);");
    for (const page of [home, detail, catalog]) {
      expect(page).not.toContain("publishedEpisodeDisplayTime");
      expect(page).not.toMatch(/displayUpdatedAt\s*\?\?/);
    }
    expect(source("client/src/lib/formatContentTimestamp.ts")).not.toContain("new Date()");
  });

  it("admin novel and episode listings show both timestamps", () => {
    const novels = source("client/src/pages/AdminNovelsPage.tsx");
    const episodes = source("client/src/pages/AdminEpisodesPage.tsx");
    const manage = source("client/src/pages/AdminNovelManagePage.tsx");
    expect(novels).toContain("formatContentTimestamp(novel.createdAt)");
    expect(novels).toContain("formatContentTimestamp(novel.displayUpdatedAt)");
    expect(episodes).toContain("formatContentTimestamp(episode.createdAt)");
    expect(episodes).toContain("formatContentTimestamp(episode.updatedAt)");
    expect(manage).toContain("formatContentTimestamp(novel.novel.createdAt)");
    expect(manage).toContain("formatContentTimestamp(novel.novel.displayUpdatedAt)");
    expect(manage).toContain("formatContentTimestamp(episode.updatedAt)");
  });

  it("preserves an absent legacy publication timestamp during episode edits", () => {
    const editor = source("client/src/pages/useEpisodeEditor.ts");
    expect(editor).toContain("const publishing = action === \"publish\" && !baseline.isPublished");
    expect(editor).toContain("...(publishing ? { publishedAt: new Date() } : {})");
    expect(editor).toContain("episodeEditorPatch(next, baseline)");
  });

  it("effective novel update timestamp aggregates published episodes only", () => {
    const database = source("server/db.ts");
    const fn = database.slice(
      database.indexOf("export async function withPublishedEpisodeUpdateTime"),
      database.indexOf("export async function getNovelById")
    );
    expect(fn).toContain("MAX(UNIX_TIMESTAMP(GREATEST(");
    expect(fn).toContain("COALESCE(${episodes.publishedAt}, ${episodes.createdAt})");
    expect(fn).toContain("eq(episodes.isPublished, true)");
    expect(fn).toContain("UNIX_TIMESTAMP(COALESCE(${episodes.publishedAt}, ${episodes.createdAt})) <= ${asOfEpoch}");
    expect(fn).toContain("CASE WHEN UNIX_TIMESTAMP(${episodes.updatedAt}) <= ${asOfEpoch}");
    expect(fn).toContain("resolveNovelDisplayUpdatedAt(row.createdAt");
  });
});

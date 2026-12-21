// IPE-059-C — Thai-Novel service tests.
// DB is mocked; these tests pin published-only authority, pack expansion,
// selection safety, preview/download parity, and flat Naruto-style filenames.
// IPE-EXPORT-02 adds the single-sale-mode contract of a Thai upload: the
// แพ็ก and รายบท tabs are scoped before every check, legacy single-mode
// calls keep working, and an ambiguous mixed request fails clearly.

import { beforeEach, describe, expect, it, vi } from "vitest";
import AdmZip from "adm-zip";

vi.mock("../db", () => ({
  getNovelById: vi.fn(),
  getEpisodesByNovelId: vi.fn(),
  getEpisodeMetadataByNovelId: vi.fn(),
}));

import * as db from "../db";
import {
  buildThaiNovelExportCatalog,
  buildThaiNovelExportPreview,
  buildThaiNovelZipExport,
} from "./novelExport.service";

const mockedDb = vi.mocked(db, true);

type EpisodeRow = {
  id: number;
  novelId: number;
  episodeNumber: string;
  title: string;
  content: string | null;
  price: string;
  isFree: boolean;
  isPublished: boolean;
  contentFormat: string | null;
  sortOrder: number | null;
  saleMode: string | null;
  fileUrl: string | null;
};

function makeEpisode(overrides: Partial<EpisodeRow> = {}): EpisodeRow {
  return {
    id: 1,
    novelId: 1,
    episodeNumber: "1",
    title: "ตอนที่ 1",
    content: "เนื้อหา",
    price: "0.00",
    isFree: true,
    isPublished: true,
    contentFormat: "plain_text",
    sortOrder: null,
    saleMode: "package",
    fileUrl: null,
    ...overrides,
  };
}

function makePackContent(start: number, end: number, counter = "001"): string {
  const chapters = Array.from({ length: end - start + 1 }, (_, index) => {
    const chapter = start + index;
    return `บทที่ ${chapter} จ้าวกลยุทธ์โปเกมอน\n\nเนื้อหาบท ${chapter}`;
  });
  return `แพ็กตอน ${start} - ${end} ${counter}\n\n${chapters.join("\n\n")}`;
}

function mockNovel(novelId: number, title = "ตำนานมังกร") {
  mockedDb.getNovelById.mockResolvedValue({ id: novelId, title } as any);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Thai-Novel preview - published-only authority", () => {
  it("lists and exports only published Episodes; drafts never leak", async () => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, episodeNumber: "1", title: "บทที่ 1", content: "บทที่ 1 จุดเริ่มต้น\n\nเนื้อหา" }),
      makeEpisode({ id: 11, episodeNumber: "2", isPublished: false, title: "ฉบับร่าง" }),
    ] as any);

    const preview = await buildThaiNovelExportPreview({ novelId: 1 });
    expect(preview.sourceEpisodes.map((entry) => entry.episodeId)).toEqual([10]);
    expect(preview.entries.map((entry) => entry.filename)).toEqual(["บทที่ 1 จุดเริ่มต้น.txt"]);
    expect(JSON.stringify(preview)).not.toContain("ฉบับร่าง");
    expect(JSON.stringify(preview)).not.toContain("เนื้อหา");
  });

  it("preview derives from the exact same expanded serializer as download", async () => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({
        id: 10,
        episodeNumber: "141 - 143",
        title: "แพ็กตอน 141 - 143 001",
        content: makePackContent(141, 143),
      }),
    ] as any);

    const preview = await buildThaiNovelExportPreview({ novelId: 1 });
    const zip = await buildThaiNovelZipExport({ novelId: 1 });

    expect(preview.sourceEpisodes).toHaveLength(1);
    expect(preview.entries).toHaveLength(3);
    expect(zip.entries).toEqual(preview.entries);
    expect(zip.filename).toBe("ตำนานมังกร-thainovel.zip");
    expect(zip.entryFilenames).toEqual([
      "บทที่ 141 จ้าวกลยุทธ์โปเกมอน.txt",
      "บทที่ 142 จ้าวกลยุทธ์โปเกมอน.txt",
      "บทที่ 143 จ้าวกลยุทธ์โปเกมอน.txt",
    ]);
  });
});

describe("Thai-Novel pack split", () => {
  it("turns one published pack Episode into one TXT per embedded chapter and removes the pack wrapper", async () => {
    mockNovel(1, "เกิดใหม่ในโลกโปเกมอน เส้นทางจ้าวกลยุทธ์");
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({
        id: 50,
        episodeNumber: "141 - 143",
        title: "แพ็กตอน 141 - 143 001",
        content: makePackContent(141, 143),
      }),
    ] as any);

    const result = await buildThaiNovelZipExport({ novelId: 1 });
    expect(result.itemCount).toBe(3);

    const zip = new AdmZip(result.content);
    const first = zip.getEntry("บทที่ 141 จ้าวกลยุทธ์โปเกมอน.txt")!.getData().toString("utf8");
    expect(first).toBe("บทที่ 141 จ้าวกลยุทธ์โปเกมอน\n\nเนื้อหาบท 141");
    expect(first).not.toContain("แพ็กตอน");
  });

  it("fails closed if a pack range and embedded chapter sequence disagree", async () => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({
        id: 50,
        episodeNumber: "141 - 143",
        content: "แพ็กตอน 141 - 143 001\n\nบทที่ 141 A\n\nหนึ่ง\n\nบทที่ 143 C\n\nสาม",
      }),
    ] as any);

    await expect(buildThaiNovelZipExport({ novelId: 1 })).rejects.toMatchObject({
      code: "EXPORT_INVALID_EPISODE_IDENTITY",
    });
  });
});

describe("Thai-Novel selection safety", () => {
  it("an explicit subset selects source Episodes; selecting one pack exports all chapters inside that selected pack", async () => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, episodeNumber: "5", title: "บทที่ 5", content: "บทที่ 5 ห้า\n\nห้า" }),
      makeEpisode({
        id: 11,
        episodeNumber: "141 - 143",
        title: "แพ็กตอน 141 - 143 001",
        content: makePackContent(141, 143),
      }),
      makeEpisode({ id: 12, episodeNumber: "200", title: "บทที่ 200", content: "บทที่ 200 สองร้อย\n\nสองร้อย" }),
    ] as any);

    const preview = await buildThaiNovelExportPreview({ novelId: 1, episodeIds: [11] });
    expect(preview.mode).toBe("explicit_subset");
    expect(preview.entries.map((entry) => entry.sourceChapterNumber)).toEqual(["141", "142", "143"]);
  });

  it("supports an explicit start-number override after pack expansion", async () => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({
        id: 11,
        episodeNumber: "141 - 143",
        title: "แพ็กตอน 141 - 143 001",
        content: makePackContent(141, 143),
      }),
    ] as any);

    const preview = await buildThaiNovelExportPreview(
      { novelId: 1, episodeIds: [11] },
      { startEpisodeNumber: 391 }
    );
    expect(preview.entries.map((entry) => entry.filename)).toEqual([
      "บทที่ 391 จ้าวกลยุทธ์โปเกมอน.txt",
      "บทที่ 392 จ้าวกลยุทธ์โปเกมอน.txt",
      "บทที่ 393 จ้าวกลยุทธ์โปเกมอน.txt",
    ]);
  });

  it("fails closed on unknown episode ids", async () => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([makeEpisode({ id: 10 })] as any);

    await expect(buildThaiNovelZipExport({ novelId: 1, episodeIds: [999] })).rejects.toMatchObject({
      code: "EXPORT_UNKNOWN_EPISODE",
    });
  });

  it("fails closed on cross-novel episode ids", async () => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([makeEpisode({ id: 10, novelId: 2 })] as any);

    await expect(buildThaiNovelZipExport({ novelId: 1, episodeIds: [10] })).rejects.toMatchObject({
      code: "EXPORT_EPISODE_NOT_IN_NOVEL",
    });
  });

  it("fails closed when a subset member has no canonical content", async () => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, content: null }),
      makeEpisode({ id: 11, episodeNumber: "2" }),
    ] as any);

    await expect(buildThaiNovelZipExport({ novelId: 1, episodeIds: [10, 11] })).rejects.toMatchObject({
      code: "EXPORT_EPISODE_MISSING_CONTENT",
    });
  });

  it("skips-and-reports missing content for whole-novel exports", async () => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, episodeNumber: "1", title: "หนึ่ง" }),
      makeEpisode({ id: 11, episodeNumber: "2", content: null }),
    ] as any);

    const zip = await buildThaiNovelZipExport({ novelId: 1 });
    expect(zip.itemCount).toBe(1);
    expect(zip.skippedItems.map((entry) => entry.episodeId)).toEqual([11]);
  });

  it("rejects a nonexistent novel", async () => {
    mockedDb.getNovelById.mockResolvedValue(undefined as any);
    await expect(buildThaiNovelExportPreview({ novelId: 42 })).rejects.toMatchObject({
      code: "EXPORT_NOVEL_NOT_FOUND",
    });
  });
});

describe("Thai-Novel ZIP download contract", () => {
  it("returns a flat-root archive whose filenames mirror chapter headings", async () => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, episodeNumber: "1", title: "หนึ่ง", content: "บทที่ 1 หนึ่ง\n\nเนื้อหา" }),
      makeEpisode({ id: 11, episodeNumber: "2", title: "สอง", content: "บทที่ 2 สอง\n\nเนื้อหา" }),
    ] as any);

    const zip = await buildThaiNovelZipExport({ novelId: 1 });
    expect(zip.mimeType).toBe("application/zip");
    expect(zip.entryFilenames).toEqual(["บทที่ 1 หนึ่ง.txt", "บทที่ 2 สอง.txt"]);
    expect(zip.entryFilenames.every((name) => !name.includes("/"))).toBe(true);
    expect(zip.filename).toBe("ตำนานมังกร-thainovel.zip");
  });
});

describe("IPE-064R3 over-limit preview", () => {
  it("whole-novel preview over MAX_EXPORT_ITEMS returns overLimit + sourceEpisodes instead of throwing", async () => {
    mockNovel(1, "เรื่องใหญ่");
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, episodeNumber: "1 - 250", content: makePackContent(1, 250) }),
      makeEpisode({ id: 11, episodeNumber: "251 - 501", content: makePackContent(251, 501) }),
    ] as any);

    const preview = await buildThaiNovelExportPreview({ novelId: 1 });
    expect(preview.overLimit).toEqual({ itemCount: 501, maxItems: 500 });
    expect(preview.entries).toHaveLength(0);
    expect(preview.sourceEpisodes).toHaveLength(2);
  });

  // IPE-064R4B review round 26 (P2): an over-limit subset previously
  // rejected, stranding the dialog's picker with the oversized selection
  // still applied. The preview now reports overLimit with sourceEpisodes so
  // the operator can deselect; the actual download stays fail-closed.
  it("an explicit subset over the limit reports overLimit + sourceEpisodes; the ZIP still fails closed", async () => {
    mockNovel(1, "เรื่องใหญ่");
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, episodeNumber: "1 - 300", content: makePackContent(1, 300) }),
      makeEpisode({ id: 11, episodeNumber: "301 - 600", content: makePackContent(301, 600) }),
    ] as any);

    const preview = await buildThaiNovelExportPreview({ novelId: 1, episodeIds: [10, 11] });
    expect(preview.mode).toBe("explicit_subset");
    expect(preview.overLimit).toEqual({ itemCount: 600, maxItems: 500 });
    expect(preview.validationError?.code).toBe("EXPORT_LIMIT_ITEMS");
    expect(preview.entries).toHaveLength(0);
    expect(preview.sourceEpisodes).toHaveLength(2);

    await expect(
      buildThaiNovelZipExport({ novelId: 1, episodeIds: [10, 11] })
    ).rejects.toMatchObject({ code: "EXPORT_LIMIT_ITEMS" });
  });
});

// ============================================================================
// IPE-EXPORT-02 — one sale mode per Thai upload.
// The storefront sells a pack "1 - 50" AND the standalone chapters split out
// of later packs side by side. Their chapter numbers overlap, so they can
// only be uploaded as two separate files sets: แพ็ก exports the 50 pack
// chapters, รายบท exports the standalone ones. Everything below pins that
// split and proves the same-tab safety checks were not weakened by it.
// ============================================================================

describe("IPE-EXPORT-02 Thai tabs: pack 1-50 + standalone chapters 1, 2", () => {
  const PACK_1_50 = makeEpisode({
    id: 10,
    episodeNumber: "1 - 50",
    title: "แพ็กตอน 1 - 50 001",
    saleMode: "package",
    content: makePackContent(1, 50),
  });
  const CHAPTER_1 = makeEpisode({
    id: 11,
    episodeNumber: "1",
    title: "บทที่ 1",
    saleMode: "chapter",
    content: "บทที่ 1 ฉบับรายบท\n\nเนื้อหาบท 1",
  });
  const CHAPTER_2 = makeEpisode({
    id: 12,
    episodeNumber: "2",
    title: "บทที่ 2",
    saleMode: "chapter",
    content: "บทที่ 2 ฉบับรายบท\n\nเนื้อหาบท 2",
  });

  beforeEach(() => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([PACK_1_50, CHAPTER_1, CHAPTER_2] as any);
  });

  it("exports 50 chapters from the แพ็ก tab and 2 from the รายบท tab - never one mixed set", async () => {
    const packs = await buildThaiNovelZipExport({ novelId: 1, saleMode: "package" });
    expect(packs.itemCount).toBe(50);
    expect(packs.entries.map((entry) => entry.sourceEpisodeNumber)).toEqual(Array(50).fill("1 - 50"));
    expect(packs.entries.map((entry) => entry.sourceChapterNumber)).toEqual(
      Array.from({ length: 50 }, (_, index) => String(index + 1))
    );
    const packZip = new AdmZip(packs.content);
    expect(packZip.getEntryCount()).toBe(50);
    expect(packZip.getEntry("บทที่ 1 จ้าวกลยุทธ์โปเกมอน.txt")!.getData().toString("utf8"))
      .toBe("บทที่ 1 จ้าวกลยุทธ์โปเกมอน\n\nเนื้อหาบท 1");
    // The standalone chapters never ride along in the pack upload.
    expect(packs.entryFilenames.some((name) => name.includes("ฉบับรายบท"))).toBe(false);

    const chapters = await buildThaiNovelZipExport({ novelId: 1, saleMode: "chapter" });
    expect(chapters.itemCount).toBe(2);
    expect(packs.filename).toMatch(/-แพ็ก\.zip$/);
    expect(chapters.filename).toMatch(/-รายบท\.zip$/);
    expect(chapters.entryFilenames).toEqual(["บทที่ 1 ฉบับรายบท.txt", "บทที่ 2 ฉบับรายบท.txt"]);
    const chapterZip = new AdmZip(chapters.content);
    expect(chapterZip.getEntryCount()).toBe(2);
    expect(chapterZip.getEntry("บทที่ 1 ฉบับรายบท.txt")!.getData().toString("utf8"))
      .toBe("บทที่ 1 ฉบับรายบท\n\nเนื้อหาบท 1");
    // And none of the pack's 50 chapters ride along in the chapter upload.
    expect(chapters.entryFilenames.some((name) => name.includes("จ้าวกลยุทธ์โปเกมอน"))).toBe(false);
  });

  it("scopes the preview to the requested tab and echoes its sale mode", async () => {
    const packPreview = await buildThaiNovelExportPreview({ novelId: 1, saleMode: "package" });
    expect(packPreview.saleMode).toBe("package");
    expect(packPreview.sourceEpisodes.map((episode) => episode.episodeId)).toEqual([10]);
    expect(packPreview.entries).toHaveLength(50);
    expect(packPreview.validationError).toBeNull();

    const chapterPreview = await buildThaiNovelExportPreview({ novelId: 1, saleMode: "chapter" });
    expect(chapterPreview.saleMode).toBe("chapter");
    expect(chapterPreview.sourceEpisodes.map((episode) => episode.episodeId)).toEqual([11, 12]);
    expect(chapterPreview.entries.map((entry) => entry.filename)).toEqual([
      "บทที่ 1 ฉบับรายบท.txt",
      "บทที่ 2 ฉบับรายบท.txt",
    ]);
    expect(chapterPreview.validationError).toBeNull();
  });

  it("a legacy whole-novel call on a mixed novel fails clearly instead of mixing modes", async () => {
    const expected = {
      code: "EXPORT_MIXED_SALE_MODES",
      message: expect.stringContaining("saleMode"),
    };
    await expect(buildThaiNovelZipExport({ novelId: 1 })).rejects.toMatchObject(expected);
    await expect(buildThaiNovelExportPreview({ novelId: 1 })).rejects.toMatchObject(expected);
  });

  it("legacy single-mode calls keep working - the mode is inferred from what the request resolves to", async () => {
    // A whole novel that only has chapter-mode rows.
    mockedDb.getEpisodesByNovelId.mockResolvedValue([CHAPTER_1, CHAPTER_2] as any);
    expect((await buildThaiNovelZipExport({ novelId: 1 })).itemCount).toBe(2);
    expect((await buildThaiNovelExportPreview({ novelId: 1 })).saleMode).toBe("chapter");

    // A mixed novel, but the explicit subset is all one mode.
    mockedDb.getEpisodesByNovelId.mockResolvedValue([PACK_1_50, CHAPTER_1, CHAPTER_2] as any);
    expect((await buildThaiNovelZipExport({ novelId: 1, episodeIds: [11, 12] })).itemCount).toBe(2);
    expect((await buildThaiNovelZipExport({ novelId: 1, episodeIds: [10] })).itemCount).toBe(50);

    // An explicit subset spanning both modes is just as ambiguous as a whole request.
    await expect(buildThaiNovelZipExport({ novelId: 1, episodeIds: [10, 11] })).rejects.toMatchObject({
      code: "EXPORT_MIXED_SALE_MODES",
    });
  });

  it("rejects an explicit episode of the OTHER tab with EXPORT_SALE_MODE_MISMATCH", async () => {
    await expect(
      buildThaiNovelZipExport({ novelId: 1, saleMode: "package", episodeIds: [11] })
    ).rejects.toMatchObject({
      code: "EXPORT_SALE_MODE_MISMATCH",
      details: { saleMode: "package", episodeIds: "11" },
    });
    await expect(
      buildThaiNovelExportPreview({ novelId: 1, saleMode: "chapter", episodeIds: [12, 10] })
    ).rejects.toMatchObject({ code: "EXPORT_SALE_MODE_MISMATCH" });
  });

  it("never widens an explicitly empty subset into the whole tab", async () => {
    const empty = { novelId: 1, saleMode: "package", episodeIds: [] };
    await expect(buildThaiNovelZipExport(empty)).rejects.toMatchObject({ code: "EXPORT_EMPTY_SELECTION" });
    await expect(buildThaiNovelExportPreview(empty)).rejects.toMatchObject({ code: "EXPORT_EMPTY_SELECTION" });
  });

  it("keeps the recovery picker on the SAME tab a failed subset was about", async () => {
    const preview = await buildThaiNovelExportPreview({ novelId: 1, saleMode: "chapter", episodeIds: [999] });
    expect(preview.validationError?.code).toBe("EXPORT_UNKNOWN_EPISODE");
    expect(preview.saleMode).toBe("chapter");
    expect(preview.sourceEpisodes.map((episode) => episode.episodeId)).toEqual([11, 12]);

    // Legacy: classified by the requested rows that still resolve.
    const legacy = await buildThaiNovelExportPreview({ novelId: 1, episodeIds: [10, 999] });
    expect(legacy.validationError?.code).toBe("EXPORT_UNKNOWN_EPISODE");
    expect(legacy.sourceEpisodes.map((episode) => episode.episodeId)).toEqual([10]);
  });
});

describe("IPE-EXPORT-02 the sale-mode filter runs BEFORE every other check", () => {
  it("runs before the item limit: an over-limit pack never flags the รายบท tab", async () => {
    mockNovel(1, "เรื่องใหญ่");
    const chapter = (id: number, n: number) =>
      makeEpisode({ id, episodeNumber: String(n), saleMode: "chapter", content: `บทที่ ${n} ฉบับรายบท\n\nเนื้อหา` });
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, episodeNumber: "1 - 300", saleMode: "package", content: makePackContent(1, 300) }),
      makeEpisode({ id: 11, episodeNumber: "301 - 600", saleMode: "package", content: makePackContent(301, 600) }),
      chapter(12, 1),
      chapter(13, 2),
    ] as any);

    const packPreview = await buildThaiNovelExportPreview({ novelId: 1, saleMode: "package" });
    expect(packPreview.overLimit).toEqual({ itemCount: 600, maxItems: 500 });
    await expect(buildThaiNovelZipExport({ novelId: 1, saleMode: "package" })).rejects.toMatchObject({
      code: "EXPORT_LIMIT_ITEMS",
    });

    const chapterPreview = await buildThaiNovelExportPreview({ novelId: 1, saleMode: "chapter" });
    expect(chapterPreview.overLimit).toBeNull();
    expect(chapterPreview.validationError).toBeNull();
    expect(chapterPreview.entries).toHaveLength(2);
    expect((await buildThaiNovelZipExport({ novelId: 1, saleMode: "chapter" })).itemCount).toBe(2);
  });

  it("runs before the missing-content policy: a contentless pack is not reported on the รายบท tab", async () => {
    mockNovel(1);
    const chapter = (id: number, n: number) =>
      makeEpisode({ id, episodeNumber: String(n), saleMode: "chapter", content: `บทที่ ${n} ฉบับรายบท\n\nเนื้อหา` });
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, episodeNumber: "1 - 50", saleMode: "package", content: null, fileUrl: "https://x.test/legacy.pdf" }),
      chapter(11, 1),
      chapter(12, 2),
    ] as any);

    const chapterPreview = await buildThaiNovelExportPreview({ novelId: 1, saleMode: "chapter" });
    expect(chapterPreview.entries).toHaveLength(2);
    expect(chapterPreview.skippedItems).toEqual([]);
    expect((await buildThaiNovelZipExport({ novelId: 1, saleMode: "chapter" })).skippedItems).toEqual([]);

    // The pack's own tab still fails closed on it.
    await expect(buildThaiNovelExportPreview({ novelId: 1, saleMode: "package" })).rejects.toMatchObject({
      code: "EXPORT_EMPTY_SELECTION",
    });
  });
});

describe("IPE-EXPORT-02 collisions stay scoped to the SAME tab - neighbors included", () => {
  it("an unselected neighbor of the same tab still fences its range; the other tab's rows never do", async () => {
    mockNovel(1);
    const overrun = makeEpisode({ id: 10, episodeNumber: "141 - 190", saleMode: "package", content: makePackContent(141, 192).replace("141 - 192", "141 - 190") });
    const neighbor = makeEpisode({ id: 11, episodeNumber: "191 - 240", saleMode: "package", content: makePackContent(191, 240) });
    const chapter = (id: number, n: number) =>
      makeEpisode({ id, episodeNumber: String(n), saleMode: "chapter", content: `บทที่ ${n} ฉบับรายบท\n\nเนื้อหา` });

    // Selecting only the overrun pack does not dodge its same-tab neighbor.
    mockedDb.getEpisodesByNovelId.mockResolvedValue([overrun, neighbor, chapter(12, 191), chapter(13, 192)] as any);
    await expect(
      buildThaiNovelZipExport({ novelId: 1, saleMode: "package", episodeIds: [10] })
    ).rejects.toMatchObject({ code: "EXPORT_INVALID_EPISODE_IDENTITY" });

    // Standalone chapters 191 / 192 belong to the OTHER tab: they overlap the
    // pack's chapter numbers without ever colliding with it.
    mockedDb.getEpisodesByNovelId.mockResolvedValue([overrun, chapter(12, 191), chapter(13, 192)] as any);
    expect((await buildThaiNovelZipExport({ novelId: 1, saleMode: "package" })).itemCount).toBe(52);
    expect((await buildThaiNovelZipExport({ novelId: 1, saleMode: "chapter" })).itemCount).toBe(2);
  });

  it("a declared range WITHOUT content still fences its territory on its own tab", async () => {
    mockNovel(1);
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({
        id: 10,
        episodeNumber: "141-190",
        saleMode: "package",
        content: "บทที่ 141 เริ่มต้น\nเนื้อหา\nบทที่ 191 ล้นช่วง\nเนื้อหาล้น",
      }),
      makeEpisode({ id: 11, episodeNumber: "191", saleMode: "package", content: null }),
    ] as any);

    await expect(
      buildThaiNovelZipExport({ novelId: 1, saleMode: "package", episodeIds: [10] })
    ).rejects.toMatchObject({ code: "EXPORT_INVALID_EPISODE_IDENTITY" });
  });
});

describe("IPE-EXPORT-02 same-tab defects still fail closed", () => {
  beforeEach(() => {
    mockNovel(1);
  });

  it("two packs of the แพ็ก tab that overlap each other", async () => {
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, episodeNumber: "1 - 50", saleMode: "package", content: makePackContent(1, 50) }),
      makeEpisode({ id: 11, episodeNumber: "40 - 80", saleMode: "package", content: makePackContent(40, 80) }),
    ] as any);

    await expect(buildThaiNovelZipExport({ novelId: 1, saleMode: "package" })).rejects.toMatchObject({
      code: "EXPORT_INVALID_EPISODE_IDENTITY",
    });
    // Selecting just one of them does not dodge the other.
    await expect(
      buildThaiNovelZipExport({ novelId: 1, saleMode: "package", episodeIds: [11] })
    ).rejects.toMatchObject({ code: "EXPORT_INVALID_EPISODE_IDENTITY" });
  });

  it("chapter \"1\" vs \"001\" on the รายบท tab - whole tab and explicit subset alike", async () => {
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 20, episodeNumber: "1", saleMode: "chapter", content: "บทที่ 1 ฉบับแรก\n\nเนื้อหา" }),
      makeEpisode({ id: 21, episodeNumber: "001", saleMode: "chapter", content: "บทที่ 001 ฉบับซ้ำ\n\nเนื้อหา" }),
    ] as any);

    await expect(buildThaiNovelZipExport({ novelId: 1, saleMode: "chapter" })).rejects.toMatchObject({
      code: "EXPORT_INVALID_EPISODE_IDENTITY",
    });
    await expect(
      buildThaiNovelZipExport({ novelId: 1, saleMode: "chapter", episodeIds: [21] })
    ).rejects.toMatchObject({ code: "EXPORT_INVALID_EPISODE_IDENTITY" });
  });

  it("a malformed pack - on its own tab, whole or selected", async () => {
    const malformed = makeEpisode({
      id: 10,
      episodeNumber: "141 - 143",
      saleMode: "package",
      content: "แพ็กตอน 141 - 143 001\n\nบทที่ 141 A\n\nหนึ่ง\n\nบทที่ 143 C\n\nสาม",
    });
    mockedDb.getEpisodesByNovelId.mockResolvedValue([malformed] as any);

    await expect(buildThaiNovelZipExport({ novelId: 1, saleMode: "package" })).rejects.toMatchObject({
      code: "EXPORT_INVALID_EPISODE_IDENTITY",
    });
    await expect(
      buildThaiNovelZipExport({ novelId: 1, saleMode: "package", episodeIds: [10] })
    ).rejects.toMatchObject({ code: "EXPORT_INVALID_EPISODE_IDENTITY" });
  });

  it("an unrelated malformed pack that is NOT selected still lets a valid same-tab subset export", async () => {
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      // 49 headings for a declared 50 - malformed, but unselected.
      makeEpisode({ id: 10, episodeNumber: "1 - 50", saleMode: "package", content: makePackContent(1, 49) }),
      makeEpisode({ id: 11, episodeNumber: "51 - 100", saleMode: "package", content: makePackContent(51, 100) }),
    ] as any);

    expect((await buildThaiNovelZipExport({ novelId: 1, saleMode: "package", episodeIds: [11] })).itemCount).toBe(50);
  });

  it("keeps the ZIP's internal duplicate safety: distinct chapters with colliding names both survive", async () => {
    mockedDb.getEpisodesByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, episodeNumber: "5", saleMode: "chapter", title: "ชื่อซ้ำ?", content: "เนื้อหาบทที่ห้า" }),
      makeEpisode({ id: 11, episodeNumber: "6", saleMode: "chapter", title: "ชื่อซ้ำ:", content: "เนื้อหาบทที่หก" }),
    ] as any);

    const result = await buildThaiNovelZipExport({ novelId: 1, saleMode: "chapter" });
    expect([...result.entryFilenames].sort()).toEqual(["ชื่อซ้ำ (c006).txt", "ชื่อซ้ำ.txt"].sort());
    expect(new Set(result.entryFilenames.map((name) => name.toLowerCase())).size).toBe(2);

    const reopened = new AdmZip(result.content);
    expect(reopened.getEntry("ชื่อซ้ำ.txt")!.getData().toString("utf8")).toContain("เนื้อหาบทที่ห้า");
    expect(reopened.getEntry("ชื่อซ้ำ (c006).txt")!.getData().toString("utf8")).toContain("เนื้อหาบทที่หก");
  });
});

describe("IPE-EXPORT-02 published catalog for the Thai tabs", () => {
  it("classifies every published episode with resolveSaleMode - legacy fallback included - and reads no content", async () => {
    mockNovel(1, "นิยายผสม");
    mockedDb.getEpisodeMetadataByNovelId.mockResolvedValue([
      makeEpisode({ id: 10, episodeNumber: "1 - 50", saleMode: "package", title: "แพ็ก 1-50" }),
      // Legacy rows written before the saleMode column: the reader's own fallback decides.
      makeEpisode({ id: 11, episodeNumber: "12", saleMode: null, fileUrl: "https://x.test/ep12.pdf", title: "ไฟล์เก่า" }),
      makeEpisode({ id: 12, episodeNumber: "051 - 100", saleMode: null, title: "ช่วงเก่า" }),
      makeEpisode({ id: 13, episodeNumber: "13", saleMode: null, title: "บทเดี่ยวเก่า" }),
      makeEpisode({ id: 14, episodeNumber: "14", saleMode: "chapter", title: "บทใหม่" }),
      makeEpisode({ id: 15, episodeNumber: "15", saleMode: "chapter", isPublished: false, title: "ฉบับร่าง" }),
    ] as any);

    const catalog = await buildThaiNovelExportCatalog(1);
    expect(catalog).toEqual({
      novelId: 1,
      novelTitle: "นิยายผสม",
      sourceEpisodes: [
        { episodeId: 10, episodeNumber: "1 - 50", title: "แพ็ก 1-50", saleMode: "package" },
        { episodeId: 11, episodeNumber: "12", title: "ไฟล์เก่า", saleMode: "package" },
        { episodeId: 12, episodeNumber: "051 - 100", title: "ช่วงเก่า", saleMode: "package" },
        { episodeId: 13, episodeNumber: "13", title: "บทเดี่ยวเก่า", saleMode: "chapter" },
        { episodeId: 14, episodeNumber: "14", title: "บทใหม่", saleMode: "chapter" },
      ],
    });
    // The catalog is metadata only: the novel-wide content loader is never touched.
    expect(mockedDb.getEpisodesByNovelId).not.toHaveBeenCalled();
    expect(mockedDb.getEpisodeMetadataByNovelId).toHaveBeenCalledWith(1);
  });

  it("rejects a nonexistent novel", async () => {
    mockedDb.getNovelById.mockResolvedValue(undefined as any);
    await expect(buildThaiNovelExportCatalog(42)).rejects.toMatchObject({ code: "EXPORT_NOVEL_NOT_FOUND" });
  });
});

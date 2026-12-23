import { beforeEach, describe, expect, it, vi } from "vitest";

// IPE-PACK-MERGE-01 - Workspace Export keeps an archived (merged) package out
// of validation and download. The DB layer is mocked entirely, as in
// novelExport.service.test.ts; what changes between the two halves is only
// the source package's isPublished flag - which is what a merge wrote up to
// IPE-PACK-MERGE-01, and what a soft merge that was never converted still
// leaves behind. Since IPE-PACK-MERGE-03 a new merge removes the row
// altogether, so there is nothing left for an export to pick up either way.

vi.mock("../db", () => ({
  getNovelById: vi.fn(),
  getEpisodesByNovelId: vi.fn(),
  getEpisodeMetadataByNovelId: vi.fn(),
  getDb: vi.fn(async () => undefined),
}));

import * as db from "../db";
import {
  buildNovelExportPreview,
  buildNovelTxtExport,
  buildThaiNovelExportCatalog,
  buildThaiNovelExportPreview,
  buildThaiNovelZipExport,
} from "./novelExport.service";

const mockedDb = vi.mocked(db, true);

const NOVEL_ID = 7;
const SOURCE = 10; // OLD "9451 - 9500"
const TARGET = 20; // NEW "451 - 500"
/** One upload file per logical chapter of the surviving package. */
const CHAPTER_FILES = 50;

/** The fifty chapters both packages hold - the case this feature exists for. */
const CONTENT = Array.from({ length: 50 }, (_, i) => `บทที่ ${451 + i} การทดสอบ\nเนื้อหาสำหรับการทดสอบ ${451 + i}`).join("\n\n");

type Row = {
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

function packageRows(sourcePublished: boolean): Row[] {
  const row = (id: number, episodeNumber: string, price: string, isPublished: boolean): Row => ({
    id,
    novelId: NOVEL_ID,
    episodeNumber,
    title: `แพ็ก ${episodeNumber}`,
    content: CONTENT,
    price,
    isFree: false,
    isPublished,
    contentFormat: "plain_text",
    sortOrder: null,
    saleMode: "package",
    fileUrl: null,
  });
  return [row(SOURCE, "9451 - 9500", "9999.00", sourcePublished), row(TARGET, "451 - 500", "30.00", true)];
}

function mockNovel(sourcePublished: boolean) {
  mockedDb.getNovelById.mockResolvedValue({ id: NOVEL_ID, title: "นิยายทดสอบ" } as any);
  mockedDb.getEpisodesByNovelId.mockResolvedValue(packageRows(sourcePublished) as any);
  mockedDb.getEpisodeMetadataByNovelId.mockResolvedValue(packageRows(sourcePublished) as any);
}

const packages = { novelId: NOVEL_ID, saleMode: "package" as const };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("before the merge - the renamed duplicate breaks the Thai-Novel upload", () => {
  beforeEach(() => {
    mockNovel(true);
  });

  it("the whole tab fails validation on the real headings both packages share", async () => {
    const preview = await buildThaiNovelExportPreview(packages);
    expect(preview.validationError?.code).toBe("EXPORT_INVALID_EPISODE_IDENTITY");
    expect(preview.validationError?.message).toContain("451");
  });

  it("even a subset that names only the correct package collides with its published duplicate", async () => {
    const selected = { ...packages, episodeIds: [TARGET] };
    expect((await buildThaiNovelExportPreview(selected)).validationError?.message).toContain("451");
    await expect(buildThaiNovelZipExport(selected)).rejects.toMatchObject({ code: "EXPORT_INVALID_EPISODE_IDENTITY" });
  });
});

describe("after the merge - the archived source is out of validation and download", () => {
  beforeEach(() => {
    mockNovel(false);
  });

  it("the whole tab validates and downloads, holding exactly the surviving package", async () => {
    const preview = await buildThaiNovelExportPreview(packages);
    expect(preview.validationError).toBeNull();
    expect(preview.sourceEpisodes.map((episode) => episode.episodeId)).toEqual([TARGET]);

    // The Thai-Novel upload writes one TXT per logical chapter: fifty, all
    // from the surviving package, none from the archived one.
    const zip = await buildThaiNovelZipExport(packages);
    expect(zip.itemCount).toBe(CHAPTER_FILES);
    expect(zip.entryFilenames).toHaveLength(CHAPTER_FILES);
    expect(zip.entryFilenames.some((name) => /94\d\d/.test(name))).toBe(false);
  });

  it("the subset that collided before now exports", async () => {
    const selected = { ...packages, episodeIds: [TARGET] };
    expect((await buildThaiNovelExportPreview(selected)).validationError).toBeNull();
    expect((await buildThaiNovelZipExport(selected)).itemCount).toBe(CHAPTER_FILES);
  });

  it("the archived package cannot be exported on its own, by any path", async () => {
    const selected = { ...packages, episodeIds: [SOURCE] };
    const preview = await buildThaiNovelExportPreview(selected);
    expect(preview.validationError).toMatchObject({ code: "EXPORT_EPISODE_MISSING_CONTENT" });
    // The picker stays usable so the stale id can be dropped.
    expect(preview.sourceEpisodes.map((episode) => episode.episodeId)).toEqual([TARGET]);
    await expect(buildThaiNovelZipExport(selected)).rejects.toMatchObject({ code: "EXPORT_EPISODE_MISSING_CONTENT" });
    await expect(buildNovelTxtExport(NOVEL_ID, SOURCE)).rejects.toMatchObject({ code: "EXPORT_EPISODE_MISSING_CONTENT" });
  });

  it("the full-fidelity Backup / Re-import export skips it as an unpublished row", async () => {
    const preview = await buildNovelExportPreview({ novelId: NOVEL_ID });
    expect(preview.exportItemCount).toBe(1);
    expect(preview.filenames).toEqual(["451-500.txt"]);
  });

  it("the export catalog offers only the surviving package on the แพ็ก tab", async () => {
    const catalog = await buildThaiNovelExportCatalog(NOVEL_ID);
    expect(JSON.stringify(catalog)).not.toContain(String(SOURCE));
    expect(JSON.stringify(catalog)).toContain(String(TARGET));
  });
});

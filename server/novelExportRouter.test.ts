// IPE-059-A - Router-level authorization tests for admin.novelExport.*.
// The service layer is mocked; these tests pin the authorization boundary
// (anonymous / non-admin / admin) and the DB-free wiring contract, the same
// split as server/admin.users.test.ts.

import { afterEach, describe, expect, it, vi } from "vitest";
import * as novelExportService from "./services/novelExport.service";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";

vi.mock("./authz/catalogAccess", async () => {
  const actual = await vi.importActual<typeof import("./authz/catalogAccess")>("./authz/catalogAccess");
  return {
    ...actual,
    assertCatalogNovelVisible: vi.fn(async () => undefined),
  };
});

vi.mock("./db", async () => {
  const actual = await vi.importActual<typeof import("./db")>("./db");
  return { ...actual };
});

vi.mock("./services/novelExport.service", async () => {
  const actual = await vi.importActual<typeof novelExportService>("./services/novelExport.service");
  return { ...actual };
});

type AuthenticatedUser = NonNullable<TrpcContext["user"]>;

function contextFor(user: AuthenticatedUser | null): TrpcContext {
  return {
    user,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => {} } as TrpcContext["res"],
  };
}

function fakeUser(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    id: 1,
    openId: "user-1",
    email: "user@example.com",
    name: "Somchai",
    loginMethod: "manus",
    role: "user",
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
    ...overrides,
  };
}

const PREVIEW_INPUT = { novelId: 1 };

afterEach(() => vi.restoreAllMocks());

describe("admin.novelExport - authorization", () => {
  // Reader Session R2/R3 chain: adminProcedure rides authenticatedProcedure
  // (requireUser → session gate → admin gate), so an ANONYMOUS caller hits
  // requireUser first (UNAUTHORIZED) — the admin gate's FORBIDDEN applies to
  // authenticated non-admins (next test).
  it("anonymous caller -> UNAUTHORIZED, the export service is never invoked", async () => {
    const previewSpy = vi.spyOn(novelExportService, "buildNovelExportPreview");
    const caller = appRouter.createCaller(contextFor(null));
    await expect(caller.admin.novelExport.preview(PREVIEW_INPUT)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(previewSpy).not.toHaveBeenCalled();
  });

  it("non-admin caller -> FORBIDDEN, the export service is never invoked", async () => {
    const previewSpy = vi.spyOn(novelExportService, "buildNovelExportPreview");
    const caller = appRouter.createCaller(contextFor(fakeUser({ role: "user" })));
    await expect(caller.admin.novelExport.preview(PREVIEW_INPUT)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(previewSpy).not.toHaveBeenCalled();
  });

  it("non-admin caller cannot download TXT or ZIP either", async () => {
    const txtSpy = vi.spyOn(novelExportService, "buildNovelTxtExport");
    const zipSpy = vi.spyOn(novelExportService, "buildNovelZipExport");
    const caller = appRouter.createCaller(contextFor(fakeUser({ role: "user" })));
    await expect(caller.admin.novelExport.downloadTxt({ novelId: 1, episodeId: 10 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(caller.admin.novelExport.downloadZip(PREVIEW_INPUT)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(txtSpy).not.toHaveBeenCalled();
    expect(zipSpy).not.toHaveBeenCalled();
  });

  it("admin caller reaches the export service with the validated input", async () => {
    const previewSpy = vi
      .spyOn(novelExportService, "buildNovelExportPreview")
      .mockResolvedValue({
        novelId: 1,
        novelTitle: "เรื่องทดสอบ",
        mode: "whole_novel",
        publishedEpisodeCount: 1,
        exportItemCount: 1,
        skippedItems: [],
        estimatedPlaintextBytes: 10,
        filenames: ["001.txt"],
        limits: { maxItems: 500, maxPerItemBytes: 8 * 1024 * 1024, maxTotalBytes: 40 * 1024 * 1024 },
      });
    const caller = appRouter.createCaller(contextFor(fakeUser({ role: "admin" })));
    const result = await caller.admin.novelExport.preview(PREVIEW_INPUT);
    expect(result.exportItemCount).toBe(1);
    expect(previewSpy).toHaveBeenCalledWith(PREVIEW_INPUT);
  });

  it("admin ZIP download returns the base64 transport contract", async () => {
    vi.spyOn(novelExportService, "buildNovelZipExport").mockResolvedValue({
      filename: "เรื่องทดสอบ.zip",
      mimeType: "application/zip",
      content: Buffer.from("fake-zip"),
      manifestCsv: "episodeNumber",
      entryFilenames: ["manifest.csv"],
      itemCount: 1,
      totalPlaintextBytes: 7,
      novelTitle: "เรื่องทดสอบ",
      skippedItems: [],
    } as any);
    const caller = appRouter.createCaller(contextFor(fakeUser({ role: "admin" })));
    const result = await caller.admin.novelExport.downloadZip(PREVIEW_INPUT);
    expect(result.mimeType).toBe("application/zip");
    expect(result.contentBase64).toBe(Buffer.from("fake-zip").toString("base64"));
    expect(result.byteCount).toBe(8);
  });

  it("rejects invalid selection input before reaching the service", async () => {
    const previewSpy = vi.spyOn(novelExportService, "buildNovelExportPreview");
    const caller = appRouter.createCaller(contextFor(fakeUser({ role: "admin" })));
    await expect(caller.admin.novelExport.preview({ novelId: 0 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.admin.novelExport.preview({ novelId: 1, episodeIds: [0] })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(previewSpy).not.toHaveBeenCalled();
  });
});

describe("admin.novelExport.thaiNovel* - authorization (IPE-059-B)", () => {
  // R2/R3 chain (see above): anonymous → UNAUTHORIZED at requireUser first.
  it("anonymous caller -> UNAUTHORIZED, the Thai-Novel service is never invoked", async () => {
    const previewSpy = vi.spyOn(novelExportService, "buildThaiNovelExportPreview");
    const zipSpy = vi.spyOn(novelExportService, "buildThaiNovelZipExport");
    const caller = appRouter.createCaller(contextFor(null));
    await expect(caller.admin.novelExport.thaiNovelPreview(PREVIEW_INPUT)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller.admin.novelExport.thaiNovelDownloadZip(PREVIEW_INPUT)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(previewSpy).not.toHaveBeenCalled();
    expect(zipSpy).not.toHaveBeenCalled();
  });

  it("non-admin caller -> FORBIDDEN, the Thai-Novel service is never invoked", async () => {
    const previewSpy = vi.spyOn(novelExportService, "buildThaiNovelExportPreview");
    const caller = appRouter.createCaller(contextFor(fakeUser({ role: "user" })));
    await expect(caller.admin.novelExport.thaiNovelPreview(PREVIEW_INPUT)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.novelExport.thaiNovelDownloadZip(PREVIEW_INPUT)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(previewSpy).not.toHaveBeenCalled();
  });

  it("admin caller reaches the Thai-Novel preview with validated options", async () => {
    const previewSpy = vi.spyOn(novelExportService, "buildThaiNovelExportPreview").mockResolvedValue({
      novelId: 1,
      novelTitle: "เรื่องทดสอบ",
      mode: "whole_novel",
      sourceEpisodes: [{ episodeId: 10, episodeNumber: "1", title: "ตอนที่ 1" }],
      entries: [{ episodeId: 10, sourceEpisodeNumber: "1", generatedNumber: "001", filename: "001.txt", title: "ตอนที่ 1", byteLength: 10 }],
      skippedItems: [],
      limits: { maxItems: 500, maxPerItemBytes: 8 * 1024 * 1024, maxTotalBytes: 40 * 1024 * 1024 },
    });
    const caller = appRouter.createCaller(contextFor(fakeUser({ role: "admin" })));
    const result = await caller.admin.novelExport.thaiNovelPreview({
      novelId: 1,
      startEpisodeNumber: 101,
      titlePrefix: "ตอนที่",
      appendFilenameToTitle: true,
    });
    expect(result.entries[0].filename).toBe("001.txt");
    expect(previewSpy).toHaveBeenCalledWith(
      { novelId: 1, startEpisodeNumber: 101, titlePrefix: "ตอนที่", appendFilenameToTitle: true },
      { novelId: 1, startEpisodeNumber: 101, titlePrefix: "ตอนที่", appendFilenameToTitle: true }
    );
  });

  it("admin Thai-Novel ZIP download returns the base64 transport contract", async () => {
    vi.spyOn(novelExportService, "buildThaiNovelZipExport").mockResolvedValue({
      filename: "เรื่องทดสอบ-thainovel.zip",
      mimeType: "application/zip",
      content: Buffer.from("fake-thai-zip"),
      entries: [],
      entryFilenames: ["001.txt"],
      itemCount: 1,
      totalPlaintextBytes: 13,
      novelTitle: "เรื่องทดสอบ",
      skippedItems: [],
    } as any);
    const caller = appRouter.createCaller(contextFor(fakeUser({ role: "admin" })));
    const result = await caller.admin.novelExport.thaiNovelDownloadZip(PREVIEW_INPUT);
    expect(result.mimeType).toBe("application/zip");
    expect(result.contentBase64).toBe(Buffer.from("fake-thai-zip").toString("base64"));
    expect(result.byteCount).toBe(13);
    expect(result.entryFilenames).toEqual(["001.txt"]);
  });

  it("rejects invalid Thai-Novel option input before reaching the service", async () => {
    const previewSpy = vi.spyOn(novelExportService, "buildThaiNovelExportPreview");
    const caller = appRouter.createCaller(contextFor(fakeUser({ role: "admin" })));
    await expect(
      caller.admin.novelExport.thaiNovelPreview({ novelId: 1, startEpisodeNumber: 0 })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.admin.novelExport.thaiNovelDownloadZip({ novelId: 1, titlePrefix: "x".repeat(301) })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(previewSpy).not.toHaveBeenCalled();
  });
});

// IPE-EXPORT-02: a Thai-Novel upload exports ONE sale tab. The requested type
// is validated at the router edge, the catalog sits behind the same admin
// gate as every other export procedure, and the Thai-only field never
// reaches the full-fidelity Backup procedures.
describe("admin.novelExport - IPE-EXPORT-02 sale tabs", () => {
  const adminCaller = () => appRouter.createCaller(contextFor(fakeUser({ role: "admin" })));

  it("rejects an unknown or mis-cased sale type before reaching the service", async () => {
    const previewSpy = vi.spyOn(novelExportService, "buildThaiNovelExportPreview");
    const zipSpy = vi.spyOn(novelExportService, "buildThaiNovelZipExport");
    const caller = adminCaller();

    await expect(
      caller.admin.novelExport.thaiNovelPreview({ novelId: 1, saleMode: "all" as never })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.admin.novelExport.thaiNovelDownloadZip({ novelId: 1, saleMode: "PACKAGE" as never })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(previewSpy).not.toHaveBeenCalled();
    expect(zipSpy).not.toHaveBeenCalled();
  });

  it("passes the validated sale tab through to the Thai preview and download", async () => {
    const previewSpy = vi.spyOn(novelExportService, "buildThaiNovelExportPreview").mockResolvedValue({
      novelId: 1,
      novelTitle: "เรื่องทดสอบ",
      mode: "explicit_subset",
      saleMode: "chapter",
      sourceEpisodes: [{ episodeId: 11, episodeNumber: "1", title: "บทที่ 1" }],
      entries: [],
      skippedItems: [],
      overLimit: null,
      validationError: null,
      limits: { maxItems: 500, maxPerItemBytes: 8 * 1024 * 1024, maxTotalBytes: 40 * 1024 * 1024 },
    });
    const zipSpy = vi.spyOn(novelExportService, "buildThaiNovelZipExport").mockResolvedValue({
      filename: "เรื่องทดสอบ-thainovel.zip",
      mimeType: "application/zip",
      content: Buffer.from("fake-thai-zip"),
      entries: [],
      entryFilenames: ["001.txt"],
      itemCount: 1,
      totalPlaintextBytes: 13,
      novelTitle: "เรื่องทดสอบ",
      skippedItems: [],
    });
    const caller = adminCaller();
    const request = { novelId: 1, saleMode: "chapter" as const, episodeIds: [11] };

    const preview = await caller.admin.novelExport.thaiNovelPreview(request);
    expect(preview.saleMode).toBe("chapter");
    expect(previewSpy).toHaveBeenCalledWith(request, request);

    await caller.admin.novelExport.thaiNovelDownloadZip(request);
    expect(zipSpy).toHaveBeenCalledWith(request, request);
  });

  it("surfaces an ambiguous mixed request as a clear BAD_REQUEST", async () => {
    vi.spyOn(novelExportService, "buildThaiNovelExportPreview").mockRejectedValue(
      new novelExportService.NovelExportError("EXPORT_MIXED_SALE_MODES", "ส่งออก Thai-Novel ได้ทีละหมวดเท่านั้น")
    );
    vi.spyOn(novelExportService, "buildThaiNovelZipExport").mockRejectedValue(
      new novelExportService.NovelExportError("EXPORT_SALE_MODE_MISMATCH", "ส่งออก Thai-Novel ได้ทีละหมวดเท่านั้น")
    );
    const caller = adminCaller();

    await expect(caller.admin.novelExport.thaiNovelPreview({ novelId: 1 })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("ทีละหมวด"),
    });
    await expect(
      caller.admin.novelExport.thaiNovelDownloadZip({ novelId: 1, saleMode: "package", episodeIds: [11] })
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("ทีละหมวด"),
    });
  });

  it("never forwards the Thai-only saleMode to the full-fidelity Backup procedures", async () => {
    const zipSpy = vi.spyOn(novelExportService, "buildNovelZipExport").mockResolvedValue({
      filename: "เรื่องทดสอบ.zip",
      mimeType: "application/zip",
      content: Buffer.from("fake-zip"),
      manifestCsv: "episodeNumber",
      entryFilenames: ["manifest.csv"],
      itemCount: 1,
      totalPlaintextBytes: 7,
      novelTitle: "เรื่องทดสอบ",
      skippedItems: [],
    } as any);
    const previewSpy = vi.spyOn(novelExportService, "buildNovelExportPreview").mockResolvedValue({
      novelId: 1,
      novelTitle: "เรื่องทดสอบ",
      mode: "whole_novel",
      publishedEpisodeCount: 1,
      exportItemCount: 1,
      skippedItems: [],
      estimatedPlaintextBytes: 10,
      filenames: ["001.txt"],
      limits: { maxItems: 500, maxPerItemBytes: 8 * 1024 * 1024, maxTotalBytes: 40 * 1024 * 1024 },
    });

    await adminCaller().admin.novelExport.downloadZip({ novelId: 1, saleMode: "package" as never });
    expect(zipSpy).toHaveBeenCalledWith({ novelId: 1 });

    await adminCaller().admin.novelExport.preview({ novelId: 1, saleMode: "chapter" as never });
    expect(previewSpy).toHaveBeenCalledWith({ novelId: 1 });
  });

  it("anonymous -> UNAUTHORIZED and non-admin -> FORBIDDEN: the catalog service is never invoked", async () => {
    const catalogSpy = vi.spyOn(novelExportService, "buildThaiNovelExportCatalog");
    await expect(appRouter.createCaller(contextFor(null)).admin.novelExport.thaiNovelCatalog({ novelId: 1 })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(
      appRouter.createCaller(contextFor(fakeUser({ role: "user" }))).admin.novelExport.thaiNovelCatalog({ novelId: 1 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(catalogSpy).not.toHaveBeenCalled();
  });

  it("admin reaches the catalog service with the validated novel id and gets the resolved sale modes back", async () => {
    const catalogSpy = vi.spyOn(novelExportService, "buildThaiNovelExportCatalog").mockResolvedValue({
      novelId: 1,
      novelTitle: "เรื่องทดสอบ",
      sourceEpisodes: [
        { episodeId: 10, episodeNumber: "1 - 50", title: "แพ็ก 1-50", saleMode: "package" },
        { episodeId: 11, episodeNumber: "1", title: "บทที่ 1", saleMode: "chapter" },
      ],
    });
    const result = await adminCaller().admin.novelExport.thaiNovelCatalog({ novelId: 1 });
    expect(result.sourceEpisodes.map((episode) => episode.saleMode)).toEqual(["package", "chapter"]);
    expect(catalogSpy).toHaveBeenCalledWith(1);
  });

  it("rejects an invalid catalog novel id before reaching the service", async () => {
    const catalogSpy = vi.spyOn(novelExportService, "buildThaiNovelExportCatalog");
    await expect(adminCaller().admin.novelExport.thaiNovelCatalog({ novelId: 0 })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(catalogSpy).not.toHaveBeenCalled();
  });

  it("keeps the catalog behind the novel visibility guard", async () => {
    const catalogAccess = await import("./authz/catalogAccess");
    const guard = vi.mocked(catalogAccess.assertCatalogNovelVisible);
    guard.mockRejectedValueOnce(new catalogAccess.CatalogAccessError("NOT_FOUND", "Novel not found"));
    const catalogSpy = vi.spyOn(novelExportService, "buildThaiNovelExportCatalog");

    await expect(adminCaller().admin.novelExport.thaiNovelCatalog({ novelId: 7 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(guard).toHaveBeenCalledWith(1, 7);
    expect(catalogSpy).not.toHaveBeenCalled();
  });
});

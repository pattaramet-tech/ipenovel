/**
 * Novel Export Router (IPE-059-A) - admin-only TXT/ZIP export of canonical
 * published content. UI integration is IPE-059-B; this router is backend-only.
 *
 * Transport decision (documented per IPE-059-A §21): ZIP/TXT travel as
 * base64 inside tRPC, exactly like the existing `admin.importPackageZip`
 * flow. MAX_EXPORT_ZIP_BYTES (24MB) keeps base64 output (~32MB) under the
 * 50MB Express JSON body limit, and export sizes are fail-closed bounded.
 */

import { authorContentProcedure, router } from "../_core/trpc";
import { assertCatalogNovelVisible, rethrowCatalogAccess } from "../authz/catalogAccess";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  MAX_EXPORT_PER_ITEM_BYTES,
  MAX_EXPORT_ITEMS,
  MAX_EXPORT_TOTAL_BYTES,
  NovelExportError,
  buildNovelExportPreview,
  buildNovelTxtExport,
  buildNovelZipExport,
  buildThaiNovelExportCatalog,
  buildThaiNovelExportPreview,
  buildThaiNovelZipExport,
} from "../services/novelExport.service";

function toTrpcError(error: unknown): TRPCError {
  if (error instanceof TRPCError) return error;
  if (error instanceof NovelExportError) {
    if (error.code === "EXPORT_NOVEL_NOT_FOUND" || error.code === "EXPORT_UNKNOWN_EPISODE") {
      return new TRPCError({ code: "NOT_FOUND", message: error.message });
    }
    if (
      error.code === "EXPORT_LIMIT_ITEMS" ||
      error.code === "EXPORT_LIMIT_ENTRY_BYTES" ||
      error.code === "EXPORT_LIMIT_TOTAL_BYTES" ||
      error.code === "EXPORT_LIMIT_ZIP_BYTES"
    ) {
      return new TRPCError({ code: "BAD_REQUEST", message: error.message });
    }
    return new TRPCError({ code: "BAD_REQUEST", message: error.message });
  }
  throw error;
}

const exportSelectionInput = z.object({
  novelId: z.number().int().positive(),
  episodeIds: z.array(z.number().int().positive()).optional(),
});

/** IPE-059-B Thai-Novel upload options (see thaiNovelExport.domain). */
const thaiNovelOptionsInput = z.object({
  startEpisodeNumber: z.number().int().min(1).max(1_000_000).optional(),
  titlePrefix: z.string().max(300).optional(),
  appendFilenameToTitle: z.boolean().optional(),
});

/**
 * IPE-EXPORT-02: the ONE sale tab a Thai-Novel upload exports. A Thai
 * upload never mixes packs and standalone chapters, so the type is
 * validated here - an unknown value is rejected before any service call -
 * and the service then proves every explicit episodeId belongs to it.
 * Optional only for legacy single-mode calls, where the service infers the
 * mode and fails closed on an ambiguous mixed request.
 */
const thaiSaleModeInput = z.enum(["package", "chapter"]);

const thaiNovelExportInput = exportSelectionInput
  .merge(thaiNovelOptionsInput)
  .extend({ saleMode: thaiSaleModeInput.optional() });

const thaiNovelCatalogInput = z.object({
  novelId: z.number().int().positive(),
});

async function guardExportNovel(actorUserId: number, novelId: number) {
  try {
    await assertCatalogNovelVisible(actorUserId, novelId);
  } catch (error) {
    rethrowCatalogAccess(error);
  }
}

export const novelExportRouter = router({
  /**
   * Metadata/preview for an export selection - item count, skipped
   * episodes, estimated bytes and active limits. No content over the wire.
   */
  preview: authorContentProcedure.input(exportSelectionInput).query(async ({ input, ctx }) => {
    try {
      await guardExportNovel(ctx.user.id, input.novelId);
      return await buildNovelExportPreview(input);
    } catch (error) {
      throw toTrpcError(error);
    }
  }),

  /** Single published episode as UTF-8 .txt (same serializer as ZIP entries). */
  downloadTxt: authorContentProcedure
    .input(z.object({ novelId: z.number().int().positive(), episodeId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      try {
        await guardExportNovel(ctx.user.id, input.novelId);
        const result = await buildNovelTxtExport(input.novelId, input.episodeId);
        return {
          filename: result.filename,
          mimeType: "text/plain; charset=utf-8" as const,
          contentBase64: result.content.toString("base64"),
          byteCount: result.content.length,
        };
      } catch (error) {
        throw toTrpcError(error);
      }
    }),

  /** Whole-novel or explicit-subset ZIP package (import-contract compatible). */
  downloadZip: authorContentProcedure.input(exportSelectionInput).mutation(async ({ input, ctx }) => {
    try {
      await guardExportNovel(ctx.user.id, input.novelId);
      const result = await buildNovelZipExport(input);
      return {
        filename: result.filename,
        mimeType: "application/zip" as const,
        contentBase64: result.content.toString("base64"),
        byteCount: result.content.length,
        itemCount: result.itemCount,
        totalPlaintextBytes: result.totalPlaintextBytes,
        entryFilenames: result.entryFilenames,
        skippedItems: result.skippedItems,
      };
    } catch (error) {
      throw toTrpcError(error);
    }
  }),

  limits: authorContentProcedure.query(() => ({
    maxItems: MAX_EXPORT_ITEMS,
    maxPerItemBytes: MAX_EXPORT_PER_ITEM_BYTES,
    maxTotalBytes: MAX_EXPORT_TOTAL_BYTES,
  })),

  // ============ IPE-059-B: Thai-Novel upload export ============

  /**
   * IPE-EXPORT-02: content-free published-episode catalog for the Thai tabs
   * (แพ็ก / รายบท), their counts and the subset pickers. Each episode is
   * classified server-side by the repo's own resolveSaleMode, so a legacy
   * row lands on the same tab the export reads it from. No content over the
   * wire; same novel visibility guard as every other export procedure.
   */
  thaiNovelCatalog: authorContentProcedure.input(thaiNovelCatalogInput).query(async ({ input, ctx }) => {
    try {
      await guardExportNovel(ctx.user.id, input.novelId);
      return await buildThaiNovelExportCatalog(input.novelId);
    } catch (error) {
      throw toTrpcError(error);
    }
  }),

  /**
   * Preview for the Thai-Novel upload mode: source episode -> generated
   * filename/title mapping derived from the SAME serializer the download
   * uses. Also returns bounded published-episode metadata for the UI scope
   * selector. No TXT content over the wire.
   * IPE-EXPORT-02: scoped to ONE sale tab - the request's `saleMode`, or the
   * single mode a legacy call resolves to. `sourceEpisodes` lists that tab
   * only; an ambiguous mixed request fails with BAD_REQUEST.
   */
  thaiNovelPreview: authorContentProcedure.input(thaiNovelExportInput).query(async ({ input, ctx }) => {
    try {
      await guardExportNovel(ctx.user.id, input.novelId);
      return await buildThaiNovelExportPreview(input, input);
    } catch (error) {
      throw toTrpcError(error);
    }
  }),

  /** Flat-root ZIP of upload-ready TXT files (no manifest, no contents/). */
  thaiNovelDownloadZip: authorContentProcedure.input(thaiNovelExportInput).mutation(async ({ input, ctx }) => {
    try {
      await guardExportNovel(ctx.user.id, input.novelId);
      const result = await buildThaiNovelZipExport(input, input);
      return {
        filename: result.filename,
        mimeType: "application/zip" as const,
        contentBase64: result.content.toString("base64"),
        byteCount: result.content.length,
        itemCount: result.itemCount,
        entryFilenames: result.entryFilenames,
      };
    } catch (error) {
      throw toTrpcError(error);
    }
  }),
});

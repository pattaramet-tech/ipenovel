import { mapEditorialServiceError, type EditorialToolStatus } from "./handlers";
import {
  CatalogDraftWriteError,
  batchCreateDraftEpisodes,
  createDraftEpisode,
  createDraftNovel,
  updateDraftEpisode,
  updateDraftNovel,
  type CatalogDraftPrincipal,
} from "../catalogDraftWrite";
import type {
  CatalogEpisodeBatchCreateArgs,
  CatalogEpisodeCreateArgs,
  CatalogEpisodeUpdateArgs,
  CatalogNovelCreateArgs,
  CatalogNovelUpdateArgs,
} from "./catalogDraft";

/**
 * The five 002C writes behind an interface, so a handler can be tested with
 * fakes while the dispatch table stays the same shape as the 002B reads.
 * The arguments arrive already validated by the tool's strict schema.
 */
export type CatalogDraftToolDeps = {
  createDraftNovel: typeof createDraftNovel;
  updateDraftNovel: typeof updateDraftNovel;
  createDraftEpisode: typeof createDraftEpisode;
  updateDraftEpisode: typeof updateDraftEpisode;
  batchCreateDraftEpisodes: typeof batchCreateDraftEpisodes;
};

export function defaultCatalogDraftToolDeps(): CatalogDraftToolDeps {
  return { createDraftNovel, updateDraftNovel, createDraftEpisode, updateDraftEpisode, batchCreateDraftEpisodes };
}

/**
 * A refusal is mapped by CODE only - never a message, a row or a database
 * text. The write module's own errors carry a code; a fixed sentence rides
 * along only with INVALID. The catalog access helpers throw
 * CatalogAccessError("FORBIDDEN" | "NOT_FOUND") when the locked rows deny the
 * write, decided here the same way as the 002B reads: no access is a protocol
 * denial, and a novel outside the caller's scope is the same NOT_FOUND as one
 * that does not exist. Everything else is a server error.
 */
export function mapCatalogDraftWriteError(error: unknown): EditorialToolStatus<never> {
  if (error instanceof CatalogDraftWriteError) {
    if (error.code === "NOT_FOUND") return { status: "not_found" };
    if (error.code === "CATALOG_FORBIDDEN") return { status: "denied", reason: "CATALOG_FORBIDDEN" };
    if (error.code === "INVALID") return { status: "invalid", message: error.message };
    return { status: "conflict", code: error.code };
  }
  const code = (error as { code?: string } | null)?.code ?? "";
  if (code === "FORBIDDEN") return { status: "denied", reason: "CATALOG_FORBIDDEN" };
  if (code === "NOT_FOUND") return { status: "not_found" };
  return mapEditorialServiceError(error);
}

async function answer<T>(run: () => Promise<T>): Promise<EditorialToolStatus<T>> {
  try {
    return { status: "ok", value: await run() };
  } catch (error) {
    return mapCatalogDraftWriteError(error);
  }
}

export async function handleCatalogNovelCreate(
  principal: CatalogDraftPrincipal,
  args: CatalogNovelCreateArgs,
  deps: CatalogDraftToolDeps
) {
  return answer(() => deps.createDraftNovel(principal, args));
}

export async function handleCatalogNovelUpdate(
  principal: CatalogDraftPrincipal,
  args: CatalogNovelUpdateArgs,
  deps: CatalogDraftToolDeps
) {
  return answer(() => deps.updateDraftNovel(principal, args));
}

export async function handleCatalogEpisodeCreate(
  principal: CatalogDraftPrincipal,
  args: CatalogEpisodeCreateArgs,
  deps: CatalogDraftToolDeps
) {
  return answer(() => deps.createDraftEpisode(principal, args));
}

export async function handleCatalogEpisodeUpdate(
  principal: CatalogDraftPrincipal,
  args: CatalogEpisodeUpdateArgs,
  deps: CatalogDraftToolDeps
) {
  return answer(() => deps.updateDraftEpisode(principal, args));
}

export async function handleCatalogEpisodeBatchCreate(
  principal: CatalogDraftPrincipal,
  args: CatalogEpisodeBatchCreateArgs,
  deps: CatalogDraftToolDeps
) {
  return answer(() => deps.batchCreateDraftEpisodes(principal, args));
}

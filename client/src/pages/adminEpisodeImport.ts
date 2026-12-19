// IPE-APP-HEAP-01-R1: the decision behind the CSV/XLSX import of
// AdminEpisodeImportPage, kept outside React so that every case is a unit test.
//
// The page matches each incoming row against the selected novel's existing
// episodes - admin.getAllEpisodes({ novelId }) - to decide whether to create,
// update or skip it. That decision must never be made against a list that is
// not there:
//
//   - while the list is loading, or after its query failed, an "empty" list
//     would send every existing row of the file to create a second time
//     (the database refuses each one: the import reports errors instead of
//     skips, and in update mode never updates the existing rows);
//   - after the page is moved to another novel, the previous novel's rows say
//     nothing about this one - and a list cached from an earlier visit may
//     predate the last import, so a refetch in flight is not a list either.
//
// The three import modes keep the behaviour they always had: skip_duplicates
// and create_only leave an existing episode alone, update_existing overwrites
// it (blank cells only when allowBlankOverwrite is on), and every other row
// is created.
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";

export type SpreadsheetImportMode = "create_only" | "update_existing" | "skip_duplicates";

/** One row of the file after parsing and validation. */
export interface ParsedEpisode {
  episodeNumber: string;
  episodeTitle: string;
  price?: string;
  isFree?: boolean;
  isPublished?: boolean;
  content?: string;
  contentFormat?: "plain_text" | "markdown" | "html";
  description?: string;
  fileUrl?: string;
  sortOrder?: number;
  // "chapter" = single episode, direct wallet purchase. "package" =
  // multi-chapter bundle, cart/checkout, web-read only (no download).
  saleMode: "chapter" | "package";
}

type RouterInputs = inferRouterInputs<AppRouter>;
type RouterOutputs = inferRouterOutputs<AppRouter>;

/** An episode as admin.getAllEpisodes returns it: identity and sale fields, never the text. */
export type EpisodeIdentityRow = RouterOutputs["admin"]["getAllEpisodes"][number];
export type EpisodeCreateInput = RouterInputs["admin"]["episodes"]["create"];
export type EpisodeUpdateInput = RouterInputs["admin"]["episodes"]["update"];

/** What the page reads off the episode-list query. */
export interface EpisodeListQuery {
  data: EpisodeIdentityRow[] | undefined;
  isError: boolean;
  isFetching: boolean;
}

/**
 * The selected novel's existing episodes, or why they cannot be used.
 * Only `ready` carries rows: an empty novel is `ready` with no rows, which is
 * not the same thing as "not loaded".
 */
export type ExistingEpisodes =
  | { status: "no-novel" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; episodes: EpisodeIdentityRow[] };

export function resolveExistingEpisodes(novelId: number | undefined, query: EpisodeListQuery): ExistingEpisodes {
  if (novelId === undefined) return { status: "no-novel" };
  // A failed query keeps its last good rows; they are not a list to import against.
  if (query.isError) return { status: "error" };
  // Nothing yet, or rows from an earlier visit that a refetch is about to replace.
  if (query.data === undefined || query.isFetching) return { status: "loading" };
  // Only the selected novel's rows, whatever the query returned.
  return { status: "ready", episodes: query.data.filter((row) => row.novelId === novelId) };
}

export type SpreadsheetImportStep =
  | { action: "skip"; episode: ParsedEpisode; existing: EpisodeIdentityRow }
  | { action: "create"; episode: ParsedEpisode; data: EpisodeCreateInput }
  | { action: "update"; episode: ParsedEpisode; existing: EpisodeIdentityRow; data: EpisodeUpdateInput };

export type SpreadsheetImportPlan =
  | { ok: true; steps: SpreadsheetImportStep[] }
  | { ok: false; reason: "no-novel" | "episodes-not-loaded" };

function createData(novelId: number, episode: ParsedEpisode): EpisodeCreateInput {
  return {
    novelId,
    episodeNumber: episode.episodeNumber,
    title: episode.episodeTitle,
    price: episode.price || "0",
    isFree: episode.isFree,
    content: episode.content,
    contentFormat: episode.contentFormat,
    description: episode.description,
    fileUrl: episode.fileUrl,
    isPublished: episode.isPublished,
    sortOrder: episode.sortOrder,
    saleMode: episode.saleMode,
  };
}

function updateData(episode: ParsedEpisode, episodeId: number, allowBlankOverwrite: boolean): EpisodeUpdateInput {
  const data: EpisodeUpdateInput = {
    episodeId,
    title: episode.episodeTitle,
    price: episode.price,
    isFree: episode.isFree,
    isPublished: episode.isPublished,
    sortOrder: episode.sortOrder,
    saleMode: episode.saleMode,
  };
  // Only update content, description or fileUrl if provided, or if blank values may overwrite.
  if (episode.content || allowBlankOverwrite) {
    data.content = episode.content;
    data.contentFormat = episode.contentFormat;
  }
  if (episode.description || allowBlankOverwrite) data.description = episode.description;
  if (episode.fileUrl || allowBlankOverwrite) data.fileUrl = episode.fileUrl;
  return data;
}

/**
 * One step per parsed row, in file order. Refuses, with a reason, unless a
 * novel is selected and its episode list is loaded: the plan is what the
 * import runs, so there is no way to run one against a missing list.
 */
export function planSpreadsheetImport(input: {
  novelId: number | undefined;
  existing: ExistingEpisodes;
  parsed: readonly ParsedEpisode[];
  mode: SpreadsheetImportMode;
  allowBlankOverwrite: boolean;
}): SpreadsheetImportPlan {
  const { novelId, existing, parsed, mode, allowBlankOverwrite } = input;
  if (novelId === undefined || existing.status === "no-novel") return { ok: false, reason: "no-novel" };
  if (existing.status !== "ready") return { ok: false, reason: "episodes-not-loaded" };

  // First row with a number wins, as Array.prototype.find did - a novel can hold legacy duplicates.
  const byNumber = new Map<string, EpisodeIdentityRow>();
  for (const row of existing.episodes) {
    if (!byNumber.has(row.episodeNumber)) byNumber.set(row.episodeNumber, row);
  }

  const steps: SpreadsheetImportStep[] = [];
  for (const episode of parsed) {
    const existingRow = byNumber.get(episode.episodeNumber);
    if (!existingRow) {
      steps.push({ action: "create", episode, data: createData(novelId, episode) });
    } else if (mode === "update_existing") {
      steps.push({ action: "update", episode, existing: existingRow, data: updateData(episode, existingRow.id, allowBlankOverwrite) });
    } else {
      steps.push({ action: "skip", episode, existing: existingRow });
    }
  }
  return { ok: true, steps };
}

/** The sentence the page shows next to the Import button. */
export function describeExistingEpisodes(existing: ExistingEpisodes): string {
  switch (existing.status) {
    case "no-novel":
      return "Please select a novel";
    case "loading":
      return "กำลังโหลดรายการตอนของนิยายนี้… Import จะทำได้เมื่อโหลดเสร็จ (ใช้ตรวจว่าตอนซ้ำ)";
    case "error":
      return "โหลดรายการตอนที่มีอยู่ไม่สำเร็จ — Import ถูกปิดไว้ ไม่เช่นนั้นทุกแถวจะถูกสร้างเป็นตอนซ้ำ";
    case "ready":
      return `ตรวจซ้ำกับรายการตอนที่มีอยู่ ${existing.episodes.length} ตอนของนิยายนี้`;
  }
}

/**
 * Which file the screen shows (IPE-APP-HEAP-01-R2).
 *
 * The file inputs of the import page are never closed, so another file can be
 * picked while an import, a validation or the refresh after an import is still
 * running. A handler that awaits something and then writes to the screen must
 * be able to tell whether the screen still shows the file it was started for:
 * the job that finishes late must not clear or overwrite the preview of the
 * file picked in the meantime.
 *
 * `select()` is called when the screen starts showing a file and returns its
 * number. A handler keeps the number of the file it acts on - `current()` when
 * it starts - and asks `isCurrent()` after each await, before it writes.
 */
export function createFileSelection() {
  let current = 0;
  return {
    select: () => {
      current += 1;
      return current;
    },
    current: () => current,
    isCurrent: (selection: number) => selection === current,
  };
}

export type FileSelection = ReturnType<typeof createFileSelection>;

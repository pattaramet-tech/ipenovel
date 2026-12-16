import type { Episode, Novel } from "../../drizzle/schema";
import * as db from "../db";
import { withCatalogEpisodeWrite, withCatalogNovelWrite, resolveCatalogListScope } from "../authz/catalogAccess";
import { catalogNovelRevision, episodeEditorRevision, validateWriterEpisode } from "../services/episodeEditorRevision";
import {
  assertEpisodeMutableAsDraft,
  EpisodeDraftMutationGuardError,
  episodeNumberIsLegacyRange,
  type EpisodeDraftMutationBlock,
} from "../services/episodeDraftMutationGuard";
import { isDuplicateKeyError } from "../helpers/databaseErrorClassifier";
import type {
  PluginCatalogDraftEpisodeBatchResult,
  PluginCatalogDraftEpisodeResult,
  PluginCatalogDraftNovelResult,
} from "./contracts";
import {
  PLUGIN_CATALOG_DRAFT_BATCH_MAX_TOTAL_CHARS,
  PLUGIN_CATALOG_DRAFT_FREE_PRICE,
  catalogDraftBatchTotalChars,
  catalogDraftIdempotencyKeyForm,
  catalogDraftPayloadSha256,
  type CatalogDraftCapability,
  type CatalogEpisodeBatchCreateArgs,
  type CatalogEpisodeCreateArgs,
  type CatalogEpisodeDraftFields,
  type CatalogEpisodeUpdateArgs,
  type CatalogNovelCreateArgs,
  type CatalogNovelUpdateArgs,
} from "./mcp/catalogDraft";
import {
  findPluginCatalogWriteRequest,
  insertPluginCatalogWriteRequest,
  listPluginNovelCategoryIds,
  lockPluginCatalogEpisode,
  lockPluginCatalogNovel,
  lockPluginCategories,
  replacePluginNovelCategories,
} from "./store";

// ---------------------------------------------------------------------------
// IPE-PLUGIN-002C Catalog Draft Management - the five writes.
//
// Every write is ONE transaction with a fixed order inside it:
//
//   authorization   the actor row and the target row are locked and the
//                   catalog rule is decided on those rows (admin: any novel;
//                   author: own novels; anyone else: refused) - never on the
//                   role a session happened to carry
//   idempotency     a ledger row for (account, client, tool, key) answers the
//                   call: same arguments -> the stored answer, no second
//                   write; different arguments -> IDEMPOTENCY_CONFLICT
//   draft guard     an episode that is published, or ever was, is refused;
//                   R1 adds the mutation guard on top of it - an episode that
//                   was sold, ordered, granted, packaged, mapped, filed or
//                   staged is refused too, on locking reads; R2 adds that the
//                   episode must be TRACKED since birth (a row that predates
//                   the never-published marker is refused: for it a NULL
//                   marker proves nothing), that a publish run naming it
//                   refuses it, and that the number written to an episode is
//                   judged by the rule a stored row is judged by
//   revision        the row must still hash to the revision the caller read
//   mutation        the write itself, plus its ledger row, commit together
//
// The locks are the catalog's own (server/authz/catalogAccess): actor row ->
// novel row -> episode rows. Two writers of one novel, and two retries of one
// request, are therefore serialized on the same rows, so the checks above
// cannot interleave with each other. Nothing here publishes, unpublishes or
// deletes, nothing changes who owns a novel or an episode, and nothing
// returns episode text or a database message: a refusal is a code, or a
// fixed sentence.
// ---------------------------------------------------------------------------

export type CatalogDraftPrincipal = { userId: number; clientId: string };

export type CatalogDraftWriteCode =
  /** The account cannot write this novel (role, ownership, or no author name). */
  | "CATALOG_FORBIDDEN"
  | "NOT_FOUND"
  /** The arguments are well-shaped but break a catalog rule; the message is a fixed sentence. */
  | "INVALID"
  /** The row changed since the caller read it. Read it again. */
  | "REVISION_CONFLICT"
  /** The episode is published, was published at some point, or predates the never-published marker so that cannot be proven. */
  | "EPISODE_NOT_DRAFT"
  /** The novel is published. */
  | "NOVEL_NOT_DRAFT"
  /** This idempotency key was already used with different arguments. */
  | "IDEMPOTENCY_CONFLICT"
  /** The episode number is taken in this novel. */
  | "EPISODE_NUMBER_CONFLICT"
  /** A purchase, order line, cart line or package-upgrade credit names the episode. */
  | "EPISODE_PURCHASED"
  /** An administrator granted the episode to a reader. */
  | "EPISODE_ENTITLED"
  /** The episode is a package, is mapped into one, or is numbered as a legacy range. */
  | "EPISODE_PACKAGE"
  /** The episode carries a legacy file. */
  | "EPISODE_LEGACY_FILE"
  /** The episode is staged in Writer Studio, or one of its publish runs names it. */
  | "EPISODE_IN_EDITORIAL_FLOW";

/**
 * Every code of the mutation guard is a conflict code of the draft tools, one
 * to one. The record is exhaustive on purpose: a new reason in the guard
 * fails the type-check here until it has a code to refuse with.
 */
const GUARD_CODE_IS_A_CONFLICT_CODE: Record<EpisodeDraftMutationBlock, CatalogDraftWriteCode> = {
  EPISODE_NOT_DRAFT: "EPISODE_NOT_DRAFT",
  EPISODE_PURCHASED: "EPISODE_PURCHASED",
  EPISODE_ENTITLED: "EPISODE_ENTITLED",
  EPISODE_PACKAGE: "EPISODE_PACKAGE",
  EPISODE_LEGACY_FILE: "EPISODE_LEGACY_FILE",
  EPISODE_IN_EDITORIAL_FLOW: "EPISODE_IN_EDITORIAL_FLOW",
};

/** The guard's own error, rethrown as the draft tools' refusal; anything else passes through. */
function asCatalogDraftWriteError(error: unknown): unknown {
  if (error instanceof EpisodeDraftMutationGuardError) {
    return new CatalogDraftWriteError(GUARD_CODE_IS_A_CONFLICT_CODE[error.code]);
  }
  return error;
}

/** Only an administrator may choose a novel's byline; the account's role is read on its locked row. */
async function assertBylineAllowed(tx: any, userId: number, authorName: string | undefined): Promise<void> {
  if (authorName === undefined) return;
  const actor = await db.lockUserRowForUpdate(userId, tx);
  if (!actor || actor.role !== "admin") throw new CatalogDraftWriteError("INVALID", AUTHOR_NAME_AUTHOR);
}

/** Every named category must exist; each is locked until the transaction ends. */
async function assertCategoriesExist(tx: any, categoryIds: readonly number[]): Promise<void> {
  if ((await lockPluginCategories(tx, categoryIds)) !== categoryIds.length) {
    throw new CatalogDraftWriteError("INVALID", CATEGORY_UNKNOWN);
  }
}

export class CatalogDraftWriteError extends Error {
  constructor(
    readonly code: CatalogDraftWriteCode,
    message: string = code
  ) {
    super(message);
    this.name = "CatalogDraftWriteError";
  }
}

// Fixed sentences - never a database message, never stored data.
const NO_CHANGES = "Name at least one field to change.";
const EPISODE_FIELDS_INVALID =
  "The episode fields were rejected by the catalog rules: the episode number and the title must not be empty, and an episode that is not free needs a price above 0.";
const EPISODE_NUMBER_IS_RANGE =
  "The episode number must be a single number, not a range: a range such as \"436 - 508\" is how a legacy package is numbered, and these tools write single chapters only.";
const FREE_WITH_PRICE = "A free episode carries no price: drop price, or set isFree to false.";
const BATCH_TOO_LARGE = `The batch's text is longer than ${PLUGIN_CATALOG_DRAFT_BATCH_MAX_TOTAL_CHARS} code units. Send fewer or shorter episodes.`;
const NO_AUTHOR_NAME =
  "The account has no author name yet. Set the author name in the website's author profile before creating a novel through the plugin.";
const CATEGORY_UNKNOWN = "A category id does not exist. List the ids with catalog.category.list.";
const AUTHOR_NAME_AUTHOR =
  "An author's novels carry the author name of the account. Only an administrator may set the author name of a novel.";

/** The identity of one idempotent write: whose key, for which tool, with which arguments. */
export type WriteIdentity = {
  principal: CatalogDraftPrincipal;
  /** The tool's name - the ledger namespace of the key. */
  capability: string;
  idempotencyKey: string;
  payloadSha256: string;
};

function identityOf(
  capability: CatalogDraftCapability,
  principal: CatalogDraftPrincipal,
  args: { idempotencyKey: string } & Record<string, unknown>
): WriteIdentity {
  return {
    principal,
    capability,
    idempotencyKey: args.idempotencyKey,
    payloadSha256: catalogDraftPayloadSha256(args),
  };
}

type StoredAnswer = { novelId: number } & Record<string, unknown>;

/** The stored answer of an earlier call, marked as a replay. */
function replay<T extends { replayed: boolean }>(responseJson: string): T {
  const stored = JSON.parse(responseJson) as StoredAnswer;
  if (!stored || typeof stored !== "object" || !Number.isInteger(stored.novelId)) {
    throw new Error("Stored catalog write answer is not readable");
  }
  return { ...stored, replayed: true } as unknown as T;
}

/**
 * The idempotency boundary every write shares. The caller is inside the
 * transaction that already locked the actor and the target, so the key's
 * namespace is serialized: at most one writer is here per (account, client,
 * tool, key). An earlier accepted write with this key is answered from the
 * ledger and nothing is written; a new write runs, and its ledger row commits
 * in the same transaction as the write itself - or not at all.
 *
 * IPE-PLUGIN-002D: the workspace binding writes pass through this same
 * boundary (one ledger, one meaning of a key), with their own tool names.
 */
export async function accepted<T extends { novelId: number; replayed: boolean }>(
  identity: WriteIdentity,
  tx: any,
  write: () => Promise<T>
): Promise<T> {
  const key = {
    actorUserId: identity.principal.userId,
    clientId: identity.principal.clientId,
    capability: identity.capability,
    idempotencyKey: catalogDraftIdempotencyKeyForm(identity.idempotencyKey),
  };
  const earlier = await findPluginCatalogWriteRequest(tx, key);
  if (earlier) {
    if (earlier.payloadSha256 !== identity.payloadSha256) {
      throw new CatalogDraftWriteError("IDEMPOTENCY_CONFLICT");
    }
    return replay<T>(earlier.responseJson);
  }
  const answer = await write();
  const { replayed: _replayed, ...stored } = answer;
  await insertPluginCatalogWriteRequest(tx, {
    ...key,
    payloadSha256: identity.payloadSha256,
    novelId: answer.novelId,
    responseJson: JSON.stringify(stored),
  });
  return answer;
}

/** The answer of a novel write: the row as written, its byline and its categories. */
async function novelResult(tx: any, novel: Novel): Promise<PluginCatalogDraftNovelResult> {
  const categoryIds = await listPluginNovelCategoryIds(tx, novel.id);
  return {
    novelId: novel.id,
    title: novel.title,
    slug: novel.slug,
    publicationStatus: novel.publicationStatus,
    storyStatus: novel.storyStatus,
    authorName: novel.author ?? "",
    categoryIds,
    // The same composition as catalog.novel.get reports: the row and its categories.
    revision: catalogNovelRevision(novel, categoryIds),
    replayed: false,
  };
}

function episodeResult(row: Episode, replayed: boolean): PluginCatalogDraftEpisodeResult {
  return {
    novelId: row.novelId,
    episodeId: row.id,
    episodeNumber: row.episodeNumber,
    title: row.title,
    revision: episodeEditorRevision(row),
    replayed,
  };
}

/**
 * The durable draft guard of R1 and R2: the row itself (tracked since birth,
 * never published, no legacy file, not a package by column or by number) and,
 * on locking reads, everything a reader or Writer Studio may have ever done
 * with the episode, the publish runs that name it included. Throws the draft
 * tools' own refusal code.
 */
async function assertEpisodeIsAPlainDraft(tx: any, row: Episode): Promise<void> {
  try {
    await assertEpisodeMutableAsDraft(tx, row);
  } catch (error) {
    throw asCatalogDraftWriteError(error);
  }
}

/** What a new draft episode is stored as. A plugin draft is always an unpublished chapter, tracked since birth. */
type EpisodeDraftValues = {
  episodeNumber: string;
  title: string;
  description?: string;
  content?: string;
  contentFormat?: string;
  isFree: boolean;
  price: string;
  sortOrder?: number;
};

// draftProvenance (IPE-PLUGIN-002C-R2): the plugin creates the row unpublished and the
// website's publish paths stamp the marker, so the row is tracked from its first moment.
const PLUGIN_DRAFT_EPISODE_FIXED = { saleMode: "chapter" as const, isPublished: false, draftProvenance: "tracked" as const };

/** The free / price pair of a draft: free means no price, and not free means a price above 0. */
function saleTerms(isFree: boolean, price: string | undefined, current: string): { isFree: boolean; price: string } {
  if (isFree) {
    if (price !== undefined && Number(price) !== 0) throw new CatalogDraftWriteError("INVALID", FREE_WITH_PRICE);
    return { isFree, price: PLUGIN_CATALOG_DRAFT_FREE_PRICE };
  }
  const effective = price ?? current;
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(effective) || Number(effective) <= 0) {
    throw new CatalogDraftWriteError("INVALID", EPISODE_FIELDS_INVALID);
  }
  return { isFree, price: effective };
}

/**
 * IPE-PLUGIN-002C-R2: the number a write is about to store is judged by the
 * rule the guard judges a stored row by. A range is how a legacy package is
 * numbered, and the reader would sell this chapter as one.
 */
function assertPlainChapterNumber(episodeNumber: string): void {
  if (episodeNumberIsLegacyRange(episodeNumber)) throw new CatalogDraftWriteError("INVALID", EPISODE_NUMBER_IS_RANGE);
}

function validateDraftTerms(values: { episodeNumber: string; title: string; price: string; isFree: boolean }) {
  if (validateWriterEpisode(values, false)) throw new CatalogDraftWriteError("INVALID", EPISODE_FIELDS_INVALID);
  assertPlainChapterNumber(values.episodeNumber);
}

function draftEpisodeValues(fields: CatalogEpisodeDraftFields): EpisodeDraftValues {
  // A price given without isFree means a priced episode; otherwise a new draft is free.
  const isFree = fields.isFree ?? fields.price === undefined;
  const terms = saleTerms(isFree, fields.price, PLUGIN_CATALOG_DRAFT_FREE_PRICE);
  const values: EpisodeDraftValues = {
    episodeNumber: fields.episodeNumber,
    title: fields.title,
    description: fields.description,
    content: fields.content,
    contentFormat: fields.contentFormat,
    ...terms,
    sortOrder: fields.sortOrder,
  };
  validateDraftTerms(values);
  return values;
}

/** The sale terms of an episode after a patch: a field the patch leaves out keeps its stored value. */
function patchedSaleTerms(
  row: Episode,
  patch: Partial<CatalogEpisodeDraftFields>
): { isFree: boolean; price: string } {
  const isFree = patch.isFree ?? row.isFree;
  return saleTerms(isFree, patch.price, String(row.price));
}

async function assertEpisodeNumberFree(tx: any, novelId: number, episodeNumber: string, excludeId?: number) {
  if (await db.writerEpisodeNumberExists(tx, novelId, episodeNumber, excludeId)) {
    throw new CatalogDraftWriteError("EPISODE_NUMBER_CONFLICT");
  }
}

/** The unique index unique_novel_episode is the last line behind the check above. */
function asEpisodeNumberConflict(error: unknown): never {
  if (isDuplicateKeyError(error)) throw new CatalogDraftWriteError("EPISODE_NUMBER_CONFLICT");
  throw error;
}

function mapNovelCreateError(error: unknown): unknown {
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
  if (statusCode === 403) return new CatalogDraftWriteError("CATALOG_FORBIDDEN");
  if (statusCode === 400) return new CatalogDraftWriteError("INVALID", NO_AUTHOR_NAME);
  return error;
}

// ---------------------------------------------------------------------------
// catalog.novel.create_draft / catalog.novel.update_draft
// ---------------------------------------------------------------------------

export async function createDraftNovel(
  principal: CatalogDraftPrincipal,
  args: CatalogNovelCreateArgs
): Promise<PluginCatalogDraftNovelResult> {
  const identity = identityOf("catalog.novel.create_draft", principal, args);
  const database = await db.getDb();
  if (!database) throw new Error("Database not available");
  return database.transaction(async (tx: any) => {
    // Authorization first, on the locked row - the rule createAuthorOwnedNovel
    // applies - and before the replay, so an account that lost its role is
    // refused even for a key it used before.
    const actor = await db.lockUserRowForUpdate(principal.userId, tx);
    if (!actor || (actor.role !== "admin" && actor.role !== "author")) {
      throw new CatalogDraftWriteError("CATALOG_FORBIDDEN");
    }
    // The website's rule for a byline, kept: an author's novels carry the
    // author name of the account, so only an administrator may name one.
    if (args.authorName !== undefined && actor.role !== "admin") {
      throw new CatalogDraftWriteError("INVALID", AUTHOR_NAME_AUTHOR);
    }
    return accepted(identity, tx, async () => {
      let created: { id: number };
      try {
        created = await db.createAuthorOwnedNovelInTransaction(tx, principal.userId, {
          title: args.title,
          description: args.description,
          // A draft novel: not shown to readers until it is published from the website.
          publicationStatus: "archived",
          storyStatus: args.storyStatus,
        });
      } catch (error) {
        throw mapNovelCreateError(error);
      }
      // Ownership never changes: the novel is the caller's; only the name shown on it may differ.
      if (args.authorName !== undefined) await db.updateNovel(created.id, { author: args.authorName }, tx);
      if (args.categoryIds !== undefined) {
        await assertCategoriesExist(tx, args.categoryIds);
        await replacePluginNovelCategories(tx, created.id, args.categoryIds);
      }
      const novel = await lockPluginCatalogNovel(tx, created.id);
      if (!novel) throw new Error("Created novel is not readable");
      return novelResult(tx, novel);
    });
  });
}

export async function updateDraftNovel(
  principal: CatalogDraftPrincipal,
  args: CatalogNovelUpdateArgs
): Promise<PluginCatalogDraftNovelResult> {
  const identity = identityOf("catalog.novel.update_draft", principal, args);
  const { novelId, expectedRevision, idempotencyKey: _idempotencyKey, ...changes } = args;
  if (Object.keys(changes).length === 0) throw new CatalogDraftWriteError("INVALID", NO_CHANGES);
  return withCatalogNovelWrite(principal.userId, novelId, async tx => {
    // An admin is allowed every novel by the shared rule alone, existing or not.
    const novel = await lockExistingNovel(tx, novelId);
    // Who may write a byline is an authorization rule, so it is decided before the replay.
    await assertBylineAllowed(tx, principal.userId, changes.authorName);
    // A retry of a key this account already used is answered from the ledger
    // before any state is looked at: the row has moved on precisely because
    // the first run applied, and that run's revision is what the retry carries.
    return accepted(identity, tx, async () => {
      if (novel.publicationStatus === "published") throw new CatalogDraftWriteError("NOVEL_NOT_DRAFT");
      // The revision covers the row AND its categories (catalogNovelRevision),
      // so a change of categories alone is guarded like any other: two
      // writers of the same novel cannot both apply, and nothing has to be
      // written to the row to make the revision move.
      if (catalogNovelRevision(novel, await listPluginNovelCategoryIds(tx, novelId)) !== expectedRevision) {
        throw new CatalogDraftWriteError("REVISION_CONFLICT");
      }
      const { categoryIds, authorName, ...columns } = changes;
      const columnNames = Object.keys(columns);
      // Rules before writes: an unknown category refuses the request as a whole.
      if (categoryIds !== undefined) await assertCategoriesExist(tx, categoryIds);
      // A retitled novel gets the slug the website would give it.
      const slug = columns.title === undefined ? undefined : await db.generateUniqueSlug(columns.title, novelId, tx);
      if (columnNames.length > 0 || authorName !== undefined) {
        await db.updateNovel(novelId, { ...columns, ...(slug === undefined ? {} : { slug }), ...(authorName === undefined ? {} : { author: authorName }) }, tx);
      }
      if (categoryIds !== undefined) await replacePluginNovelCategories(tx, novelId, categoryIds);
      const after = await lockPluginCatalogNovel(tx, novelId);
      if (!after) throw new Error("Updated novel is not readable");
      return novelResult(tx, after);
    });
  });
}

// ---------------------------------------------------------------------------
// catalog.episode.create_draft / catalog.episode.update_draft / catalog.episode.batch_create_drafts
// ---------------------------------------------------------------------------

/** An episode is written through its novel: the novel row must exist, locked - an admin is allowed every novel, existing or not, by the shared rule alone. */
async function lockExistingNovel(tx: any, novelId: number): Promise<Novel> {
  const novel = await lockPluginCatalogNovel(tx, novelId);
  if (!novel) throw new CatalogDraftWriteError("NOT_FOUND");
  return novel;
}

export async function createDraftEpisode(
  principal: CatalogDraftPrincipal,
  args: CatalogEpisodeCreateArgs
): Promise<PluginCatalogDraftEpisodeResult> {
  const identity = identityOf("catalog.episode.create_draft", principal, args);
  const { novelId, idempotencyKey: _idempotencyKey, ...fields } = args;
  const values = draftEpisodeValues(fields);
  return withCatalogNovelWrite(principal.userId, novelId, async tx => {
    // Before anything else: episodes.novelId carries no foreign key, so a
    // novel that does not exist must be refused here or the row would orphan.
    await lockExistingNovel(tx, novelId);
    return accepted(identity, tx, async () => {
      await assertEpisodeNumberFree(tx, novelId, values.episodeNumber);
      let created: { id: number };
      try {
        created = await db.createEpisode({ ...values, novelId, ...PLUGIN_DRAFT_EPISODE_FIXED }, tx);
      } catch (error) {
        asEpisodeNumberConflict(error);
      }
      const row = await lockPluginCatalogEpisode(tx, created!.id);
      if (!row) throw new Error("Created episode is not readable");
      return episodeResult(row, false);
    });
  });
}

export async function updateDraftEpisode(
  principal: CatalogDraftPrincipal,
  args: CatalogEpisodeUpdateArgs
): Promise<PluginCatalogDraftEpisodeResult> {
  const identity = identityOf("catalog.episode.update_draft", principal, args);
  const { episodeId, expectedRevision, idempotencyKey: _idempotencyKey, ...patch } = args;
  if (Object.keys(patch).length === 0) throw new CatalogDraftWriteError("INVALID", NO_CHANGES);
  // It is a rule about the argument, not about the row, so it is decided before anything is locked or read.
  if (patch.episodeNumber !== undefined) assertPlainChapterNumber(patch.episodeNumber);
  // The episode write is addressed by the episode, so the shared helper reads
  // the episode before it decides on the actor. An account without catalog
  // access is refused HERE, whatever id it sent - otherwise NOT_FOUND (no such
  // episode) and FORBIDDEN (someone else's) would tell it which ids exist. The
  // decision that counts is still the one on the locked rows below.
  if ((await resolveCatalogListScope(principal.userId)).kind === "none") {
    throw new CatalogDraftWriteError("CATALOG_FORBIDDEN");
  }
  return withCatalogEpisodeWrite(principal.userId, episodeId, async tx => {
    // The same order as every write: authorized (the helper locked the actor,
    // the novel and the episode), then the replay, then the state checks. A
    // retry of an applied edit carries the revision from BEFORE that edit.
    return accepted(identity, tx, async () => {
      const row = await lockPluginCatalogEpisode(tx, episodeId);
      if (!row) throw new CatalogDraftWriteError("NOT_FOUND");
      // The draft guard comes before the revision: a protected episode is refused
      // whatever revision the caller holds, so the answer does not depend on it.
      // It reads the reader's tables with locking reads (R1): an entitlement that
      // is being committed for this episode waits for this transaction.
      await assertEpisodeIsAPlainDraft(tx, row);
      if (episodeEditorRevision(row) !== expectedRevision) throw new CatalogDraftWriteError("REVISION_CONFLICT");
      const terms = patchedSaleTerms(row, patch);
      if (patch.episodeNumber !== undefined || patch.title !== undefined) {
        validateDraftTerms({
          episodeNumber: patch.episodeNumber ?? row.episodeNumber,
          title: patch.title ?? row.title,
          ...terms,
        });
      }
      if (patch.episodeNumber !== undefined && patch.episodeNumber !== row.episodeNumber) {
        await assertEpisodeNumberFree(tx, row.novelId, patch.episodeNumber, row.id);
      }
      // Only the named fields are written; isFree and price are written together so the row keeps one meaning.
      const changes: Record<string, unknown> = {};
      if (patch.episodeNumber !== undefined) changes.episodeNumber = patch.episodeNumber;
      if (patch.title !== undefined) changes.title = patch.title;
      if (patch.description !== undefined) changes.description = patch.description;
      if (patch.content !== undefined) changes.content = patch.content;
      if (patch.contentFormat !== undefined) changes.contentFormat = patch.contentFormat;
      if (patch.isFree !== undefined || patch.price !== undefined) {
        changes.isFree = terms.isFree;
        changes.price = terms.price;
      }
      if (patch.sortOrder !== undefined) changes.sortOrder = patch.sortOrder;
      await db.updateEpisode(row.id, changes, tx);
      const after = await lockPluginCatalogEpisode(tx, row.id);
      if (!after) throw new Error("Updated episode is not readable");
      return episodeResult(after, false);
    });
  });
}

export async function batchCreateDraftEpisodes(
  principal: CatalogDraftPrincipal,
  args: CatalogEpisodeBatchCreateArgs
): Promise<PluginCatalogDraftEpisodeBatchResult> {
  const identity = identityOf("catalog.episode.batch_create_drafts", principal, args);
  const { novelId, episodes, idempotencyKey: _idempotencyKey } = args;
  if (catalogDraftBatchTotalChars(episodes) > PLUGIN_CATALOG_DRAFT_BATCH_MAX_TOTAL_CHARS) {
    throw new CatalogDraftWriteError("INVALID", BATCH_TOO_LARGE);
  }
  const values = episodes.map(draftEpisodeValues);
  return withCatalogNovelWrite(principal.userId, novelId, async tx => {
    await lockExistingNovel(tx, novelId);
    // All of the batch or none: one transaction, and the first refusal rolls back every insert before it.
    return accepted(identity, tx, async () => {
      const createdIds: number[] = [];
      for (const item of values) {
        // A locking read, so it also sees the rows this batch already inserted: a number repeated inside the batch is refused too.
        await assertEpisodeNumberFree(tx, novelId, item.episodeNumber);
        let created: { id: number };
        try {
          created = await db.createEpisode({ ...item, novelId, ...PLUGIN_DRAFT_EPISODE_FIXED }, tx);
        } catch (error) {
          asEpisodeNumberConflict(error);
        }
        createdIds.push(created!.id);
      }
      const written: Array<Omit<PluginCatalogDraftEpisodeResult, "novelId" | "replayed">> = [];
      for (const createdId of createdIds) {
        const row = await lockPluginCatalogEpisode(tx, createdId);
        if (!row) throw new Error("Created episode is not readable");
        const { novelId: _novelId, replayed: _replayed, ...identityFields } = episodeResult(row, false);
        written.push(identityFields);
      }
      return { novelId, episodes: written, replayed: false };
    });
  });
}

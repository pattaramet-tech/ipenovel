import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { episodes, novels } from "../../drizzle/schema";
import { groupWishlistEpisodes, isEventAfterActivation } from "./contract";
import { insertQualifiedNotification } from "./eventIngress";
import { createTransactionalEventOutboxAdapter } from "./eventOutboxStore";
import { resolveNotificationsActivationAt } from "./novelPublicationProducer";
import { readNotificationRuntimeFlags, wishlistEnabled } from "./runtimeGate";
import {
  notificationDigestBatches as batches, notificationDigestMemberships as members,
  notificationDigestEpisodes as links, notificationEvents as events,
  notificationPublicationMarkers as markers,
} from "./tables";

// Snapshot once, like the app router. Only accept server-side evidence from
// the transaction holding the novel and episode locks. Never scan old rows.
const flags = readNotificationRuntimeFlags(process.env);
export const captureWishlist = wishlistEnabled(flags);

type PublicationState = Pick<typeof episodes.$inferSelect,
  "isPublished" | "publishedAt" | "firstPublishedAt" | "draftProvenance" | "price" | "saleMode">;

export function isFirstDraftPublish(row: PublicationState) {
  return row.isPublished === false && row.draftProvenance === "tracked" &&
    row.firstPublishedAt === null && row.publishedAt === null;
}

export function isReaderOffer(mode: string | undefined, price: string | undefined) {
  return mode !== "package" || Number(price) < 9999;
}

// The caller holds the parent and episode locks. Read only the evidence
// needed for the transition, without fetching content or exposing it in preview.
export async function lockedDrafts(tx: any, ids: number[]) {
  const drafts = new Map<number, PublicationState & { novelId: number }>();
  if (!captureWishlist || !ids.length) return drafts;
  const rows = await tx.select({
    id: episodes.id, novelId: episodes.novelId, isPublished: episodes.isPublished, publishedAt: episodes.publishedAt,
    firstPublishedAt: episodes.firstPublishedAt, draftProvenance: episodes.draftProvenance,
    price: episodes.price, saleMode: episodes.saleMode,
  }).from(episodes).where(inArray(episodes.id, ids)).orderBy(episodes.id).for("update");
  for (const row of rows) if (isFirstDraftPublish(row)) drafts.set(row.id, row);
  return drafts;
}

function activation(at: Date) {
  const cutoff = resolveNotificationsActivationAt(process.env, at);
  return isEventAfterActivation(at, cutoff) ? cutoff : null;
}

// Claim in the source transaction. A duplicate receipt returns before this
// point, and a republish cannot satisfy the locked first-publish predicate.
async function claim(tx: any, ids: number[], at: Date) {
  await tx.insert(markers).values(ids.map(id => ({
    entityType: "episode", entityId: BigInt(id), state: "published", firstPublishedAt: at,
  })));
}

async function emit(tx: any, novelId: number, batchKey: string, ids: number[], at: Date, cutoff: Date) {
  const parts = groupWishlistEpisodes(ids.map(episodeId => ({ novelId, batchKey, episodeId })));
  // One inbox event for the entire novel. The first partition owns the
  // outbox. Attach further validated partitions in bounded writes in this
  // same transaction, so even a 51+ episode run has just one audience.
  const outcome = await insertQualifiedNotification(createTransactionalEventOutboxAdapter(tx, at, cutoff), {
    kind: "wishlist_episodes_published", novelId, batchKey, partIndex: 0,
    transitionKey: "first_public", firstPublicEpisodeIds: parts[0].episodeIds,
  });
  if (outcome.status !== "created") throw Error("Wishlist batch identity conflict");
  const [event] = await tx.select({ id: events.id }).from(events)
    .where(eq(events.eventKey, outcome.eventKey)).limit(1);
  for (const part of parts) {
    const episodeIds = part.episodeIds.map(BigInt);
    if (part.partIndex > 0) {
      await tx.insert(links).values(episodeIds.map(episodeId => ({ eventId: event.id, episodeId })));
    }
    await tx.update(markers).set({ firstEventId: event.id }).where(and(
      eq(markers.entityType, "episode"), inArray(markers.entityId, episodeIds), isNull(markers.firstEventId),
    ));
  }
  return outcome.eventKey;
}

// ZIP import and publish selection commit whole novels. The first new
// episode's immutable ID uniquely identifies this commit, including retries.
export async function publishImportDigest(tx: any, novelId: number, ids: number[], at: Date) {
  if (!captureWishlist || !ids.length) return;
  const cutoff = activation(at);
  if (!cutoff) return;
  const [novel] = await tx.select({ status: novels.publicationStatus }).from(novels)
    .where(eq(novels.id, novelId)).limit(1).for("update");
  if (novel?.status !== "published") return;
  await claim(tx, ids, at);
  await emit(tx, novelId, "zi" + ids[0], ids, at, cutoff);
}

const workspaceKey = (runId: number, novelId: number) => "wr" + runId + "n" + novelId;

// Workspace drafts remain untracked for plugin mutation permissions.
// Witness only the INSERT. An existing stage, edit or receipt is never proof.
export async function witnessWorkspaceDraft(tx: any, id: number) {
  if (!captureWishlist || !activation(new Date())) return;
  await tx.insert(markers).values({
    entityType: "episode", entityId: BigInt(id), state: "witnessed_unpublished",
  });
}

// Workspace items commit independently. A receipt and its membership are
// atomic. Only the fenced run finalizer can release the accumulated digest.
export async function collectWorkspacePublication(tx: any, runId: number,
  episode: PublicationState & { id: number; novelId: number }, at: Date) {
  if (!captureWishlist || episode.isPublished !== false || episode.firstPublishedAt !== null ||
    episode.publishedAt !== null || !isReaderOffer(episode.saleMode, episode.price) || !activation(at)) return;
  if (isFirstDraftPublish(episode)) {
    await claim(tx, [episode.id], at);
  } else {
    const [result] = await tx.update(markers).set({ state: "published", firstPublishedAt: at }).where(and(
      eq(markers.entityType, "episode"), eq(markers.entityId, BigInt(episode.id)),
      eq(markers.state, "witnessed_unpublished"), isNull(markers.firstPublishedAt), isNull(markers.firstEventId),
    ));
    if (result.affectedRows === 0) return;
    if (result.affectedRows !== 1) throw Error("Invalid Workspace first publication");
  }
  const batchKey = workspaceKey(runId, episode.novelId);
  await tx.insert(batches).values({
    batchKey, novelId: episode.novelId, sourceIdentity: "workspace:" + runId, watermarkAt: at,
  }).onDuplicateKeyUpdate({ set: { batchKey } });
  const [batch] = await tx.select().from(batches).where(eq(batches.batchKey, batchKey)).for("update");
  if (batch.state !== "collecting" || batch.novelId !== episode.novelId) throw Error("Closed Wishlist run");
  await tx.insert(members).values({ batchId: batch.id, episodeId: BigInt(episode.id), claimedAt: at });
  await tx.update(batches).set({
    watermarkAt: sql`LEAST(${batches.watermarkAt}, ${at})`, updatedAt: at,
  }).where(eq(batches.id, batch.id));
}

export async function finalizeWorkspaceDigest(tx: any, runId: number, novelId: number) {
  if (!captureWishlist) return;
  const batchKey = workspaceKey(runId, novelId);
  const [batch] = await tx.select().from(batches).where(eq(batches.batchKey, batchKey)).for("update");
  if (!batch || batch.state !== "collecting") return;
  if (!batch.watermarkAt || batch.novelId !== novelId) throw Error("Invalid Wishlist batch");
  const cutoff = activation(batch.watermarkAt);
  const rows = await tx.select({ episodeId: members.episodeId }).from(members)
    .where(and(eq(members.batchId, batch.id), eq(members.state, "claimed")))
    .orderBy(members.episodeId).for("update");
  if (!rows.length) throw Error("Empty Wishlist batch");
  const now = new Date();
  if (cutoff) {
    const key = await emit(tx, novelId, batchKey, rows.map((r: { episodeId: bigint }) => Number(r.episodeId)),
      batch.watermarkAt, cutoff);
    await tx.update(members).set({ state: "emitted", firstEventKey: key, emittedAt: now })
      .where(eq(members.batchId, batch.id));
  }
  await tx.update(batches).set({ state: cutoff ? "finalized" : "skipped", finalizedAt: now, updatedAt: now })
    .where(eq(batches.id, batch.id));
}

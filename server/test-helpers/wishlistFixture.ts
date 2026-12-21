import { and, eq, inArray, sql } from "drizzle-orm";
import { episodes } from "../../drizzle/schema";
import {
  notificationDigestBatches as batches, notificationDigestMemberships as members,
  notificationDigestEpisodes as links, notificationEvents as events, notificationRecipients as recipients,
  notificationOutbox as outbox, notificationPublicationMarkers as markers,
} from "../notifications/tables";
import { ensureVerifiedTestDb, type getTestDb } from "./testDb";
import { createControlledNotificationRuntime } from "../notifications/controlledRuntime";
import { readNotificationRuntimeFlags } from "../notifications/runtimeGate";

// A prior purchase suite can leave more than a full worker page in this
// shared disposable DB. Reach idle before creating the fixture so the real
// CLI assertions still measure exactly one event and an empty second tick.
// Run the normal worker, never delete, reschedule or bypass leases.
export async function settleTestNotificationQueue() {
  const db = await ensureVerifiedTestDb();
  const worker = createControlledNotificationRuntime({
    flags: readNotificationRuntimeFlags(process.env), loadDatabase: async () => db,
  });
  for (let i = 0; i < 20; i++) {
    const tick = await worker.tick();
    if (tick.status !== "completed") throw Error("Test delivery disabled");
    if (!tick.result.claimed) return;
  }
  throw Error("Test notification queue did not settle");
}

export async function clearWishlistFixture(db: ReturnType<typeof getTestDb>, novelId: number) {
  const batchRows = await db.select().from(batches).where(eq(batches.novelId, novelId));
  for (const batch of batchRows) {
    await db.delete(members).where(eq(members.batchId, batch.id));
    await db.delete(batches).where(eq(batches.id, batch.id));
  }
  const ids = await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.novelId, novelId));
  if (ids.length) await db.delete(markers).where(and(eq(markers.entityType, "episode"),
    inArray(markers.entityId, ids.map(row => BigInt(row.id)))));
  const rows = await db.select().from(events).where(and(eq(events.kind, "wishlist_episodes_published"),
    eq(events.sourceType, "novel_publish_batches"), sql`substring_index(${events.sourceId}, '_', 1) = ${String(novelId)}`));
  for (const row of rows) {
    await db.delete(recipients).where(eq(recipients.eventId, row.id));
    await db.delete(outbox).where(eq(outbox.eventId, row.id));
    await db.delete(links).where(eq(links.eventId, row.id));
    await db.delete(events).where(eq(events.id, row.id));
  }
}

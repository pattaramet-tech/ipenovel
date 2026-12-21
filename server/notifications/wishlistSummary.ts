import { and, eq, inArray, lt, ne, or } from "drizzle-orm";
import { episodes, novels } from "../../drizzle/schema";
import { notificationDigestEpisodes as links } from "./tables";

// Do not imply missing chapters were published. Only collapse contiguous
// numeric labels. A package label such as "1-50" already describes a range.
export function wishlistSummary(title: string, labels: string[]) {
  const sorted = Array.from(new Set(labels.map(s => s.trim()))).sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true }));
  const ranges: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const first = sorted[i];
    if (/^[0-9]{1,10}$/.test(first)) {
      while (i + 1 < sorted.length && /^[0-9]{1,10}$/.test(sorted[i + 1]) &&
        Number(sorted[i + 1]) === Number(sorted[i]) + 1) i++;
    }
    ranges.push(first === sorted[i] ? first : first + "–" + sorted[i]);
  }
  const detail = ranges.join(", ");
  return title.slice(0, 125) + (detail.length > 95
    ? " อัปเดต " + labels.length + " รายการ" : " อัปเดตตอนที่ " + detail);
}

// Only page-owned event IDs enter this lookup. Never hydrate drafts, hidden
// novels, buyer-only packs or chapter content from historical references.
export async function readWishlistUpdates(db: any, items: {
  kind: string; eventId: bigint; sourceId: string; sourceType: string;
}[]) {
  const targets = new Map(items.filter(item => item.kind === "wishlist_episodes_published" &&
    item.sourceType === "novel_publish_batches").map(item => [item.eventId, item.sourceId.split("_")[0]]));
  const result = new Map<bigint, { novelId: number; title: string; labels: string[] }>();
  if (!targets.size) return result;
  const rows = await db.select({
    eventId: links.eventId, novelId: novels.id, title: novels.title, label: episodes.episodeNumber,
  }).from(links).innerJoin(episodes, eq(links.episodeId, episodes.id))
    .innerJoin(novels, eq(novels.id, episodes.novelId)).where(and(
      inArray(links.eventId, Array.from(targets.keys())), eq(novels.publicationStatus, "published"),
      eq(episodes.isPublished, true), or(ne(episodes.saleMode, "package"), lt(episodes.price, "9999")),
    ));
  for (const row of rows) {
    if (targets.get(row.eventId) !== String(row.novelId)) continue;
    const item = result.get(row.eventId) ?? { novelId: row.novelId, title: row.title, labels: [] as string[] };
    item.labels.push(row.label);
    result.set(row.eventId, item);
  }
  return result;
}

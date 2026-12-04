import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { categories, episodes, novelCategories, novels, novelSearchTerms } from "../../drizzle/schema";
import { getDb, withPublishedEpisodeUpdateTime } from "../db";
import { parseNovelSearchQuery, rankNovelSearch, SEARCH_MAX_QUERY_LENGTH, type NovelSearchTermKind } from "./novelSearchRanking";

// Intentional, explicit throughput bounds for the initial no-index catalog
// pass. Oversize corpora fail closed instead of hiding unscanned novels.
export const MAX_SEARCH_NOVELS = 2_000;
const MAX_CATEGORY_LINKS = 20_000;
const DESCRIPTION_SEARCH_CHARS = 1024;
const MAX_ACTIVE_SEARCHES = 8;
let activeSearches = 0;

export const novelSearchInput = z.object({
  q: z.string().min(1).max(SEARCH_MAX_QUERY_LENGTH),
  page: z.number().int().min(1).max(200).default(1),
  pageSize: z.number().int().min(1).max(50).default(20),
  filter: z.enum(["all", "free"]).default("all"),
  storyStatus: z.enum(["ongoing", "finished"]).optional(),
  categoryIds: z.array(z.number().int().positive().max(2_147_483_647)).max(8).default([]),
  sort: z.enum(["relevance", "new"]).default("relevance"),
}).strict();
type SearchInput = z.infer<typeof novelSearchInput>;

export async function searchNovelCatalog(input: SearchInput, allowTypo = true) {
  const parsed = parseNovelSearchQuery(input.q);
  if (!parsed) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid novel search query" });
  if (activeSearches >= MAX_ACTIVE_SEARCHES) {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Novel search is busy" });
  }
  activeSearches++;
  try {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Novel search unavailable" });
    const free = sql<number>`EXISTS (SELECT 1 FROM ${episodes} WHERE ${episodes.novelId} = ${novels.id} AND ${episodes.isFree} = true)`;
    const catFilter = input.categoryIds.length
      ? sql`EXISTS (SELECT 1 FROM ${novelCategories} INNER JOIN ${categories} ON ${categories.id} = ${novelCategories.categoryId} WHERE ${novelCategories.novelId} = ${novels.id} AND ${inArray(novelCategories.categoryId, input.categoryIds)})`
      : undefined;
    const visible = and(
      eq(novels.publicationStatus, "published"),
      input.storyStatus ? eq(novels.storyStatus, input.storyStatus) : undefined,
      input.filter === "free" ? free : undefined,
      catFilter,
    );

    const projected = await db.select({
      id: novels.id, title: novels.title, slug: novels.slug, author: novels.author,
      description: sql<string | null>`LEFT(${novels.description}, ${DESCRIPTION_SEARCH_CHARS})`,
      createdAt: novels.createdAt,
    }).from(novels).where(visible).limit(MAX_SEARCH_NOVELS + 1);
    if (projected.length > MAX_SEARCH_NOVELS) {
      throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Novel search catalog exceeds capacity" });
    }
    if (!projected.length) return { items: [], hasNextPage: false };

    const links = await db.select({ id: novelCategories.novelId, name: categories.name, slug: categories.slug })
      .from(novelCategories).innerJoin(categories, eq(novelCategories.categoryId, categories.id))
      .where(inArray(novelCategories.novelId, projected.map(row => row.id))).limit(MAX_CATEGORY_LINKS + 1);
    if (links.length > MAX_CATEGORY_LINKS) {
      throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Novel search categories exceed capacity" });
    }
    const names = new Map<number, string[]>();
    for (const link of links) {
      const entry = names.get(link.id) ?? [];
      entry.push(link.name, link.slug);
      names.set(link.id, entry);
    }
    const terms = new Map<number, { kind: NovelSearchTermKind; term: string }[]>();
    if (process.env.NOVEL_SEARCH_TERMS_ENABLED === "1") {
      const result = await db.select({
        id: novelSearchTerms.novelId, kind: novelSearchTerms.kind, term: novelSearchTerms.term,
      }).from(novelSearchTerms)
        .where(inArray(novelSearchTerms.novelId, projected.map(row => row.id))).limit(MAX_CATEGORY_LINKS + 1);
      if (result.length > MAX_CATEGORY_LINKS) {
        throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Novel search terms exceed capacity" });
      }
      for (const row of result) {
        const entry = terms.get(row.id) ?? [];
        entry.push({ kind: row.kind, term: row.term });
        terms.set(row.id, entry);
      }
    }

    const ranked = rankNovelSearch(projected.map(row => ({
      ...row, categories: names.get(row.id) ?? [], terms: terms.get(row.id),
    })), parsed, input.sort, allowTypo);
    const offset = (input.page - 1) * input.pageSize;
    const selected = ranked.slice(offset, offset + input.pageSize + 1);
    if (!selected.length) return { items: [], hasNextPage: false };
    // Recheck visibility and filters on emitted IDs. Never return fields used
    // only by the internal ranker or cache visibility across requests.
    const cards = await db.select({
      id: novels.id, title: novels.title, slug: novels.slug, coverImageUrl: novels.coverImageUrl,
      storyStatus: novels.storyStatus, createdAt: novels.createdAt, updatedAt: novels.updatedAt,
      freeEpisodeCount: free,
    }).from(novels).where(and(visible, inArray(novels.id, selected.map(row => row.id))));
    const byId = new Map(cards.map(card => [card.id, card]));
    const ordered = selected.flatMap(hit => {
      const card = byId.get(hit.id);
      return card ? [{ ...card, freeEpisodeCount: Number(card.freeEpisodeCount) || 0, matchReasons: hit.matchReasons }] : [];
    });
    return {
      items: await withPublishedEpisodeUpdateTime(ordered.slice(0, input.pageSize)),
      hasNextPage: ordered.length > input.pageSize || ranked.length > offset + selected.length,
    };
  } finally {
    activeSearches--;
  }
}

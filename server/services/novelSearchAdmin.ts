import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, count, eq } from "drizzle-orm";
import { z } from "zod";
import { novelSearchTerms, novels } from "../../drizzle/schema";
import { getDb } from "../db";
import { isDuplicateKeyError } from "../helpers/databaseErrorClassifier";
import { normalizeNovelSearchText } from "./novelSearchRanking";

const id = z.number().int().positive().max(2147483647);
const novel = z.object({ novelId: id });
export const searchTermListInput = novel.strict();
export const searchTermAddInput = novel.extend({
  kind: z.enum(["alias", "character", "universe", "theme"]),
  term: z.string().trim().min(2).max(100),
}).strict();
export const searchTermRemoveInput = novel.extend({ id }).strict();
const MAX_TERMS_PER_NOVEL = 32;

async function termsDb() {
  if (process.env.NOVEL_SEARCH_TERMS_ENABLED !== "1") throw new TRPCError({ code: "NOT_FOUND" });
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
  return db;
}

export async function listNovelSearchTerms({ novelId }: z.infer<typeof searchTermListInput>) {
  const db = await termsDb();
  return db.select({ id: novelSearchTerms.id, kind: novelSearchTerms.kind, term: novelSearchTerms.term })
    .from(novelSearchTerms).where(eq(novelSearchTerms.novelId, novelId)).orderBy(novelSearchTerms.id)
    .limit(MAX_TERMS_PER_NOVEL);
}

export async function addNovelSearchTerm(input: z.infer<typeof searchTermAddInput>) {
  const db = await termsDb();
  const normalized = normalizeNovelSearchText(input.term);
  if (Array.from(normalized).length < 2 || normalized.length > 160) throw new TRPCError({ code: "BAD_REQUEST" });
  const normalizedHash = createHash("sha256").update(normalized).digest("hex");
  try {
    return await db.transaction(async tx => {
      const [novel] = await tx.select({ id: novels.id }).from(novels).where(eq(novels.id, input.novelId)).for("update");
      if (!novel) throw new TRPCError({ code: "NOT_FOUND" });
      const [current] = await tx.select({ total: count() }).from(novelSearchTerms)
        .where(eq(novelSearchTerms.novelId, input.novelId));
      if (Number(current.total) >= MAX_TERMS_PER_NOVEL) throw new TRPCError({
        code: "PRECONDITION_FAILED", message: "Novel search term limit reached",
      });
      await tx.insert(novelSearchTerms).values({ ...input, normalizedHash });
      return { success: true as const };
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) throw new TRPCError({ code: "CONFLICT", message: "Novel search term already exists" });
    throw error;
  }
}

export async function removeNovelSearchTerm(input: z.infer<typeof searchTermRemoveInput>) {
  const db = await termsDb();
  await db.delete(novelSearchTerms).where(and(eq(novelSearchTerms.id, input.id), eq(novelSearchTerms.novelId, input.novelId)));
  return { success: true as const };
}

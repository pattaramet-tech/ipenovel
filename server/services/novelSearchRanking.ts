// IPE-SEARCH-02: ranking only over public catalog fields. No content or aliases.
export const SEARCH_MAX_QUERY_LENGTH = 100;
const MAX_NORMALIZED_QUERY_LENGTH = 160;
const MAX_QUERY_TOKENS = 12;
const words = new Intl.Segmenter("th", { granularity: "word" });
// Construct at runtime to preserve the repository-wide TypeScript target.
const separators = new RegExp("[^\\p{L}\\p{M}\\p{N}]+", "gu");

export function normalizeNovelSearchText(text: string): string {
  return text.normalize("NFKC").toLowerCase()
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, "")
    .replace(separators, " ").trim();
}

export function parseNovelSearchQuery(raw: string) {
  if (raw.length > SEARCH_MAX_QUERY_LENGTH) return null;
  const normalized = normalizeNovelSearchText(raw);
  if (!normalized || normalized.length > MAX_NORMALIZED_QUERY_LENGTH) return null;
  const tokens = Array.from(new Set(Array.from(words.segment(normalized))
    .filter(part => part.isWordLike).map(part => part.segment)));
  if (!tokens.length || tokens.length > MAX_QUERY_TOKENS) return null;
  return { normalized, tokens };
}

// One edit (insertion, deletion, replacement or adjacent transposition).
// Iterate code points so supplementary Han characters are not split.
export function oneSearchEdit(a: string[], b: string[]): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length > b.length) return oneSearchEdit(b, a);
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (i === a.length) return b.length === a.length + 1;
  if (a.length !== b.length) return a.slice(i).every((ch, j) => ch === b[i + j + 1]);
  if (a.slice(i + 1).every((ch, j) => ch === b[i + 1 + j])) return true;
  return a[i] === b[i + 1] && a[i + 1] === b[i]
    && a.slice(i + 2).every((ch, j) => ch === b[i + 2 + j]);
}

function fuzzyTitleOrAlias(query: string, value: string): boolean {
  const a = Array.from(query);
  const b = Array.from(value);
  for (let i = 0; i + a.length - 1 <= b.length; i++) {
    // Keep at least one of the first two aligned characters. Also permit
    // a leading insertion or deletion. No lexicon from paid content.
    if (b[i] !== a[0] && b[i + 1] !== a[1]
      && b[i] !== a[1] && b[i + 1] !== a[0]) continue;
    for (const count of [a.length - 1, a.length, a.length + 1]) {
      if (i + count <= b.length && oneSearchEdit(a, b.slice(i, i + count))) return true;
    }
  }
  return false;
}

export type NovelSearchTermKind = "alias" | "character" | "universe" | "theme";

type Reason = "title" | "slug" | "author" | "category" | "description" | "typo" | NovelSearchTermKind;
export interface PublicSearchDocument {
  id: number;
  createdAt: Date;
  title: string;
  slug: string;
  author: string | null;
  description: string | null;
  categories: readonly string[];
  terms?: readonly { kind: NovelSearchTermKind; term: string }[];
}

export function rankNovelSearch(
  documents: readonly PublicSearchDocument[],
  query: NonNullable<ReturnType<typeof parseNovelSearchQuery>>,
  sort: "relevance" | "new",
  allowTypo = false,
) {
  const ranked: { id: number; createdAt: Date; tier: number; score: number; matchReasons: Reason[] }[] = [];
  const term = query.normalized;
  for (const doc of documents) {
    const title = normalizeNovelSearchText(doc.title);
    const fields: [Reason, string, number][] = [
      ["title", title, 60],
      ["slug", normalizeNovelSearchText(doc.slug), 40],
      ["author", normalizeNovelSearchText(doc.author ?? ""), 30],
      ...doc.categories.map(value => ["category", normalizeNovelSearchText(value), 28] as [Reason, string, number]),
      ...(doc.terms ?? []).map(({kind, term}) => [kind, normalizeNovelSearchText(term), kind === "alias" ? 55 : 25] as [Reason, string, number]),
      ["description", normalizeNovelSearchText(doc.description ?? ""), 10],
    ];
    const reasons = new Set<Reason>();
    let score = 0;
    let all = true;
    for (const token of query.tokens) {
      let best = 0;
      for (const [reason, value, weight] of fields) {
        if (!value.includes(token)) continue;
        reasons.add(reason);
        best = Math.max(best, weight + (token === value ? 8 : 0));
      }
      if (!best) all = false;
      score += best;
    }
    const phrase = fields.filter(([, value]) => value.includes(term));
    if (!all && !phrase.length) continue;
    for (const [reason] of phrase) reasons.add(reason);
    const tier = title === term ? 6 : phrase.some(([kind, value]) => kind === "alias" && value === term) ? 5 : title.startsWith(term) ? 4 : title.includes(term) ? 3
      : phrase.some(([reason]) => reason !== "description") ? 2 : 1;
    ranked.push({ id: doc.id, createdAt: doc.createdAt, tier, score, matchReasons: Array.from(reasons) });
  }
  // Only use fuzzy when lexical results are empty. Never fuzzy-search synopsis,
  // characters or categories; reject short, numeric and highly ambiguous queries.
  const sized = Array.from(term);
  if (allowTypo && !ranked.length && sized.length >= 5 && sized.length <= 28
      && !term.includes(" ") && !/^[0-9]+$/.test(term)) {
    for (const doc of documents) {
      const candidates = [doc.title, ...(doc.terms ?? []).filter(x => x.kind === "alias").map(x => x.term)];
      if (candidates.some(value => fuzzyTitleOrAlias(term, normalizeNovelSearchText(value)))) {
        ranked.push({ id: doc.id, createdAt: doc.createdAt, tier: 0, score: 0, matchReasons: ["typo"] });
        if (ranked.length > 6) return [];
      }
    }
  }

  return ranked.sort((a, b) =>
    (sort === "relevance" ? b.tier - a.tier || b.score - a.score : 0)
      || b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id);
}

import { describe, expect, it } from "vitest";
import { normalizeNovelSearchText, parseNovelSearchQuery, rankNovelSearch, type PublicSearchDocument } from "./novelSearchRanking";

const doc = (id: number, title: string, data: Partial<PublicSearchDocument> = {}): PublicSearchDocument => ({
  id, title, slug: "fixture-" + id, author: null, description: null, categories: [],
  createdAt: new Date(Date.UTC(2025, 0, id)), ...data,
});
const rank = (q: string, docs: PublicSearchDocument[], sort: "relevance" | "new" = "relevance") =>
  rankNovelSearch(docs, parseNovelSearchQuery(q)!, sort).map(x => x.id);

describe("novel search relevance", () => {
  it("puts exact title first even when related rows are newer", () => {
    const docs = [doc(1, "Mirror City"), doc(2, "Mirror City Mage"), doc(3, "The Mirror City"),
      doc(4, "Other", { author: "Mirror City" }), doc(5, "Another", { description: "Mirror City" })];
    expect(rank("  MIRROR   CITY ", docs)).toEqual([1, 2, 3, 4, 5]);
    expect(rank("Mirror City", docs, "new")).toEqual([5, 4, 3, 2, 1]);
  });
  it("requires all tokens and permits them across fields", () => {
    const rows = [doc(1, "Cloud", { author: "Blade", categories: ["Cultivation"] }),
      doc(2, "Cloud Blade"), doc(3, "Cultivation Blade")];
    expect(rank("Cloud Blade cultivation", rows)).toEqual([1]);
  });
  it("handles equivalent Thai Sara Am without stripping Thai marks", () => {
    expect(normalizeNovelSearchText("\u0e19\u0e49\u0e33")).toBe(normalizeNovelSearchText("\u0e19\u0e49\u0e4d\u0e32"));
    expect(normalizeNovelSearchText("\u0e01\u0e48\u0e32")).not.toBe(normalizeNovelSearchText("\u0e01\u0e32"));
    expect(rank("\u0e19\u0e49\u0e4d\u0e32", [doc(1, "\u0e19\u0e49\u0e33")])).toEqual([1]);
  });
  it("bounds query work and keeps stable ties", () => {
    expect(parseNovelSearchQuery("%_\\")).toBeNull();
    expect(parseNovelSearchQuery("x".repeat(101))).toBeNull();
    expect(parseNovelSearchQuery("a b c d e f g h i j k l m")).toBeNull();
    const same = new Date(0);
    expect(rank("Sword", [doc(1, "Sword A", { createdAt: same }), doc(2, "Sword B", { createdAt: same })])).toEqual([2, 1]);
  });

  it("ranks curated aliases above title prefixes but below an exact title", () => {
    const docs = [doc(1, "Iron Wizard"), doc(2, "Iron Wizard Returns"),
      doc(3, "Different Title", { terms: [{kind: "alias", term: "Iron Wizard"}] })];
    expect(rank("Iron Wizard", docs)).toEqual([1, 3, 2]);
  });
  it("only offers bounded one-edit title/alias matches when lexical matches are absent", () => {
    const near = doc(1, "Mirror City");
    const q = parseNovelSearchQuery("Mirorr")!;
    expect(rankNovelSearch([near], q, "relevance", true)[0]?.matchReasons).toEqual(["typo"]);
    expect(rankNovelSearch([near], q, "relevance", false)).toEqual([]);
    expect(rankNovelSearch([near, doc(2, "Mirorr Exact")], q, "relevance", true).map(x => x.id)).toEqual([2]);
    expect(rankNovelSearch([doc(3, "Different", { description: "Mirror" })], q, "relevance", true)).toEqual([]);
    expect(rankNovelSearch([near], parseNovelSearchQuery("Miro")!, "relevance", true)).toEqual([]);
    expect(rankNovelSearch(Array.from({length: 7}, (_, i) => doc(i+1, "Mirror "+i)), q, "relevance", true)).toEqual([]);
  });
});

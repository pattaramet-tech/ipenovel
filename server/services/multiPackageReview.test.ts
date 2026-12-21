import { describe, expect, it } from "vitest";
import { planPackages, reviewVersion } from "./multiPackageReview";

const pack = (id: number, episodeNumber: string, archived = false) => ({
  id, episodeNumber, archived, title: "Original", isPublished: true,
  isFree: false, price: archived ? "9999" : "100", hasFile: true, updatedAt: new Date(0),
});
const row = (row: number, episodeNumber: string) => ({
  row, episodeNumber, matchedNovelId: 12, novelMatchStatus: "matched" as const,
  episodeTitle: "Imported", isPublished: true, isFree: false, price: "100", saleMode: "package" as const,
  content: "Story", contentLength: 5, contentFile: "file.txt", contentFormat: "plain_text" as const,
});
const old = [pack(5, "001 - 035")];
const incoming = [row(2, "1-50")];
const edits = { 2: { novelId: 12, episodeId: 5, title: "  ใหม่  " } };

describe("Multi-novel package planner", () => {
  it("normalizes exact matches, allows a new adjacent pack", () => {
    const plan = planPackages([row(2, "1–35"), row(3, "36-50")], old, "upsert");
    expect(plan[0].target?.id).toBe(5);
    expect(plan[1].target).toBeUndefined();
    expect(plan.every(p => !p.error)).toBe(true);
  });
  it("requires a choice, supports renaming, and respects create-only", () => {
    expect(planPackages(incoming, old, "upsert")[0].error).toBeTruthy();
    expect(planPackages(incoming, old, "upsert", edits)[0]).toMatchObject({ error: "", title: "ใหม่", target: { id: 5 } });
    expect(planPackages(incoming, old, "create_only", edits)[0].error).toBeTruthy();
  });
  it("refuses a target from another novel, an unrelated range, or a duplicate assignment", () => {
    for (const edit of [{ novelId: 13, episodeId: 5 }, { novelId: 12, episodeId: 7 }]) {
      expect(planPackages(incoming, [...old, pack(7, "80-90")], "upsert", { 2: edit })[0].error).toBeTruthy();
    }
    const plan = planPackages([row(2, "1-10"), row(3, "11-35")], old, "upsert", { ...edits, 3: edits[2] });
    expect(plan.every(p => p.error)).toBe(true);
  });
  it("keeps protected archives out of choices even for a direct override", () => {
    const archived = [pack(5, "1-35", true)];
    expect(planPackages(incoming, archived, "upsert")[0]).toMatchObject({ candidates: [], archivedMatches: 1, error: "" });
    expect(planPackages(incoming, archived, "upsert", edits)[0].error).toBeTruthy();
    expect(planPackages([row(2, "1-35")], archived, "upsert")[0].error).toBeTruthy();
  });
  it("rejects overlap with a neighbour left in place and within the same manifest", () => {
    expect(planPackages(incoming, [...old, pack(6, "36-85")], "upsert", edits)[0].error).toBeTruthy();
    expect(planPackages([...incoming, row(3, "50-100")], [], "upsert").every(p => p.error)).toBe(true);
  });
  it("does not guess between normalized duplicates", () => {
    const choices = [...old, pack(6, "1-35")];
    expect(planPackages([row(2, "1-35")], choices, "upsert")[0].error).toBeTruthy();
    expect(planPackages([row(2, "1-35")], choices, "upsert", edits)[0].error).toBe("");
  });
  it("binds the review to title, content, mode and existing records", () => {
    const original = reviewVersion(old, incoming, "upsert", edits);
    for (const changed of [
      reviewVersion(old, incoming, "upsert", undefined),
      reviewVersion(old, [{ ...incoming[0], content: "Other" }], "upsert", edits),
      reviewVersion([pack(5, "1-36")], incoming, "upsert", edits),
      reviewVersion(old, incoming, "create_only", edits),
    ]) expect(changed).not.toBe(original);
  });
});

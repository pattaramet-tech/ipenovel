import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";

// IPE-PLUGIN-001E-R1 - the continuity scan's engine limit, against the real
// Workspace services and a real database.
//
// Comparing chapter tabs for near-identical text grows with the square of
// the tab count and runs on the event loop, so a pack above
// CONTINUITY_ENGINE_MAX_PAIR_CHARS is compared one window per call. The
// contract under test (ticket section 2):
//
//   1. an answer never calls itself complete while text was left uncompared:
//      coverage says which window of how many it is and which comes next,
//   2. the agent can follow coverage.nextWindow to the last window,
//   3. the limit never drops a finding in silence: everything but the
//      near-identical comparison runs over the whole pack in every answer,
//      and the windows together compare every PAIR of chapter tabs exactly
//      once - the chain's near-identical findings are the full engine's,
//   4. a window is only valid for the draft it was cut for: a re-drafted
//      pack between two windows is refused, never answered with pairs
//      silently skipped,
//   5. what one window found is never cut behind a flood of the pack's own
//      errors.
//
// The budget is a server-side constant; the tests lower it through the
// service's engineBudgetPairChars (never a client input) so that a small
// fixture exercises the same windows a 100-chapter pack would get.

import {
  workspaceEditorialWorkItems,
  workspaceKanbanBoards,
  workspaceKanbanCards,
  workspaceNovels,
  workspaceWorkspaces,
} from "../../drizzle/schema";
import { getTestDb } from "../test-helpers/testDb";
import { createTestNovel, createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import { bindPublicationNovel, createWorkspace } from "../workspace/service";
import { createEditorialEpisodeWorkItem, updateEditorialEpisodeWorkItem } from "../workspace/editorialBoard.service";
import { importEditorialSource } from "../workspace/editorialDraft.service";
import type { EditorialSourcePayload } from "../workspace/editorialDraft.domain";
import {
  scanNovelContinuity,
  WorkspaceContinuityScanError,
  type ContinuityScanResult,
} from "../workspace/continuityScan.service";

type TabSpec = { sourceTabId: string; title: string; paragraphs: string[] };
type Finding = { findingKey: string; kind: string; severity: string; chapterNumbers: string[] };
/** What the service is asked for: a window of the chain, from a findings position, for a list of findings. */
type WindowRequest = NonNullable<Parameters<typeof scanNovelContinuity>[0]["window"]>;
type WindowScope = {
  kind: "window";
  index: number;
  count: number;
  chapters: { fromTabOrder: number; toTabOrder: number };
  comparedWith: { fromTabOrder: number; toTabOrder: number };
  tabCount: number;
  packTabCount: number;
};

/**
 * The sentences of one chapter, unlike those of every other chapter: 24
 * sentences of eight words, and every (chapter, sentence) pair has words of
 * its own, so two different chapters share no five-character run.
 */
function chapterSentences(chapter: number): string[] {
  return Array.from({ length: 24 }, (_, sentence) =>
    Array.from(
      { length: 8 },
      (_, word) => `${String.fromCharCode(97 + chapter)}${String.fromCharCode(97 + sentence)}${100 + word}`
    ).join(" ")
  );
}

/**
 * The chapter's text with one sentence replaced: 23 of 24 sentences in
 * common. The replacement's first letter (z downwards) is never a chapter's.
 */
function nearSentences(chapter: number, replaced: number): string[] {
  const sentences = chapterSentences(chapter);
  sentences[replaced] = Array.from(
    { length: 8 },
    (_, word) => `${String.fromCharCode(122 - chapter)}${String.fromCharCode(97 + replaced)}${100 + word}`
  ).join(" ");
  return sentences;
}

/** A chapter tab: its heading first, so the import derives the chapter number. */
function chapterTab(number: number, sentences: string[], sourceTabId = `limit-${number}`): TabSpec {
  const paragraphs = Array.from({ length: 4 }, (_, block) =>
    sentences.slice(block * 6, block * 6 + 6).join(" ")
  );
  return { sourceTabId, title: `บทที่ ${number}`, paragraphs: [`บทที่ ${number} การเดินทาง`, ...paragraphs] };
}

const pairKey = (left: number, right: number) => [String(left), String(right)].sort().join("|");

const createdUserIds: number[] = [];
const createdNovelIds: number[] = [];
const createdWorkspaceIds: number[] = [];

afterAll(async () => {
  const db = getTestDb();
  if (createdWorkspaceIds.length > 0) {
    const boardRows = await db
      .select({ boardId: workspaceKanbanBoards.id })
      .from(workspaceKanbanBoards)
      .where(inArray(workspaceKanbanBoards.workspaceId, createdWorkspaceIds));
    const boardIds = boardRows.map(row => row.boardId);
    if (boardIds.length > 0) {
      await db.delete(workspaceKanbanCards).where(inArray(workspaceKanbanCards.boardId, boardIds));
    }
    await db.delete(workspaceWorkspaces).where(inArray(workspaceWorkspaces.id, createdWorkspaceIds));
  }
  if (createdNovelIds.length > 0) {
    await deleteFixtures({ novelIds: [...createdNovelIds] });
  }
  if (createdUserIds.length > 0) {
    await deleteFixtures({ userIds: [...createdUserIds] });
  }
});

describe("continuity scan engine limit (001E-R1)", () => {
  let owner: TestUserFixture;
  let w1: number;
  let novelId: number;
  let packWindowed: number;
  let packFlood: number;

  // Chapter tabs are ~1,150 characters, so a pair of them reads ~2,300.
  /** Two or three chapters per window against the ten comparable tabs of the first pack. */
  const SMALL_BUDGET = 40_000;
  /** One chapter per window against the three comparable tabs of the second pack. */
  const ONE_ROW_BUDGET = 8_000;

  async function createPack(bindingId: number, episodeNumber: string, tabs: TabSpec[]) {
    const db = getTestDb();
    await createEditorialEpisodeWorkItem({
      actorUserId: owner.id,
      workspaceId: w1,
      workspaceNovelId: bindingId,
      episodeNumber,
      episodeTitle: `แพ็ก ${episodeNumber}`,
      price: "45.00",
      isFree: false,
    });
    // The pack just created is the newest work item of the binding.
    const rows = await db
      .select({ id: workspaceEditorialWorkItems.id })
      .from(workspaceEditorialWorkItems)
      .where(eq(workspaceEditorialWorkItems.workspaceNovelId, bindingId))
      .orderBy(workspaceEditorialWorkItems.id);
    const workItemId = rows[rows.length - 1]!.id;
    const revision = uniqueTestTag("rev");
    const payload: EditorialSourcePayload = {
      sourceKind: "uploaded_file",
      sourceKey: `uploaded-file:${revision}`,
      mimeType: "text/plain",
      title: "001e-r1-engine-limit.txt",
      revisionKey: revision,
      tabs: tabs.map((tab, index) => ({
        sourceTabId: tab.sourceTabId,
        tabOrder: index,
        title: tab.title,
        paragraphs: tab.paragraphs,
      })),
    };
    await importEditorialSource({ actorUserId: owner.id, workspaceId: w1, workItemId, payload });
    return workItemId;
  }

  beforeAll(async () => {
    owner = await createTestUser({ role: "admin", name: "Engine limit owner" });
    createdUserIds.push(owner.id);
    const db = getTestDb();
    const created = await createWorkspace(owner.id, `Engine limit ${uniqueTestTag("ws")}`);
    w1 = (created as unknown as { workspaceId: number }).workspaceId ?? (created as { id: number }).id;
    createdWorkspaceIds.push(w1);
    const novel = await createTestNovel({ title: "นิยายทดสอบเพดานเอนจิน" });
    createdNovelIds.push(novel.id);
    await bindPublicationNovel({ actorUserId: owner.id, workspaceId: w1, novelId: novel.id });
    const [binding] = await db
      .select({ id: workspaceNovels.id })
      .from(workspaceNovels)
      .where(and(eq(workspaceNovels.workspaceId, w1), eq(workspaceNovels.novelId, novel.id)));
    novelId = novel.id;

    // Eleven chapter tabs, each unlike the others except where planted
    // (tabOrder = index):
    //   502 = 503 (tabs 3, 4)      identical text - a whole-pack finding
    //   510 (tab 10)               a heading and nothing else - a whole-pack finding
    //   500 ~ 501 (tabs 0, 1)      near-identical, neighbours
    //   504 ~ 505 (tabs 4, 5)      near-identical, neighbours
    //   507 ~ 508 (tabs 7, 8)      near-identical, neighbours
    //   506 ~ 509 (tabs 6, 9)      near-identical, three chapters apart
    const tabs = [
      chapterTab(500, chapterSentences(0)),
      chapterTab(501, nearSentences(0, 23), "limit-501"),
      chapterTab(502, chapterSentences(2)),
      chapterTab(503, chapterSentences(2), "limit-503"),
      chapterTab(504, chapterSentences(4)),
      chapterTab(505, nearSentences(4, 5), "limit-505"),
      chapterTab(506, chapterSentences(6)),
      chapterTab(507, chapterSentences(8)),
      chapterTab(508, nearSentences(8, 9), "limit-508"),
      chapterTab(509, nearSentences(6, 12), "limit-509"),
      { sourceTabId: "limit-510", title: "บทที่ 510", paragraphs: ["บทที่ 510 การเดินทาง", "จบตอน"] },
    ];
    for (const tab of tabs.slice(0, 10)) {
      // The fixture's own precondition: the budgets above mean what they say.
      expect(tab.paragraphs.join("").length, tab.sourceTabId).toBeGreaterThan(1_000);
      expect(tab.paragraphs.join("").length, tab.sourceTabId).toBeLessThan(1_200);
    }
    packWindowed = await createPack(binding!.id, "500-510", tabs);

    // Four chapter tabs against a 121-wide episode range: 117 missing
    // chapters and a tab-count mismatch - more errors than an answer holds.
    // The first window holds chapter 600 against the three after it, where
    // its near-identical partner 601 is.
    packFlood = await createPack(binding!.id, "600-720", [
      chapterTab(600, chapterSentences(10)),
      chapterTab(601, nearSentences(10, 3), "flood-601"),
      chapterTab(602, chapterSentences(11)),
      chapterTab(603, chapterSentences(12), "flood-603"),
    ]);
  });

  const scan = (packId: number, extra: { budget?: number; window?: WindowRequest } = {}) =>
    scanNovelContinuity({
      actorUserId: owner.id,
      workspaceId: w1,
      novelId,
      packId,
      accessPolicy: "plugin_read",
      ...(extra.budget === undefined ? {} : { engineBudgetPairChars: extra.budget }),
      ...(extra.window === undefined ? {} : { window: extra.window }),
    });

  const findingsOf = (result: ContinuityScanResult) => result.findings as Array<Finding>;
  const keyOf = (finding: Finding) => `${finding.kind}:${finding.chapterNumbers.slice().sort().join("|")}`;
  const keysOf = (result: ContinuityScanResult) => findingsOf(result).map(keyOf).sort();
  const nearPairs = (result: ContinuityScanResult) =>
    findingsOf(result)
      .filter(finding => finding.kind === "near_duplicate_content")
      .map(finding => finding.chapterNumbers.slice().sort().join("|"))
      .sort();
  const duplicateCheck = (result: ContinuityScanResult) =>
    result.coverage.checks.find(check => check.name === "duplicate_content")!;
  const scopeOf = (result: ContinuityScanResult) => result.coverage.scope as WindowScope;
  /** "row<column" for every pair of tabOrders a window compared: its chapters against the chapters after them, up to comparedWith. */
  const pairsOfScope = (scope: WindowScope) => {
    const pairs: string[] = [];
    for (let row = scope.chapters.fromTabOrder; row <= scope.chapters.toTabOrder; row += 1) {
      for (let column = Math.max(scope.comparedWith.fromTabOrder, row + 1); column <= scope.comparedWith.toTabOrder; column += 1) {
        pairs.push(`${row}<${column}`);
      }
    }
    return pairs;
  };

  /**
   * Walks a whole chain from its opening answer: one call per cursor it
   * names - every further page of findings, then every window - until none is left.
   */
  const walkChain = async (opening: ContinuityScanResult, packId: number, budget?: number) => {
    const answers: ContinuityScanResult[] = [opening];
    let next = opening.coverage.nextWindow;
    for (let guard = 0; guard < 40; guard += 1) {
      if (next === null) return answers;
      answers.push(await scan(packId, { budget, window: next }));
      next = answers[answers.length - 1]!.coverage.nextWindow;
    }
    throw new Error("the chain never ended");
  };

  it("one call that covers the whole pack is complete and equals the unbounded engine", async () => {
    const result = await scan(packWindowed);
    expect(result.analysis).toBe("engine");
    expect(result.coverage).toMatchObject({
      status: "complete",
      scope: { kind: "pack", tabCount: 11 },
      nextWindow: null,
    });
    expect(result.coverage.checks.map(check => [check.name, check.status])).toEqual([
      ["chapter_tab_shape", "ran"],
      ["pack_structure", "ran"],
      ["heading_sequence", "ran"],
      ["duplicate_content", "ran"],
      ["metadata_sequence", "ran"],
    ]);
    expect(result.coverage.checks.every(check => check.reason === null)).toBe(true);
    expect(nearPairs(result)).toEqual([pairKey(500, 501), pairKey(504, 505), pairKey(506, 509), pairKey(507, 508)]);
    expect(keysOf(result)).toEqual(expect.arrayContaining(["duplicate_content:502|503", "heading_only_tab:510"]));
    expect(result.findingsTruncated).toBe(false);
    expect(result.boundaries).toHaveLength(10);
  });

  it("above the budget the first answer is one window of a chain: partial, with the whole pack's other findings, and it names the next window", async () => {
    const full = await scan(packWindowed);
    const first = await scan(packWindowed, { budget: SMALL_BUDGET });
    expect(first.analysis).toBe("engine");
    expect(first.coverage.status).toBe("partial");
    expect(scopeOf(first)).toMatchObject({ kind: "window", index: 0, packTabCount: 11 });
    expect(scopeOf(first).count).toBeGreaterThan(2);
    // The chain is cut for this draft, and the next window is named.
    expect(first.packs[0]!.draftId).toBeGreaterThan(0);
    const draftId = first.packs[0]!.draftId ?? 0;
    expect(first.coverage.nextWindow).toEqual({ index: 1, draftId, offset: 0 });
    expect(duplicateCheck(first)).toMatchObject({ status: "partial" });
    expect(duplicateCheck(first).reason).toContain(`window 1 of ${scopeOf(first).count}`);
    expect(duplicateCheck(first).reason).toContain("Continue with the next window");
    expect(first.coverage.checks.filter(check => check.name !== "duplicate_content").map(check => check.status)).toEqual([
      "ran", "ran", "ran", "ran",
    ]);
    // This window already compared real pairs...
    expect(nearPairs(first).length).toBeGreaterThan(0);
    // ...and every whole-pack finding is in the answer.
    expect(keysOf(first).filter(key => !key.startsWith("near_duplicate_content:"))).toEqual(
      keysOf(full).filter(key => !key.startsWith("near_duplicate_content:"))
    );
  });

  it("following coverage.nextWindow to the end compares every pair of chapter tabs exactly once and finds what one call finds", async () => {
    const full = await scan(packWindowed);
    const answers = await walkChain(await scan(packWindowed, { budget: SMALL_BUDGET }), packWindowed, SMALL_BUDGET);

    // Every window once, in order, each naming the next; the last names none.
    const scopes = answers.map(scopeOf);
    const count = scopes[0]!.count;
    expect(scopes.map(scope => scope.index)).toEqual(Array.from({ length: count }, (_, index) => index));
    expect(scopes.every(scope => scope.count === count && scope.packTabCount === 11)).toBe(true);
    const wholePackKeys = keysOf(full).filter(key => !key.startsWith("near_duplicate_content:"));
    answers.forEach((answer, position) => {
      expect(answer.coverage.status).toBe("partial");
      const check = duplicateCheck(answer);
      expect(check.status).toBe("partial");
      if (position < answers.length - 1) {
        expect(answer.coverage.nextWindow).toEqual({ index: position + 1, draftId: answers[0]!.packs[0]!.draftId, offset: 0 });
        expect(check.reason).toContain("Continue with the next window");
      } else {
        expect(answer.coverage.nextWindow).toBeNull();
        expect(check.reason).toContain("This is the last window: with the windows before it, every pair of chapter tabs has been compared");
      }
      // The reading aid runs between the chapters the window compared with
      // the ones after them, and the chapter that follows.
      const scope = scopeOf(answer);
      const rows = scope.chapters.toTabOrder - scope.chapters.fromTabOrder + 1;
      expect(answer.boundaries).toHaveLength(Math.min(rows, 20));
      expect(answer.boundariesTruncated).toBe(false);
      if (position === 0) {
        // The answer that starts the scan holds every whole-pack finding next to its window's.
        expect(check.reason).toContain("Every other check ran over the whole pack in this answer.");
        expect(keysOf(answer).filter(key => !key.startsWith("near_duplicate_content:"))).toEqual(wholePackKeys);
        expect(answer.summary.errorCount).toBe(full.summary.errorCount);
      } else {
        // One that follows a cursor carries only what its window adds - a
        // long chain must not repeat the pack's errors in every answer.
        expect(check.reason).toContain("this answer carries only what its window adds");
        expect(keysOf(answer).every(key => key.startsWith("near_duplicate_content:"))).toBe(true);
        expect(answer.summary.findingCount).toBe(nearPairs(answer).length);
      }
      // A window's answer counts its own near-identical pairs, and only those.
      expect(answer.summary.counts.near_duplicate_content).toBe(nearPairs(answer).length);
    });

    // The windows tile the pairs of the pack: all 55, none twice.
    const pairs = scopes.flatMap(pairsOfScope);
    const every = Array.from({ length: 11 }, (_, row) =>
      Array.from({ length: 11 }, (_, column) => (column > row ? `${row}<${column}` : ""))
    ).flat().filter(Boolean);
    expect(new Set(pairs).size).toBe(pairs.length);
    expect(pairs.slice().sort()).toEqual(every.sort());

    // So the chain reports exactly the near-identical chapters one call does
    // - including 506 ~ 509, three chapters apart - each pair once.
    const seen = answers.flatMap(nearPairs);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.slice().sort()).toEqual(nearPairs(full));
    expect(seen.slice().sort()).toEqual([pairKey(500, 501), pairKey(504, 505), pairKey(506, 509), pairKey(507, 508)]);

    // Across the chain the reading aid covers every transition between
    // neighbouring chapters, once.
    const tabOrderOf = new Map(answers[0]!.chapters.map(chapter => [chapter.chapterId, chapter.tabOrder] as const));
    const transitions = new Set(
      answers.flatMap(answer => answer.boundaries.map(pair => `${tabOrderOf.get(pair.fromChapterId)}>${tabOrderOf.get(pair.toChapterId)}`))
    );
    expect(transitions).toEqual(new Set(Array.from({ length: 10 }, (_, index) => `${index}>${index + 1}`)));
  });

  it("a window belongs to the draft it was cut for: a re-drafted pack is a conflict, an unknown window is invalid", async () => {
    const first = await scan(packWindowed, { budget: SMALL_BUDGET });
    const draftId = first.coverage.nextWindow!.draftId;
    const count = scopeOf(first).count;

    await expect(scan(packWindowed, { budget: SMALL_BUDGET, window: { index: 1, draftId: draftId + 1 } })).rejects.toMatchObject({
      code: "WINDOW_CONFLICT",
    });
    await expect(scan(packWindowed, { budget: SMALL_BUDGET, window: { index: 1, draftId: draftId + 1 } })).rejects.toBeInstanceOf(
      WorkspaceContinuityScanError
    );
    // The draft wins over the number: after a re-draft no window of the old chain exists.
    await expect(scan(packWindowed, { budget: SMALL_BUDGET, window: { index: count + 5, draftId: draftId + 1 } })).rejects.toMatchObject({
      code: "WINDOW_CONFLICT",
    });
    for (const index of [count, count + 1, -1]) {
      await expect(scan(packWindowed, { budget: SMALL_BUDGET, window: { index, draftId } })).rejects.toMatchObject({
        code: "WINDOW_INVALID",
      });
    }
    // Any window of the chain can be run on its own, in any order.
    const third = await scan(packWindowed, { budget: SMALL_BUDGET, window: { index: 2, draftId } });
    expect(scopeOf(third)).toMatchObject({ kind: "window", index: 2, count });
    // A window asked for on a pack that fits one call costs nothing: the whole pack is compared.
    const whole = await scan(packWindowed, { window: { index: 0, draftId } });
    expect(whole.coverage).toMatchObject({ status: "complete", scope: { kind: "pack", tabCount: 11 }, nextWindow: null });
    expect(nearPairs(whole)).toEqual(nearPairs(await scan(packWindowed)));
  });

  it("a window's own findings are never cut behind a flood of the pack's errors - and the rest of the flood stays reachable", async () => {
    const first = await scan(packFlood, { budget: ONE_ROW_BUDGET });
    expect(scopeOf(first)).toMatchObject({ kind: "window", index: 0, count: 2, chapters: { fromTabOrder: 0, toTabOrder: 0 } });
    expect(first.findingsFrom).toBe(0);
    expect(first.findingsTruncated).toBe(true);
    expect(first.findings).toHaveLength(100);
    // 117 missing chapters, the tab-count mismatch and the pack-range finding.
    expect(first.summary.errorCount).toBeGreaterThan(100);
    // The pair the first window was asked about is on the first page, ahead of
    // the errors; the summary counts them all.
    expect(nearPairs(first)).toEqual([pairKey(600, 601)]);
    expect(first.findings.filter(finding => finding.severity === "error")).toHaveLength(99);
    expect(first.chaptersTruncated).toBe(false);

    // The cursor brings the rest of this answer first: the same window, counted
    // on from position 100, for the list of findings the page was cut from.
    expect(first.coverage.nextWindow).toMatchObject({ index: 0, draftId: first.packs[0]!.draftId, offset: 100 });
    expect(first.coverage.nextWindow!.tag).toMatch(/^[0-9a-f]{16}$/);
    const answers = await walkChain(first, packFlood, ONE_ROW_BUDGET);
    const pages = answers.filter(answer => scopeOf(answer).index === 0);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(pages.map(page => page.findingsFrom)).toEqual(pages.map((_, position) => position * 100));
    // Every finding of the first answer is listed exactly once...
    const keys = pages.flatMap(page => findingsOf(page).map(finding => finding.findingKey));
    expect(keys.length).toBe(first.summary.findingCount);
    expect(new Set(keys).size).toBe(keys.length);
    for (const page of pages) {
      // ...under the same summary, with the flag true exactly while something is left.
      expect(page.summary).toEqual(first.summary);
      expect(page.findingsTruncated).toBe(page.findingsFrom + page.findings.length < first.summary.findingCount);
    }
    // A further page repeats no reading aid.
    expect(pages.slice(1).every(page => page.boundaries.length === 0)).toBe(true);

    // Then the second window: the chapters after chapter 600, nothing
    // near-identical among them, and - an answer that follows a cursor - none
    // of the pack's errors again.
    const last = answers[answers.length - 1]!;
    expect(scopeOf(last)).toMatchObject({ kind: "window", index: 1, count: 2 });
    expect(last.coverage.nextWindow).toBeNull();
    expect(nearPairs(last)).toEqual([]);
    expect(last.findings).toEqual([]);
    expect(last.findingsTruncated).toBe(false);
    expect(last.summary.findingCount).toBe(0);
    expect(answers.map(answer => scopeOf(answer).index)).toEqual([...pages.map(() => 0), 1]);
  });

  it("a pack compared in one call with more findings than one page continues the same way", async () => {
    const first = await scan(packFlood);
    expect(first.coverage.status).toBe("complete");
    expect(first.findings).toHaveLength(100);
    expect(first.findingsTruncated).toBe(true);
    const draftId = first.packs[0]!.draftId!;
    const tag = first.coverage.nextWindow!.tag!;
    expect(first.coverage.nextWindow).toMatchObject({ index: 0, draftId, offset: 100 });

    const answers = await walkChain(first, packFlood);
    const keys = answers.flatMap(answer => findingsOf(answer).map(finding => finding.findingKey));
    expect(keys.length).toBe(first.summary.findingCount);
    expect(new Set(keys).size).toBe(keys.length);
    expect(answers.every(answer => answer.coverage.status === "complete")).toBe(true);
    expect(answers[answers.length - 1]!.coverage.nextWindow).toBeNull();

    // Such a pack has no second window, and no findings past the last one.
    await expect(scan(packFlood, { window: { index: 1, draftId } })).rejects.toMatchObject({ code: "WINDOW_INVALID" });
    await expect(
      scan(packFlood, { window: { index: 0, draftId, offset: first.summary.findingCount, tag } })
    ).rejects.toMatchObject({ code: "WINDOW_INVALID" });
  });

  it("a cursor is only a request: replaying it, or resuming the chain later, gives the same answer again", async () => {
    const first = await scan(packFlood, { budget: ONE_ROW_BUDGET });
    const draftId = first.packs[0]!.draftId!;
    const page = first.coverage.nextWindow!;
    expect(page).toMatchObject({ index: 0, draftId, offset: 100 });
    // A connection that drops is retried with the same cursor; two requests
    // in flight at once are the same request.
    const [once, twice] = await Promise.all([
      scan(packFlood, { budget: ONE_ROW_BUDGET, window: page }),
      scan(packFlood, { budget: ONE_ROW_BUDGET, window: page }),
    ]);
    expect(once).toEqual(twice);
    expect(once.findingsFrom).toBe(100);
    // Long after the chain was walked to its end, the same cursor resumes at
    // the same place, and the opening answer repeats too.
    await walkChain(first, packFlood, ONE_ROW_BUDGET);
    expect(await scan(packFlood, { budget: ONE_ROW_BUDGET, window: page })).toEqual(once);
    expect(await scan(packFlood, { budget: ONE_ROW_BUDGET })).toEqual(first);

    // Windows need no particular order either: the last one ends the chain wherever it is asked for.
    const windowed = await scan(packWindowed, { budget: SMALL_BUDGET });
    const windowedDraftId = windowed.packs[0]!.draftId!;
    const count = scopeOf(windowed).count;
    const ahead = await scan(packWindowed, { budget: SMALL_BUDGET, window: { index: count - 1, draftId: windowedDraftId } });
    expect(scopeOf(ahead).index).toBe(count - 1);
    expect(ahead.coverage.nextWindow).toBeNull();
  });

  // The scan runs again for every page and stores nothing, so a page asked
  // for from position 100 must be a slice of the list position 100 was
  // counted in. The cursor names that list, and the service checks it.
  it("a page is served only for the list of findings its cursor was cut for", async () => {
    const first = await scan(packFlood, { budget: ONE_ROW_BUDGET });
    const page = first.coverage.nextWindow!;
    expect(page).toMatchObject({ index: 0, draftId: first.packs[0]!.draftId, offset: 100 });
    expect(page.tag).toMatch(/^[0-9a-f]{16}$/);
    // The list it was cut from: served, as often as it is asked for.
    const again = await scan(packFlood, { budget: ONE_ROW_BUDGET, window: page });
    expect(again.findingsFrom).toBe(100);
    expect(await scan(packFlood, { budget: ONE_ROW_BUDGET, window: page })).toEqual(again);
    // Another list's tag, an edited tag or none at all: refused, never
    // re-sliced - the findings past position 100 would not be the page's.
    const edited = page.tag!.slice(0, 15) + (page.tag!.endsWith("0") ? "1" : "0");
    for (const tag of ["", "0000000000000000", "ffffffffffffffff", edited]) {
      await expect(scan(packFlood, { budget: ONE_ROW_BUDGET, window: { ...page, tag } })).rejects.toMatchObject({
        code: "WINDOW_CONFLICT",
      });
    }
    const unnamed: WindowRequest = { index: page.index, draftId: page.draftId, offset: page.offset };
    await expect(scan(packFlood, { budget: ONE_ROW_BUDGET, window: unnamed })).rejects.toMatchObject({
      code: "WINDOW_CONFLICT",
    });

    // Why the same draft is the same list today: the findings follow from the
    // draft, and a pack that has one keeps its episode range - the Workspace
    // refuses the edit rather than re-drafting.
    await expect(
      updateEditorialEpisodeWorkItem({
        actorUserId: owner.id,
        workspaceId: w1,
        workItemId: packFlood,
        episodeNumber: "600-721",
        episodeTitle: "แพ็ก 600-721",
      })
    ).rejects.toMatchObject({ code: "EDITORIAL_WORK_ITEM_CONFLICT" });
    expect(await scan(packFlood, { budget: ONE_ROW_BUDGET, window: page })).toEqual(again);
  });
});

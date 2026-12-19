// IPE-APP-HEAP-01-R1: the spreadsheet import's duplicate decision.
//
// AdminEpisodeImportPage used to read `(episodes || [])`: while the selected
// novel's episode list was loading, or after its query failed, or right after
// moving to another novel, every row of the file looked new and was sent to
// create again. These tests pin the rule that replaced it - no plan without a
// loaded list - and the behaviour of the three import modes, which did not change.
import { describe, expect, it } from "vitest";
import type { EpisodeIdentityRow, ParsedEpisode } from "./adminEpisodeImport";
import { createFileSelection, describeExistingEpisodes, planSpreadsheetImport, resolveExistingEpisodes } from "./adminEpisodeImport";

function row(overrides: Partial<EpisodeIdentityRow> = {}): EpisodeIdentityRow {
  return {
    id: 11,
    novelId: 5,
    episodeNumber: "001",
    title: "First",
    saleMode: "chapter",
    isPublished: true,
    isFree: true,
    price: "0.00",
    ...overrides,
  };
}

function parsed(overrides: Partial<ParsedEpisode> = {}): ParsedEpisode {
  return {
    episodeNumber: "001",
    episodeTitle: "First",
    price: "0",
    isFree: true,
    isPublished: true,
    content: "hello world",
    contentFormat: "plain_text",
    description: "desc A",
    fileUrl: "",
    sortOrder: 1,
    saleMode: "chapter",
    ...overrides,
  };
}

const FIRST = row();
const SECOND = row({ id: 12, episodeNumber: "002", title: "Second", isFree: false, price: "5.00" });

describe("IPE-APP-HEAP-01-R1 which list the import may match against", () => {
  it("no novel selected is its own state, not an empty list", () => {
    expect(resolveExistingEpisodes(undefined, { data: [FIRST], isError: false, isFetching: false })).toEqual({ status: "no-novel" });
  });

  it("a list that has not arrived yet is loading, whatever the query last returned", () => {
    expect(resolveExistingEpisodes(5, { data: undefined, isError: false, isFetching: true })).toEqual({ status: "loading" });
    expect(resolveExistingEpisodes(5, { data: undefined, isError: false, isFetching: false })).toEqual({ status: "loading" });
  });

  it("rows from an earlier visit that a refetch is replacing are not a list: they may predate the last import", () => {
    expect(resolveExistingEpisodes(5, { data: [FIRST], isError: false, isFetching: true })).toEqual({ status: "loading" });
  });

  it("a failed query is an error even though it still holds its last good rows", () => {
    expect(resolveExistingEpisodes(5, { data: [FIRST], isError: true, isFetching: false })).toEqual({ status: "error" });
  });

  it("a novel without episodes is ready and empty - which is not the same as not loaded", () => {
    expect(resolveExistingEpisodes(5, { data: [], isError: false, isFetching: false })).toEqual({ status: "ready", episodes: [] });
  });

  it("only the selected novel's rows are the list, whatever the query returned", () => {
    const foreign = row({ id: 99, novelId: 6, episodeNumber: "001" });
    expect(resolveExistingEpisodes(5, { data: [FIRST, SECOND, foreign], isError: false, isFetching: false })).toEqual({
      status: "ready",
      episodes: [FIRST, SECOND],
    });
  });

  it("says which state it is in, in that order: failed beats refetching", () => {
    expect(resolveExistingEpisodes(5, { data: [FIRST], isError: true, isFetching: true })).toEqual({ status: "error" });
    for (const status of ["no-novel", "loading", "error", "ready"] as const) {
      expect(describeExistingEpisodes(status === "ready" ? { status, episodes: [FIRST, SECOND] } : { status })).toBeTypeOf("string");
    }
    expect(describeExistingEpisodes({ status: "ready", episodes: [FIRST, SECOND] })).toContain("2 ตอน");
  });
});

describe("IPE-APP-HEAP-01-R1 no plan without a loaded list", () => {
  const modes = ["skip_duplicates", "create_only", "update_existing"] as const;

  it.each(modes)("%s: refuses while the list is loading, failed, or no novel is selected", (mode) => {
    for (const existing of [{ status: "loading" }, { status: "error" }, { status: "no-novel" }] as const) {
      const plan = planSpreadsheetImport({ novelId: 5, existing, parsed: [parsed(), parsed({ episodeNumber: "002" })], mode, allowBlankOverwrite: false });
      expect(plan).toEqual({ ok: false, reason: existing.status === "no-novel" ? "no-novel" : "episodes-not-loaded" });
    }
    expect(planSpreadsheetImport({ novelId: undefined, existing: { status: "ready", episodes: [] }, parsed: [parsed()], mode, allowBlankOverwrite: false })).toEqual({
      ok: false,
      reason: "no-novel",
    });
  });

  it("an empty novel is a valid list: every row is new", () => {
    const plan = planSpreadsheetImport({ novelId: 5, existing: { status: "ready", episodes: [] }, parsed: [parsed()], mode: "skip_duplicates", allowBlankOverwrite: false });
    expect(plan.ok && plan.steps.map((step) => step.action)).toEqual(["create"]);
  });

  it("a ready list that holds another novel's rows cannot exist, and would not match anyway", () => {
    // resolveExistingEpisodes drops them; the plan matches by number only within the list it is given.
    const plan = planSpreadsheetImport({
      novelId: 5,
      existing: resolveExistingEpisodes(5, { data: [row({ novelId: 6 })], isError: false, isFetching: false }),
      parsed: [parsed()],
      mode: "skip_duplicates",
      allowBlankOverwrite: false,
    });
    expect(plan.ok && plan.steps.map((step) => step.action)).toEqual(["create"]);
  });
});

describe("IPE-APP-HEAP-01-R1 Skip duplicate episodes", () => {
  it("skips a row whose number exists in the novel and creates the rest - in file order", () => {
    const plan = planSpreadsheetImport({
      novelId: 5,
      existing: { status: "ready", episodes: [FIRST, SECOND] },
      parsed: [parsed(), parsed({ episodeNumber: "003", episodeTitle: "Third", price: "7", isFree: false }), parsed({ episodeNumber: "002", episodeTitle: "Other title" })],
      mode: "skip_duplicates",
      allowBlankOverwrite: false,
    });

    expect(plan.ok && plan.steps.map((step) => step.action)).toEqual(["skip", "create", "skip"]);
    const [first, created, last] = plan.ok ? plan.steps : [];
    expect(first).toMatchObject({ action: "skip", existing: { id: 11 }, episode: { episodeNumber: "001" } });
    // The title in the file does not replace the existing episode's.
    expect(last).toMatchObject({ action: "skip", existing: { id: 12, title: "Second" } });
    // Exactly what the page always sent to admin.episodes.create.
    expect(created).toEqual({
      action: "create",
      episode: parsed({ episodeNumber: "003", episodeTitle: "Third", price: "7", isFree: false }),
      data: {
        novelId: 5,
        episodeNumber: "003",
        title: "Third",
        price: "7",
        isFree: false,
        content: "hello world",
        contentFormat: "plain_text",
        description: "desc A",
        fileUrl: "",
        isPublished: true,
        sortOrder: 1,
        saleMode: "chapter",
      },
    });
  });

  it("a create with no price sends \"0\", as before", () => {
    const plan = planSpreadsheetImport({ novelId: 5, existing: { status: "ready", episodes: [] }, parsed: [parsed({ price: "" })], mode: "skip_duplicates", allowBlankOverwrite: false });
    expect(plan.ok && plan.steps[0]).toMatchObject({ action: "create", data: { price: "0" } });
  });
});

describe("IPE-APP-HEAP-01-R1 Create only new episodes", () => {
  it("behaves like Skip duplicate: an existing number is left alone, never updated", () => {
    const plan = planSpreadsheetImport({
      novelId: 5,
      existing: { status: "ready", episodes: [FIRST, SECOND] },
      parsed: [parsed(), parsed({ episodeNumber: "003", episodeTitle: "Third" })],
      mode: "create_only",
      allowBlankOverwrite: true,
    });
    expect(plan.ok && plan.steps.map((step) => step.action)).toEqual(["skip", "create"]);
    expect(plan.ok && plan.steps.some((step) => step.action === "update")).toBe(false);
  });
});

describe("IPE-APP-HEAP-01-R1 Update existing episodes", () => {
  const plan = (episode: ParsedEpisode, allowBlankOverwrite: boolean) =>
    planSpreadsheetImport({ novelId: 5, existing: { status: "ready", episodes: [FIRST, SECOND] }, parsed: [episode], mode: "update_existing", allowBlankOverwrite });

  it("updates a row whose number exists, with every field the page sent before", () => {
    const result = plan(parsed({ episodeTitle: "Renamed", price: "3", isFree: false, content: "new text", contentFormat: "markdown", description: "new desc", fileUrl: "" }), false);
    expect(result.ok && result.steps[0]).toEqual({
      action: "update",
      episode: parsed({ episodeTitle: "Renamed", price: "3", isFree: false, content: "new text", contentFormat: "markdown", description: "new desc" }),
      existing: FIRST,
      data: {
        episodeId: 11,
        title: "Renamed",
        price: "3",
        isFree: false,
        isPublished: true,
        sortOrder: 1,
        saleMode: "chapter",
        content: "new text",
        contentFormat: "markdown",
        description: "new desc",
      },
    });
  });

  it("blank cells do not overwrite unless Allow blank values is on", () => {
    const blank = parsed({ content: "", contentFormat: "plain_text", description: "", fileUrl: "" });

    const kept = plan(blank, false);
    // No content / contentFormat / description / fileUrl key at all.
    expect(kept.ok && kept.steps[0].action === "update" && kept.steps[0].data).toEqual({
      episodeId: 11,
      title: "First",
      price: "0",
      isFree: true,
      isPublished: true,
      sortOrder: 1,
      saleMode: "chapter",
    });

    const overwritten = plan(blank, true);
    expect(overwritten.ok && overwritten.steps[0].action === "update" && overwritten.steps[0].data).toEqual({
      episodeId: 11,
      title: "First",
      price: "0",
      isFree: true,
      isPublished: true,
      sortOrder: 1,
      saleMode: "chapter",
      content: "",
      contentFormat: "plain_text",
      description: "",
      fileUrl: "",
    });
  });

  it("a row whose number does not exist is created, with the create payload", () => {
    const result = plan(parsed({ episodeNumber: "010 - 020", episodeTitle: "Pack", saleMode: "package", price: "99", isFree: false }), false);
    expect(result.ok && result.steps[0]).toMatchObject({
      action: "create",
      data: { novelId: 5, episodeNumber: "010 - 020", title: "Pack", saleMode: "package", price: "99", isFree: false },
    });
  });

  it("when the novel holds two rows with the same number, the first one is updated - as Array.find picked it", () => {
    const legacyDuplicate = row({ id: 90, title: "older duplicate" });
    const result = planSpreadsheetImport({
      novelId: 5,
      existing: { status: "ready", episodes: [legacyDuplicate, FIRST, SECOND] },
      parsed: [parsed()],
      mode: "update_existing",
      allowBlankOverwrite: false,
    });
    expect(result.ok && result.steps[0].action === "update" && result.steps[0].existing).toBe(legacyDuplicate);
    expect(result.ok && result.steps[0].action === "update" && result.steps[0].data).toMatchObject({ episodeId: 90 });
  });

  it("matching is by the number exactly as stored and written - no trimming or number parsing", () => {
    const result = planSpreadsheetImport({
      novelId: 5,
      existing: { status: "ready", episodes: [FIRST] },
      parsed: [parsed({ episodeNumber: "1" })],
      mode: "update_existing",
      allowBlankOverwrite: false,
    });
    expect(result.ok && result.steps[0].action).toBe("create");
  });
});

// IPE-APP-HEAP-01-R2: a job that finishes late must be able to tell whether
// the screen still shows the file it was started for.
describe("IPE-APP-HEAP-01-R2 which file the screen shows", () => {
  it("numbers the files in the order the screen starts showing them; only the last one is current", () => {
    const files = createFileSelection();
    const first = files.current();
    expect(files.isCurrent(first)).toBe(true);

    const second = files.select();
    expect(second).toBe(first + 1);
    expect(files.current()).toBe(second);
    expect(files.isCurrent(first)).toBe(false);
    expect(files.isCurrent(second)).toBe(true);
  });

  it("two sections count separately: a file picked on one does not retire the other's job", () => {
    const spreadsheet = createFileSelection();
    const zip = createFileSelection();
    const zipJob = zip.current();

    spreadsheet.select();
    spreadsheet.select();

    expect(zip.isCurrent(zipJob)).toBe(true);
    expect(spreadsheet.isCurrent(0)).toBe(false);
  });
});

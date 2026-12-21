// IPE-EXPORT-02 - source contract for the public novel detail page's sale
// tabs. The behavior is exercised in NovelDetailPageSaleTabs.test.ts (jsdom);
// these pins keep the retired mixed "ทั้งหมด" list from being reintroduced
// and the entitlement / upgrade wiring untouched by the tab split.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const page = readFileSync(path.join(root, "client/src/pages/NovelDetailPage.tsx"), "utf8").replace(/\r\n/g, "\n");

describe("IPE-EXPORT-02 novel detail sale tabs - source contract", () => {
  it("offers แพ็ก (default) and รายบท only - the mixed ทั้งหมด tab and its list are gone", () => {
    expect(page).toContain('useState<SaleTab>("package")');
    expect(page).toContain('type SaleTab = "package" | "chapter";');
    expect(page).toContain('data-testid="novel-detail-tab-package"');
    expect(page).toContain('data-testid="novel-detail-tab-chapter"');
    expect(page).not.toContain('setSaleType("all")');
    expect(page).not.toContain('"all" | "package"');
    expect(page).not.toContain("ทั้งหมด <span");
    expect(page).not.toContain("ขายแพ็ก <span");
  });

  it("decides which tabs exist on the unfiltered catalog and falls back to รายบท", () => {
    expect(page).toContain('const hasPackageRows = Array.isArray(episodes) && episodes.some(ep => ep?.saleMode === "package");');
    expect(page).toContain('const hasReaderRows = Array.isArray(episodes) && episodes.some(ep => ep?.saleMode === "chapter");');
    expect(page).toContain("{hasPackageRows && (");
    expect(page).toContain("{hasReaderRows && (");
    // Both kinds: the reader's choice, defaulting to แพ็ก. Chapter-only: รายบท.
    expect(page).toContain("? saleType : hasReaderRows ? \"chapter\" : \"package\";");
    // A search filters the OPEN tab only - it can never hide the other tab.
    expect(page).toContain("if (ep.saleMode !== activeSaleType) return true;");
  });

  it("keeps search and sort per tab", () => {
    expect(page).toContain("const [tabFilters, setTabFilters] = useState<Partial<Record<SaleTab, Filter>>>({});");
    expect(page).toContain("const tabFilter: Partial<Filter> = tabFilters[activeSaleType] ?? {};");
    expect(page).toContain('const searchTerm: string = tabFilter.searchTerm ?? "";');
    expect(page).toContain('const sortBy: SortOrder = tabFilter.sortBy ?? "episodeAsc";');
    // A novel change resets the reader's tab choice and both tabs' filters.
    expect(page).toContain("}, [validNovelId]);");
  });

  it("renders exactly one tab's rows under a single tabpanel", () => {
    expect(page).toContain('role="tablist"');
    expect(page).toContain('role="tabpanel"');
    expect(page).toContain("packageEpisodes.map(renderPackageEpisodeCard)");
    expect(page).toContain('renderEpisodeGroupAccordion(readerEpisodeGroups, "chapter", renderChapterEpisodeCard)');
    expect(page).toContain("visibleReaderEpisodes.map(renderChapterEpisodeCard)");
  });

  it("leaves the entitlement, upgrade and error wiring independent of the open tab", () => {
    expect(page).toContain("const visibleReaderEpisodes = filteredAndSortedEpisodes.readerEpisodes;");
    expect(page).toContain("ep?.hasPaidPurchase === true && ep?.isFree !== true");
    expect(page).toContain("paidReaderEpisodes.length > 0 && novel?.packageUpgradeEnabled === true");
    expect(page).toContain('episode.coveredByOwnedPackage === true');
    expect(page).toContain("ปลดล็อกผ่านแพ็ก");
    expect(page).toContain("โหลดรายการตอนที่เผยแพร่ไม่สำเร็จ");
    expect(page).toContain("Public commerce is one row per Episode Pack");
  });
});

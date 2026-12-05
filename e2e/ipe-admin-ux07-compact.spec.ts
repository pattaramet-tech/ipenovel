import { expect, test, type Page } from "@playwright/test";
const host = (() => { try { return new URL(process.env.E2E_BASE_URL ?? "").hostname; } catch { return ""; } })();

async function api(page: Page, events: { name: string; input: any }[], densityFixture = false) {
  await page.route("**/api/trpc/**", async route => {
    const req = route.request(), url = new URL(req.url()), batch = url.searchParams.get("batch") === "1";
    const raw = req.method() === "POST" ? req.postData() : url.searchParams.get("input");
    const decoded = JSON.parse(raw ?? "{}");
    const endpoints = decodeURIComponent(url.pathname.split("/api/trpc/")[1]).split(",");
    const data = endpoints.map((name, index) => {
      const input = (batch ? decoded[index]?.json : decoded.json) ?? {};
      events.push({ name, input });
      let value: unknown = null;
      if (name === "auth.me") value = { id: 1, role: "admin", name: "UX07 Test", email: "ux07@example.test", openId: "ux7fixture" };
      if (name === "auth.sessions.list") value = { readerSessionControls: false, sessions: [] };
      if (name === "admin.novels.list") value = [{ id: 7, title: "โยงนิยายทดสอบ" }];
      if (name === "admin.novels.managementPage") value = { novels: [{
        id: 7, title: "โยงนิยายทดสอบ", author: "นักเขียน", storyStatus: "ongoing",
        publicationStatus: "published", draftCount: 2, publishedCount: 3, episodeCount: 5, packageCount: 1,
      }], total: 1, totalPages: 1 };
      if (name === "admin.episodes.list") {
        const row = { novelId: 7, novelTitle: "โยงนิยายทดสอบ", saleMode: "chapter", price: "5.00", hasContent: true, splitOriginRanges: ["1-9"] };
        const a = { ...row, id: 8, episodeNumber: "2", title: "ร่างแรก", isPublished: false };
        const b = { ...row, id: 9, episodeNumber: "5", title: "ร่างถัดไป", isPublished: false };
        const c = { ...row, id: 10, episodeNumber: "3", title: "ตอนเผยแพร่", isPublished: true };
        const episodes = input.isPublished === true ? [c] : input.pageSize === 100 ? [a,b] : input.page === 2 ? [b] : [a];
        if (densityFixture) {
          const rows = Array.from({length: 24}, (_, i) => ({...row, id: i + 100, episodeNumber: String(i + 1), title: "Evidence chapter " + String(i + 1).padStart(2, "0"), isPublished: i % 4 !== 0, description: "Synthetic chapter fixture", wordCount: 1200}));
          return { result: { data: { json: { episodes: rows, total: rows.length, totalPages: 1 } } } };
        }
        value = { episodes, total: input.isPublished === true ? 1 : 2, totalPages: input.isPublished === true ? 1 : 2 };
      }
      if (name === "admin.episodes.compactPublishPreview") value = {
        action: input.action, planHash: "a".repeat(64), publishableCount: 1,
        items: (input.episodeIds as number[]).map(id => ({
          id, number: id === 8 ? "2" : "5", title: id === 8 ? "ร่างแรก" : "ร่างถัดไป",
          reason: id === 8 ? null : "no_content", currentPrice: "5.00",
        })),
      };
      if (name === "admin.episodes.compactPublishApply") value = { published: 1, items: [{id: 8}, {id: 9}] };
      return { result: { data: { json: value } } };
    });
    await route.fulfill({ json: batch ? data : data[0] });
  });
}

test.describe("@local-fixture UX07 compact catalog UI (mocked RPC)", () => {
  test.skip(host !== "localhost" && host !== "127.0.0.1", "Local targets only");

  test("draft counts link to scoped episodes and bulk writes wait for confirmation", async ({ page }) => {
    const events: { name: string; input: any }[] = [];
    await api(page, events);
    await page.goto("/admin/novels");
    await page.getByRole("button", { name: "ดู Draft โยงนิยายทดสอบ" }).click();
    await expect(page).toHaveURL(/\/admin\/episodes\/7\?status=draft/);
    await expect(page.getByRole("row", { name: /ร่างแรก/ })).toBeVisible();
    expect(events.some(x => x.name === "admin.episodes.list" && x.input.isPublished === false && x.input.novelId === 7)).toBe(true);
    await page.getByRole("button", { name: /เลือกทั้งหมดตามตัวกรอง/ }).click();
    await expect(page.getByRole("status").filter({ hasText: "เลือก 2 ตอน" })).toBeVisible();
    await page.getByRole("button", { name: "ตรวจตัวอย่าง", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(/ร่างถัดไป.*ไม่มีเนื้อหา/)).toBeVisible();
    expect(events.filter(x => x.name.endsWith("compactPublishApply"))).toHaveLength(0);
    await dialog.getByRole("button", { name: "ยืนยัน 1 ตอน" }).click();
    await expect(dialog).toHaveCount(0);
    expect(events.filter(x => x.name.endsWith("compactPublishApply"))[0].input).toMatchObject({ episodeIds: [8, 9], planHash: "a".repeat(64) });
  });

  test("mobile keeps the table scrollable; changing a filter drops the prior selection", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const events: { name: string; input: any }[] = [];
    await api(page, events);
    await page.goto("/admin/episodes?status=draft");
    const region = page.getByRole("region", { name: "ตารางตอน" });
    await expect(region).toBeVisible();
    expect(await region.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    await page.getByRole("checkbox", { name: "เลือกตอนทั้งหมดในหน้านี้" }).check();
    await expect(page.getByRole("status").filter({ hasText: "เลือก 1 ตอน" })).toBeVisible();
    await page.getByLabel("สถานะ", { exact: true }).selectOption("published");
    await expect(page.getByRole("row", { name: /ตอนเผยแพร่/ })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "เลือก 0 ตอน" })).toBeVisible();
  });
});

test("@local-fixture UX07 same-viewport density evidence", async ({ page }, testInfo) => {
  const baseline = process.env.UX07_BASELINE_URL;
  const ready = [baseline, process.env.E2E_BASE_URL].every(value => {
    try { return ["127.0.0.1", "localhost"].includes(new URL(value ?? "").hostname); } catch { return false; }
  });
  test.skip(!ready, "Two separate loopback builds required");
  await page.setViewportSize({ width: 1366, height: 850 });
  await api(page, [], true);
  const countVisible = async () => page.getByText(/^Evidence chapter \d+/).evaluateAll(elements => elements.filter(el => {
    const item = el.getBoundingClientRect();
    const scrollRegion = el.closest('[aria-label="ตารางตอน"]');
    const ceiling = scrollRegion?.getBoundingClientRect().top ?? 0;
    const floor = Math.min(scrollRegion?.getBoundingClientRect().bottom ?? innerHeight, innerHeight);
    return item.top >= Math.max(ceiling, 0) && item.bottom <= floor;
  }).length);
  await page.goto(new URL("/admin/episodes", baseline!).toString());
  await expect(page.getByText("Evidence chapter 01", {exact:true})).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("01-before-desktop.png"), animations: "disabled" });
  const before = await countVisible();
  await page.goto("/admin/episodes");
  await expect(page.getByText("Evidence chapter 01", {exact:true})).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("02-after-desktop.png"), animations: "disabled" });
  const after = await countVisible();
  console.log(JSON.stringify({ viewport: "1366x850", before, after }));
  expect(before).toBeGreaterThan(0);
  expect(after).toBeGreaterThanOrEqual(before * 2);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await expect(page.getByRole("region", { name: "ตารางตอน" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("03-after-mobile-dark.png"), animations: "disabled" });
});

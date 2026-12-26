import { chromium, devices, expect, test as base, webkit } from "@playwright/test";
import { e2eBaseUrl } from "./support/env";

// Local-only. The real catalog, router and React Query run against four fake
// pages, including a deliberately held response and the cached return trip.
for (const profile of ["Pixel 7", "iPhone 13", "iPad Mini", "Desktop Chrome"]) {
  const { defaultBrowserType, ...device } = devices[profile];
  const test = base.extend({
    page: async ({ baseURL }, use) => {
      const browser = await (defaultBrowserType === "webkit" ? webkit : chromium).launch();
      try {
        await use(await browser.newPage({ ...device, baseURL, serviceWorkers: "block" }));
      } finally {
        await browser.close();
      }
    },
  });
  test.describe(profile, () => {
    test.skip(!["localhost", "127.0.0.1"].includes(new URL(e2eBaseUrl).hostname), "Local fixture only");

    for (const query of ["sort=popular", "sort=new&filter=free&storyStatus=finished", "search=book"]) {
      test(`@local-fixture catalog scroll ${query}`, async ({ page }) => {
        const origin = new URL(e2eBaseUrl).origin;
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const requests: number[] = [];
        await page.route("**/*", async route => {
          const url = new URL(route.request().url());
          if (url.origin !== origin) return route.abort();
          if (!url.pathname.startsWith("/api/trpc/")) return route.continue();
          const input = JSON.parse(url.searchParams.get("input") ?? "{}");
          const methods = url.pathname.slice("/api/trpc/".length).split(",");
          const rows = await Promise.all(methods.map(async (method, i) => {
            let json: unknown = null;
            if (method === "novels.browse" || method === "novels.search") {
              const n = input[i]?.json?.page ?? 1;
              requests.push(n);
              if (n === 2) await held;
              const items = Array.from({ length: n === 4 ? 7 : 20 }, (_, j) => ({
                id: n * 100 + j, title: `Book ${n}-${j}`, storyStatus: "finished", freeEpisodeCount: 1,
              }));
              json = { items, hasNextPage: n < 4 };
            } else if (method === "categories.list" || method === "novels.suggest" || method === "novels.episodes") {
              json = [];
            } else if (method === "novels.detail") {
              json = { novel: { id: 110, title: "Book 1-10", storyStatus: "finished" }, tags: [] };
            }
            return { result: { data: { json } } };
          }));
          return route.fulfill({ json: url.searchParams.has("batch") ? rows : rows[0] });
        });
        await page.goto("/novels?" + query);
        const nav = page.getByRole("navigation", { name: "Pagination" });
        const next = nav.getByRole("button", { name: /ถัดไป|Next/ });
        const prev = nav.getByRole("button", { name: /ก่อนหน้า|Previous/ });
        const first = (n: number) => page.getByRole("heading", { name: `Book ${n}-0`, exact: true });
        await expect(first(1)).toBeVisible({ timeout: 20000 });
        await expect(prev).toBeDisabled();
        if (query === "sort=popular") {
          const card = page.getByRole("link", { name: /Book 1-10/ });
          await card.scrollIntoViewIfNeeded();
          const position = await page.evaluate(() => window.scrollY);
          expect(position).toBeGreaterThan(100);
          if (device.hasTouch) await card.tap();
          else await card.click();
          await expect(page).toHaveURL(/\/novels\/110$/);
          await expect(page.getByRole("heading", { level: 1 })).toContainText("Book 1-10");
          await page.goBack();
          await expect(first(1)).toBeVisible();
          await expect(card).toBeInViewport();
          await expect.poll(() => page.evaluate(() => window.scrollY)).toBeCloseTo(position, 0);
        }
        let current = 1;
        for (const n of [2, 3, 4, 3, 2, 1]) {
          const button = n > current ? next : prev;
          await button.scrollIntoViewIfNeeded();
          expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
          // Sample the first frame after the click so a gradual animation
          // cannot pass by eventually reaching zero.
          await button.evaluate(el => {
            el.addEventListener("click", () => {
              requestAnimationFrame(() => {
                document.documentElement.dataset.paginationY = String(window.scrollY);
              });
            }, { once: true });
            delete document.documentElement.dataset.paginationY;
          });
          if (device.hasTouch) await button.tap();
          else await button.click();
          try {
            await expect(page).toHaveURL(url => url.searchParams.get("page") === (n === 1 ? null : String(n)));
            if (current === 1) await expect.poll(() => requests).toContain(2);
            await expect(page.locator("html")).toHaveAttribute("data-pagination-y", "0", { timeout: 2000 });
          } finally {
            release();
          }
          await expect(first(n)).toBeVisible();
          await expect(nav).toContainText(new RegExp(`(หน้า|Page) ${n}`));
          await expect(page.getByRole("heading", { level: 1 })).toBeInViewport();
          expect(await page.evaluate(() => window.scrollY)).toBe(0);
          const params = new URL(page.url()).searchParams;
          expect(params.get("page")).toBe(n === 1 ? null : String(n));
          new URLSearchParams(query).forEach((v, k) => expect(params.get(k)).toBe(v));
          if (n === 4) await expect(next).toBeDisabled();
          current = n;
        }
        if (!query.includes("search")) expect(requests).toEqual([1, 2, 3, 4]);
      });
    }
  });
}

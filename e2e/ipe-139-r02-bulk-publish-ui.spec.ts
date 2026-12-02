import { test, expect, type Page } from "@playwright/test";

/**
 * IPE-139-R02 local-only browser tests for the bulk-publish UI wiring.
 * Every tRPC request is mocked in the browser (including auth.me); it
 * never authenticates against or mutates a real DB. This verifies the
 * four confirmation-dialog paths: Draft (default), Publish Immediately,
 * Publish Existing Package (already_split row), and Cancel Confirmation.
 */
const localOnly = (() => {
  try {
    const host = new URL(process.env.E2E_BASE_URL ?? "").hostname;
    return host === "127.0.0.1" || host === "localhost";
  } catch {
    return false;
  }
})();

const PLAN_HASH_A = "a".repeat(64);
const PUBLISH_HASH = "f".repeat(64);

const scanRows = [
  {
    packageEpisodeId: 100,
    novelId: 5,
    novelTitle: "เรื่องทดสอบ",
    createdAt: "2026-11-30T17:00:00.000Z",
    updatedAt: "2026-12-01T01:00:00.000Z",
    episodeNumber: "1 - 3",
    title: "แพ็กพร้อมแยก (Draft)",
    status: "splittable",
    chapterCount: 3,
    createCount: 3,
    keepCount: 0,
    conflictCount: 0,
    issueCodes: [] as string[],
  },
  {
    packageEpisodeId: 101,
    novelId: 5,
    novelTitle: "เรื่องทดสอบ",
    createdAt: "2026-11-30T17:00:00.000Z",
    updatedAt: "2026-12-01T01:00:00.000Z",
    episodeNumber: "5 - 7",
    title: "แพ็กที่แยกไปแล้ว",
    status: "already_split",
    chapterCount: 3,
    createCount: 0,
    keepCount: 3,
    conflictCount: 0,
    issueCodes: [] as string[],
  },
];

interface Captured {
  batchPreview: any[];
  batchApply: any[];
  publishPreview: any[];
  publishApply: any[];
}

async function mockAllApi(page: Page, captured: Captured, opts: { publishApplyResult?: any } = {}) {
  await page.route("**/api/trpc/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const procedures = decodeURIComponent(url.pathname).split("/api/trpc/")[1]?.split(",") ?? [];
    const batch = url.searchParams.get("batch") === "1";
    const raw = request.method() === "POST" ? request.postData() : url.searchParams.get("input");
    let inputs: Record<string, { json?: any }> = {};
    try {
      inputs = raw ? JSON.parse(raw) : {};
    } catch {
      inputs = {};
    }
    const payloads = procedures.map((proc, index) => {
      const input = batch ? (inputs[String(index)]?.json ?? {}) : (inputs as any)?.json ?? {};
      let data: unknown = null;
      if (proc === "auth.me") {
        data = { id: 9001, role: "admin", openId: "e2e-admin", name: "E2E Admin", email: "e2e@test", loginMethod: "test", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", lastSignedIn: null };
      } else if (proc === "admin.novels.list") {
        data = [];
      } else if (proc === "admin.episodes.packageSplitScanPage") {
        const rows = scanRows.filter(row => input.status === "all" || (input.status === "pending" ? row.status !== "already_split" : row.status === input.status));
        data = { rows, nextCursor: null, hasMore: false, inspected: scanRows.length };
      } else if (proc === "admin.episodes.packageSplitBatchPreview") {
        captured.batchPreview.push(input);
        data = {
          results: scanRows
            .filter((r) => r.status === "splittable" && input.packageEpisodeIds?.includes(r.packageEpisodeId))
            .map((r) => ({ packageEpisodeId: r.packageEpisodeId, status: "ready", planHash: PLAN_HASH_A, createCount: r.createCount, keepCount: r.keepCount, conflictCount: 0, warnings: [], issues: [] })),
          ready: 1,
          skipped: 0,
          blocked: 0,
        };
      } else if (proc === "admin.episodes.packageSplitBatchApply") {
        captured.batchApply.push(input);
        data = {
          results: input.items?.map(() => ({ packageEpisodeId: 100, outcome: "migrated", createdCount: 3, keptCount: 0 })) ?? [],
          migrated: input.items?.length ?? 0,
          skipped: 0,
          failed: 0,
        };
      } else if (proc === "admin.episodes.packageSplitPublishPreview") {
        captured.publishPreview.push(input);
        data = {
          packageEpisodeId: input.packageEpisodeId,
          novelId: 5,
          mappedCount: 3,
          unpublishedCount: 3,
          alreadyPublishedCount: 0,
          missingEpisodeCount: 0,
          planHash: PUBLISH_HASH,
          integrityErrors: [],
        };
      } else if (proc === "admin.episodes.packageSplitPublishChapters") {
        captured.publishApply.push(input);
        data = opts.publishApplyResult ?? {
          packageEpisodeId: input.packageEpisodeId,
          mappedCount: 3,
          published: 3,
          skipped: 0,
          errors: [],
          planHash: PUBLISH_HASH,
        };
      }
      return { result: { data: { json: data } } };
    });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(batch ? payloads : payloads[0]),
    });
  });
}

async function arriveAtPage(page: Page) {
  await page.goto("/admin/package-split-migration");
  await expect(page.getByRole("heading", { name: "Package Split Migration" })).toBeVisible();
}

async function fillPriceAndSelect(page: Page) {
  await page.locator("#migration-chapter-price").fill("5.00");
  await page.locator('input[aria-label="เลือกแพ็ก 100"]').check();
}

test.describe("IPE-139-R02 bulk publish UI wiring", () => {
  test.skip(!localOnly, "local-only (mocked tRPC)");

  test("Draft is the default: the publish selector starts on draft and the preview carries publish=false", async ({ page }) => {
    const captured: Captured = { batchPreview: [], batchApply: [], publishPreview: [], publishApply: [] };
    await mockAllApi(page, captured);
    await arriveAtPage(page);
    await fillPriceAndSelect(page);
    await expect(page.locator("#migration-publish-mode")).toHaveValue("draft");
    await page.getByRole("button", { name: "Dry Run / Preview" }).click();
    await expect(page.getByText("พร้อม 1 · ข้าม 0 · มีปัญหา 0")).toBeVisible();
    expect(captured.batchPreview.length).toBeGreaterThan(0);
    expect(captured.batchPreview[captured.batchPreview.length - 1].publish).toBe(false);
  });

  test("Publish Immediately: switching the selector sends publish=true to Preview and Apply", async ({ page }) => {
    const captured: Captured = { batchPreview: [], batchApply: [], publishPreview: [], publishApply: [] };
    await mockAllApi(page, captured);
    await arriveAtPage(page);
    await page.locator("#migration-publish-mode").selectOption("publish");
    await fillPriceAndSelect(page);
    await page.getByRole("button", { name: "Dry Run / Preview" }).click();
    await expect(page.getByText("พร้อม 1 · ข้าม 0 · มีปัญหา 0")).toBeVisible();
    expect(captured.batchPreview[captured.batchPreview.length - 1].publish).toBe(true);
    await expect(page.getByText(/เผยแพร่ทันที/)).toBeVisible();

    await page.locator("#migration-confirm").fill("MIGRATE_PACKAGES");
    await page.getByRole("button", { name: /ยืนยัน Migration 1 แพ็ก/ }).click();
    await expect(page.getByText("สำเร็จ 1 · ข้าม 0 · ล้มเหลว 0")).toBeVisible();
    expect(captured.batchApply.length).toBeGreaterThan(0);
    expect(captured.batchApply[captured.batchApply.length - 1].publish).toBe(true);
  });

  test("Publish Existing Package: the already_split button fetches counts, requires the typed confirmation, and shows the result card", async ({ page }) => {
    const captured: Captured = { batchPreview: [], batchApply: [], publishPreview: [], publishApply: [] };
    await mockAllApi(page, captured);
    await arriveAtPage(page);

    await page.locator("#package-migration-status").selectOption("already_split");
    const publishButton = page.getByRole("button", { name: "เผยแพร่บททั้งหมด" });
    await expect(publishButton).toBeVisible();
    await publishButton.click();

    // Playwright auto-accepts dialogs by default; we need to handle it.
    const dialogText = await page.waitForEvent("dialog").then((dialog) => {
      const text = dialog.message();
      dialog.accept("PUBLISH_PACKAGE_CHAPTERS");
      return text;
    });
    expect(dialogText).toContain("3 บท");
    expect(dialogText).toContain("PUBLISH_PACKAGE_CHAPTERS");

    await expect(page.getByText("ผลเผยแพร่บททั้งหมดล่าสุด")).toBeVisible();
    await expect(page.getByText(/เผยแพร่สำเร็จ 3 · ข้าม \(เผยแพร่อยู่แล้ว\) 0/)).toBeVisible();
    expect(captured.publishPreview.length).toBe(1);
    expect(captured.publishApply.length).toBe(1);
    expect(captured.publishApply[0].planHash).toBe(PUBLISH_HASH);
    expect(captured.publishApply[0].confirmation).toBe("PUBLISH_PACKAGE_CHAPTERS");
  });

  test("Cancel Confirmation: dismissing the prompt publishes nothing", async ({ page }) => {
    const captured: Captured = { batchPreview: [], batchApply: [], publishPreview: [], publishApply: [] };
    await mockAllApi(page, captured);
    await arriveAtPage(page);

    await page.locator("#package-migration-status").selectOption("already_split");
    const publishButton = page.getByRole("button", { name: "เผยแพร่บททั้งหมด" });
    await publishButton.click();

    await page.waitForEvent("dialog").then((dialog) => {
      dialog.dismiss(); // cancel
    });

    await page.waitForTimeout(300); // give any stray apply time to fire
    expect(captured.publishPreview.length).toBe(1); // counts were fetched
    expect(captured.publishApply.length).toBe(0); // but nothing was applied
    await expect(page.getByText("ผลเผยแพร่บททั้งหมดล่าสุด")).not.toBeVisible();
  });
});

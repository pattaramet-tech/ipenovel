import { expect, test, type Locator, type Page } from "@playwright/test";
const host = (() => { try { return new URL(process.env.E2E_BASE_URL ?? "").hostname; } catch { return ""; } })();
type Event = { name: string; input: any };
const sample = "บทที่ 351\n\nสายลมพัดผ่านภูเขาและทุ่งหญ้า\nตัวละครเริ่มเดินทางไปยังเมืองแห่งใหม่";
async function fixture(page: Page) {
  const events: Event[] = [];
  let actor = 41, version = 1, nextId = 9;
  const revision = () => version.toString(16).padStart(64, "0");
  const episodes = new Map<number, any>([[8, {
    id: 8, novelId: 7, episodeNumber: "350", novelTitle: "นิยายตัวอย่าง", title: "ร่างตอนที่ 350", description: "",
    price: "2.00", isFree: false, fileUrl: "", content: sample, contentFormat: "plain_text",
    saleMode: "chapter", isPublished: false, sortOrder: 0, editorRevision: revision(), hasContent: true,
  }]]);
  await page.route("**/api/trpc/**", async route => {
    const req = route.request(), url = new URL(req.url()), batch = url.searchParams.get("batch") === "1";
    const raw = req.method() === "POST" ? req.postData() : url.searchParams.get("input");
    const decoded = JSON.parse(raw ?? "{}");
    const names = decodeURIComponent(url.pathname.split("/api/trpc/")[1]).split(",");
    const data = names.map((name, index) => {
      const input = (batch ? decoded[index]?.json : decoded.json) ?? {};
      events.push({ name, input });
      let value: unknown = null;
      if (name === "auth.me") value = { id: actor, role: "author", name: "นักเขียนทดสอบ", email: "writer@example.test", openId: "writerfixture" };
      if (name === "auth.sessions.list") value = { readerSessionControls: false, sessions: [] };
      if (name === "admin.novels.list") value = [{ id: 7, title: "นิยายตัวอย่าง" }];
      if (name === "admin.episodes.nextNumber") value = { number: String(Math.max(0, ...[...episodes.values()].map(row => Number(row.episodeNumber))) + 1) };
      if (name === "admin.episodes.list") {
        const rows = [...episodes.values()].sort((a,b) => Number(b.episodeNumber) - Number(a.episodeNumber))
          .map(({ content, editorRevision, fileUrl, ...row }) => row);
        value = { episodes: rows.slice(0, input.pageSize ?? 50), total: rows.length, totalPages: 1 };
      }
      if (name === "admin.episodes.detail") value = episodes.get(input.episodeId);
      if (name === "admin.episodes.create") {
        const id = nextId++; version++;
        episodes.set(id, { ...input, id, editorRevision: revision(), novelTitle: "นิยายตัวอย่าง", hasContent: !!input.content });
        value = { id, editorRevision: revision() };
      }
      if (name === "admin.episodes.update") {
        const row = episodes.get(input.episodeId);
        if (input.expectedEditorRevision !== row?.editorRevision) {
          return { error: { json: { message: "ตอนนี้ถูกแก้ไขจากที่อื่น", code: -32009, data: { code: "CONFLICT", httpStatus: 409, path: name } } } };
        }
        version++;
        const { expectedEditorRevision, episodeId, ...patch } = input;
        episodes.set(episodeId, { ...row, ...patch, editorRevision: revision() });
        value = { success: true, editorRevision: revision() };
      }
      return { result: { data: { json: value } } };
    });
    await route.fulfill({ json: batch ? data : data[0] });
  });
  return {
    events, episodes,
    setActor: (id: number) => { actor = id; },
    externalEdit: (id: number) => { version++; episodes.set(id, { ...episodes.get(id), content: "ข้อความจากอีกแท็บ", editorRevision: revision() }); },
    writes: () => events.filter(e => /admin\.episodes\.(create|update)$/.test(e.name)),
  };
}

async function pasteLong(page: Page, target: Locator, text: string) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(value => navigator.clipboard.writeText(value), text);
  await target.focus();
  await page.keyboard.press("Control+A");
  const start = Date.now();
  await page.keyboard.press("Control+V");
  await expect.poll(() => target.evaluate(el => (el as HTMLTextAreaElement).value.length), { timeout: 10000 }).toBe(text.length);
  expect(await target.evaluate((el, expected) => (el as HTMLTextAreaElement).value === expected, text)).toBe(true);
  console.log("WRITER_PASTE_MS=" + (Date.now() - start) + " CHARS=" + text.length);
}

test.describe("@local-fixture IPE-WRITER-01", () => {
  test.skip(host !== "localhost" && host !== "127.0.0.1", "Local targets only");
  test("dual mode, long Thai content, save draft, autosave, publish and next episode", async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const api = await fixture(page);
    page.on("dialog", dialog => void dialog.accept());
    await page.goto("/admin/episodes/7");
    await page.getByRole("button", { name: "สร้างตอน", exact: true }).click();
    const studio = page.getByRole("region", { name: "Writer Studio" });
    await expect(studio).toBeVisible();
    await studio.getByRole("button", { name: "ใช้เลขตอนถัดไป: 351" }).click();
    await studio.getByLabel("ชื่อตอน", { exact: true }).fill("บทที่ 351 การเดินทาง");
    await studio.getByRole("button", { name: "ฟรี", exact: true }).click();
    const content = studio.getByRole("textbox", { name: "เนื้อหาตอน" });
    await content.fill(sample);
    await expect(studio.getByText(/77 ตัวอักษร/)).toBeVisible();
    await page.screenshot({ path: info.outputPath("01-writer-studio-desktop.png"), animations: "disabled", fullPage: true });
    const longText = sample.repeat(2000);
    expect(longText.length).toBeGreaterThan(100000);
    await pasteLong(page, content, longText);
    await studio.getByRole("button", { name: "สลับเป็นเพิ่มตอนด่วน" }).click();
    const quick = page.getByRole("dialog").getByRole("region", { name: "Quick Add" });
    expect(await quick.getByRole("textbox", { name: "เนื้อหาตอน" }).evaluate((el, expected) => (el as HTMLTextAreaElement).value === expected, longText)).toBe(true);
    await quick.getByRole("textbox", { name: "เนื้อหาตอน" }).fill(sample);
    await expect(quick.getByText(/77 ตัวอักษร/)).toBeVisible();
    await page.screenshot({ path: info.outputPath("02-quick-add-desktop.png"), animations: "disabled" });
    await quick.getByRole("button", { name: "เปิดหน้าเขียนเต็มจอ" }).click();
    await expect(content).toHaveValue(sample);
    await studio.getByRole("button", { name: "บันทึกแบบร่าง", exact: true }).click();
    await expect.poll(() => api.writes().length).toBe(1);
    expect(api.writes()[0].input).toMatchObject({ isPublished: false, isFree: true, episodeNumber: "351", content: sample, writerEditor: true });
    await expect(studio.getByRole("heading", { name: "แก้ไขตอน" })).toBeVisible();
    await pasteLong(page, content, longText);
    await expect.poll(() => api.writes().length, { timeout: 15000 }).toBe(2);
    expect(api.writes()[1].input).toMatchObject({ content: longText, expectedEditorRevision: expect.any(String) });
    expect(api.writes()[1].input.isPublished).not.toBe(true);
    await expect(studio.getByRole("status").filter({ hasText: /บันทึกแบบร่างอัตโนมัติแล้ว/ })).toBeVisible();
    await content.fill(sample);
    await studio.getByRole("button", { name: "ค้นหา/แทนที่" }).click();
    await studio.getByRole("textbox", { name: "ข้อความที่ค้นหา" }).fill("ภูเขา");
    await studio.getByRole("textbox", { name: "ข้อความแทนที่" }).fill("แม่น้ำ");
    await studio.getByRole("button", { name: "แทนที่ทั้งหมด" }).click();
    await expect(content).toHaveValue(sample.replace("ภูเขา","แม่น้ำ"));
    await studio.getByRole("button", { name: "Undo" }).click();
    await expect(content).toHaveValue(sample);
    await studio.getByRole("button", { name: "Redo" }).click();
    await expect(content).toHaveValue(sample.replace("ภูเขา","แม่น้ำ"));
    await studio.getByRole("button", { name: "ตัวอย่างหน้าอ่าน" }).click();
    await expect(studio.getByRole("article", { name: "ตัวอย่างหน้าอ่าน" })).toContainText("แม่น้ำ");
    await studio.getByRole("button", { name: "กลับไปเขียน" }).click();
    await studio.getByRole("button", { name: "เผยแพร่ทันที" }).click();
    await expect.poll(() => api.episodes.get(9)?.isPublished).toBe(true);
    await expect(studio.getByRole("button", { name: "บันทึกการแก้ไข" })).toBeVisible();
    await studio.getByRole("button", { name: "บันทึกและสร้างตอนถัดไป" }).click();
    await expect(studio.getByRole("heading", { name: "สร้างตอนใหม่" })).toBeVisible();
    await expect(content).toHaveValue("");
    await expect(studio.getByRole("button", { name: "ใช้เลขตอนถัดไป: 352" })).toBeVisible();
    expect(api.writes().filter(e => e.name.endsWith(".create"))).toHaveLength(1);
  });

  test("refresh recovery, account-scoped preferences, focus and mobile/tablet screenshots", async ({ page }, info) => {
    const api = await fixture(page);
    page.on("dialog", dialog => void dialog.accept());
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/admin/episodes/7");
    await page.getByRole("button", { name: "สร้างตอน", exact: true }).click();
    const studio = page.getByRole("region", { name: "Writer Studio" });
    await studio.getByLabel("ชื่อตอน", { exact: true }).fill("กู้คืนฉบับร่าง");
    await studio.getByRole("textbox", { name: "เนื้อหาตอน" }).fill(sample);
    await expect(studio.getByRole("status").filter({ hasText: /เก็บสำเนาในแท็บนี้แล้ว/ })).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: "สร้างตอน", exact: true }).click();
    await studio.getByRole("button", { name: "กู้คืนสำเนา" }).click();
    await expect(studio.getByLabel("ชื่อตอน", { exact: true })).toHaveValue("กู้คืนฉบับร่าง");
    await expect(studio.getByRole("textbox", { name: "เนื้อหาตอน" })).toHaveValue(sample);
    await studio.getByRole("button", { name: "โหมดจดจ่อ", exact: true }).click();
    await expect(page.locator("aside.fixed")).toHaveCount(0);
    await expect(studio.getByRole("heading", { name: "ข้อมูลตอน" })).toHaveCount(0);
    await expect(studio.getByText(/77 ตัวอักษร/)).toBeVisible();
    for (const [width,height,name] of [[768,1024,"tablet"],[390,844,"mobile"]] as const) {
      await page.setViewportSize({ width,height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("03-" + name + ".png"), animations: "disabled", fullPage: true });
    }
    await studio.getByRole("button", { name: "ออกจากโหมดจดจ่อ" }).click();
    await expect(studio.getByRole("heading", { name: "ข้อมูลตอน" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("04-mobile-normal.png"), animations: "disabled", fullPage: true });
    await studio.getByRole("button", { name: "สลับเป็นเพิ่มตอนด่วน" }).click();
    const quick = page.getByRole("dialog").getByRole("region", { name: "Quick Add" });
    await expect(quick.getByRole("textbox", { name: "เนื้อหาตอน" })).toHaveValue(sample);
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: "สร้างตอน", exact: true }).click();
    await expect(quick).toBeVisible();
    api.setActor(42);
    await page.reload();
    await page.getByRole("button", { name: "สร้างตอน", exact: true }).click();
    await expect(studio).toBeVisible();
    await expect(studio.getByRole("textbox", { name: "เนื้อหาตอน" })).toHaveValue("");
    await expect(studio.getByRole("button", { name: "กู้คืนสำเนา" })).toHaveCount(0);
    expect(api.writes()).toHaveLength(0);
  });

  test("stale editor conflict preserves unsaved text and never retries blindly", async ({ page }) => {
    const api = await fixture(page);
    page.on("dialog", dialog => void dialog.accept());
    await page.goto("/admin/episodes/7");
    await page.getByRole("button", { name: "แก้ไข ร่างตอนที่ 350" }).click();
    const studio = page.getByRole("region", { name: "Writer Studio" });
    const body = studio.getByRole("textbox", { name: "เนื้อหาตอน" });
    await expect(body).toHaveValue(sample);
    api.externalEdit(8);
    await body.fill("ฉบับของเรา\nไม่ควรสูญหาย");
    await expect(studio.getByRole("status").filter({ hasText: /ตอนนี้ถูกแก้ไขจากที่อื่น/ })).toBeVisible({ timeout: 15000 });
    await expect(body).toHaveValue("ฉบับของเรา\nไม่ควรสูญหาย");
    expect(api.episodes.get(8).content).toBe("ข้อความจากอีกแท็บ");
    expect(api.writes()).toHaveLength(1);
    await studio.getByRole("button", { name: "กลับรายการตอน" }).click();
    await page.getByRole("button", { name: "แก้ไข ร่างตอนที่ 350" }).click();
    await expect(studio.getByText(/ต้นฉบับเปลี่ยนจากสำเนา/)).toBeVisible();
    await expect(body).toHaveValue("ข้อความจากอีกแท็บ");
    await expect(studio.getByRole("button", { name: "เก็บสำเนาเป็นไฟล์ข้อความ" })).toBeVisible();
  });
});

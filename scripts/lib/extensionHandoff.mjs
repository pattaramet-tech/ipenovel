/**
 * Drives the real handoff extension (scripts/capture/ipenovel-session-handoff)
 * the way the Owner does - open its popup, press Send - so the whole path
 * extension -> loopback -> capture tool can run as a test. Only used by tests
 * and rehearsals; the capture tool itself never loads the extension.
 *
 * The browser here is a throwaway Chromium profile with the extension loaded,
 * standing in for the Owner's browser; the session cookie it holds is whatever
 * the caller seeds. No Google page is involved anywhere.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const DONE = /Sent\.|Not accepted|No IpeNovel session|Could not reach/;

/**
 * @returns {Promise<{ extensionId: string, target: string, status: string }>}
 */
export async function handOffWithExtension({
  extensionDir,
  origin,
  port,
  cookie,
  timeoutMs = 30_000,
}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ipe-handoff-ext-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: true,
    // The full Chromium, not the headless shell: extensions need it.
    channel: "chromium",
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
  });
  try {
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent("serviceworker", { timeout: timeoutMs });
    const extensionId = new URL(worker.url()).host;
    if (cookie) {
      // A cookie without an expiry is a browser-session cookie; real sessions carry one.
      await context.addCookies([
        {
          name: cookie.name,
          value: cookie.value,
          url: origin,
          ...(cookie.expiresAt ? { expires: cookie.expiresAt } : {}),
        },
      ]);
    }
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    await page.fill("#port", String(port));
    await page.dispatchEvent("#port", "change");
    await page.waitForFunction(
      () => !document.getElementById("send").disabled,
      undefined,
      { timeout: timeoutMs }
    );
    const target = (await page.textContent("#target")) ?? "";
    await page.click("#send");
    await page.waitForFunction(
      done => new RegExp(done).test(document.getElementById("status").textContent ?? ""),
      DONE.source,
      { timeout: timeoutMs }
    );
    return { extensionId, target, status: (await page.textContent("#status")) ?? "" };
  } finally {
    await context.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

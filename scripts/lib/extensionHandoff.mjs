/**
 * Drives the real handoff extension the way the Owner does - open its popup,
 * enter the pairing code, press the button - so the whole path extension ->
 * loopback -> capture tool can run as a test. Only used by tests and
 * rehearsals; the capture tool itself never loads the extension.
 *
 * The browser here is a throwaway Chromium profile with the extension
 * loaded, standing in for the Owner's browser; the session cookie it holds
 * is whatever the caller seeds. No Google page is involved anywhere.
 *
 * The shipped extension is pinned to the Production staging host
 * (target.js). For a test against a local server, `materializeExtension`
 * copies it into a temporary folder with the pinned target replaced - the
 * shipped folder is never modified.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const DONE = /Sent\.|Not accepted|No IpeNovel session|Could not reach|NOT verified|Refused|Enter the one-time pairing code|Unexpected answer/;

/** Copies the extension to `targetDir` with its pinned target replaced by the test's origin. */
export function materializeExtension({ sourceDir, targetDir, origin, cookieName = "app_session_id" }) {
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  for (const file of ["manifest.json", "background.js", "popup.html", "popup.css", "popup.js"]) {
    fs.copyFileSync(path.join(sourceDir, file), path.join(targetDir, file));
  }
  fs.writeFileSync(
    path.join(targetDir, "target.js"),
    [
      "// TEST COPY of scripts/capture/ipenovel-session-handoff/target.js - never shipped.",
      `export const TARGET = Object.freeze({ tool: "e2e-capture-auth", origin: ${JSON.stringify(origin)}, cookieName: ${JSON.stringify(cookieName)} });`,
      "",
    ].join("\n")
  );
  return targetDir;
}

/**
 * @returns {Promise<{ extensionId: string, target: string, status: string }>}
 */
export async function handOffWithExtension({
  extensionDir,
  origin,
  port,
  cookie,
  code = "",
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
    if (process.env.IPE_HANDOFF_DEBUG) {
      console.log(`[handoff-ext] port arg=${port} input after fill=${await page.inputValue("#port")}`);
    }
    await page.dispatchEvent("#port", "change");
    if (process.env.IPE_HANDOFF_DEBUG) {
      await new Promise(resolve => setTimeout(resolve, 1_000));
      console.log(`[handoff-ext] input 1s after change=${await page.inputValue("#port")} target=${JSON.stringify(await page.textContent("#target"))}`);
    }
    // Either the receiver's claim matches the pin (button enables) or the
    // popup refuses it outright (button stays disabled, #target says why).
    try {
      await page.waitForFunction(
        () =>
          !document.getElementById("send").disabled ||
          /Refused:/.test(document.getElementById("target").textContent ?? ""),
        undefined,
        { timeout: timeoutMs }
      );
    } catch (error) {
      // Diagnosis for a hung popup: what the popup ended up pointing at.
      const state = await page
        .evaluate(() => ({
          port: document.getElementById("port")?.value,
          target: document.getElementById("target")?.textContent,
        }))
        .catch(() => ({ port: "?", target: "?" }));
      throw new Error(
        `${error.message.split("\n")[0]} (popup port=${state.port} target=${JSON.stringify(state.target)})`
      );
    }
    const target = (await page.textContent("#target")) ?? "";
    if (/Refused:/.test(target)) {
      // The popup refused the receiver by its pinned target: nothing was sent.
      return { extensionId, target, status: "" };
    }
    await page.fill("#code", code);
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

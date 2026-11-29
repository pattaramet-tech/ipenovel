/**
 * IPE-140-R03 - the system-browser handoff of the capture tool.
 *
 * Google refuses to sign in inside a browser that automation controls
 * ("Browser or app may not be secure"), and the capture tool does not try to
 * get around that: no stealth plugin, no altered fingerprint, no debugging
 * port. The sign-in happens in the Owner's own browser, untouched. The only
 * thing that crosses from that browser to this tool is the IpeNovel session
 * cookie of the capture target, handed over by the unpacked extension in
 * scripts/capture/ipenovel-session-handoff over loopback.
 *
 * This module is the receiving end. It validates the one handed-over cookie,
 * turns it into a storageState and runs it through the same verified capture
 * step as before: auth.me, role, expiry, the page, and only then the write.
 * Nothing here logs or returns a cookie value.
 */
import { spawn } from "node:child_process";
import http from "node:http";
import process from "node:process";
import { chromium } from "@playwright/test";
import { captureVerifiedStorageState, SESSION_COOKIE_NAME } from "./storageStateSession.mjs";

export const DEFAULT_HANDOFF_PORT = 43127;
export const HANDOFF_TOOL_ID = "e2e-capture-auth";
const MAX_BODY_BYTES = 16 * 1024;
/** chrome.cookies sameSite naming -> Playwright storageState naming. */
const CHROME_SAME_SITE = Object.freeze({
  no_restriction: "None",
  lax: "Lax",
  strict: "Strict",
  unspecified: "Lax",
});
/** Session tokens are opaque to this tool; this only rules out junk and control characters. */
const COOKIE_VALUE = /^[A-Za-z0-9._~+/=-]{16,4096}$/;

/**
 * Turns the cookie the extension handed over into a storageState that holds
 * exactly that one cookie. Throws (with a message that never contains the
 * value) when it is not the session cookie of the capture target.
 */
export function handoffCookieToStorageState(payload, { baseURL, cookieName = SESSION_COOKIE_NAME }) {
  const host = new URL(baseURL).hostname.toLowerCase();
  const cookie = payload?.cookie;
  if (!cookie || typeof cookie !== "object" || Array.isArray(cookie)) {
    throw new Error("the handoff carried no cookie.");
  }
  if (cookie.name !== cookieName) {
    throw new Error(
      `the handoff carried a cookie named '${String(cookie.name).slice(0, 64)}' instead of ${cookieName}.`
    );
  }
  const domain = typeof cookie.domain === "string" ? cookie.domain.replace(/^\./, "").toLowerCase() : "";
  if (domain !== host) {
    throw new Error("the handed-over cookie belongs to another site than the capture target.");
  }
  if (typeof cookie.value !== "string" || !COOKIE_VALUE.test(cookie.value)) {
    throw new Error("the handed-over cookie value has an unexpected shape.");
  }
  const path = typeof cookie.path === "string" && cookie.path.startsWith("/") ? cookie.path : "/";
  const expires =
    cookie.session === true || typeof cookie.expirationDate !== "number"
      ? -1
      : Math.floor(cookie.expirationDate);
  return {
    cookies: [
      {
        name: cookieName,
        value: cookie.value,
        domain: host,
        path,
        expires,
        httpOnly: cookie.httpOnly === true,
        secure: cookie.secure === true,
        sameSite: CHROME_SAME_SITE[cookie.sameSite] ?? "Lax",
      },
    ],
    origins: [],
  };
}

function readBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    request.on("data", chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
        // Keep draining so the 413 answer can still be written; the
        // connection closes afterwards (connection: close).
        tooLarge = true;
        chunks.length = 0;
        reject(Object.assign(new Error("request body too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!tooLarge) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", () => {});
  });
}

/**
 * Starts the loopback receiver: GET /target says what is being captured,
 * POST /handoff takes the extension's JSON and hands it to `onHandoff`,
 * whose result ({ ok: true, ... } or { ok: false, message }) is answered as
 * JSON. Bound to 127.0.0.1 only, JSON only, one handoff at a time, no CORS.
 *
 * @returns {Promise<{ url: string, port: number, close: () => Promise<void> }>}
 */
export function startHandoffServer({
  port = DEFAULT_HANDOFF_PORT,
  origin,
  kind,
  cookieName = SESSION_COOKIE_NAME,
  onHandoff,
}) {
  if (typeof onHandoff !== "function") throw new Error("startHandoffServer needs onHandoff");
  const target = { tool: HANDOFF_TOOL_ID, origin, cookieName, kind };
  let queue = Promise.resolve();

  const server = http.createServer((request, response) => {
    const respond = (status, body) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
        connection: "close",
      });
      response.end(JSON.stringify(body));
    };
    const pathname = (request.url ?? "/").split("?")[0];
    if (request.method === "GET" && pathname === "/target") {
      respond(200, target);
      return;
    }
    if (pathname !== "/handoff") {
      respond(404, { ok: false, message: "not found" });
      return;
    }
    if (request.method !== "POST") {
      respond(405, { ok: false, message: "POST only" });
      return;
    }
    if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) {
      respond(415, { ok: false, message: "application/json only" });
      return;
    }
    readBody(request, MAX_BODY_BYTES)
      .then(body => {
        let payload;
        try {
          payload = JSON.parse(body);
        } catch {
          respond(400, { ok: false, message: "the body is not JSON" });
          return;
        }
        queue = queue.then(async () => {
          let result;
          try {
            result = await onHandoff(payload);
          } catch (error) {
            result = { ok: false, message: error?.message || String(error) };
          }
          respond(result.ok ? 200 : 409, result.ok ? result : { ok: false, message: String(result.message) });
        });
      })
      .catch(error => respond(error.statusCode ?? 500, { ok: false, message: error.message }));
  });

  return new Promise((resolve, reject) => {
    server.once("error", error => {
      reject(
        error.code === "EADDRINUSE"
          ? new Error(
              `port ${port} is already in use - is another capture running? Otherwise pass --handoff-port=<port>.`
            )
          : error
      );
    });
    server.listen(port, "127.0.0.1", () => {
      const actualPort = server.address().port;
      resolve({
        url: `http://127.0.0.1:${actualPort}`,
        port: actualPort,
        close: () =>
          new Promise(done => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

/** A one-shot signal for "the tool accepted a handoff" (or gave up / timed out). */
export function createLatch() {
  let settle;
  const promise = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  return {
    resolve: value => settle.resolve(value),
    reject: error => settle.reject(error),
    wait: (timeoutMs, message) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        promise.then(
          value => {
            clearTimeout(timer);
            resolve(value);
          },
          error => {
            clearTimeout(timer);
            reject(error);
          }
        );
      }),
  };
}

/** Opens the URL in the Owner's default browser - or in the executable given. No automation involved. */
export function openSystemBrowser(url, { browserPath } = {}) {
  if (!/^https?:$/.test(new URL(url).protocol)) {
    throw new Error("only http(s) URLs are opened.");
  }
  const platform = process.platform;
  const command = browserPath || (platform === "win32" ? "cmd" : platform === "darwin" ? "open" : "xdg-open");
  const args = browserPath
    ? [url]
    : platform === "win32"
      ? ["/c", "start", "", url]
      : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  // A missing opener is not fatal: the terminal tells the Owner the URL to open.
  child.on("error", () => {});
  child.unref();
}

/**
 * Runs the verified capture step on a handed-over cookie: validate it, load
 * it into a fresh Playwright browser context, verify the session and the
 * page, and only then write the state. Returns whatever
 * captureVerifiedStorageState returns.
 */
export async function captureFromHandoff({
  payload,
  baseURL,
  kind,
  statePath,
  label = "storage state",
  minRemainingMs = 0,
  launch = () => chromium.launch(),
}) {
  const storageState = handoffCookieToStorageState(payload, { baseURL });
  const browser = await launch();
  try {
    const context = await browser.newContext({ storageState });
    const page = await context.newPage();
    return await captureVerifiedStorageState({
      context,
      page,
      baseURL,
      kind,
      statePath,
      label,
      minRemainingMs,
    });
  } finally {
    await browser.close();
  }
}

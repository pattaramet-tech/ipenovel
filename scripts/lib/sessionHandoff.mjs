/**
 * IPE-140-R03 / IPE-140-R04 - the system-browser handoff of the capture
 * tool, paired once per handoff.
 *
 * Google refuses to sign in inside a browser that automation controls
 * ("Browser or app may not be secure"), and the capture tool does not try to
 * get around that: no stealth plugin, no altered fingerprint, no debugging
 * port. The sign-in happens in the Owner's own browser, untouched. The only
 * thing that crosses from that browser to this tool is the IpeNovel session
 * cookie of the capture target, handed over by the unpacked extension in
 * scripts/capture/ipenovel-session-handoff over loopback.
 *
 * Loopback alone does not make that safe: any local process can listen on
 * the port and call itself the capture tool. So the two sides pair first,
 * through the one channel a local impostor cannot read - the Owner's
 * terminal (IPE-140-R04):
 *
 *   1. the tool draws a one-time pairing code and prints it in the terminal;
 *   2. the Owner pastes it into the extension;
 *   3. the extension challenges the receiver, which must answer with an HMAC
 *      under a key derived from the code - an impostor cannot - and refuses
 *      to send anything unless the answer verifies;
 *   4. only then does the extension seal the cookie with AES-GCM under a key
 *      derived from the same code and send the ciphertext.
 *
 * The tool accepts a pairing once: replayed, expired, unknown or wrongly
 * sealed handoffs are refused, and a pairing is withdrawn after too many
 * bad attempts. Nothing here logs or returns a code or a cookie value.
 *
 * This module is the receiving end. After opening a sealed handoff it runs
 * the same verified capture step as before: auth.me, role, expiry, the page,
 * and only then the write.
 */
import { spawn } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import http from "node:http";
import process from "node:process";
import { chromium } from "@playwright/test";
import { captureVerifiedStorageState, SESSION_COOKIE_NAME } from "./storageStateSession.mjs";

export const DEFAULT_HANDOFF_PORT = 43127;
export const HANDOFF_TOOL_ID = "e2e-capture-auth";
/** Handoffs that are correctly sealed but not accepted (wrong account, ...) before the tool gives up. */
export const MAX_HANDOFFS = 3;
/** Wrongly sealed handoffs a pairing survives before it is withdrawn. */
export const MAX_INVALID_HANDOFFS = 5;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_CIPHERTEXT_BYTES = 8 * 1024;
const MAX_CIPHERTEXT_CHARS = Math.ceil((MAX_CIPHERTEXT_BYTES * 4) / 3) + 4;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const KDF_INFO = Object.freeze({
  enc: "ipenovel-handoff-enc",
  mac: "ipenovel-handoff-mac",
});
/** chrome.cookies sameSite naming -> Playwright storageState naming. */
const CHROME_SAME_SITE = Object.freeze({
  no_restriction: "None",
  lax: "Lax",
  strict: "Strict",
  unspecified: "Lax",
});
/** Session tokens are opaque to this tool; this only rules out junk and control characters. */
const COOKIE_VALUE = /^[A-Za-z0-9._~+/=-]{16,4096}$/;

const toBase64url = bytes => Buffer.from(bytes).toString("base64url");
function fromBase64url(text) {
  if (typeof text !== "string" || !BASE64URL.test(text)) {
    throw new Error("not base64url");
  }
  return Buffer.from(text, "base64url");
}

// --- pairing -----------------------------------------------------------------

/** What the Owner pastes: whitespace is the only thing tolerated. */
export function normalizePairingCode(text) {
  return String(text ?? "").replace(/\s+/g, "");
}

/**
 * A fresh one-time pairing: `id` and `expiresAt` are public, `secret` and
 * `code` exist only in the tool's memory and the Owner's terminal.
 * @returns {{ id: string, secret: Buffer, code: string, expiresAt: number }}
 */
export function createPairing({ ttlMs = 15 * 60_000, deadline = null, now = Date.now() } = {}) {
  const secret = randomBytes(16);
  return {
    id: toBase64url(randomBytes(12)),
    secret,
    code: toBase64url(secret),
    expiresAt: Math.min(deadline ?? Number.POSITIVE_INFINITY, now + ttlMs),
  };
}

/**
 * The two keys both sides derive from the pairing code: only a party holding
 * the code can seal a handoff, verify the tool's proof, or open one.
 * @returns {{ enc: Buffer, mac: Buffer }}
 */
export function deriveHandoffKeys(secret, pairingId) {
  const salt = fromBase64url(pairingId);
  return {
    enc: Buffer.from(hkdfSync("sha256", secret, salt, Buffer.from(KDF_INFO.enc), 32)),
    mac: Buffer.from(hkdfSync("sha256", secret, salt, Buffer.from(KDF_INFO.mac), 32)),
  };
}

/** The receiver's answer to the extension's challenge. */
export function pairingProof(macKey, challenge) {
  return createHmac("sha256", macKey).update(challenge).digest();
}

/** True only for the proof the holder of the code expects. */
export function proofMatches(macKey, challenge, proof) {
  const expected = pairingProof(macKey, challenge);
  return proof.length === expected.length && timingSafeEqual(expected, proof);
}

/** Seals a payload the way the extension does (AES-256-GCM, 12-byte IV). */
export function sealHandoff(encKey, payload, iv = randomBytes(12)) {
  const cipher = createCipheriv("aes-256-gcm", encKey, iv);
  const plaintext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), "utf8")),
    cipher.final(),
  ]);
  return {
    iv: toBase64url(iv),
    ciphertext: toBase64url(Buffer.concat([plaintext, cipher.getAuthTag()])),
  };
}

/** Opens a sealed handoff; throws when it was not sealed under the pairing's key. */
export function openHandoff(encKey, { iv, ciphertext }) {
  const ivBytes = fromBase64url(iv);
  const sealed = fromBase64url(ciphertext);
  if (ivBytes.length !== 12 || sealed.length < 17) throw new Error("not a sealed handoff");
  const decipher = createDecipheriv("aes-256-gcm", encKey, ivBytes);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const plaintext = Buffer.concat([
    decipher.update(sealed.subarray(0, sealed.length - 16)),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString("utf8"));
}

// --- the handed-over cookie ---------------------------------------------------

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

// --- the loopback receiver ----------------------------------------------------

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
 * Starts the loopback receiver. Bound to 127.0.0.1 only, JSON only, one
 * request at a time, no CORS.
 *
 *   GET  /pairing    what is being captured and which pairing is open (public)
 *   POST /challenge  the extension's challenge -> the tool's proof
 *   POST /handoff    the sealed cookie -> the capture result
 *
 * A pairing is consumed by the first handoff it opens. When that handoff is
 * not accepted (wrong account, ...), a new pairing is drawn and reported
 * through `onPairing`, up to `maxHandoffs` times; a pairing that survives
 * `maxInvalid` wrongly sealed handoffs is withdrawn and `onRevoked` runs.
 *
 * @returns {Promise<{ url: string, port: number, close: () => Promise<void>, reissue: () => void, stats: () => object }>}
 */
export function startHandoffServer({
  port = DEFAULT_HANDOFF_PORT,
  target,
  kind,
  cookieName = SESSION_COOKIE_NAME,
  onHandoff,
  onPairing = () => {},
  onRevoked = () => {},
  deadline = Date.now() + 15 * 60_000,
  ttlMs = 15 * 60_000,
  maxHandoffs = MAX_HANDOFFS,
  maxInvalid = MAX_INVALID_HANDOFFS,
  now = Date.now,
}) {
  if (typeof onHandoff !== "function") throw new Error("startHandoffServer needs onHandoff");
  let pairing = null;
  let consumed = null; // null | "used" | "revoked"
  let invalid = 0;
  let handoffs = 0;
  let challenges = 0;
  const stats = () => ({
    pairingId: pairing.id,
    consumed,
    invalid,
    handoffs,
    challenges,
  });
  const publicPairing = () => ({
    tool: HANDOFF_TOOL_ID,
    pairingId: pairing.id,
    target,
    kind,
    cookieName,
    expiresAt: pairing.expiresAt,
  });
  const rotate = () => {
    pairing = createPairing({ ttlMs, deadline, now: now() });
    consumed = null;
    invalid = 0;
    onPairing(pairing);
  };
  rotate();

  /** null when the pairing may be used, otherwise the refusal reason. */
  const refusal = pairingId => {
    if (typeof pairingId !== "string" || pairingId !== pairing.id) return "pairing_unknown";
    if (now() >= pairing.expiresAt) return "pairing_expired";
    if (consumed === "revoked") return "pairing_revoked";
    if (consumed === "used") return "pairing_used";
    return null;
  };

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
    if (request.method === "GET" && pathname === "/pairing") {
      respond(200, publicPairing());
      return;
    }
    if (pathname !== "/challenge" && pathname !== "/handoff") {
      respond(404, { ok: false, reason: "not_found" });
      return;
    }
    if (request.method !== "POST") {
      respond(405, { ok: false, reason: "post_only" });
      return;
    }
    if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) {
      respond(415, { ok: false, reason: "json_only" });
      return;
    }
    readBody(request, MAX_BODY_BYTES)
      .then(body => {
        let message;
        try {
          message = JSON.parse(body);
        } catch {
          respond(400, { ok: false, reason: "not_json" });
          return;
        }
        queue = queue.then(async () => {
          // From here on every step runs one request at a time, so a pairing
          // cannot be used twice in a race.
          const refused = refusal(message?.pairingId);
          if (refused) {
            respond(403, { ok: false, reason: refused });
            return;
          }
          const { enc, mac } = deriveHandoffKeys(pairing.secret, pairing.id);
          if (pathname === "/challenge") {
            let challenge;
            try {
              challenge = fromBase64url(message.challenge);
            } catch {
              respond(400, { ok: false, reason: "bad_challenge" });
              return;
            }
            if (challenge.length !== 16) {
              respond(400, { ok: false, reason: "bad_challenge" });
              return;
            }
            challenges += 1;
            respond(200, { proof: toBase64url(pairingProof(mac, challenge)) });
            return;
          }
          let payload;
          try {
            if (typeof message.ciphertext !== "string" || message.ciphertext.length > MAX_CIPHERTEXT_CHARS) {
              throw new Error("too large");
            }
            payload = openHandoff(enc, message);
          } catch {
            // Not sealed under this pairing's key: a wrong code, or an impostor.
            invalid += 1;
            if (invalid >= maxInvalid) {
              consumed = "revoked";
              respond(403, { ok: false, reason: "pairing_revoked" });
              onRevoked();
            } else {
              respond(403, { ok: false, reason: "pairing_invalid" });
            }
            return;
          }
          consumed = "used";
          handoffs += 1;
          let result;
          try {
            result = await onHandoff(payload);
          } catch (error) {
            result = { ok: false, message: error?.message || String(error) };
          }
          if (result.ok) {
            respond(200, result);
            return;
          }
          respond(409, { ok: false, message: String(result.message) });
          if (handoffs < maxHandoffs) rotate();
        });
      })
      .catch(error => respond(error.statusCode ?? 500, { ok: false, reason: error.message }));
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
        reissue: rotate,
        stats,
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
    resolve: () => settle.resolve(undefined),
    reject: error => settle.reject(error),
    wait: (timeoutMs, message) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        promise.then(
          () => {
            clearTimeout(timer);
            resolve(undefined);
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

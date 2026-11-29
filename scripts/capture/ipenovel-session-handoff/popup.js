// IpeNovel Session Handoff - popup.
//
// Hands exactly ONE cookie - the IpeNovel session of the site pinned in
// target.js - to the capture tool on loopback, and only after that tool has
// proved it holds the pairing code the Owner read from the terminal:
//
//   1. the Owner pastes the code;
//   2. the popup challenges the receiver; only the tool that drew the code
//      can answer (HMAC under a key derived from it);
//   3. until that answer verifies, no cookie is read and nothing is sent;
//   4. the cookie then leaves only sealed (AES-GCM under a key derived from
//      the same code), so an impostor on the port learns nothing.
//
// The manifest gives this extension access to the staging site and to
// 127.0.0.1 only, so no other site's cookies (Google's included) can be
// reached from here. Nothing is logged or displayed about any value.

import { TARGET } from "./target.js";

const DEFAULT_PORT = 43127;
const KDF_INFO = Object.freeze({ enc: "ipenovel-handoff-enc", mac: "ipenovel-handoff-mac" });
const encoder = new TextEncoder();

const portInput = document.getElementById("port");
const codeInput = document.getElementById("code");
const targetLine = document.getElementById("target");
const sendButton = document.getElementById("send");
const statusLine = document.getElementById("status");

const toolUrl = () => `http://127.0.0.1:${Number(portInput.value)}`;

function bytesToBase64url(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlToBytes(text) {
  const normalized = String(text).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function postJson(pathname, message) {
  const response = await fetch(`${toolUrl()}${pathname}`, {
    method: "POST",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(message),
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body: body ?? {} };
}

/** The two keys both sides derive from the pairing code. */
async function deriveKeys(code, pairingId) {
  const base = await crypto.subtle.importKey("raw", base64urlToBytes(code), "HKDF", false, [
    "deriveKey",
  ]);
  const salt = base64urlToBytes(pairingId);
  const params = info => ({ name: "HKDF", hash: "SHA-256", salt, info: encoder.encode(info) });
  return {
    enc: await crypto.subtle.deriveKey(
      params(KDF_INFO.enc),
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"]
    ),
    mac: await crypto.subtle.deriveKey(
      params(KDF_INFO.mac),
      base,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["verify"]
    ),
  };
}

/**
 * Asks the receiver what it is capturing. The answer is only compared with
 * the pinned target - never followed - and the button stays unusable for a
 * receiver that is not capturing exactly that.
 */
async function readPairing() {
  try {
    const response = await fetch(`${toolUrl()}/pairing`, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const pairing = await response.json();
    if (pairing?.tool !== TARGET.tool || typeof pairing.pairingId !== "string") {
      throw new Error("not a capture tool");
    }
    if (pairing.target !== TARGET.origin || pairing.cookieName !== TARGET.cookieName) {
      targetLine.textContent =
        `Refused: that program is set to capture ${pairing.target} (cookie ${pairing.cookieName}). ` +
        `This extension only hands over the ${TARGET.origin} session.`;
      return null;
    }
    targetLine.textContent =
      `A capture tool is listening for the ${TARGET.origin} session (role ${pairing.kind}). ` +
      `Nothing is sent until it proves it holds the pairing code.`;
    return pairing;
  } catch (error) {
    targetLine.textContent =
      `No capture tool is listening on port ${Number(portInput.value)} - start it first.` +
      (error.message && error.message !== "Failed to fetch" ? ` (${error.message})` : "");
    return null;
  }
}

/** True only for the proof the holder of the code expects. */
async function receiverProvesItself(keys, pairingId) {
  const challenge = crypto.getRandomValues(new Uint8Array(16));
  const reply = await postJson("/challenge", {
    pairingId,
    challenge: bytesToBase64url(challenge),
  });
  if (reply.status !== 200) {
    return { verified: false, reason: reply.body?.reason ?? `HTTP ${reply.status}` };
  }
  try {
    const verified = await crypto.subtle.verify(
      "HMAC",
      keys.mac,
      base64urlToBytes(reply.body.proof),
      challenge
    );
    return { verified, reason: verified ? "" : "wrong proof" };
  } catch {
    return { verified: false, reason: "no proof" };
  }
}

sendButton.addEventListener("click", async () => {
  statusLine.textContent = "";
  sendButton.disabled = true;
  let keys = null;
  try {
    const code = codeInput.value.replace(/\s+/g, "");
    if (code.length < 16) {
      statusLine.textContent =
        "Enter the one-time pairing code the capture tool printed in its terminal.";
      return;
    }
    const pairing = await readPairing();
    if (!pairing) return;
    try {
      keys = await deriveKeys(code, pairing.pairingId);
    } catch {
      statusLine.textContent = "That is not a pairing code.";
      return;
    }

    // 1. The receiver proves it holds this code. Until it does, no cookie is
    //    read and nothing is sent.
    const proof = await receiverProvesItself(keys, pairing.pairingId);
    if (!proof.verified) {
      keys = null;
      statusLine.textContent =
        "NOT verified: the program on this port is not the capture tool that printed this code " +
        `(wrong code, wrong port or an impostor: ${proof.reason}). Nothing was sent.`;
      return;
    }
    statusLine.textContent = "Capture tool verified. Sending the session…";

    // 2. Only now is the cookie read, for the pinned site and name only, and
    //    it leaves the browser sealed under the pairing's key.
    const cookie = await chrome.cookies.get({ url: `${TARGET.origin}/`, name: TARGET.cookieName });
    if (!cookie || !cookie.value) {
      statusLine.textContent = `No IpeNovel session was found on ${TARGET.origin}. Sign in there first, then press the button again.`;
      return;
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = encoder.encode(
      JSON.stringify({
        cookie: {
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path,
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
          sameSite: cookie.sameSite,
          session: cookie.session,
          expirationDate: cookie.expirationDate ?? null,
        },
      })
    );
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv }, keys.enc, plaintext)
    );
    keys = null;

    // 3. The sealed handoff. The pairing is spent with it, whatever comes back.
    const result = await postJson("/handoff", {
      pairingId: pairing.pairingId,
      iv: bytesToBase64url(iv),
      ciphertext: bytesToBase64url(ciphertext),
    });
    if (result.status === 200) {
      statusLine.textContent =
        `Sent. The capture tool verified the session: role ${result.body.role}, valid until ` +
        `${result.body.expiresAt ?? "the end of the browser session"}.`;
    } else if (result.status === 409) {
      statusLine.textContent =
        `Not accepted: ${result.body.message} The tool has drawn a new pairing code - enter it and press the button again.`;
    } else if (result.status === 403) {
      statusLine.textContent = `Refused by the capture tool (${result.body.reason}).`;
    } else {
      statusLine.textContent = `Unexpected answer from the capture tool (HTTP ${result.status}).`;
    }
  } catch (error) {
    statusLine.textContent = `Could not reach the capture tool: ${error.message}`;
  } finally {
    keys = null;
    codeInput.value = "";
    sendButton.disabled = false;
  }
});

portInput.addEventListener("change", () => {
  chrome.storage.local.set({ port: Number(portInput.value) });
  refreshTarget();
});

async function refreshTarget() {
  statusLine.textContent = "";
  sendButton.disabled = !(await readPairing());
}

chrome.storage.local.get({ port: DEFAULT_PORT }).then(({ port }) => {
  // The remembered port only pre-fills an empty field: whatever the user (or
  // the driver of a test) already typed must not be clobbered by the slower
  // storage load.
  if (!portInput.value) portInput.value = port;
  refreshTarget();
});

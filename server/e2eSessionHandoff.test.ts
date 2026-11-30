/**
 * IPE-140-R04 - the secure session handoff.
 *
 * Google refuses to sign in inside an automated browser, so the sign-in
 * happens in the Owner's own browser. Loopback alone would let any local
 * process claim to be the capture tool, so the two sides pair first through
 * the one channel an impostor cannot read - the Owner's terminal:
 *
 *   1. the tool draws a one-time pairing code and prints it;
 *   2. the extension challenges the receiver, which must answer with an HMAC
 *      under a key derived from the code (WebCrypto in the popup must agree
 *      with Node - proven by scripts/e2e-local-session-matrix.mjs, which
 *      drives the REAL extension);
 *   3. only then is the cookie read, and it leaves sealed (AES-256-GCM);
 *   4. the tool consumes the pairing with the first handoff it opens; a
 *      refused handoff rotates the code, a wrongly sealed one counts against
 *      the pairing and revokes it after five.
 *
 * These tests pin every refusal on the wire (fake receiver, invalid pairing,
 * replay, expiry, revocation), the crypto itself, and the extension's
 * pinning rules.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { HandoffResult } from "../scripts/lib/sessionHandoff.mjs";
import {
  createLatch,
  createPairing,
  DEFAULT_HANDOFF_PORT,
  deriveHandoffKeys,
  handoffCookieToStorageState,
  HANDOFF_TOOL_ID,
  MAX_HANDOFFS,
  MAX_INVALID_HANDOFFS,
  normalizePairingCode,
  openHandoff,
  openSystemBrowser,
  pairingProof,
  proofMatches,
  sealHandoff,
  startHandoffServer,
} from "../scripts/lib/sessionHandoff.mjs";
import { materializeExtension } from "../scripts/lib/extensionHandoff.mjs";

const repoRoot = path.resolve(__dirname, "..");
const STAGING = "https://production-staging.ipenovel.com";
const TOKEN = "eyJfixture.fixturepayload.fixturesignature0123456789";
const read = (relative: string) =>
  fs.readFileSync(path.join(repoRoot, relative), "utf8").replace(/\r\n/g, "\n");
/** Comments are stripped so that a sentence like "no stealth plugin" does not count as code. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const EXT_DIR = "scripts/capture/ipenovel-session-handoff";

const tempDirs: string[] = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipe-handoff-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** A free loopback port, released again for the caller to bind. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function stagingCookie(overrides: object = {}) {
  return {
    cookie: {
      name: "app_session_id",
      value: TOKEN,
      domain: "production-staging.ipenovel.com",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "no_restriction",
      session: false,
      expirationDate: 1_800_000_000.75,
      hostOnly: true,
      ...overrides,
    },
  };
}

describe("the pairing code", () => {
  it("is drawn fresh each time, tolerates whitespace when entered, and expires", () => {
    const first = createPairing();
    const second = createPairing();
    expect(first.id).not.toBe(second.id);
    expect(first.code).not.toBe(second.code);
    expect(normalizePairingCode(` ${first.code.slice(0, 8)}\r\n${first.code.slice(8)} `)).toBe(first.code);
    expect(first.code).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(first.expiresAt).toBeGreaterThan(Date.now());
    expect(createPairing({ ttlMs: 1_000 }).expiresAt - Date.now()).toBeLessThanOrEqual(1_000);
    // A deadline caps the lifetime.
    expect(createPairing({ ttlMs: 900_000, deadline: Date.now() + 60_000 }).expiresAt - Date.now()).toBeLessThanOrEqual(60_000);
  });

  it("derives the same keys from the code the Owner typed and different ones per pairing", () => {
    const pairing = createPairing();
    const fromSecret = deriveHandoffKeys(pairing.secret, pairing.id);
    const fromCode = deriveHandoffKeys(Buffer.from(pairing.code, "base64url"), pairing.id);
    expect(fromCode.enc.equals(fromSecret.enc)).toBe(true);
    expect(fromCode.mac.equals(fromSecret.mac)).toBe(true);
    const other = deriveHandoffKeys(pairing.secret, createPairing().id);
    expect(other.enc.equals(fromSecret.enc)).toBe(false);
    expect(other.mac.equals(fromSecret.mac)).toBe(false);
  });
});

describe("the receiver's proof and the sealed handoff", () => {
  const pairing = createPairing();
  const { enc, mac } = deriveHandoffKeys(pairing.secret, pairing.id);

  it("verifies only the proof of the code holder", () => {
    const challenge = randomBytes(16);
    expect(proofMatches(mac, challenge, pairingProof(mac, challenge))).toBe(true);
    expect(proofMatches(mac, challenge, pairingProof(mac, randomBytes(16)))).toBe(false);
    expect(proofMatches(mac, randomBytes(16), pairingProof(mac, challenge))).toBe(false);
    expect(proofMatches(randomBytes(32), challenge, pairingProof(mac, challenge))).toBe(false);
    expect(proofMatches(mac, challenge, randomBytes(15))).toBe(false);
  });

  it("opens a sealed handoff, and rejects a wrong key, tampering and junk", () => {
    const payload = stagingCookie();
    const sealed = sealHandoff(enc, payload, randomBytes(12));
    expect(openHandoff(enc, sealed)).toEqual(payload);
    expect(openHandoff(enc, sealHandoff(enc, payload))).toEqual(payload); // random IV
    expect(() => openHandoff(randomBytes(32), sealed)).toThrow();
    expect(() => openHandoff(enc, { iv: sealed.iv, ciphertext: `${sealed.ciphertext.slice(0, -4)}AAAA` })).toThrow();
    expect(() => openHandoff(enc, { iv: "short", ciphertext: sealed.ciphertext })).toThrow();
    expect(() => openHandoff(enc, { iv: sealed.iv, ciphertext: "***" })).toThrow(/not base64url/);
    // A handoff sealed for another pairing never opens.
    const otherKeys = deriveHandoffKeys(createPairing().secret, pairing.id);
    expect(() => openHandoff(otherKeys.enc, sealed)).toThrow();
  });
});

describe("the handed-over cookie becomes a storageState that holds exactly that cookie", () => {
  it("maps what Chrome reports to what Playwright stores", () => {
    const state = handoffCookieToStorageState(stagingCookie(), { baseURL: STAGING });
    expect(state).toEqual({
      cookies: [
        {
          name: "app_session_id",
          value: TOKEN,
          domain: "production-staging.ipenovel.com",
          path: "/",
          expires: 1_800_000_000,
          httpOnly: true,
          secure: true,
          sameSite: "None",
        },
      ],
      origins: [],
    });
  });

  it("keeps a browser-session cookie as one and names the other SameSite values Playwright's way", () => {
    const session = handoffCookieToStorageState(
      stagingCookie({ session: true, expirationDate: undefined }),
      { baseURL: STAGING }
    );
    expect(session.cookies[0]).toMatchObject({ expires: -1 });
    expect(
      handoffCookieToStorageState(stagingCookie({ sameSite: "lax" }), { baseURL: STAGING }).cookies[0].sameSite
    ).toBe("Lax");
    expect(
      handoffCookieToStorageState(stagingCookie({ sameSite: "strict" }), { baseURL: STAGING }).cookies[0].sameSite
    ).toBe("Strict");
    expect(
      handoffCookieToStorageState(stagingCookie({ sameSite: "unspecified" }), { baseURL: STAGING }).cookies[0].sameSite
    ).toBe("Lax");
    // A leading dot means the same site to Chrome.
    expect(
      handoffCookieToStorageState(stagingCookie({ domain: ".production-staging.ipenovel.com" }), { baseURL: STAGING })
        .cookies[0].domain
    ).toBe("production-staging.ipenovel.com");
  });

  it.each([
    ["no cookie", { cookie: undefined }],
    ["not an object", { cookie: "app_session_id=abc" }],
    ["an array", { cookie: [{ name: "app_session_id" }] }],
    ["another cookie name", stagingCookie({ name: "_ga" })],
    ["another site", stagingCookie({ domain: "accounts.google.com" })],
    ["a lookalike site", stagingCookie({ domain: "production-staging.ipenovel.com.evil.example" })],
    ["a value that is too short", stagingCookie({ value: "abc" })],
    ["a value with whitespace", stagingCookie({ value: `${TOKEN} ${TOKEN}` })],
    ["a value with a semicolon", stagingCookie({ value: `x${TOKEN};y` })],
    ["a value with a quote", stagingCookie({ value: `${TOKEN}"` })],
    ["a non-string value", stagingCookie({ value: 12345678901234567890 })],
  ])("refuses %s without ever repeating the value", (_label, payload) => {
    let message = "";
    try {
      handoffCookieToStorageState(payload, { baseURL: STAGING });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("fixturepayload");
    expect(message).not.toContain("fixturesignature");
  });
});

describe("the loopback receiver", () => {
  const servers: Awaited<ReturnType<typeof startHandoffServer>>[] = [];
  afterEach(async () => {
    while (servers.length) await servers.pop()!.close();
  });
  function start(
    options: {
      port?: number;
      kind?: "user" | "admin";
      onHandoff?: (payload: unknown) => HandoffResult | Promise<HandoffResult>;
      onPairing?: (pairing: { code: string; id: string; expiresAt: number }) => void;
      onRevoked?: () => void;
      deadline?: number;
      ttlMs?: number;
      maxHandoffs?: number;
      maxInvalid?: number;
      now?: () => number;
    } = {}
  ) {
    const calls: unknown[] = [];
    const ready = startHandoffServer({
      port: options.port ?? 0,
      target: STAGING,
      kind: options.kind ?? "user",
      deadline: options.deadline ?? Date.now() + 10 * 60_000,
      ttlMs: options.ttlMs ?? 15 * 60_000,
      maxHandoffs: options.maxHandoffs ?? MAX_HANDOFFS,
      maxInvalid: options.maxInvalid ?? MAX_INVALID_HANDOFFS,
      onPairing: options.onPairing,
      onRevoked: options.onRevoked,
      now: options.now,
      onHandoff: async payload => {
        calls.push(payload);
        return options.onHandoff
          ? options.onHandoff(payload)
          : ({ ok: true, role: "user", id: 7, expiresAt: null } satisfies HandoffResult);
      },
    }).then(server => {
      servers.push(server);
      return server;
    });
    return { ready, calls };
  }
  const post = (
    url: string,
    body: string,
    headers: Record<string, string> = { "content-type": "application/json" }
  ) => fetch(url, { method: "POST", headers, body });

  /** A sealed handoff message for the receiver's current pairing, using `keys`. */
  async function sealedFor(server: { url: string }, keys: { enc: Buffer }, payload: unknown) {
    const pairing = await (await fetch(`${server.url}/pairing`)).json();
    return { pairingId: pairing.pairingId as string, ...sealHandoff(keys.enc, payload) };
  }

  it("announces the pairing and what it captures, and never sends CORS headers", async () => {
    const onPairingPairings: Array<{ code: string; id: string }> = [];
    const { ready } = start({ onPairing: pairing => onPairingPairings.push(pairing) });
    const server = await ready;
    expect(onPairingPairings).toHaveLength(1);
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const response = await fetch(`${server.url}/pairing`, { headers: { origin: "https://evil.example" } });
    const pairing = (await response.json()) as Record<string, unknown>;
    expect(pairing.tool).toBe(HANDOFF_TOOL_ID);
    expect(pairing.target).toBe(STAGING);
    expect(pairing.cookieName).toBe("app_session_id");
    expect(pairing.pairingId).toBe(onPairingPairings[0].id);
    expect(typeof pairing.expiresAt).toBe("number");
    // A web page cannot read the answer: no CORS header is ever sent.
    for (const header of Array.from(response.headers.keys())) {
      expect(header.toLowerCase()).not.toMatch(/^access-control-/);
    }
    expect(response.headers.get("cache-control")).toBe("no-store");
    // The public answer never carries the code itself.
    expect(JSON.stringify(pairing)).not.toBe(pairing.pairingId);
    expect(JSON.stringify(pairing)).not.toContain(onPairingPairings[0].code);
  });

  it("proves itself to a challenge under the pairing's key, and only for a live pairing", async () => {
    const pairings: Array<{ code: string; id: string }> = [];
    const { ready } = start({ onPairing: pairing => pairings.push(pairing) });
    const server = await ready;
    const pairing = pairings[0];
    const { mac } = deriveHandoffKeys(Buffer.from(pairing.code, "base64url"), pairing.id);
    const challenge = randomBytes(16);
    const response = await post(`${server.url}/challenge`, JSON.stringify({
      pairingId: pairing.id,
      challenge: challenge.toString("base64url"),
    }));
    expect(response.status).toBe(200);
    const proof = Buffer.from(((await response.json()) as { proof: string }).proof, "base64url");
    expect(proofMatches(mac, challenge, proof)).toBe(true);

    // An unknown pairing id is refused without a proof.
    expect((await post(`${server.url}/challenge`, JSON.stringify({
      pairingId: "dW5rbm93bg",
      challenge: challenge.toString("base64url"),
    }))).status).toBe(403);
    // A malformed challenge is refused.
    expect((await post(`${server.url}/challenge`, JSON.stringify({ pairingId: pairing.id, challenge: "short" }))).status).toBe(400);
    expect((await post(`${server.url}/challenge`, JSON.stringify({ pairingId: pairing.id }))).status).toBe(400);
    // GET is not the challenge endpoint.
    expect((await fetch(`${server.url}/challenge`)).status).toBe(405);
  });

  it("opens exactly one correctly sealed handoff and consumes the pairing with it", async () => {
    const pairings: Array<{ code: string; id: string }> = [];
    const { ready, calls } = start({ onPairing: pairing => pairings.push(pairing) });
    const server = await ready;
    const pairing = pairings[0];
    const keys = deriveHandoffKeys(Buffer.from(pairing.code, "base64url"), pairing.id);
    const message = await sealedFor(server, keys, stagingCookie());
    const response = await post(`${server.url}/handoff`, JSON.stringify(message));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, role: "user", id: 7, expiresAt: null });
    expect(calls).toEqual([stagingCookie()]);
    expect(server.stats()).toMatchObject({ consumed: "used", handoffs: 1, invalid: 0 });

    // Replay: the same pairing id is spent, whatever is sealed.
    const replay = await post(`${server.url}/handoff`, JSON.stringify(message));
    expect(replay.status).toBe(403);
    expect(((await replay.json()) as { reason: string }).reason).toBe("pairing_used");
    expect(calls).toHaveLength(1);
  });

  it("refuses a wrongly sealed handoff, and revokes the pairing after the limit", async () => {
    let revoked = 0;
    const pairings: Array<{ code: string; id: string }> = [];
    const { ready, calls } = start({
      maxInvalid: 3,
      onPairing: pairing => pairings.push(pairing),
      onRevoked: () => {
        revoked += 1;
      },
    });
    const server = await ready;
    const rightKeys = deriveHandoffKeys(Buffer.from(pairings[0].code, "base64url"), pairings[0].id);
    const wrongKeys = deriveHandoffKeys(createPairing().secret, pairings[0].id);
    const wrong = await sealedFor(server, wrongKeys, stagingCookie());
    // Two wrongly sealed handoffs survive...
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await post(`${server.url}/handoff`, JSON.stringify(wrong));
      expect(response.status).toBe(403);
      expect(((await response.json()) as { reason: string }).reason).toBe("pairing_invalid");
    }
    expect(calls).toHaveLength(0);
    // ...and a plaintext handoff - what an impostor would send - is the third
    // wrong one, which withdraws the pairing.
    const plaintext = await post(`${server.url}/handoff`, JSON.stringify({ pairingId: pairings[0].id, cookie: stagingCookie().cookie }));
    expect(plaintext.status).toBe(403);
    expect(((await plaintext.json()) as { reason: string }).reason).toBe("pairing_revoked");
    expect(revoked).toBe(1);
    // Everything is refused from here on, even a correctly sealed handoff.
    const correct = await sealedFor(server, rightKeys, stagingCookie());
    const after = await post(`${server.url}/handoff`, JSON.stringify(correct));
    expect(after.status).toBe(403);
    expect(((await after.json()) as { reason: string }).reason).toBe("pairing_revoked");
    expect(calls).toHaveLength(0);
    expect(revoked).toBe(1); // withdrawn once, not once per refusal
  });

  it("rotates to a fresh pairing when a handoff is refused, and the spent code is then unknown", async () => {
    const pairings: Array<{ code: string; id: string }> = [];
    const { ready, calls } = start({
      onPairing: pairing => pairings.push(pairing),
      onHandoff: () => ({ ok: false, message: "signed in as 'admin'" }),
    });
    const server = await ready;
    const first = pairings[0];
    const keys = deriveHandoffKeys(Buffer.from(first.code, "base64url"), first.id);
    const refused = await post(`${server.url}/handoff`, JSON.stringify(await sealedFor(server, keys, stagingCookie())));
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { message: string }).message).toContain("signed in as 'admin'");
    expect(pairings).toHaveLength(2);
    expect(server.stats().pairingId).toBe(pairings[1].id);
    // The old pairing id is unknown to the new pairing.
    const oldMessage = { pairingId: first.id, ...sealHandoff(keys.enc, stagingCookie()) };
    const replay = await post(`${server.url}/handoff`, JSON.stringify(oldMessage));
    expect(replay.status).toBe(403);
    expect(((await replay.json()) as { reason: string }).reason).toBe("pairing_unknown");
    expect(calls).toHaveLength(1);
  });

  it("refuses an expired pairing, and can be driven by an injected clock", async () => {
    let clock = 1_000_000;
    const pairings: Array<{ code: string; id: string }> = [];
    const { ready } = start({
      ttlMs: 60_000,
      now: () => clock,
      onPairing: pairing => pairings.push(pairing),
    });
    const server = await ready;
    const keys = deriveHandoffKeys(Buffer.from(pairings[0].code, "base64url"), pairings[0].id);
    clock += 30_000;
    const live = await post(`${server.url}/handoff`, JSON.stringify(await sealedFor(server, keys, stagingCookie())));
    expect(live.status).toBe(200);
    clock += 120_000;
    // The rotation drew a fresh pairing at the rotated time; moving the clock
    // past its expiry refuses both the challenge and the handoff.
    const expired = await post(`${server.url}/handoff`, JSON.stringify(await sealedFor(server, keys, stagingCookie())));
    expect(expired.status).toBe(403);
    expect(((await expired.json()) as { reason: string }).reason).toBe("pairing_expired");
  });

  it("listens on 127.0.0.1 only", async () => {
    const server = await start().ready;
    const { port } = server;
    const external = Object.values(os.networkInterfaces())
      .flat()
      .find(address => address && address.family === "IPv4" && !address.internal)?.address;
    if (!external) return;
    await expect(fetch(`http://${external}:${port}/pairing`)).rejects.toThrow();
  });

  it("refuses everything that is not a JSON POST to its endpoints", async () => {
    const { ready, calls } = start();
    const server = await ready;
    expect((await post(`${server.url}/handoff`, "{}", { "content-type": "text/plain" })).status).toBe(415);
    expect(
      (await post(`${server.url}/handoff`, "cookie=x", { "content-type": "application/x-www-form-urlencoded" })).status
    ).toBe(415);
    expect((await post(`${server.url}/handoff`, "not json")).status).toBe(400);
    expect((await fetch(`${server.url}/elsewhere`)).status).toBe(404);
    expect((await fetch(`${server.url}/handoff/deeper`)).status).toBe(404);
    // 17 KB is over the 16 KB limit; the answer must still be a 413, not a dropped connection.
    const big = await post(`${server.url}/handoff`, JSON.stringify({ pad: "x".repeat(17 * 1024), ...stagingCookie() }));
    expect(big.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it("handles one request at a time", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const order: string[] = [];
    const pairings: Array<{ code: string; id: string }> = [];
    const { ready, calls } = start({
      onPairing: pairing => pairings.push(pairing),
      onHandoff: async payload => {
        const sealed = (payload as { cookie: { name: string } }).cookie.name;
        order.push(`start ${sealed}`);
        if (sealed === "app_session_id") await gate;
        order.push(`end ${sealed}`);
        return { ok: true, role: "user", id: 1, expiresAt: null };
      },
    });
    const server = await ready;
    const keys = deriveHandoffKeys(Buffer.from(pairings[0].code, "base64url"), pairings[0].id);
    const message = JSON.stringify(await sealedFor(server, keys, stagingCookie()));
    const first = post(`${server.url}/handoff`, message);
    const second = post(`${server.url}/handoff`, message);
    await new Promise(resolve => setTimeout(resolve, 200));
    release();
    const statuses = await Promise.all([first, second]);
    expect(statuses.map(response => response.status).sort()).toEqual([200, 403]); // the replay is refused
    // The second request never reached onHandoff: the pairing was already spent.
    expect(order).toEqual(["start app_session_id", "end app_session_id"]);
    expect(calls).toHaveLength(1);
  });

  it("refuses a port that is taken, and stops listening when closed", async () => {
    const port = await freePort();
    const holder = net.createServer();
    await new Promise<void>(resolve => holder.listen(port, "127.0.0.1", resolve));
    await expect(
      startHandoffServer({ port, target: STAGING, kind: "user", onHandoff: () => ({ ok: false, message: "never reached" }) })
    ).rejects.toThrow(new RegExp(`port ${port} is already in use`));
    await new Promise<void>(resolve => holder.close(() => resolve()));

    const server = await start({ port }).ready;
    expect(server.port).toBe(port);
    await server.close();
    await expect(fetch(`${server.url}/pairing`)).rejects.toThrow();
  });

  it("needs an onHandoff handler", () => {
    expect(() =>
      startHandoffServer({ port: 0, target: STAGING, kind: "user", onHandoff: undefined as never })
    ).toThrow(/needs onHandoff/);
  });
});

describe("the latch that ends the wait", () => {
  it("resolves on resolve, rejects on reject and on timeout", async () => {
    const resolved = createLatch();
    resolved.resolve();
    await resolved.wait(1_000, "timed out");

    const rejected = createLatch();
    rejected.reject(new Error("the pairing was withdrawn."));
    await expect(rejected.wait(1_000, "timed out")).rejects.toThrow(/withdrawn/);

    const silent = createLatch();
    await expect(silent.wait(20, "timed out")).rejects.toThrow("timed out");
  });
});

describe("nothing in the capture path automates or disguises the login", () => {
  const files = [
    "scripts/e2e-capture-auth.mjs",
    "scripts/lib/sessionHandoff.mjs",
    "scripts/lib/extensionHandoff.mjs",
    "scripts/capture/ipenovel-session-handoff/manifest.json",
    "scripts/capture/ipenovel-session-handoff/target.js",
    "scripts/capture/ipenovel-session-handoff/popup.js",
    "scripts/capture/ipenovel-session-handoff/background.js",
  ];

  it.each(files)("%s uses no stealth technique and no debugging port", relative => {
    const source = code(read(relative));
    expect(source).not.toMatch(
      /puppeteer-extra|stealth\(|webdriver|disable-blink-features|enable-automation|ignoreDefaultArgs|remote-debugging-pipe|remote-debugging-port|connectOverCDP|--user-agent|userAgent:|navigator\.|addInitScript|--disable-web-security|--no-sandbox/i
    );
  });

  it("only http(s) URLs are handed to the system browser", () => {
    expect(() => openSystemBrowser("file:///C:/Windows/System32/calc.exe")).toThrow(/http\(s\)/);
    expect(() => openSystemBrowser("javascript:alert(1)")).toThrow();
  });

  it("captureFromHandoff validates before any browser is launched", async () => {
    let launched = 0;
    await expect(
      (await import("../scripts/lib/sessionHandoff.mjs")).captureFromHandoff({
        payload: stagingCookie({ domain: "accounts.google.com" }),
        baseURL: STAGING,
        kind: "user",
        statePath: path.join(os.tmpdir(), "never-written.json"),
        launch: async () => {
          launched += 1;
          throw new Error("must not be called");
        },
      })
    ).rejects.toThrow(/another site/);
    expect(launched).toBe(0);
  });
});

describe("the extension is pinned to one site, one cookie, and verifies before it sends", () => {
  const manifest = JSON.parse(read(`${EXT_DIR}/manifest.json`)) as Record<string, unknown>;

  it("ships a pinned target that names the tool, the staging origin and the session cookie", () => {
    const pinned = read(`${EXT_DIR}/target.js`);
    expect(pinned).toContain('"e2e-capture-auth"');
    expect(pinned).toContain('"https://production-staging.ipenovel.com"');
    expect(pinned).toContain('"app_session_id"');
    expect(pinned).toMatch(/Object\.freeze/);
  });

  it("asks for the cookies permission on the staging host and loopback, and nothing else", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual(["cookies", "storage"]);
    expect(manifest.host_permissions).toEqual([
      "https://production-staging.ipenovel.com/*",
      "http://127.0.0.1/*",
    ]);
    for (const key of ["content_scripts", "web_accessible_resources", "externally_connectable", "devtools_page", "optional_permissions", "optional_host_permissions"]) {
      expect(manifest).not.toHaveProperty(key);
    }
    expect(JSON.stringify(manifest)).not.toMatch(/<all_urls>|google|accounts|tabs|debugger|webRequest|clipboard|history|cookies\.getAll/);
  });

  it("compares the receiver's claim against the pin instead of following it", () => {
    const popup = code(read(`${EXT_DIR}/popup.js`));
    expect(popup).toContain("import { TARGET } from");
    expect(popup).toContain("pairing?.tool !== TARGET.tool");
    expect(popup).toContain("pairing.target !== TARGET.origin");
    expect(popup).toContain("pairing.cookieName !== TARGET.cookieName");
    expect(popup).toMatch(/Refused: that program is set to capture/);
    // The cookie is read with the pinned values, never with receiver values.
    expect(popup).toContain("url: `${TARGET.origin}/`,");
    expect(popup).toContain("name: TARGET.cookieName");
  });

  it("proves the receiver before it reads or sends the cookie", () => {
    const popup = code(read(`${EXT_DIR}/popup.js`));
    const challenge = popup.indexOf('"/challenge"');
    const proofCall = popup.indexOf("await receiverProvesItself");
    const refusal = popup.indexOf("if (!proof.verified)");
    const cookieRead = popup.indexOf("chrome.cookies.get(");
    const seal = popup.indexOf("await crypto.subtle.encrypt(");
    const send = popup.indexOf('"/handoff"');
    expect(challenge).toBeGreaterThan(-1);
    expect(proofCall).toBeGreaterThan(challenge);
    expect(refusal).toBeGreaterThan(proofCall);
    expect(cookieRead).toBeGreaterThan(refusal);
    expect(seal).toBeGreaterThan(cookieRead);
    expect(send).toBeGreaterThan(seal);
    // The refusal path leaves before the cookie is ever read.
    expect(popup).toMatch(/Nothing was sent\./);
    // HKDF into two keys, HMAC verify, AES-GCM encrypt - all WebCrypto.
    expect(popup).toContain('"HKDF"');
    expect(popup).toContain('"HMAC"');
    expect(popup.match(/crypto\.subtle\./g)?.length).toBeGreaterThanOrEqual(3);
    // The plaintext never travels: what is sent to /handoff is the sealed message.
    const sendCall = popup.indexOf('await postJson("/handoff"');
    const sent = popup.slice(sendCall, sendCall + 460);
    expect(sent).toContain("ciphertext");
    expect(sent).not.toMatch(/cookie\.value|plaintext/);
    // The code and the derived keys are dropped when the popup closes its work.
    expect(popup).toContain('codeInput.value = ""');
    expect(popup.match(/keys = null/g)?.length).toBeGreaterThanOrEqual(2);
    // A refused handoff tells the Owner that the tool drew a new code.
    expect(popup).toContain("The tool has drawn a new pairing code");
  });

  it("has no background logic and no inline script", () => {
    expect(code(read(`${EXT_DIR}/background.js`)).trim()).toBe("");
    const html = read(`${EXT_DIR}/popup.html`);
    expect(html).not.toMatch(/<script>(?!<)/);
    expect(html).not.toMatch(/on[a-z]+="/);
    expect(html).toContain('<script type="module" src="popup.js"></script>');
  });

  it("the capture tool draws and prints the pairing code and rotates on a refusal", () => {
    const capture = read("scripts/e2e-capture-auth.mjs");
    expect(capture).toContain("Pairing code (one-time");
    expect(capture).toContain("Paste it into the extension and press the button. Each code works once");
    // Rotations stream through the same announcer: the first is held back for
    // the instructions block, later ones print immediately.
    expect(capture).toContain("const announcePairing = pairing => {");
    expect(capture).toContain("if (firstPairing) printPairing(firstPairing);");
    // A revoked pairing ends the wait instead of waiting forever.
    expect(capture).toContain("onRevoked:");
    expect(capture).toContain("wrongly sealed handoffs");
    expect(capture).toContain('"Load unpacked"');
    expect(capture).toContain("edge://extensions (chrome://extensions)");
    expect(capture).toContain('"scripts", "capture", "ipenovel-session-handoff"');
    expect(capture).toContain("default ${DEFAULT_HANDOFF_PORT}");
  });

  it("materializeExtension replaces only the pinned target, and never touches the shipped folder", () => {
    const dir = tempDir();
    const source = path.join(repoRoot, EXT_DIR);
    const before = fs.readFileSync(path.join(source, "target.js"), "utf8");
    const made = materializeExtension({ sourceDir: source, targetDir: path.join(dir, "ext-test"), origin: "http://127.0.0.1:3981" });
    expect(fs.readFileSync(path.join(made, "target.js"), "utf8")).toContain('"http://127.0.0.1:3981"');
    expect(fs.readFileSync(path.join(made, "target.js"), "utf8")).toContain("TEST COPY");
    for (const file of ["manifest.json", "popup.js", "popup.html", "popup.css", "background.js"]) {
      expect(fs.readFileSync(path.join(made, file), "utf8")).toBe(fs.readFileSync(path.join(source, file), "utf8"));
    }
    // The shipped pin is untouched by the whole exercise.
    expect(fs.readFileSync(path.join(source, "target.js"), "utf8")).toBe(before);
    expect(before).toContain('"https://production-staging.ipenovel.com"');
  });
});

describe("the capture tool's command line", () => {
  function run(args: string[]) {
    return spawnSync(process.execPath, [path.join(repoRoot, "scripts", "e2e-capture-auth.mjs"), ...args], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 60_000,
    });
  }

  it("explains the pairing and its options in --help", () => {
    const result = run(["--help"]);
    expect(result.status).toBe(0);
    for (const option of ["--handoff-port", "--no-open", "--browser-path", "--handoff-timeout", "--playwright-window", "--preflight"]) {
      expect(result.stdout).toContain(option);
    }
    expect(result.stdout).toMatch(/--role=user\|admin/);
    expect(result.stdout).toContain(`--handoff-port=<n>        loopback port the handoff extension posts to (default ${DEFAULT_HANDOFF_PORT})`);
  });

  it("still refuses the Production domain before anything is started", () => {
    const result = run(["--role=user", "--base-url=https://ipenovel.com", "--no-open"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/REFUSED: ipenovel\.com is the Production domain/);
    expect(result.stdout).not.toMatch(/Pairing code/);
  });

  it("rejects a malformed handoff port or timeout", () => {
    expect(run(["--role=user", "--base-url=http://127.0.0.1:59999", "--no-open", "--handoff-port=abc"]).status).toBe(2);
    expect(run(["--role=user", "--base-url=http://127.0.0.1:59999", "--no-open", "--handoff-timeout=0"]).status).toBe(2);
    expect(run(["--role=user", "--base-url=http://127.0.0.1:59999", "--no-open", "--unknown-flag"]).status).toBe(2);
  });

  it("prints a one-time pairing code and gives up cleanly when nothing is handed over", async () => {
    const result = run([
      "--role=user",
      "--base-url=http://127.0.0.1:59999",
      "--no-open",
      "--handoff-timeout=1",
      `--handoff-port=${await freePort()}`,
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/no session was handed over within 1 seconds\. Nothing was saved\./);
    // The pairing code itself was printed exactly once, in the code's shape, and is NOT the pairing id.
    const codes = Array.from(result.stdout.matchAll(/Pairing code \(one-time, until [^)]+\): ([A-Za-z0-9_-]+)/g)).map(
      match => match[1]
    );
    expect(codes).toHaveLength(1);
    expect(codes[0]).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(result.stdout).toMatch(/Waiting for the handoff - up to 1 seconds/);
    expect(result.stdout).toContain(path.join("scripts", "capture", "ipenovel-session-handoff").replace(/\\/g, path.sep));
  });
});

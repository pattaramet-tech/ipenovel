/**
 * IPE-140-R03 - the system-browser handoff of the capture tool.
 *
 * Google refuses to sign in inside an automated browser, so the sign-in now
 * happens in the Owner's own browser. These tests pin the three properties
 * that make that safe:
 *
 *   1. the extension can reach exactly one cookie - the IpeNovel session of
 *      the capture target - and nothing of any other site (manifest pins);
 *   2. the loopback receiver accepts only that, as JSON, one at a time, on
 *      127.0.0.1 only, and answers without ever echoing a value;
 *   3. the capture tool uses no automation against the login at all: no
 *      stealth plugin, no altered fingerprint, no debugging port.
 *
 * The path through the real extension and a real page runs in CI as part of
 * scripts/e2e-local-session-matrix.mjs.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HandoffResult } from "../scripts/lib/sessionHandoff.mjs";
import {
  captureFromHandoff,
  createLatch,
  DEFAULT_HANDOFF_PORT,
  HANDOFF_TOOL_ID,
  handoffCookieToStorageState,
  openSystemBrowser,
  startHandoffServer,
} from "../scripts/lib/sessionHandoff.mjs";

const repoRoot = path.resolve(__dirname, "..");
const STAGING = "https://production-staging.ipenovel.com";
const TOKEN = "eyJfixture.fixturepayload.fixturesignature0123456789";
const read = (relative: string) =>
  fs.readFileSync(path.join(repoRoot, relative), "utf8").replace(/\r\n/g, "\n");
/** Comments are stripped so that a sentence like "no stealth plugin" does not count as code. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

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
  type Server = Awaited<ReturnType<typeof startHandoffServer>>;
  const servers: Server[] = [];
  afterEach(async () => {
    while (servers.length) await servers.pop()!.close();
  });
  function start(
    options: { port?: number; onHandoff?: (payload: unknown) => HandoffResult | Promise<HandoffResult> } = {}
  ) {
    const calls: unknown[] = [];
    const ready = startHandoffServer({
      port: options.port ?? 0,
      origin: STAGING,
      kind: "user",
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

  it("says what is being captured and nothing else", async () => {
    const { ready } = start();
    const server = await ready;
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const response = await fetch(`${server.url}/target`, { headers: { origin: "https://evil.example" } });
    expect(await response.json()).toEqual({
      tool: HANDOFF_TOOL_ID,
      origin: STAGING,
      cookieName: "app_session_id",
      kind: "user",
    });
    // A web page cannot read the answer: no CORS header is ever sent.
    for (const header of Array.from(response.headers.keys())) {
      expect(header.toLowerCase()).not.toMatch(/^access-control-/);
    }
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("listens on 127.0.0.1 only", async () => {
    const server = await start().ready;
    const { port } = server;
    const external = Object.values(os.networkInterfaces())
      .flat()
      .find(address => address && address.family === "IPv4" && !address.internal)?.address;
    if (!external) return;
    await expect(fetch(`http://${external}:${port}/target`)).rejects.toThrow();
  });

  it("hands the parsed JSON to onHandoff and answers with its result", async () => {
    const { ready, calls } = start();
    const server = await ready;
    const payload = stagingCookie();
    const response = await post(`${server.url}/handoff`, JSON.stringify(payload));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, role: "user", id: 7, expiresAt: null });
    expect(calls).toEqual([payload]);
  });

  it("answers 409 with the message when the handoff is refused or throws", async () => {
    const refused = await start({ onHandoff: () => ({ ok: false, message: "signed in as 'admin'" }) }).ready;
    const first = await post(`${refused.url}/handoff`, JSON.stringify(stagingCookie()));
    expect(first.status).toBe(409);
    expect(await first.json()).toEqual({ ok: false, message: "signed in as 'admin'" });

    const thrown = await start({
      onHandoff: () => {
        throw new Error("the handed-over cookie belongs to another site than the capture target.");
      },
    }).ready;
    const second = await post(`${thrown.url}/handoff`, JSON.stringify(stagingCookie()));
    expect(second.status).toBe(409);
    expect((await second.json()).message).toMatch(/another site/);
  });

  it("refuses everything that is not a JSON POST to /handoff", async () => {
    const { ready, calls } = start();
    const server = await ready;
    const before = calls.length;

    expect((await post(`${server.url}/handoff`, "{}", { "content-type": "text/plain" })).status).toBe(415);
    // A plain form post is what another web page could send.
    expect(
      (await post(`${server.url}/handoff`, "cookie=x", { "content-type": "application/x-www-form-urlencoded" })).status
    ).toBe(415);
    expect((await post(`${server.url}/handoff`, "not json")).status).toBe(400);
    expect((await fetch(`${server.url}/handoff`)).status).toBe(405);
    expect((await fetch(`${server.url}/elsewhere`)).status).toBe(404);
    expect((await fetch(`${server.url}/handoff/deeper`)).status).toBe(404);
    // 17 KB is over the 16 KB limit; the answer must still be a 413, not a dropped connection.
    const big = await post(`${server.url}/handoff`, JSON.stringify({ pad: "x".repeat(17 * 1024), ...stagingCookie() }));
    expect(big.status).toBe(413);
    expect(calls).toHaveLength(before);
  });

  it("handles one handoff at a time", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const order: string[] = [];
    const { ready } = start({
      onHandoff: async payload => {
        const name = (payload as { cookie: { name: string } }).cookie.name;
        order.push(`start ${name}`);
        if (name === "app_session_id") await gate;
        order.push(`end ${name}`);
        return { ok: true, role: "user", id: 1, expiresAt: null };
      },
    });
    const server = await ready;
    const first = post(`${server.url}/handoff`, JSON.stringify(stagingCookie()));
    const second = post(`${server.url}/handoff`, JSON.stringify(stagingCookie({ name: "second" })));
    await new Promise(resolve => setTimeout(resolve, 200));
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["start app_session_id", "end app_session_id", "start second", "end second"]);
  });

  it("refuses a port that is taken, and stops listening when closed", async () => {
    const port = await freePort();
    const holder = net.createServer();
    await new Promise<void>(resolve => holder.listen(port, "127.0.0.1", resolve));
    await expect(
      startHandoffServer({
        port,
        origin: STAGING,
        kind: "user",
        onHandoff: () => ({ ok: false, message: "never reached" }),
      })
    ).rejects.toThrow(new RegExp(`port ${port} is already in use`));
    await new Promise<void>(resolve => holder.close(() => resolve()));

    const server = await start({ port }).ready;
    expect(server.port).toBe(port);
    await server.close();
    await expect(fetch(`${server.url}/target`)).rejects.toThrow();
  });

  it("needs an onHandoff handler", () => {
    expect(() =>
      startHandoffServer({ port: 0, origin: STAGING, kind: "user", onHandoff: undefined as never })
    ).toThrow(/needs onHandoff/);
  });
});

describe("the latch that ends the wait", () => {
  it("resolves on resolve, rejects on reject and on timeout", async () => {
    const resolved = createLatch();
    resolved.resolve("done");
    expect(await resolved.wait(1_000, "timed out")).toBe("done");

    const rejected = createLatch();
    rejected.reject(new Error("3 handoffs were not accepted."));
    await expect(rejected.wait(1_000, "timed out")).rejects.toThrow(/not accepted/);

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
    "scripts/capture/ipenovel-session-handoff/popup.js",
    "scripts/capture/ipenovel-session-handoff/background.js",
  ];

  it.each(files)("%s uses no stealth technique and no debugging port", relative => {
    const source = code(read(relative));
    expect(source).not.toMatch(
      /puppeteer-extra|stealth\(|webdriver|disable-blink-features|enable-automation|ignoreDefaultArgs|remote-debugging-pipe|remote-debugging-port|connectOverCDP|--user-agent|userAgent:|navigator\.|addInitScript|--disable-web-security|--no-sandbox/i
    );
  });

  it("the capture tool opens the login in the Owner's browser and does not drive it", () => {
    const capture = code(read("scripts/e2e-capture-auth.mjs"));
    const main = capture.indexOf("async function main()");
    const legacy = capture.indexOf("captureInPlaywrightWindow(capture)");
    const handoff = capture.indexOf("captureViaSystemBrowser(capture)");
    expect(main).toBeGreaterThan(-1);
    expect(legacy).toBeGreaterThan(main);
    expect(handoff).toBeGreaterThan(legacy);
    expect(capture).toContain('if (options.playwrightWindow) {');
    // The only Playwright window that shows the login page is the legacy one.
    expect(capture.match(/chromium\.launch\(/g)).toHaveLength(1);
    expect(capture).not.toMatch(/headless: true/);
  });

  it("only http(s) URLs are handed to the system browser", () => {
    expect(() => openSystemBrowser("file:///C:/Windows/System32/calc.exe")).toThrow(/http\(s\)/);
    expect(() => openSystemBrowser("javascript:alert(1)")).toThrow();
  });

  it("captureFromHandoff validates before any browser is launched", async () => {
    let launched = 0;
    await expect(
      captureFromHandoff({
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

describe("the handoff extension can reach one cookie and no other", () => {
  const dir = "scripts/capture/ipenovel-session-handoff";
  const manifest = JSON.parse(read(`${dir}/manifest.json`)) as Record<string, unknown>;

  it("asks for the cookies permission on the staging host and loopback, and nothing else", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual(["cookies", "storage"]);
    expect(manifest.host_permissions).toEqual([
      "https://production-staging.ipenovel.com/*",
      "http://127.0.0.1/*",
    ]);
    // Every key that could widen the reach is absent.
    for (const key of ["content_scripts", "web_accessible_resources", "externally_connectable", "devtools_page", "optional_permissions", "optional_host_permissions"]) {
      expect(manifest).not.toHaveProperty(key);
    }
    expect(JSON.stringify(manifest)).not.toMatch(/<all_urls>|\\\*:\/\/\\*\/\*|google|accounts|tabs|debugger|webRequest|clipboard|history|cookies\.getAll/);
  });

  it("reads one cookie by name and URL, and sends only its fields to loopback", () => {
    const popup = code(read(`${dir}/popup.js`));
    expect(popup.match(/chrome\.cookies\.get\(/g)).toHaveLength(1);
    expect(popup).toContain("url: `${target.origin}/`,");
    expect(popup).toContain("name: target.cookieName,");
    expect(popup).not.toMatch(/cookies\.getAll|getAllCookieStores|chrome\.tabs|chrome\.scripting|chrome\.debugger|eval\(|new Function|console\./);
    // The only fetch is the one helper, and it only ever talks to the tool on loopback.
    expect(popup.match(/fetch\(/g)).toHaveLength(1);
    expect(popup).toContain("const toolUrl = () => `http://127.0.0.1:${Number(portInput.value)}`;");
    expect(popup).toContain("fetch(`${toolUrl()}${pathname}`");
    // What leaves the browser is the cookie's own fields - nothing is derived or logged.
    const start = popup.indexOf("body: JSON.stringify(");
    expect(start).toBeGreaterThan(-1);
    const body = popup.slice(start, popup.indexOf("const result = await askTool", start));
    for (const field of ["name", "value", "domain", "path", "secure", "httpOnly", "sameSite", "session", "expirationDate"]) {
      expect(body).toContain(`cookie.${field}`);
    }
    expect(body.match(/cookie\./g)).toHaveLength(9);
  });

  it("has no background logic and no inline script", () => {
    expect(code(read(`${dir}/background.js`)).trim()).toBe("");
    const html = read(`${dir}/popup.html`);
    expect(html).not.toMatch(/<script>(?!<)/);
    expect(html).not.toMatch(/on[a-z]+="/);
    expect(html).toContain('<script src="popup.js"></script>');
  });

  it("loads as an extension (manifest parses and names its parts)", () => {
    expect(manifest.name).toBe("IpeNovel Session Handoff");
    expect((manifest.action as { default_popup: string }).default_popup).toBe("popup.html");
    expect((manifest.background as { service_worker: string }).service_worker).toBe("background.js");
    for (const file of ["popup.html", "popup.js", "popup.css", "background.js"]) {
      expect(fs.existsSync(path.join(repoRoot, dir, file))).toBe(true);
    }
  });

  it("the capture tool tells the Owner where the extension is and how to load it", () => {
    const capture = read("scripts/e2e-capture-auth.mjs");
    expect(capture).toContain('"Load unpacked"');
    expect(capture).toContain("edge://extensions (chrome://extensions)");
    expect(capture).toContain('"scripts", "capture", "ipenovel-session-handoff"');
    // The tool's default port is the one constant, shared with its own usage text.
    expect(capture).toContain("default ${DEFAULT_HANDOFF_PORT}");
  });
});

describe("the capture tool's command line", () => {
  function run(args: string[]) {
    return spawnSync(process.execPath, [path.join(repoRoot, "scripts", "e2e-capture-auth.mjs"), ...args], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 30_000,
    });
  }

  it("explains the handoff and its options in --help", () => {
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
    expect(result.stdout).not.toMatch(/Waiting for the handoff/);
  });

  it("rejects a malformed handoff port or timeout", () => {
    // The local target needs no environment probe, so these fail on the argument alone.
    expect(run(["--role=user", "--base-url=http://127.0.0.1:59999", "--no-open", "--handoff-port=abc"]).status).toBe(2);
    expect(run(["--role=user", "--base-url=http://127.0.0.1:59999", "--no-open", "--handoff-timeout=0"]).status).toBe(2);
    expect(run(["--role=user", "--base-url=http://127.0.0.1:59999", "--no-open", "--unknown-flag"]).status).toBe(2);
  });

  it("gives up cleanly when nothing is handed over", async () => {
    const result = run([
      "--role=user",
      "--base-url=http://127.0.0.1:59999",
      "--no-open",
      "--handoff-timeout=1",
      `--handoff-port=${await freePort()}`,
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/no session was handed over within 1 seconds\. Nothing was saved\./);
    expect(result.stdout).toMatch(/Waiting for the handoff - up to 1 seconds/);
    expect(result.stdout).toContain(path.join("scripts", "capture", "ipenovel-session-handoff").replace(/\\/g, path.sep));
  });
});

// IpeNovel Session Handoff - popup.
//
// Reads exactly ONE cookie - the IpeNovel session of the site the capture
// tool names - and hands it to that tool over loopback. The manifest gives
// this extension access to the IpeNovel staging site and to 127.0.0.1 only,
// so no other site's cookies (Google's included) can be reached from here,
// and nothing is logged or displayed about the cookie's value.

const DEFAULT_PORT = 43127;

const portInput = document.getElementById("port");
const targetLine = document.getElementById("target");
const sendButton = document.getElementById("send");
const statusLine = document.getElementById("status");

const toolUrl = () => `http://127.0.0.1:${Number(portInput.value)}`;

async function askTool(pathname, init) {
  const response = await fetch(`${toolUrl()}${pathname}`, { cache: "no-store", ...init });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok && body === null) {
    throw new Error(`HTTP ${response.status}`);
  }
  return body ?? {};
}

/** Asks the tool what it is capturing; enables Send only while it is listening. */
async function refreshTarget() {
  try {
    const target = await askTool("/target");
    if (!target.origin) throw new Error("not a capture tool");
    targetLine.textContent = `The capture tool is listening: ${target.origin}, role ${target.kind}.`;
    sendButton.disabled = false;
    return target;
  } catch (error) {
    targetLine.textContent =
      `No capture tool is listening on port ${Number(portInput.value)} - start it first.` +
      (error.message && error.message !== "Failed to fetch" ? ` (${error.message})` : "");
    sendButton.disabled = true;
    return null;
  }
}

sendButton.addEventListener("click", async () => {
  statusLine.textContent = "";
  const target = await refreshTarget();
  if (!target) return;
  sendButton.disabled = true;
  statusLine.textContent = "Sending…";
  try {
    // Exactly one cookie, by name, for the capture tool's target site only.
    const cookie = await chrome.cookies.get({
      url: `${target.origin}/`,
      name: target.cookieName,
    });
    if (!cookie || !cookie.value) {
      statusLine.textContent = `No IpeNovel session was found on ${target.origin}. Sign in there first, then press Send again.`;
      return;
    }
    const result = await askTool("/handoff", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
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
      }),
    });
    statusLine.textContent = result.ok
      ? `Sent. The capture tool verified the session: role ${result.role}, valid until ${result.expiresAt ?? "the end of the browser session"}.`
      : `Not accepted: ${result.message}`;
  } catch (error) {
    statusLine.textContent = `Could not reach the capture tool: ${error.message}`;
  } finally {
    sendButton.disabled = false;
  }
});

portInput.addEventListener("change", () => {
  chrome.storage.local.set({ port: Number(portInput.value) });
  refreshTarget();
});

chrome.storage.local
  .get({ port: DEFAULT_PORT })
  .then(({ port }) => {
    portInput.value = port;
    refreshTarget();
  });

// Run in a dedicated process with node --import tsx. No app boot or DB.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import express from "express";
import { setupVite } from "../../server/_core/vite.ts";

const app = express();
const server = createServer(app);
setTimeout(() => process.exit(1), 30000).unref();
await setupVite(app, server);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
async function get(path) {
  const response = await fetch(origin + path, {
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, 200);
  return response.text();
}
assert.match(await get("/"), /\/@vite\/client/);
assert.match(await get("/@vite/client"), /createHotContext/);
server.close();
await once(server, "close");
console.log("Green development middleware passed");
// setupVite owns filesystem watchers that outlive the HTTP listener.
process.exit(0);

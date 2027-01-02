import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { connect } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import express from "express";
import type { Response, Request } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createShutdown, PendingProcedures } from "./shutdown";

function setup() {
  const pending = new PendingProcedures();
  let closed!: (error?: Error) => Promise<void>;
  const close = vi.fn(fn => { closed = fn; });
  const pool = vi.fn(async () => {});
  const ctl = createShutdown({ on: vi.fn(), close } as unknown as Server, pool, pending);
  return { ...ctl, close, pool, pending, closed: (e?: Error) => closed(e) };
}

const exitCode = process.exitCode;
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("HTTP shutdown", () => {
  it("allows normal traffic and rejects pipelined requests after a signal", async () => {
    vi.useFakeTimers();
    const s = setup();
    const next = vi.fn();
    const res = { once: vi.fn(), status: vi.fn().mockReturnThis(), end: vi.fn(), setHeader: vi.fn() };
    const request = () => s.gate({} as Request, res as unknown as Response, next);
    request();
    s.stop();
    request();
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.setHeader).toHaveBeenCalledWith("Connection", "close");
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.end).toHaveBeenCalledTimes(1);
    await s.closed();
  });

  it("waits for concurrent procedures even after the client disconnects", async () => {
    vi.useFakeTimers();
    const s = setup();
    let finish!: () => void;
    const work = s.pending.run(() => new Promise<void>(resolve => { finish = resolve; }));
    const failed = s.pending.run(async () => { throw Error("abort"); });
    s.stop();
    s.stop();
    expect(s.close).toHaveBeenCalledTimes(1);
    expect(s.pool).not.toHaveBeenCalled();
    const drained = s.closed();
    await expect(failed).rejects.toThrow("abort");
    expect(s.pool).not.toHaveBeenCalled();
    finish();
    await Promise.all([work, drained]);
    expect(s.pool).toHaveBeenCalledTimes(1);
  });

  it("reports a failed pool close without exposing driver errors", async () => {
    vi.useFakeTimers();
    const s = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    s.pool.mockRejectedValueOnce(Error("private"));
    s.stop();
    await s.closed();
    expect(process.exitCode).toBe(1);
    expect(log).toHaveBeenCalledWith("[shutdown] Could not complete shutdown");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });

  it("fails closed at the deadline without closing a busy pool early", () => {
    vi.useFakeTimers();
    const s = setup();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw Error("timeout"); });
    s.stop();
    vi.advanceTimersByTime(14999);
    expect(exit).not.toHaveBeenCalled();
    expect(() => vi.advanceTimersByTime(1)).toThrow("timeout");
    expect(exit).toHaveBeenCalledWith(1);
    expect(s.pool).not.toHaveBeenCalled();
  });

  it("cancels the drain timer and reports only resource counts before the exit limit", async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const s = setup();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw Error("exit limit"); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "getActiveResourcesInfo").mockReturnValue(["Timeout", "TCPServerWrap", "private-name"]);
    s.stop();
    vi.advanceTimersByTime(4_000);
    await s.closed();
    vi.advanceTimersByTime(17_999);
    expect(exit).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("[shutdown] Active resources after cleanup",
      { timers: 1, sockets: 0, listeners: 1, other: 1 });
    expect(() => vi.advanceTimersByTime(1)).toThrow("exit limit");
    expect(error).toHaveBeenCalledWith("[shutdown] Process still active after cleanup");
    expect(exit).toHaveBeenCalledWith(1);
  });
});

it("retires unused connections but preserves an admitted upload through drain", async () => {
  const app = express();
  const server = createServer(app);
  const poolClosed = Promise.withResolvers<void>();
  const ctl = createShutdown(server, async () => { poolClosed.resolve(); });
  const started = Promise.withResolvers<void>();
  app.use(ctl.gate);
  app.post("/work", (req, res) => {
    const chunks: string[] = [];
    req.setEncoding("utf8");
    req.on("data", chunk => { chunks.push(chunk); started.resolve(); });
    req.on("end", () => res.end(chunks.join("")));
  });
  server.keepAliveTimeout = 30_000;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected loopback");
  const accepted = once(server, "connection");
  const idle = connect(addr.port, "127.0.0.1");
  const idleClosed = once(idle, "close");
  idle.resume();
  await accepted;
  const upload = connect(addr.port, "127.0.0.1");
  const finished = once(upload, "close");
  let result = "";
  upload.setEncoding("utf8").on("data", data => { result += data; });
  try {
    upload.write("POST /work HTTP/1.1\r\nHost: localhost\r\nContent-Length: 6\r\n\r\nabc");
    await started.promise;
    ctl.stop();
    ctl.stop();
    await idleClosed;
    expect(idle.bytesRead).toBe(0);
    expect(upload.destroyed).toBe(false);
    upload.write("def");
    await Promise.all([finished, poolClosed.promise]);
    expect(result).toMatch(/^HTTP\/1\.1 200 /);
    expect(result.endsWith("abcdef")).toBe(true);
  } finally {
    idle.destroy();
    upload.destroy();
    if (server.listening) server.close();
  }
}, 5_000);

it("does not discard a partially received request as an empty connection", async () => {
  const app = express();
  const server = createServer(app);
  const drained = Promise.withResolvers<void>();
  const ctl = createShutdown(server, async () => { drained.resolve(); });
  app.use(ctl.gate);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected loopback");
  const accepted = once(server, "connection");
  const client = connect(addr.port, "127.0.0.1");
  const closed = once(client, "close");
  let reply = "";
  client.setEncoding("utf8").on("data", data => { reply += data; });
  try {
    const [socket] = await accepted;
    const arrived = once(socket, "data");
    client.write("GET / HTTP/1.1\r\nHost: localhost\r\n");
    await arrived;
    ctl.stop();
    await wait(400);
    expect(client.destroyed).toBe(false);
    client.write("\r\n");
    await Promise.all([closed, drained.promise]);
    // Not yet admitted at shutdown. Return the normal gate response.
    expect(reply).toMatch(/^HTTP\/1\.1 503 /);
  } finally {
    client.destroy();
    if (server.listening) server.close();
  }
}, 5_000);

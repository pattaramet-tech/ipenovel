import { describe, it, expect, vi, beforeEach } from "vitest";
import { assertPermit, latchStop, type Plan } from "./activationGate";

const files = vi.hoisted(() => ({
  stop: false,
  readable: true,
  mount: true,
  permit: "a".repeat(64),
  writes: 0,
}));
vi.mock("node:fs", async importOriginal => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    readFileSync: (p: string) =>
      p === "/proc/self/mountinfo"
        ? files.mount
          ? "1 2 3 4 /var/lib/ipenovel-sports"
          : ""
        : files.permit,
    lstatSync: (p: string) => {
      if (!files.readable) throw Object.assign(Error(), { code: "EACCES" });
      if (p.endsWith("/STOP") && !files.stop)
        throw Object.assign(Error(), { code: "ENOENT" });
      return { isDirectory: () => true, isFile: () => true };
    },
    writeFileSync: (p: string, _v: string, opts: { flag: string }) => {
      if (opts.flag !== "wx" || p !== "/var/lib/ipenovel-sports/STOP")
        throw Error("unsafe");
      if (files.stop) throw Object.assign(Error(), { code: "EEXIST" });
      files.writes++;
      files.stop = true;
    },
  };
});
const plan = { digest: "a".repeat(64) } as Plan;
describe("shared stop latch", () => {
  beforeEach(() => {
    Object.assign(files, {
      stop: false,
      readable: true,
      mount: true,
      permit: plan.digest,
      writes: 0,
    });
  });
  it("denies missing mount and stale approval even after restarting", () => {
    files.mount = false;
    expect(() => assertPermit(plan)).toThrow();
    files.mount = true;
    files.permit = "b".repeat(64);
    expect(() => assertPermit(plan)).toThrow();
  });
  it("fails closed on storage errors", () => {
    files.readable = false;
    expect(() => assertPermit(plan)).toThrow();
  });
  it("all consumers stop after one exclusive latch creation, repeated stop never clears it", () => {
    expect(() => assertPermit(plan)).not.toThrow();
    latchStop();
    latchStop();
    expect(files.writes).toBe(1);
    expect(() => assertPermit({ ...plan })).toThrow();
    expect(() => assertPermit(plan)).toThrow();
  });
});

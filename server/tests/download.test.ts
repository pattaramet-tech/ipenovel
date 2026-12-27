import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import { once } from "node:events";
import { eq } from "drizzle-orm";
import { episodes, purchases } from "../../drizzle/schema";
import download from "../routes/downloadRoute";
import {
  createQaCommerceWorld, createQaPendingOrder, disposeQaCommerceWorld, type QaCommerceWorld,
} from "../test-helpers/qaCommerceFixture";

describe("Download Route - /api/download/:episodeId", () => {
  let world: QaCommerceWorld;
  const testFileUrl = "https://example.invalid/qa/paid";
  const freeUrl = "https://example.invalid/qa/free";
  beforeAll(async () => {
    world = await createQaCommerceWorld();
    const { buyer, conn, paidEpisode, freeEpisode, novel } = world;
    const order = await createQaPendingOrder(world);
    await conn.update(episodes).set({ fileUrl: testFileUrl }).where(eq(episodes.id, paidEpisode.id));
    await conn.update(episodes).set({ fileUrl: freeUrl }).where(eq(episodes.id, freeEpisode.id));
    // Direct legacy entitlement, scoped exclusively to this buyer and order.
    await conn.insert(purchases).values({
      userId: buyer.id, novelId: novel.id, episodeId: paidEpisode.id, orderId: order.id,
    });
    const rows = await conn.select().from(purchases).where(eq(purchases.episodeId, paidEpisode.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(buyer.id);
  });

  afterAll(async () => {
    if (world) await disposeQaCommerceWorld(world);
  });

  // Only the authenticated identity is injected. Exercise the real router,
  // DB predicates, headers and HTTP status. Never follow external redirects.
  async function request(episodeId: number, userId?: number) {
    const app = express();
    app.use("/api", (req, _res, next) => {
      if (userId) Object.assign(req, { user: { id: userId } });
      next();
    }, download);
    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw Error("Missing test port");
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/download/${episodeId}`, {
        redirect: "manual", signal: AbortSignal.timeout(3000),
      });
      const body = await res.text();
      return { status: res.status, location: res.headers.get("location"), type: res.headers.get("content-type"), body };
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  }

  describe("Authentication", () => {
    it("should reject unauthenticated access with 401", async () => {
      expect(await request(world.paidEpisode.id)).toMatchObject({ status: 401, location: null });
    });
  });

  describe("Authorization - Paid Episodes", () => {
    it("entitled user should be able to access paid episode", async () => {
      const rows = await world.conn.select().from(purchases).where(eq(purchases.episodeId, world.paidEpisode.id));
      expect(rows).toHaveLength(1);
      expect(rows[0].userId).toBe(world.buyer.id);
      expect(await request(world.paidEpisode.id, world.buyer.id)).toMatchObject({ status: 302, location: testFileUrl });
    });

    it("non-entitled user should not be able to access paid episode", async () => {
      const res = await request(world.paidEpisode.id, world.otherUser.id);
      expect(res).toMatchObject({ status: 403, location: null });
      expect(res.body).not.toContain(testFileUrl);
    });
  });

  describe("Free Episodes", () => {
    it("any authenticated user can access free episode", async () => {
      const rows = await world.conn.select().from(episodes).where(eq(episodes.id, world.freeEpisode.id));
      expect(rows).toHaveLength(1);
      expect(rows[0].isFree).toBe(true);
      expect(await request(world.freeEpisode.id, world.otherUser.id)).toMatchObject({ status: 302, location: freeUrl });
    });
  });

  describe("Episode Existence", () => {
    it("should return 404 for non-existent episode", async () => {
      expect(await request(-1, world.buyer.id)).toMatchObject({ status: 404, location: null });
    });
  });

  describe("fileUrl Validation", () => {
    it("should return 404 if episode has no fileUrl", async () => {
      const { conn, paidEpisode, buyer } = world;
      await conn.update(episodes).set({ fileUrl: "" }).where(eq(episodes.id, paidEpisode.id));
      try {
        const rows = await conn.select().from(episodes).where(eq(episodes.id, paidEpisode.id));
        expect(rows).toHaveLength(1);
        expect(rows[0].fileUrl).toBe("");
        expect(await request(paidEpisode.id, buyer.id)).toMatchObject({ status: 404, location: null });
      } finally {
        await conn.update(episodes).set({ fileUrl: testFileUrl }).where(eq(episodes.id, paidEpisode.id));
      }
    });
  });

  describe("Redirect Behavior", () => {
    it("should redirect to correct fileUrl for authorized access", async () => {
      const res = await request(world.paidEpisode.id, world.buyer.id);
      expect(res.status).toBe(302);
      expect(res.location).toBe(testFileUrl);
    });

    it("should not force PDF content-type", async () => {
      const res = await request(world.paidEpisode.id, world.buyer.id);
      expect(res.status).toBe(302);
      expect(res.type).not.toMatch(/application\/pdf/i);
    });
  });

  describe("Logging", () => {
    it("should log successful access", async () => {
      const info = vi.spyOn(console, "info");
      try {
        expect((await request(world.paidEpisode.id, world.buyer.id)).status).toBe(302);
        expect(info).toHaveBeenCalledWith(expect.stringContaining(`User ${world.buyer.id} redirected to episode ${world.paidEpisode.id}`));
      } finally { info.mockRestore(); }
    });

    it("should log denied access", async () => {
      const warn = vi.spyOn(console, "warn");
      try {
        expect((await request(world.paidEpisode.id, world.otherUser.id)).status).toBe(403);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`Access denied for user ${world.otherUser.id} to episode ${world.paidEpisode.id}`));
      } finally { warn.mockRestore(); }
    });
  });
});

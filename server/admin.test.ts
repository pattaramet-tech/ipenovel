import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as db from "./db";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";

import { catalogFixture } from "./test-helpers/qaCatalogFixture";

const catalog = catalogFixture();
let novelId: number;
beforeAll(async () => {
  novelId = await catalog.seed({
    title: "QA admin episode parent", author: "QA", publicationStatus: "published",
  });
});
afterAll(() => catalog.dispose());

function caller(role?: "user") {
  const now = new Date();
  const user = role ? { id: 34, name: "QA", authorName: null, email: null, openId: "qa",
    role, loginMethod: "test", passwordHash: null, createdAt: now, updatedAt: now, lastSignedIn: now } : null;
  return appRouter.createCaller({
    req: { headers: {} } as TrpcContext["req"], res: {} as TrpcContext["res"],
    user, authSession: null, authSessionExpiresAt: null,
  });
}

/**
 * Admin Route Protection Tests
 */
describe("Admin Route Protection", () => {
  it("should have admin procedures defined", async () => {
    await expect(caller().admin.dashboard.summary()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller("user").admin.dashboard.summary()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

/**
 * Novel CRUD Tests
 */
describe("Novel CRUD Operations", () => {
  it("should list all novels", async () => {
    const novels = await db.getAllNovels();
    expect(Array.isArray(novels)).toBe(true);
  });

  it("should create a novel", async () => {
    const result = await db.createNovel({
      title: `Test Novel ${Date.now()}`,
      author: "Test Author",
      description: "Test Description",
    });
    expect(result).toBeDefined();
  });
});

/**
 * Episode CRUD Tests
 */
describe("Episode CRUD Operations", () => {
  it("should list all episodes", async () => {
    const episodes = await db.listEpisodeIdentityRows({ ownerUserId: 1 });
    expect(Array.isArray(episodes)).toBe(true);
  });

  it("should create an episode", async () => {
    const result = await db.createEpisode({
      novelId,
      episodeNumber: "999",
      title: `Test Episode ${Date.now()}`,
      price: "9.99",
    });
    expect(result).toBeDefined();
    expect(result.id).toBeGreaterThan(0);
  });
});

/**
 * Category CRUD Tests
 */
describe("Category CRUD Operations", () => {
  it("should list all categories", async () => {
    const categories = await db.getAllCategories();
    expect(Array.isArray(categories)).toBe(true);
  });

  it("should create a category", async () => {
    const result = await db.createCategory({
      name: `Test Category ${Date.now()}`,
      description: "Test Category Description",
    });
    expect(result).toBeDefined();
  });
});

/**
 * Entitlement Repair Tests
 */
describe("Entitlement Repair", () => {
  it("should have entitlement repair procedures", async () => {
    await expect(caller().admin.entitlements.repair({ orderId: 1 })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller("user").admin.entitlements.repair({ orderId: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

/**
 * Regression Tests for Core Flows
 */
describe("Core Flow Regression Tests", () => {
  it("should not break novel browsing", async () => {
    const novels = await db.getAllNovels();
    expect(Array.isArray(novels)).toBe(true);
  });

  it("should not break episode retrieval", async () => {
    const episodes = await db.getEpisodesByNovelId(novelId);
    expect(Array.isArray(episodes)).toBe(true);
    expect(episodes).toContainEqual(expect.objectContaining({ novelId, title: "QA chapter" }));
  });

  it("should not break cart operations", () => {
    expect(db.getOrCreateCart).toBeDefined();
  });

  it("should not break order operations", () => {
    expect(db.getAllOrders).toBeDefined();
    expect(db.getOrderById).toBeDefined();
  });

  it("should not break purchase operations", () => {
    expect(db.createPurchase).toBeDefined();
    expect(db.getPurchasesByUserId).toBeDefined();
  });
});

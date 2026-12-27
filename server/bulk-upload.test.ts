import { novels } from "../drizzle/schema";
import { eq } from "drizzle-orm";
import { createTestUser } from "./test-helpers/fixtures";
import { ensureVerifiedTestDb } from "./test-helpers/testDb";
import { describe, it, expect } from "vitest";
import * as db from "./db";

describe("Bulk Upload - Validation", () => {
  it("should validate novel CSV - missing title", async () => {
    const rows = [
      { title: "" },
      { title: `Valid Title ${Date.now()}` },
    ];

    await ensureVerifiedTestDb();
    const author = await createTestUser({ role: "author" });
    const result = await db.bulkCreateNovels(rows, { userId: author.id });
    expect(result.errors.map(row => row.error)).toEqual(["Title is required"]);
    expect(result.success).toHaveLength(1);
    expect(result.errors).toHaveLength(1);

    expect(result.success.length).toBeGreaterThanOrEqual(1);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].error).toContain("Title is required");
    expect(result.errors[0].rowIndex).toBe(0);
    const created = result.success[0];
    expect(created.rowIndex).toBe(1);
    expect(Number.isSafeInteger(created.novelId)).toBe(true);
    expect(created.novelId).toBeGreaterThan(0);
    const conn = await ensureVerifiedTestDb();
    const persisted = await conn.select().from(novels).where(eq(novels.authorUserId, author.id));
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({ id: created.novelId, title: rows[1].title, authorUserId: author.id });
    expect(persisted[0].author).toBe((await db.getUserByOpenId(author.openId))?.name);
  });

  it("rejects a reader before inserting a novel even when the title is valid", async () => {
    const conn = await ensureVerifiedTestDb();
    const reader = await createTestUser({ role: "user" });
    const title = "QA denied " + reader.id;
    await expect(db.bulkCreateNovels([{ title }], { userId: reader.id })).rejects.toMatchObject({ statusCode: 403 });
    expect(await conn.select().from(novels).where(eq(novels.title, title))).toEqual([]);
  });

  it("should validate episode CSV - missing required fields", async () => {
    // Create a test novel
    const novelResult = await db.createNovel({
      title: `Test Novel Validation ${Date.now()}`,
      author: "Test Author",
      description: "Test Description",
      coverImageUrl: "",
    });
    // createNovel returns { id } not { insertId }
    const novelId = (novelResult as any).id;

    const rows = [
      {
        title: "", // Missing title
        episodeNumber: "1",
        price: "99",
        fileUrl: "https://example.com/ep1.pdf",
      },
      {
        title: "Episode 2",
        episodeNumber: "", // Missing episode number
        price: "99",
        fileUrl: "https://example.com/ep2.pdf",
      },
      {
        title: "Episode 3",
        episodeNumber: "3",
        price: "", // Missing price
        fileUrl: "https://example.com/ep3.pdf",
      },
      {
        title: "Episode 4",
        episodeNumber: "4",
        price: "99",
        fileUrl: "", // Missing fileUrl
      },
    ];

    const result = await db.bulkCreateEpisodes(novelId, rows);

    expect(result.errors.length).toBe(4);
    expect(result.errors[0].error).toContain("Title is required");
    expect(result.errors[1].error).toContain("Episode number is required");
    expect(result.errors[2].error).toContain("Price is required");
    expect(result.errors[3].error).toContain("File URL is required");
  });

  it("should validate episode CSV - invalid price", async () => {
    // Create a test novel
    const novelResult = await db.createNovel({
      title: `Test Novel Price Validation ${Date.now()}`,
      author: "Test Author",
      description: "Test Description",
      coverImageUrl: "",
    });
    const novelId = (novelResult as any).id;

    const rows = [
      {
        title: "Episode 1",
        episodeNumber: "1",
        price: "invalid", // Non-numeric price
        fileUrl: "https://example.com/ep1.pdf",
      },
    ];

    const result = await db.bulkCreateEpisodes(novelId, rows);

    expect(result.errors.length).toBe(1);
    expect(result.errors[0].error).toContain("Invalid price");
  });
});

describe("Free Episode Behavior", () => {
  it("should mark episodes as free when price is 0", async () => {
    const timestamp = Date.now();

    // Create a test novel
    const novelResult = await db.createNovel({
      title: `Test Novel Free Behavior ${timestamp}`,
      author: "Test Author",
      description: "Test Description",
      coverImageUrl: "",
    });
    const novelId = (novelResult as any).id;

    // Create a free episode directly
    const freeResult: any = await db.createEpisode({
      novelId,
      episodeNumber: `free-${timestamp}`,
      title: "Free Episode",
      price: "0",
      isFree: true,
      fileUrl: "https://example.com/free.pdf",
    });

    // createEpisode returns raw drizzle result - get insertId from [0] or direct
    const freeEpisodeId = freeResult.id;
    const freeEpisode = await db.getEpisodeById(freeEpisodeId);

    expect(freeEpisode?.isFree).toBe(true);
    expect(freeEpisode?.price).toBe("0.00");
  });

  it("should mark episodes as paid when price > 0", async () => {
    const timestamp = Date.now();

    // Create a test novel
    const novelResult = await db.createNovel({
      title: `Test Novel Paid Behavior ${timestamp}`,
      author: "Test Author",
      description: "Test Description",
      coverImageUrl: "",
    });
    const novelId = (novelResult as any).id;

    // Create a paid episode directly
    const paidResult: any = await db.createEpisode({
      novelId,
      episodeNumber: `paid-${timestamp}`,
      title: "Paid Episode",
      price: "99",
      isFree: false,
      fileUrl: "https://example.com/paid.pdf",
    });

    const paidEpisodeId = paidResult.id;
    const paidEpisode = await db.getEpisodeById(paidEpisodeId);

    expect(paidEpisode?.isFree).toBe(false);
    expect(paidEpisode?.price).toBe("99.00");
  });
});

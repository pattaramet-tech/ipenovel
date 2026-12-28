import { ensureVerifiedTestDb } from "./testDb";
import { deleteFixtures } from "./fixtures";
import * as db from "../db";

// Legacy suites used either an ID or a hydrated row as the insert result.
// Scope cleanup to this suite's own IDs, even after a partial setup.
export function catalogFixture() {
  const novelIds: number[] = [];
  const episodeIds: number[] = [];
  async function create(data: Parameters<typeof db.createNovel>[0]) {
    await ensureVerifiedTestDb();
    const { id } = await db.createNovel(data);
    if (!Number.isSafeInteger(id) || id < 1) throw Error("Missing fixture novel ID");
    novelIds.push(id);
    return id as number;
  }
  async function seed(data: Parameters<typeof create>[0], free = true) {
    const novelId = await create(data);
    const episode = await db.createEpisode({
      novelId, title: "QA chapter", episodeNumber: "1", isFree: free,
      price: free ? "0.00" : "10.00", isPublished: true, publishedAt: new Date(),
    });
    episodeIds.push(episode.id);
    return novelId;
  }
  async function readBack(data: Parameters<typeof create>[0]) {
    const id = await create(data);
    const row = await db.getNovelById(id, false);
    if (!row || row.id !== id) throw Error("Inserted novel was not readable");
    return row;
  }
  return {
    create, seed, readBack,
    async dispose() {
      if (novelIds.length) await deleteFixtures({ episodeIds, novelIds });
    },
  };
}

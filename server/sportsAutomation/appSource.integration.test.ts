import { expect, it } from "vitest";
import { ensureVerifiedTestDb } from "../test-helpers/testDb";
import { readSportsSource } from "./appSource";
import {
  sportsMatches,
  sportsMatchVotes,
  sportsMatchRewards,
} from "../../drizzle/schema";
import { count } from "drizzle-orm";

it("loads only anonymous sports state through the verified app schema, with no write side effects", async () => {
  const db = await ensureVerifiedTestDb();
  const counts = async () =>
    Promise.all(
      [sportsMatches, sportsMatchVotes, sportsMatchRewards].map(
        async table => (await db.select({ n: count() }).from(table))[0].n
      )
    );
  const before = await counts();
  await expect(readSportsSource(db, [], "wrong_schema")).rejects.toThrow(
    "Wrong simulation database"
  );
  const source = await readSportsSource(db, []);
  expect(source.snapshot.teams).toEqual([]);
  expect(
    source.snapshot.votes.every((v, i) => v.id === i + 1 && v.userId === i + 1)
  ).toBe(true);
  expect(await counts()).toEqual(before);
});

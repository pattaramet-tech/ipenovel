import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { like } from "drizzle-orm";
import { episodes, novels } from "../drizzle/schema";
import { assertSafeTestDatabaseUrl } from "../server/test-helpers/testDatabaseGuard";
import { ensureVerifiedTestDb } from "../server/test-helpers/testDb";

// Only a disposable loopback test schema. Leaves generated rows for EXPLAIN.
async function main() {
  const raw = process.env.TEST_DATABASE_URL?.trim();
  if (!raw || raw !== process.env.DATABASE_URL?.trim() || process.env.UX07_BENCHMARK_DISPOSABLE !== "1") {
    throw new Error("Disposable test database attestation and matching URLs required");
  }
  assertSafeTestDatabaseUrl(raw);
  if (new URL(raw).hostname !== "127.0.0.1") throw new Error("Loopback fixture only");
  const fixture = await ensureVerifiedTestDb();
  const { getAdminEpisodesList, getAdminNovelManagementPage } = await import("../server/db");
  const existing = process.env.UX07_BENCHMARK_FIXTURE_TAG;
  if (existing && !/^ux07bench-[0-9a-f]{8}$/.test(existing)) throw new Error("Invalid generated fixture tag");
  const tag = existing || "ux07bench-" + randomUUID().slice(0, 8);
  if (!existing) for (let i = 0; i < 1000; i += 100) {
    await fixture.insert(novels).values(Array.from({ length: 100 }, (_, row) => ({
      title: `${tag} เรื่อง ${i + row}`, slug: `${tag}-${i + row}`, author: "Synthetic fixture",
    })));
  }
  const ids = await fixture.select({ id: novels.id }).from(novels).where(like(novels.slug, tag + "%"));
  if (ids.length !== 1000) throw new Error("Novel fixture count differs");
  console.log("BENCHMARK_FIXTURE_TAG=" + tag);
  if (!existing) for (let offset = 0; offset < ids.length; offset += 10) {
    await fixture.insert(episodes).values(ids.slice(offset, offset + 10).flatMap(({ id }) =>
      Array.from({ length: 50 }, (_, n) => ({
        novelId: id, title: `${tag} ตอน ${n + 1}`, episodeNumber: String(n + 1),
        isPublished: n % 4 !== 0, content: n % 4 === 1 ? null : "Synthetic chapter ".repeat(256),
      })),
    ));
  }
  const calls = {
    episodeDraft: () => getAdminEpisodesList({ isPublished: false, search: tag, sortBy: "episodeNumber", includeSplitOrigin: true, pageSize: 50 }),
    splitGap: () => getAdminEpisodesList({ recovery: "between", search: tag, includeSplitOrigin: true, pageSize: 50 }),
    scopedRange: () => getAdminEpisodesList({ novelId: ids[0].id, episodeFrom: 2, episodeTo: 40, pageSize: 25 }),
    novelsDraft: () => getAdminNovelManagementPage({ draft: "with", search: tag, order: "draft", pageSize: 50 }),
  };
  const result: Record<string, unknown> = {};
  for (const [name, run] of Object.entries(calls)) {
    const warm = await run();
    if (!warm.total) throw new Error("No matching benchmark rows: " + name);
    const timings = [];
    for (let i = 0; i < 30; i++) {
      const start = performance.now();
      await run();
      timings.push(performance.now() - start);
    }
    timings.sort((a, b) => a - b);
    result[name] = { total: warm.total, samples: timings.length, p95_ms: Math.round(timings[Math.ceil(timings.length * 0.95) - 1]) };
  }
  console.log(JSON.stringify({ novels: 1000, chapters: 50000, result }));
}
main().then(() => process.exit(0), error => { console.error(error instanceof Error ? error.message : "Benchmark failed"); process.exit(1); });

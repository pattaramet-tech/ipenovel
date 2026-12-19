# IPE-APP-HEAP-01: Production heap out-of-memory — root cause, fix and evidence

| | |
|---|---|
| Base | `8ae8a490dd331f062c7f08ceb1cfbc4106a9d627` (origin/main, 2026-12-19) |
| Branch | `fix/production-heap-oom` (one candidate commit, local only — not pushed, merged or deployed) |
| Status | Local qualification complete; awaiting Technical Lead review |
| Scope | Server + one client page. No schema, migration, environment, credential, payout or plugin change. |

## สรุปสั้น (Thai summary)

**สาเหตุ:** query ที่ดึงคอลัมน์ `episodes.content` (MEDIUMTEXT รวม ~7.03 GB ใน production) มาเก็บใน V8 heap ทั้งชุด ทั้งที่ไม่ได้ใช้หรือไม่ได้ส่งกลับให้ client จุดที่ทำให้ process ตายคือ `admin.getAllEpisodes` (`SELECT * FROM episodes` ทั้งตาราง ไม่มี WHERE/LIMIT) ซึ่งถูกเรียกทันทีที่เปิดหน้า `/admin/import-episodes` — mysql2 เก็บ result ทั้งชุดใน heap ก่อน promise จะ resolve ดังนั้น heap ไม่ว่าจะตั้งไว้เท่าไรก็ไม่พอสำหรับตาราง 7 GB และ browser ที่ reload หน้าหลัง restart ก็เรียกซ้ำ จุดอื่นใน defect class เดียวกัน: `admin.payments.pending/approved` และ `admin.orders.detail` (ฝัง content ของทุก order item — dashboard โหลดทั้งสอง list ตอนเปิด), `novels.episodes` (public โหลดทั้งนิยายทุกครั้งที่เปิดหน้านิยาย), `reader.myLibrary`, `cart.get/add`, package ZIP import และ workspace editorial lock

**การแก้:** อ่านแบบ **stream ทีละแถวแล้วยุบให้เหลือข้อมูลที่ต้องใช้ก่อนแถวถัดไปมาถึง** (TOC ของนิยาย), เปลี่ยน query ที่ไม่ต้องใช้ content ให้เลือกเฉพาะคอลัมน์ที่ใช้, ลบตัวโหลดทั้งตารางสองตัว (`getAllEpisodes`/`getEpisodesForAuthor`) และให้หน้า import ส่ง `novelId` เสมอ, ไม่ปรับ heap limit, ไม่แตะ business logic การเงิน

**ผลบนข้อมูลจำลองสเกล production** (50,296 ตอน / 7.03 GB; นิยายใหญ่สุด 4,131 ตอน / 438 MB) — รายละเอียดทั้งหมดอยู่ใน §5

| วัดอะไร | ก่อน (8ae8a49) | หลัง (branch นี้) |
|---|---|---|
| `admin.getAllEpisodes` — bundle จริงผ่าน HTTP, heap limit 1024 MB (§5.5) | process ตาย ~20 s ทุกครั้งที่เรียก → container restart 3 ครั้งใน 2.1 นาที; log มี `FATAL ERROR: Reached heap limit` | เสร็จใน 0.74 s (median); 0 restart ใน 10.5 นาที (20 รอบ) |
| เดียวกันใน profiler, heap limit 1024 / 2048 MB (§5.2) | OOM exit 139 ที่ 25.6 s / 44.8 s | heap สูงสุด 113 MB |
| `novels.episodes` นิยายใหญ่สุด — heap สูงสุด: ไม่ล็อกอิน / ล็อกอิน | 431 / 634–660 MB | 112 / 227–301 MB |
| ค่าที่ยังค้างหลัง GC | 291–296 MB | 98–103 MB |
| `admin.payments.pending` / `.approved` — ขนาด response; warm latency | 146 / 123 MB; 452 / 400 ms | 0.5 / 0.4 MB; 129 / 136 ms |
| Response เท่าเดิมหรือไม่ (§5.1) | — | เหมือน byte-for-byte 41 จาก 41 คู่ (ยกเว้น `content` ใน order item ที่ตั้งใจให้หายไป) |
| Soak 65 นาที: idle / 35–70 concurrent / background job / backup 7.1 GB ×2 (§5.6) | — | 203,753 requests, **0 restart**, heap สูงสุด 350 MB (34 % ของ limit), หลัง GC กลับมานิ่งที่ 97 MB ตลอด 10 นาทีสุดท้าย |
| Gate (§5.4) | — | `pnpm check` ผ่าน; `pnpm build` ผ่าน; release gate 0 new failure; integration suite fail ชุดเดียวกับ base 33 = 33 เทสต์; regression test ใหม่ 17 unit + 7 integration ผ่านทั้งหมด |

**สิ่งที่ reviewer ควรรู้ก่อนอนุมัติ:**

1. warm latency ของหน้า TOC นิยายขนาดกลาง 2 เรื่อง (365, 541) ช้ากว่าเดิม 35 และ 55 ms ต่อครั้ง (+12 %, +15 %) ส่วนใหญ่จาก GC ที่เพิ่มขึ้น; อีก 15 จาก 17 เคสเท่ากันหรือดีกว่า และนิยายใหญ่สุดใช้เวลาเท่ากัน (~4.9 s) — แลกกับ heap สูงสุดที่ลดลงครึ่งหนึ่ง (§5.2)
2. contract ที่แคบลง: `admin.getAllEpisodes` คืนเฉพาะ 8 ฟิลด์ identity/sale, และ `items[].episode` ใน `admin.payments.*` กับ `admin.orders.detail` ไม่มี `content` — ไม่มี client code อ่านฟิลด์ที่หายไป (§6)
3. ยังไม่มีหลักฐานจาก production โดยตรง (access log / heap limit จริง / ขนาด content ต่อนิยาย) — รายการที่ขอให้เก็บเพิ่มอยู่ใน [§7](#7-what-is-still-needed-from-production-read-only)) สิ่งที่พิสูจน์ใน local คือ "โค้ด base commit ทำให้ OOM ซ้ำได้ที่สเกล production ด้วย query ที่ระบุตัวได้ และ branch นี้ไม่ OOM"
4. `pnpm build` ใน local ต้องส่ง `VITE_PAYMENT_QR_IMAGE_URL` ค่า placeholder ทาง command line (gate ของโปรเจกต์เอง) — artifact ใช้สำหรับ soak เท่านั้น ไม่ได้สร้างไว้ deploy (§5.4)

---

## 1. Incident facts (as reported)

- 19 Dec 2026 (Asia/Bangkok): "JavaScript Heap Out of Memory" + container restart at **00:56:16, 00:59:24, 01:05:34, 01:10:54, 01:16:06, 01:42:50** — six times in 47 minutes.
- Both while a backup was running and while none was.
- No database lock found. MariaDB 11.4.10, 165 tables, backup ≈ 18.59 GB.
- Production HEAD at the time: `8ae8a49` (merge of PR #191).

## 2. Root cause

### 2.1 The statement that kills the process

```ts
// server/db.ts @ 8ae8a49
export async function getAllEpisodes() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(episodes).orderBy(desc(episodes.createdAt));   // SELECT * FROM episodes — no WHERE, no LIMIT
}
// server/routers.ts @ 8ae8a49
getAllEpisodes: authorCatalogProcedure.query(async ({ ctx }) => {
  if (ctx.user.role === "author") return db.getEpisodesForAuthor(ctx.user.id);
  return db.getAllEpisodes();
}),
```

`episodes.content` is **7.03 GB over 50,296 rows** in production (measured from the backup's table section sizes; no row content read). mysql2's default query API buffers the *entire* result set in the V8 heap before the promise resolves. A full-table read therefore needs the whole 7 GB of text in JavaScript strings at once — more than any heap limit Node configures by default, and more than a single container can sensibly be given.

It is called from exactly one place: `client/src/pages/AdminEpisodeImportPage.tsx` (`trpc.admin.getAllEpisodes.useQuery()` on mount, route `/admin/import-episodes`), which then filters the result to one novel client-side and only ever reads `id`, `novelId` and `episodeNumber`. In other words: **opening the episode-import page as an admin aborts the server process**, and reloading the page after the restart does it again. That matches an incident that recurs every 3–6 minutes without any scheduled job involved.

The same page also had no way to ask for one novel: the procedure took no input, so passing `novelId` was ignored (reproduced — see §5.2, `admin.getAllEpisodes … -n581`).

### 2.2 Why it is not a leak, a timer, the backup, or PR #191

| Hypothesis | Finding |
|---|---|
| Memory leak / unbounded cache | None found. Every other endpoint profiled returns to its post-call floor; the heap rises only while the heavy result is alive (§5.2). The growth in the failing call is linear from the first row — allocation of one result set, not accumulation across requests. |
| Background job / scheduled task | No job runs by default: the workspace publish worker is gated behind `WORKSPACE_PUBLISH_EXTERNAL_PROVIDER_ENABLED` + production identity, notifications are driven by an external scheduler calling a one-shot CLI. None of them loads `episodes.content`. |
| Backup | `mariadb-dump --single-transaction` takes no locks. It saturates disk I/O, which slows every page load but creates no memory in the app. The abort is reproduced with no backup running at all (§5.5); the base commit was not run with one, because it already dies without it. On this branch a full dump of the same 7 GB database runs twice during the soak with no restart and no memory effect (§5.6) — so "it also crashed while a backup ran" needs no second cause. |
| PR #191 (the deploy just before) | Changed five files relative to the previous main (`git diff --stat 8ae8a49^1 8ae8a49`): `scripts/lib/hybridHealthMetadata.mjs`, its `.d.mts`, its two test files and one doc. None is on the failure path — `server/db.ts`, `server/routers.ts` and the import page are those of the previous main. The defect exists in the base commit independently of it; the deploy only coincides with someone opening the import page. |
| Heap limit set too low | The heap limit is not pinned anywhere in the repo (no `NODE_OPTIONS`, no Dockerfile) — the platform default applies. Raising it only postpones the abort: the table is 7 GB (§5.2, doubled-heap run). Raising the limit is not the fix. |

### 2.3 The defect class — every site that materialises `episodes.content` it does not need

All 64 query sites on `episodes` were classified. Sites that can hold more than one row's text:

| # | Site (base commit) | Text loaded | What the text was used for | Exposure |
|---|---|---|---|---|
| 1 | `db.getAllEpisodes()` / `db.getEpisodesForAuthor()` | whole table / an author's whole catalogue | nothing (`id`, `novelId`, `episodeNumber` only) | every mount of `/admin/import-episodes` — **deterministic abort** |
| 2 | `db.getOrderItems()` → `admin.payments.pending`, `.approved`, `admin.orders.detail` | one full row per order item, 50 orders per list | nothing — and returned to the browser | Admin Dashboard loads both lists on mount |
| 3 | `novels.episodes` | every episode of a novel | `hasContent` (`String(content).trim()`) and heading lines of packages | public, every novel page view |
| 4 | `reader.myLibrary` | every episode the reader owns | nothing | library page |
| 5 | `cart.get` / `cart.add` | one full row per cart item | nothing | cart |
| 6 | package ZIP import (3 call sites) | every episode of the novel | `id`, `episodeNumber`, `fileUrl` | admin import |
| 7 | `lockEpisodeByCanonicalIdentity` | every episode of the novel, `FOR UPDATE` | matching `episodeNumber`, then one row's text | every workspace editorial approval |

### 2.4 Two retention amplifiers found while validating (both pre-existing)

These do not cause the abort on their own, but they explain why memory stayed high between requests and why "it also crashed when nobody was importing":

1. **mysql2 keeps the last buffered result set of every idle pool connection reachable.** The finished `Query` object stays as `connection._command` until that connection runs another command, and in callback mode (what drizzle's promise wrapper uses) that object holds every row it received. Measured with a real novel (probe `tools/probe-idle-connection-retention.mjs`): after one buffered read of the 438 MB novel and a forced full GC, **355 MB stays live**; after `SELECT 1` on the same connection it drops to **18 MB**. With the default pool of 10, up to ten large results can survive GC at once.
2. **A package's table of contents pinned the package's whole text.** `line.trim()` over a line of a multi-megabyte package returns a V8 sliced string that references the entire text, so every TOC title kept its package alive for the life of the response. Measured with the real data and the real functions (probe `tools/probe-toc-title-retention.mjs`): **219 MB live** with the TOC result alive, **25 MB** once titles are independent copies.

## 3. The fix

Principles: never hold chapter text that is not going to be used; keep every response byte-for-byte identical; do not touch money paths; do not change the heap limit.

| File | Change |
|---|---|
| `server/services/novelEpisodeCatalogService.ts` (new) | `streamNovelEpisodeRows(novelId, reduce)`: runs the base commit's statement (`SELECT * FROM episodes WHERE novelId = ? ORDER BY episodeNumber`) as a **cursor** — rows are delivered one at a time from the socket, `reduce` sees each full row and returns what to keep, and the row is garbage before the next arrives. The heap holds at most one episode's text (16 MB is the MEDIUMTEXT ceiling) whatever the novel's size. No callback is registered on the driver query, so no row array is accumulated (this also avoids amplifier 2.4.1). The connection is checked out for the cursor and released on every path (success, reducer throw, stream error). |
| `server/services/episodeColumns.ts` (new) | `EPISODE_METADATA_COLUMNS` (every `episodes` column except `content`), `episodeRowFromDriverValues` (maps a raw driver row through each column's own drizzle decoder — the same booleans/decimals/dates/nulls drizzle returns), `omitEpisodeContent`. |
| `server/routers.ts` — `novels.episodes` | Streams the novel and reduces each row with the **same functions as the base commit** (`computeContentFlags`, `resolveSaleMode`, `projectPackageToc`), dropping `content` inside the stream. Entitlement enrichment (progress, package coverage, paid purchases, per-row `hasPurchased`, lease check for `fileUrl`) is unchanged. |
| `server/routers.ts` — `admin.getAllEpisodes` | Now takes an optional `{ novelId }` and returns **identity/sale rows only** (`id, novelId, episodeNumber, title, saleMode, isPublished, isFree, price`) through `db.listEpisodeIdentityRows`. An author is always restricted to their own novels (enforced in SQL, not by the client); an admin may omit `novelId` and get the whole catalogue's identity rows (~11 MB for 50k episodes instead of 7 GB of text). |
| `server/db.ts` | `getAllEpisodes` / `getEpisodesForAuthor` **deleted**. Added `getEpisodeMetadataById`, `getEpisodeMetadataByNovelId`, `listEpisodeIdentityRows`. `getOrderItems` embeds the episode row **without `content`**. `getEpisodesByNovelId` kept for the export path only, with a warning docstring. |
| `server/routers.ts` — `reader.myLibrary`, `cart.get`, `cart.add` | Select only the columns they return / read. |
| `server/services/packageZipImportService.ts` | Three whole-novel loads → `getEpisodeMetadataByNovelId`. |
| `server/workspace/editorialApproval.service.ts` — `lockEpisodeByCanonicalIdentity` | Locks the same rows as before (every episode of the novel, `FOR UPDATE`) but reads only `id, episodeNumber` back; the one matched row is then re-read in full by primary key. Lock set unchanged, text read reduced to one row. |
| `server/services/packageTocProjectionService.ts` | TOC titles are independent copies of their characters (amplifier 2.4.2). Same characters, same response. |
| `server/services/readerService.ts` | Type only: `toCommerceEpisodeMetadata` accepts a content-free row. |
| `client/src/pages/AdminEpisodeImportPage.tsx` | `getAllEpisodes.useQuery({ novelId }, { enabled: novelId !== undefined })` — asks for the selected novel only; the query stays off until one is selected. |
| `scripts/lib/episodeContentGuard.mjs` + `server/episodeContentLoading.static.test.ts` (new) | Static guard: a bare `select().from(episodes)` is allowed only for single-row reads (`.limit(1)`) in an allowlist, or inside the two definitions that are allowed to read several rows (the export-only loader and the streaming cursor); `getEpisodesByNovelId` may be called only from the export; `getAllEpisodes(`/`getEpisodesForAuthor(` must stay deleted. |

### 3.1 A design that was built, measured and rejected

The first fix computed `hasContent` in SQL (`content REGEXP '[^<every code point String.prototype.trim() removes>]'`, equivalence verified on MariaDB 11.4.10) and read package text in 8 MiB byte-budgeted batches. Responses were byte-identical (differential 41/41) and the OOM was gone, but on the largest novel the anonymous TOC got **slower** than the base commit (6.0 s → 8.9 s): on this MariaDB any scalar function over a `MEDIUMTEXT` makes InnoDB fetch the full blob for every row, and the packages were read a second time. It was replaced by the streaming cursor, which reads the novel exactly once (like the base commit), needs no SQL-side re-implementation of JavaScript semantics, and is 4.7× faster on that novel. The rejected run is kept as `profiles/after-designR-sql-regexp/`.

## 4. How it was reproduced

Synthetic database at production scale, generated deterministically — no customer data was used or read (the production backup was parsed for **table section sizes only**).

| | Production (from backup sizes) | Synthetic |
|---|---|---|
| `episodes` rows / `content` bytes | 50,296 / 7.03 GB | 50,296 / 7.03 GB |
| largest novel | unknown (requested, §7) | 4,131 episodes / 438 MB |
| `novels` / `users` | 830 / 794 | 830 / 794 |
| `orders` / `orderItems` / `purchases` / `episodePurchases` | 7,866 / 15,574 / 15,012 / 633 | same |
| `hybridHealthMetadata` | installed, complete | installed, complete |
| Per-novel sizes | unknown (requested) | Zipf(0.85), 15 % packages (modelled — **assumption**) |

Environment: MariaDB 11.4.10 in Docker (same major as production), Node 24, each profiled process in its own container with a cgroup memory cap and an explicit `--max-old-space-size`, driven through the real `appRouter.createCaller` (same middleware chain as HTTP). Generator: `scripts/heap-oom/synthesize-production-scale.mjs` (refuses anything but loopback + database `ipenovel_test` + `--confirm SYNTHETIC_ONLY`).

## 5. Verification

### 5.1 Responses are identical

Every profiled procedure's response was saved before and after and compared (`scripts/heap-oom/compare-responses.mjs`, `logs/compare-responses-final.log`): **41 compared, 41 pass, 0 mismatch.**

| Response | Files | Result |
|---|---|---|
| `novels.episodes` — 11 novels (10 to 4,131 episodes, up to 438 MB of text) × anonymous, reader 50, admin 1 | 33 | **byte-identical** (same sha256), including the 8,263,179-byte response of the largest novel |
| `reader.myLibrary` (3 sessions/forms), `orders.list`, `cart.get` | 5 | **byte-identical** |
| `admin.payments.pending`, `admin.payments.approved`, `admin.orders.detail` — embed each order item's episode row | 3 | identical once `content` is removed from the **before** document (134 / 121 / 3 keys) — the only intended change. Responses 152.7 MB → 0.48 MB, 128.5 MB → 0.45 MB, 5.4 MB → 0.01 MB |
| `admin.getAllEpisodes` — scoped forms, after-only (the base commit aborted on every form) | 5 | listed for reference |

Note on novel 831 (the edge-case fixture): its rows carry `publishedAt = 02:39:05 UTC` on the day of the run, and the first "before" dumps were taken 90 s earlier. The base commit's own rule (`publishedAt > asOf ⇒ displayUpdatedAt = null`, `server/novelDisplayTimestamp.ts`) therefore differed from dumps taken later — not a code difference. The three "before" responses were retaken on the base commit at the same time as the "after" ones; the earlier files are kept in `profiles/before/superseded-time-dependent-n831/`.

### 5.2 Memory and latency

**Memory** — one cold call per fresh container with a cgroup limit (1.5 × the V8 heap limit), real router, same synthetic rows (`scripts/heap-oom/dump-matrix.sh`). MB; "after GC" is `heapUsed` after a forced full GC once the response is serialized, i.e. what the call left behind. The complete 65-row table with external memory, GC counts and response sizes is `logs/benchmark-table.md` (`scripts/heap-oom/benchmark-table.mjs`).

| Procedure · session · novel | Heap limit | Before (8ae8a49): peak heap / after GC / peak RSS | After: peak heap / after GC / peak RSS | Peak heap |
|---|---|---|---|---|
| `admin.getAllEpisodes` · admin 1 · whole catalogue | 1024 | **heap OOM** — exit 139 after 25.6 s (990 / — / 1,225) | 113 / 113 / 373 — 11.3 MB response | — |
| same, heap limit doubled | 2048 | **heap OOM** — exit 139 after 44.8 s (1,989 / — / 2,265) | 113 MB at half that limit | — |
| `admin.getAllEpisodes` · admin 1 · `{ novelId: 581 }` | 1024 | **heap OOM** — exit 139 after 25.1 s (the input was ignored) | 99.5 / 83.9 / 308 | — |
| `admin.getAllEpisodes` · author 3 · own novels | 1024 | 184 / 184 / 455 — 68.1 MB response | 101 / 82 / 293 — 0.1 MB | −83 |
| `admin.payments.pending` · admin 1 | 1024 | 305 / 305 / 609 — 146 MB response | 112 / 88 / 317 — 0.5 MB | −193 |
| `admin.payments.approved` · admin 1 | 1024 | 274 / 274 / 571 — 123 MB response | 106 / 88 / 309 — 0.4 MB | −168 |
| `admin.orders.detail` · admin 1 | 1024 | 93 / 90 / 311 — 5.1 MB response | 91 / 83 / 286 — 0.01 MB | −2 |
| `novels.episodes` · anonymous · 581 (438 MB of text) | 1024 | 431 / 291 / 722 | 112 / 98 / 354 | −318 |
| `novels.episodes` · reader 50 · 581 | 1024 | 634 / 296 / 911 | 227 / 103 / 485 | −407 |
| `novels.episodes` · admin 1 · 581 | 1024 | 644 / 296 / 935 | 231 / 103 / 493 | −413 |
| `novels.episodes` · anonymous · 581 | 2048 | 470 / 291 / 807 | 128 / 98 / 441 | −342 |
| `novels.episodes` · reader 50 · 581 | 2048 | 660 / 296 / 998 | 301 / 103 / 639 | −359 |
| `novels.episodes` · anonymous · 715 | 1024 | 278 / 276 / 563 | 111 / 89 / 363 | −166 |
| `novels.episodes` · anonymous · 541 | 1024 | 223 / 223 / 511 | 112 / 86 / 357 | −111 |
| `novels.episodes` · anonymous · 365 | 1024 | 211 / 192 / 477 | 111 / 85 / 352 | −101 |
| `novels.episodes` · anonymous · 765 | 1024 | 179 / 164 / 452 | 110 / 83 / 346 | −69 |
| `novels.episodes` · anonymous · novels 1, 100, 300, 500, 830, 831 | 1024 | 93–102 / 81–92 / 286–332 | 90–103 / 81–83 / 282–321 | −11 … +9 |
| `reader.myLibrary` (3 forms), `orders.list`, `cart.get` | 1024 | 87–111 / 82–87 / 286–304 | 90–101 / 81–86 / 293–298 | −10 … +12 |

What the table says:

- The whole-table read does not fit at any limit tried: doubling the heap only moved the abort from 25.6 s to 44.8 s. The heap limit is not the variable.
- `novels.episodes` on the largest novel peaks at 112 MB instead of 431 MB (anonymous) and leaves 98 MB behind instead of 291 MB; the same call signed in peaks at 227–231 MB instead of 634–644 MB. Signed-in calls cost more than anonymous ones on both trees (per-reader entitlement enrichment), before and after.
- The payment review lists stop loading 123–146 MB of chapter text each and return 0.4–0.5 MB.
- Endpoints that only changed their projection (`orders.list`, `cart.get`, `reader.myLibrary`, small novels) are within ±12 MB of the base commit: the reading itself was never the cost, the text was.

**Latency** — warm, interleaved (`scripts/heap-oom/warm-latency.mjs`, `profiles/warm/`): every run makes the call once cold and then five more times in the same warm process with a forced full GC before each; base and candidate runs alternate and the order flips each round; median of 10 warm calls. The matrix's single cold calls are not comparable on this shared host — the same endpoint moved by hundreds of ms between runs, and the 100–300 ms of a cold call is first-call work, not the procedure.

| Procedure · session · novel | Warm calls (base / candidate) | Median before | Median after | Δ | After / before | Cold first call before → after |
|---|---|---|---|---|---|---|
| `novels.episodes` anonymous · 1 | 10 / 10 | 8 ms | 9 ms | +1 ms | 1.13× | 82 → 58 ms |
| `novels.episodes` anonymous · 300 | 10 / 10 | 4 ms | 5 ms | +1 ms | 1.13× | 37 → 37 ms |
| `novels.episodes` anonymous · 500 | 10 / 10 | 32 ms | 33 ms | +1 ms | 1.03× | 201 → 104 ms |
| `novels.episodes` anonymous · 765 | 10 / 10 | 237 ms | 244 ms | +7 ms | 1.03× | 467 → 396 ms |
| `novels.episodes` anonymous · 365 | 10 / 10 | 304 ms | 339 ms | +35 ms | 1.12× | 602 → 410 ms |
| `novels.episodes` anonymous · 541 | 10 / 10 | 368 ms | 423 ms | +55 ms | 1.15× | 757 → 526 ms |
| `novels.episodes` anonymous · 581 | 10 / 10 | 4,933 ms | 4,940 ms | +7 ms | 1.00× | 6,047 → 5,165 ms |
| `novels.episodes` reader 50 · 300 | 10 / 10 | 17 ms | 17 ms | ±0 | 1.00× | 41 → 36 ms |
| `novels.episodes` reader 50 · 581 | 10 / 10 | 6,881 ms | 6,731 ms | −150 ms | 0.98× | 7,629 → 7,046 ms |
| `novels.episodes` admin 1 · 581 | 10 / 10 | 7,283 ms | 7,167 ms | −117 ms | 0.98× | 7,404 → 7,501 ms |
| `reader.myLibrary` reader 50 | 10 / 10 | 34 ms | 31 ms | −3 ms | 0.91× | 69 → 40 ms |
| `cart.get` reader 50 | 10 / 10 | 6 ms | 5 ms | −1 ms | 0.83× | 15 → 8 ms |
| `orders.list` reader 43 | 10 / 10 | 38 ms | 28 ms | −10 ms | 0.74× | 72 → 55 ms |
| `admin.payments.pending` admin 1 | 10 / 10 | 452 ms | 129 ms | −324 ms | 0.28× | 629 → 179 ms |
| `admin.payments.approved` admin 1 | 10 / 10 | 400 ms | 136 ms | −265 ms | 0.34× | 576 → 173 ms |
| `admin.orders.detail` admin 1 | 10 / 10 | 20 ms | 9 ms | −11 ms | 0.44× | 42 → 20 ms |
| `admin.getAllEpisodes` author 3 | 10 / 10 | 131 ms | 7 ms | −124 ms | 0.05× | 749 → 16 ms |

- A table of contents is bounded by reading the chapter text out of MariaDB on both trees: the largest novel takes the same ~4.9 s anonymous and ~6.7–7.3 s signed in, warm, before and after. Removing the heap cost did not remove that read, and this branch does not claim a faster storefront.
- The admin surfaces that embed order items are ~3× faster and the author's episode list ~19× faster, because the text is no longer transferred.
- **One measured cost.** Two mid-size, package-heavy novels (365 and 541) take 35 ms and 55 ms longer per warm call (+12 %, +15 %). About half of it is extra GC time (novel 541, cold call: 21 collections instead of 11, +22 ms of GC): rows are now allocated and dropped one at a time instead of being kept alive until the end. The rest is inside what this host moves between rounds for a neighbouring novel (765: 222–257 ms). It was not tuned further: the same two novels drop from 211–223 MB to 111–112 MB peak and from 192–223 MB to 85–86 MB after GC, and their cold first call is faster (602 → 410 ms, 757 → 526 ms).

Retention probes (forced full GC, same data, same functions):

| Probe | Result |
|---|---|
| `tools/probe-stream.mjs` — streaming cursor over the 438 MB novel | 1.26 s, peak heap **41 MB**, post-GC **8 MB** (baseline 9 MB) |
| `tools/probe-idle-connection-retention.mjs` — buffered read via drizzle | **355 MB** live after GC → 18 MB after the connection's next command; streamed: 18 MB |
| `tools/probe-toc-title-retention.mjs` — TOC result alive | titles as before: **219 MB**; titles copied: **25 MB** |
| `tools/probe-drizzle-row-mapping.mjs` — raw streamed rows vs drizzle rows | 0 mismatches over 64 rows × 21 columns |

### 5.3 Regression tests (added)

| Test | What it pins |
|---|---|
| `server/services/novelEpisodeCatalogService.test.ts` (7) | The cursor runs the base commit's statement; each row goes through its column's decoder; only what `reduce` returns is kept; a novel without episodes gives an empty list; the pooled connection is released on success, on a throwing reducer and on a failed stream; a handle without a mysql2 client is refused; the callback-API pool that `drizzle(url)` exposes in production is used through `.promise()`. |
| `server/novelEpisodesHeapSafety.test.ts` (7) | Router wiring: `novels.episodes` goes through the stream and never through the buffering loader; staged rows stay invisible; `content`/`contentBytes` never leave the stream or the response; entitlement enrichment unchanged; `admin.getAllEpisodes` scoping (admin, author, foreign novel, plain user, invalid input); cart uses the content-free row. |
| `server/episodeContentLoading.static.test.ts` (3) | The guard reports **zero** violations on the branch, and its **negative control** flags the base-commit shapes (`getAllEpisodes` whole table, `novels.episodes` via `getEpisodesByNovelId`, the novel-wide `FOR UPDATE`, an unbounded raw `content` select). |
| `server/novelEpisodesHeapSafety.integration.test.ts` (7, real DB) | `novels.episodes` equals the **base-commit algorithm** recomputed from full rows on 12 adversarial rows (NULL, empty, every trim-whitespace class, a character `trim()` keeps, CRLF/BOM packages, staged row, legacy file) for anonymous, buyer and admin; buyer entitlement and admin preview; identity-row scoping and author isolation; `getOrderItems`, `orders.list`, `cart.get`, `reader.myLibrary` equal to the full row minus text. |

Guard CLI evidence: `logs/guard-branch-final.log` (0 violations) vs `logs/negative-control-base-commit.log` (12 violations, exit 1).

### 5.4 Gates

| Gate | Result | Log |
|---|---|---|
| `pnpm check` (`tsc --noEmit`) | exit 0 | `logs/pnpm-check-final.log` |
| `pnpm build` (preflight + client bundle + server bundle) | exit 0. The project's production-build gate requires `VITE_PAYMENT_QR_IMAGE_URL`; the local build was given a placeholder (`https://example.invalid/…`, a host that cannot resolve) on the command line only — nothing was written to the repository. **The local artifact exists for the soak test and is not deployable**; a real build supplies its own value. | `logs/pnpm-build.log` |
| Release gate — unit suite against `docs/test-baseline-snapshot.json` | **PASS**: 0 new failures; 226 known baseline failures; 10 fixed since the snapshot; 0 collection errors; 0 failure-to-skip conversions (615 files, 7,803 tests) | `logs/test-gate-final.log` |
| Integration suite, full run on both trees against the same disposable MariaDB | candidate 1,171 passed / 33 failed; base 1,164 passed / 33 failed — **the same 33 tests by name, no difference in either direction**. The candidate's extra file is this branch's new integration test (7 passing) | `logs/it-suite-2.log`, `logs/it-suite-base-full.log`, `logs/it-triage-summary.md` |
| Tests added by this branch | 17 unit (7 + 7 + 3) and 7 integration — all passing | §5.3 |
| Static guard, command line | branch: 0 violations; base commit: 12 violations, exit 1 | `logs/guard-branch-final.log`, `logs/negative-control-base-commit.log` |

The 33 integration failures are the same on the base commit and are properties of the local test database or of test order, not of this change: 21 read MySQL 8 `performance_schema` lock tables that MariaDB 11.4 does not have, 2 are foreign-key `RESTRICT` vs `NO ACTION` differences, 4 are `migration-0032` partial-state cases, 3 are `authorSales`, and 3 (`firstEventE2E`, `catalogDraftGuard`, `financialAnalytics`) pass on a fresh database and fail only after other files have written to the shared one.

### 5.5 Crash demonstration — base commit vs this branch, built server, real HTTP

`scripts/heap-oom/soak.mjs --crash-demo` (`logs/soak/before-crash-demo.*`, `logs/soak/after-crash-demo.*`). Each side runs its **built** artifact (`index.js`, `migrate.mjs`, `notifications-tick.js`, `public/` — archived with sha256 in `dist-before/` and `dist-after/`, plus the unchanged `drizzle/` folder the server needs at startup) as `NODE_ENV=production node --max-old-space-size=1024 dist/index.js`, in a container capped at 1536 MB with `--restart=on-failure`, against the synthetic database over real HTTP. One operator sequence is replayed round after round: sign in as admin → open the dashboard (`admin.payments.pending`, `admin.payments.approved`) → open `/admin/import-episodes` (`admin.getAllEpisodes`, first as a still-cached old client sends it — no `novelId` — then for one novel) → open the storefront's largest novel.

| | Base commit 8ae8a49 | This branch |
|---|---|---|
| `admin.payments.pending` | 200 in 2.3–2.5 s | 200, median 170 ms |
| `admin.payments.approved` | 200 in 2.0–2.2 s | 200, median 151 ms |
| `admin.getAllEpisodes({})` | **process aborted ~20 s into the request — every time** (2 of 2) | 200, median 740 ms (20 of 20) |
| `admin.getAllEpisodes({ novelId })` | **process aborted** — the input was ignored (1 of 1) | 200, median 90 ms (20 of 20) |
| `novels.episodes` of the largest novel | 200 in ~5.1 s | 200, median 5.1 s |
| Container restarts | **3 in 2.1 minutes** — at +40 s, +69 s, +121 s; the loop then stopped | **0 in 10.5 minutes** (20 full rounds, 100 requests, 0 errors) |
| Process log | `FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory` ×3 — the production message | no heap error |
| Heap: highest sample / after each forced GC | 994 MB / — | 180 MB / 78–91 MB, flat for the whole run |

The base-commit column is the incident: each time an admin opens the episode-import page the process dies about twenty seconds later, the platform restarts it, and a browser that reloads the page does it again. It was reproduced with no backup running, with the two in-process switches that can be on in production turned on (the workspace publish worker and hybrid-health metadata; production's actual values are requested in §7), and with a heap limit of 1024 MB; §5.2 shows that 2048 MB only delays it.

### 5.6 Soak test

`scripts/heap-oom/soak.mjs` (`logs/soak/after-soak.*`, table in `after-soak.report.md`). The built artifact of this branch, production mode, heap limit 1024 MB, container 1536 MB, 4 CPUs, `--restart=on-failure`; memory sampled every second over the inspector and a forced full GC every minute (the "is anything still retained?" signal).

- **Workload:** concurrent anonymous storefront traffic (catalog, tables of contents weighted by novel size, search, home, SPA pages), 20 signed-in readers (library, cart, orders, wallet, progress, reading free chapters), an admin (dashboard including both payment review lists, episode management, hybrid health, `admin.getAllEpisodes` — scoped, plus unscoped 49 times) and an author.
- **Background work:** the notification delivery tick (the external scheduler's one-shot CLI) once a minute, and a full `mariadb-dump --single-transaction` of the 7.1 GB database during each backup phase.

| Phase | Minutes | Concurrent actors | Peak heap | Peak RSS | Heap after each forced GC (min–max) |
|---|---|---|---|---|---|
| idle — platform health probes only | 5 | 0 | 80 MB | 211 MB | 78–79 MB |
| mixed | 20 | 35 | 350 MB | 688 MB | 93–147 MB |
| mixed + backup | 15 | 35 | 294 MB | 672 MB | 95–126 MB |
| burst + admin + backup | 15 | 70 | 290 MB | 662 MB | 102–161 MB |
| cooldown, idle | 10 | 0 | 194 MB | 605 MB | 97 MB — ten samples in a row |

**Result: 65.3 minutes, 0 restarts, no heap error in the process log.**

- **Requests:** 203,753 — anonymous 163,471, readers 28,884, admin 7,321, author 4,077; **none unreachable** (no dropped connection). 4,944 were not 2xx, all of them the application answering as designed: 4,427 × `429 Novel search is busy` (the app's search concurrency limiter under 24–48 anonymous actors) and 517 × `404 NOT_FOUND` from `novels.detail` for novels that are not publicly visible. No 5xx.
- **With the backup running:** two full dumps (7.10 GB in 84 s and 88 s) overlapped the mixed and burst phases; neither phase is higher in memory or error count than the phase before it (table above). The backup is not a memory factor.
- **Background jobs:** 60 notification ticks, every one exit 0. The in-process workspace publish worker was on for the whole run (`"component":"workspace-publish-worker","event":"started","pollMs":5000` in the server log).
- **Memory after GC does not grow with time.** Idle floor 78–79 MB. Under load the after-GC heap moves with the number of requests in flight (93–161 MB) and shows no upward trend inside any phase — each loaded phase ends within a few MB of where it began, after a higher peak in between (mixed 98 → 96 MB, mixed + backup 95 → 109, burst 107 → 110). Ten idle minutes then hold exactly 97 MB: 19 MB above the cold idle floor (compiled code and warmed pools after 200k requests), with no movement across the ten samples. Peak heap 350 MB is 34 % of the limit; peak RSS 688 MB is 45 % of the container.

Latency under that load (the host also runs unrelated workloads; 4 CPUs shared by 35–70 actors and a dump):

| Request | Count | Errors | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|
| `novels.episodes` anonymous (all novel sizes) | 15,999 | 0 | 275 ms | 1,545 ms | 4,994 ms | 8,237 ms |
| `novels.episodes` signed-in reader | 3,811 | 0 | 1,151 ms | 5,526 ms | 9,072 ms | 14,185 ms |
| `novels.detail` anonymous | 16,024 | 466 (404, not public) | 228 ms | 1,078 ms | 1,866 ms | 3,608 ms |
| `reader.myLibrary` | 1,465 | 0 | 379 ms | 2,317 ms | 3,706 ms | 6,331 ms |
| `reader.getEpisode` (free chapter) | 1,446 | 0 | 482 ms | 2,903 ms | 4,291 ms | 5,864 ms |
| `cart.get` | 1,389 | 0 | 426 ms | 2,962 ms | 4,374 ms | 5,545 ms |
| `orders.list` | 1,462 | 0 | 566 ms | 3,235 ms | 4,962 ms | 6,895 ms |
| `admin.payments.pending` | 528 | 0 | 994 ms | 3,553 ms | 5,057 ms | 8,264 ms |
| `admin.payments.approved` | 539 | 0 | 832 ms | 3,552 ms | 5,047 ms | 6,027 ms |
| `admin.getAllEpisodes({ novelId })` | 514 | 0 | 268 ms | 1,652 ms | 2,623 ms | 3,775 ms |
| `admin.getAllEpisodes({})` — whole catalogue | 49 | 0 | 882 ms | 2,197 ms | 2,242 ms | 2,242 ms |
| `admin.episodes.list` (paginated) | 553 | 0 | 521 ms | 2,042 ms | 3,168 ms | 4,738 ms |
| `admin.hybridHealth.overview` | 526 | 0 | 424 ms | 2,645 ms | 3,974 ms | 5,122 ms |
| `admin.getAllEpisodes({ novelId })` as author | 1,019 | 0 | 377 ms | 1,932 ms | 3,197 ms | 5,047 ms |
| `GET /` and `/novels/:id` (SPA + SEO) | 18,437 | 0 | 42–56 ms | 135–424 ms | 373–818 ms | 805–2,500 ms |
| `/healthz`, `/readyz` | 15,984 | 0 | 26–112 ms | 93–575 ms | 260–1,030 ms | 1,040–2,766 ms |

What this does not show: a base-commit comparison for the same 65 minutes, because the base commit cannot survive the workload's admin part — it restarts on `admin.getAllEpisodes` (§5.5) — and the brief asks for the fixed branch to hold, not for the broken one to be timed. The dry run of the same driver is kept as `logs/soak/after-soak-dryrun.*`.

### 5.7 Financial integrity, buyer entitlement, account isolation

No purchase, grant, refund, upgrade, wallet, ledger, payout or plugin code is touched (the file list in §3 is the whole diff). The only financial-adjacent read that changed is `getOrderItems`, which stops selecting a column nothing read. Evidence, in order of strength:

| Check | Evidence |
|---|---|
| Financial read models return the same data | `orders.list`, `cart.get`, `reader.myLibrary`: byte-identical responses (§5.1). `admin.payments.pending/approved`, `admin.orders.detail`: identical once `content` is removed from the before document — every amount, status, item, discount and timestamp equal. |
| Financial integration tests change no outcome | Full integration suite on both trees: the same 33 tests fail by name on the base commit and here (§5.4); every payment, wallet, refund, coupon, sales-analytics and financial-analytics test file has the same result. |
| Buyer entitlement is computed by the same code on the same inputs | `novels.episodes` reduces each streamed row with the base commit's own `computeContentFlags`, `resolveSaleMode` and `projectPackageToc`; progress, package coverage, paid-purchase and lease checks that decide `canRead`, `isPurchased`, `coveredByOwnedPackage` and `fileUrl` are untouched and receive the same rows. 33 TOC responses byte-identical for anonymous, a reader and an admin (§5.1). |
| Entitlement on adversarial rows | `novelEpisodesHeapSafety.integration.test.ts`: the base-commit algorithm recomputed from full rows equals the streamed result on 12 edge rows (NULL, empty, every whitespace class `trim()` removes, a character it keeps, CRLF/BOM packages, a staged row, a legacy file) for anonymous, a buyer and an admin; `canRead`/preview flags unchanged; a wallet purchase (`episodePurchases`) appears in `reader.myLibrary` exactly as before. |
| Account isolation | `admin.getAllEpisodes` restricts an author to their own novels **in SQL** (`novels.authorUserId = caller`), with or without a `novelId`; an author asking for another author's novel gets `[]` (`author3-foreign-n581`, 11-byte response), for an own novel only that novel; ordinary users are refused by `authorCatalogProcedure`; an invalid `novelId` fails validation. Unit (`novelEpisodesHeapSafety.test.ts`) and integration (identity scoping) tests, plus the scoped profile runs in `logs/benchmark-table.md`. `reader.myLibrary`, `orders.list`, `cart.get` keep their caller-scoped queries. |
| Author catalogue stays the same | `admin.getAllEpisodes` as author 3 (20 novels, 638 episodes): 0.1 MB of identity rows instead of a 68 MB response. Rows are ordered by `createdAt` descending as before, now with `id` descending as a tie-break (the base commit left ties to the database; the only consumer matches by id and episode number). The integration test checks that every returned row equals the full row's same eight fields and that an author never sees another author's novel. |

Not exercised, by the brief's constraints: MCP plugin and payout paths are off and were not enabled; no real customer data, payment provider or production database was involved.

## 6. Rollback readiness

- **No schema, data, configuration or environment change.** Rollback is redeploying the previous image or reverting the single candidate commit.
- **Deploy client and server together.** A new client against an old server sends `{ novelId }`, which the old server ignores (it reads the whole table again); an old client against the new server keeps working (identity rows contain the three fields it reads).
- **Contract changes, all narrowing:** `admin.getAllEpisodes` items no longer carry `content`/`fileUrl`/etc. (8 identity fields — the page reads `id`, `novelId`, `episodeNumber`); `items[].episode` in `admin.payments.pending/approved` and `admin.orders.detail` no longer carries `content` (no client code reads it — verified by search).
- **Unchanged:** all storefront responses (byte-identical, §5.1), purchase/grant/refund/upgrade code and their data paths, the editorial lock set.
- **What rollback would bring back:** the abort on `/admin/import-episodes` and the other sites in §2.3.

## 7. What is still needed from production (read-only)

The root cause is proven on the base-commit code at production scale, but these would tie it to the specific restarts and size the remaining exposure:

1. **Access logs / reverse-proxy logs** around the six restart times for `/api/trpc/admin.getAllEpisodes`, `/admin/import-episodes`, `/admin` (dashboard: `admin.payments.pending`, `admin.payments.approved`) and `novels.episodes` — confirms the trigger sequence.
2. **Runtime limits:** `node -e "console.log(process.version, require('v8').getHeapStatistics().heap_size_limit)"` inside the app container, the container memory limit, and whether `NODE_OPTIONS` is set (name/value of the limit only).
3. **The last ~200 lines of each crashed process's stdout/stderr** before `FATAL ERROR: Reached heap limit` (which request was in flight).
4. **Coolify flags that decide what runs in-process** (names + on/off only): `WORKSPACE_PUBLISH_EXTERNAL_PROVIDER_ENABLED`, `NOTIFICATIONS_ENABLED`, `NOTIFICATIONS_DELIVERY_ENABLED`, `NQA_PRIVATE_INFERENCE_BRIDGE_ENABLED`, `OCR_ENABLED`, `HYBRID_HEALTH_METADATA_ENABLED`.
5. **Size of the remaining exposure** (read-only; these read the text blobs, so run off-peak or on a replica):
   ```sql
   -- largest novels by chapter text
   SELECT novelId, COUNT(*) AS episodes, ROUND(SUM(OCTET_LENGTH(content))/1048576) AS mb
     FROM episodes GROUP BY novelId ORDER BY mb DESC LIMIT 10;
   -- chapter text embedded in the payment review lists (50 pending / 50 approved)
   SELECT p.status, COUNT(*) AS payments, ROUND(SUM(OCTET_LENGTH(e.content))/1048576) AS mb
     FROM (SELECT id, status, orderId FROM payments WHERE status IN ('pending','pending_review','approved') ORDER BY createdAt DESC LIMIT 100) p
     JOIN orderItems oi ON oi.orderId = p.orderId JOIN episodes e ON e.id = oi.episodeId
    GROUP BY p.status;
   ```
6. **Backup job definition** (schedule, `mariadb-dump` flags, target host) — to rule I/O contention in or out as a timing factor.
7. If it recurs before this ships: start one replica with `--heapsnapshot-near-heap-limit=2048` and load the snapshot in DevTools; the retaining constructor names will match §2.3/§2.4.

## 8. Residual risk and recommended follow-ups

Not changed by this fix; none of them is on a default runtime path with a public trigger.

1. **`novelExport.service.ts`** loads a whole novel's text and applies `MAX_EXPORT_*` caps afterwards (admin-only, explicit action). It can use `streamNovelEpisodeRows` to cap while streaming.
2. **mysql2 idle-connection retention (§2.4.1)** applies to every large buffered query in the app, not only `episodes`. Options: keep result sets small (done here for the heavy ones), or clear the finished command on pool `release` (private API — needs a decision), or track an upstream fix.
3. **Workspace draft read models** over `workspaceEditorialDraftParagraphs` (8.89 GB / 20.5 M rows) — flagged by the audit as needing per-call bounds; not exercised by the incident path.
4. **Other audit findings without an incident link:** `financialAnalytics` aggregation width, image upload decode-before-check, `sharp` without a pixel cap, `express` 50 MB JSON body limit, no memory telemetry in `/healthz`.
5. **Hybrid-health trigger semantics:** `hybridHealthMetadata.hasPlaintext` is derived with SQL `TRIM()` (ASCII space only), which is not the same as `String.prototype.trim()` — a whitespace-only chapter is "plaintext" there and "no content" in the storefront. Dashboard-only today; noted so nobody wires entitlement to it.
6. **Pool occupancy:** a streamed TOC holds one pool connection for the duration of the cursor, exactly as the buffered query did, but for less time.

## 9. Evidence index

Everything is under `C:\ai-workspace\ipe-heap-01-evidence\` (outside the repository, 564 MB).

| Path | Content |
|---|---|
| `profiles/prod-dump-table-sizes.json` | Production table sizes from the backup's section markers |
| `profiles/before/`, `profiles/after/` | One profile per label for the base commit and this branch — summary, 100 ms samples, child log — and the saved responses (`resp/`); 64 labels on the base commit and 65 on this branch (the scoped forms of `admin.getAllEpisodes` have no base counterpart) |
| `profiles/warm/` | The interleaved warm latency runs (`base/`, `candidate/`, `results.json`, `warm-latency.md`) |
| `profiles/after-designR-sql-regexp/` | The rejected SQL-side design (§3.1) |
| `profiles/after-run1-host-loaded/`, `profiles/before/superseded-time-dependent-n831/`, `logs/superseded/` | Runs kept for traceability but not quoted: taken while another suite ran, or before the fixture's `publishedAt` |
| `logs/benchmark-table.md`, `logs/compare-responses-final.log` | Memory table generator output; the 41-pair differential |
| `logs/matrix-*.log`, `logs/baseline-extras*.log` | Every profile run of the before/after matrix |
| `logs/warm-latency.log`, `logs/warm-latency-table.log` | The warm latency benchmark |
| `logs/guard-branch-final.log`, `logs/negative-control-base-commit.log` | Static guard on both trees |
| `logs/probe-*.log`, `tools/probe-*.mjs`, `tools/query-sites.mjs` | Retention / streaming / row-mapping / `trim`-equivalence probes; the query-site census |
| `logs/pnpm-check-final.log`, `logs/pnpm-build.log`, `logs/pnpm-build-base-client.log`, `logs/test-gate-final.log` | `tsc`, both builds, release gate |
| `logs/it-suite-2.log`, `logs/it-suite-base-full.log`, `logs/it-triage-*.log`, `logs/it-triage-summary.md` | Integration suite on both trees and the comparison |
| `logs/soak/post-build-chain.log` | The chain that produced everything below, in order, with timestamps |
| `logs/soak/before-crash-demo.*`, `logs/soak/after-crash-demo.*` | Crash demonstrations: driver log, memory samples, container log, summary |
| `logs/soak/after-soak.*`, `logs/soak/after-soak.report.md` | The 65-minute soak: driver log, per-second memory samples, every non-2xx response, container log, summary, tables |
| `logs/soak/after-soak-dryrun.*` | Dry run of the soak driver |
| `dist-before/`, `dist-after/` | The two built artifacts used above (`SHA256`, `SHA256-public`), with `BASE_COMMIT` and `PUBLIC_BUILD.txt` |
| `candidate-commit-message.txt` | The candidate commit's message |
| `tools/post-build-chain.sh`, `tools/run-after-matrix.sh`, `tools/it-triage.sh`, `tools/soak-report.mjs` | Drivers for the evidence runs |

Tools committed with the branch (`scripts/heap-oom/`, `scripts/lib/episodeContentGuard.mjs`); every tool that opens a database refuses anything but the synthetic one: `synthesize-production-scale.mjs`, `edge-case-fixture.mjs`, `payment-review-fixture.mjs`, `profile-run.mjs`, `profile-procedure.ts`, `dump-matrix.sh`, `baseline-extras.sh`, `warm-latency.mjs`, `compare-responses.mjs`, `benchmark-table.mjs`, `soak.mjs`, `episode-content-guard.mjs`.

To reproduce the three headline results on a machine with Docker (each needs the synthetic database from `synthesize-production-scale.mjs` and the two containers described in those scripts):

```bash
# the abort on the base commit and the scoped read on this branch
node scripts/heap-oom/profile-run.mjs --engine docker --source <base worktree> --memory-mb 1536 --heap-mb 1024 \
  --label before-getAllEpisodes --procedure admin.getAllEpisodes --session admin:1 --evidence-dir <dir>
# responses
bash scripts/heap-oom/dump-matrix.sh after dumps && node scripts/heap-oom/compare-responses.mjs
# crash demonstration and soak (nothing else running; the base commit is expected to exit 1)
bash <evidence>/tools/post-build-chain.sh
```

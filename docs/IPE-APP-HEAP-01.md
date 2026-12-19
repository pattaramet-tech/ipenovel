# IPE-APP-HEAP-01: Production heap out-of-memory — root cause, fix and evidence

| | |
|---|---|
| Base | `8ae8a490dd331f062c7f08ceb1cfbc4106a9d627` (origin/main, 2026-12-19) |
| Candidate | `21a6b15891b3cfe1bf896edd4b6077d8744b6fde` — reviewed by the Technical Lead in round 1 (R1) |
| R1 fixes | `3313c6d8b86a70532b77e2eb65197a47f1ccaea0` on top of the candidate — code, tests and evidence tooling; then `0d065cacad45c91ad246d1d6d268cbc2e2df3c9f`, which carries this document as it stood after round 1 (docs only). Local only — not pushed, merged or deployed |
| R2 fix | `485dcce44582e3f03f020a6662d17e107f545cdf` on top — the import page's race conditions (client only) and their tests (§3.3, §5.11); after it, the commit that carries this document as it stands now (docs only). Its server bundle is byte-identical to `3313c6d`'s, so every server measurement in §5 stands for it. Local only — not pushed, merged or deployed |
| Production runtime | **Node.js 22.11.0, V8 heap limit 4,144 MiB** (supplied by the R1 review). Everything under "R1" in §5 ran on exactly that runtime, pinned explicitly (§4) |
| Status | **Final local qualification PASS** — server on `3313c6d` (§5.10), import page on `485dcce` (§5.11); R1 and R2 review items addressed; ready for a draft PR |
| Scope | One server service and its tests, one client page with a new pure module next to it, and evidence tooling. No schema, migration, environment, credential, payout or plugin change |

## สรุปสั้น (Thai summary)

**รากของปัญหา — reproduce ได้ (พิสูจน์ใน local, §2, §5):** query ที่ดึงคอลัมน์ `episodes.content` (MEDIUMTEXT รวม ~7.03 GB ใน production) มาเก็บใน V8 heap ทั้งชุด ทั้งที่ไม่ได้ใช้หรือไม่ได้ส่งกลับให้ client จุดที่ทำให้ process ตายคือ `admin.getAllEpisodes`: `SELECT * FROM episodes` ทั้งตาราง ไม่มี WHERE/LIMIT ซึ่งถูกเรียกทันทีที่เปิดหน้า `/admin/import-episodes` — mysql2 เก็บ result ทั้งชุดใน heap ก่อน promise จะ resolve ดังนั้น heap ไม่ว่าจะตั้งไว้เท่าไรก็ไม่พอสำหรับตาราง 7 GB และ browser ที่ reload หน้าหลัง restart ก็เรียกซ้ำ จุดอื่นใน defect class เดียวกัน: `admin.payments.pending/approved` และ `admin.orders.detail` (ฝัง content ของทุก order item — dashboard โหลดทั้งสอง list ตอนเปิด), `novels.episodes` (public โหลดทั้งนิยายทุกครั้งที่เปิดหน้านิยาย), `reader.myLibrary`, `cart.get/add`, package ZIP import และ workspace editorial lock

**เหตุการณ์ใน production — ยังไม่ยืนยันว่าเกิดจากรากข้อผิดนี้ (§1.1):** การรีสตาร์ท 6 ครั้งของวันที่ 19 ธ.ค. เป็นข้อเท็จจริงที่ได้รับแจ้ง แต่ยังไม่มี access log หรือ log ของ process ที่ตายยืนยันว่าเป็นหน้า import หรือ query ใดที่กำลังทำงานอยู่ สิ่งที่มีคือรูปแบบที่เข้ากันได้ (ตายซ้ำทุก 3–6 นาทีโดยไม่มี scheduled job, ข้อความ error เดียวกับที่ reproduce ได้) และการระบุตัว trigger ที่ทำให้ตายซ้ำได้แน่นอนในโค้ด base commit — ซึ่งเป็นการอนุมาน ไม่ใช่หลักฐานตรง ข้อมูลที่ขอให้เก็บเพิ่มอยู่ใน [§7](#7-what-is-still-needed-from-production-read-only)

**การแก้:** อ่านแบบ **stream ทีละแถวแล้วยุบให้เหลือข้อมูลที่ต้องใช้ก่อนแถวถัดไปมาถึง** (TOC ของนิยาย), เปลี่ยน query ที่ไม่ต้องใช้ content ให้เลือกเฉพาะคอลัมน์ที่ใช้, ลบตัวโหลดทั้งตารางสองตัว (`getAllEpisodes`/`getEpisodesForAuthor`) และให้หน้า import ส่ง `novelId` เสมอ, ไม่ปรับ heap limit, ไม่แตะ business logic การเงิน

**สิ่งที่ R1 เพิ่ม (§3.2):** (1) หน้า import ไม่เหมาว่ารายการตอนที่ยังโหลดไม่สำเร็จเป็น "นิยายว่าง" — ก่อนแก้ ถ้า list ยังโหลดอยู่ โหลดไม่สำเร็จ หรือเพิ่งเปลี่ยนนิยาย ทุกแถวของไฟล์จะถูกส่งไป create ซ้ำ (database ปฏิเสธด้วย unique index แล้วรายงานเป็น error แทนที่จะ skip และในโหมด update แถวเดิมจะไม่ถูกอัปเดตเลย); และรายการถูก refresh หลังทุกการ import บนหน้านั้น (2) cursor ของ TOC สร้าง SQL ก่อนยืม connection และคืน connection ทุกกรณี รวมถึงกรณีที่ database ปิด connection กลางคัน — ซึ่งก่อนแก้จะทำให้ request ค้างไปตลอด (3) ผลวัดบน runtime จริงของ production: Node.js 22.11.0, heap limit 4,144 MiB (§5.8–§5.10)

**สิ่งที่ R2 เพิ่ม (§3.3):** หน้า import ยังมี race อีก 2 กรณี — (1) หลัง Update Existing เสร็จ ปุ่ม Import เปิดอีกครั้งได้ระหว่างที่ยังรีเฟรชรายการตอน (ถ้า `admin.novels.list` ตอบช้า) จึงส่งแถวเดิมซ้ำได้ (2) เมื่อการรีเฟรชจบ หน้าจะล้าง preview และ validation errors ของไฟล์ที่เลือกระหว่างนั้น — แก้ใน `485dcce` (client เท่านั้น): Import ถูกล็อกจนกว่าการรีเฟรชจะจบ และล้างเฉพาะ preview ของไฟล์ที่ import เอง พร้อม regression test ของหน้า 8 ตัว (fail บน HEAD เดิมทุกตัว) และของ pure module อีก 2 ตัว; server bundle เหมือน `3313c6d` ทุกไบต์ หลักฐาน runtime parity และ soak ของ R1 จึงใช้ได้เหมือนเดิม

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
| บน runtime จริงของ production — Node.js 22.11.0, V8 heap limit 4,144 MiB (§5.8, §5.10) | `admin.getAllEpisodes` **ตายด้วย `FATAL ERROR: Reached heap limit` แม้ heap limit จะสูงถึง 4,144 MiB** ทั้งแบบส่ง `novelId` และแบบไม่ส่ง (heap ของ base แตะ 4,056 MB แล้ว process จบแบบ exit 139); `admin.payments.pending` / `.approved` ส่ง response 145.7 / 122.6 MB | heap สูงสุดของหน้าที่วัดเดี่ยว ๆ ไม่เกิน 437 MB (11 % ของ limit) และตอนอ่านพร้อมกัน 717 MB (17 %) กลับมาที่ 76–93 MB หลัง GC; response 46 จาก 46 เหมือน round 1 byte-for-byte; concurrent 24 call / 0 error; crash demo ผ่าน HTTP: base commit รีสตาร์ท 2 ครั้ง ใน 21 นาที ส่วน branch นี้ 80 request / 0 restart; soak 65.5 นาที 51,628 request **0 restart**, heap สูงสุด 463 MiB (11 % ของ limit), หลัง GC นิ่งที่ 101 MB ตลอด 10 นาทีสุดท้าย (มี `/readyz` ตอบ 503 80 ครั้งจาก 1,487 ครั้งในช่วงโหลดหนัก — pool ถูกครองนานเกิน budget 3 วินาทีของ probe ไม่ใช่เรื่อง heap, §5.10) |

**สิ่งที่ reviewer ควรรู้ก่อนอนุมัติ:**

1. warm latency ของหน้า TOC นิยายขนาดกลาง 2 เรื่อง (365, 541) ช้ากว่าเดิม 35 และ 55 ms ต่อครั้ง (+12 %, +15 %) ส่วนใหญ่จาก GC ที่เพิ่มขึ้น; อีก 15 จาก 17 เคสเท่ากันหรือดีกว่า และนิยายใหญ่สุดใช้เวลาเท่ากัน (~4.9 s) — แลกกับ heap สูงสุดที่ลดลงครึ่งหนึ่ง (§5.2)
2. contract ที่แคบลง: `admin.getAllEpisodes` คืนเฉพาะ 8 ฟิลด์ identity/sale, และ `items[].episode` ใน `admin.payments.*` กับ `admin.orders.detail` ไม่มี `content` — ไม่มี client code อ่านฟิลด์ที่หายไป (§6)
3. **ที่พิสูจน์ใน local คือ "โค้ด base commit ทำให้ OOM ซ้ำได้ที่สเกล production ด้วย query ที่ระบุตัวได้ และ branch นี้ไม่ OOM"** — รวมถึงบน runtime จริงของ production (Node.js 22.11.0, heap limit 4,144 MiB, §5.8) ที่ยังไม่มีคือหลักฐานตรงว่าการรีสตาร์ท 6 ครั้งในวันที่ 19 ธ.ค. เกิดจาก trigger นี้: ไม่มี access log และ log ของ process ที่ตาย (§1.1, §7)
4. `pnpm build` ใน local ต้องส่ง `VITE_PAYMENT_QR_IMAGE_URL` ค่า placeholder ทาง command line (gate ของโปรเจกต์เอง) — artifact ใช้สำหรับ soak เท่านั้น ไม่ได้สร้างไว้ deploy (§5.4)
5. **R1 — ข้อบกพร่องที่พบเพิ่มระหว่างแก้ตาม review (§3.2):** หน้า import ของ candidate `21a6b15` สร้างตอนซ้ำได้เมื่อ list ยังไม่โหลด/โหลดไม่สำเร็จ/เปลี่ยนนิยาย (reproduce ได้ใน test); และ cursor ของ TOC ค้างไปตลอดเมื่อ database ปิด connection กลางคัน เพราะ mysql2 ไม่ส่ง fatal error ให้ query ที่ไม่มี callback (reproduce ได้บน MariaDB จริง) — ทั้งสองแก้แล้ว มี regression test และ negative control
6. **R1 — latency บน runtime จริง (§5.8):** วัด base commit กับ branch นี้แบบสลับกันบน Node.js 22.11.0 (warm median ใน process เดียว) พบว่า TOC ของผู้อ่านที่ล็อกอินและของ admin ใช้เวลาเท่ากัน (1.00×) ส่วน TOC ของนิยายใหญ่สุดแบบไม่ล็อกอินในรอบวัดแรก (3 warm call) ดูช้ากว่า 1.2 วินาที แต่เมื่อวัดเพิ่มอีก 2 รอบ รวม 21 warm call ต่อฝั่ย ได้ median 6.2 s เทียบ 6.9 s ของ base — คือไม่มีต้นทุนด้าน latency ที่วัดได้ โดย heap ลดจาก 426 เหลือ 115 MB บน public route ข้อควรรู้สามข้อ: (ก) ตัวเลข latency รอบนี้วัดบนเครื่องที่มีภาระงานอื่นหนักตลอด จึงเทียบตรง ๆ กับตัวเลขของ round 1 ไม่ได้ — เทียบได้เฉพาะ base กับ branch นี้ที่วัดติดกันในช่วงเดียวกัน (ข) หน้า TOC ของผู้ล็อกอินบนนิยายใหญ่ช้าเท่ากันทั้งสองฝั่งเพราะ query สิทธิ์แบบทีละตอน (ไม่ได้แก้ในงานนี้) — แนะนำให้ batch ในงานต่อไป (§8 ข้อ 10) (ค) ระหว่าง soak มี `/readyz` ตอบ 503 80 ครั้งจาก 1,487 ครั้งในช่วงโหลดหนัก — pool ถูกครองนานเกิน budget 3 วินาทีของ probe (โค้ดที่ branch นี้ไม่ได้แตะ) ไม่ใช่เรื่อง heap (§5.10)
7. **R2 — ส่วนที่ทำเกินกว่า review สั่ง (§3.3):** ระหว่างตรวจ ZIP Import (ข้อ 5) พบ race แบบเดียวกันในทั้งสองส่วน ZIP — ไฟล์ ZIP ที่เลือกระหว่างที่ไฟล์ก่อนหน้ากำลัง import หรือกำลังตรวจ จะถูกผลลัพธ์หรือ preview ของไฟล์เดิมเขียนทับ — จึงใส่ guard ตัวเดียวกันไว้ด้วย พร้อม test 3 ตัว; ส่วนนี้อยู่เฉพาะในสอง component ของ ZIP และ test ของมัน ถ้าไม่ต้องการในรอบนี้ ถอดออกได้โดยไม่กระทบสองกรณีที่ review สั่ง

---

## 1. Incident facts (as reported)

- 19 Dec 2026 (Asia/Bangkok): "JavaScript Heap Out of Memory" + container restart at **00:56:16, 00:59:24, 01:05:34, 01:10:54, 01:16:06, 01:42:50** — six times in 47 minutes.
- Both while a backup was running and while none was.
- No database lock found. MariaDB 11.4.10, 165 tables, backup ≈ 18.59 GB.
- Production HEAD at the time: `8ae8a49` (merge of PR #191).
- Production runtime (supplied by the R1 review): **Node.js 22.11.0, V8 heap limit 4,144 MiB**.

### 1.1 What is established, and what is not

The root cause below is a code defect that was **reproduced**. The six restarts above are an **incident that was reported**. This document keeps the two apart, because the evidence for them is of different kinds:

| Claim | Status | Basis |
|---|---|---|
| The base commit's `admin.getAllEpisodes` reads the whole `episodes` table with `content` and is called on every mount of `/admin/import-episodes` | **Established** — read from the code of `8ae8a49` (§2.1) | `git show 8ae8a49:server/db.ts`, `server/routers.ts`, `client/src/pages/AdminEpisodeImportPage.tsx` |
| That call aborts the process at production scale | **Reproduced** — base-commit code on synthetic data of production size, through the real router and through the built server over HTTP, on Node 24 and on Node 22.11.0, at heap limits 1,072 / 2,096 / 4,144 MiB (§5.2, §5.5, §5.8) | Every run died with `FATAL ERROR: Reached heap limit`; the candidate completes the same call |
| The six restarts were caused by that call | **Not confirmed** — consistent, inferred, no direct evidence | Nothing in the report names the request in flight. The pattern fits (a death every 3–6 minutes with no scheduled job involved, the same fatal message), and the trigger is deterministic in the code, but an admin has to open the page. The access log / reverse-proxy log and the last lines of each dead process would settle it (§7 items 1 and 3) |
| Which other endpoints were involved, and how much of the 7.03 GB belongs to which novel | **Not known** | Per-novel sizes are modelled in the synthetic data (§4); §7 item 5 asks for the real ones |
| Production's container memory limit, `NODE_OPTIONS` | **Not known** | The runtime and heap limit are known (above); the rest is §7 item 2 |

Until §7 items 1 and 3 are available, the correct statement is: *"the base commit has a defect that kills the process on a deterministic admin action, reproduced at production scale and on production's runtime; it is the best-supported explanation of the six restarts, and nothing else in the audit competes with it (§2.2), but the link to those six restarts is not yet evidenced."* The fix is justified by the defect being real and reproduced, not by the attribution.

## 2. Root cause — the code defect, and its reproduction

This section is about what the code of the base commit does and how that was reproduced (what is *established* and *reproduced* in §1.1). Whether the six reported restarts were this trigger is the open question in §1.1, and is not claimed here.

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

It is called from exactly one place: `client/src/pages/AdminEpisodeImportPage.tsx` (`trpc.admin.getAllEpisodes.useQuery()` on mount, route `/admin/import-episodes`), which then filters the result to one novel client-side and only ever reads `id`, `novelId` and `episodeNumber`. In other words: **opening the episode-import page as an admin aborts the server process**, and reloading the page after the restart does it again — both reproduced (§5.5). That is the shape of the reported incident (§1); whether the reported restarts were this is §1.1's open question.

The same page also had no way to ask for one novel: the procedure took no input, so passing `novelId` was ignored (reproduced — see §5.2, `admin.getAllEpisodes … -n581`).

### 2.2 Why it is not a leak, a timer, the backup, or PR #191

| Hypothesis | Finding |
|---|---|
| Memory leak / unbounded cache | None found. Every other endpoint profiled returns to its post-call floor; the heap rises only while the heavy result is alive (§5.2). The growth in the failing call is linear from the first row — allocation of one result set, not accumulation across requests. |
| Background job / scheduled task | No job runs by default: the workspace publish worker is gated behind `WORKSPACE_PUBLISH_EXTERNAL_PROVIDER_ENABLED` + production identity, notifications are driven by an external scheduler calling a one-shot CLI. None of them loads `episodes.content`. |
| Backup | `mariadb-dump --single-transaction` takes no locks. It saturates disk I/O, which slows every page load but creates no memory in the app. The abort is reproduced with no backup running at all (§5.5); the base commit was not run with one, because it already dies without it. On this branch a full dump of the same 7 GB database runs twice during the soak with no restart and no memory effect (§5.6) — so "it also crashed while a backup ran" needs no second cause. |
| PR #191 (the deploy just before) | Changed five files relative to the previous main (`git diff --stat 8ae8a49^1 8ae8a49`): `scripts/lib/hybridHealthMetadata.mjs`, its `.d.mts`, its two test files and one doc. None is on the failure path — `server/db.ts`, `server/routers.ts` and the import page are those of the previous main. The defect exists in the base commit independently of it; the deploy only coincides with someone opening the import page. |
| Heap limit set too low | The heap limit is not pinned anywhere in the repo (no `NODE_OPTIONS`, no Dockerfile) — the platform default applies. Production's effective limit is 4,144 MiB (§1). Raising it only postpones the abort: the table is 7 GB (§5.2, doubled-heap run), and the base commit's read aborts at 4,144 MiB as well (§5.8). Raising the limit is not the fix. |

The rows above are what rules each alternative out **as a cause of the reproduced abort**. None of them was observed in production; they are examined here because each was a plausible account of the reported restarts.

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

These do not cause the reproduced abort on their own. They are two ways a heap that is already close to its limit stays high, measured on the real functions with the synthetic data: memory that is still held between requests, and a process that can die on a page that imports nothing. Neither is needed for the reproduction above, and neither is confirmed to have played a part in the reported restarts.

1. **mysql2 keeps the last buffered result set of every idle pool connection reachable.** The finished `Query` object stays as `connection._command` until that connection runs another command, and in callback mode (what drizzle's promise wrapper uses) that object holds every row it received. Measured with a real novel (probe `tools/probe-idle-connection-retention.mjs`): after one buffered read of the 438 MB novel and a forced full GC, **355 MB stays live**; after `SELECT 1` on the same connection it drops to **18 MB**. With the default pool of 10, up to ten large results can survive GC at once.
2. **A package's table of contents pinned the package's whole text.** `line.trim()` over a line of a multi-megabyte package returns a V8 sliced string that references the entire text, so every TOC title kept its package alive for the life of the response. Measured with the real data and the real functions (probe `tools/probe-toc-title-retention.mjs`): **219 MB live** with the TOC result alive, **25 MB** once titles are independent copies.

## 3. The fix

Principles: never hold chapter text that is not going to be used; keep every response byte-for-byte identical; do not touch money paths; do not change the heap limit.

| File | Change |
|---|---|
| `server/services/novelEpisodeCatalogService.ts` (new) | `streamNovelEpisodeRows(novelId, reduce)`: runs the base commit's statement (`SELECT * FROM episodes WHERE novelId = ? ORDER BY episodeNumber`) as a **cursor** — rows are delivered one at a time from the socket, `reduce` sees each full row and returns what to keep, and the row is garbage before the next arrives. The heap holds at most one episode's text (16 MB is the MEDIUMTEXT ceiling) whatever the novel's size. No callback is registered on the driver query, so no row array is accumulated (this also avoids amplifier 2.4.1). The connection is checked out for the cursor and released on every path (success, reducer throw, stream error, connection lost — R1, §3.2). |
| `server/services/episodeColumns.ts` (new) | `EPISODE_METADATA_COLUMNS` (every `episodes` column except `content`), `episodeRowFromDriverValues` (maps a raw driver row through each column's own drizzle decoder — the same booleans/decimals/dates/nulls drizzle returns), `omitEpisodeContent`. |
| `server/routers.ts` — `novels.episodes` | Streams the novel and reduces each row with the **same functions as the base commit** (`computeContentFlags`, `resolveSaleMode`, `projectPackageToc`), dropping `content` inside the stream. Entitlement enrichment (progress, package coverage, paid purchases, per-row `hasPurchased`, lease check for `fileUrl`) is unchanged. |
| `server/routers.ts` — `admin.getAllEpisodes` | Now takes an optional `{ novelId }` and returns **identity/sale rows only** (`id, novelId, episodeNumber, title, saleMode, isPublished, isFree, price`) through `db.listEpisodeIdentityRows`. An author is always restricted to their own novels (enforced in SQL, not by the client); an admin may omit `novelId` and get the whole catalogue's identity rows (~11 MB for 50k episodes instead of 7 GB of text). |
| `server/db.ts` | `getAllEpisodes` / `getEpisodesForAuthor` **deleted**. Added `getEpisodeMetadataById`, `getEpisodeMetadataByNovelId`, `listEpisodeIdentityRows`. `getOrderItems` embeds the episode row **without `content`**. `getEpisodesByNovelId` kept for the export path only, with a warning docstring. |
| `server/routers.ts` — `reader.myLibrary`, `cart.get`, `cart.add` | Select only the columns they return / read. |
| `server/services/packageZipImportService.ts` | Three whole-novel loads → `getEpisodeMetadataByNovelId`. |
| `server/workspace/editorialApproval.service.ts` — `lockEpisodeByCanonicalIdentity` | Locks the same rows as before (every episode of the novel, `FOR UPDATE`) but reads only `id, episodeNumber` back; the one matched row is then re-read in full by primary key. Lock set unchanged, text read reduced to one row. |
| `server/services/packageTocProjectionService.ts` | TOC titles are independent copies of their characters (amplifier 2.4.2). Same characters, same response. |
| `server/services/readerService.ts` | Type only: `toCommerceEpisodeMetadata` accepts a content-free row. |
| `client/src/pages/AdminEpisodeImportPage.tsx` | `getAllEpisodes.useQuery({ novelId }, { enabled: novelId !== undefined })` — asks for the selected novel only; the query stays off until one is selected. R1: the page never runs an import against a list that is not loaded, and refreshes the episode queries after every import on it (§3.2). |
| `scripts/lib/episodeContentGuard.mjs` + `server/episodeContentLoading.static.test.ts` (new) | Static guard: a bare `select().from(episodes)` is allowed only for single-row reads (`.limit(1)`) in an allowlist, or inside the two definitions that are allowed to read several rows (the export-only loader and the streaming cursor); `getEpisodesByNovelId` may be called only from the export; `getAllEpisodes(`/`getEpisodesForAuthor(` must stay deleted. |

### 3.1 A design that was built, measured and rejected

The first fix computed `hasContent` in SQL (`content REGEXP '[^<every code point String.prototype.trim() removes>]'`, equivalence verified on MariaDB 11.4.10) and read package text in 8 MiB byte-budgeted batches. Responses were byte-identical (differential 41/41) and the OOM was gone, but on the largest novel the anonymous TOC got **slower** than the base commit (6.0 s → 8.9 s): on this MariaDB any scalar function over a `MEDIUMTEXT` makes InnoDB fetch the full blob for every row, and the packages were read a second time. It was replaced by the streaming cursor, which reads the novel exactly once (like the base commit), needs no SQL-side re-implementation of JavaScript semantics, and is 4.7× faster on that novel. The rejected run is kept as `profiles/after-designR-sql-regexp/`.

### 3.2 R1 — changes made for the Technical Lead review

No response, schema, migration, environment, money path or heap limit changes in this round either. Two defects were found while addressing the review items and are fixed here; both are reproduced by a test that fails on the candidate `21a6b15`.

| File | Change | Why |
|---|---|---|
| `server/services/novelEpisodeCatalogService.ts` | The statement is built **before** a connection is checked out (`connectionSourceOf` only resolves where a connection would come from and cannot fail asynchronously; `checkoutConnection` takes one; everything after it is under the `try/finally`). The statement stays inside `streamNovelEpisodeRows` on purpose — it is the one multi-row read of every column that the static guard allows besides the export loader, and moving it to a helper is what the guard is there to catch (it did). | The candidate built the statement *after* `getConnection()`. drizzle's builder can throw like any code; a connection held by a step that failed before the cursor started never came back. The pool is fixed-size (10), so each one kept is one fewer for every request until the process restarts. Reproduced with a real pool: on the candidate, two builder failures in a row left a pool of two with nothing to give and every later read waiting (§5.9). |
| `server/services/novelEpisodeCatalogService.ts` | The cursor **watches the connection** it runs on (`end`, `error`, and the `close` of the socket under it) and ends the read when the connection goes away; the listeners are removed as soon as the read settles, on every path. | mysql2 hands a fatal error to the running command only when that command has a callback (`lib/base/connection.js`, `_notifyError`); this cursor has none — that is what keeps its rows from accumulating — so on a lost connection the error is raised on the connection and the cursor waits for rows that never come. **Found while writing the connection-safety test:** with `KILL <connection>` on MariaDB 11.4.10 mid-cursor the candidate's read never settled (watchdog at 12 s, no event on the cursor). Every table of contents being streamed when the database restarts, fails over or drops a connection would have hung for ever, holding its partial rows. Now: rejected in 14–22 ms (§5.9). |
| `client/src/pages/adminEpisodeImport.ts` (new, no React) | `resolveExistingEpisodes(novelId, query)` — the selected novel's existing episodes, or why they cannot be used: `no-novel`, `loading` (no data yet, **or a refetch in flight over rows cached from an earlier visit**), `error`, `ready`. An empty novel is `ready` with no rows. `planSpreadsheetImport(...)` — one step per file row (`skip` / `update` / `create`, same payloads the page always sent) and **refuses to plan at all** unless a novel is selected and its list is `ready`. | The page read the list as `(episodes \|\| [])`. While the list was loading, after its query failed, and right after moving to another novel (or back to one visited before, whose cached rows may predate the last import), every row of the file looked new and was sent to `create` again — in every mode, including "Skip duplicate". The database's `unique_novel_episode` index makes each such insert fail (it reaches the page as an internal error, counted in "N errors"), so the result is not duplicate rows but a wrong import: existing rows are reported as errors instead of being skipped, and in "Update existing episodes" they are not updated at all. Reproduced against the candidate's page: the import sent `001` and `002` to `create` although both existed (§5.9). |
| `client/src/pages/AdminEpisodeImportPage.tsx` | Import is disabled and says why while the list is loading or failed (a failed load offers Retry); `handleImport` goes through the plan, so there is no path to the mutations without a loaded list. After **every** import on the page — spreadsheet, package ZIP, multi-novel ZIP — the episode queries are invalidated (`admin.getAllEpisodes`, `admin.novels.list`, `admin.novels.managementPage`, `admin.episodes.list`, `novels.episodes` for the novel). **R2 (§3.3):** Import also stays closed until that refresh has finished, and a finished job never clears a newer file's preview. The no-op loop in `parseFile` that read `(episodes \|\| [])` and decided nothing was removed. | The list the page matched against was stale after an import, so a second import of the same file did not see what the first had written. The two ZIP sections match rows on the server and never refreshed the list, so a spreadsheet import after a ZIP import could create the ZIP's rows again. |
| `scripts/heap-oom/` (evidence tooling) | `profile-run.mjs` / `soak.mjs` take `--image` (the Node image the measured process runs on) and record the Node version and V8 `heap_size_limit` **reported by the measured process**; `profile-procedure.ts` takes `--mix` / `--workers` / `--rounds` (a concurrent workload, every response hashed); `node-parity.sh` runs the review's four surfaces under production's runtime; `parity-table.mjs` tabulates; `compare-responses.mjs --mode identical` compares two runs byte for byte. | Runtime parity: production is Node.js 22.11.0 with a 4,144 MiB heap limit; round 1 was measured on Node 24 at other limits (§5.8). |

The three import modes keep the behaviour they had, and the tests pin it: *Skip duplicate episodes* and *Create only new episodes* leave an existing episode alone and create the rest; *Update existing episodes* overwrites it, sending content, description and fileUrl only when the file has them or "Allow blank values to overwrite" is on.

### 3.3 R2 — the import page's race conditions

Client only (`client/src/pages/`), commit `485dcce`, after a second look by the Technical Lead at the spreadsheet handler of R1. No server change: the server bundle is byte-identical to `3313c6d`'s (§5.11).

| What went wrong | Why | The fix |
|---|---|---|
| **Import could be pressed again during the refresh.** `handleImport` released its lock in `finally` as soon as the last mutation returned — *before* `await invalidateEpisodeQueries()`. The file's rows were still on screen; the episode list can answer before `admin.novels.list` does, and from that moment `importing` was false, the list `ready` and the rows there. After *Update existing* the same rows could be sent a second time. | The lock covered the sending, not the refresh that follows it. | One sequence under the lock: send the rows, clear this file's preview, report, refresh the lists, then release. Nothing is written to the screen after the refresh. With the rows gone, the Import control is not rendered while the refresh runs; a file picked meanwhile shows its own Import, closed until the refresh has finished. |
| **A late clear wiped the next file.** The rows and their validation errors were cleared *after* the refresh — that is, whatever was on screen when it ended. A file picked meanwhile lost its preview and its validation errors. | The clear could not tell its own file from a newer one. | The preview goes before the refresh, and only while the screen still shows the imported file: `createFileSelection()` (in the pure module) numbers every parsed file; a handler remembers the number of the file it acts on and asks `isCurrent()` after its awaits, before it writes. A file picked while the rows were still being sent keeps its preview too. |

The same guard closes the same class of race in both ZIP sections, found while checking them: a ZIP picked while the previous one is still being imported no longer has its preview replaced by that import's result (both sections), and a ZIP picked while another is still being checked does not get that check's preview (package section). Their Import lock already ran through their own refresh; that part is unchanged. The three spreadsheet modes send exactly what they sent before (§5.3, §5.11).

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

Environment: MariaDB 11.4.10 in Docker (same major as production), Node 24 (`node:24-bookworm-slim`, v24.24.0 — round 1), each profiled process in its own container with a cgroup memory cap and an explicit `--max-old-space-size`, driven through the real `appRouter.createCaller` (same middleware chain as HTTP). Generator: `scripts/heap-oom/synthesize-production-scale.mjs` (refuses anything but loopback + database `ipenovel_test` + `--confirm SYNTHETIC_ONLY`).

**R1 — production's runtime.** Node.js 22.11.0 (`node:22.11.0-bookworm-slim`, digest `sha256:f035ba7ffee18f67200e2eb8018e0f13c954ec16338f264940f701997e3c12da`), V8 heap limit 4,144 MiB, container memory limit 5,632 MB (the heap limit plus non-heap headroom). The heap limit is **pinned with `--max-old-space-size=4096`**, which is what gives 4,144 MiB of V8 `heap_size_limit` on Node 22.11.0 — it is never left to Node's default, because that default depends on the memory the process can see: uncapped in this host's Docker VM (7.45 GiB) Node 22.11.0 reports 2,096 MiB, not production's 4,144. Every R1 run records the Node version and the `heap_size_limit` **reported by the measured process itself** (`nodeVersion`, `v8HeapLimitMiB` in the profiler summaries; `runtime` in the soak summary), so the parity claim rests on what ran, not on what was asked for.

Units, for reading the two rounds together. `--max-old-space-size` is not the V8 heap limit; the limit is the old-space size plus young generation:

| `--max-old-space-size` | V8 `heap_size_limit`, Node 22.11.0 (R1) | V8 `heap_size_limit`, Node 24.24.0 (round 1) |
|---|---|---|
| 1024 | 1,072 MiB | 1,216 MiB |
| 2048 | 2,096 MiB | 2,240 MiB |
| 4096 | **4,144 MiB — production's limit** | 4,288 MiB |

Round 1's tables say "heap limit 1024 / 2048 MB" for the flag values; the limits were 1,216 / 2,240 MiB. Node 24 cannot be given exactly 4,144 MiB, which is one more reason R1 was measured on Node 22.11.0.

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
| `server/services/novelEpisodeCatalogService.test.ts` (21 — 7 from the candidate, 14 added in R1) | The cursor runs the base commit's statement; each row goes through its column's decoder; only what `reduce` returns is kept; a novel without episodes gives an empty list; the pooled connection is released on success, on a throwing reducer and on a failed stream; a handle without a mysql2 client is refused; the callback-API pool that `drizzle(url)` exposes in production is used through `.promise()`. **R1 (fake pool of one connection, so a kept connection is "still checked out", not a call count):** the statement is built before a connection is taken (a builder that throws never checks one out, twice over — `select()` and `toSQL()`); repeated builder failures take none; a cursor that cannot start (`query()` / `stream()` throws) gives the connection back; after a throwing reducer or a failed cursor the same connection serves the next read in full; mysql2's end-after-close leaves one rejection and one release; a connection that emits `end` / `error`, or whose socket closes, under the cursor ends the read (14 ms, no timer) and gives the connection back; no listener is left on the connection or its socket after 25 reads or after a failed one. |
| `server/novelEpisodesHeapSafety.test.ts` (7) | Router wiring: `novels.episodes` goes through the stream and never through the buffering loader; staged rows stay invisible; `content`/`contentBytes` never leave the stream or the response; entitlement enrichment unchanged; `admin.getAllEpisodes` scoping (admin, author, foreign novel, plain user, invalid input); cart uses the content-free row. |
| `server/episodeContentLoading.static.test.ts` (3) | The guard reports **zero** violations on the branch, and its **negative control** flags the base-commit shapes (`getAllEpisodes` whole table, `novels.episodes` via `getEpisodesByNovelId`, the novel-wide `FOR UPDATE`, an unbounded raw `content` select). The guard itself is unchanged in R1; it flagged the first R1 refactor (the statement moved to a helper) and that change was withdrawn. |
| `server/novelEpisodesHeapSafety.integration.test.ts` (7, real DB) | `novels.episodes` equals the **base-commit algorithm** recomputed from full rows on 12 adversarial rows (NULL, empty, every trim-whitespace class, a character `trim()` keeps, CRLF/BOM packages, staged row, legacy file) for anonymous, buyer and admin; buyer entitlement and admin preview; identity-row scoping and author isolation; `getOrderItems`, `orders.list`, `cart.get`, `reader.myLibrary` equal to the full row minus text. |
| `server/novelEpisodeStreamConnectionSafety.integration.test.ts` (7, real DB — R1) | Against MariaDB 11.4.10 with a real mysql2 pool of **two** connections and a 48 MB fixture (1,500 rows), so a leak is visible after two: the fixture streams every row in order; a failure while the statement is built takes no connection (25 times); a reducer that throws while rows are still arriving gives the connection back and the very next read uses that same connection and is complete (6 times, past the pool size); **the server interrupts the query (`KILL QUERY`), closes the connection (`KILL`), the socket under it is destroyed** — each read fails at once, a connection the server closed is not parked in the free list, and the next read is complete; six concurrent readers on two connections all complete and the pool never grows past its size. |
| `client/src/pages/adminEpisodeImport.test.ts` (22, pure — R1, R2) | `resolveExistingEpisodes`: no novel, loading (no data, and rows from an earlier visit with a refetch in flight), failed (even with its last good rows), empty novel = `ready` with no rows, only the selected novel's rows. `planSpreadsheetImport`: **refuses in every mode** unless the list is `ready`; **Skip duplicate episodes** — existing number skipped (the file's title does not replace it), the rest created with the exact payload the page always sent; **Create only new episodes** — the same, never an update; **Update existing episodes** — the exact update payload, blank cells sent only with "Allow blank values", a new number created, the first of two legacy duplicate numbers updated, matching is by the number exactly as stored. **R2:** `createFileSelection` numbers files in the order the screen shows them, only the last one is current, and two sections count separately. |
| `client/src/pages/AdminEpisodeImportPage.test.ts` (20, jsdom — R1, R2) | The real page, with tRPC hooks faked state by state: asks for the selected novel's episodes only; Import is closed and an attempt sends nothing while the list is loading, with stale cached rows and a refetch in flight, after a failed query (which offers Retry), and after moving to another novel (whose own list is then matched); the three modes through the page; after an import the five episode queries are invalidated and a second import of the same file skips everything; a ZIP import refreshes them too; a failed create is counted and the lists are still refreshed. **R2 (8 more, `admin.novels.list` answering through a promise the test settles):** in all three modes the imported file's rows and its Import control are gone while the lists refresh, and a file picked meanwhile has Import closed until the refresh ends and then imports against the refreshed list; a file picked during the refresh, or while the rows are still being sent, keeps its preview and validation errors; in both ZIP sections a ZIP picked while the previous one is importing keeps its own preview, and in the package section a check's preview is not shown under the ZIP picked meanwhile. |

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

**R2** — the client-only fix `485dcce` and its gates: §5.11.

**R1 — the same gates on the final code** (commit `3313c6d`, code paths clean when they ran; `r1/logs/final-gate-chain.log` has the hashes and timestamps):

| Gate | Result | Log |
|---|---|---|
| `pnpm check` (`tsc --noEmit`) | exit 0 | `r1/logs/pnpm-check-final.log` |
| `pnpm build` | exit 0. The artifact the crash demonstration and the soak ran was built from this commit and archived with its hashes (`r1/dist-r1/`), as in round 1 | `r1/logs/pnpm-build.log` |
| Release gate — unit suite against `docs/test-baseline-snapshot.json` | **PASS**: 7,850 tests in 617 files (floors 1,379 / 87); 7,412 passed; 215 failed, every one of them among the 226 known baseline failures — **0 new failures**; 10 fixed since the snapshot; 0 collection errors; 0 failure-to-skip conversions | `r1/logs/test-gate-final.log` |
| Integration suite, full run on a freshly prepared disposable MariaDB 11.4.10 | 129 files: 117 passed / 11 failed / 1 skipped; 1,177 tests passed / 34 failed / 13 skipped. By name, **32 of round 1's same 33** — the 33rd (`catalogDraftGuard`) passed this time; it is one of the three order-dependent files. **Two failed here for the first time**, both on time while three suites shared the host: a 15 s wall-clock budget in `intelligenceTools` and a lock deadlock in a test's own clean-up in `readerSessionR4Barriers`; both pass alone on a fresh database. No test changes outcome between the base commit, the candidate and R1 except those two. This branch's new file: 7 / 7 | `r1/logs/it-suite-r1.log`, `r1/logs/it-triage-r1-isolated.log`, `r1/it-triage-r1.md`, `r1/it-failures-r1.txt` |
| Tests added in R1 | 46 unit (14 in `novelEpisodeCatalogService.test.ts`, 20 in the pure module, 12 in the page test) and 7 integration — all passing in the gates above, and each shown to fail on the candidate's own code first (§5.9) | §5.3, §5.9 |
| Static guard, command line | 0 violations over 1,127 files scanned | `r1/logs/guard-final.log` |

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
| **R1 — the same responses on production's runtime** | Every one of the 41 comparisons against the base commit passes on Node.js 22.11.0 / 4,144 MiB as well (38 byte-identical, 3 `no-content`), and all 46 saved responses are byte-identical to the candidate's on Node 24 — so the R1 code changes moved no amount, status, item, discount or entitlement flag (§5.8). Under concurrency, each of the eight concurrent-read procedures returned one distinct response in all three rounds; seven carry the sha256 of the round-1 dump of that response, and the eighth (never saved in round 1) is byte-identical to its counterpart on Node 24 (§5.8). |
| **R1 — the import page sends the same mutations** | The page's only write path is unchanged: the three modes send exactly the payloads they sent before (pinned field by field, §5.3), now never without a loaded duplicate list. The server mutations `admin.episodes.create` / `update` are not touched. |
| **R1 — a streamed TOC never answers partially** | A connection that dies under the cursor makes `novels.episodes` **reject** (§3.2): the caller gets an error, not a truncated table of contents with missing rows and their entitlements. Before R1 the request hung for ever; it could not answer partially either — the guarantee from the reader's point of view is the same, and it is now bounded in time. |
| **R1 — account isolation on the client** | The import page's duplicate list is the selected novel's rows only (`resolveExistingEpisodes` filters by `novelId`; unit test), and the server's SQL scoping for `admin.getAllEpisodes` is unchanged — an author's list never contains another author's novel, with or without a `novelId` (unit and integration tests, and the author 3 / foreign-novel profile runs on Node 22.11.0 in §5.8). |

Not exercised, by the brief's constraints: MCP plugin and payout paths are off and were not enabled; no real customer data, payment provider or production database was involved.

### 5.8 R1 — runtime parity: production's runtime (Node.js 22.11.0, V8 heap limit 4,144 MiB)

Round 1 was measured on Node 24. Production runs Node.js 22.11.0 with a V8 heap limit of 4,144 MiB, so every R1 measurement ran on exactly that, pinned in two places (§4): the image `node:22.11.0-bookworm-slim`, and `--max-old-space-size=4096`, which is what gives 4,144 MiB of `heap_size_limit` on Node 22.11.0. The flag is always passed explicitly — Node's default depends on the memory the runtime can see and is a different number from production's (on this host's 7.45 GiB Docker VM it would be 2,096 MiB). Every summary file records the `process.version` and `heap_size_limit` that the measured process itself reported, and the table generator reads those fields, so a run on another runtime cannot pass for one on production's. Data: the synthetic database of §4 only.

**The surfaces the review named** (`node-parity.sh node22 surfaces`, one fresh process per call; the generated table is `r1/logs/parity-table.md`):

| Surface | Call | Response | Peak heap | Heap after GC | Cold call |
|---|---|---|---|---|---|
| Admin import — what the page asks since the fix | `admin.getAllEpisodes({ novelId: 581 })` as admin | 0.9 MB | 91 MB | 78 MB | 0.58 s |
| Admin import — what a client cached before the fix still sends: the whole catalogue, 50,296 identity rows | `admin.getAllEpisodes({})` as admin | 11.3 MB | 101 MB | 93 MB | 2.35 s |
| Admin import — an author sees own novels only | `admin.getAllEpisodes({})` as author 3 | 0.1 MB | 87 MB | 76 MB | 0.27 s |
| Payment review — the two lists the dashboard loads on mount | `admin.payments.pending` / `admin.payments.approved` | 0.5 / 0.4 MB | 102 / 97 MB | 82 MB | 0.96 / 0.77 s |
| Payment review | `admin.orders.detail` (order 2364) | — | 82 MB | 77 MB | 0.24 s |
| Large novel TOC — 4,131 episodes, 438 MB of text | `novels.episodes(581)` anonymous | 7.9 MB | 115 MB | 88 MB | 11.7 s |
| | `novels.episodes(581)` signed-in reader (user 50) | 7.9 MB | 277 MB | 93 MB | 11.4 s |
| | `novels.episodes(581)` admin | 7.9 MB | 437 MB | 92 MB | 25.1 s |

All nine exit 0. The highest peak heap is 437 MB — 11 % of the 4,144 MiB limit — and after a forced GC every run is back at 76–93 MB. (Figures in this section and in the crash-demonstration table of §5.10 are MiB — bytes ÷ 2²⁰, as the profiler's tables print them; §5.1 and the soak tables quote decimal MB.) Memory does not depend on the runtime: round 1 measured 112 / 227 / 231 MB for the same three TOC calls on Node 24 (§5.2). The admin TOC peaks higher than in round 1 with nothing more retained after GC; the difference is when V8 chooses to collect under a 4,144 MiB limit (118 collections during the call) — the base commit's TOC peaks higher here too, 745 MB against 644 MB in round 1. The rest of the catalogue behaves the same way (`node22 dumps`: 33 TOC responses for 11 novels × 3 sessions and 5 other calls, all exit 0, peak heap 79–437 MB; the next-largest novel, 715, peaks at 104 / 217 / 320 MB).

**Latency on this host is not comparable with round 1's, and here is what is comparable instead.** The durations above are single cold calls, and the host was heavily loaded throughout R1 (an unrelated local process at about half of its 16 cores, 0.4 GB of 15.7 GB free, 360–540 hard page faults per second). The same call took 2–3 times round 1's on **both** Node versions: measured back to back in one session, the anonymous TOC of the largest novel took 10.4 s on Node 24 and 11.7 s on Node 22.11.0, against 5.2 s in round 1 (`r1/logs/parity-node24-today.log`). So a duration says nothing about the runtime or the branch by itself. The comparison that does is like for like — base commit and candidate on production's runtime, alternating, each the median of warm calls in one process with a forced GC before each call (`r1/tools/parity-base-vs-candidate.sh`, table in `r1/logs/parity-latency-table.md`; the unit release gate, one test file at a time, ran during these alternating rounds — each pair was still measured back to back, so both trees saw the same host):

| `novels.episodes` | Warm median — base | Warm median — candidate | Candidate ÷ base | Warm calls, min–max — base / candidate | Peak heap — base | Peak heap — candidate | Heap after GC, both |
|---|---|---|---|---|---|---|---|
| signed-in reader, novel 365 (response 2.5 MB) | 3.4 s | 3.5 s | 1.04× | 3.2–3.7 s / 3.3–3.6 s | 260 MB | 167 MB | 85–86 MB |
| signed-in reader, novel 541 (response 3.1 MB) | 5.0 s | 4.9 s | 0.99× | 4.3–6.7 s / 3.9–6.0 s | 308 MB | 178 MB | 85 MB |
| signed-in reader, largest novel | 11.8 s | 11.8 s | 1.00× | 11.7–13.7 s / 11.1–11.9 s | 640 MB | 237 MB | 92 MB |
| admin, largest novel | 24.3 s | 24.2 s | 1.00× | 24.2–25.2 s / 23.9–25.1 s | 659 MB | 361 MB | 92 MB |
| anonymous, largest novel — first round only; pooled over three rounds below | 5.8 s | 6.9 s | 1.18× | 5.5–8.6 s / 5.8–7.3 s | 426 MB | 115 MB | 88 MB |

- **Signed-in readers and admins: no change.** For a signed-in reader the table of contents takes the same time as the base commit's on production's runtime — to the tenth of a second for the largest novel and for the two mid-size novels that round 1 measured. These calls are bound by their per-episode entitlement queries (one `hasPurchasedEpisode` per episode and one `evaluatePaidRead` more for every episode the caller can read — thousands of sequential queries on a 4,131-episode novel), which this branch does not touch. The 12–24 s above is therefore what the **base commit** needs for that page on this runtime, not a cost of the fix.
- **Anonymous visitors: no cost that sampling can see.** The first round (three warm calls each) put the largest novel's TOC 1.2 s slower at the median, with ranges that overlap — inside this host's noise, so it was measured twice more, alternating, with nine warm calls per process (`r1/tools/parity-anonymous-more.sh`, `r1/logs/parity-anonymous-more.md`):

  | Alternating rounds | Warm calls per process | Warm median — base | Warm median — candidate |
  |---|---|---|---|
  | 1 | 3 | 5.8 s | 6.9 s |
  | 2 | 9 | 7.3 s | 6.5 s |
  | 3 | 9 | 6.6 s | 6.2 s |
  | **all 21 calls per tree** | | **6.9 s** (mean 7.3 s, 5.5–11.2 s) | **6.2 s** (mean 6.3 s, 5.6–7.3 s) |

  On production's runtime the anonymous TOC is as fast as the base commit's — as it was on Node 24 (§5.2) — and needs 115 MB instead of 426 MB on a public, unauthenticated route, the route whose memory this fix is about.

**The base commit at the same runtime — the negative control** (`node-parity.sh base-node22 surfaces <base export>`): on the same runtime the base commit's `admin.getAllEpisodes` aborts in **both** forms — with a `novelId` (which that code ignores) and without: `FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory`, exit 139, the heap at 4,056 MB of the 4,144 MiB limit. Production's heap limit is not enough for a 7 GB table either. The process died before it could report its version; what the run records instead is the image it was started from (`node:22.11.0-bookworm-slim`), the flag it was given, and 100 ms samples whose heap total never exceeded 4,144 MB. Side by side on this runtime (`profiles/base-node22/` against `profiles/node22/`):

| | Base commit `8ae8a49` | This branch |
|---|---|---|
| `admin.getAllEpisodes({ novelId: 581 })` as admin | **process aborted** — `FATAL ERROR: Reached heap limit`, exit 139 | 200 — 0.9 MB, peak heap 91 MB |
| `admin.getAllEpisodes({})` as admin — the whole catalogue | **process aborted** — the same | 200 — 11.3 MB, 101 MB |
| `admin.getAllEpisodes({})` as author 3 | 200 — 68.1 MB (full rows, chapter text included), 132 MB | 200 — 0.1 MB, 87 MB |
| `admin.payments.pending` / `.approved` — response; peak heap; heap after GC | 145.7 / 122.6 MB; 199 / 181 MB; **192 / 174 MB** | 0.5 / 0.4 MB; 102 / 97 MB; 82 / 82 MB |
| `admin.orders.detail` — response | 5.1 MB (order items carrying chapter text) | 0.01 MB |
| TOC of the largest novel — peak heap, anonymous / signed-in reader / admin | 423 / 641 / 745 MB; after GC 87–92 MB | 115 / 277 / 437 MB; after GC 88–93 MB |

The base commit's payment lists also show the retention amplifier of §2.4.1 on this runtime: after a forced GC, 192 MB and 174 MB are still held, against 82 MB here.

**Everything read at once** (`node-parity.sh node22 concurrent`: the eight calls above issued concurrently, 8 workers × 3 rounds = 24 calls): **0 errors**, peak heap 717 MB (17 % of the limit), 82 MB after the forced GC at the end, peak RSS 970 MB (17 % of the 5,632 MB container). Every entry returned exactly one distinct response in all three rounds, and for the seven responses round 1 saved, its sha256 is the hash of the round-1 dump (`r1/logs/concurrent-read-hashes-node22.log`). The eighth — the whole catalogue as admin — had no round-1 reference; it was then saved on both runtimes and compared: byte-identical on Node 22.11.0 and on Node 24 (11,891,160 bytes), with the sha256 the concurrent run recorded. Latencies under this mix are not evidence of anything (eight such calls sharing 6 CPUs on a loaded host: 0.5–54 s at the median) and are kept only in the log.

**Responses and isolation on production's runtime.** All 46 responses that round 1 saved are byte-identical on Node 22.11.0 (`compare-responses.mjs --before after --after node22 --mode identical`: compared 46, mismatches 0), and the differential against the base commit passes 41 of 41 as before (38 byte-identical, 3 differing only by the removed `content`). So §5.1 and §5.7 hold on production's runtime: no amount, status, item, discount or entitlement flag differs from the base commit's, and nothing differs from the candidate's own output on Node 24. Account isolation, measured as well as tested: `admin.getAllEpisodes` as author 3 for a novel the author does **not** own (581) returns `[]` — 11 bytes — and for an own novel (11) 5,901 bytes; both are byte-identical to round 1's dumps, and the author's whole catalogue is 0.1 MB against 11.3 MB for the admin's.

What the profiler cannot show — the built server over HTTP, the operator sequence, restarts, 65 minutes of load — was run on the same runtime and is in §5.10.

### 5.9 R1 — the regression tests, and their negative controls

Each R1 test was first run against the candidate's own code (`21a6b15`) to confirm that it fails there, then against the fix (`r1/negative-controls/`). A test that passes on both proves nothing; these do not.

| Level | Tests | On the candidate `21a6b15` | On the fix |
|---|---|---|---|
| Unit, fake pool of one connection — `novelEpisodeCatalogService.test.ts` | 21 | **8 fail**: 3 for the statement-after-checkout order (`getConnection` called before the builder threw; after repeated builder failures `pool exhausted: its only connection is still checked out`), 5 for the read that never settles when the connection emits `end` / `error` or its socket closes (2 time out at 5 s, 3 report the read still pending) | 21 pass |
| Real MariaDB 11.4.10, mysql2 pool of two, 48 MB fixture — `novelEpisodeStreamConnectionSafety.integration.test.ts` | 7 | **6 fail**: the first builder failure leaks the pool's two connections, the test times out at 20 s, and every later read waits (`aborted read #1 did not settle within 15000 ms`, `requests still waiting for a connection: 2`) | 7 pass; the three connection failures reject the read in 14–22 ms |
| Real page in jsdom — `AdminEpisodeImportPage.test.ts` | 12 | **6 fail**: with the list loading, cached-and-refetching, failed, or belonging to the previous novel, the import sent `001` and `002` to `create` although both existed; after an import nothing was invalidated | 12 pass |
| Pure module — `adminEpisodeImport.test.ts` | 20 | n/a (the module is new; the behaviour it pins is exercised through the page tests above) | 20 pass |

The three mode tests through the page (*Skip duplicate*, *Create only*, *Update existing*) pass on **both** trees — that is the evidence that the modes' behaviour did not change.

### 5.10 R1 — gates and soak

Everything below ran on the committed code `3313c6d` at production's runtime — Node.js 22.11.0, `--max-old-space-size=4096` (V8 heap limit 4,144 MiB), container 5,632 MB — with nothing else of the investigation running, in one chain (`r1/logs/post-commit-chain.log`).

**Gates** (table in §5.4). `pnpm check` exit 0; static guard 0 violations; `pnpm build` exit 0; release gate **PASS** — 7,850 tests in 617 files, 0 new failures, 0 collection errors; integration suite 117 of 129 files passing, its 34 failures being round 1's set by name plus two time-dependent ones that pass alone. The 53 tests added in R1 all pass, and each was shown to fail on the candidate's own code first (§5.9). Financial integrity, buyer entitlement, account isolation and response comparison were repeated on the same runtime (§5.7, §5.8).

**Crash demonstration — the built server over HTTP, production's runtime.** `soak.mjs --crash-demo` with the same operator sequence as §5.5, both trees, each as `NODE_ENV=production node --max-old-space-size=4096 dist/index.js` on `node:22.11.0-bookworm-slim`, container 5,632 MB, `--restart=on-failure`, against the synthetic database.

The server on both sides reported Node v22.11.0, V8 12.4.254.21-node.21, heap limit 4,144 MiB (`runtime` in each summary; every memory sample carries the same fields).

| | Base commit `8ae8a49` | This branch `3313c6d` |
|---|---|---|
| `admin.payments.pending` / `.approved` | 200, but 17.4 s / 27.7 s each — the lists carry the chapter text: 146 / 123 MB of response | 200, median 0.51 s / 0.45 s (0.5 / 0.4 MB) |
| `admin.getAllEpisodes({})` | **no answer** — still loading when the client gave up at 120 s, 2 of 2 | 200, median 2.4 s (16 of 16) |
| `admin.getAllEpisodes({ novelId })` | **no answer**, 2 of 2 — that code ignores the input | 200, median 0.19 s (16 of 16) |
| `novels.episodes` of the largest novel | 1 of 2 unanswered — the process was dying from the call before | 200, median 7.2 s (16 of 16) |
| Heap after each forced GC (one a minute) | climbing with the load: 84 → 614 → 1,428 → 2,012 → 2,789 → 3,881 MB, then **14 MB** (a new process) → 818 → 2,259 → 3,670 MB, then **4 MB** | 84–108 MB, flat |
| Highest heap / RSS sampled | **4,047 MB** / 4,279 MB | 393 MB / 596 MB |
| Container restarts | **2** — at +880 s and +1,264 s; `FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory` twice in the container log | **0**; no heap error in the log |
| Requests | 10, of which 5 never answered | 80 (16 full rounds), 0 errors, none unreachable |
| Wall time | 21.3 min — the 12-minute phase, whose last round only ended when the process had died a second time | 10.4 min |

At a 1,024 MB limit the base commit died about twenty seconds into the call (§5.5). At production's 4,144 MiB it needs longer to exhaust the heap than the driver waits for an answer, so what an operator would see is the import page hanging, and the process dying and being restarted some minutes later — the same defect and the same fatal message, a slower death. Both runs: `r1/logs/soak/r1-before-crash-demo.*` (driver exit 1, as the chain expects for the base commit) and `r1-after-crash-demo.*`.

**Soak — 65 minutes on the built server, production's runtime.** The same workload as §5.6 (concurrent storefront traffic, 20 signed-in readers, an admin, an author, the notification tick once a minute, a full `mariadb-dump` of the 7.1 GB database in each backup phase), memory sampled every second, a forced full GC every minute.

| Phase | Minutes | Actors | Peak heap | Peak RSS | Heap after each forced GC: first → last (min–max) |
|---|---|---|---|---|---|
| idle — platform health probes only | 5 | 0 | 86 MB | 211 MB | 84 → 84 (84–84) |
| mixed | 20 | 35 | 427 MB | 688 MB | 84 → 105 (84–153) |
| mixed + backup | 15 | 35 | 485 MB | 761 MB | 111 → 131 (101–131) |
| burst + admin + backup | 15 | 70 | 424 MB | 729 MB | 120 → 117 (108–167) |
| cooldown, idle | 10 | 0 | 342 MB | 622 MB | **101 → 101 — ten samples in a row** |

**Result: 65.5 minutes, 0 restarts, no heap error in the process log, no sampler error.** (MB as in §5.6: decimal. The highest heap, 485 MB, is 463 MiB — **11 % of the 4,144 MiB limit**; the highest RSS, 761 MB, is 13 % of the 5,632 MB container.) The server reported Node v22.11.0, V8 12.4.254.21-node.21, heap limit 4,144 MiB for the whole run (`runtime` in `r1/logs/soak/r1-soak.summary.json`; every sample carries the same fields). Generated tables: `r1/logs/r1-soak.report.md`.

- **Requests:** 51,628 — a quarter of round 1's 203,753, because on this host every request took several times longer (below); **none unreachable**. 2,441 were not 2xx: 2,231 × `429 Novel search is busy` (the search limiter, as in round 1), 130 × `404 NOT_FOUND` from `novels.detail` for novels that are not public, and **80 × `503 not_ready` from `/readyz`** — new to this run, explained next. No application route answered 5xx.
- **The 80 readiness 503s.** `/readyz` answers once one `SELECT 1` on a pooled connection has completed, within a fixed budget of 3,000 ms (`server/_core/healthReadiness.ts`, untouched by this branch); acquiring the connection has no timeout of its own. In the loaded phases — 7 in mixed, 8 in mixed + backup, **65 in burst + admin + backup** — the pool was held longer than that 21 times (`[readyz] database ping timed out` ×21 in the server log; concurrent probes share one ping), and the probes waiting on them answered 503. It is pool occupancy under a load this host could only serve slowly, not a heap condition — no sample came near the limit. Round 1, on a quieter host, had none (15,984 probes, 0 errors). A platform that acts on failed readiness probes would see this only under saturation this deep; production's health-check settings are asked for in §7 item 2.
- **With the backup running:** two full dumps (7.10 GB in 251 s and 274 s) overlapped the mixed + backup and burst phases; neither phase is higher in memory or in application errors than the phase before it. The backup is not a memory factor here either.
- **Background jobs:** 60 notification ticks, every one exit 0. The in-process workspace publish worker ran for the whole run (`"component":"workspace-publish-worker","event":"started"` in the server log).
- **Memory after GC does not grow with time.** Idle floor 84 MB. Under load it moves with the requests in flight (101–167 MB) with no upward trend inside any phase: the highest sample of each loaded phase comes at its start (153, 167 MB) and it then settles (mixed ≈ 105–110, mixed + backup ≈ 103–110, burst ≈ 108–118). Ten idle minutes then hold exactly 101 MB — 17 MB above the cold idle floor, as in round 1 (19 MB) — with no movement across the ten samples.

Latency carries the caveat of §5.8: this host served the application calls 5–13 times slower than in round 1 (p50: `novels.episodes` anonymous 275 → 1,453 ms, signed-in 1,151 → 10,061 ms; `admin.payments.pending` 994 → 7,476 ms), so the numbers show the shape of the load, not the branch.

| Request | Count | Errors | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|
| `novels.episodes` anonymous (all novel sizes) | 4,408 | 0 | 1,453 ms | 7,396 ms | 21,642 ms | 39,099 ms |
| `novels.episodes` signed-in reader | 599 | 0 | 10,061 ms | 37,037 ms | 50,695 ms | 67,790 ms |
| `reader.myLibrary` | 226 | 0 | 3,957 ms | 19,640 ms | 24,547 ms | 26,348 ms |
| `admin.payments.pending` / `.approved` | 83 / 99 | 0 | 7,476 / 6,872 ms | 23,999 / 23,886 ms | 34,316 / 38,355 ms | 34,316 / 38,355 ms |
| `admin.getAllEpisodes({ novelId })` | 108 | 0 | 3,576 ms | 13,849 ms | 15,807 ms | 16,661 ms |
| `admin.getAllEpisodes({})` — whole catalogue | 10 | 0 | 4,824 ms | 8,408 ms | 8,408 ms | 8,408 ms |
| `/healthz` | 2,877 | 0 | 132 ms | 379 ms | 1,058 ms | 4,888 ms |
| `/readyz` | 1,487 | 80 (503, above) | 718 ms | 3,191 ms | 3,678 ms | 5,658 ms |

What this run does not show, as in round 1: a base-commit comparison over the same 65 minutes, because the base commit does not survive the workload's admin part (crash demonstration above).

### 5.11 R2 — the import page's race conditions: tests and gates

Tests first, against the unchanged page and module of `0d065cac`, then the fix (`485dcce`); the control was run a second time on the committed tree, with the same result (`r2/negative-control.md`). In every new test `admin.novels.list` (or the slow step the case needs) answers through a promise the test settles.

| Level | Tests | On `0d065cac` | On the fix |
|---|---|---|---|
| Real page in jsdom — `AdminEpisodeImportPage.test.ts` | 20 (12 from R1 + 8) | **8 fail** — the 8 new ones, each at its own assertion: the imported file's preview and its Import control still on screen during the refresh (Skip duplicate, Create only, Update existing); file B's preview gone after the refresh, and gone after the import; a ZIP's preview wiped by the previous ZIP's import (package and multi-novel); a checked ZIP's preview shown under the ZIP picked meanwhile | 20 pass |
| Pure module — `adminEpisodeImport.test.ts` | 22 (20 + 2) | n/a (`createFileSelection` is new) | 22 pass |

The three modes are covered inside the window both races live in — the episode list already refreshed, `admin.novels.list` still pending: each mode finishes, refreshes, and sends nothing a second time, and a file picked meanwhile is imported afterwards against the refreshed list.

| Gate on `485dcce` (tree clean) | Result | Log |
|---|---|---|
| Related unit tests | 55 passed: page 20, pure module 22, admin navigation 13 | `r2/logs/related-tests-on-the-fix.log` |
| `pnpm check` | exit 0 | `r2/logs/pnpm-check.log` |
| `pnpm build` | exit 0 | `r2/logs/pnpm-build.log` |
| Release gate — unit suite against the baseline snapshot | **PASS**: 7,860 tests in 617 files (R1's 7,850 + the 10 new ones); 7,422 passed; 215 failed, every one of them among the 226 known baseline failures — **0 new failures**; 0 collection errors; 0 failure-to-skip conversions; exit 0 in 28 minutes, tree clean before and after | `r2/logs/test-gate.log` |
| Static guard, command line | 0 violations (1,127 files scanned) | `r2/logs/guard.log` |

**Why there is no second soak.** The change is client only. The server bundle built from `485dcce` — `index.js`, `migrate.mjs`, `notifications-tick.js` — has the same sha256 as `r1/dist-r1/`, the artifact the crash demonstration and the 65-minute soak ran on (§5.10), so every server measurement in this document stands for it as it is; only `public/` differs (`r2/dist-r2/`).

## 6. Rollback readiness

- **No schema, data, configuration or environment change.** Rollback is redeploying the previous image or reverting the commits (`21a6b15`, the R1 commits and `485dcce`). The R1 client needs nothing new from the server and vice versa: the contract is the candidate's.
- **Deploy client and server together.** A new client against an old server sends `{ novelId }`, which the old server ignores (it reads the whole table again); an old client against the new server keeps working (identity rows contain the three fields it reads).
- **Contract changes, all narrowing:** `admin.getAllEpisodes` items no longer carry `content`/`fileUrl`/etc. (8 identity fields — the page reads `id`, `novelId`, `episodeNumber`); `items[].episode` in `admin.payments.pending/approved` and `admin.orders.detail` no longer carries `content` (no client code reads it — verified by search).
- **Unchanged:** all storefront responses (byte-identical, §5.1), purchase/grant/refund/upgrade code and their data paths, the editorial lock set.
- **What rollback would bring back:** the abort on `/admin/import-episodes` and the other sites in §2.3. Reverting only the two R1 commits would bring back the two defects of §3.2 (the import run against an unloaded list; the cursor that waits for ever on a lost connection and the connection kept by a failed statement build); reverting only `485dcce` would bring back the two race conditions of §3.3.

## 7. What is still needed from production (read-only)

The root cause is proven on the base-commit code at production scale **and on production's runtime (Node.js 22.11.0, 4,144 MiB)**, but these would tie it to the specific restarts and size the remaining exposure:

1. **Access logs / reverse-proxy logs** around the six restart times for `/api/trpc/admin.getAllEpisodes`, `/admin/import-episodes`, `/admin` (dashboard: `admin.payments.pending`, `admin.payments.approved`) and `novels.episodes` — confirms the trigger sequence. This is the one that turns §1.1's "not confirmed" into "confirmed" or "something else".
2. **Runtime limits.** Supplied in the R1 review: Node.js 22.11.0, V8 heap limit 4,144 MiB — these are now reproduced in every R1 run (§4). Still open: the **container memory limit**, whether `NODE_OPTIONS` is set (name/value of the limit only), and the platform's **health-check settings** for the app (path, interval, timeout, failure threshold) — the R1 soak records `/readyz` answering `503 not_ready` when the pool is saturated beyond its 3 s budget (§5.10).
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
7. **If it recurs before this ships and a heap snapshot is wanted.** Take it from **one replica**, not from the serving containers, and keep it to a handful of files:
   - `node --heapsnapshot-signal=SIGUSR2 dist/index.js` on the replica, then `kill -USR2 <pid>` **once, when the heap is actually high**. Each signal writes exactly one `Heap.<date>.<time>.<pid>.<seq>.heapsnapshot` into the working directory. Allow free disk of at least the size of the live heap, and expect the pause while it is written.
   - What `--heapsnapshot-near-heap-limit=<max_count>` means (Node.js docs): *"Writes a V8 heap snapshot to disk when the V8 heap usage is approaching the heap limit. count should be a non-negative integer (in which case Node.js will write no more than max_count snapshots to disk)."* The value is the **maximum number of snapshot files** — not a size, not a heap limit. Several are written before the process dies, because the GC before each one brings the heap back down; and *"generating V8 snapshots takes time and memory (both memory managed by the V8 heap and native memory outside the V8 heap)"*, so *"the process may be terminated abruptly by the system."*
   - **Do not pass a large value.** An earlier revision of this document said `--heapsnapshot-near-heap-limit=2048`, which asks for up to **2,048 heap snapshot files**. Measured on Node 22.11.0 with a 64 MB heap and a process that allocates until it dies (`r1/logs/heapsnapshot-near-heap-limit-on-node-22.11.0.log`): `=2048` wrote **57 files (228 MB) in 66 s** before `FATAL ERROR: Reached heap limit` (a repeat run: 57 files in 72 s); `=2` wrote exactly 2 files and died at once; with no flag, none. At production's 4,144 MiB limit each file is of the order of the live heap, and those are the process's last minute or more spent writing files instead of serving. If the near-limit flag is used at all, on a replica: `--heapsnapshot-near-heap-limit=2`.
   - With the defect reproduced and fixed (§2, §5.5, §5.8), no snapshot is needed to justify this change; this item is only for the case that something *else* is still growing.

## 8. Residual risk and recommended follow-ups

Items 1–9 are not changed by this fix, and none of them is on a default runtime path with a public trigger. Items 10–11 were observed in the R1 measurement and are pre-existing.

1. **`novelExport.service.ts`** loads a whole novel's text and applies `MAX_EXPORT_*` caps afterwards (admin-only, explicit action). It can use `streamNovelEpisodeRows` to cap while streaming.
2. **mysql2 idle-connection retention (§2.4.1)** applies to every large buffered query in the app, not only `episodes`. Options: keep result sets small (done here for the heavy ones), or clear the finished command on pool `release` (private API — needs a decision), or track an upstream fix.
3. **Workspace draft read models** over `workspaceEditorialDraftParagraphs` (8.89 GB / 20.5 M rows) — flagged by the audit as needing per-call bounds; not exercised by the incident path.
4. **Other audit findings without an incident link:** `financialAnalytics` aggregation width, image upload decode-before-check, `sharp` without a pixel cap, `express` 50 MB JSON body limit, no memory telemetry in `/healthz`.
5. **Hybrid-health trigger semantics:** `hybridHealthMetadata.hasPlaintext` is derived with SQL `TRIM()` (ASCII space only), which is not the same as `String.prototype.trim()` — a whitespace-only chapter is "plaintext" there and "no content" in the storefront. Dashboard-only today; noted so nobody wires entitlement to it.
6. **Pool occupancy:** a streamed TOC holds one pool connection for the duration of the cursor, exactly as the buffered query did, but for less time.
7. **Duplicate detection on the import page is as fresh as its last refetch (R1).** Every import on that page now refreshes the list, and the page never imports against a list that is not loaded. Rows created *elsewhere* — another admin, another tab — are seen when the page refetches on refocus or remounts; two admins importing the same numbers at the same moment are not guarded on the client, and `admin.episodes.create` checks the number only for the writer editor. What stops the second write is the database's `unique_novel_episode` index, which reaches the page as an internal error. A server-side duplicate check in `admin.episodes.create` would turn that into a proper conflict; not done here because it changes a mutation's behaviour.
8. **The cursor's connection watch (§3.2) rests on mysql2's events** — `end` / `error` on the connection and `close` on the socket under it — because mysql2 does not report a fatal error to a callback-less command. `server/novelEpisodeStreamConnectionSafety.integration.test.ts` runs the three failure modes against the real server; re-run it after any mysql2 upgrade.
9. **mysql2 3.22.5 `_notifyError` behaviour itself** (a command without a callback is skipped when a fatal error is raised) is worth an upstream issue; every other `query(...).stream()` user in the app would hang the same way. There is none today — the census in §2.3 found no other cursor.
10. **`novels.episodes` runs thousands of sequential queries for a signed-in reader (seen in the R1 measurement, pre-existing).** One `hasPurchasedEpisode` per episode and one `evaluatePaidRead` more for every episode the caller can read. On production's runtime, in this session, that put the largest novel's TOC at 11.8 s for a reader and 24 s for an admin — identically on the base commit and here (§5.8), so it is not a cost of this change, but it is the dominant cost of that page for signed-in users, and this branch now has the harness to verify a batched version against byte-identical responses. The method rests on mysql2's events (item 8); batching would remove the per-episode round trips, not the cursor.
11. **`/readyz` answers `503 not_ready` when the pool is saturated for longer than its 3,000 ms budget (seen in the R1 soak).** The probe waits for a pooled connection — that wait has no timeout of its own — and then runs one `SELECT 1`; under the 70-actor burst on the slow R1 host, 80 of 1,487 probes timed out that way (`server/_core/healthReadiness.ts`, untouched here), while memory stayed within 11 % of the limit. Worth knowing before a platform health check with a low failure threshold is pointed at it under heavy load; production's health-check settings are requested in §7 item 2.

## 9. Evidence index

Everything is under `C:\ai-workspace\ipe-heap-01-evidence\` (outside the repository, 1,093 MB).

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
| **`r1/` — everything produced for the round-1 review fixes** | |
| `r1/logs/final-gate-chain.log` | The final gates on `3313c6d` in order, with the commit hash, the code-path cleanliness check and timestamps |
| `r1/logs/pnpm-check-final.log`, `r1/logs/pnpm-build.log`, `r1/logs/test-gate-final.log`, `r1/logs/guard-final.log` | `tsc`; the build of the artifact the crash demonstration and soak ran; the release gate (7,850 tests, 617 files, 0 new failures); the static guard (0 violations) |
| `r1/logs/it-suite-r1.log`, `r1/it-failures-r1.txt`, `r1/it-diff-r1-vs-round1.txt`, `r1/it-triage-r1.md`, `r1/logs/it-triage-r1-isolated.log` | Full integration suite on the final code, and the by-name comparison with the base commit and the candidate |
| `r1/negative-controls/*.log` | The new tests run against the candidate's own code: unit (8 of 21 fail), real database (pool of two exhausted after two builder failures, every later read waiting), page (6 of 12 fail) |
| `profiles/node22/` | R1 on production's runtime: the nine surfaces of the review, the full response matrix (33 TOCs + 5 other calls), the concurrent read and the two author-isolation runs — one folder per run (summary with the Node version and V8 heap limit the measured process reported, 100 ms samples, child log) and the saved responses (`resp/`) |
| `profiles/node22-warm/`, `profiles/base-node22-warm/` | Base commit and candidate, alternating: the cold call and warm calls in one process (the latency table of §5.8) |
| `profiles/base-node22/` | The same surfaces on the base commit at the same runtime — the negative control (`admin.getAllEpisodes` aborts at 4,144 MiB in both forms) |
| `profiles/node24-today/`, `profiles/node24-today-warm/` | The same calls on Node 24 back to back in the same loaded session — the control that shows the durations are the host's, not the runtime's — and the whole-catalogue response saved for the byte comparison |
| `profiles/node22-host-loaded/` | The first R1 run of the surfaces and the concurrent read, taken while three suites shared the host; kept for traceability, not quoted |
| `profiles/superseded-r1-two-writers/`, `r1/logs/superseded-parity-base-vs-candidate-two-writers.log` | Runs discarded: a stopped driver kept running and two instances measured at once (13:26–14:14Z). Nothing in this document reads them |
| `r1/logs/parity-node22.log`, `parity-node22-quiet.log`, `parity-node24-today.log`, `parity-isolation-warm.log`, `parity-base-vs-candidate.log`, `parity-node22-anonymous-more.log` | The driver logs of everything above, each with start and end times |
| `r1/logs/parity-table.md`, `r1/logs/parity-latency-table.md`, `r1/logs/parity-anonymous-more.md`, `r1/logs/concurrent-read-hashes-node22.log` | Generated tables: every run on production's runtime; base vs candidate warm latency; the three-round anonymous samples; each concurrent response's sha256 against the round-1 dumps |
| `r1/logs/compare-responses-node22-vs-node24.log`, `r1/logs/compare-responses-node22-vs-base.log` | 46 of 46 byte-identical with the round-1 dumps; 41 of 41 against the base commit |
| `r1/logs/heapsnapshot-near-heap-limit-on-node-22.11.0.log` | What the heap-snapshot flag's value means, measured on Node 22.11.0 (§7 item 7) |
| `r1/logs/post-commit-chain.log`, `r1/logs/soak/`, `r1/logs/r1-soak.report.md` | On Node 22.11.0 / 4,144 MiB, the built server over HTTP: dry run, both crash demonstrations, the 65-minute soak — driver log, per-second samples (each records the server's Node version and V8 heap limit), every non-2xx response, container log, summary; the generated phase and latency tables |
| `r1/dist-r1/` | The built artifact of commit `3313c6d` that everything above ran (`SHA256`, `SHA256-public`, `BUILD.txt`) |
| `r1/commit-a-message.txt`, `r1/commit-b-message.txt` | The two commit messages |
| `r1/tools/`, `r1/post-commit-chain.sh`, `r1/tools-it-failures.sh` | Drivers and table generators: `final-gate.sh`, `parity-isolation-warm.sh`, `parity-base-vs-candidate.sh`, `parity-anonymous-more.sh`, `parity-latency-table.mjs`, `concurrent-hash-check.mjs` |
| `r1/doc-fragments/` | The R1 sections of this document as they were assembled |
| `base-8ae8a49-src/` | `git archive` export of the base commit with the R1 profiler (`profile-run.mjs`, `profile-procedure.ts`) and an empty `node_modules/` mount point staged in, for the negative control |
| **`r2/` — the round-2 fix of the import page** | |
| `r2/commit-message.txt`, `r2/commit-docs-message.txt` | The two commit messages (the fix; this document) |
| `r2/logs/negative-control-page-tests-on-0d065cac.log`, `r2/logs/negative-control-page-tests-on-0d065cac-final.log` | The 20 page tests against the unchanged page and module of `0d065cac`: 8 fail, 12 pass, each new test at its own assertion — run twice, the second time on the committed tree (the same 8, at the same lines) |
| `r2/logs/related-tests-on-the-fix.log`, `r2/logs/pnpm-check.log`, `r2/logs/pnpm-build.log`, `r2/logs/test-gate.log`, `r2/logs/guard.log` | The gates on `485dcce` (§5.11) |
| `r2/dist-r2/` | The artifact built from `485dcce` (`SHA256`, `SHA256-public`, `BUILD.txt`): server bundle identical to `r1/dist-r1/`, only `public/` differs |
| `r2/tools/patch-page.mjs`, `r2/tools/patch-page-2.mjs`, `r2/tools/negative-control-final.mjs` | The page change as exact, CRLF-preserving replacements, each anchor required to occur exactly once; the control run on the committed tree, as a script that refuses any other HEAD and checks the restore |
| `r2/negative-control.md`, `r2/tmp/control-final/` | The negative control written down: the assertion each of the 8 tests fails at on `0d065cac`; why the first run's restore record (`r2/tmp/fixed.sha256`) predates the committed page; the second run's record — byte-for-byte backups, the hashes before and after the swap, the working-tree status before and after |
| `r2/doc-fragments/` | The R2 sections of this document as they were assembled (`apply.mjs`, `refine.mjs`) |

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

R1 — the same results on **production's runtime**, plus the surfaces the review named (§5.8–§5.10):

```bash
# Node 22.11.0, --max-old-space-size=4096 (= V8 heap limit 4,144 MiB), container 5632 MB; every run is a fresh process
bash scripts/heap-oom/node-parity.sh node22 surfaces            # admin import, payment review, the largest novel's TOC
bash scripts/heap-oom/node-parity.sh node22 dumps               # the full response matrix
bash scripts/heap-oom/node-parity.sh node22 concurrent          # all of them at once: 8 workers x 3 rounds, responses hashed
node scripts/heap-oom/parity-table.mjs --tag node22
node scripts/heap-oom/compare-responses.mjs --before after --after node22 --mode identical   # vs the round-1 dumps (Node 24)
node scripts/heap-oom/compare-responses.mjs --before before --after node22                   # vs the base commit
# each concurrent response must be the round-1 dump of that response
node <evidence>/r1/tools/concurrent-hash-check.mjs <evidence>/profiles node22
# author isolation on the same runtime; base vs candidate alternating (warm latency); the base commit at the same runtime
# (expected: admin.getAllEpisodes aborts with "Reached heap limit"); the whole-catalogue response on both runtimes
bash <evidence>/r1/tools/parity-base-vs-candidate.sh
node <evidence>/r1/tools/parity-latency-table.mjs <evidence>/profiles
# final gates on the committed code, then the built server over HTTP on Node 22.11.0 / 4,144 MiB:
# dry run, crash demonstration on both trees, the 65-minute soak (nothing else running; the base commit is expected to exit 1)
bash <evidence>/r1/tools/final-gate.sh
bash <evidence>/r1/post-commit-chain.sh
```

R2 — the import page's race conditions (client only): the page and pure-module tests. The negative control is the same
test file on the commit before the fix, `0d065cac` (8 of its 20 page tests fail there):

```bash
pnpm vitest run client/src/pages/AdminEpisodeImportPage.test.ts client/src/pages/adminEpisodeImport.test.ts
```

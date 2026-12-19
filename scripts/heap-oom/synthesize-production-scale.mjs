#!/usr/bin/env node
// IPE-APP-HEAP-01 - deterministic SYNTHETIC data at production scale.
//
// Nothing here reads, copies or derives from real data. Every value comes
// from a seeded PRNG, so two runs produce the same database and a profile
// taken "before" and "after" a change sees identical inputs.
//
// Scale targets are production's row counts and the per-table byte sizes
// measured from the backup file's own section markers (table names and byte
// offsets only - no row content):
//   novels 830, episodes 50,296 rows / ~7.03 GB of row data (~140 KB/row),
//   users 794, purchases 15,012, episodePurchases 633, orders 7,866,
//   orderItems 15,574, readingProgress 19,741, packageChapterMappings 42,038.
// The per-episode and per-novel size DISTRIBUTION is not known from those
// markers; it is modelled here (see SIZE MODEL below) and is an assumption
// that production can confirm with the queries listed in the RCA document.
//
// Safety: refuses to run unless the database is exactly "ipenovel_test" on a
// loopback host AND --confirm SYNTHETIC_ONLY is passed. It TRUNCATES the
// tables it owns.
//
// Usage:
//   node scripts/heap-oom/synthesize-production-scale.mjs \
//     --url "mysql://user:pass@127.0.0.1:port/ipenovel_test" --confirm SYNTHETIC_ONLY \
//     [--seed 20261219] [--episodes 50296] [--novels 830] [--episode-bytes 7031000000] \
//     [--metadata on|off] [--skip-small-tables]
import mysql from "mysql2/promise";
import { installHybridHealthMetadata, backfillHybridHealthBatch } from "../lib/hybridHealthMetadata.mjs";

// ---------- args ----------
const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const url = arg("url", "");
const confirm = arg("confirm", "");
const SEED = Number(arg("seed", 20261219));
const EPISODES_TARGET = Number(arg("episodes", 50296));
const NOVELS_TARGET = Number(arg("novels", 830));
const EPISODE_BYTES_TARGET = Number(arg("episode-bytes", 7031000000));
const METADATA = arg("metadata", "on");
const SKIP_SMALL = argv.includes("--skip-small-tables");
const BATCH_BYTES = 20 * 1024 * 1024;

function die(message) {
  console.error(`[synthesize] REFUSED: ${message}`);
  process.exit(2);
}
if (confirm !== "SYNTHETIC_ONLY") die("--confirm SYNTHETIC_ONLY is required");
let parsed;
try {
  parsed = new URL(url);
} catch {
  die("--url is not a valid connection string");
}
if (parsed.protocol !== "mysql:") die("only mysql:// is accepted");
if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(parsed.hostname)) die("host must be loopback");
if (parsed.pathname.replace(/^\//, "") !== "ipenovel_test") die('database must be exactly "ipenovel_test"');

// ---------- deterministic randomness ----------
function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);
const pick = (arr) => arr[(rng() * arr.length) | 0];
const irange = (lo, hi) => lo + ((rng() * (hi - lo + 1)) | 0);
const logUniform = (lo, hi) => Math.exp(Math.log(lo) + rng() * (Math.log(hi) - Math.log(lo)));

// ---------- synthetic Thai-shaped text ----------
// Every generated character is a 3-byte UTF-8 Thai code point (as real Thai
// prose is), so a string's JS heap footprint (UTF-16, 2 bytes/char) relates
// to its wire/row bytes (3 bytes/char) exactly as production text does.
const range = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
const CONSONANTS = range(0x0e01, 0x0e2e);
const VOWELS = [...range(0x0e30, 0x0e3a), ...range(0x0e40, 0x0e45)];
const TONES = range(0x0e48, 0x0e4b);

function syllable() {
  let s = String.fromCharCode(pick(CONSONANTS));
  if (rng() < 0.6) s += String.fromCharCode(pick(VOWELS));
  if (rng() < 0.25) s += String.fromCharCode(pick(TONES));
  if (rng() < 0.3) s += String.fromCharCode(pick(CONSONANTS));
  return s;
}
const word = () => Array.from({ length: irange(1, 3) }, syllable).join("");
const sentence = () => Array.from({ length: irange(6, 18) }, word).join(" ") + " ";
const paragraph = () => Array.from({ length: irange(3, 7) }, sentence).join("");
const title = () => Array.from({ length: irange(3, 9) }, word).join(" ");

const BLOCK_CHARS = 9000; // ~27 KB per block
const blocks = [];
const blockBytes = [];
for (let i = 0; i < 256; i += 1) {
  const parts = [];
  let len = 0;
  while (len < BLOCK_CHARS) {
    const p = paragraph();
    parts.push(p);
    len += p.length + 1;
  }
  const block = parts.join("\n");
  blocks.push(block);
  blockBytes.push(Buffer.byteLength(block, "utf8"));
}

/**
 * Builds one episode body of (within a few bytes of) `targetBytes`.
 * Chapters are one heading plus prose. Packages are a bundle of chapters,
 * each behind its own "บทที่ N" heading line - the only lines the storefront
 * TOC projection (projectPackageToc) extracts from a package.
 */
function buildContent(targetBytes, kind, firstChapter) {
  const parts = [];
  let bytes = 0;
  let chapter = firstChapter;
  let lastBlock = -1;
  if (kind === "package") {
    while (bytes < targetBytes) {
      const heading = `บทที่ ${chapter} ${title()}\n`;
      parts.push(heading);
      bytes += Buffer.byteLength(heading, "utf8");
      chapter += 1;
      lastBlock = (rng() * blocks.length) | 0;
      parts.push(blocks[lastBlock], "\n");
      bytes += blockBytes[lastBlock] + 1;
    }
  } else {
    const heading = `บทที่ ${chapter} ${title()}\n`;
    parts.push(heading);
    bytes += Buffer.byteLength(heading, "utf8");
    while (bytes < targetBytes) {
      lastBlock = (rng() * blocks.length) | 0;
      parts.push(blocks[lastBlock], "\n");
      bytes += blockBytes[lastBlock] + 1;
    }
  }
  // Trim the overhang so the row lands on its target size within one Thai
  // character (blocks mix 3-byte Thai with 1-byte spaces, so the cut point is
  // found by measuring, not by assuming a fixed bytes-per-character).
  const head = parts.slice(0, -1); // everything except the trailing separator
  const lastBlockText = parts[parts.length - 2];
  const headBytes = Buffer.byteLength(parts.join(""), "utf8") - Buffer.byteLength(lastBlockText, "utf8");
  const keepable = targetBytes - headBytes;
  if (Buffer.byteLength(lastBlockText, "utf8") > Math.max(0, keepable)) {
    // largest prefix of the block that still fits the target
    let lo = 0;
    let hi = lastBlockText.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (Buffer.byteLength(lastBlockText.slice(0, mid), "utf8") <= keepable) lo = mid;
      else hi = mid - 1;
    }
    parts[parts.length - 2] = lo <= 0 ? "" : lastBlockText.slice(0, lo);
  }
  return parts.join("");
}

// ---------- size model (ASSUMPTION - see header) ----------
// 15% of episodes are packages. Chapters are log-uniform 6 KB..150 KB,
// packages log-uniform 100 KB..2.5 MB; both are then scaled by one factor so
// the whole table sums to the measured production bytes.
const PACKAGE_RATIO = 0.15;
const NOVEL_PACKAGE_HEAVY_RATIO = 0.1; // 10% of novels are ~80% packages

// ---------- plan novels ----------
const ranks = Array.from({ length: NOVELS_TARGET }, (_, i) => i + 1);
// deterministic shuffle so the biggest novel is not always id 1
for (let i = ranks.length - 1; i > 0; i -= 1) {
  const j = (rng() * (i + 1)) | 0;
  [ranks[i], ranks[j]] = [ranks[j], ranks[i]];
}
const rawCounts = ranks.map((r) => 1 / Math.pow(r, 0.85));
const rawSum = rawCounts.reduce((a, b) => a + b, 0);
const counts = rawCounts.map((c) => Math.max(1, Math.round((c / rawSum) * EPISODES_TARGET)));
// make the sum exact by adjusting the largest novels first
const bySize = counts.map((c, i) => [c, i]).sort((a, b) => b[0] - a[0]);
let diff = EPISODES_TARGET - counts.reduce((a, b) => a + b, 0);
while (diff !== 0) {
  for (const [, i] of bySize) {
    if (diff === 0) break;
    const step = diff > 0 ? 1 : -1;
    if (counts[i] + step >= 1) {
      counts[i] += step;
      diff -= step;
    }
  }
}

// ---------- plan episodes ----------
const episodes = [];
let novelId = 0;
let plannedBytes = 0;
for (let n = 0; n < NOVELS_TARGET; n += 1) {
  novelId += 1;
  // Long serials are chapter-dominated; bundle-style catalogs are the ones
  // that are mostly packages.
  const packageHeavy = rng() < (counts[n] >= 200 ? 0.01 : NOVEL_PACKAGE_HEAVY_RATIO);
  const packageRatio = packageHeavy ? 0.8 : (PACKAGE_RATIO - NOVEL_PACKAGE_HEAVY_RATIO * 0.8) / (1 - NOVEL_PACKAGE_HEAVY_RATIO);
  for (let j = 0; j < counts[n]; j += 1) {
    const kind = rng() < packageRatio ? "package" : "chapter";
    const bytes = kind === "package" ? logUniform(100e3, 2.5e6) : logUniform(6e3, 150e3);
    plannedBytes += bytes;
    episodes.push({ novelId, ord: j + 1, kind, bytes });
  }
}
const sizeScale = EPISODE_BYTES_TARGET / plannedBytes;
for (const e of episodes) e.bytes = Math.round(e.bytes * sizeScale);

// ---------- connect ----------
const conn = await mysql.createConnection({ uri: url, multipleStatements: false });
const log = (m) => console.error(`[synthesize] ${new Date().toISOString()} ${m}`);
const t0 = Date.now();

const [[dbRow]] = await conn.query("SELECT DATABASE() AS db");
if (dbRow.db !== "ipenovel_test") die('live database is not "ipenovel_test"');

const OWNED = [
  "readingProgress", "cartItems", "carts", "episodePurchases", "purchases", "orderItems", "orders",
  "packageChapterMappings", "walletAccounts", "episodes", "novels", "users",
];
if (METADATA === "on") await installHybridHealthMetadata(conn);
await conn.query("SET FOREIGN_KEY_CHECKS=0");
for (const table of OWNED) await conn.query(`TRUNCATE TABLE \`${table}\``);
if (METADATA === "on") {
  await conn.query("DELETE FROM hybridHealthMetadata");
  await conn.query("UPDATE hybridHealthMetadataState SET lastEpisodeId=0, complete=0 WHERE id=1");
}
await conn.query("SET FOREIGN_KEY_CHECKS=1");

// mysql2 attaches the full SQL text (multi-MB for episode batches) to errors;
// keep failures readable by reporting only the driver's code and message.
async function run(sql, params) {
  try {
    return await conn.query(sql, params);
  } catch (error) {
    throw new Error(`${error?.code ?? "QUERY_FAILED"}: ${String(error?.sqlMessage ?? error?.message ?? error).slice(0, 300)}`);
  }
}

async function insertBatches(table, columns, rows) {
  let batch = [];
  for (const row of rows) {
    batch.push(row);
    if (batch.length >= 2000) {
      await run(`INSERT INTO \`${table}\` (${columns.map((c) => `\`${c}\``).join(",")}) VALUES ?`, [batch]);
      batch = [];
    }
  }
  if (batch.length) {
    await run(`INSERT INTO \`${table}\` (${columns.map((c) => `\`${c}\``).join(",")}) VALUES ?`, [batch]);
  }
  return rows.length;
}

// ---------- users ----------
const USERS = 794;
const userRows = [];
for (let i = 1; i <= USERS; i += 1) {
  const role = i <= 2 ? "admin" : i <= 42 ? "author" : "user";
  userRows.push([
    `synthetic-user-${i}`,
    `ผู้ใช้จำลอง ${i}`,
    `synthetic-user-${i}@example.invalid`,
    "google",
    role,
    new Date(Date.now() - irange(1, 900) * 86400e3),
    new Date(Date.now() - irange(0, 30) * 86400e3),
    new Date(Date.now() - irange(0, 30) * 86400e3),
    null,
    role === "author" ? `นักเขียนจำลอง ${i}` : null,
  ]);
}
const userCols = ["openId", "name", "email", "loginMethod", "role", "createdAt", "updatedAt", "lastSignedIn", "passwordHash", "authorName"];
await insertBatches("users", userCols, userRows);
log(`users=${userRows.length}`);

// ---------- novels ----------
const novelRows = [];
const novelAuthor = new Map();
for (let n = 1; n <= NOVELS_TARGET; n += 1) {
  const authorId = irange(3, 42);
  novelAuthor.set(n, authorId);
  novelRows.push([
    `${title()} ${n}`,
    `synthetic-novel-${n}`,
    paragraph().slice(0, 400),
    `นักเขียนจำลอง ${authorId}`,
    `https://example.invalid/covers/${n}.webp`,
    pick(["ongoing", "ongoing", "ongoing", "completed", "hiatus"]),
    new Date(Date.now() - irange(30, 1500) * 86400e3),
    new Date(Date.now() - irange(0, 60) * 86400e3),
    rng() < 0.97 ? "published" : "archived",
    pick(["ongoing", "ongoing", "finished"]),
    authorId,
  ]);
}
const novelCols = ["title", "slug", "description", "author", "coverImageUrl", "status", "createdAt", "updatedAt", "publicationStatus", "storyStatus", "authorUserId"];
await insertBatches("novels", novelCols, novelRows);
log(`novels=${novelRows.length}`);

// ---------- episodes ----------
const EPISODE_COLUMNS = [
  "novelId", "episodeNumber", "title", "description", "isFree", "price", "fileUrl", "fileSize", "fileMimeType",
  "content", "contentFormat", "saleMode", "isPublished", "publishedAt", "wordCount", "sortOrder", "createdAt",
];

// stream rows so only one batch of content is alive at a time
async function* episodeRows() {
  let plannedTotal = 0;
  let contentTotal = 0;
  let maxBytes = 0;
  let packageCount = 0;
  for (const e of episodes) {
    const content = buildContent(e.bytes, e.kind, irange(1, 3000));
    const bytes = Buffer.byteLength(content, "utf8");
    plannedTotal += e.bytes;
    contentTotal += bytes;
    maxBytes = Math.max(maxBytes, bytes);
    if (e.kind === "package") packageCount += 1;
    const isFree = rng() < 0.05 ? 1 : 0;
    const price = isFree ? "0.00" : (e.kind === "package" ? String(irange(30, 300)) + ".00" : String(irange(5, 60)) + ".00");
    const published = rng() < (e.kind === "package" ? 0.97 : 0.92) ? 1 : 0;
    const createdAt = new Date(Date.now() - irange(1, 1400) * 86400e3 - e.ord * 60e3);
    yield [
      e.novelId,
      e.kind === "package" ? `${e.ord} - ${e.ord + irange(5, 80)}` : String(e.ord).padStart(3, "0"),
      `${e.kind === "package" ? "ชุดตอน " : "ตอนที่ "}${e.ord} ${title()}`.slice(0, 490),
      paragraph().slice(0, 300),
      isFree,
      price,
      e.kind === "package" && rng() < 0.3 ? `https://example.invalid/files/${e.novelId}/${e.ord}.pdf` : null,
      null,
      null,
      content,
      "plain_text",
      e.kind,
      published,
      published ? createdAt : null,
      Math.round(bytes / 27),
      e.ord,
      createdAt,
    ];
    e.contentBytes = bytes;
    e.isFree = isFree;
    e.published = published === 1;
  }
  globalThis.__episodeStats = { plannedTotal, contentTotal, maxBytes, packageCount };
}

async function insertEpisodeStream() {
  const cols = EPISODE_COLUMNS;
  let batch = [];
  let batchBytes = 0;
  let inserted = 0;
  const contentIdx = cols.indexOf("content");
  for await (const row of episodeRows()) {
    batch.push(row);
    batchBytes += row[contentIdx].length * 2;
    if (batchBytes >= BATCH_BYTES || batch.length >= 1000) {
      await run(`INSERT INTO episodes (${cols.map((c) => `\`${c}\``).join(",")}) VALUES ?`, [batch]);
      inserted += batch.length;
      batch = [];
      batchBytes = 0;
      if (inserted % 10000 < 1000) log(`episodes inserted=${inserted}`);
    }
  }
  if (batch.length) {
    await run(`INSERT INTO episodes (${cols.map((c) => `\`${c}\``).join(",")}) VALUES ?`, [batch]);
    inserted += batch.length;
  }
  return inserted;
}
const episodeCount = await insertEpisodeStream();
log(`episodes=${episodeCount} contentBytes=${globalThis.__episodeStats.contentTotal} maxBytes=${globalThis.__episodeStats.maxBytes} packages=${globalThis.__episodeStats.packageCount}`);

// episodes.id follows insertion order (auto-increment from 1 after TRUNCATE)
let id = 0;
for (const e of episodes) {
  id += 1;
  e.id = id;
}

// ---------- hybrid health metadata: the real operator backfill ----------
if (METADATA === "on") {
  let batches = 0;
  let result;
  do {
    result = await backfillHybridHealthBatch(conn, 100);
    batches += 1;
    if (batches % 100 === 0) log(`hybrid metadata backfill cursor=${result.cursor}`);
  } while (!result.complete);
  log(`hybrid metadata backfill complete batches=${batches}`);
}

if (!SKIP_SMALL) {
  // ---------- orders / orderItems / purchases ----------
  const ORDERS = 7866;
  const ITEMS = 15574;
  const PURCHASES = 15012;
  const publishedPaid = episodes.filter((e) => e.published && !e.isFree);
  const orderRows = [];
  const itemRows = [];
  const purchaseRows = [];
  const purchaseKeys = new Set();
  let itemsLeft = ITEMS;
  let purchasesLeft = PURCHASES;
  for (let o = 1; o <= ORDERS; o += 1) {
    const remainingOrders = ORDERS - o;
    const nItems = Math.max(1, Math.min(itemsLeft - remainingOrders, irange(1, 3)));
    let subtotal = 0;
    const usedInOrder = new Set();
    for (let k = 0; k < nItems; k += 1) {
      let ep = pick(publishedPaid);
      let guard = 0;
      while (usedInOrder.has(ep.id) && guard < 50) {
        ep = pick(publishedPaid);
        guard += 1;
      }
      if (usedInOrder.has(ep.id)) continue; // unique_order_episode
      usedInOrder.add(ep.id);
      const price = Number(ep.id % 2 === 0 ? "25.00" : "35.00");
      subtotal += price;
      itemRows.push([o, ep.novelId, ep.id, price.toFixed(2), "0.00", price.toFixed(2), new Date(Date.now() - irange(1, 700) * 86400e3)]);
      // ~96% of paid items end as an entitlement (unique per user+episode)
      if (purchasesLeft > 0 && rng() < 0.964) {
        let buyer = irange(43, USERS);
        let guard = 0;
        while (purchaseKeys.has(`${buyer}:${ep.id}`) && guard < 50) {
          buyer = irange(43, USERS);
          guard += 1;
        }
        if (!purchaseKeys.has(`${buyer}:${ep.id}`)) {
          purchaseKeys.add(`${buyer}:${ep.id}`);
          purchaseRows.push([buyer, ep.novelId, ep.id, o, new Date(Date.now() - irange(0, 699) * 86400e3), new Date(Date.now() - irange(0, 699) * 86400e3)]);
          purchasesLeft -= 1;
        }
      }
      itemsLeft -= 1;
    }
    orderRows.push([
      `SYN-${String(o).padStart(8, "0")}`,
      irange(43, USERS),
      subtotal.toFixed(2),
      "0.00",
      "0.00",
      subtotal.toFixed(2),
      "approved",
      "approved",
      null,
      null,
      new Date(Date.now() - irange(1, 700) * 86400e3),
      new Date(Date.now() - irange(0, 699) * 86400e3),
    ]);
  }
  await insertBatches("orders", ["orderNumber", "userId", "subtotal", "discountAmount", "pointsDiscountAmount", "totalAmount", "status", "paymentStatus", "couponCodeSnapshot", "notes", "createdAt", "updatedAt"], orderRows);
  await insertBatches("orderItems", ["orderId", "novelId", "episodeId", "unitPrice", "discountAmount", "finalPrice", "createdAt"], itemRows);
  await insertBatches("purchases", ["userId", "novelId", "episodeId", "orderId", "grantedAt", "createdAt"], purchaseRows);
  log(`orders=${orderRows.length} orderItems=${itemRows.length} purchases=${purchaseRows.length}`);

  // ---------- wallet + episodePurchases ----------
  const walletRows = [];
  for (let u = 43; u <= 457 + 42; u += 1) {
    walletRows.push([u, (irange(0, 5000) / 100).toFixed(2), (irange(0, 20000) / 100).toFixed(2), (irange(0, 9000) / 100).toFixed(2), new Date(Date.now() - irange(1, 800) * 86400e3), new Date(Date.now() - irange(0, 30) * 86400e3)]);
  }
  await insertBatches("walletAccounts", ["userId", "balance", "totalTopupApproved", "totalSpent", "createdAt", "updatedAt"], walletRows);
  const epPurchaseRows = [];
  const epPurchaseKeys = new Set(); // unique_user_episode_purchase
  while (epPurchaseRows.length < 633) {
    const ep = pick(publishedPaid);
    const buyer = irange(43, USERS);
    const key = `${buyer}:${ep.id}`;
    if (epPurchaseKeys.has(key)) continue;
    epPurchaseKeys.add(key);
    const at = new Date(Date.now() - irange(0, 400) * 86400e3);
    epPurchaseRows.push([buyer, ep.novelId, ep.id, (irange(5, 60)).toFixed(2), null, at, at]);
  }
  await insertBatches("episodePurchases", ["userId", "novelId", "episodeId", "pricePaid", "walletTransactionId", "purchasedAt", "createdAt"], epPurchaseRows);

  // ---------- readingProgress ----------
  const progressRows = [];
  const progressKeys = new Set(); // unique_user_episode_progress
  while (progressRows.length < 19741) {
    const ep = pick(episodes);
    const reader = irange(43, USERS);
    const key = `${reader}:${ep.id}`;
    if (progressKeys.has(key)) continue;
    progressKeys.add(key);
    const at = new Date(Date.now() - irange(0, 200) * 86400e3);
    progressRows.push([reader, ep.novelId, ep.id, irange(0, 100), irange(0, 50000), at, at, ep.ord, "ตอนที่ " + ep.ord, null]);
  }
  await insertBatches("readingProgress", ["userId", "novelId", "episodeId", "progressPercent", "scrollPosition", "lastReadAt", "updatedAt", "currentChapterNumber", "currentChapterTitle", "anchorKey"], progressRows);

  // ---------- packageChapterMappings (split packages -> chapters) ----------
  const mappingRows = [];
  const MAPPINGS = 42038;
  const byNovel = new Map();
  for (const e of episodes) {
    if (!byNovel.has(e.novelId)) byNovel.set(e.novelId, []);
    byNovel.get(e.novelId).push(e);
  }
  outer: for (const e of episodes) {
    if (e.kind !== "package") continue;
    const siblings = byNovel.get(e.novelId);
    const chapters = siblings.filter((s) => s.kind === "chapter" && s.ord > e.ord);
    const n = irange(1, 12);
    for (let k = 0; k < n && k < chapters.length; k += 1) {
      mappingRows.push([e.novelId, e.id, chapters[k].id, k + 1, "episode_number_range", new Date(Date.now() - irange(1, 300) * 86400e3)]);
      if (mappingRows.length >= MAPPINGS) break outer;
    }
  }
  await insertBatches("packageChapterMappings", ["novelId", "packageEpisodeId", "chapterEpisodeId", "sortOrder", "derivation", "createdAt"], mappingRows);

  // ---------- carts ----------
  // carts.userId is UNIQUE (unique_user_cart), so one cart per reader.
  const cartRows = [];
  const cartItemRows = [];
  for (let c = 1; c <= USERS - 42; c += 1) {
    cartRows.push([c + 42, new Date(Date.now() - irange(0, 200) * 86400e3), new Date(Date.now() - irange(0, 30) * 86400e3)]);
    if (c <= 582) {
      const ep = pick(publishedPaid);
      cartItemRows.push([c, ep.id, ep.novelId, "25.00", new Date(Date.now() - irange(0, 30) * 86400e3)]);
    }
  }
  await insertBatches("carts", ["userId", "createdAt", "updatedAt"], cartRows);
  await insertBatches("cartItems", ["cartId", "episodeId", "novelId", "price", "createdAt"], cartItemRows);
  log("small tables done");
}

// ---------- summary ----------
const [[ep]] = await conn.query(
  "SELECT COUNT(*) AS n, SUM(OCTET_LENGTH(content)) AS bytes, MAX(OCTET_LENGTH(content)) AS maxBytes, SUM(saleMode='package') AS packages, SUM(isPublished=1) AS published FROM episodes"
);
const topNovels = (await conn.query(
  "SELECT novelId, COUNT(*) AS episodes, ROUND(SUM(OCTET_LENGTH(content))/1e6,1) AS mb FROM episodes GROUP BY novelId ORDER BY mb DESC LIMIT 5"
))[0];
const summary = {
  seed: SEED,
  ms: Date.now() - t0,
  episodes: { rows: Number(ep.n), contentBytes: Number(ep.bytes), maxRowBytes: Number(ep.maxBytes), packages: Number(ep.packages), published: Number(ep.published) },
  topNovels,
};
console.log(JSON.stringify(summary, null, 2));
await conn.end();

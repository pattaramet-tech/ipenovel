#!/usr/bin/env node
// IPE-APP-HEAP-01 - adversarial edge-case novel for the before/after
// differential test of novels.episodes / reader.myLibrary.
//
// Synthetic only (same loopback + ipenovel_test guard as the generator).
// Idempotent: replaces the novel with slug EDGE_NOVEL_SLUG. Every case is a
// place where the two things novels.episodes derives from `content` could
// drift between implementations: hasContent must equal
// String(content).trim().length > 0 (so every ECMAScript trim whitespace
// appears alone and in combination), and a package's TOC must equal
// projectPackageToc(content) (all four heading patterns, CRLF, BOM, leading
// spaces, zero spaces, near-misses).
//
// Usage: node scripts/heap-oom/edge-case-fixture.mjs --url <mysql://...> --confirm SYNTHETIC_ONLY
import mysql from "mysql2/promise";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const url = arg("url", "");
if (arg("confirm", "") !== "SYNTHETIC_ONLY") {
  console.error("[edge-case] REFUSED: --confirm SYNTHETIC_ONLY is required");
  process.exit(2);
}
const parsed = new URL(url);
if (!["127.0.0.1", "localhost"].includes(parsed.hostname) || parsed.pathname !== "/ipenovel_test") {
  console.error('[edge-case] REFUSED: loopback host and database "ipenovel_test" only');
  process.exit(2);
}

export const EDGE_NOVEL_SLUG = "synthetic-edge-case-novel";
export const EDGE_READER_USER_ID = 50; // owns several edge rows (order + wallet)
export const EDGE_SECOND_READER_USER_ID = 51; // owns nothing
const WS = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2005, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff];
const cp = (n) => String.fromCodePoint(n);
const THAI = (n) => Array.from({ length: n }, (_, i) => cp(0x0e01 + ((i * 7) % 46))).join("");

const headingsBody = [
  "\uFEFFบทที่ 1 บทนำที่มี BOM นำหน้า",
  "prose line that is not a heading",
  "  บทที่ 2  หัวที่มีช่องว่างนำหน้า  ",
  "บทที่3 ไม่มีเว้นวรรค",
  "บทที่   4  หลายช่องว่าง",
  "ตอนที่ 5.5 ตอนทศนิยม",
  "Chapter 6 - The Gate",
  "chapter7lower",
  "# 8 hash heading",
  "#9 ไม่มีเว้นวรรคหลัง hash",
  "XXบทที่ 10 ไม่อยู่ต้นบรรทัด",
  "บทที่ 11.25 ทศนิยมสองหลัก",
  "ตอนที่  12  ตอนที่มีหลายช่องว่าง",
  "CHAPTER 13 uppercase",
  "บทที่ 1e5 ไม่ใช่ทศนิยมรูปแบบ \\d+(\\.\\d+)? หลังเลขแรกยัง match 1",
];
const headings = ["บทที่ 101 แรก", "บทที่ 102 สอง", "บทที่ 103 สาม", "บทที่ 104 สี่"];

/** CRLF-separated package: every heading line ends with \r, which trim() strips from the title. */
const crlfPackage = headingsBody.join("\r\n") + "\r\n" + THAI(400) + "\r\n";

/** LF package with very large prose between headings (3 MB) and a BOM line. */
let big = "\uFEFF";
for (let i = 0; i < headings.length; i += 1) {
  big += headings[i] + " " + THAI(20) + "\n" + THAI(330000) + "\n\n";
}

const rows = [
  // [episodeNumber, title, saleMode, isPublished, isFree, price, content, fileUrl, sortOrder, wordCount]
  ["001", "NULL content published free", "chapter", 1, 1, "0.00", null, null, 1, null],
  ["002", "empty string", "chapter", 1, 0, "25.00", "", null, 2, 0],
  ["003", "newline only", "chapter", 1, 0, "25.00", "\n", null, 3, 1],
  ["004", "tab space crlf only", "chapter", 1, 0, "25.00", "\t \r\n", null, 4, 4],
  ["005", "non-ASCII JS whitespace only", "chapter", 1, 0, "25.00", "\u00A0\u3000\u2028", null, 5, 3],
  ["006", "every trim whitespace joined", "chapter", 1, 0, "25.00", WS.map(cp).join("") + WS.map(cp).join(""), null, 6, 40],
  ["007", "zero-width space only is content", "chapter", 1, 0, "25.00", "\u200B", null, 7, 1],
  ["008", "NEL only is content", "chapter", 1, 0, "25.00", "\u0085", null, 8, 1],
  ["009", "surrounded real text", "chapter", 1, 0, "25.00", " \n\t" + THAI(300) + "\r\n ", null, 9, 300],
  ["010", "NULL content unpublished", "chapter", 0, 0, "25.00", null, null, 10, null],
  ["011", "text content unpublished", "chapter", 0, 1, "0.00", THAI(500), null, 11, 500],
  ["100 - 110", "CRLF package with every heading pattern", "package", 1, 0, "99.00", crlfPackage, null, 100, 4200],
  ["200 - 250", "unpublished package with headings", "package", 0, 0, "150.00", "บทที่ 1 ซ่อน\n" + THAI(100), null, 200, 100],
  ["300 - 320", "package with NULL content", "package", 1, 0, "60.00", null, null, 300, null],
  ["310 - 330", "package with whitespace-only content", "package", 1, 0, "60.00", " \n\t", null, 310, 0],
  ["400 - 499", "big LF package 3MB", "package", 1, 0, "199.00", big, null, 400, 330000],
  ["500 - 520", "package with legacy file", "package", 1, 0, "45.00", "บทที่ 7 ในแพ็กที่มีไฟล์\n" + THAI(80), "https://example.invalid/files/edge/500.pdf", 500, 80],
  ["501 - 520", "package with blank fileUrl", "package", 1, 0, "45.00", "ตอนที่ 8 ในแพ็กที่ไฟล์ว่าง\n" + THAI(80), "   ", 501, 80],
  ["012 - 020", "chapter explicit over range number", "chapter", 1, 0, "30.00", THAI(200), null, 12, 200],
  ["013", "chapter with legacy file", "chapter", 1, 0, "30.00", THAI(200), "https://example.invalid/files/edge/013.pdf", 13, 200],
  ["014", "free published chapter with text", "chapter", 1, 1, "0.00", THAI(150), null, 14, 150],
  ["015", "paid chapter purchased by order", "chapter", 1, 0, "35.00", THAI(150), null, 15, 150],
  ["016", "paid chapter purchased by wallet", "chapter", 1, 0, "20.00", THAI(150), null, 16, 150],
  ["017", "paid chapter nobody bought", "chapter", 1, 0, "20.00", THAI(150), null, 17, 150],
];

const conn = await mysql.createConnection({ uri: url });
const [[dbRow]] = await conn.query("SELECT DATABASE() AS db");
if (dbRow.db !== "ipenovel_test") {
  console.error("[edge-case] REFUSED: live database is not ipenovel_test");
  process.exit(2);
}
try {
  await conn.beginTransaction();
  const [[existing]] = await conn.query("SELECT id FROM novels WHERE slug = ? LIMIT 1", [EDGE_NOVEL_SLUG]);
  if (existing) {
    await conn.query("DELETE FROM readingProgress WHERE novelId = ?", [existing.id]);
    await conn.query("DELETE FROM purchases WHERE novelId = ?", [existing.id]);
    await conn.query("DELETE FROM episodePurchases WHERE novelId = ?", [existing.id]);
    await conn.query("DELETE FROM packageChapterMappings WHERE novelId = ?", [existing.id]);
    await conn.query("DELETE FROM episodes WHERE novelId = ?", [existing.id]);
    await conn.query("DELETE FROM novels WHERE id = ?", [existing.id]);
  }
  const now = new Date();
  const [novelResult] = await conn.query(
    "INSERT INTO novels (title, slug, description, author, status, createdAt, updatedAt, publicationStatus, storyStatus, authorUserId) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ["นิยายกรณีขอบเขต", EDGE_NOVEL_SLUG, "edge cases", "นักเขียนจำลอง 3", "ongoing", now, now, "published", "ongoing", 3]
  );
  const novelId = novelResult.insertId;
  const ids = {};
  for (const [number, title, saleMode, isPublished, isFree, price, content, fileUrl, sortOrder, wordCount] of rows) {
    const [r] = await conn.query(
      "INSERT INTO episodes (novelId, episodeNumber, title, isFree, price, fileUrl, content, contentFormat, saleMode, isPublished, publishedAt, wordCount, sortOrder, createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [novelId, number, title, isFree, price, fileUrl, content, "plain_text", saleMode, isPublished, isPublished ? now : null, wordCount, sortOrder, now]
    );
    ids[number] = r.insertId;
  }
  // Entitlements for the edge reader: one order-based, one wallet-based.
  const [order] = await conn.query(
    "INSERT INTO orders (orderNumber, userId, subtotal, discountAmount, pointsDiscountAmount, totalAmount, status, paymentStatus, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?)",
    [`SYN-EDGE-${novelId}`, EDGE_READER_USER_ID, "35.00", "0.00", "0.00", "35.00", "approved", "approved", now, now]
  );
  await conn.query("INSERT INTO orderItems (orderId, novelId, episodeId, unitPrice, discountAmount, finalPrice, createdAt) VALUES (?,?,?,?,?,?,?)", [order.insertId, novelId, ids["015"], "35.00", "0.00", "35.00", now]);
  await conn.query("INSERT INTO purchases (userId, novelId, episodeId, orderId, grantedAt, createdAt) VALUES (?,?,?,?,?,?)", [EDGE_READER_USER_ID, novelId, ids["015"], order.insertId, now, now]);
  await conn.query("INSERT INTO episodePurchases (userId, novelId, episodeId, pricePaid, purchasedAt, createdAt) VALUES (?,?,?,?,?,?)", [EDGE_READER_USER_ID, novelId, ids["016"], "20.00", now, now]);
  await conn.query("INSERT INTO readingProgress (userId, novelId, episodeId, progressPercent, scrollPosition, lastReadAt, updatedAt, currentChapterNumber, currentChapterTitle) VALUES (?,?,?,?,?,?,?,?,?)", [EDGE_READER_USER_ID, novelId, ids["014"], 37, 1234, now, now, "014", "free published chapter with text"]);
  await conn.commit();
  console.log(JSON.stringify({ novelId, slug: EDGE_NOVEL_SLUG, episodes: rows.length, episodeIds: ids, readerUserId: EDGE_READER_USER_ID, secondReaderUserId: EDGE_SECOND_READER_USER_ID }));
} catch (error) {
  await conn.rollback();
  console.error(`[edge-case] FAILED: ${error?.code ?? ""} ${String(error?.sqlMessage ?? error?.message ?? error).slice(0, 300)}`);
  process.exit(1);
} finally {
  await conn.end();
}

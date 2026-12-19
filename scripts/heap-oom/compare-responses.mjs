#!/usr/bin/env node
// IPE-APP-HEAP-01 evidence tool: compare the saved BEFORE and AFTER responses
// of every profiled procedure.
//
//   node scripts/heap-oom/compare-responses.mjs [--evidence-dir <dir>]
//
// Classes of expectation:
//   identical   the response must be byte-for-byte what the base commit
//               returned (storefront TOC, my library, cart, own orders)
//   no-content  the only permitted difference is that embedded order-item
//               episode rows no longer carry `content`; after deleting that
//               one key from the BEFORE document the two must be identical
//               (admin payment review lists, admin order detail)
//
// --mode identical (IPE-APP-HEAP-01-R1) drops the no-content class: every
// file must be byte-for-byte equal. For comparing two runs of the same code
// under different runtimes, e.g. --before after --after node22.
// Exit 1 on any mismatch.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const evidenceDir = resolve(arg("evidence-dir", "C:/ai-workspace/ipe-heap-01-evidence"));
const beforeRoot = join(evidenceDir, "profiles", arg("before", "before"), "resp");
const afterRoot = join(evidenceDir, "profiles", arg("after", "after"), "resp");
const IDENTICAL_ONLY = arg("mode", "differential") === "identical";
const NO_CONTENT = (file) => !IDENTICAL_ONLY && (file.startsWith("admin/payments/") || file.startsWith("admin/orders/"));

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** before/after only differ by `content` on embedded order-item episode rows */
function stripEmbeddedContent(document) {
  let stripped = 0;
  const root = document.json ?? document;
  const lists = Array.isArray(root) ? root : [root];
  for (const entry of lists) {
    for (const item of entry?.items ?? []) {
      for (const candidate of [item?.episode, item?.episode?.json]) {
        if (candidate && typeof candidate === "object" && "content" in candidate) {
          delete candidate.content;
          stripped += 1;
        }
      }
    }
  }
  return stripped;
}

/** first path where two JSON values differ, or null */
function firstDiff(a, b, path = "$") {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null) return `${path}: ${JSON.stringify(a)?.slice(0, 80)} !== ${JSON.stringify(b)?.slice(0, 80)}`;
  if (Array.isArray(a)) {
    if (!Array.isArray(b)) return `${path}: array vs non-array`;
    if (a.length !== b.length) return `${path}: length ${a.length} !== ${b.length}`;
    for (let i = 0; i < a.length; i += 1) {
      const diff = firstDiff(a[i], b[i], `${path}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (typeof a === "object") {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.join("\u0001") !== bKeys.join("\u0001")) {
      const onlyA = aKeys.filter((k) => !bKeys.includes(k));
      const onlyB = bKeys.filter((k) => !aKeys.includes(k));
      return `${path}: keys differ (before-only ${JSON.stringify(onlyA.slice(0, 5))}, after-only ${JSON.stringify(onlyB.slice(0, 5))}, same order otherwise: ${
        aKeys.filter((k) => bKeys.includes(k)).join("\u0001") === bKeys.filter((k) => aKeys.includes(k)).join("\u0001")
      })`;
    }
    for (const key of aKeys) {
      const diff = firstDiff(a[key], b[key], `${path}.${key}`);
      if (diff) return diff;
    }
    return null;
  }
  return `${path}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`;
}

const beforeFiles = walk(beforeRoot).map((p) => relative(beforeRoot, p).replace(/\\/g, "/")).sort();
const rows = [];
let mismatches = 0;
let missing = 0;
for (const file of beforeFiles) {
  let afterText;
  try {
    afterText = readFileSync(join(afterRoot, file), "utf8");
  } catch {
    rows.push({ file, expectation: "identical", status: "MISSING_AFTER" });
    missing += 1;
    continue;
  }
  const beforeText = readFileSync(join(beforeRoot, file), "utf8");
  if (!NO_CONTENT(file)) {
    const identical = beforeText === afterText;
    if (!identical) mismatches += 1;
    rows.push({
      file,
      expectation: "identical",
      status: identical ? "PASS" : "FAIL",
      beforeBytes: Buffer.byteLength(beforeText),
      afterBytes: Buffer.byteLength(afterText),
      beforeSha256: sha256(beforeText),
      afterSha256: sha256(afterText),
      firstDiff: identical ? null : firstDiff(JSON.parse(beforeText), JSON.parse(afterText)),
    });
    continue;
  }
  const before = JSON.parse(beforeText);
  const after = JSON.parse(afterText);
  const stripped = stripEmbeddedContent(before);
  const diff = stripped === 0 ? "before document carried no embedded content" : firstDiff(before, after);
  const pass = stripped > 0 && diff === null;
  if (!pass) mismatches += 1;
  rows.push({
    file,
    expectation: "no-content",
    status: pass ? "PASS" : "FAIL",
    beforeBytes: Buffer.byteLength(beforeText),
    afterBytes: Buffer.byteLength(afterText),
    embeddedContentKeysRemoved: stripped,
    firstDiff: diff,
  });
}

const afterOnly = walk(afterRoot)
  .map((p) => relative(afterRoot, p).replace(/\\/g, "/"))
  .filter((file) => !beforeFiles.includes(file))
  .sort();
for (const file of afterOnly) {
  const text = readFileSync(join(afterRoot, file), "utf8");
  rows.push({ file, expectation: "after-only", status: "INFO", afterBytes: Buffer.byteLength(text), afterSha256: sha256(text) });
}

const summary = {
  compared: beforeFiles.length,
  missingAfter: missing,
  mismatches,
  pass: rows.filter((r) => r.status === "PASS").length,
  afterOnly: afterOnly.length,
};
for (const row of rows) {
  if (row.status === "PASS" || row.status === "INFO") {
    console.log(`${row.status}\t${row.file}\t${row.beforeBytes ?? "-"} -> ${row.afterBytes ?? "-"} bytes${row.embeddedContentKeysRemoved ? `\tcontent keys removed: ${row.embeddedContentKeysRemoved}` : ""}`);
  } else {
    console.log(`${row.status}\t${row.file}\t${row.firstDiff ?? ""}`);
  }
}
console.log(JSON.stringify(summary));
process.exit(mismatches + missing > 0 ? 1 : 0);

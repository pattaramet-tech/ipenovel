#!/usr/bin/env node
// IPE-APP-HEAP-01 evidence tool: run the episode-content guard over a source
// tree and print every violation. Exit 1 when there is any.
//
// Used two ways:
//   1. on this branch - must print nothing and exit 0 (the unit test
//      server/episodeContentLoading.static.test.ts asserts the same thing);
//   2. NEGATIVE CONTROL on the base commit - must flag the sites that caused
//      the incident, proving the guard detects the defect class:
//        git archive 8ae8a49 server | tar -x -C /tmp/base-commit
//        node scripts/heap-oom/episode-content-guard.mjs /tmp/base-commit
//
// Usage: node scripts/heap-oom/episode-content-guard.mjs [root]   (default: repo root)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";import { scanEpisodeContentLoading } from "../lib/episodeContentGuard.mjs";

const root = resolve(process.argv[2] ?? fileURLToPath(new URL("../..", import.meta.url)));
const SKIP = /(^|[/\\])(node_modules|dist|build|\.git)([/\\]|$)/;

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (SKIP.test(p)) continue;
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|mts|mjs|js|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

const serverRoot = join(root, "server");
const sources = walk(serverRoot, [])
  .sort()
  .map((p) => ({ file: p.replace(root, "").replace(/\\/g, "/").replace(/^\//, ""), text: readFileSync(p, "utf8") }));
const result = scanEpisodeContentLoading(sources);
for (const v of result.violations) console.log(`${v.rule}\t${v.file}:${v.line}\t${v.detail}`);
console.log(`scanned=${result.scanned} starSelectSites=${result.sites.starSelect} rawContentSites=${result.sites.rawContent} novelWideLoaderRefs=${result.sites.novelWideLoader} violations=${result.violations.length}`);
process.exit(result.violations.length > 0 ? 1 : 0);

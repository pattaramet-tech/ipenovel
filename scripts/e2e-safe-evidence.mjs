/**
 * IPE-140-R02 - collects Playwright failure evidence that is safe to upload
 * from a gate run (see scripts/lib/safeEvidence.mjs for the policy).
 *
 *   node scripts/e2e-safe-evidence.mjs --from test-results/playwright --to staging-evidence
 *
 * Prints one summary line; the copied files are listed in <to>/INDEX.txt.
 * Exit code 0 when the collection ran (also when there was nothing to
 * collect), 1 on a misuse such as an output directory that is not disposable.
 */
import process from "node:process";
import { collectSafeEvidence } from "./lib/safeEvidence.mjs";

function parseArgs(argv) {
  // "--name=value" and "--name value" are both accepted (Git Bash rewrites
  // the former into two argv entries for paths).
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const separator = argv[index].indexOf("=");
    const name = separator === -1 ? argv[index] : argv[index].slice(0, separator);
    if (name !== "--from" && name !== "--to") {
      return { error: `Unknown argument: ${argv[index]}` };
    }
    const value = separator === -1 ? argv[index + 1] : argv[index].slice(separator + 1);
    if (value === undefined || value.trim() === "" || value.startsWith("--")) {
      return { error: `${name} needs a value` };
    }
    values[name] = value.trim();
    if (separator === -1) index += 1;
  }
  if (!values["--from"] || !values["--to"]) {
    return { error: "Usage: --from <playwright output dir> --to <evidence output folder>" };
  }
  return { values };
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(`[safe-evidence] ${parsed.error}`);
    return 2;
  }
  const result = collectSafeEvidence({
    from: parsed.values["--from"],
    to: parsed.values["--to"],
  });
  console.log(
    `[safe-evidence] copied=${result.copied.length} skipped=${result.skipped.length} removed=${result.removed.length} -> ${result.writtenTo}`
  );
  return 0;
}

try {
  process.exit(main());
} catch (error) {
  console.error(`[safe-evidence] FAIL: ${error?.message || String(error)}`);
  process.exit(1);
}

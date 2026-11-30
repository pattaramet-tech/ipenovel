/**
 * IPE-140-R02 — copies Playwright failure evidence that is safe to upload.
 *
 * A Playwright trace of a context that carries a session cookie records the
 * network exchange and the browser context, i.e. it is a credential
 * artifact; a video shows the signed-in account. This collector never
 * touches either. From Playwright's output directory it copies only:
 *
 *   error-context.md      Playwright's own ARIA snapshot of the failed page
 *   *.png, *.jpg, *.jpeg  failure screenshots
 *
 * and only after every text file has been scanned for a session cookie or a
 * JWT (a match removes the file and is recorded in REMOVED.txt). Everything
 * else - trace.zip, *.webm, *.har, attachments a test may have added - is
 * left behind. The staging workflow uploads ONLY the collector's output
 * directory, so an artifact cannot contain anything this module did not put
 * there.
 *
 * The output directory is rebuilt from scratch on every run.
 */
import fs from "node:fs";
import path from "node:path";

/** The application's session cookie (COOKIE_NAME in shared/const.ts). */
export const SESSION_COOKIE_NAME = "app_session_id";

const ALLOWED_TEXT = /^error-context\.md$/;
const ALLOWED_IMAGE = /\.(png|jpe?g)$/i;

/** What must never appear in evidence: a JWT, or the session cookie with any value. */
export const SECRET_PATTERNS = Object.freeze([
  Object.freeze({ name: "jwt", regex: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ }),
  Object.freeze({ name: "session-cookie", regex: new RegExp(`\\b${SESSION_COOKIE_NAME}=[^\\s;"'<>{]{16,}`) }),
  Object.freeze({ name: "set-cookie-header", regex: /\bSet-Cookie\s*:/i }),
]);

/** Returns the names of the secret patterns found in `text` ([] when clean). */
export function findSecrets(text) {
  return SECRET_PATTERNS.filter(pattern => pattern.regex.test(text)).map(pattern => pattern.name);
}

/** True for a file name the collector may copy at all. */
export function isEvidenceFile(fileName) {
  return ALLOWED_TEXT.test(fileName) || ALLOWED_IMAGE.test(fileName);
}

/** First line of the INDEX.txt every collector run writes into its output directory. */
export const EVIDENCE_MARKER = "Safe Playwright evidence collected by scripts/e2e-safe-evidence.mjs.";

/**
 * The output directory must be a dedicated, disposable folder directly inside
 * the working tree, and - if it already exists - it must be a previous
 * collector output, so a wrong argument can never wipe a real directory.
 */
export function assertDisposableOutputDir(to, cwd) {
  const relative = path.relative(cwd, to);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).length !== 1
  ) {
    throw new Error(
      `Refusing output directory ${to}: it must be a single folder name directly inside ${cwd}.`
    );
  }
  if (fs.existsSync(path.join(to, ".git"))) {
    throw new Error(`Refusing output directory ${to}: it holds a git repository.`);
  }
  if (fs.existsSync(to)) {
    const entries = fs.readdirSync(to);
    const index = path.join(to, "INDEX.txt");
    const isPreviousOutput =
      fs.existsSync(index) && fs.readFileSync(index, "utf8").startsWith(EVIDENCE_MARKER);
    if (entries.length > 0 && !isPreviousOutput) {
      throw new Error(
        `Refusing to overwrite ${to}: it is not empty and not a previous evidence output.`
      );
    }
  }
}

function walk(directory, visit) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(fullPath, visit);
    else if (entry.isFile()) visit(fullPath);
  }
}

/**
 * @returns {{ copied: string[], skipped: string[], removed: Array<{ file: string, reasons: string[] }>, writtenTo: string, skippedNote?: string }}
 */
export function collectSafeEvidence({ from, to, cwd = process.cwd() }) {
  const source = path.resolve(cwd, from);
  const output = path.resolve(cwd, to);
  assertDisposableOutputDir(output, cwd);
  const result = { copied: [], skipped: [], removed: [], writtenTo: output };

  fs.rmSync(output, { recursive: true, force: true });
  // Reported paths always use "/", whatever the runner's separator is.
  const portable = file => file.split(path.sep).join("/");
  if (!fs.existsSync(source)) {
    result.skippedNote = `nothing to collect: ${from} does not exist`;
  } else {
    walk(source, filePath => {
      const relative = portable(path.relative(source, filePath));
      if (!isEvidenceFile(path.basename(filePath))) {
        result.skipped.push(relative);
        return;
      }
      const destination = path.join(output, relative);
      if (ALLOWED_TEXT.test(path.basename(filePath))) {
        const text = fs.readFileSync(filePath, "utf8");
        const reasons = findSecrets(text);
        if (reasons.length > 0) {
          result.removed.push({ file: relative, reasons });
          return;
        }
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, text);
      } else {
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(filePath, destination);
      }
      result.copied.push(relative);
    });
  }

  result.copied.sort();
  result.skipped.sort();
  fs.mkdirSync(output, { recursive: true });
  const lines = [
    EVIDENCE_MARKER,
    "Only failure screenshots and error-context.md (ARIA snapshots) are included;",
    "no traces, no videos, and every text file was scanned for session secrets.",
    ...(result.skippedNote ? [result.skippedNote] : []),
    `copied=${result.copied.length} skipped=${result.skipped.length} removed=${result.removed.length}`,
    "",
    ...result.copied.map(file => `- ${file}`),
  ];
  fs.writeFileSync(path.join(output, "INDEX.txt"), `${lines.join("\n")}\n`);
  if (result.removed.length > 0) {
    const removedLines = [
      "Files that were NOT copied because they matched a secret pattern:",
      ...result.removed.map(entry => `- ${entry.file} (${entry.reasons.join(", ")})`),
    ];
    fs.writeFileSync(path.join(output, "REMOVED.txt"), `${removedLines.join("\n")}\n`);
  }
  return result;
}

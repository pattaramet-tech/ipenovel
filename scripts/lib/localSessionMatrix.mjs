/**
 * IPE-140-R02 - pure helpers of the CI session matrix
 * (scripts/e2e-local-session-matrix.mjs).
 */
import fs from "node:fs";
import path from "node:path";

const DISPOSABLE_HOSTS = new Set(["127.0.0.1", "localhost"]);
export const DISPOSABLE_DATABASE = "ipenovel_test";

const RECORDING_SUFFIXES = [".zip", ".webm", ".har"];

/**
 * Parses a database URL the matrix may use and refuses anything that is not
 * the disposable `ipenovel_test` on loopback. Never echoes credentials: the
 * error names host and database only.
 */
export function parseDisposableDatabaseUrl(raw, label) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`${label} is not set`);
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  const database = url.pathname.replace(/^\/+/, "");
  if (!DISPOSABLE_HOSTS.has(url.hostname) || database !== DISPOSABLE_DATABASE) {
    throw new Error(
      `${label} must point at ${[...DISPOSABLE_HOSTS].join(" or ")} and the database ` +
        `${DISPOSABLE_DATABASE} (got host=${url.hostname || "missing"} database=${database || "missing"})`
    );
  }
  return {
    host: url.hostname,
    port: url.port,
    database,
    password: decodeURIComponent(url.password),
  };
}

/** Every secret in `secrets` is replaced by `<redacted>` wherever it occurs in `text`. */
export function redact(text, secrets) {
  let output = String(text);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      output = output.split(secret).join("<redacted>");
    }
  }
  return output;
}

/** Trace archives, videos and HAR files anywhere under `directory` (relative paths, "/" separators). */
export function findRecordingArtifacts(directory) {
  const found = [];
  const walk = current => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (
        entry.isFile() &&
        RECORDING_SUFFIXES.some(suffix => entry.name.toLowerCase().endsWith(suffix))
      ) {
        found.push(path.relative(directory, fullPath).split(path.sep).join("/"));
      }
    }
  };
  walk(directory);
  return found.sort();
}

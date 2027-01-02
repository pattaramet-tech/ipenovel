import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";

// A separate, read-only mount from the transition controller. The application
// must never create this proof or accept a value from an HTTP request.
const approval = "/run/ipenovel-sports/scheduler.sha256";

export function storageIdentity(path: string, database: string, boot: string) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isFile() ||
    stat.nlink !== BigInt(1) ||
    stat.ino === BigInt(0) ||
    !/^[0-9a-f]{64}$/.test(database) ||
    !/^[0-9a-f-]{36}$/.test(boot)
  )
    throw Error("Invalid simulation storage");
  return createHash("sha256")
    .update([boot, database, basename(path), stat.dev, stat.ino].join(":"))
    .digest("hex");
}

// Bind the opened SQLite file to the controller's independent view of the
// canonical volume on the same Linux host. A copy has a different inode.
export function storageWitness(
  db: DatabaseSync,
  database: string,
  proof = approval,
  boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
) {
  const row = db
    .prepare("PRAGMA database_list")
    .all()
    .find(r => r.name === "main");
  if (!row?.file) throw Error("Missing simulation store");
  const file = String(row.file);
  const atOpen = storageIdentity(file, database, boot);
  return () => {
    try {
      const stat = lstatSync(proof);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 64) return false;
      return (
        storageIdentity(file, database, boot) === atOpen &&
        readFileSync(proof, "utf8") === atOpen
      );
    } catch {
      return false;
    }
  };
}

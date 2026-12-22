import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * IPE-PACK-MERGE-01-R1 - the lock protocol of a merge against the purchase
 * paths, pinned where it cannot be observed through a scripted handle.
 *
 * A merge locks: actor, novel, episode rows, MERGE RECORD, then the
 * entitlement rows. Every purchase path must read the merge record under
 * lock BEFORE its purchase check, or a merge committing mid-checkout can
 * charge a reader for a package they can already read, or sell the archived
 * one. A scripted handle shows the order for the cart and the wallet chapter
 * guard (packageMergeCheckout / packageMergeReaderAccess); the upgrade guard
 * needs `tx.execute`, which no scripted handle offers, so the order is pinned
 * in the source instead - the same way this repository pins its other write
 * protocols (episodeFirstPublishedAt, accountMergeGuardCoverage).
 */

const serverRoot = path.resolve(import.meta.dirname, "..");
const read = (relative: string) => fs.readFileSync(path.join(serverRoot, relative), "utf8");

/** The body of one function, from its declaration up to the next top-level declaration. */
function functionBody(source: string, name: string): string {
  const start = source.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m"));
  expect(start, name).toBeGreaterThan(-1);
  const rest = source.slice(start + 1);
  const next = rest.search(/^(?:export )?(?:async )?function \w+\(|^export (?:const|interface|class|async function) /m);
  return next === -1 ? source.slice(start) : source.slice(start, start + 1 + next);
}

/** index of `needle` in `body`, required to be present. */
const at = (body: string, needle: string) => {
  const index = body.indexOf(needle);
  expect(index, `missing: ${needle}`).toBeGreaterThan(-1);
  return index;
};

describe("every purchase path locks the merge record before its purchase check", () => {
  it("cart / slip / wallet-cart checkout (quoteCartPricing): merge record, then publication, then purchase lookups", () => {
    const body = functionBody(read("services/orderService.ts"), "quoteCartPricing");
    const mergeRecord = at(body, "listActiveMergeParticipation(episodeIds, tx, { lock: Boolean(tx) })");
    const archivedRefusal = at(body, 'throw new Error("Some items in your cart are no longer available. Please refresh your cart.")');
    const publication = at(body, "db.getEpisodePublicationStates(episodeIds, tx)");
    const purchase = at(body, "db.getPurchaseByUserAndEpisode(userIdNumParsed, item.episodeId, tx)");
    expect(mergeRecord).toBeLessThan(archivedRefusal);
    expect(archivedRefusal).toBeLessThan(publication);
    expect(publication).toBeLessThan(purchase);
    // The lock is taken exactly when the caller is deciding a write.
    expect(body).toContain("{ lock: Boolean(tx) }");
  });

  it("wallet chapter purchase and chapter coverage (entitledEpisodeIds): derived right, then the entitlement rows", () => {
    const body = functionBody(read("services/packageOwnershipService.ts"), "entitledEpisodeIds");
    const derived = at(body, "await derivedOwnedEpisodeIds(userId, candidateIds,");
    expect(derived).toBeLessThan(at(body, ".from(episodePurchases)"));
    expect(derived).toBeLessThan(at(body, ".from(purchases)"));
    expect(derived).toBeLessThan(at(body, ".from(adminGiftEntitlements)"));
    expect(derived).toBeLessThan(at(body, ".from(orderItems)"));
    // The derived right follows the caller's lock decision.
    expect(body).toContain("lock: options.lock");
  });

  it("package upgrade quote and execute (hasEntitlementRow): derived right, then the three locking reads", () => {
    const body = functionBody(read("services/packageUpgradeService.ts"), "hasEntitlementRow");
    const derived = at(body, 'if (await hasDerivedPackageAccess(userId, episodeId, { tx, lock: true })) return true;');
    expect(derived).toBeLessThan(at(body, ".from(episodePurchases)"));
    expect(derived).toBeLessThan(at(body, ".from(purchases)"));
    expect(derived).toBeLessThan(at(body, ".from(adminGiftEntitlements)"));
  });

  it("the upgrade transaction locks the package row before either purchase check", () => {
    const quote = functionBody(read("services/packageUpgradeService.ts"), "quotePackageUpgrade");
    expect(at(quote, "getPackageEpisode(tx, packageEpisodeId, { forUpdate: true })")).toBeLessThan(at(quote, "hasEntitlementRow(tx, userId, packageEpisodeId)"));
    const execute = functionBody(read("services/packageUpgradeService.ts"), "executePackageUpgrade");
    expect(at(execute, "getPackageEpisode(tx, upgrade.packageEpisodeId, { forUpdate: true })")).toBeLessThan(at(execute, "hasEntitlementRow(tx, userId, upgrade.packageEpisodeId)"));
  });

  it("a catalog write (db.updateEpisode / db.deleteEpisode) locks the episode row before the merge record", () => {
    const db = read("db.ts");
    for (const name of ["updateEpisode", "deleteEpisode"]) {
      const body = functionBody(db, name);
      const rowLock = at(body, ".from(episodes)");
      const guard = at(body, "assertEpisodeChangeAllowed(");
      expect(rowLock, name).toBeLessThan(guard);
      expect(body.slice(rowLock, guard), name).toContain('.for("update")');
    }
  });
});

import { and, eq, inArray, or } from "drizzle-orm";
import * as db from "../db";
import {
  adminGiftEntitlements,
  cartItems,
  episodePurchases,
  episodes,
  orderItems,
  orders,
  packageChapterMappings,
  packageMergeRecords,
  packageMergeTransferGrants,
  packageRepackAuditLogs,
  packageRepackPacks,
  packageRepackRecords,
  packageRepackTransferGrants,
  packageUpgrades,
  purchases,
  users,
  workspaceEditorialEpisodeStages,
  workspacePublishItems,
} from "../../drizzle/schema";
import { labelBounds, sha256Text } from "./packageMerge.domain";
import { isPackageMergeTableMissing, listActiveMergeParticipation } from "./packageMergeAccess";
import type { MultiNovelPackageImportRow } from "./packageZipImportService";
import {
  RepackError,
  evaluateRepack,
  readOldPack,
  type ChapterSpan,
  type PackText,
  type RepackFacts,
  type RepackNewPackInput,
  type RepackOldKind,
  type RepackOldPackInput,
  type RepackOwners,
  type RepackPlan,
} from "./packageRepack.domain";

/**
 * IPE-REPACK-01 - the database half of the admin-only package realignment.
 * The rules live in packageRepack.domain.ts; this module loads the facts they
 * decide on and writes what they allow. Nothing else.
 *
 * reviewRepack  - called from reviewPackages, on the preview (plain reads)
 *                 and again on the commit (locking reads, inside the novel's
 *                 transaction). It classifies every package of the novel
 *                 against the new layout, reads the TEXT of each package in
 *                 scope (one row at a time - a package text can be many MB),
 *                 and hands the facts to evaluateRepack. The same facts feed
 *                 repackVersionFacts, so the preview's version binds who
 *                 holds which package and what is still in flight on it.
 * applyRepack   - in the import's ONE transaction: take each old package off
 *                 sale, write the record, the registration of every package
 *                 the realignment touched, one transfer right per (reader,
 *                 new package), and the audit row. Nothing else is written:
 *                 no order, purchase, gift, wallet, sale, payout, ledger,
 *                 progress or notification row is touched, and no purchase
 *                 is ever rewritten.
 *
 * An old package is taken off sale by its PRICE becoming the catalog's own
 * buyer-only sentinel - the price every reader offer, the wishlist and the
 * package planner already read as "for previous buyers only". That is the
 * convention, not the guard: the registration written here is what refuses
 * the package to a new buyer at checkout (through listActiveMergeParticipation,
 * exactly like a merged package), what makes it unchangeable, and what
 * carries the transferred rights. Its original price is kept in
 * packageRepackPacks.
 *
 * Before migration 0088 every read of a packageRepack* table answers
 * "nothing": nothing can have been realigned on such a database. A commit
 * that has to WRITE one fails whole - the import's transaction rolls back.
 */

type Handle = any;

/** The price the catalog reads as "kept for previous buyers only" (readerService offers, wishlistPublication, multiPackageReview). */
export const BUYER_ONLY_PRICE = "9999.00";

const GRANT_INSERT_CHUNK = 500;
const REPACK_REASON = "จัดช่วงบทใหม่ (Repack) ผ่านการนำเข้า ZIP หลายนิยาย";

/** What the preview returns for each opted-in novel. */
export interface RepackSummary {
  oldCount: number;
  newCount: number;
  issues: string[];
  warnings: string[];
  affectedBuyers: number;
  transfers: number;
}

export function repackSummary(plan: RepackPlan): RepackSummary {
  return {
    oldCount: plan.oldCount,
    newCount: plan.newCount,
    issues: plan.issues,
    warnings: plan.warnings,
    affectedBuyers: plan.affectedBuyers,
    transfers: plan.transfers,
  };
}

function maybeLock<T>(query: T, lock: boolean): T {
  return lock ? ((query as any).for("update") as T) : query;
}

function affectedRowsOf(result: any): number | null {
  const value = result?.[0]?.affectedRows ?? result?.affectedRows;
  return typeof value === "number" ? value : null;
}

function isTrue(value: unknown): boolean {
  return value === true || value === 1;
}

function timeOf(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start <= b.end && b.start <= a.end;

const uniqueSorted = (ids: number[]) => Array.from(new Set(ids)).sort((a, b) => a - b);

// ---------------------------------------------------------------------------
// Who may do this
// ---------------------------------------------------------------------------

/** The session's role is never trusted on its own: the database's is read. */
export async function assertRepackActor(actorUserId: number | undefined | null): Promise<void> {
  if (actorUserId == null || !Number.isSafeInteger(actorUserId) || actorUserId <= 0) throw notAdmin();
  const database = await db.getDb();
  if (!database) throw notAdmin();
  const [actor] = await database.select({ role: users.role }).from(users).where(eq(users.id, actorUserId)).limit(1);
  if (!actor || actor.role !== "admin") throw notAdmin();
}

/** The commit's form: the actor's row is already locked by the import's transaction; its CURRENT role is what counts. */
export async function assertRepackActorLocked(tx: Handle, actorUserId: number): Promise<void> {
  const [actor] = await tx.select({ role: users.role }).from(users).where(eq(users.id, actorUserId)).limit(1).for("update");
  if (!actor || actor.role !== "admin") throw notAdmin();
}

function notAdmin(): RepackError {
  return new RepackError("NOT_ADMIN", "Repack ทำได้เฉพาะผู้ดูแลระบบ");
}

// ---------------------------------------------------------------------------
// The facts
// ---------------------------------------------------------------------------

/** A package of the novel as multiPackageReview.readPackages read it - metadata only, never text. */
export interface RepackPackRow {
  id: number;
  episodeNumber: string;
  price: string | number;
  isPublished: boolean;
  isFree: boolean;
  /** The catalog's own buyer-only price convention. */
  archived: boolean;
}

/** One decision of planPackages for a row of this novel. */
export interface RepackPlanItem {
  row: Pick<MultiNovelPackageImportRow, "row" | "episodeNumber" | "isFree" | "isPublished" | "price" | "content">;
  target?: RepackPackRow;
  error: string;
}

export interface RepackReviewInput {
  novelId: number;
  packs: RepackPackRow[];
  plan: RepackPlanItem[];
  /** Locking reads - the commit, inside the novel's transaction. */
  lock: boolean;
  /** Rows of the whole ZIP the parser could not read. */
  parseErrorCount: number;
  /** Rows of this novel dropped as a duplicate range before the review. */
  batchErrorCount: number;
}

export interface RepackReview {
  evaluation: RepackPlan;
  facts: RepackFacts;
}

interface RegisteredRow {
  episodeId: number;
  role: "retired" | "target";
  isFree: boolean;
  span: ChapterSpan;
}

/** What earlier realignments registered for this novel. Empty before migration 0088. */
async function registrationOf(handle: Handle, novelId: number, lock: boolean): Promise<RegisteredRow[]> {
  try {
    const rows: Array<{ episodeId: number; role: string; isFree: boolean | number; firstChapter: number; lastChapter: number }> = await maybeLock(
      handle
        .select({
          episodeId: packageRepackPacks.episodeId,
          role: packageRepackPacks.role,
          isFree: packageRepackPacks.isFree,
          firstChapter: packageRepackPacks.firstChapter,
          lastChapter: packageRepackPacks.lastChapter,
        })
        .from(packageRepackPacks)
        .where(eq(packageRepackPacks.novelId, novelId)),
      lock
    );
    return rows.map((row) => ({
      episodeId: row.episodeId,
      role: row.role === "retired" ? "retired" : "target",
      isFree: isTrue(row.isFree),
      span: [Number(row.firstChapter), Number(row.lastChapter)],
    }));
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return [];
    throw error;
  }
}

/** Who holds a REAL entitlement row for one episode, per channel - the three tables readerService reads. */
async function ownersOfEpisode(handle: Handle, novelId: number, episodeId: number, lock: boolean): Promise<RepackOwners> {
  const orderRows: Array<{ userId: number | null }> = await maybeLock(
    handle.select({ userId: purchases.userId }).from(purchases).where(eq(purchases.episodeId, episodeId)),
    lock
  );
  const walletRows: Array<{ userId: number }> = await maybeLock(
    handle.select({ userId: episodePurchases.userId }).from(episodePurchases).where(eq(episodePurchases.episodeId, episodeId)),
    lock
  );
  // The novel index leads on adminGiftEntitlements; an episode-only read would scan.
  const giftRows: Array<{ userId: number }> = await maybeLock(
    handle
      .select({ userId: adminGiftEntitlements.userId })
      .from(adminGiftEntitlements)
      .where(and(eq(adminGiftEntitlements.novelId, novelId), eq(adminGiftEntitlements.episodeId, episodeId))),
    lock
  );
  return {
    order: orderRows.flatMap((row) => (row.userId === null ? [] : [row.userId])),
    wallet: walletRows.map((row) => row.userId),
    gift: giftRows.map((row) => row.userId),
    derived: [],
  };
}

/**
 * Readers who read a package through an ACTIVE merge - they own the package
 * that was merged into it, or hold that merge's transfer right. Their right to
 * its chapters is as real as a purchase of it. Keyed by the package read.
 */
async function mergeDerivedReaders(handle: Handle, novelId: number, episodeIds: number[], lock: boolean): Promise<Map<number, number[]>> {
  const derived = new Map<number, number[]>();
  if (episodeIds.length === 0) return derived;
  let links: Array<{ id: number; sourceEpisodeId: number; targetEpisodeId: number }>;
  try {
    links = await maybeLock(
      handle
        .select({
          id: packageMergeRecords.id,
          sourceEpisodeId: packageMergeRecords.sourceEpisodeId,
          targetEpisodeId: packageMergeRecords.targetEpisodeId,
        })
        .from(packageMergeRecords)
        .where(and(eq(packageMergeRecords.status, "active"), inArray(packageMergeRecords.targetEpisodeId, episodeIds))),
      lock
    );
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return derived;
    throw error;
  }
  if (links.length === 0) return derived;
  const readersOfRecord = new Map<number, Set<number>>();
  const add = (recordId: number, userId: number) => {
    const readers = readersOfRecord.get(recordId) ?? new Set<number>();
    readers.add(userId);
    readersOfRecord.set(recordId, readers);
  };
  for (const link of links) {
    const owners = await ownersOfEpisode(handle, novelId, link.sourceEpisodeId, lock);
    for (const userId of [...owners.order, ...owners.wallet, ...owners.gift]) add(link.id, userId);
  }
  try {
    const grants: Array<{ mergeRecordId: number; userId: number }> = await maybeLock(
      handle
        .select({ mergeRecordId: packageMergeTransferGrants.mergeRecordId, userId: packageMergeTransferGrants.userId })
        .from(packageMergeTransferGrants)
        .where(inArray(packageMergeTransferGrants.mergeRecordId, links.map((link) => link.id))),
      lock
    );
    for (const grant of grants) add(grant.mergeRecordId, grant.userId);
  } catch (error) {
    // 0087 not applied: no grant can exist, the link alone derives the right.
    if (!isPackageMergeTableMissing(error)) throw error;
  }
  for (const link of links) {
    derived.set(link.targetEpisodeId, [...(derived.get(link.targetEpisodeId) ?? []), ...Array.from(readersOfRecord.get(link.id) ?? [])]);
  }
  return derived;
}

/**
 * The involved packages whose chapter mappings are incomplete - a mapped
 * chapter that is gone or of another novel, or the package itself mapped as a
 * chapter of another one. Nothing is removed here; this is the merge's own
 * UNSAFE_MAPPINGS proof, so a transferred reader is never promised chapters
 * that cannot be read.
 */
async function unsafeMappingPacks(handle: Handle, novelId: number, involved: number[], lock: boolean): Promise<number[]> {
  if (involved.length === 0) return [];
  let rows: Array<{ id: number; novelId: number; packageEpisodeId: number; chapterEpisodeId: number }>;
  try {
    rows = await maybeLock(
      handle
        .select({
          id: packageChapterMappings.id,
          novelId: packageChapterMappings.novelId,
          packageEpisodeId: packageChapterMappings.packageEpisodeId,
          chapterEpisodeId: packageChapterMappings.chapterEpisodeId,
        })
        .from(packageChapterMappings)
        .where(or(inArray(packageChapterMappings.packageEpisodeId, involved), inArray(packageChapterMappings.chapterEpisodeId, involved))),
      lock
    );
  } catch (error) {
    // The mapping table itself may not exist on a database before its migration.
    if (isPackageMergeTableMissing(error)) return [];
    throw error;
  }
  if (rows.length === 0) return [];
  const chapterIds = uniqueSorted(rows.map((row) => row.chapterEpisodeId));
  const chapters: Array<{ id: number; novelId: number; saleMode: string }> = await maybeLock(
    handle.select({ id: episodes.id, novelId: episodes.novelId, saleMode: episodes.saleMode }).from(episodes).where(inArray(episodes.id, chapterIds)),
    lock
  );
  const chapterById = new Map(chapters.map((chapter) => [chapter.id, chapter]));
  const unsafe = new Set<number>();
  for (const row of rows) {
    const chapter = chapterById.get(row.chapterEpisodeId);
    const dangling = row.novelId !== novelId || !chapter || chapter.novelId !== novelId || chapter.saleMode !== "chapter";
    if (dangling && involved.includes(row.packageEpisodeId)) unsafe.add(row.packageEpisodeId);
    if (involved.includes(row.chapterEpisodeId)) unsafe.add(row.chapterEpisodeId);
  }
  return uniqueSorted(Array.from(unsafe));
}

/** The old packages Writer Studio still names: once off sale they can no longer be changed. */
async function editorialPacks(handle: Handle, episodeIds: number[], lock: boolean): Promise<number[]> {
  if (episodeIds.length === 0) return [];
  let named: number[] = [];
  try {
    const stages: Array<{ episodeId: number }> = await maybeLock(
      handle.select({ episodeId: workspaceEditorialEpisodeStages.episodeId }).from(workspaceEditorialEpisodeStages)
        .where(inArray(workspaceEditorialEpisodeStages.episodeId, episodeIds)),
      lock
    );
    const publishItems: Array<{ episodeId: number }> = await maybeLock(
      handle.select({ episodeId: workspacePublishItems.episodeId }).from(workspacePublishItems)
        .where(inArray(workspacePublishItems.episodeId, episodeIds)),
      lock
    );
    named = [...stages, ...publishItems].map((row) => row.episodeId);
  } catch (error) {
    if (!isPackageMergeTableMissing(error)) throw error;
  }
  return uniqueSorted(named);
}

/**
 * Commerce still in flight on the involved packages: an order that could
 * still be approved, or an upgrade quote that could still be executed, grants
 * a package after the realignment decided who holds what. Cart lines are
 * counted for the packages going off sale only - those are the ones that
 * stop being payable.
 */
async function commerceOf(handle: Handle, involved: number[], offSale: number[], lock: boolean): Promise<{ pendingOrders: number; pendingUpgrades: number; cartLines: number }> {
  if (involved.length === 0) return { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 };
  const pending: Array<{ orderId: number }> = await maybeLock(
    handle
      .select({ orderId: orderItems.orderId })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(and(inArray(orderItems.episodeId, involved), eq(orders.status, "pending"))),
    lock
  );
  let pendingUpgrades = 0;
  try {
    const upgrades: Array<{ status: string; quoteExpiresAt: Date | string; orderId: number | null }> = await maybeLock(
      handle
        .select({ status: packageUpgrades.status, quoteExpiresAt: packageUpgrades.quoteExpiresAt, orderId: packageUpgrades.orderId })
        .from(packageUpgrades)
        .where(inArray(packageUpgrades.packageEpisodeId, involved)),
      lock
    );
    pendingUpgrades = upgrades.filter((row) => row.status === "quoted" && (timeOf(row.quoteExpiresAt) ?? 0) > Date.now()).length;
    const createdOrderIds = uniqueSorted(upgrades.flatMap((row) => (row.status === "order_created" && row.orderId !== null ? [row.orderId] : [])));
    if (createdOrderIds.length > 0) {
      const created: Array<{ status: string }> = await maybeLock(
        handle.select({ status: orders.status }).from(orders).where(inArray(orders.id, createdOrderIds)),
        lock
      );
      pendingUpgrades += created.filter((row) => row.status === "pending").length;
    }
  } catch (error) {
    // The upgrade tables belong to a feature that may not be deployed.
    if (!isPackageMergeTableMissing(error)) throw error;
  }
  // An advisory count, like the merge's: it refuses nothing.
  const cartRows: Array<{ id: number }> = offSale.length
    ? await handle.select({ id: cartItems.id }).from(cartItems).where(inArray(cartItems.episodeId, offSale))
    : [];
  return { pendingOrders: pending.length, pendingUpgrades, cartLines: cartRows.length };
}

/** Transfer rights that already exist for new packages already in the catalog, as [userId, targetEpisodeId]. */
async function existingRepackGrants(handle: Handle, targetIds: number[], lock: boolean): Promise<Array<[number, number]>> {
  if (targetIds.length === 0) return [];
  try {
    const rows: Array<{ userId: number; targetEpisodeId: number }> = await maybeLock(
      handle
        .select({ userId: packageRepackTransferGrants.userId, targetEpisodeId: packageRepackTransferGrants.targetEpisodeId })
        .from(packageRepackTransferGrants)
        .where(inArray(packageRepackTransferGrants.targetEpisodeId, targetIds)),
      lock
    );
    return rows.map((row) => [row.userId, row.targetEpisodeId]);
  } catch (error) {
    if (isPackageMergeTableMissing(error)) return [];
    throw error;
  }
}

function singleNumber(episodeNumber: unknown): number | null {
  const value = Number(String(episodeNumber ?? "").match(/\d+(?:\.\d+)?/)?.[0] ?? NaN);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Load every fact the rules decide on and evaluate them. Called twice for
 * one realignment - plainly on the preview, with locking reads on the commit -
 * so what the administrator was shown is exactly what is re-proven.
 */
export async function reviewRepack(handle: Handle, input: RepackReviewInput): Promise<RepackReview> {
  const { novelId, packs, plan, lock } = input;
  const valid = plan.filter((item) => !item.error);
  const newLabels = valid.map((item) => labelBounds(item.row.episodeNumber)).filter((bounds): bounds is { start: number; end: number } => bounds !== null);
  const touches = (span: { start: number; end: number }) => newLabels.some((label) => overlaps(label, span));
  const targetIds = new Set(valid.map((item) => item.target?.id).filter((id): id is number => id !== undefined));
  const registered = await registrationOf(handle, novelId, lock);
  const registeredRetired = new Map(registered.filter((row) => row.role === "retired").map((row) => [row.episodeId, row]));

  // Every package of the novel, against the new layout.
  const classified: Array<{ pack: RepackPackRow; kind: RepackOldKind; registeredSpan: ChapterSpan | null }> = [];
  const untouched: RepackPackRow[] = [];
  for (const pack of packs) {
    const earlier = registeredRetired.get(pack.id);
    if (earlier) {
      if (touches({ start: earlier.span[0], end: earlier.span[1] })) classified.push({ pack, kind: "retired_earlier", registeredSpan: earlier.span });
      else untouched.push(pack);
      continue;
    }
    if (targetIds.has(pack.id)) {
      classified.push({ pack, kind: "target", registeredSpan: null });
      continue;
    }
    const bounds = labelBounds(pack.episodeNumber);
    // Outside the new layout by its label - or a draft no row updates, which
    // the ordinary plan already refuses any overlapping row for.
    // The last old package may have been omitted from the ZIP entirely.
    // Active packages still participate in coverage even without any overlap.
    if (!pack.archived && isTrue(pack.isPublished)) classified.push({ pack, kind: "retire", registeredSpan: null });
    else if (pack.archived && bounds && touches(bounds)) classified.push({ pack, kind: "legacy_archive", registeredSpan: null });
    else untouched.push(pack);
  }

  // The text of each package in scope, one row at a time. On the commit the
  // rows are already locked by reviewPackages; this read needs no lock of its own.
  const oldPacks: RepackOldPackInput[] = [];
  for (const { pack, kind, registeredSpan } of classified) {
    let reading: PackText | null = null;
    let contentSha256: string | null = null;
    if (kind !== "retired_earlier") {
      const [row] = await maybeLock(handle.select({ id: episodes.id, content: episodes.content }).from(episodes)
        .where(and(eq(episodes.id, pack.id), eq(episodes.novelId, novelId))).limit(1), lock);
      if (!row) throw new RepackError("BLOCKED", "รายการแพ็กเปลี่ยนไป กรุณาตรวจสอบ ZIP อีกครั้ง");
      reading = readOldPack(row?.content);
      contentSha256 = row?.content ? sha256Text(row.content) : null;
    }
    oldPacks.push({
      episodeId: pack.id,
      label: pack.episodeNumber,
      kind,
      isFree: isTrue(pack.isFree),
      price: String(pack.price ?? ""),
      registeredSpan,
      reading,
      contentSha256,
    });
  }

  const newPacks: RepackNewPackInput[] = valid.map((item) => ({
    row: item.row.row,
    label: item.target?.episodeNumber ?? item.row.episodeNumber,
    targetEpisodeId: item.target?.id ?? null,
    isFree: item.row.isFree === true,
    isPublished: item.row.isPublished === true,
    price: item.row.price,
    content: item.row.content,
  }));

  // Commerce before the owners: a pending order is a blocker that throws in
  // the plan, and the transaction then never holds an entitlement lock while
  // it waits for an approval that holds the order row.
  const existingTargetIds = uniqueSorted(newPacks.flatMap((pack) => (pack.targetEpisodeId === null ? [] : [pack.targetEpisodeId])));
  const involved = uniqueSorted([...oldPacks.map((pack) => pack.episodeId), ...existingTargetIds]);
  const offSale = uniqueSorted(oldPacks.filter((pack) => pack.kind === "retire").map((pack) => pack.episodeId));
  const commerce = await commerceOf(handle, involved, offSale, lock);

  // Merge records first, then the realignment's registration, then entitlement rows.
  const participation = await listActiveMergeParticipation(involved, handle, { lock });
  const mergedEpisodeIds = uniqueSorted(Array.from(participation.entries()).filter(([, entry]) => entry.origin !== "repack").map(([episodeId]) => episodeId));
  const unsafeMappingEpisodeIds = await unsafeMappingPacks(handle, novelId, involved, lock);
  const editorialEpisodeIds = await editorialPacks(handle, offSale, lock);

  const owners: Record<number, RepackOwners> = {};
  for (const episodeId of involved) owners[episodeId] = await ownersOfEpisode(handle, novelId, episodeId, lock);
  for (const [episodeId, readers] of Array.from(await mergeDerivedReaders(handle, novelId, oldPacks.map((pack) => pack.episodeId), lock))) {
    if (owners[episodeId]) owners[episodeId].derived = uniqueSorted([...owners[episodeId].derived, ...readers]);
  }
  const existingGrants = await existingRepackGrants(handle, involved, lock);
  for (const [userId, episodeId] of existingGrants) {
    if (owners[episodeId]) owners[episodeId].derived.push(userId);
  }

  // What the novel offered besides the packages being realigned: by label, and
  // every single chapter by its number. Only the wishlist decision reads it.
  const chapters: Array<{ episodeNumber: string }> = await handle
    .select({ episodeNumber: episodes.episodeNumber })
    .from(episodes)
    .where(and(eq(episodes.novelId, novelId), eq(episodes.saleMode, "chapter"), eq(episodes.isPublished, true)));
  const previouslyAvailable: ChapterSpan[] = [];
  for (const pack of [...untouched, ...packs.filter(p => targetIds.has(p.id))]) {
    if (!isTrue(pack.isPublished)) continue;
    const bounds = labelBounds(pack.episodeNumber);
    if (bounds && Number.isInteger(bounds.start) && Number.isInteger(bounds.end)) previouslyAvailable.push([bounds.start, bounds.end]);
  }
  for (const chapter of chapters) {
    const number = singleNumber(chapter.episodeNumber);
    if (number !== null) previouslyAvailable.push([number, number]);
  }

  const facts: RepackFacts = {
    newPacks,
    oldPacks,
    owners,
    existingGrants,
    mergedEpisodeIds,
    unsafeMappingEpisodeIds,
    editorialEpisodeIds,
    pendingOrders: commerce.pendingOrders,
    pendingUpgrades: commerce.pendingUpgrades,
    cartLines: commerce.cartLines,
    parseErrorCount: input.parseErrorCount,
    batchErrorCount: input.batchErrorCount,
    invalidRowCount: plan.length - valid.length,
    previouslyAvailable: previouslyAvailable.sort((a, b) => a[0] - b[0] || a[1] - b[1]),
  };
  return { evaluation: evaluateRepack(facts), facts };
}

// ---------------------------------------------------------------------------
// The commit
// ---------------------------------------------------------------------------

export interface ApplyRepackInput {
  novelId: number;
  actorAdminId: number;
  /** The review version of this novel the commit re-validated under lock. */
  reviewVersion: string;
  evaluation: RepackPlan;
  /** The episode id written for each ZIP row of the new layout. */
  episodeIdByRow: Map<number, number>;
}

/**
 * Writes a realignment inside the import's transaction, after its new
 * packages were written and only for an evaluation with no issue. In this
 * order: the actor's current role under lock, each old package taken off
 * sale, the record, the registration, the transfer rights, the audit row. A
 * count that is not what was proven throws, and the whole import of this
 * novel rolls back - a realignment is never half-applied.
 */
export async function applyRepack(tx: Handle, input: ApplyRepackInput): Promise<{ recordId: number; retired: number; grants: number }> {
  const { novelId, evaluation } = input;
  if (evaluation.issues.length > 0) throw new RepackError("BLOCKED", `แพ็กของนิยาย #${novelId} จัดช่วงใหม่ไม่ได้: ${evaluation.issues.join(" | ")}`);
  await assertRepackActorLocked(tx, input.actorAdminId);

  // Everything that can be checked without writing is checked before the
  // first write, so a refusal here leaves nothing behind at all.
  const targets = evaluation.targets.map((target) => ({ ...target, episodeId: input.episodeIdByRow.get(target.row) }));
  if (targets.some((target) => target.episodeId === undefined)) {
    throw new RepackError("BLOCKED", `แพ็กของนิยาย #${novelId} จัดช่วงใหม่ไม่ได้: มีแพ็กใหม่ที่ยังไม่ได้บันทึก`);
  }
  const grants = evaluation.grants.map((grant) => ({ userId: grant.userId, targetEpisodeId: input.episodeIdByRow.get(grant.row) }));
  if (grants.some((grant) => grant.targetEpisodeId === undefined)) throw new RepackError("BLOCKED", "สิทธิ์ของแพ็กใหม่ที่ยังไม่ได้บันทึกไม่ได้ถูกโอน");

  // 1. Off sale first: once registered, the package can no longer be written -
  //    which is exactly what keeps it what its buyers paid for.
  for (const pack of evaluation.retire) await db.updateEpisode(pack.episodeId, { price: BUYER_ONLY_PRICE }, tx);

  // 2. The record.
  const inserted = await tx.insert(packageRepackRecords).values({
    novelId,
    reviewVersion: input.reviewVersion,
    executedSummary: JSON.stringify({
      old: evaluation.retire.map((pack) => [pack.episodeId, pack.label, pack.span[0], pack.span[1], pack.originalPrice]),
      new: targets.map((target) => [target.episodeId, target.label, target.span[0], target.span[1], target.isFree ? 1 : 0]),
      affectedBuyers: evaluation.affectedBuyers,
      transfers: evaluation.grants.length,
    }),
    executedByAdminId: input.actorAdminId,
    executedAt: new Date(),
  });
  const recordId = Number(inserted?.[0]?.insertId ?? inserted?.insertId);
  if (!Number.isSafeInteger(recordId) || recordId <= 0) throw new RepackError("BLOCKED", "บันทึกการจัดช่วงบทใหม่ไม่สำเร็จ");

  // 3. Every package the realignment touched, with the chapters its text holds.
  await tx.insert(packageRepackPacks).values([
    ...evaluation.retire.map((pack) => ({
      repackRecordId: recordId,
      novelId,
      episodeId: pack.episodeId,
      role: "retired" as const,
      episodeNumber: pack.label,
      firstChapter: pack.span[0],
      lastChapter: pack.span[1],
      isFree: pack.isFree,
      originalPrice: pack.originalPrice,
      contentSha256: pack.contentSha256,
    })),
    ...targets.map((target) => ({
      repackRecordId: recordId,
      novelId,
      episodeId: target.episodeId as number,
      role: "target" as const,
      episodeNumber: target.label,
      firstChapter: target.span[0],
      lastChapter: target.span[1],
      isFree: target.isFree,
      originalPrice: "",
      contentSha256: target.contentSha256,
    })),
  ]);

  // 4. One transfer right per (reader, new package) - a right, never a sale.
  if (grants.length > 0) {
    await db.assertAccountMergeClassifiedMutationsAllowed(uniqueSorted(grants.map((grant) => grant.userId)), tx);
    for (let offset = 0; offset < grants.length; offset += GRANT_INSERT_CHUNK) {
      await tx.insert(packageRepackTransferGrants).values(
        grants.slice(offset, offset + GRANT_INSERT_CHUNK).map((grant) => ({
          repackRecordId: recordId,
          userId: grant.userId,
          novelId,
          targetEpisodeId: grant.targetEpisodeId as number,
        }))
      );
    }
  }

  // 5. The audit row - ids, labels and counts, never package text or a reader id.
  await tx.insert(packageRepackAuditLogs).values({
    repackRecordId: recordId,
    actorAdminId: input.actorAdminId,
    reason: REPACK_REASON,
    safeMetadata: JSON.stringify({
      novelId,
      reviewVersion: input.reviewVersion,
      retired: evaluation.retire.map((pack) => pack.episodeId),
      registered: targets.map((target) => target.episodeId),
      affectedBuyers: evaluation.affectedBuyers,
      transferGrants: grants.length,
    }),
    createdAt: new Date(),
  });

  return { recordId, retired: evaluation.retire.length, grants: grants.length };
}

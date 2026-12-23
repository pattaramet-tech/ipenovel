import { beforeEach, describe, expect, it, vi } from "vitest";
import { EPISODE_METADATA_COLUMNS } from "./episodeColumns";

/**
 * IPE-PACK-MERGE-01/02/03 - execute, convert, undo and history of the package
 * merge over a scripted Drizzle handle (test-helpers/scriptedDb.ts): every
 * read is the real query with its real parameters, every write is recorded.
 * What these tests prove is the orchestration - lock order, the fingerprint
 * binding, the idempotent replay, exactly which rows a merge writes and
 * removes, exactly what undo restores - and that nothing outside the merge's
 * own tables is ever written.
 *
 * IPE-PACK-MERGE-02: the preview's chapter coverage, and that execute insists
 * on the affirmations that coverage calls for - decided under the locks from
 * the rows as they are, never from the request.
 *
 * IPE-PACK-MERGE-03 changed WHAT execute writes. IPE-PACK-MERGE-01 retired the
 * source with `isPublished = false` and derived the readers' rights at read
 * time; the tests that pinned that write sequence are replaced here, scenario
 * for scenario, by the physical one: every column of the source is snapshotted,
 * one transfer right is written per source owner who lacks the target, the
 * source's mappings and its row are removed. Undo of an archived record
 * restores from the snapshot; undo of a soft record (made before 0087 and
 * never converted) is tested exactly as it was. New sections cover the
 * conversion of a soft record, the blocked cases and the unsafe undo.
 */

const state = vi.hoisted(() => ({ db: null as any }));

vi.mock("../db", () => ({
  getDb: async () => state.db?.handle ?? null,
  assertAccountMergeClassifiedMutationsAllowed: vi.fn().mockResolvedValue(undefined),
}));

import {
  CONVERT_CONFIRMATION,
  MERGE_CONFIRMATION,
  UNDO_CONFIRMATION,
  convertPackageMerge,
  executePackageMerge,
  listPackageMergeHistory,
  previewConvertPackageMerge,
  previewPackageMerge,
  undoPackageMerge,
} from "./packageMergeService";
import {
  EPISODE_METADATA_KEYS,
  PackageMergeError,
  serializeDependents,
  serializeEpisodeMetadata,
  sha256Text,
  type ArchiveDependents,
} from "./packageMerge.domain";
import {
  FINANCIAL_AND_OWNERSHIP_TABLES,
  MERGE_OWN_TABLES,
  foreignKeyRefusal,
  mergeRecordTable,
  missingTableError,
  ownersByEpisodeTables,
  readsOf,
  scriptedDb,
  writesOf,
  type EntitlementRows,
  type MergeLink,
} from "../test-helpers/scriptedDb";

const NOVEL = 7;
const SOURCE = 10; // OLD "9451 - 9500"
const TARGET = 20; // NEW "451 - 500"
const THIRD = 30; // another published package of the novel
const ADMIN = 99;
const BUYER = 50;
const WALLET = 51;
const GIFT = 52;
const BOTH = 53;
const TARGET_ONLY = 55;
/** The scripted handle hands out 1001 for the first insert of a database. */
const RECORD_ID = 1001;
const NOW = new Date("2026-12-22T10:00:00.000Z");
const EPOCH = Math.floor(NOW.getTime() / 1000);

function packContent(): string {
  return Array.from({ length: 50 }, (_, i) => `บทที่ ${451 + i} การทดสอบ\nเนื้อหาสำหรับการทดสอบ ${451 + i}`).join("\n\n");
}

const CONTENT_SHA = sha256Text(packContent());
const PACK_ROW_COLUMNS = "id,novelId,episodeNumber,title,price,isFree,isPublished,saleMode,fileUrl,content,updatedAt";
const METADATA_KEYS: string[] = Object.keys(EPISODE_METADATA_COLUMNS);
const FULL_ROW_COLUMNS = [...METADATA_KEYS, "content", "publishedAtEpoch", "firstPublishedAtEpoch", "createdAtEpoch", "updatedAtEpoch"].join(",");
const RECORD_COLUMNS = "id,novelId,sourceEpisodeId,targetEpisodeId,status,sourceEpisodeNumber,executedSummary,executedAt,undoneAt";
const ARCHIVE_TITLE_COLUMNS = "mergeRecordId,sourceTitle";
const STORED_COLUMNS = "id,novelId,sourceEpisodeId,targetEpisodeId,status,sourceEpisodeNumber,sourceContentSha256,targetContentSha256";
const PARTICIPATION_COLUMNS = "id,sourceEpisodeId,targetEpisodeId";
const SNAPSHOT_COLUMNS = "mergeRecordId,sourceEpisodeId,novelId,metadataJson,metadataSha256,content,contentSha256,dependentsJson,dependentsSha256,restoreIsPublished";

const DEFAULT_ROWS: EntitlementRows = {
  order: [[BUYER, SOURCE], [BOTH, SOURCE], [BOTH, TARGET], [TARGET_ONLY, TARGET]],
  wallet: [[WALLET, SOURCE]],
  gift: [[GIFT, SOURCE]],
};

/** A complete source row as `select` returns it, the text and the four epochs included. */
function fullSourceRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: SOURCE,
    novelId: NOVEL,
    episodeNumber: "9451 - 9500",
    title: "แพ็กเก่า",
    description: "รายละเอียดแพ็กเก่า",
    isFree: false,
    price: "9999.00",
    fileUrl: "r2p:episodes/10/170000000000-old-pack.pdf",
    fileSize: 2048,
    fileMimeType: "application/pdf",
    contentFormat: "plain_text",
    saleMode: "package",
    isPublished: true,
    publishedAt: NOW,
    firstPublishedAt: NOW,
    draftProvenance: "untracked",
    wordCount: 5000,
    sortOrder: 3,
    createdAt: NOW,
    updatedAt: NOW,
  };
  for (const key of METADATA_KEYS) {
    if (base[key] === undefined) base[key] = null;
  }
  return {
    ...base,
    content: packContent(),
    publishedAtEpoch: EPOCH,
    firstPublishedAtEpoch: EPOCH,
    createdAtEpoch: EPOCH,
    updatedAtEpoch: EPOCH,
    ...overrides,
  };
}

/** A mapping row of the source package, as the archive reads it. */
function mappingRow(id: number, chapterEpisodeId: number): Record<string, unknown> {
  return { id, novelId: NOVEL, packageEpisodeId: SOURCE, chapterEpisodeId, sortOrder: chapterEpisodeId, derivation: "episode_number_range", createdAtEpoch: EPOCH };
}

/**
 * The snapshot the service would write for a full row and its mappings,
 * built with the service's own serializers so the hashes agree.
 */
function snapshotOf(row: Record<string, unknown>, mappings: Array<Record<string, unknown>> = [], restoreIsPublished = true) {
  const metadataRow: Record<string, unknown> = {};
  for (const key of METADATA_KEYS) metadataRow[key] = row[key];
  const metadataJson = serializeEpisodeMetadata(metadataRow, {
    publishedAt: row.publishedAtEpoch as number,
    firstPublishedAt: row.firstPublishedAtEpoch as number,
    createdAt: row.createdAtEpoch as number,
    updatedAt: row.updatedAtEpoch as number,
  });
  const content = row.content as string;
  const dependents: ArchiveDependents = {
    version: 1,
    mappings: mappings.map((mapping) => ({
      id: mapping.id as number,
      novelId: mapping.novelId as number,
      packageEpisodeId: mapping.packageEpisodeId as number,
      chapterEpisodeId: mapping.chapterEpisodeId as number,
      sortOrder: mapping.sortOrder as number,
      derivation: mapping.derivation as string,
      createdAt: { epoch: mapping.createdAtEpoch as number, iso: NOW.toISOString() },
    })),
  };
  const dependentsJson = serializeDependents(dependents);
  return {
    mergeRecordId: RECORD_ID,
    sourceEpisodeId: SOURCE,
    novelId: NOVEL,
    sourceTitle: row.title,
    sourceEpisodeNumber: row.episodeNumber,
    fileUrl: row.fileUrl,
    metadataJson,
    metadataSha256: sha256Text(metadataJson),
    content,
    contentSha256: sha256Text(content),
    contentLength: content.length,
    dependentsJson,
    dependentsSha256: sha256Text(dependentsJson),
    restoreIsPublished,
    archivedByAdminId: ADMIN,
    archivedAt: NOW,
  };
}

type Mode = "fresh" | "archived" | "soft" | "undone";

interface WorldOptions {
  /**
   * fresh    - no merge; the source is published
   * archived - IPE-PACK-MERGE-03: the record is active, the source row is gone, its snapshot and grants exist
   * soft     - a merge made before 0087: the record is active, the source row is still there, unpublished, no snapshot
   * undone   - the record is closed
   */
  mode?: Mode;
  sourceEpisodeNumber?: string;
  recordedSourceEpisodeNumber?: string;
  sourceContent?: string;
  targetContent?: string;
  targetEpisodeNumber?: string;
  /** sha256 stored on the record - differs from the row to simulate drift */
  recordedSourceSha?: string;
  actorRole?: string;
  rows?: EntitlementRows;
  /** extra columns of the full source row, exactly as the database would return them */
  sourceRow?: Record<string, unknown>;
  /** a still-pending order for the given episode */
  pendingOrderFor?: number;
  /** another active merge link besides SOURCE -> TARGET */
  otherActiveLinks?: MergeLink[];
  /** chapter mappings of the source (and, by the SAME ids' chapters, of the target) */
  mappings?: Array<{ chapterEpisodeId: number }>;
  /** the source mapped into another package as a chapter */
  sourceMappedAsChapter?: boolean;
  /** Writer Studio rows naming the source */
  stageRows?: number;
  publishRunRows?: number;
  /** another episodes row has taken the source's exact id since the archive */
  idReused?: boolean;
  /** another episode of the novel now carries the source's label */
  labelReused?: boolean;
  /** damage the stored snapshot in one way */
  damage?: "metadata" | "content" | "dependents" | "id" | "record";
  /** the target is gone or unpublished since the archive */
  targetPublished?: boolean;
  /** a reader who bought the TARGET directly after the archive - a real entitlement row, no grant */
  laterTargetBuyer?: number;
  /** affectedRows a write reports; the default is what the store really holds for a multi-row delete */
  affected?: (table: string, kind: "update" | "delete", params: unknown[]) => number;
  /** makes one read throw a driver-shaped error before any script runs */
  fail?: (read: { table: string; columns: string }) => unknown | undefined;
  /** makes one write throw a driver-shaped error instead of recording */
  failWrite?: (write: { table: string; kind: string }) => unknown | undefined;
}

/**
 * One novel with the two duplicate packages and a third package, plus
 * whatever the options say the database holds. The merge's own rows live in a
 * small store that writes are applied to, so a read after a write inside the
 * same operation sees it - as it would inside one real transaction.
 */
function world(options: WorldOptions = {}) {
  const mode = options.mode ?? "fresh";
  const sourceEpisodeNumber = options.sourceEpisodeNumber ?? "9451 - 9500";
  const content = options.sourceContent ?? packContent();

  const sourceRow: Record<string, unknown> = fullSourceRow({
    episodeNumber: sourceEpisodeNumber,
    content,
    // A soft merge keeps the row, unpublished; nothing else of it changed.
    isPublished: mode === "soft" ? false : true,
    ...options.sourceRow,
  });
  const targetRow = {
    id: TARGET,
    novelId: NOVEL,
    episodeNumber: options.targetEpisodeNumber ?? "451 - 500",
    title: "แพ็กใหม่",
    price: "30.00",
    isFree: false,
    isPublished: options.targetPublished ?? true,
    saleMode: "package",
    fileUrl: null,
    content: options.targetContent ?? packContent(),
    updatedAt: NOW,
  };
  const thirdRow = {
    id: THIRD,
    novelId: NOVEL,
    episodeNumber: "501 - 550",
    title: "แพ็กถัดไป",
    price: "30.00",
    isFree: false,
    isPublished: true,
    saleMode: "package",
    fileUrl: null,
    content: packContent().replace(/45\d|500/g, (n) => String(Number(n) + 50)),
    updatedAt: NOW,
  };

  const baseRows = options.rows ?? DEFAULT_ROWS;
  // A later direct buyer of the target holds a real purchase row, never a grant.
  const rows: EntitlementRows = options.laterTargetBuyer === undefined
    ? baseRows
    : { ...baseRows, order: [...(baseRows.order ?? []), [options.laterTargetBuyer, TARGET]] };
  const sourceOwners = Array.from(new Set([...(rows.order ?? []), ...(rows.wallet ?? []), ...(rows.gift ?? [])]
    .filter(([, episodeId]) => episodeId === SOURCE).map(([userId]) => userId)));
  const targetOwners = new Set([...(rows.order ?? []), ...(rows.wallet ?? []), ...(rows.gift ?? [])]
    .filter(([, episodeId]) => episodeId === TARGET).map(([userId]) => userId));

  const mappings = (options.mappings ?? []).map((mapping, index) => mappingRow(500 + index, mapping.chapterEpisodeId));
  const store: Record<string, any> = {
    mode,
    record: null as Record<string, unknown> | null,
    snapshot: null as Record<string, unknown> | null,
    grants: [] as Array<{ mergeRecordId: number; userId: number }>,
    audits: [] as Array<Record<string, unknown>>,
    mappings: [] as Array<Record<string, unknown>>,
    // How many rows the last delete of each kind really removed, as InnoDB would report it.
    lastRemoved: { mappings: 0, grants: 0 },
    sourceRow: null as Record<string, unknown> | null,
  };
  if (mode !== "archived") store.sourceRow = sourceRow;
  if (mode !== "fresh") {
    store.record = {
      id: RECORD_ID,
      novelId: NOVEL,
      sourceEpisodeId: SOURCE,
      targetEpisodeId: TARGET,
      // What the merge wrote when it archived the source.
      status: mode === "undone" ? "undone" : "active",
      sourceEpisodeNumber: options.recordedSourceEpisodeNumber ?? sourceEpisodeNumber,
      sourceContentSha256: options.recordedSourceSha ?? sha256Text(content),
      targetContentSha256: sha256Text(targetRow.content),
      executedSummary: JSON.stringify({ ownership: { newRights: 3 } }),
      executedAt: NOW,
      undoneAt: mode === "undone" ? NOW : null,
    };
    store.audits.push({ mergeRecordId: RECORD_ID, action: "merged", actorAdminId: ADMIN, reason: "รวมแพ็กซ้ำอย่างเดียวกัน", createdAt: NOW });
  }
  if (mode === "archived") {
    // What execute left behind: the snapshot, the mappings gone, one grant per source owner who lacks the target.
    store.snapshot = snapshotOf(sourceRow, mappings);
    store.grants = sourceOwners.filter((userId) => !targetOwners.has(userId)).map((userId) => ({ mergeRecordId: RECORD_ID, userId }));
    store.audits.push({ mergeRecordId: RECORD_ID, action: "converted", actorAdminId: 4, reason: "แปลงเป็นเก็บถาวร", createdAt: NOW });
  } else {
    store.mappings = [...mappings];
  }

  const otherLinks = options.otherActiveLinks ?? [];
  const activeLinks = (): MergeLink[] =>
    store.record?.status === "active"
      ? [{ id: RECORD_ID, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }, ...otherLinks]
      : otherLinks;

  const packRowOf = (row: Record<string, unknown>) => ({
    id: row.id, novelId: row.novelId, episodeNumber: row.episodeNumber, title: row.title, price: row.price,
    isFree: row.isFree, isPublished: row.isPublished, saleMode: row.saleMode, fileUrl: row.fileUrl,
    content: row.content, updatedAt: row.updatedAt,
  });

  const db = scriptedDb({
    // A multi-row delete reports how many rows the store really held; a test
    // overrides one statement to simulate a row that is not there.
    affected: (table, kind, params) => {
      const overridden = options.affected?.(table, kind, params);
      if (overridden !== undefined) return overridden;
      if (kind === "delete" && table === "packageChapterMappings") return store.lastRemoved.mappings;
      if (kind === "delete" && table === "packageMergeTransferGrants") return store.lastRemoved.grants;
      return 1;
    },
    fail: options.fail,
    onWrite: (write) => {
      const failure = options.failWrite?.({ table: write.table, kind: write.kind });
      if (failure) throw failure;
      if (write.table === "episodes" && write.kind === "update" && typeof write.values?.isPublished === "boolean") {
        if (store.sourceRow) store.sourceRow.isPublished = write.values.isPublished;
      }
      if (write.table === "episodes" && write.kind === "delete") store.sourceRow = null;
      if (write.table === "episodes" && write.kind === "insert") store.sourceRow = { ...write.values };
      if (write.table === "packageChapterMappings" && write.kind === "delete") {
        store.lastRemoved.mappings = store.mappings.filter((row) => row.packageEpisodeId === write.params[0]).length;
        store.mappings = [];
      }
      if (write.table === "packageChapterMappings" && write.kind === "insert") {
        store.mappings.push(...(Array.isArray(write.values) ? write.values : [write.values]));
      }
      if (write.table === "packageMergeRecords" && write.kind === "insert") {
        store.record = { ...write.values, id: RECORD_ID, status: "active", executedAt: NOW, undoneAt: null, targetContentSha256: "x" };
      }
      if (write.table === "packageMergeRecords" && write.kind === "update" && store.record) {
        store.record.status = write.values?.status ?? "undone";
        store.record.undoneAt = NOW;
      }
      if (write.table === "packageMergeSourceSnapshots" && write.kind === "insert") store.snapshot = { ...write.values };
      if (write.table === "packageMergeTransferGrants" && write.kind === "insert") {
        store.grants.push(...(Array.isArray(write.values) ? write.values : [write.values]));
      }
      if (write.table === "packageMergeTransferGrants" && write.kind === "delete") {
        store.lastRemoved.grants = store.grants.filter((grant) => grant.mergeRecordId === write.params[0]).length;
        store.grants = [];
      }
      if (write.table === "packageMergeAuditLogs" && write.kind === "insert") {
        store.audits.push({ ...write.values, createdAt: NOW });
      }
    },
    tables: {
      users: () => [{ id: ADMIN, role: options.actorRole ?? "admin" }],
      novels: () => [{ id: NOVEL }],
      episodes: ({ columns, params }) => {
        if (columns === "id,novelId,saleMode") {
          return params.map(id => ({id, novelId: NOVEL, saleMode: "chapter"}));
        }
        if (columns === "id,episodeNumber,saleMode,fileUrl") return [targetRow, thirdRow].filter((row) => row.isPublished === true);
        // The lock step and the two reuse checks of an undo read the bare id.
        if (columns === "id") {
          if (params.length === 2 && typeof params[1] === "string") {
            // [novelId, label]: another episode of the novel carrying the source's label.
            return options.labelReused ? [{ id: 777 }] : [];
          }
          if (params.length === 2) {
            // The lock step: [sourceId, targetId] in ascending order.
            return [store.sourceRow, targetRow].filter((row) => row && params.includes(row.id)).map((row) => ({ id: row.id }));
          }
          // The exact id: the source itself if it is still there, or a row that took the id.
          if (store.sourceRow && store.sourceRow.id === params[0]) return [{ id: params[0] }];
          return options.idReused ? [{ id: params[0] }] : [];
        }
        if (columns === "id,novelId") {
          return [store.sourceRow, targetRow].filter((row) => row && params.includes(row.id)).map((row) => ({ id: row.id, novelId: row.novelId }));
        }
        if (columns === FULL_ROW_COLUMNS) return store.sourceRow ? [store.sourceRow] : [];
        return [store.sourceRow, targetRow, thirdRow].filter((row) => row && params.includes(row.id)).map(packRowOf);
      },
      packageChapterMappings: ({ columns, params }) => {
        if (columns === "id") return store.mappings.filter((row) => params.includes(row.id)).map((row) => ({ id: row.id }));
        const all = [
          ...store.mappings,
          // The target maps the SAME chapters (the merge requires it).
          ...store.mappings.map((row) => ({ ...row, id: row.id + 1000, packageEpisodeId: TARGET })),
          ...(options.sourceMappedAsChapter ? [mappingRow(900, SOURCE)] : []),
        ];
        return all.filter((row) => params.includes(row.packageEpisodeId) || params.includes(row.chapterEpisodeId));
      },
      workspaceEditorialEpisodeStages: () => (options.stageRows ? [{ id: 1 }] : []),
      workspacePublishItems: () => (options.publishRunRows ? [{ id: 1 }] : []),
      ...ownersByEpisodeTables(rows),
      orderItems: ({ params }) => (options.pendingOrderFor !== undefined && params.includes(options.pendingOrderFor) ? [{ orderId: 777 }] : []),
      packageUpgrades: () => [],
      orders: () => [],
      cartItems: () => [],
      packageMergeRecords: mergeRecordTable(activeLinks(), ({ columns, params }) => {
        if (columns === RECORD_COLUMNS || columns === STORED_COLUMNS) {
          if (!store.record) return [];
          return [{ ...store.record }];
        }
        if (columns === "id") return store.record && params[0] === SOURCE ? [{ id: RECORD_ID }] : [];
        return [];
      }),
      packageMergeSourceSnapshots: ({ columns, params }) => {
        if (!store.snapshot || params[0] !== RECORD_ID) return [];
        if (columns === "mergeRecordId") return [{ mergeRecordId: RECORD_ID }];
        // The history reads only the title, to name the archived package.
        if (columns === ARCHIVE_TITLE_COLUMNS) return [{ mergeRecordId: RECORD_ID, sourceTitle: store.snapshot.sourceTitle }];
        if (columns !== SNAPSHOT_COLUMNS) return [];
        const snapshot = { ...store.snapshot };
        if (options.damage === "metadata") snapshot.metadataJson = `${snapshot.metadataJson} `;
        if (options.damage === "content") snapshot.content = `${snapshot.content} `;
        if (options.damage === "dependents") snapshot.dependentsJson = `${snapshot.dependentsJson} `;
        if (options.damage === "id") snapshot.sourceEpisodeId = SOURCE + 1;
        if (options.damage === "record") snapshot.contentSha256 = "0".repeat(64);
        return [snapshot];
      },
      packageMergeTransferGrants: ({ columns, params }) => {
        if (columns === "userId") return store.grants.filter(grant => grant.mergeRecordId === params[0]);
        // Who holds a grant for a target: userId first, then the target ids.
        if (columns === "targetEpisodeId") return store.grants.filter((grant) => grant.userId === params[0] && params.includes(TARGET));
        if (columns === "mergeRecordId,granted") {
          return params.includes(RECORD_ID) ? [{ mergeRecordId: RECORD_ID, granted: store.grants.length }] : [];
        }
        return [];
      },
      packageMergeAuditLogs: () => store.audits,
    },
  });
  state.db = db;
  return Object.assign(db, { store });
}

type World = ReturnType<typeof world>;

const previewWith = (actorAdminId = ADMIN) => previewPackageMerge({ sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }, actorAdminId);

const mergeInput = (
  fingerprint: string,
  overrides: Partial<{
    sourceEpisodeId: number;
    targetEpisodeId: number;
    reason: string;
    confirmation: string;
    confirmExpansion: boolean;
    confirmContentChange: boolean;
  }> = {}
) => ({
  sourceEpisodeId: SOURCE,
  targetEpisodeId: TARGET,
  fingerprint,
  reason: "รวมแพ็กซ้ำอย่างเดียวกัน",
  confirmation: MERGE_CONFIRMATION,
  ...overrides,
});

const undoInput = (overrides: Partial<{ mergeRecordId: number; reason: string; confirmation: string }> = {}) => ({
  mergeRecordId: RECORD_ID,
  reason: "ยกเลิกเพราะรวมผิดแพ็ก",
  confirmation: UNDO_CONFIRMATION,
  ...overrides,
});

const convertInput = (fingerprint: string, overrides: Partial<{ confirmExpansion: boolean; confirmContentChange: boolean; reason: string; confirmation: string }> = {}) => ({
  mergeRecordId: RECORD_ID,
  fingerprint,
  reason: "แปลงการรวมเดิมเป็นเก็บถาวร",
  confirmation: CONVERT_CONFIRMATION,
  ...overrides,
});

/** Previews the given world, then clears the journal so the next operation's queries stand alone. */
async function previewedWith(options: WorldOptions = {}, actorAdminId = ADMIN) {
  const db = world(options);
  const { fingerprint, coverage } = await previewWith(actorAdminId);
  db.reset();
  return { db, fingerprint, coverage };
}

const previewedFresh = (actorAdminId = ADMIN) => previewedWith({}, actorAdminId);

/** What mysql2 reports when InnoDB rolled this transaction back as a deadlock victim. */
function deadlockVictim() {
  return Object.assign(new Error("Deadlock found when trying to get lock; try restarting transaction"), {
    errno: 1213,
    code: "ER_LOCK_DEADLOCK",
  });
}

/**
 * The merge writes nowhere it must not: never a money, entitlement, progress
 * or cart table. The source's own chapter mappings are the one exception -
 * the archive removes them and undo puts them back, each by its id.
 */
const PROTECTED_TABLES = FINANCIAL_AND_OWNERSHIP_TABLES.filter((table) => table !== "packageChapterMappings");

function expectNothingWrittenOutsideTheMerge(db: World) {
  for (const write of db.writes) {
    expect(MERGE_OWN_TABLES, `wrote ${write.table}`).toContain(write.table);
    expect(PROTECTED_TABLES, `wrote ${write.table}`).not.toContain(write.table);
  }
}

beforeEach(() => {
  state.db = null;
});

describe("preview", () => {
  it("reports the renamed duplicate as mergeable and counts who gains what", async () => {
    const db = world();
    const preview = await previewWith();
    expect(preview.canMerge).toBe(true);
    expect(preview.blockers).toEqual([]);
    expect(preview.source).toMatchObject({ id: SOURCE, episodeNumber: "9451 - 9500", price: "9999.00", isPublished: true });
    expect(preview.target).toMatchObject({ id: TARGET, episodeNumber: "451 - 500", price: "30.00", isPublished: true });
    expect(preview.comparison).toMatchObject({ headingSetsIdentical: true, headingCount: { source: 50, target: 50 } });
    // IPE-PACK-MERGE-02: the same fifty chapters under the same numbers - nothing to affirm.
    expect(preview.coverage).toMatchObject({
      mode: "same",
      requiresExpansionConfirmation: false,
      requiresContentConfirmation: false,
      missing: [],
      extra: [],
    });
    expect(preview.coverage?.matches).toHaveLength(50);
    expect(preview.coverage?.matches.every((match) => match.source === match.target && match.bodyEqual)).toBe(true);
    // Source owners: buyer, wallet, gift, both (4). Overlap: both. New rights: 3.
    expect(preview.ownership).toMatchObject({
      source: { orders: 2, wallet: 1, gifts: 1, totalOwners: 4 },
      target: { orders: 2, wallet: 0, gifts: 0, totalOwners: 2 },
      overlap: 1,
      newRights: 3,
    });
    // IPE-PACK-MERGE-03: what removing the source would take with it.
    expect(preview.archive).toEqual({ mappingsRemoved: 0, stageRows: 0, publishRunRows: 0 });
    expect(preview.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    // Read-only and lock-free.
    expect(db.reads.some((read) => read.lock)).toBe(false);
    expect(db.writes).toHaveLength(0);
  });

  it("a still-pending order on either package blocks the merge", async () => {
    world({ pendingOrderFor: TARGET });
    expect((await previewWith()).blockers.map((b) => b.code)).toContain("PENDING_ORDERS");
    world({ pendingOrderFor: SOURCE });
    expect((await previewWith()).blockers.map((b) => b.code)).toContain("PENDING_ORDERS");
  });

  it("binds the preview to the administrator who saw it", async () => {
    world();
    expect((await previewWith(ADMIN)).fingerprint).not.toBe((await previewWith(100)).fingerprint);
  });
});

describe("execute", () => {
  it("refuses, before writing anything, a source row whose time the database could not state as a whole second", async () => {
    // createdAt is NOT NULL in the row, but its epoch is not whole: a snapshot
    // would store "no time" and the restore would either fail or lose the date.
    const { db, fingerprint } = await previewedWith({ sourceRow: { createdAtEpoch: EPOCH + 0.5 } });
    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "SOURCE_SNAPSHOT_UNAVAILABLE" });
    expect(db.writes).toHaveLength(0);
    expect(db.store.sourceRow).toBeDefined();
  });

  it("archives every column of the source, writes one transfer right per new owner, removes the row, and nothing else", async () => {
    const { db, fingerprint } = await previewedFresh();
    const result = await executePackageMerge(mergeInput(fingerprint), ADMIN);

    expect(result.alreadyMerged).toBe(false);
    expect(result.record).toMatchObject({
      novelId: NOVEL,
      sourceEpisodeId: SOURCE,
      targetEpisodeId: TARGET,
      status: "active",
      sourceEpisodeNumber: "9451 - 9500",
      // IPE-PACK-MERGE-03: the record reads back as archived, with its original title and its grant count.
      archived: true,
      sourceTitle: "แพ็กเก่า",
      transferGrants: 3,
      executedSummary: { ownership: { newRights: 3 } },
      mergedBy: { actorAdminId: ADMIN, reason: "รวมแพ็กซ้ำอย่างเดียวกัน" },
      undoneBy: null,
      convertedBy: null,
    });

    // One explicit record carrying exactly what was confirmed.
    const [record] = writesOf(db, "insert", "packageMergeRecords");
    expect(record.values).toMatchObject({
      novelId: NOVEL,
      sourceEpisodeId: SOURCE,
      targetEpisodeId: TARGET,
      status: "active",
      previewFingerprint: fingerprint,
      sourceEpisodeNumber: "9451 - 9500",
      sourceContentSha256: CONTENT_SHA,
      targetContentSha256: CONTENT_SHA,
    });

    // The snapshot holds EVERY column: the exact id, the file handle, the
    // times as the database's own epochs, the text itself - and it is bound
    // to itself by two hashes.
    const [snapshot] = writesOf(db, "insert", "packageMergeSourceSnapshots");
    expect(snapshot.values).toMatchObject({
      mergeRecordId: RECORD_ID,
      sourceEpisodeId: SOURCE,
      novelId: NOVEL,
      sourceTitle: "แพ็กเก่า",
      sourceEpisodeNumber: "9451 - 9500",
      fileUrl: "r2p:episodes/10/170000000000-old-pack.pdf",
      content: packContent(),
      contentSha256: CONTENT_SHA,
      contentLength: packContent().length,
      restoreIsPublished: true,
      archivedByAdminId: ADMIN,
    });
    const metadata = JSON.parse(snapshot.values.metadataJson);
    expect(Object.keys(metadata)).toEqual(METADATA_KEYS);
    expect(metadata).toMatchObject({
      id: SOURCE,
      price: "9999.00",
      isFree: 0,
      isPublished: 1,
      saleMode: "package",
      fileUrl: "r2p:episodes/10/170000000000-old-pack.pdf",
      fileSize: 2048,
      fileMimeType: "application/pdf",
      description: "รายละเอียดแพ็กเก่า",
      wordCount: 5000,
      sortOrder: 3,
      draftProvenance: "untracked",
      publishedAt: { epoch: EPOCH, iso: NOW.toISOString() },
      firstPublishedAt: { epoch: EPOCH, iso: NOW.toISOString() },
      createdAt: { epoch: EPOCH, iso: NOW.toISOString() },
      updatedAt: { epoch: EPOCH, iso: NOW.toISOString() },
    });
    expect(snapshot.values.metadataSha256).toBe(sha256Text(snapshot.values.metadataJson));
    expect(JSON.parse(snapshot.values.dependentsJson)).toEqual({ version: 1, mappings: [] });
    expect(snapshot.values.dependentsSha256).toBe(sha256Text(snapshot.values.dependentsJson));

    // One transfer right per source owner who did not already hold the target:
    // buyer, wallet and gift. BOTH already owns the target and is granted nothing twice.
    const grants = writesOf(db, "insert", "packageMergeTransferGrants");
    expect(grants).toHaveLength(1);
    expect([...(grants[0].values as any[])].map((grant) => grant.userId).sort((a, b) => a - b)).toEqual([BUYER, WALLET, GIFT]);
    for (const grant of grants[0].values as any[]) {
      expect(grant).toEqual({ mergeRecordId: RECORD_ID, userId: grant.userId, novelId: NOVEL, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET });
    }

    // The source is REMOVED - there is no unpublished row left behind.
    const [removed] = writesOf(db, "delete", "episodes");
    expect(removed.params).toEqual([SOURCE]);
    expect(writesOf(db, "update", "episodes")).toHaveLength(0);
    expect(db.store.sourceRow).toBeNull();

    // The audit row names who, why, when, and what the archive wrote and removed.
    const [audit] = writesOf(db, "insert", "packageMergeAuditLogs");
    expect(audit.values).toMatchObject({ mergeRecordId: RECORD_ID, action: "merged", actorAdminId: ADMIN, reason: "รวมแพ็กซ้ำอย่างเดียวกัน" });
    expect(JSON.parse(audit.values.safeMetadata)).toMatchObject({
      previewFingerprint: fingerprint,
      archive: { transferGrants: 3, mappingsRemoved: 0, sourceRowRemoved: true, snapshotSha256: snapshot.values.metadataSha256 },
    });

    // The snapshot is written before anything is removed, and the audit after.
    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "insert packageMergeRecords",
      "insert packageMergeSourceSnapshots",
      "insert packageMergeTransferGrants",
      "delete episodes",
      "insert packageMergeAuditLogs",
    ]);
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("removes the source's chapter mappings with the row, each recorded for undo", async () => {
    const { db, fingerprint } = await previewedWith({ mappings: [{ chapterEpisodeId: 61 }, { chapterEpisodeId: 62 }] });
    await executePackageMerge(mergeInput(fingerprint), ADMIN);

    expect(writesOf(db, "delete", "packageChapterMappings")[0].params).toEqual([SOURCE]);
    expect(db.store.mappings).toHaveLength(0);
    const [snapshot] = writesOf(db, "insert", "packageMergeSourceSnapshots");
    expect(JSON.parse(snapshot.values.dependentsJson).mappings).toEqual([
      [500, NOVEL, SOURCE, 61, 61, "episode_number_range", EPOCH],
      [501, NOVEL, SOURCE, 62, 62, "episode_number_range", EPOCH],
    ]);
    expect(JSON.parse(writesOf(db, "insert", "packageMergeAuditLogs")[0].values.safeMetadata).archive.mappingsRemoved).toBe(2);
  });

  it("takes the catalog's lock order: actor, novel, episode rows, merge records, then grants and entitlements", async () => {
    const { db, fingerprint } = await previewedFresh();
    await executePackageMerge(mergeInput(fingerprint), ADMIN);
    // The order in which LOCKS are taken. (A plain read to learn which novel
    // the episodes belong to precedes the novel lock; it takes no lock.)
    const lockOrder = db.reads.filter((read) => read.lock).map((read) => read.table);
    expect(lockOrder[0]).toBe("users");
    expect(lockOrder.indexOf("users")).toBeLessThan(lockOrder.indexOf("novels"));
    expect(lockOrder.indexOf("novels")).toBeLessThan(lockOrder.indexOf("episodes"));

    // Merge records before any grant or entitlement row - the order every
    // locking reader of both takes, so none can interleave into a deadlock.
    const recordsAt = lockOrder.indexOf("packageMergeRecords");
    for (const table of ["purchases", "episodePurchases", "adminGiftEntitlements", "orderItems"]) {
      expect(recordsAt, table).toBeLessThan(lockOrder.indexOf(table));
    }

    // Every read a decision is made on is a locking read; only the advisory
    // cart count, the label-only neighbour lookup and the final read of the
    // row this transaction itself just wrote stay plain.
    const DECISION_TABLES = [
      "packageChapterMappings", "workspaceEditorialEpisodeStages", "workspacePublishItems",
      "orderItems", "packageUpgrades", "orders", "purchases", "episodePurchases", "adminGiftEntitlements",
    ];
    for (const read of db.reads) {
      const decides =
        DECISION_TABLES.includes(read.table) ||
        (read.table === "packageMergeRecords" && read.columns === PARTICIPATION_COLUMNS) ||
        (read.table === "episodes" && (read.columns === PACK_ROW_COLUMNS || read.columns === FULL_ROW_COLUMNS));
      if (decides) expect(read.lock, `${read.table} ${read.columns}`).toBe(true);
    }
    expect(readsOf(db, "cartItems")[0].lock).toBe(false);
  });

  it("rejects a preview that moved - a reader bought the source after the preview", async () => {
    const { fingerprint } = await previewedFresh();
    const moved = world({ rows: { ...DEFAULT_ROWS, order: [...DEFAULT_ROWS.order!, [77, SOURCE]] } });
    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(moved.writes).toHaveLength(0);
  });

  it("rejects a fingerprint another administrator previewed", async () => {
    const { fingerprint } = await previewedFresh(100);
    const db = world();
    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(db.writes).toHaveLength(0);
  });

  it("re-reads the actor's CURRENT role under lock and refuses a demoted administrator before touching anything", async () => {
    const db = world({ actorRole: "user" });
    await expect(executePackageMerge(mergeInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code: "ACTOR_NOT_ADMIN" });
    expect(db.reads.map((read) => read.table)).toEqual(["users"]);
    expect(db.reads[0].lock).toBe(true);
    expect(db.writes).toHaveLength(0);
  });

  it("re-evaluates every rule under lock: a blocker refuses the merge", async () => {
    const db = world({ pendingOrderFor: SOURCE });
    await expect(executePackageMerge(mergeInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code: "PENDING_ORDERS" });
    expect(db.writes).toHaveLength(0);
  });

  it("is idempotent: the same merge arriving again returns the active record and writes nothing", async () => {
    const db = world({ mode: "archived" });
    const result = await executePackageMerge(mergeInput("0".repeat(64), { reason: "replay" }), ADMIN);
    expect(result.alreadyMerged).toBe(true);
    expect(result.record).toMatchObject({ id: RECORD_ID, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET, status: "active", archived: true });
    expect(db.writes).toHaveLength(0);
  });

  it("a chain is refused: an archived source and the active target can take part in no second merge", async () => {
    // The source is gone; merging it into a third package is not the same merge.
    let db = world({ mode: "archived" });
    await expect(executePackageMerge(mergeInput("0".repeat(64), { targetEpisodeId: THIRD }), ADMIN)).rejects.toMatchObject({ code: "SOURCE_MISSING" });
    expect(db.writes).toHaveLength(0);

    // TARGET is already the destination of an active merge.
    db = world({ mode: "archived" });
    await expect(executePackageMerge(mergeInput("0".repeat(64), { sourceEpisodeId: THIRD }), ADMIN)).rejects.toMatchObject({
      code: "TARGET_ALREADY_MERGED",
    });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses a wrong confirmation literal, the same episode twice, or a malformed fingerprint", async () => {
    const db = world();
    await expect(executePackageMerge(mergeInput("0".repeat(64), { confirmation: "YES" }), ADMIN)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await expect(executePackageMerge(mergeInput("0".repeat(64), { targetEpisodeId: SOURCE }), ADMIN)).rejects.toMatchObject({ code: "SAME_EPISODE" });
    await expect(executePackageMerge(mergeInput("not-a-hash"), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(db.writes).toHaveLength(0);
  });

  it("stops when the source row did not change under it, and nothing it wrote stands", async () => {
    const { fingerprint } = await previewedFresh();
    // The real database reports one row removed; zero means the row was not there to remove.
    const db = world({ affected: (table, kind) => (table === "episodes" && kind === "delete" ? 0 : 1) });
    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    // In the real database the whole transaction - record, snapshot and grants included - rolls back with it.
    expect(writesOf(db, "insert", "packageMergeAuditLogs")).toHaveLength(0);
  });

  it("stops when a mapping the archive was to remove was not there, and nothing it wrote stands", async () => {
    const { fingerprint } = await previewedWith({ mappings: [{ chapterEpisodeId: 61 }] });
    const db = world({ mappings: [{ chapterEpisodeId: 61 }], affected: (table, kind) => (table === "packageChapterMappings" && kind === "delete" ? 0 : 1) });
    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(writesOf(db, "insert", "packageMergeAuditLogs")).toHaveLength(0);
  });

  // A Writer Studio row that named the package between the proof and the
  // statement makes the database itself refuse the removal. The row is not
  // lost - the whole transaction rolls back - and the administrator is told
  // the same thing the proof would have said.
  it("reports a foreign key refusing the removal as the editorial-flow blocker, and writes no audit", async () => {
    const { fingerprint } = await previewedFresh();
    const db = world({ failWrite: ({ table, kind }) => (table === "episodes" && kind === "delete" ? foreignKeyRefusal() : undefined) });
    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "SOURCE_IN_EDITORIAL_FLOW" });
    expect(writesOf(db, "insert", "packageMergeAuditLogs")).toHaveLength(0);
  });

  // IPE-PACK-MERGE-01-R1: a checkout holding the merge record while it waits
  // for a row this transaction locked, or the other way round, is resolved by
  // the database as a deadlock victim - on either side. A victim merge must
  // come back on a fresh transaction (where it then finds the pending order
  // or the new owner that won the race), not surface as a database error.
  it("comes back on a fresh transaction when the database makes it a deadlock victim, and still writes once", async () => {
    let lockAttempts = 0;
    const db = world({ fail: ({ table }) => (table === "users" && lockAttempts++ === 0 ? deadlockVictim() : undefined) });
    const { fingerprint } = await previewWith();
    db.reset();
    const result = await executePackageMerge(mergeInput(fingerprint), ADMIN);
    expect(lockAttempts).toBe(2);
    expect(result.alreadyMerged).toBe(false);
    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "insert packageMergeRecords",
      "insert packageMergeSourceSnapshots",
      "insert packageMergeTransferGrants",
      "delete episodes",
      "insert packageMergeAuditLogs",
    ]);
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("does not retry an ordinary database failure", async () => {
    let lockAttempts = 0;
    const db = world({ fail: ({ table }) => (table === "users" ? (lockAttempts++, new Error("connection lost")) : undefined) });
    await expect(executePackageMerge(mergeInput("0".repeat(64)), ADMIN)).rejects.toThrow("connection lost");
    expect(lockAttempts).toBe(1);
    expect(db.writes).toHaveLength(0);
  });
});

// IPE-PACK-MERGE-03: the source row is removed, so the two real foreign keys
// onto it decide what may be archived at all.
describe("execute - what may be removed", () => {
  it.each([
    ["an editorial stage row", { stageRows: 1 }],
    ["a publish-run item", { publishRunRows: 1 }],
  ])("refuses a source that Writer Studio still names through %s", async (_, option) => {
    const db = world(option);
    const preview = await previewWith();
    expect(preview.canMerge).toBe(false);
    expect(preview.blockers.map((b) => b.code)).toEqual(["SOURCE_IN_EDITORIAL_FLOW"]);
    expect(preview.archive).toMatchObject(option);
    db.reset();
    await expect(executePackageMerge(mergeInput(preview.fingerprint!), ADMIN)).rejects.toMatchObject({ code: "SOURCE_IN_EDITORIAL_FLOW" });
    expect(db.writes).toHaveLength(0);
  });

  it("binds a Writer Studio row that appears after the preview into the fingerprint", async () => {
    const { fingerprint } = await previewedFresh();
    const db = world({ stageRows: 1 });
    const moved = await previewWith();
    expect(moved.fingerprint).not.toBe(fingerprint);
    db.reset();
    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "SOURCE_IN_EDITORIAL_FLOW" });
    expect(db.writes).toHaveLength(0);
  });

  it("still refuses a source mapped into another package as a chapter", async () => {
    const db = world({ sourceMappedAsChapter: true });
    expect((await previewWith()).blockers.map((b) => b.code)).toContain("UNSAFE_MAPPINGS");
  });
});

// IPE-PACK-MERGE-02: what the coverage calls for is decided here, under the
// locks, from the rows as they are now - never from the preview or the request.
describe("execute - the affirmations the coverage calls for", () => {
  const FIRST_35 = packContent().split("\n\n").slice(0, 35).join("\n\n");
  const RENUMBERED = packContent().replace(/^บทที่ (\d+)/gm, (_, number) => `บทที่ ${Number(number) + 9000}`);
  const EDITED = packContent().replace("เนื้อหาสำหรับการทดสอบ 455", "เนื้อหาที่แก้แล้ว 455");
  const EXPANDED = { sourceContent: FIRST_35, sourceEpisodeNumber: "451 - 485" };

  it("an expansion runs only with the expansion affirmed; the other affirmation does not stand in for it", async () => {
    const { db, fingerprint, coverage } = await previewedWith(EXPANDED);
    expect(coverage).toMatchObject({ mode: "expanded", requiresExpansionConfirmation: true, requiresContentConfirmation: false });

    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "EXPANSION_CONFIRMATION_REQUIRED" });
    await expect(executePackageMerge(mergeInput(fingerprint, { confirmContentChange: true }), ADMIN)).rejects.toMatchObject({
      code: "EXPANSION_CONFIRMATION_REQUIRED",
    });
    // Only the boolean true is an affirmation.
    await expect(executePackageMerge(mergeInput(fingerprint, { confirmExpansion: "true" as unknown as boolean }), ADMIN)).rejects.toMatchObject({
      code: "EXPANSION_CONFIRMATION_REQUIRED",
    });
    await expect(executePackageMerge(mergeInput(fingerprint, { confirmExpansion: 1 as unknown as boolean }), ADMIN)).rejects.toMatchObject({
      code: "EXPANSION_CONFIRMATION_REQUIRED",
    });
    expect(db.writes).toHaveLength(0);

    const result = await executePackageMerge(mergeInput(fingerprint, { confirmExpansion: true }), ADMIN);
    expect(result.alreadyMerged).toBe(false);
    // What was proven and what was affirmed travel with the record - numbers and counts only.
    expect(result.record.executedSummary).toMatchObject({
      coverage: { mode: "expanded", pairedChapters: 35, extraChapters: 15, changedChapters: [], changedCount: 0 },
      confirmations: { expansion: true, contentChange: false },
    });
    expect(writesOf(db, "insert", "packageMergeRecords")[0].values).toMatchObject({
      sourceContentSha256: sha256Text(FIRST_35),
      sourceEpisodeNumber: "451 - 485",
      previewFingerprint: fingerprint,
    });
    const [audit] = writesOf(db, "insert", "packageMergeAuditLogs");
    expect(JSON.parse(audit.values.safeMetadata)).toMatchObject({
      previewFingerprint: fingerprint,
      coverage: { mode: "expanded", pairedChapters: 35, extraChapters: 15, changedChapters: 0 },
      confirmations: { expansion: true, contentChange: false },
    });
    // The snapshot keeps the shorter text, not the target's.
    expect(writesOf(db, "insert", "packageMergeSourceSnapshots")[0].values).toMatchObject({ content: FIRST_35, contentSha256: sha256Text(FIRST_35) });
    expect(JSON.stringify(audit.values)).not.toContain("เนื้อหาสำหรับการทดสอบ");
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("edited prose under the same numbers runs only with the content change affirmed", async () => {
    const { db, fingerprint, coverage } = await previewedWith({ targetContent: EDITED });
    expect(coverage).toMatchObject({ mode: "same", requiresContentConfirmation: true, requiresExpansionConfirmation: false });

    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "CONTENT_CONFIRMATION_REQUIRED" });
    await expect(executePackageMerge(mergeInput(fingerprint, { confirmExpansion: true }), ADMIN)).rejects.toMatchObject({
      code: "CONTENT_CONFIRMATION_REQUIRED",
    });
    expect(db.writes).toHaveLength(0);

    const result = await executePackageMerge(mergeInput(fingerprint, { confirmContentChange: true }), ADMIN);
    // The record names the chapters whose prose differed when that was affirmed.
    expect(result.record.executedSummary).toMatchObject({
      coverage: { mode: "same", pairedChapters: 50, extraChapters: 0, changedChapters: ["455"], changedCount: 1 },
      confirmations: { expansion: false, contentChange: true },
    });
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("a renumbered duplicate calls for nothing beyond the acknowledgement", async () => {
    const { db, fingerprint, coverage } = await previewedWith({ sourceContent: RENUMBERED, sourceEpisodeNumber: "9451 - 9500" });
    expect(coverage).toMatchObject({ mode: "renumbered", requiresExpansionConfirmation: false, requiresContentConfirmation: false });
    expect(coverage?.matches[0]).toEqual({ source: "9451", target: "451", bodyEqual: true });

    const result = await executePackageMerge(mergeInput(fingerprint), ADMIN);
    expect(result.alreadyMerged).toBe(false);
    expect(result.record.executedSummary).toMatchObject({
      coverage: { mode: "renumbered", pairedChapters: 50, extraChapters: 0 },
      confirmations: { expansion: false, contentChange: false },
    });
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("what cannot be proven is refused with every affirmation given, and writes nothing", async () => {
    // Previewed as a sound expansion; by the execute an original chapter's text is gone from the target.
    const { fingerprint } = await previewedWith(EXPANDED);
    const db = world({ ...EXPANDED, targetContent: packContent().replace("เนื้อหาสำหรับการทดสอบ 462", "บทอื่นแทนที่") });
    const preview = await previewWith();
    expect(preview.canMerge).toBe(false);
    expect(preview.blockers.map((b) => b.code)).toEqual(["HEADING_MISMATCH"]);
    expect(preview.coverage).toMatchObject({ mode: "unverified", requiresExpansionConfirmation: false, requiresContentConfirmation: false });
    expect(preview.coverage?.matches.find((match) => match.source === "462")).toEqual({ source: "462", target: "462", bodyEqual: false });
    db.reset();

    // The old fingerprint and every affirmation: the blocker refuses before either counts.
    await expect(
      executePackageMerge(mergeInput(fingerprint, { confirmExpansion: true, confirmContentChange: true }), ADMIN)
    ).rejects.toMatchObject({ code: "HEADING_MISMATCH" });
    expect(db.writes).toHaveLength(0);
  });

  it("a preview that moved is reported as moved, whatever is or is not affirmed", async () => {
    // Seen as the same fifty chapters; by the execute the source holds thirty-five.
    const { fingerprint } = await previewedWith();
    for (const affirmed of [{}, { confirmExpansion: true }, { confirmExpansion: true, confirmContentChange: true }]) {
      const db = world(EXPANDED);
      await expect(executePackageMerge(mergeInput(fingerprint, affirmed), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
      expect(db.writes).toHaveLength(0);
    }
    // A sound preview of the expansion is not accepted on the strength of an older fingerprint either.
    const { fingerprint: expandedFingerprint } = await previewedWith(EXPANDED);
    const db = world();
    await expect(executePackageMerge(mergeInput(expandedFingerprint, { confirmExpansion: true }), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(db.writes).toHaveLength(0);
  });

  it("a replay of a request that already ran asks for no affirmation", async () => {
    // The retry of an expansion whose affirmation was, or was not, repeated: nothing is written either way.
    const db = world({ mode: "archived", ...EXPANDED, recordedSourceSha: sha256Text(FIRST_35), recordedSourceEpisodeNumber: "451 - 485" });
    const result = await executePackageMerge(mergeInput("0".repeat(64), { reason: "replay" }), ADMIN);
    expect(result.alreadyMerged).toBe(true);
    expect(result.record.status).toBe("active");
    expect(db.writes).toHaveLength(0);
  });
});

// IPE-PACK-MERGE-03: undo of a record whose source row was REMOVED.
describe("undo - an archived record", () => {
  const archived = (options: WorldOptions = {}) => world({ mode: "archived", ...options });

  it("restores the source exactly from its snapshot, puts its mappings back, removes only this merge's rights, and nothing else", async () => {
    const db = archived({ mappings: [{ chapterEpisodeId: 61 }, { chapterEpisodeId: 62 }] });
    const result = await undoPackageMerge(undoInput(), ADMIN);

    expect(result.record).toMatchObject({
      id: RECORD_ID,
      status: "undone",
      // The record is closed; its snapshot stays as history and names the original package.
      archived: true,
      sourceTitle: "แพ็กเก่า",
      transferGrants: 0,
      mergedBy: { actorAdminId: ADMIN },
      undoneBy: { actorAdminId: ADMIN, reason: "ยกเลิกเพราะรวมผิดแพ็ก" },
    });

    // The row comes back with its EXACT id, text, times, file handle and
    // publication state - every column from the snapshot, timestamps through
    // the database's own epochs.
    const [restored] = writesOf(db, "insert", "episodes");
    expect(Object.keys(restored.values)).toEqual([...METADATA_KEYS, "content"]);
    expect(restored.values).toMatchObject({
      id: SOURCE,
      novelId: NOVEL,
      episodeNumber: "9451 - 9500",
      title: "แพ็กเก่า",
      description: "รายละเอียดแพ็กเก่า",
      isFree: false,
      price: "9999.00",
      fileUrl: "r2p:episodes/10/170000000000-old-pack.pdf",
      fileSize: 2048,
      fileMimeType: "application/pdf",
      contentFormat: "plain_text",
      saleMode: "package",
      isPublished: true,
      draftProvenance: "untracked",
      wordCount: 5000,
      sortOrder: 3,
      content: packContent(),
    });
    // Timestamps are written as the stored epoch, never as a wall-clock of this process.
    expect(restored.values.publishedAt).toMatchObject({ queryChunks: expect.anything() });
    const rendered = JSON.stringify((restored.values.publishedAt as any).queryChunks);
    expect(rendered).toContain(String(EPOCH));

    // Its mappings come back with the ids they had.
    const [mappings] = writesOf(db, "insert", "packageChapterMappings");
    expect((mappings.values as any[]).map((row) => [row.id, row.packageEpisodeId, row.chapterEpisodeId])).toEqual([[500, SOURCE, 61], [501, SOURCE, 62]]);

    // Exactly this merge's transfer rights - by the merge's own id.
    expect(writesOf(db, "delete", "packageMergeTransferGrants")[0].params).toEqual([RECORD_ID]);
    expect(db.store.grants).toHaveLength(0);

    const [closed] = writesOf(db, "update", "packageMergeRecords");
    expect(closed.values).toMatchObject({ status: "undone" });
    expect(closed.params).toEqual([RECORD_ID, "active"]);

    const [audit] = writesOf(db, "insert", "packageMergeAuditLogs");
    expect(audit.values).toMatchObject({ mergeRecordId: RECORD_ID, action: "undone", actorAdminId: ADMIN, reason: "ยกเลิกเพราะรวมผิดแพ็ก" });
    expect(JSON.parse(audit.values.safeMetadata).archive).toEqual({ restoredFromSnapshot: true, transferGrantsRemoved: 3, mappingsRestored: 2 });

    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "insert episodes",
      "insert packageChapterMappings",
      "delete packageMergeTransferGrants",
      "update packageMergeRecords",
      "insert packageMergeAuditLogs",
    ]);
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("stamps the first-published marker only when the restored row never had one", async () => {
    // A legacy row may carry no marker. It comes back on sale, so it gets one -
    // the rule of every publish path, and of the undo of a soft merge.
    const db = archived({ sourceRow: { firstPublishedAt: null, firstPublishedAtEpoch: null } });
    await undoPackageMerge(undoInput(), ADMIN);
    const [restored] = writesOf(db, "insert", "episodes");
    expect(restored.values).toMatchObject({ id: SOURCE, isPublished: true });
    expect(JSON.stringify((restored.values.firstPublishedAt as any).queryChunks)).toMatch(/now\(\)/i);
  });

  it("refuses, with nothing written, when the database itself rejects the restored row", async () => {
    // The novel of the package is gone, so the insert meets a real foreign key.
    // No right is withdrawn and the record stays exactly as it was.
    const db = archived({ failWrite: ({ table, kind }) => (table === "episodes" && kind === "insert" ? foreignKeyRefusal() : undefined) });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_UNSAFE" });
    expect(db.store.grants).toHaveLength(3);
    expect(db.store.record.status).toBe("active");
  });

  it("keeps a direct purchase of the target made after the merge", async () => {
    // A reader who bought the target AFTER the archive holds a real entitlement; it carries no merge id and is never touched.
    const db = archived({ laterTargetBuyer: 77 });
    await undoPackageMerge(undoInput(), ADMIN);
    expect(writesOf(db, "delete", "purchases")).toHaveLength(0);
    expect(writesOf(db, "delete", "episodePurchases")).toHaveLength(0);
    expect(writesOf(db, "delete", "adminGiftEntitlements")).toHaveLength(0);
    expect(writesOf(db, "delete", "packageMergeTransferGrants")[0].params).toEqual([RECORD_ID]);
    expectNothingWrittenOutsideTheMerge(db);
  });

  it.each([
    ["the metadata no longer hashes to itself", { damage: "metadata" }],
    ["the text no longer hashes to itself", { damage: "content" }],
    ["the dependents no longer hash to themselves", { damage: "dependents" }],
    ["the snapshot describes another episode id", { damage: "id" }],
    ["the text disagrees with the record's own hash", { damage: "record" }],
  ])("refuses, and writes nothing, when %s", async (_, option) => {
    const db = archived(option);
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_SNAPSHOT_DAMAGED" });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses when another episodes row has taken the source's exact id", async () => {
    const db = archived({ idReused: true });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_ID_REUSED" });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses when another episode of the novel now carries the source's label", async () => {
    const db = archived({ labelReused: true });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_LABEL_REUSED" });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses when the target the readers were sent to is gone or no longer published", async () => {
    const db = archived({ targetPublished: false });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_UNSAFE" });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses when another active merge has formed on either package", async () => {
    const db = archived({ otherActiveLinks: [{ id: 901, sourceEpisodeId: TARGET, targetEpisodeId: THIRD }] });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_UNSAFE" });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses a record that is not active, that does not exist, or a demoted actor", async () => {
    let db = world({ mode: "undone" });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "RECORD_NOT_ACTIVE" });
    expect(db.writes).toHaveLength(0);

    // No merge ever happened on this database.
    db = world();
    await expect(undoPackageMerge(undoInput({ mergeRecordId: 12345 }), ADMIN)).rejects.toMatchObject({ code: "RECORD_NOT_FOUND" });
    expect(db.writes).toHaveLength(0);

    db = archived({ actorRole: "user" });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "ACTOR_NOT_ADMIN" });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses without the explicit confirmation", async () => {
    const db = archived();
    await expect(undoPackageMerge(undoInput({ confirmation: "UNDO" }), ADMIN)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect(db.writes).toHaveLength(0);
  });

  it("comes back on a fresh transaction when the database makes it a deadlock victim, and still writes once", async () => {
    let lockAttempts = 0;
    const db = archived({ fail: ({ table }) => (table === "users" && lockAttempts++ === 0 ? deadlockVictim() : undefined) });
    const result = await undoPackageMerge(undoInput(), ADMIN);
    expect(lockAttempts).toBe(2);
    expect(result.record.status).toBe("undone");
    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "insert episodes",
      "delete packageMergeTransferGrants",
      "update packageMergeRecords",
      "insert packageMergeAuditLogs",
    ]);
    expectNothingWrittenOutsideTheMerge(db);
  });

  // A merge can be made, undone and made again. The second archive writes a
  // new record and a new snapshot; the rights of the first are long gone.
  it("leaves the record ready to be merged again", async () => {
    const db = archived();
    await undoPackageMerge(undoInput(), ADMIN);
    expect(db.store.sourceRow).toMatchObject({ id: SOURCE, isPublished: true, episodeNumber: "9451 - 9500" });
    expect(db.store.record.status).toBe("undone");
  });
});

// A soft merge - made before 0087 - is undone exactly as it always was: its
// row is still in the catalog, unpublished, and it is republished in place.
describe("undo - a soft record that was never converted", () => {
  const soft = (options: WorldOptions = {}) => world({ mode: "soft", ...options });

  it("restores the source exactly as it was and closes the record; nothing else is written", async () => {
    // The record this world holds was merged before IPE-PACK-MERGE-02: its
    // summary says nothing about chapters, and it is undone all the same.
    const db = soft();
    const result = await undoPackageMerge(undoInput(), ADMIN);

    expect(result.record).toMatchObject({
      id: RECORD_ID,
      status: "undone",
      archived: false,
      sourceTitle: null,
      mergedBy: { actorAdminId: ADMIN },
      undoneBy: { actorAdminId: ADMIN, reason: "ยกเลิกเพราะรวมผิดแพ็ก" },
      // Passed through as it was written, with nothing added to it.
      executedSummary: { ownership: { newRights: 3 } },
    });

    const [restore] = writesOf(db, "update", "episodes");
    expect(restore.values).toMatchObject({ isPublished: true });
    // The first-published marker is kept, and stamped only if a legacy row never got one.
    expect(restore.values?.firstPublishedAt).toBeDefined();
    expect(restore.params).toEqual([SOURCE, false]);
    // publishedAt is not touched: the row keeps the dates it was retired with.
    expect(Object.keys(restore.values ?? {}).sort()).toEqual(["firstPublishedAt", "isPublished"]);
    expect(writesOf(db, "insert", "episodes")).toHaveLength(0);
    expect(writesOf(db, "delete", "packageMergeTransferGrants")).toHaveLength(0);

    const [closed] = writesOf(db, "update", "packageMergeRecords");
    expect(closed.values).toMatchObject({ status: "undone" });
    expect(closed.params).toEqual([RECORD_ID, "active"]);

    const [audit] = writesOf(db, "insert", "packageMergeAuditLogs");
    expect(audit.values).toMatchObject({ mergeRecordId: RECORD_ID, action: "undone", actorAdminId: ADMIN, reason: "ยกเลิกเพราะรวมผิดแพ็ก" });
    expect(JSON.parse(audit.values.safeMetadata).archive).toEqual({ restoredFromSnapshot: false, transferGrantsRemoved: 0, mappingsRestored: 0 });

    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "update episodes",
      "update packageMergeRecords",
      "insert packageMergeAuditLogs",
    ]);
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("refuses when the archived source is no longer exactly what was retired", async () => {
    // edited behind the guard: the text no longer hashes to what was retired
    let db = soft({ recordedSourceSha: "0".repeat(64) });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_UNSAFE" });
    expect(db.writes).toHaveLength(0);

    // relabelled behind the guard
    db = soft({ sourceEpisodeNumber: "451 - 500", recordedSourceEpisodeNumber: "9451 - 9500" });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_UNSAFE" });
    expect(db.writes).toHaveLength(0);
  });

  // IPE-PACK-MERGE-02: an expansion gives source owners chapters they never
  // bought; undo takes the link away and gives them back exactly their own
  // package. The proof is the same as for any merge - the archived source is
  // still what was retired - and nothing about the coverage is re-decided.
  it("undoes an expansion the same way, on the same proof", async () => {
    const first35 = packContent().split("\n\n").slice(0, 35).join("\n\n");
    const db = soft({
      sourceEpisodeNumber: "451 - 485",
      recordedSourceEpisodeNumber: "451 - 485",
      sourceContent: first35,
      recordedSourceSha: sha256Text(first35),
    });
    const result = await undoPackageMerge(undoInput(), ADMIN);
    expect(result.record.status).toBe("undone");
    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "update episodes",
      "update packageMergeRecords",
      "insert packageMergeAuditLogs",
    ]);
    expect(writesOf(db, "update", "episodes")[0].params).toEqual([SOURCE, false]);
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("comes back on a fresh transaction when the database makes it a deadlock victim, and still writes once", async () => {
    let lockAttempts = 0;
    const db = soft({ fail: ({ table }) => (table === "users" && lockAttempts++ === 0 ? deadlockVictim() : undefined) });
    const result = await undoPackageMerge(undoInput(), ADMIN);
    expect(lockAttempts).toBe(2);
    expect(result.record.status).toBe("undone");
    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "update episodes",
      "update packageMergeRecords",
      "insert packageMergeAuditLogs",
    ]);
    expectNothingWrittenOutsideTheMerge(db);
  });
});

// IPE-PACK-MERGE-03: a soft merge is turned into a physical archive, one
// record at a time, on a preview of the rows as they are now.
describe("convert - a soft record into a physical archive", () => {
  const soft = (options: WorldOptions = {}) => world({ mode: "soft", ...options });

  it("previews the conversion of a sound soft merge: the same proof, the same rules, the same affirmations", async () => {
    const db = soft();
    const preview = await previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, ADMIN);
    expect(preview).toMatchObject({
      canConvert: true,
      alreadyArchived: false,
      confirmation: CONVERT_CONFIRMATION,
      blockers: [],
      source: { id: SOURCE, episodeNumber: "9451 - 9500", isPublished: false },
      target: { id: TARGET, episodeNumber: "451 - 500", isPublished: true },
      ownership: { newRights: 3 },
      archive: { mappingsRemoved: 0, stageRows: 0, publishRunRows: 0 },
    });
    expect(preview.coverage).toMatchObject({ mode: "same", requiresExpansionConfirmation: false, requiresContentConfirmation: false });
    expect(preview.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    // Read-only and lock-free; it is bound to the administrator who saw it.
    expect(db.reads.some((read) => read.lock)).toBe(false);
    expect(db.writes).toHaveLength(0);
    const other = await previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, 100);
    expect(other.fingerprint).not.toBe(preview.fingerprint);
  });

  it("archives the soft record on its preview: snapshot, rights, mappings, the row - and a 'converted' audit beside the 'merged' one", async () => {
    const db = soft({ mappings: [{ chapterEpisodeId: 61 }] });
    const { fingerprint } = await previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, ADMIN);
    db.reset();
    const result = await convertPackageMerge(convertInput(fingerprint), ADMIN);

    expect(result.alreadyConverted).toBe(false);
    expect(result.record).toMatchObject({
      id: RECORD_ID,
      status: "active",
      archived: true,
      sourceTitle: "แพ็กเก่า",
      transferGrants: 3,
      // The record keeps what its merge wrote; the conversion is a second entry in the trail.
      executedSummary: { ownership: { newRights: 3 } },
      mergedBy: { actorAdminId: ADMIN },
      convertedBy: { actorAdminId: ADMIN, reason: "แปลงการรวมเดิมเป็นเก็บถาวร" },
    });

    const [snapshot] = writesOf(db, "insert", "packageMergeSourceSnapshots");
    // The row is archived as it stands (unpublished, as the soft merge left it), and undo gives it back ON SALE.
    expect(JSON.parse(snapshot.values.metadataJson)).toMatchObject({ id: SOURCE, isPublished: 0 });
    expect(snapshot.values).toMatchObject({ mergeRecordId: RECORD_ID, content: packContent(), contentSha256: CONTENT_SHA, restoreIsPublished: true });
    expect(writesOf(db, "insert", "packageMergeTransferGrants")[0].values).toHaveLength(3);
    expect(writesOf(db, "delete", "packageChapterMappings")[0].params).toEqual([SOURCE]);
    expect(writesOf(db, "delete", "episodes")[0].params).toEqual([SOURCE]);
    expect(writesOf(db, "update", "episodes")).toHaveLength(0);
    expect(writesOf(db, "update", "packageMergeRecords")).toHaveLength(0);

    const [audit] = writesOf(db, "insert", "packageMergeAuditLogs");
    expect(audit.values).toMatchObject({ mergeRecordId: RECORD_ID, action: "converted", actorAdminId: ADMIN, reason: "แปลงการรวมเดิมเป็นเก็บถาวร" });
    expect(JSON.parse(audit.values.safeMetadata)).toMatchObject({
      previewFingerprint: fingerprint,
      archive: { transferGrants: 3, mappingsRemoved: 1, sourceRowRemoved: true },
    });

    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "insert packageMergeSourceSnapshots",
      "insert packageMergeTransferGrants",
      "delete packageChapterMappings",
      "delete episodes",
      "insert packageMergeAuditLogs",
    ]);
    expectNothingWrittenOutsideTheMerge(db);
    // The record it leaves behind is the same shape execute leaves.
    expect(db.store.sourceRow).toBeNull();
    expect(db.store.snapshot).not.toBeNull();
  });

  it("undoes like any archived record: the row returns published, with its mappings", async () => {
    const db = soft({ mappings: [{ chapterEpisodeId: 61 }] });
    const { fingerprint } = await previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, ADMIN);
    await convertPackageMerge(convertInput(fingerprint), ADMIN);
    db.reset();
    await undoPackageMerge(undoInput(), ADMIN);
    const [restored] = writesOf(db, "insert", "episodes");
    expect(restored.values).toMatchObject({ id: SOURCE, isPublished: true, content: packContent() });
    expect(writesOf(db, "insert", "packageChapterMappings")).toHaveLength(1);
    expect(writesOf(db, "delete", "packageMergeTransferGrants")[0].params).toEqual([RECORD_ID]);
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("is idempotent: a replay finds the snapshot and writes nothing", async () => {
    const db = world({ mode: "archived" });
    const result = await convertPackageMerge(convertInput("0".repeat(64)), ADMIN);
    expect(result.alreadyConverted).toBe(true);
    expect(result.record).toMatchObject({ id: RECORD_ID, status: "active", archived: true });
    expect(db.writes).toHaveLength(0);
    const preview = await previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, ADMIN);
    expect(preview).toMatchObject({ alreadyArchived: true, canConvert: false, fingerprint: null });
  });

  it("refuses a stale preview - a reader bought the target after it", async () => {
    const softWorld = world({ mode: "soft" });
    const { fingerprint } = await previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, ADMIN);
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    // By the convert, a reader holds the target as well: the preview no
    // longer describes who would be granted, so it is not executed.
    const db = world({ mode: "soft", rows: { ...DEFAULT_ROWS, order: [...DEFAULT_ROWS.order!, [78, TARGET]] } });
    await expect(convertPackageMerge(convertInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(db.writes).toHaveLength(0);
    expect(softWorld.writes).toHaveLength(0);
  });

  it("refuses a preview another administrator saw, or a fingerprint from a merge preview", async () => {
    world({ mode: "soft" });
    const { fingerprint } = await previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, 100);
    const db = world({ mode: "soft" });
    await expect(convertPackageMerge(convertInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });

    const { fingerprint: mergeFingerprint } = await previewedFresh();
    expect(mergeFingerprint).toMatch(/^[a-f0-9]{64}$/);
    state.db = db;
    db.reset();
    await expect(convertPackageMerge(convertInput(mergeFingerprint), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses a soft merge whose source changed since it was merged", async () => {
    for (const option of [
      // edited behind the guard
      { recordedSourceSha: "0".repeat(64) },
      // relabelled behind the guard
      { sourceEpisodeNumber: "451 - 500", recordedSourceEpisodeNumber: "9451 - 9500" },
    ] as WorldOptions[]) {
      const db = soft(option);
      const preview = await previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, ADMIN);
      expect(preview.canConvert).toBe(false);
      expect(preview.blockers.map((b) => b.code)).toContain("SOURCE_CHANGED_SINCE_MERGE");
      await expect(convertPackageMerge(convertInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code: "SOURCE_CHANGED_SINCE_MERGE" });
      expect(db.writes).toHaveLength(0);
    }
  });

  it.each([
    ["a still-pending order", { pendingOrderFor: TARGET }, "PENDING_ORDERS"],
    ["a Writer Studio stage row", { stageRows: 1 }, "SOURCE_IN_EDITORIAL_FLOW"],
    ["a publish-run item", { publishRunRows: 1 }, "SOURCE_IN_EDITORIAL_FLOW"],
  ])("refuses to archive the soft record during %s", async (_, option, code) => {
    const db = soft(option);
    expect((await previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, ADMIN)).blockers.map((b) => b.code)).toContain(code);
    await expect(convertPackageMerge(convertInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses a record that is undone, unknown, or a demoted actor", async () => {
    let db = world({ mode: "undone" });
    await expect(previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, ADMIN)).rejects.toMatchObject({ code: "RECORD_NOT_ACTIVE" });
    await expect(convertPackageMerge(convertInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code: "RECORD_NOT_ACTIVE" });

    db = world();
    await expect(previewConvertPackageMerge({ mergeRecordId: 12345 }, ADMIN)).rejects.toMatchObject({ code: "RECORD_NOT_FOUND" });
    await expect(convertPackageMerge(convertInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code: "RECORD_NOT_FOUND" });

    db = soft({ actorRole: "user" });
    await expect(convertPackageMerge(convertInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code: "ACTOR_NOT_ADMIN" });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses without the conversion's own literal, or with the merge's", async () => {
    const db = soft();
    await expect(convertPackageMerge(convertInput("0".repeat(64), { confirmation: MERGE_CONFIRMATION }), ADMIN)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await expect(convertPackageMerge(convertInput("0".repeat(64), { confirmation: UNDO_CONFIRMATION }), ADMIN)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect(db.writes).toHaveLength(0);
  });

  it("asks again for an affirmation the coverage calls for - never inherits the one the merge was given", async () => {
    const first35 = packContent().split("\n\n").slice(0, 35).join("\n\n");
    const db = soft({ sourceContent: first35, sourceEpisodeNumber: "451 - 485", recordedSourceEpisodeNumber: "451 - 485", recordedSourceSha: sha256Text(first35) });
    const { fingerprint, coverage } = await previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, ADMIN);
    expect(coverage).toMatchObject({ mode: "expanded", requiresExpansionConfirmation: true });
    await expect(convertPackageMerge(convertInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "EXPANSION_CONFIRMATION_REQUIRED" });
    expect(db.writes).toHaveLength(0);
    const result = await convertPackageMerge(convertInput(fingerprint, { confirmExpansion: true }), ADMIN);
    expect(result.alreadyConverted).toBe(false);
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("stops when the row did not change under it, and nothing it wrote stands", async () => {
    const db = soft({ affected: (table, kind) => (table === "episodes" && kind === "delete" ? 0 : 1) });
    const { fingerprint } = await previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, ADMIN);
    await expect(convertPackageMerge(convertInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(writesOf(db, "insert", "packageMergeAuditLogs")).toHaveLength(0);
  });
});

describe("history", () => {
  it("lists records newest first with who did what attached, scoped to a novel or an episode", async () => {
    // A merge was executed on this database, so its audit row exists.
    const db = world();
    await executePackageMerge(mergeInput((await previewWith()).fingerprint), ADMIN);

    db.reset();
    const history = await listPackageMergeHistory({ novelId: NOVEL });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      id: RECORD_ID,
      status: "active",
      archived: true,
      sourceTitle: "แพ็กเก่า",
      transferGrants: 3,
      mergedBy: { actorAdminId: ADMIN, reason: "รวมแพ็กซ้ำอย่างเดียวกัน" },
      // How the chapters were proven when it ran, with what was affirmed about them.
      executedSummary: { coverage: { mode: "same", pairedChapters: 50, extraChapters: 0, changedChapters: [] }, confirmations: { expansion: false, contentChange: false } },
    });
    expect(readsOf(db, "packageMergeRecords")[0].params).toEqual([NOVEL]);

    db.reset();
    await listPackageMergeHistory({ episodeId: TARGET });
    expect(readsOf(db, "packageMergeRecords")[0].params).toEqual([TARGET, TARGET]);
    expect(db.writes).toHaveLength(0);
  });

  it("names a soft record as not archived, and a converted one by who converted it", async () => {
    world({ mode: "soft" });
    const [softRecord] = await listPackageMergeHistory({ novelId: NOVEL });
    expect(softRecord).toMatchObject({ archived: false, sourceTitle: null, transferGrants: 0, convertedBy: null });

    world({ mode: "archived" });
    const [converted] = await listPackageMergeHistory({ novelId: NOVEL });
    expect(converted).toMatchObject({ archived: true, sourceTitle: "แพ็กเก่า", transferGrants: 3, convertedBy: { actorAdminId: 4 } });
  });

  it("every failure is a typed code, never a raw database message", async () => {
    state.db = null;
    await expect(executePackageMerge(mergeInput("0".repeat(64)), ADMIN)).rejects.toBeInstanceOf(PackageMergeError);
    await expect(executePackageMerge(mergeInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE" });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE" });
    await expect(convertPackageMerge(convertInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE" });
    await expect(previewConvertPackageMerge({ mergeRecordId: RECORD_ID }, ADMIN)).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE" });
  });

  // IPE-PACK-MERGE-01-R1: the history is the audit trail. An empty list here
  // would tell the administrator that no merge ever happened.
  it("is never an empty list because the database is unavailable", async () => {
    state.db = null;
    await expect(listPackageMergeHistory({ novelId: NOVEL })).rejects.toBeInstanceOf(PackageMergeError);
    await expect(listPackageMergeHistory({})).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE" });
  });

  it("reads a database that predates migration 0087 as holding no grants and no archived rows", async () => {
    // Before 0087 no grant or snapshot can exist; the history is still the audit trail.
    world({ mode: "soft", fail: ({ table }) => (table === "packageMergeTransferGrants" || table === "packageMergeSourceSnapshots" ? missingTableError() : undefined) });
    const [record] = await listPackageMergeHistory({ novelId: NOVEL });
    expect(record).toMatchObject({ status: "active", archived: false, transferGrants: 0 });
  });
});

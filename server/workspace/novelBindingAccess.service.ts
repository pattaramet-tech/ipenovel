import { and, eq, isNull, sql } from "drizzle-orm";
import {
  workspaceMembers,
  workspaceMigrationRegistry,
  workspaceNovels,
  workspaceReadOnlyBindings,
  workspaceWorkspaces,
} from "../../drizzle/schema";
import { requireWorkspacePlatformAdmin } from "./adminAccess";
import { buildInitialMigrationOwnership } from "./domain";
import {
  EditorialAccessError,
  resolveEditorialPluginAccess,
  type EditorialAccessDecision,
  type EditorialAccessPolicy,
  type EditorialEffectiveRole,
} from "./editorialAccess.service";

// IPE-PLUGIN-001E - the tenant boundary shared by the story-context and
// editorial-review services (Story Standards, Novel Memory, story data, the
// Editorial Issue Log and review Checkpoints).
//
// Two proofs, in this order:
//   1. the caller can see the workspace - platform admin on the
//      "workspace_route" policy (the Workspace back-office default, bit for
//      bit the gate every other workspace service uses), or the SAME
//      effective-role resolver the 001D editorial services use on a plugin
//      policy (owner via ownerUserId, else an ACTIVE workspaceMembers row),
//   2. the novel is ACTIVELY bound to that workspace (workspaceNovels.status
//      = 'active') - a paused/unlinked/foreign binding is indistinguishable
//      from a nonexistent one (no existence oracle).
//
// Returns the binding id (workspaceNovels.id): every IPE-PLUGIN-001E row is
// keyed by it, so tenant isolation rides on the binding itself.

export class WorkspaceNovelBindingError extends Error {
  constructor(
    readonly code: "DATABASE_UNAVAILABLE" | "NOVEL_NOT_FOUND",
    message: string
  ) {
    super(message);
    this.name = "WorkspaceNovelBindingError";
  }
}

export async function requireBoundWorkspaceNovel(
  db: any,
  input: {
    actorUserId: number;
    workspaceId: number;
    novelId: number;
    /** Set by server wiring only - never client input. Defaults to the admin gate. */
    accessPolicy?: EditorialAccessPolicy;
  }
): Promise<number> {
  const accessPolicy = input.accessPolicy ?? "workspace_route";
  if (accessPolicy !== "workspace_route") {
    const decision = await resolveEditorialPluginAccess(db, {
      actorUserId: input.actorUserId,
      workspaceId: input.workspaceId,
      policy: accessPolicy,
    });
    if (!decision.allowed) {
      // Member below the policy grade -> denied (EDIT_FORBIDDEN); no
      // effective membership -> NOT_FOUND, exactly like requireWorkItem in
      // the 001D services.
      if (decision.reason === "FORBIDDEN") throw new EditorialAccessError();
      throw new WorkspaceNovelBindingError(
        "NOVEL_NOT_FOUND",
        "Novel is not available in this Workspace."
      );
    }
  } else {
    await requireWorkspacePlatformAdmin(db, input.actorUserId);
  }

  const [binding] = await db
    .select({ id: workspaceNovels.id })
    .from(workspaceNovels)
    .where(
      and(
        eq(workspaceNovels.workspaceId, input.workspaceId),
        eq(workspaceNovels.novelId, input.novelId),
        eq(workspaceNovels.status, "active")
      )
    )
    .limit(1);
  if (!binding) {
    throw new WorkspaceNovelBindingError(
      "NOVEL_NOT_FOUND",
      "Novel is not available in this Workspace."
    );
  }
  return Number(binding.id);
}

/**
 * Per-novel mutex for every IPE-PLUGIN-001E write: the binding row is locked
 * FOR UPDATE for the whole transaction, so compare-and-swap on a document
 * version, issue idempotency/dedupe and the per-novel entry cap are all
 * decided under one serialized view. The binding is re-proved ACTIVE under
 * the lock - a binding paused between the access check and the write fails
 * closed instead of accepting the write.
 */
export async function lockActiveNovelBinding(tx: any, bindingId: number) {
  const [binding] = await tx
    .select({ id: workspaceNovels.id })
    .from(workspaceNovels)
    .where(and(eq(workspaceNovels.id, bindingId), eq(workspaceNovels.status, "active")))
    .for("update")
    .limit(1);
  if (!binding) {
    throw new WorkspaceNovelBindingError(
      "NOVEL_NOT_FOUND",
      "Novel is not available in this Workspace."
    );
  }
}

// ---------------------------------------------------------------------------
// IPE-PLUGIN-002D Workspace Binding - the writes on the binding itself.
//
// A binding (one workspace, one novel) is the row every editorial row of that
// novel in that workspace hangs on, so a bind and an unbind take their locks
// in the order the publish flow already uses (assertStageCreatorAuthorityLocked
// in publishLockOrder.ts): user row (the caller takes it), the binding pair,
// the workspace, the membership row - and then the novel row, where the
// publish flow continues. Two binding writes of one pair, a binding write and
// a publish of the same pair, and a binding write and a membership change are
// therefore serialized, never interleaved.
//
// A first bind finds no row to lock. The caller runs a binding write under
// READ COMMITTED, where the locking read below takes no gap lock: two first
// binds of one pair cannot deadlock on a gap, the second insert simply waits
// for the first and is refused by the unique index
// (workspaceNovels_workspace_novel_unique) - the writer that takes no lock at
// all (the website's bind) lands the same way.
//
// What a binding consists of is written here once: the binding row, its one
// synthetic source and the five migration-ownership rows. A row that exists
// again (unlinked, then bound again) keeps all of them.
// ---------------------------------------------------------------------------

export type WorkspaceNovelBindingStatus = "active" | "paused" | "unlinked";

export type LockedWorkspaceNovelBinding = {
  id: number;
  status: WorkspaceNovelBindingStatus;
  version: number;
};

export type LockedWorkspaceNovelPair = {
  workspaceId: number;
  novelId: number;
  /** null: the pair has no binding row, so a bind creates it. */
  binding: LockedWorkspaceNovelBinding | null;
};

/** The binding row of one pair, locked until the transaction ends - the first lock of a binding write. */
export async function lockWorkspaceNovelPair(
  tx: any,
  input: { workspaceId: number; novelId: number }
): Promise<LockedWorkspaceNovelPair> {
  const [row] = await tx
    .select({
      id: workspaceNovels.id,
      status: workspaceNovels.status,
      version: workspaceNovels.version,
    })
    .from(workspaceNovels)
    .where(
      and(
        eq(workspaceNovels.workspaceId, input.workspaceId),
        eq(workspaceNovels.novelId, input.novelId)
      )
    )
    .for("update")
    .limit(1);
  return {
    workspaceId: input.workspaceId,
    novelId: input.novelId,
    binding: row
      ? { id: Number(row.id), status: row.status as WorkspaceNovelBindingStatus, version: Number(row.version) }
      : null,
  };
}

/**
 * The workspace and the caller's membership row, locked for the rest of the
 * transaction, and whether the caller may change this workspace's bindings.
 * The role is resolved the way every plugin policy resolves it (the 001D
 * resolver: the owner by ownerUserId, else an ACTIVE membership row) and the
 * grade is the website's rule for binding a publication novel
 * (canBindPublicationNovel): owner or editor. Fail-closed like the resolver:
 * NOT_FOUND for a workspace that is missing, suspended or deleted and for an
 * actor without an effective membership, FORBIDDEN for a member below the
 * grade.
 */
export async function lockWorkspaceBindingAccess(
  tx: any,
  input: { workspaceId: number; actorUserId: number }
): Promise<EditorialAccessDecision> {
  const [workspace] = await tx
    .select({ ownerUserId: workspaceWorkspaces.ownerUserId })
    .from(workspaceWorkspaces)
    .where(
      and(
        eq(workspaceWorkspaces.id, input.workspaceId),
        eq(workspaceWorkspaces.status, "active"),
        isNull(workspaceWorkspaces.deletedAt)
      )
    )
    .for("update")
    .limit(1);
  if (!workspace) return { allowed: false, reason: "NOT_FOUND" };

  if (workspace.ownerUserId === input.actorUserId) {
    return { allowed: true, effectiveRole: "owner" };
  }

  const [member] = await tx
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, input.workspaceId),
        eq(workspaceMembers.userId, input.actorUserId),
        eq(workspaceMembers.status, "active")
      )
    )
    .for("update")
    .limit(1);
  if (!member) return { allowed: false, reason: "NOT_FOUND" };

  const role = member.role as EditorialEffectiveRole;
  if (role !== "owner" && role !== "editor") return { allowed: false, reason: "FORBIDDEN" };
  return { allowed: true, effectiveRole: role };
}

function bindingInsertId(result: any): number {
  const value = Number(result?.[0]?.insertId ?? result?.insertId);
  if (!Number.isInteger(value) || value <= 0) {
    throw new WorkspaceNovelBindingError("DATABASE_UNAVAILABLE", "Workspace novel binding was not persisted.");
  }
  return value;
}

export type ActivatedWorkspaceNovelBinding = {
  workspaceNovelId: number;
  /** true: the binding row did not exist and was created. */
  created: boolean;
  /** The status the row had under the lock; null when it was created. */
  previousStatus: WorkspaceNovelBindingStatus | null;
};

/**
 * Makes the pair ACTIVE - the state machine of the website's
 * bindPublicationNovel, on the row the caller holds: a new row is created with
 * its synthetic source and its migration ownership; an unlinked or paused row
 * is reactivated and keeps all of them; an active row is left as it is, so a
 * repeated bind writes nothing. Nothing else changes: not the novel, not a
 * draft, not a publish run.
 */
export async function activateWorkspaceNovelBinding(
  tx: any,
  pair: LockedWorkspaceNovelPair,
  input: { novelTitle: string; actorUserId: number }
): Promise<ActivatedWorkspaceNovelBinding> {
  if (pair.binding) {
    if (pair.binding.status !== "active") {
      await tx.update(workspaceNovels)
        .set({ status: "active", version: sql`${workspaceNovels.version} + 1` })
        .where(eq(workspaceNovels.id, pair.binding.id));
    }
    return {
      workspaceNovelId: pair.binding.id,
      created: false,
      previousStatus: pair.binding.status,
    };
  }

  const workspaceNovelId = bindingInsertId(
    await tx.insert(workspaceNovels).values({
      workspaceId: pair.workspaceId,
      novelId: pair.novelId,
      status: "active",
    })
  );
  await tx.insert(workspaceReadOnlyBindings).values({
    workspaceNovelId,
    sourceKind: "synthetic",
    sourceKey: `publication-novel:${pair.novelId}`,
    // displayName is a varchar(500); the website's sentence is kept for every title that fits it.
    displayName: `Synthetic source for ${input.novelTitle}`.slice(0, 500),
    role: "source",
    sequence: 1,
    status: "active",
  });
  await tx.insert(workspaceMigrationRegistry).values(
    buildInitialMigrationOwnership().map(entry => ({
      workspaceNovelId,
      capability: entry.capability,
      owner: entry.owner,
      cutoverEpoch: entry.cutoverEpoch,
      changedBy: input.actorUserId,
    }))
  );
  return { workspaceNovelId, created: true, previousStatus: null };
}

/** The binding state an unbind needs: the pair must be ACTIVELY bound. */
export class WorkspaceNovelNotBoundError extends Error {
  readonly code = "BINDING_NOT_ACTIVE" as const;

  constructor() {
    super("The novel is not actively bound to this Workspace.");
    this.name = "WorkspaceNovelNotBoundError";
  }
}

/**
 * Makes the pair UNLINKED - the website's unbindPublicationNovel, on the row
 * the caller holds. The row stays, with everything that hangs on it (the
 * editorial knowledge, the drafts, the checker runs); only the link is
 * closed, and binding the pair again reopens it.
 */
export async function unlinkWorkspaceNovelBinding(tx: any, pair: LockedWorkspaceNovelPair): Promise<void> {
  if (!pair.binding || pair.binding.status !== "active") throw new WorkspaceNovelNotBoundError();
  await tx.update(workspaceNovels)
    .set({ status: "unlinked", version: sql`${workspaceNovels.version} + 1` })
    .where(eq(workspaceNovels.id, pair.binding.id));
}

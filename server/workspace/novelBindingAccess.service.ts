import { and, eq } from "drizzle-orm";
import { workspaceNovels } from "../../drizzle/schema";
import { requireWorkspacePlatformAdmin } from "./adminAccess";
import {
  EditorialAccessError,
  resolveEditorialPluginAccess,
  type EditorialAccessPolicy,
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

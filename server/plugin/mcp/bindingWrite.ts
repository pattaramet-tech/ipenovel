import type { Novel } from "../../../drizzle/schema";
import * as db from "../../db";
import { decideCatalogNovelAccess } from "../../authz/catalogAccess";
import { isDuplicateKeyError, isTransactionDeadlock } from "../../helpers/databaseErrorClassifier";
// The binding itself is written by the Workspace module's own service - the
// same reuse as the 001D/001E tools (one definition of what a binding is, and
// of the lock order a binding write takes).
import {
  WorkspaceNovelNotBoundError,
  activateWorkspaceNovelBinding,
  lockWorkspaceBindingAccess,
  lockWorkspaceNovelPair,
  unlinkWorkspaceNovelBinding,
  type LockedWorkspaceNovelPair,
} from "../../workspace/novelBindingAccess.service";
import { accepted, CatalogDraftWriteError, type WriteIdentity } from "../catalogDraftWrite";
import { lockPluginCatalogNovel } from "../store";
import { catalogDraftPayloadSha256 } from "./catalogDraft";
import type {
  PluginWorkspaceBindingBindResult,
  PluginWorkspaceBindingUnbindResult,
  PluginWorkspaceBindingStatus,
} from "../contracts";
import type { WorkspaceBindingBindArgs, WorkspaceBindingUnbindArgs } from "./binding";

// ---------------------------------------------------------------------------
// IPE-PLUGIN-002D Workspace Binding - the two writes.
//
// A bind makes a catalog novel part of a Workspace's editorial scope; an
// unbind takes it out again. Every write is ONE transaction with a fixed
// order inside it:
//
//   authorization   two proofs, each decided on locked rows and never on the
//                   role a token was issued under:
//                     1. the Workspace - active, and the caller's effective
//                        role in it is owner or editor (the website's rule for
//                        binding, canBindPublicationNovel); anyone else is
//                        refused without learning whether the pair exists
//                     2. the novel - the catalog rule (an administrator: any
//                        novel; an author: only the novels they own; any other
//                        account: refused) - so nobody can move a novel that
//                        is not theirs into a Workspace, which is what keeps
//                        a binding from crossing accounts
//   idempotency     a ledger row for (account, client, tool, key) answers the
//                   call: same arguments -> the stored answer, no second
//                   write; different arguments -> IDEMPOTENCY_CONFLICT
//   mutation        the binding row's status, plus its ledger row, commit
//                   together
//
// The locks follow the publish flow's order (user row, binding pair,
// workspace, membership row, novel row), so a binding write and a publish of
// the same novel never wait on each other in opposite directions. The
// transaction runs at READ COMMITTED: a first bind's locking read of the pair
// then takes no gap lock, so two first binds cannot deadlock - one of them
// inserts, the other is refused by the unique index and runs again, finding
// the row. The unique index is the last line behind "no duplicate binding".
//
// Nothing here publishes, unpublishes, deletes or edits: not a novel, not an
// episode, not a draft. An unbind closes the link and leaves every row that
// hangs on it in place, exactly as the website's unbind does.
// ---------------------------------------------------------------------------

export type WorkspaceBindingPrincipal = { userId: number; clientId: string };

export type WorkspaceBindingWriteCode =
  /** The account has no catalog access at all - neither an administrator nor an author. */
  | "CATALOG_FORBIDDEN"
  /** The Workspace is not visible to the caller, or the novel does not exist or is not the caller's. */
  | "NOT_FOUND"
  /** The caller is a member of the Workspace, but below the role that changes its bindings (reviewer or viewer). */
  | "WORKSPACE_FORBIDDEN"
  /** This idempotency key was already used with different arguments. */
  | "IDEMPOTENCY_CONFLICT"
  /** unbind: the pair is not actively bound - never bound, paused, or already unlinked. */
  | "BINDING_NOT_ACTIVE";

export class WorkspaceBindingWriteError extends Error {
  constructor(
    readonly code: WorkspaceBindingWriteCode,
    message: string = code
  ) {
    super(message);
    this.name = "WorkspaceBindingWriteError";
  }
}

/**
 * How many times a binding write may run as a whole transaction. The first
 * run is the write; a second one only follows a refused insert or a deadlock,
 * and nothing of the failed run was committed.
 */
export const WORKSPACE_BINDING_WRITE_MAX_ATTEMPTS = 3;

/**
 * One-shot hook for the concurrent-binding regression, like publishLockBarrier
 * in the publish flow. Production leaves it unset. A test that sets it is
 * awaited once, right after the pair is locked and before anything else is
 * read, and the hook is cleared before the await, so a transaction that runs
 * again after a refused insert does not enter it twice.
 */
export const workspaceBindingWriteBarrier: {
  afterPairLock?: (tx: any) => Promise<void>;
} = {};

/** Everything the mutation step needs, all of it decided and locked by authorizedBindingWrite. */
type BindingWriteAccess = {
  tx: any;
  /** The actor's row as it is now - the catalog rule reads the role from here. */
  actor: { id: number; role: "user" | "author" | "admin" };
  pair: LockedWorkspaceNovelPair;
  novel: Novel;
};

function identityOf(
  capability: "workspace.binding.bind" | "workspace.binding.unbind",
  principal: WorkspaceBindingPrincipal,
  args: { idempotencyKey: string } & Record<string, unknown>
): WriteIdentity {
  return {
    principal,
    capability,
    idempotencyKey: args.idempotencyKey,
    payloadSha256: catalogDraftPayloadSha256(args),
  };
}

/**
 * The idempotency boundary of the 002C writes, with the binding tools' own
 * refusal: the ledger, the key form and the replay are the same ones, so a
 * key means the same thing for every plugin write.
 */
async function answerOnce<T extends PluginWorkspaceBindingBindResult | PluginWorkspaceBindingUnbindResult>(
  identity: WriteIdentity,
  access: { tx: any },
  write: () => Promise<T>
): Promise<T> {
  try {
    return await accepted(identity, access.tx, write);
  } catch (error) {
    if (error instanceof CatalogDraftWriteError && error.code === "IDEMPOTENCY_CONFLICT") {
      throw new WorkspaceBindingWriteError("IDEMPOTENCY_CONFLICT");
    }
    throw error;
  }
}

/**
 * Runs a binding write inside its transaction: the actor row, then the two
 * proofs in the publish lock order, then the write. A refusal is thrown
 * before the write runs, so nothing is written for a call that is refused.
 */
async function authorizedBindingWrite<T>(
  userId: number,
  target: { workspaceId: number; novelId: number },
  write: (access: BindingWriteAccess) => Promise<T>
): Promise<T> {
  const database = await db.getDb();
  if (!database) throw new Error("Database not available");
  for (let attempt = 1; attempt <= WORKSPACE_BINDING_WRITE_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await database.transaction(
        async (tx: any) => {
          // Authorization first, on the locked row: an account that lost its
          // role, or whose row is gone, is refused even for a key it used before.
          const actor = await db.lockUserRowForUpdate(userId, tx);
          if (!actor) throw new WorkspaceBindingWriteError("NOT_FOUND");
          // The account is a classified mutation subject - the ledger row is
          // keyed by it and a new binding's migration ownership names it.
          await db.assertAccountMergeClassifiedMutationAllowed(userId, tx);

          // Proof 1 - the Workspace. The pair is locked first, as the publish
          // flow locks it, so the two can only wait in one direction.
          const pair = await lockWorkspaceNovelPair(tx, target);
          const barrier = workspaceBindingWriteBarrier.afterPairLock;
          if (barrier) {
            workspaceBindingWriteBarrier.afterPairLock = undefined;
            await barrier(tx);
          }
          const access = await lockWorkspaceBindingAccess(tx, { workspaceId: target.workspaceId, actorUserId: userId });
          if (!access.allowed) {
            throw new WorkspaceBindingWriteError(access.reason === "FORBIDDEN" ? "WORKSPACE_FORBIDDEN" : "NOT_FOUND");
          }

          // Proof 2 - the novel, on the locked row. An account without any
          // catalog access is refused whatever id it sent; a novel outside the
          // caller's catalog scope is the same NOT_FOUND as one that does not exist.
          const novel = await lockPluginCatalogNovel(tx, target.novelId);
          const decision = decideCatalogNovelAccess(actor, novel ?? null);
          if (decision === "forbidden") throw new WorkspaceBindingWriteError("CATALOG_FORBIDDEN");
          if (decision !== "allow" || !novel) throw new WorkspaceBindingWriteError("NOT_FOUND");

          return await write({ tx, actor, pair, novel });
        },
        // A first bind finds no row to lock; without gap locks two such
        // transactions cannot block each other on a gap (see the module header).
        { isolationLevel: "read committed" }
      );
    } catch (error) {
      const retryable = isDuplicateKeyError(error) || isTransactionDeadlock(error);
      if (!retryable || attempt >= WORKSPACE_BINDING_WRITE_MAX_ATTEMPTS) throw error;
      // The pair was inserted by a writer that takes no lock (the website's
      // bind) between this run's read and its insert, or the engine picked
      // this transaction as a deadlock victim. Nothing committed: the whole
      // transaction runs again and now finds the row under its lock.
    }
  }
  throw new Error("Workspace binding write attempts exhausted without a result.");
}

// ---------------------------------------------------------------------------
// workspace.binding.bind
// ---------------------------------------------------------------------------

export async function bindWorkspaceNovel(
  principal: WorkspaceBindingPrincipal,
  args: WorkspaceBindingBindArgs
): Promise<PluginWorkspaceBindingBindResult> {
  const identity = identityOf("workspace.binding.bind", principal, args);
  const { workspaceId, novelId } = args;
  return authorizedBindingWrite(principal.userId, { workspaceId, novelId }, access =>
    answerOnce(identity, access, async () => {
      const applied = await activateWorkspaceNovelBinding(access.tx, access.pair, {
        novelTitle: access.novel.title,
        actorUserId: principal.userId,
      });
      return {
        workspaceId,
        novelId,
        workspaceNovelId: applied.workspaceNovelId,
        status: "active" as const,
        created: applied.created,
        previousStatus: (applied.previousStatus ?? "none") as PluginWorkspaceBindingStatus,
        replayed: false,
      };
    })
  );
}

// ---------------------------------------------------------------------------
// workspace.binding.unbind
// ---------------------------------------------------------------------------

export async function unbindWorkspaceNovel(
  principal: WorkspaceBindingPrincipal,
  args: WorkspaceBindingUnbindArgs
): Promise<PluginWorkspaceBindingUnbindResult> {
  const identity = identityOf("workspace.binding.unbind", principal, args);
  const { workspaceId, novelId } = args;
  return authorizedBindingWrite(principal.userId, { workspaceId, novelId }, access =>
    answerOnce(identity, access, async () => {
      try {
        await unlinkWorkspaceNovelBinding(access.tx, access.pair);
      } catch (error) {
        if (error instanceof WorkspaceNovelNotBoundError) throw new WorkspaceBindingWriteError("BINDING_NOT_ACTIVE");
        throw error;
      }
      return {
        workspaceId,
        novelId,
        workspaceNovelId: access.pair.binding!.id,
        status: "unlinked" as const,
        replayed: false,
      };
    })
  );
}

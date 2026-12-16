import { mapEditorialServiceError, type EditorialToolStatus } from "./handlers";
import {
  WorkspaceBindingWriteError,
  bindWorkspaceNovel,
  unbindWorkspaceNovel,
  type WorkspaceBindingPrincipal,
} from "./bindingWrite";
import { findPluginVisibleWorkspace, findPluginWorkspaceBinding, findPluginWorkspaceNovel } from "../store";
import type { PluginWorkspaceBindingResult } from "../contracts";
import type { WorkspaceBindingBindArgs, WorkspaceBindingGetArgs, WorkspaceBindingUnbindArgs } from "./binding";

/**
 * The three 002D tools behind an interface, so a handler can be tested with
 * fakes while the dispatch table stays the same shape as the earlier tools.
 * The arguments arrive already validated by the tool's strict schema.
 */
export type WorkspaceBindingToolDeps = {
  findVisibleWorkspace: typeof findPluginVisibleWorkspace;
  findWorkspaceBinding: typeof findPluginWorkspaceBinding;
  /** The novel of an ACTIVE binding only (IPE-PLUGIN-002D-R1) - the read model novel.get uses. */
  findWorkspaceNovel: typeof findPluginWorkspaceNovel;
  bindWorkspaceNovel: typeof bindWorkspaceNovel;
  unbindWorkspaceNovel: typeof unbindWorkspaceNovel;
};

export function defaultWorkspaceBindingToolDeps(): WorkspaceBindingToolDeps {
  return {
    findVisibleWorkspace: findPluginVisibleWorkspace,
    findWorkspaceBinding: findPluginWorkspaceBinding,
    findWorkspaceNovel: findPluginWorkspaceNovel,
    bindWorkspaceNovel,
    unbindWorkspaceNovel,
  };
}

/**
 * A refusal is mapped by CODE only - never a message, a row or a database
 * text. The write module's own errors carry a code; the mapping is the 002C
 * one: no catalog access or a role below the grade is a protocol denial, an
 * invisible Workspace and a novel outside the caller's scope are the same
 * NOT_FOUND, and everything else is an in-band conflict. Anything else is a
 * server error.
 */
export function mapWorkspaceBindingWriteError(error: unknown): EditorialToolStatus<never> {
  if (error instanceof WorkspaceBindingWriteError) {
    if (error.code === "NOT_FOUND") return { status: "not_found" };
    if (error.code === "CATALOG_FORBIDDEN" || error.code === "WORKSPACE_FORBIDDEN") {
      return { status: "denied", reason: error.code };
    }
    return { status: "conflict", code: error.code };
  }
  return mapEditorialServiceError(error);
}

async function answer<T>(run: () => Promise<T>): Promise<EditorialToolStatus<T>> {
  try {
    return { status: "ok", value: await run() };
  } catch (error) {
    return mapWorkspaceBindingWriteError(error);
  }
}

/**
 * workspace.binding.get: the status of one pair in a Workspace the caller can
 * see. A Workspace that is not visible is NOT_FOUND; a pair without a binding
 * row is the ordinary answer "none" (the novel is then not summarized: an
 * unbound novel is not the Workspace's to show).
 *
 * IPE-PLUGIN-002D-R1 - what a closed binding discloses. Only an ACTIVE
 * binding is the Workspace's to show, and only its answer carries the novel,
 * as the novel summary novel.get gives. For "paused" and "unlinked" the
 * answer is the binding's METADATA and novel is null: the novel is not even
 * looked up, so its title, slug and current status cannot reach the caller.
 */
/** What the read answers for a Workspace the caller cannot see. */
const NOT_VISIBLE = Symbol("not-visible");

export async function handleWorkspaceBindingGet(
  principal: { userId: number },
  args: WorkspaceBindingGetArgs,
  deps: WorkspaceBindingToolDeps
): Promise<EditorialToolStatus<PluginWorkspaceBindingResult>> {
  // Behind the same mapper as the writes, so a failed read is the fixed
  // in-band server error rather than a stack trace that reaches the route.
  const status = await answer(async () => {
    const workspace = await deps.findVisibleWorkspace(args.workspaceId, principal.userId);
    if (!workspace) return NOT_VISIBLE;
    const pair = { workspaceId: args.workspaceId, novelId: args.novelId };
    const binding = await deps.findWorkspaceBinding(args.workspaceId, args.novelId, principal.userId);
    if (!binding) {
      return { ...pair, workspaceNovelId: null, status: "none", version: null, novel: null } satisfies PluginWorkspaceBindingResult;
    }
    // A binding that is not active is closed: nothing of its novel is read.
    const novel = binding.status === "active" ? await deps.findWorkspaceNovel(args.workspaceId, args.novelId, principal.userId) : null;
    return {
      ...pair,
      workspaceNovelId: binding.workspaceNovelId,
      status: binding.status,
      version: binding.version,
      novel: novel
        ? {
            workspaceId: args.workspaceId,
            novelId: novel.novelId,
            title: novel.title,
            slug: novel.slug,
            publicationStatus: novel.publicationStatus,
            storyStatus: novel.storyStatus,
          }
        : null,
    } satisfies PluginWorkspaceBindingResult;
  });
  if (status.status === "ok" && status.value === NOT_VISIBLE) return { status: "not_found" };
  return status as EditorialToolStatus<PluginWorkspaceBindingResult>;
}

export async function handleWorkspaceBindingBind(
  principal: WorkspaceBindingPrincipal,
  args: WorkspaceBindingBindArgs,
  deps: WorkspaceBindingToolDeps
) {
  return answer(() => deps.bindWorkspaceNovel(principal, args));
}

export async function handleWorkspaceBindingUnbind(
  principal: WorkspaceBindingPrincipal,
  args: WorkspaceBindingUnbindArgs,
  deps: WorkspaceBindingToolDeps
) {
  return answer(() => deps.unbindWorkspaceNovel(principal, args));
}

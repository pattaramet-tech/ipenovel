import { z } from "zod";
import { intelligenceJsonSchema } from "./intelligence";
import { PLUGIN_WRITE_IDEMPOTENCY_KEY_SCHEMA } from "./catalogDraft";

// IPE-PLUGIN-002D: the strict tool arguments of the three Workspace Binding
// tools, and the JSON Schema tools/list advertises for them (DERIVED from the
// zod arguments, like every tool since 001E). Nothing here reads a database:
// the write module (workspaceBindingWrite.ts) proves access, replays or
// refuses, and then changes the binding inside one transaction.

const positiveInt = z.number().int().positive();

const visibleWorkspaceId = positiveInt.describe("The Workspace: workspaceId from workspace.list / workspace.get.");

const managedWorkspaceId = positiveInt.describe(
  "The Workspace: workspaceId from workspace.list / workspace.get. To change its bindings you must be its owner or one of its editors."
);

const catalogNovelId = positiveInt.describe(
  "The catalog novel: novelId from catalog.novel.list / catalog.novel.get, or the novelId catalog.novel.create_draft returned."
);

export const WorkspaceBindingGetArgsSchema = z
  .object({ workspaceId: visibleWorkspaceId, novelId: catalogNovelId })
  .strict();
export type WorkspaceBindingGetArgs = z.infer<typeof WorkspaceBindingGetArgsSchema>;

export const WorkspaceBindingBindArgsSchema = z
  .object({
    workspaceId: managedWorkspaceId,
    novelId: catalogNovelId,
    idempotencyKey: PLUGIN_WRITE_IDEMPOTENCY_KEY_SCHEMA,
  })
  .strict();
export type WorkspaceBindingBindArgs = z.infer<typeof WorkspaceBindingBindArgsSchema>;

export const WorkspaceBindingUnbindArgsSchema = z
  .object({
    workspaceId: managedWorkspaceId,
    novelId: catalogNovelId,
    idempotencyKey: PLUGIN_WRITE_IDEMPOTENCY_KEY_SCHEMA,
  })
  .strict();
export type WorkspaceBindingUnbindArgs = z.infer<typeof WorkspaceBindingUnbindArgsSchema>;

export const WORKSPACE_BINDING_TOOL_SCHEMAS = {
  "workspace.binding.get": WorkspaceBindingGetArgsSchema,
  "workspace.binding.bind": WorkspaceBindingBindArgsSchema,
  "workspace.binding.unbind": WorkspaceBindingUnbindArgsSchema,
} as const satisfies Record<string, z.ZodType>;

export type WorkspaceBindingCapability = keyof typeof WORKSPACE_BINDING_TOOL_SCHEMAS;

/** The two binding writes - the tools whose refusals leave an audit record. */
export const WORKSPACE_BINDING_WRITE_CAPABILITIES = ["workspace.binding.bind", "workspace.binding.unbind"] as const;

/** tools/list inputSchema of the 002D tools - the same derivation as the earlier tools. */
export const WORKSPACE_BINDING_TOOL_JSON_SCHEMAS = Object.fromEntries(
  Object.entries(WORKSPACE_BINDING_TOOL_SCHEMAS).map(([capability, schema]) => [
    capability,
    intelligenceJsonSchema(schema),
  ])
) as Record<WorkspaceBindingCapability, Record<string, unknown>>;

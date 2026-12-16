import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PLUGIN_CAPABILITIES,
  PLUGIN_PERMISSION_SCOPES,
  PLUGIN_V1_ENABLED_CAPABILITIES,
} from "./controlPlane";
import { PLUGIN_ROUTE_PATHS } from "./oauth/routes";

const PLUGIN_DIR = path.resolve(process.cwd(), "server/plugin");

function productionPluginSources(): string[] {
  const collected: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) collected.push(full);
    }
  };
  walk(PLUGIN_DIR);
  return collected;
}

describe("plugin namespace isolation boundary", () => {
  it("imports workspace surface ONLY via the mandated .service reuse (IPE-PLUGIN-001D); never NQA, shared routers, or client surfaces", () => {
    // IPE-PLUGIN-001D authorization: the draft/checker tools MUST reuse the
    // real Workspace services verbatim, so `server/workspace/<name>.service`
    // imports are the single allowed workspace surface. Every other
    // workspace import (domain helpers, internals, router, tests) stays
    // banned, as do NQA, the shared router, and all client surfaces.
    const workspaceImport = /from\s+["'][^"']*workspace[^"']*["']/gi;
    const allowedWorkspaceImport = /from\s+["']\.\.\/\.\.\/workspace\/[a-zA-Z0-9]+\.service["']/;
    const forbiddenImportPatterns = [
      /from\s+["'][^"']*nqa[^"']*["']/i,
      /from\s+["'][^"']*routers?["']/i,
      /from\s+["'][^"']*client\/[^"']*["']/i,
      /from\s+["'][^"']*googleDocs/i,
    ];

    for (const file of productionPluginSources()) {
      const source = fs.readFileSync(file, "utf8");
      for (const match of source.matchAll(workspaceImport)) {
        expect(
          allowedWorkspaceImport.test(match[0]),
          `workspace import outside the mandated .service reuse in ${path.relative(PLUGIN_DIR, file)}: ${match[0]}`
        ).toBe(true);
      }
      for (const pattern of forbiddenImportPatterns) {
        expect(
          pattern.test(source),
          `forbidden import/dependency in ${path.relative(PLUGIN_DIR, file)}: ${pattern}`
        ).toBe(false);
      }
    }
  });

  it("registers no HTTP listener and never constructs its own app", () => {
    const forbiddenPatterns = [
      /\.listen\s*\(/,
      /\bexpress\s*\(\s*\)/,
      /\bcreateServer\s*\(/,
    ];
    for (const file of productionPluginSources()) {
      const source = fs.readFileSync(file, "utf8");
      for (const pattern of forbiddenPatterns) {
        expect(
          pattern.test(source),
          `forbidden listener/app construction in ${path.relative(PLUGIN_DIR, file)}: ${pattern}`
        ).toBe(false);
      }
    }
  });

  it("registers route handlers only inside the routes module", () => {
    const routesFile = path.join(PLUGIN_DIR, "oauth", "routes.ts");
    for (const file of productionPluginSources()) {
      if (path.resolve(file) === path.resolve(routesFile)) continue;
      const source = fs.readFileSync(file, "utf8");
      expect(
        /\bapp\.(?:get|post|put|patch|delete)\s*\(/.test(source),
        `route registration outside routes.ts: ${path.relative(PLUGIN_DIR, file)}`
      ).toBe(false);
    }
  });
});

describe("plugin read-only HTTP surface lock", () => {
  // R4A adds the two URLs of the RFC 9728 protected-resource document: the
  // path-aware one of the MCP endpoint and the root one.
  it("exposes exactly the eight expected paths", () => {
    expect([...PLUGIN_ROUTE_PATHS].sort()).toEqual(
      [
        "/api/plugin/oauth/authorize",
        "/api/plugin/oauth/authorize/consent",
        "/api/plugin/oauth/token",
        "/api/plugin/oauth/revoke",
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/api/plugin/mcp",
        "/api/plugin/mcp",
      ].sort()
    );
  });

  it("registers no /api/plugin path outside that inventory", () => {
    const routesFile = path.join(PLUGIN_DIR, "oauth", "routes.ts");
    const source = fs.readFileSync(routesFile, "utf8");
    const registered = /app\.(?:get|post)\(\s*(\w+)/g;
    const names = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = registered.exec(source)) !== null) {
      names.add(match[1]);
    }
    // Every app.get/app.post target must be one of the inventory constants.
    const allowedConstants = new Set([
      "PLUGIN_OAUTH_AUTHORIZE_PATH",
      "PLUGIN_OAUTH_CONSENT_PATH",
      "PLUGIN_OAUTH_TOKEN_PATH",
      "PLUGIN_OAUTH_REVOKE_PATH",
      "PLUGIN_WELL_KNOWN_PATH",
      "PLUGIN_PROTECTED_RESOURCE_WELL_KNOWN_PATH",
      "PLUGIN_PROTECTED_RESOURCE_MCP_PATH",
      "PLUGIN_MCP_PATH",
    ]);
    for (const name of names) {
      expect(allowedConstants.has(name), `unexpected route constant: ${name}`).toBe(true);
    }
    expect(names.size).toBe(8);
  });

  it("keeps the capability registry at exactly the forty-one tools (identity + tenant reads + 001D slice + 001E intelligence + 002B catalog reads + 002C catalog drafts + 002D workspace binding)", () => {
    expect([...Object.keys(PLUGIN_CAPABILITIES)].sort()).toEqual(
      [
        "catalog.category.list",
        "catalog.episode.batch_create_drafts",
        "catalog.episode.create_draft",
        "catalog.episode.get",
        "catalog.episode.list",
        "catalog.episode.read",
        "catalog.episode.scan",
        "catalog.episode.update_draft",
        "catalog.novel.create_draft",
        "catalog.novel.get",
        "catalog.novel.list",
        "catalog.novel.update_draft",
        "checker.get",
        "checker.run",
        "chapter.get",
        "chapter.list",
        "chapter.read",
        "continuity.scan",
        "draft.edit",
        "draft.get",
        "identity.whoami",
        "issue.list",
        "issue.log",
        "issue.update",
        "novel.get",
        "novel.list",
        "novel_memory.get",
        "novel_memory.set",
        "pack.get",
        "pack.list",
        "review_checkpoint.get",
        "review_checkpoint.set",
        "story_data.list",
        "story_data.upsert",
        "story_standards.get",
        "story_standards.set",
        "workspace.binding.bind",
        "workspace.binding.get",
        "workspace.binding.unbind",
        "workspace.get",
        "workspace.list",
      ].sort()
    );
    expect([...PLUGIN_V1_ENABLED_CAPABILITIES].sort()).toEqual([
      ...Object.keys(PLUGIN_CAPABILITIES),
    ].sort());
    for (const [name, definition] of Object.entries(PLUGIN_CAPABILITIES)) {
      expect(["READ_ONLY", "MUTATION"], name).toContain(definition.effect);
      expect(PLUGIN_PERMISSION_SCOPES, name).toContain(definition.requiredScope);
    }
  });

  it("keeps the mutation surface at exactly the two 001D manuscript mutations + the six 001E knowledge writes + the five 002C catalog drafts + the two 002D binding writes (002B adds reads only)", () => {
    const mutations = Object.entries(PLUGIN_CAPABILITIES).filter(([, definition]) => definition.effect === "MUTATION");
    expect(mutations.map(([name]) => name).sort()).toEqual([
      "catalog.episode.batch_create_drafts",
      "catalog.episode.create_draft",
      "catalog.episode.update_draft",
      "catalog.novel.create_draft",
      "catalog.novel.update_draft",
      "checker.run",
      "draft.edit",
      "issue.log",
      "issue.update",
      "novel_memory.set",
      "review_checkpoint.set",
      "story_data.upsert",
      "story_standards.set",
      "workspace.binding.bind",
      "workspace.binding.unbind",
    ]);
  });

  // The draft writes are told apart by the scope they require, never by a
  // name pattern: the approved names (…_draft, …_drafts) share no suffix rule
  // with the reads that is worth pinning twice.
  const WRITE_SCOPES = ["catalog:write", "episode:write"];

  it("the 002B catalog tools are reads only, behind their own three read scopes", () => {
    const catalog = Object.entries(PLUGIN_CAPABILITIES).filter(
      ([name, definition]) => name.startsWith("catalog.") && !WRITE_SCOPES.includes(definition.requiredScope)
    );
    expect(catalog.map(([name]) => name).sort()).toEqual([
      "catalog.category.list",
      "catalog.episode.get",
      "catalog.episode.list",
      "catalog.episode.read",
      "catalog.episode.scan",
      "catalog.novel.get",
      "catalog.novel.list",
    ]);
    for (const [name, definition] of catalog) {
      expect(definition.effect, name).toBe("READ_ONLY");
      expect(["catalog:read", "episode:read", "episode_content:read"], name).toContain(definition.requiredScope);
    }
  });

  it("the 002C catalog tools are the five draft writes, each behind its own write scope and never a read scope", () => {
    const drafts = Object.entries(PLUGIN_CAPABILITIES).filter(
      ([name, definition]) => name.startsWith("catalog.") && WRITE_SCOPES.includes(definition.requiredScope)
    );
    const expectedScope: Record<string, string> = {
      "catalog.novel.create_draft": "catalog:write",
      "catalog.novel.update_draft": "catalog:write",
      "catalog.episode.create_draft": "episode:write",
      "catalog.episode.update_draft": "episode:write",
      "catalog.episode.batch_create_drafts": "episode:write",
    };
    expect(drafts.map(([name]) => name).sort()).toEqual(Object.keys(expectedScope).sort());
    for (const [name, definition] of drafts) {
      expect(definition.effect, name).toBe("MUTATION");
      expect(definition.requiredScope, name).toBe(expectedScope[name]);
    }
  });

  it("the 002D binding tools are one read behind novel:read and two writes behind workspace:write - never a catalog scope", () => {
    const binding = Object.entries(PLUGIN_CAPABILITIES).filter(([name]) => name.startsWith("workspace.binding."));
    const expected: Record<string, { scope: string; effect: string }> = {
      "workspace.binding.get": { scope: "novel:read", effect: "READ_ONLY" },
      "workspace.binding.bind": { scope: "workspace:write", effect: "MUTATION" },
      "workspace.binding.unbind": { scope: "workspace:write", effect: "MUTATION" },
    };
    expect(binding.map(([name]) => name).sort()).toEqual(Object.keys(expected).sort());
    for (const [name, definition] of binding) {
      expect(definition.requiredScope, name).toBe(expected[name]!.scope);
      expect(definition.effect, name).toBe(expected[name]!.effect);
    }
  });

  it("the 002D binding writes reach the Workspace module through novelBindingAccess.service only - the binding is written once, there", () => {
    const source = fs.readFileSync(path.join(PLUGIN_DIR, "mcp", "bindingWrite.ts"), "utf8");
    const workspaceImports = source.match(/from\s+["'][^"']*workspace[^"']*["']/gi) ?? [];
    expect(workspaceImports).toEqual(['from "../../workspace/novelBindingAccess.service"']);
    // The plugin layer writes no binding table of its own.
    expect(source).not.toMatch(/\b(insert|update|delete)\(workspace(Novels|ReadOnlyBindings|MigrationRegistry)\)/);
  });

  it("never exposes any surface beyond the bounded editorial slice", () => {
    for (const name of Object.keys(PLUGIN_CAPABILITIES)) {
      expect(name, name).not.toMatch(
        /stage|publish|writeback|bulk|undo|exclude|restore|disposition|confirm|allowword|allow_word|transition|replace_tab|full_checker|fullchecker/i
      );
    }
  });
});

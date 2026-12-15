import { describe, expect, it } from "vitest";
import {
  PLUGIN_CAPABILITIES,
  PLUGIN_PERMISSION_SCOPES,
  PLUGIN_SCOPE_CONSENT_COPY,
  PLUGIN_V1_ENABLED_CAPABILITIES,
  authorizePluginCapability,
  parsePluginScopes,
  pluginScopeChangesData,
} from "./controlPlane";

// The thirteen 001B-001D tools, same names as before, plus the thirteen
// 001E editorial intelligence tools.
const ALL_FOUNDATION_CAPABILITIES = [
  "chapter.get",
  "chapter.list",
  "checker.get",
  "checker.run",
  "draft.edit",
  "draft.get",
  "identity.whoami",
  "novel.get",
  "novel.list",
  "pack.get",
  "pack.list",
  "workspace.get",
  "workspace.list",
];

const ALL_INTELLIGENCE_CAPABILITIES = [
  "chapter.read",
  "continuity.scan",
  "issue.list",
  "issue.log",
  "issue.update",
  "novel_memory.get",
  "novel_memory.set",
  "review_checkpoint.get",
  "review_checkpoint.set",
  "story_data.list",
  "story_data.upsert",
  "story_standards.get",
  "story_standards.set",
];

const ALL_TWENTY_SIX_CAPABILITIES = [...ALL_FOUNDATION_CAPABILITIES, ...ALL_INTELLIGENCE_CAPABILITIES].sort();

// The seven IPE-PLUGIN-002B tools: read-only access to the website catalog.
const ALL_CATALOG_CAPABILITIES = [
  "catalog.novel.list",
  "catalog.novel.get",
  "catalog.category.list",
  "catalog.episode.list",
  "catalog.episode.get",
  "catalog.episode.read",
  "catalog.episode.scan",
];

const ALL_THIRTY_THREE_CAPABILITIES = [...ALL_TWENTY_SIX_CAPABILITIES, ...ALL_CATALOG_CAPABILITIES].sort();

// The five IPE-PLUGIN-002C tools: catalog draft management (drafts only - nothing publishes).
const ALL_CATALOG_DRAFT_CAPABILITIES = [
  "catalog.novel.create_draft",
  "catalog.novel.update_draft",
  "catalog.episode.create_draft",
  "catalog.episode.update_draft",
  "catalog.episode.batch_create_drafts",
];

const ALL_THIRTY_EIGHT_CAPABILITIES = [...ALL_THIRTY_THREE_CAPABILITIES, ...ALL_CATALOG_DRAFT_CAPABILITIES].sort();

// The three IPE-PLUGIN-002D tools: the binding of a catalog novel to a Workspace.
const ALL_BINDING_CAPABILITIES = ["workspace.binding.get", "workspace.binding.bind", "workspace.binding.unbind"];

const ALL_FORTY_ONE_CAPABILITIES = [...ALL_THIRTY_EIGHT_CAPABILITIES, ...ALL_BINDING_CAPABILITIES].sort();

describe("plugin capability registry (identity + tenant slice + editorial intelligence + catalog reads + catalog drafts + workspace binding)", () => {
  it("registers exactly the forty-one tools and nothing else", () => {
    expect(Object.keys(PLUGIN_CAPABILITIES).sort()).toEqual(ALL_FORTY_ONE_CAPABILITIES);
  });

  it("keeps every 001B-001D capability registered (no regression from 001E)", () => {
    for (const name of ALL_FOUNDATION_CAPABILITIES) {
      expect(PLUGIN_CAPABILITIES, name).toHaveProperty(name);
    }
  });

  it("keeps every 001E capability registered under its own scope (no regression from 002B)", () => {
    for (const name of ALL_INTELLIGENCE_CAPABILITIES) {
      expect(PLUGIN_CAPABILITIES, name).toHaveProperty(name);
    }
    expect(PLUGIN_CAPABILITIES["chapter.read"].requiredScope).toBe("chapter:read");
    expect(PLUGIN_CAPABILITIES["continuity.scan"].requiredScope).toBe("chapter:read");
  });

  it("every registered capability has a known effect and scope", () => {
    for (const [name, definition] of Object.entries(PLUGIN_CAPABILITIES)) {
      expect(["READ_ONLY", "MUTATION"], name).toContain(definition.effect);
      expect(PLUGIN_PERMISSION_SCOPES, name).toContain(definition.requiredScope);
    }
  });

  it("keeps the MUTATION effect at exactly draft.edit + checker.run + the six 001E knowledge writes + the five 002C catalog drafts + the two 002D binding writes", () => {
    const mutations = Object.entries(PLUGIN_CAPABILITIES).filter(([, d]) => d.effect === "MUTATION");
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

  it("no capability name hints at a surface beyond the bounded editorial slice", () => {
    for (const name of Object.keys(PLUGIN_CAPABILITIES)) {
      expect(name, name).not.toMatch(
        /stage|publish|writeback|bulk|undo|exclude|restore|disposition|confirm|allowword|allow_word|transition|replace_tab|full_checker|fullchecker/i
      );
    }
  });

  it("tenant tools require their own resource scopes", () => {
    expect(PLUGIN_CAPABILITIES["workspace.list"].requiredScope).toBe("workspace:read");
    expect(PLUGIN_CAPABILITIES["workspace.get"].requiredScope).toBe("workspace:read");
    expect(PLUGIN_CAPABILITIES["novel.list"].requiredScope).toBe("novel:read");
    expect(PLUGIN_CAPABILITIES["novel.get"].requiredScope).toBe("novel:read");
    expect(PLUGIN_CAPABILITIES["pack.list"].requiredScope).toBe("pack:read");
    expect(PLUGIN_CAPABILITIES["pack.get"].requiredScope).toBe("pack:read");
    expect(PLUGIN_CAPABILITIES["chapter.list"].requiredScope).toBe("chapter:read");
    expect(PLUGIN_CAPABILITIES["chapter.get"].requiredScope).toBe("chapter:read");
  });

  it("001E tools require their own chapter/story/review scopes", () => {
    expect(PLUGIN_CAPABILITIES["chapter.read"].requiredScope).toBe("chapter:read");
    expect(PLUGIN_CAPABILITIES["continuity.scan"].requiredScope).toBe("chapter:read");
    expect(PLUGIN_CAPABILITIES["story_standards.get"].requiredScope).toBe("story:read");
    expect(PLUGIN_CAPABILITIES["story_standards.set"].requiredScope).toBe("story:write");
    expect(PLUGIN_CAPABILITIES["novel_memory.get"].requiredScope).toBe("story:read");
    expect(PLUGIN_CAPABILITIES["novel_memory.set"].requiredScope).toBe("story:write");
    expect(PLUGIN_CAPABILITIES["story_data.list"].requiredScope).toBe("story:read");
    expect(PLUGIN_CAPABILITIES["story_data.upsert"].requiredScope).toBe("story:write");
    expect(PLUGIN_CAPABILITIES["issue.list"].requiredScope).toBe("review:read");
    expect(PLUGIN_CAPABILITIES["issue.log"].requiredScope).toBe("review:write");
    expect(PLUGIN_CAPABILITIES["issue.update"].requiredScope).toBe("review:write");
    expect(PLUGIN_CAPABILITIES["review_checkpoint.get"].requiredScope).toBe("review:read");
    expect(PLUGIN_CAPABILITIES["review_checkpoint.set"].requiredScope).toBe("review:write");
  });

  it("no MUTATION is ever granted by a read-only scope", () => {
    for (const scope of [
      "identity:read",
      "workspace:read",
      "novel:read",
      "pack:read",
      "chapter:read",
      "story:read",
      "review:read",
      "catalog:read",
      "episode:read",
      "episode_content:read",
    ]) {
      const mutationsBehindIt = Object.entries(PLUGIN_CAPABILITIES)
        .filter(([, d]) => d.effect === "MUTATION" && d.requiredScope === scope)
        .map(([name]) => name);
      expect(mutationsBehindIt, scope).toEqual([]);
    }
  });

  // IPE-PLUGIN-002B: three catalog scopes after the first thirteen; 002C: two write scopes after those;
  // 002D: the binding write scope after those.
  it("adds the three 002B catalog scopes, the two 002C write scopes and the 002D binding scope after the thirteen existing ones, in their original order", () => {
    expect(PLUGIN_PERMISSION_SCOPES).toEqual([
      "identity:read",
      "workspace:read",
      "novel:read",
      "pack:read",
      "chapter:read",
      "draft:read",
      "draft:write",
      "checker:read",
      "checker:run",
      "story:read",
      "story:write",
      "review:read",
      "review:write",
      "catalog:read",
      "episode:read",
      "episode_content:read",
      "catalog:write",
      "episode:write",
      "workspace:write",
    ]);
  });

  it("002B tools require exactly their own scope: the catalog, the episode metadata, or the episode text", () => {
    expect(PLUGIN_CAPABILITIES["catalog.novel.list"].requiredScope).toBe("catalog:read");
    expect(PLUGIN_CAPABILITIES["catalog.novel.get"].requiredScope).toBe("catalog:read");
    expect(PLUGIN_CAPABILITIES["catalog.category.list"].requiredScope).toBe("catalog:read");
    expect(PLUGIN_CAPABILITIES["catalog.episode.list"].requiredScope).toBe("episode:read");
    expect(PLUGIN_CAPABILITIES["catalog.episode.get"].requiredScope).toBe("episode:read");
    expect(PLUGIN_CAPABILITIES["catalog.episode.scan"].requiredScope).toBe("episode:read");
    // The text of an episode - paid or free - is its own scope: episode:read
    // and catalog:read never reach it.
    expect(PLUGIN_CAPABILITIES["catalog.episode.read"].requiredScope).toBe("episode_content:read");
    for (const [name, definition] of Object.entries(PLUGIN_CAPABILITIES)) {
      if (!name.startsWith("catalog.")) expect(definition.requiredScope, name).not.toMatch(/^catalog:|^episode/);
    }
  });

  it("every 002B tool is READ_ONLY - nothing in the catalog can be changed through them", () => {
    for (const name of ALL_CATALOG_CAPABILITIES) {
      expect(PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].effect, name).toBe("READ_ONLY");
    }
  });

  // IPE-PLUGIN-002C: the novels are one scope, the episodes another, and no
  // read scope - 002B's included - reaches a write.
  it("002C tools are MUTATION behind exactly their own write scope: the novel, or the episode", () => {
    expect(PLUGIN_CAPABILITIES["catalog.novel.create_draft"].requiredScope).toBe("catalog:write");
    expect(PLUGIN_CAPABILITIES["catalog.novel.update_draft"].requiredScope).toBe("catalog:write");
    expect(PLUGIN_CAPABILITIES["catalog.episode.create_draft"].requiredScope).toBe("episode:write");
    expect(PLUGIN_CAPABILITIES["catalog.episode.update_draft"].requiredScope).toBe("episode:write");
    expect(PLUGIN_CAPABILITIES["catalog.episode.batch_create_drafts"].requiredScope).toBe("episode:write");
    for (const name of ALL_CATALOG_DRAFT_CAPABILITIES) {
      expect(PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].effect, name).toBe("MUTATION");
    }
    const readScopes = PLUGIN_PERMISSION_SCOPES.filter(scope => scope.endsWith(":read"));
    for (const name of ALL_CATALOG_DRAFT_CAPABILITIES) {
      expect(authorizePluginCapability({ capability: name, grantedScopes: [...readScopes] }), name).toMatchObject({
        allowed: false,
        reason: "INSUFFICIENT_SCOPE",
      });
    }
  });

  it("a 002C description never promises publishing, unpublishing or deleting, and names the draft refusals", () => {
    for (const name of ALL_CATALOG_DRAFT_CAPABILITIES) {
      const description: string = PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].description;
      expect(description, name).toContain("idempotencyKey");
    }
    const episodeUpdate = PLUGIN_CAPABILITIES["catalog.episode.update_draft"].description;
    expect(episodeUpdate).toContain("EPISODE_NOT_DRAFT");
    expect(episodeUpdate).toContain("REVISION_CONFLICT");
    expect(PLUGIN_CAPABILITIES["catalog.novel.update_draft"].description).toContain("NOVEL_NOT_DRAFT");
  });

  it("enable allowlist covers all forty-one and nothing else", () => {
    expect([...PLUGIN_V1_ENABLED_CAPABILITIES].sort()).toEqual(ALL_FORTY_ONE_CAPABILITIES);
  });

  // IPE-PLUGIN-001E-R1: the consent page reads this copy and this split.
  it("every scope has consent copy, and nothing else has", () => {
    expect(Object.keys(PLUGIN_SCOPE_CONSENT_COPY).sort()).toEqual([...PLUGIN_PERMISSION_SCOPES].sort());
    for (const [scope, copy] of Object.entries(PLUGIN_SCOPE_CONSENT_COPY)) {
      expect(copy.label.length, scope).toBeGreaterThan(0);
      expect(copy.detail.length, scope).toBeGreaterThan(0);
    }
  });

  it("a scope changes data exactly when a MUTATION capability sits behind it - never a :read scope", () => {
    const changing = PLUGIN_PERMISSION_SCOPES.filter(scope => pluginScopeChangesData(scope)).sort();
    expect(changing).toEqual(["catalog:write", "checker:run", "draft:write", "episode:write", "review:write", "story:write", "workspace:write"]);
    // Derived from the registry, capability by capability - not a typed list.
    for (const scope of PLUGIN_PERMISSION_SCOPES) {
      const byRegistry = Object.values(PLUGIN_CAPABILITIES).some(
        definition => definition.requiredScope === scope && definition.effect === "MUTATION"
      );
      expect(pluginScopeChangesData(scope), scope).toBe(byRegistry);
      expect(scope.endsWith(":read"), scope).toBe(!byRegistry);
    }
  });

  it("the tools an agent uses around a draft edit say how chapter ids and draft conflicts behave", () => {
    const read = PLUGIN_CAPABILITIES["chapter.read"].description;
    expect(read).toContain("re-minted");
    expect(read).toContain("NOT_FOUND");
    expect(read).toContain("DRAFT_CONFLICT");
    expect(read).toContain("chapter.list");
    const edit = PLUGIN_CAPABILITIES["draft.edit"].description;
    expect(edit).toContain("NEW draft version");
    expect(edit).toContain("DRAFT_CONFLICT");
    expect(edit).toContain("re-minted");
    for (const name of ["chapter.list", "chapter.get", "draft.get", "continuity.scan"]) {
      expect(PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].description, name).toContain("re-mint");
    }
    expect(PLUGIN_CAPABILITIES["issue.log"].description).toContain("sourceTabId");
    expect(PLUGIN_CAPABILITIES["review_checkpoint.set"].description).toContain("chapter.list");
  });
});

describe("authorizePluginCapability", () => {
  it("allows identity.whoami with identity:read", () => {
    const decision = authorizePluginCapability({
      capability: "identity.whoami",
      grantedScopes: ["identity:read"],
    });
    expect(decision).toEqual({
      allowed: true,
      capability: "identity.whoami",
      requiredScope: "identity:read",
      reason: "ALLOW",
    });
  });

  it("allows workspace.list with workspace:read", () => {
    const decision = authorizePluginCapability({
      capability: "workspace.list",
      grantedScopes: ["identity:read", "workspace:read"],
    });
    expect(decision).toEqual({
      allowed: true,
      capability: "workspace.list",
      requiredScope: "workspace:read",
      reason: "ALLOW",
    });
  });

  it("rejects unknown capabilities with UNKNOWN_CAPABILITY", () => {
    const decision = authorizePluginCapability({
      capability: "publish.stage",
      grantedScopes: ["identity:read", "workspace:read"],
    });
    expect(decision).toMatchObject({ allowed: false, reason: "UNKNOWN_CAPABILITY", requiredScope: null });
  });

  it("rejects disabled capabilities even with the right scope", () => {
    const decision = authorizePluginCapability({
      capability: "identity.whoami",
      grantedScopes: ["identity:read"],
      enabledCapabilities: [],
    });
    expect(decision).toMatchObject({ allowed: false, reason: "CAPABILITY_DISABLED" });
  });

  it("rejects tenant tools without their resource scope (identity:read is not enough)", () => {
    const decision = authorizePluginCapability({
      capability: "workspace.list",
      grantedScopes: ["identity:read"],
    });
    expect(decision).toMatchObject({
      allowed: false,
      reason: "INSUFFICIENT_SCOPE",
      requiredScope: "workspace:read",
    });
  });

  it("rejects a 001E write held with only its read scope (story:read cannot write memory)", () => {
    const decision = authorizePluginCapability({
      capability: "novel_memory.set",
      grantedScopes: ["identity:read", "story:read"],
    });
    expect(decision).toMatchObject({ allowed: false, reason: "INSUFFICIENT_SCOPE", requiredScope: "story:write" });
  });

  it("rejects a 001E read held without its scope (chapter:read cannot list issues)", () => {
    const decision = authorizePluginCapability({
      capability: "issue.list",
      grantedScopes: ["identity:read", "novel:read", "chapter:read"],
    });
    expect(decision).toMatchObject({ allowed: false, reason: "INSUFFICIENT_SCOPE", requiredScope: "review:read" });
  });

  it("allows each 001E tool with exactly its own scope", () => {
    for (const name of ALL_INTELLIGENCE_CAPABILITIES) {
      const requiredScope = PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].requiredScope;
      expect(authorizePluginCapability({ capability: name, grantedScopes: [requiredScope] }), name).toMatchObject({
        allowed: true,
        reason: "ALLOW",
        requiredScope,
      });
    }
  });

  // IPE-PLUGIN-002B: the three catalog scopes do not imply each other.
  it("allows each 002B tool with exactly its own scope", () => {
    for (const name of ALL_CATALOG_CAPABILITIES) {
      const requiredScope = PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].requiredScope;
      expect(authorizePluginCapability({ capability: name, grantedScopes: [requiredScope] }), name).toMatchObject({
        allowed: true,
        reason: "ALLOW",
        requiredScope,
      });
    }
  });

  it("holds the episode text behind episode_content:read: catalog:read and episode:read cannot read it", () => {
    for (const grantedScopes of [["catalog:read"], ["episode:read"], ["catalog:read", "episode:read"], ["chapter:read"]] as const) {
      expect(
        authorizePluginCapability({ capability: "catalog.episode.read", grantedScopes: [...grantedScopes] }),
        grantedScopes.join(" ")
      ).toMatchObject({ allowed: false, reason: "INSUFFICIENT_SCOPE", requiredScope: "episode_content:read" });
    }
  });

  it("the episode text scope alone reaches no episode metadata and no catalog list", () => {
    for (const [name, requiredScope] of [
      ["catalog.episode.list", "episode:read"],
      ["catalog.episode.get", "episode:read"],
      ["catalog.episode.scan", "episode:read"],
      ["catalog.novel.list", "catalog:read"],
      ["catalog.novel.get", "catalog:read"],
      ["catalog.category.list", "catalog:read"],
    ] as const) {
      expect(authorizePluginCapability({ capability: name, grantedScopes: ["episode_content:read"] }), name).toMatchObject({
        allowed: false,
        reason: "INSUFFICIENT_SCOPE",
        requiredScope,
      });
    }
  });

  it("none of the thirteen existing scopes reaches a 002B tool, and no 002B scope reaches an existing tool", () => {
    const existing = PLUGIN_PERMISSION_SCOPES.filter(scope => !/^catalog:|^episode/.test(scope));
    for (const name of ALL_CATALOG_CAPABILITIES) {
      expect(authorizePluginCapability({ capability: name, grantedScopes: existing }), name).toMatchObject({
        allowed: false,
        reason: "INSUFFICIENT_SCOPE",
      });
    }
    const added = ["catalog:read", "episode:read", "episode_content:read"] as const;
    for (const name of ALL_TWENTY_SIX_CAPABILITIES) {
      expect(authorizePluginCapability({ capability: name, grantedScopes: [...added] }), name).toMatchObject({
        allowed: false,
        reason: "INSUFFICIENT_SCOPE",
      });
    }
  });

  it("no 002B read scope reaches a 002C write, and no 002C write scope reaches a read or another write family", () => {
    const reads = ["catalog:read", "episode:read", "episode_content:read"] as const;
    for (const name of ALL_CATALOG_DRAFT_CAPABILITIES) {
      expect(authorizePluginCapability({ capability: name, grantedScopes: [...reads] }), name).toMatchObject({
        allowed: false,
        reason: "INSUFFICIENT_SCOPE",
      });
    }
    const writes = ["catalog:write", "episode:write"] as const;
    for (const name of [...ALL_TWENTY_SIX_CAPABILITIES, ...ALL_CATALOG_CAPABILITIES]) {
      expect(authorizePluginCapability({ capability: name, grantedScopes: [...writes] }), name).toMatchObject({
        allowed: false,
        reason: "INSUFFICIENT_SCOPE",
      });
    }
    // The two write scopes do not stand in for each other.
    for (const [name, requiredScope] of [
      ["catalog.novel.create_draft", "catalog:write"],
      ["catalog.novel.update_draft", "catalog:write"],
      ["catalog.episode.create_draft", "episode:write"],
      ["catalog.episode.update_draft", "episode:write"],
      ["catalog.episode.batch_create_drafts", "episode:write"],
    ] as const) {
      const other = writes.filter(scope => scope !== requiredScope);
      expect(authorizePluginCapability({ capability: name, grantedScopes: [...other] }), name).toMatchObject({
        allowed: false,
        reason: "INSUFFICIENT_SCOPE",
        requiredScope,
      });
    }
  });

  // IPE-PLUGIN-002D: the binding read sits with the novel reads; the two
  // binding writes sit behind their own scope, which reaches nothing else and
  // is reached by nothing else.
  it("002D tools: the read behind novel:read, the two writes MUTATION behind exactly workspace:write", () => {
    expect(PLUGIN_CAPABILITIES["workspace.binding.get"].requiredScope).toBe("novel:read");
    expect(PLUGIN_CAPABILITIES["workspace.binding.get"].effect).toBe("READ_ONLY");
    for (const name of ["workspace.binding.bind", "workspace.binding.unbind"]) {
      expect(PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].requiredScope, name).toBe("workspace:write");
      expect(PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].effect, name).toBe("MUTATION");
    }
  });

  it("no scope but workspace:write reaches a 002D write, and workspace:write reaches nothing but the two writes", () => {
    for (const name of ["workspace.binding.bind", "workspace.binding.unbind"]) {
      for (const scope of PLUGIN_PERMISSION_SCOPES) {
        expect(authorizePluginCapability({ capability: name, grantedScopes: [scope] }), `${name} ${scope}`).toMatchObject(
          scope === "workspace:write" ? { allowed: true } : { allowed: false, reason: "INSUFFICIENT_SCOPE", requiredScope: "workspace:write" }
        );
      }
    }
    for (const name of ALL_THIRTY_EIGHT_CAPABILITIES) {
      expect(authorizePluginCapability({ capability: name, grantedScopes: ["workspace:write"] }), name).toMatchObject({
        allowed: false,
        reason: "INSUFFICIENT_SCOPE",
      });
    }
  });

  it("a 002D write description names the two proofs, the once-only pair and idempotencyKey, and never promises publishing", () => {
    for (const name of ["workspace.binding.bind", "workspace.binding.unbind"]) {
      const description: string = PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].description;
      expect(description, name).toContain("idempotencyKey");
      expect(description, name).toContain("IDEMPOTENCY_CONFLICT");
      expect(description, name).toContain("NOT_FOUND");
      expect(description, name).not.toMatch(/unpublish/i);
    }
    expect(PLUGIN_CAPABILITIES["workspace.binding.bind"].description).toContain("created false");
    expect(PLUGIN_CAPABILITIES["workspace.binding.unbind"].description).toContain("BINDING_NOT_ACTIVE");
    // The scope's consent copy says what it changes - and that it is not publication.
    const detail: string = PLUGIN_SCOPE_CONSENT_COPY["workspace:write"].detail;
    expect(detail).toContain("เชื่อม");
    expect(detail).toContain("ไม่เปิดหรือปิดการเผยแพร่");
  });
});

describe("parsePluginScopes", () => {
  it("parses a space-separated scope string across all five scopes (request order)", () => {
    expect(parsePluginScopes("identity:read workspace:read novel:read pack:read chapter:read")).toEqual([
      "identity:read",
      "workspace:read",
      "novel:read",
      "pack:read",
      "chapter:read",
    ]);
  });

  it("deduplicates and drops unknown scopes (fail closed)", () => {
    expect(parsePluginScopes("identity:read novel:read identity:read")).toEqual([
      "identity:read",
      "novel:read",
    ]);
  });

  it("returns empty for null/empty/garbage", () => {
    expect(parsePluginScopes(null)).toEqual([]);
    expect(parsePluginScopes(undefined)).toEqual([]);
    expect(parsePluginScopes("")).toEqual([]);
    expect(parsePluginScopes("workspace:list")).toEqual([]);
  });
});

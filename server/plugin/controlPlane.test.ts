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

describe("plugin capability registry (identity + tenant slice + editorial intelligence)", () => {
  it("registers exactly the twenty-six tools and nothing else", () => {
    expect(Object.keys(PLUGIN_CAPABILITIES).sort()).toEqual(ALL_TWENTY_SIX_CAPABILITIES);
  });

  it("keeps every 001B-001D capability registered (no regression from 001E)", () => {
    for (const name of ALL_FOUNDATION_CAPABILITIES) {
      expect(PLUGIN_CAPABILITIES, name).toHaveProperty(name);
    }
  });

  it("every registered capability has a known effect and scope", () => {
    for (const [name, definition] of Object.entries(PLUGIN_CAPABILITIES)) {
      expect(["READ_ONLY", "MUTATION"], name).toContain(definition.effect);
      expect(PLUGIN_PERMISSION_SCOPES, name).toContain(definition.requiredScope);
    }
  });

  it("keeps the MUTATION effect at exactly draft.edit + checker.run + the six 001E knowledge writes", () => {
    const mutations = Object.entries(PLUGIN_CAPABILITIES).filter(([, d]) => d.effect === "MUTATION");
    expect(mutations.map(([name]) => name).sort()).toEqual([
      "checker.run",
      "draft.edit",
      "issue.log",
      "issue.update",
      "novel_memory.set",
      "review_checkpoint.set",
      "story_data.upsert",
      "story_standards.set",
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
    for (const scope of ["identity:read", "workspace:read", "novel:read", "pack:read", "chapter:read", "story:read", "review:read"]) {
      const mutationsBehindIt = Object.entries(PLUGIN_CAPABILITIES)
        .filter(([, d]) => d.effect === "MUTATION" && d.requiredScope === scope)
        .map(([name]) => name);
      expect(mutationsBehindIt, scope).toEqual([]);
    }
  });

  it("enable allowlist covers all twenty-six and nothing else", () => {
    expect([...PLUGIN_V1_ENABLED_CAPABILITIES].sort()).toEqual(ALL_TWENTY_SIX_CAPABILITIES);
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
    expect(changing).toEqual(["checker:run", "draft:write", "review:write", "story:write"]);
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

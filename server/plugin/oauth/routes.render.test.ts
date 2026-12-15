import { describe, expect, it } from "vitest";
import {
  PLUGIN_PERMISSION_SCOPES,
  PLUGIN_SCOPE_CONSENT_COPY,
  pluginScopeChangesData,
  type PluginPermissionScope,
} from "../controlPlane";
import { escapePluginHtml, toPluginOAuthErrorResponse, pluginOAuthError } from "../errors";
import { buildPluginAuthorizationServerMetadata, renderPluginConsentPage } from "./routes";

describe("renderPluginConsentPage", () => {
  const base = {
    clientName: "ChatGPT Connector",
    scopes: ["identity:read"] as const,
    state: "0123456789abcdefghijklmnop",
    csrfToken: "csrf-token-value",
  };

  it("renders hidden fields and the escaped client name", () => {
    const html = renderPluginConsentPage(base);
    expect(html).toContain('name="state" value="0123456789abcdefghijklmnop"');
    expect(html).toContain('name="csrfToken" value="csrf-token-value"');
    expect(html).toContain("ChatGPT Connector");
    expect(html).toContain('<code>identity:read</code>');
    expect(html).toContain('action="/api/plugin/oauth/authorize/consent"');
  });

  it("HTML-escapes hostile client names (no XSS through client registration)", () => {
    const html = renderPluginConsentPage({
      ...base,
      clientName: '<script>alert("xss")</script>',
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&quot;xss&quot;");
  });
});

// IPE-PLUGIN-001E-R1: the consent page must say what the application may read
// and what it may change, following the capability registry.
describe("renderPluginConsentPage - read vs change permissions", () => {
  const base = {
    clientName: "ChatGPT Connector",
    state: "0123456789abcdefghijklmnop",
    csrfToken: "csrf-token-value",
  };
  const READ_ONLY_CLAIM = "สิทธิ์เหล่านี้เป็นแบบอ่านอย่างเดียว";
  const CHANGE_NOTICE = "ไม่ได้มีสิทธิ์แบบอ่านอย่างเดียว";

  const page = (scopes: readonly PluginPermissionScope[]) => renderPluginConsentPage({ ...base, scopes });

  it("a read-only request is presented as read-only, with what each scope reads", () => {
    const html = page(["identity:read", "chapter:read", "story:read"]);
    expect(html).toContain("<h2>อ่านข้อมูล</h2>");
    expect(html).not.toContain("<h2>เปลี่ยนแปลงข้อมูล</h2>");
    expect(html).toContain(READ_ONLY_CLAIM);
    expect(html).not.toContain(CHANGE_NOTICE);
    for (const scope of ["identity:read", "chapter:read", "story:read"] as const) {
      expect(html).toContain(`<code>${scope}</code>`);
      expect(html).toContain(PLUGIN_SCOPE_CONSENT_COPY[scope].label);
      expect(html).toContain(PLUGIN_SCOPE_CONSENT_COPY[scope].detail);
    }
  });

  it("a request with a write scope says so under its own heading and never calls itself read-only", () => {
    const html = page(["identity:read", "draft:write", "story:write", "review:write", "checker:run"]);
    expect(html).toContain("<h2>อ่านข้อมูล</h2>");
    expect(html).toContain("<h2>เปลี่ยนแปลงข้อมูล</h2>");
    expect(html).toContain(CHANGE_NOTICE);
    expect(html).not.toContain(READ_ONLY_CLAIM);
    // Every write scope sits in the change section; the read scope stays out of it.
    const changeSection = html.slice(html.indexOf("<h2>เปลี่ยนแปลงข้อมูล</h2>"));
    for (const scope of ["draft:write", "story:write", "review:write", "checker:run"] as const) {
      expect(changeSection).toContain(`<code>${scope}</code>`);
      expect(changeSection).toContain(PLUGIN_SCOPE_CONSENT_COPY[scope].label);
    }
    expect(changeSection).not.toContain("<code>identity:read</code>");
  });

  it("a write-only request still gets the change notice and no read-only claim", () => {
    const html = page(["review:write"]);
    expect(html).not.toContain("<h2>อ่านข้อมูล</h2>");
    expect(html).toContain("<h2>เปลี่ยนแปลงข้อมูล</h2>");
    expect(html).toContain(CHANGE_NOTICE);
    expect(html).not.toContain(READ_ONLY_CLAIM);
  });

  it("the read/change split follows the capability registry scope by scope", () => {
    for (const scope of PLUGIN_PERMISSION_SCOPES) {
      const html = page([scope]);
      expect(html, scope).toContain(`<code>${scope}</code>`);
      if (pluginScopeChangesData(scope)) {
        expect(html, scope).toContain(CHANGE_NOTICE);
        expect(html, scope).not.toContain(READ_ONLY_CLAIM);
      } else {
        expect(html, scope).toContain(READ_ONLY_CLAIM);
        expect(html, scope).not.toContain(CHANGE_NOTICE);
      }
    }
  });
});

describe("escapePluginHtml", () => {
  it("escapes the full dangerous set", () => {
    expect(escapePluginHtml(`<&>"'&`)).toBe("&lt;&amp;&gt;&quot;&#39;&amp;");
  });
});

describe("toPluginOAuthErrorResponse", () => {
  it("maps known PluginOAuthErrors to their fixed code/status", () => {
    const mapped = toPluginOAuthErrorResponse(pluginOAuthError("invalid_grant"));
    expect(mapped.status).toBe(400);
    expect(mapped.body.error).toBe("invalid_grant");
    expect(mapped.body.error_description).toBe(
      "The provided authorization grant or credentials are invalid, expired, or revoked."
    );
  });

  it("collapses unknown errors to a fixed server_error (never echoing internals)", () => {
    const mapped = toPluginOAuthErrorResponse(new Error("ER_ACCESS_DENIED: host 10.0.0.1 not allowed - this is a secret"));
    expect(mapped.status).toBe(500);
    expect(mapped.body.error).toBe("server_error");
    expect(JSON.stringify(mapped.body)).not.toContain("ER_ACCESS_DENIED");
    expect(JSON.stringify(mapped.body)).not.toContain("10.0.0.1");
  });
});

describe("buildPluginAuthorizationServerMetadata", () => {
  it("builds absolute URLs from the configured base only", () => {
    const metadata = buildPluginAuthorizationServerMetadata("https://ipenovel.com") as Record<string, unknown>;
    expect(metadata.issuer).toBe("https://ipenovel.com");
    // IPE-PLUGIN-002B/002C/002D: the thirteen scopes of 001B-001E, the three catalog read scopes, the two catalog write scopes and the binding scope.
    expect([...(metadata.scopes_supported as string[])].sort()).toEqual([
      "catalog:read",
      "catalog:write",
      "chapter:read",
      "checker:read",
      "checker:run",
      "draft:read",
      "draft:write",
      "episode:read",
      "episode:write",
      "episode_content:read",
      "identity:read",
      "novel:read",
      "pack:read",
      "review:read",
      "review:write",
      "story:read",
      "story:write",
      "workspace:read",
      "workspace:write",
    ]);
    expect(JSON.stringify(metadata)).not.toContain("undefined");
  });
});

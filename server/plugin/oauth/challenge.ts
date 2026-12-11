import { PLUGIN_PERMISSION_SCOPES, type PluginPermissionScope } from "../controlPlane";

// IPE-PLUGIN-002B-R4A: the OAuth challenge surface of the MCP endpoint.
//
// /api/plugin/mcp is an OAuth resource server. This module owns the three
// places where it tells a client how to (re)authorize:
//
//   1. the Protected Resource Metadata document (RFC 9728 section 2),
//   2. the `WWW-Authenticate` challenge of the unauthenticated 401 (section 5.1),
//   3. the challenge of a tool call whose token lacks the scope
//      (`error="insufficient_scope"`, RFC 6750 section 3.1), carried inside a
//      failed tool result as `_meta["mcp/www_authenticate"]` - the shape the
//      OpenAI Apps SDK authentication documentation specifies for the
//      tool-level re-authorization flow.
//
// Nothing here grants anything: a challenge only NAMES a scope. The only way
// a client ever holds a wider scope is a new consent, which issues a new
// authorization code and therefore a new token. The scope of a token that
// already exists is never written (pluginAccessGrants.scope is set once, at
// issuance).

export const PLUGIN_PROTECTED_RESOURCE_WELL_KNOWN_PATH = "/.well-known/oauth-protected-resource";
export const PLUGIN_MCP_PATH = "/api/plugin/mcp";
/**
 * RFC 9728 section 3.1: a resource mounted below the root also serves its
 * metadata under the well-known prefix plus the resource's own path. This is
 * the URL the challenges advertise; the root variant above answers with the
 * same document for clients that look there first.
 */
export const PLUGIN_PROTECTED_RESOURCE_MCP_PATH = `${PLUGIN_PROTECTED_RESOURCE_WELL_KNOWN_PATH}${PLUGIN_MCP_PATH}`;

/**
 * The scope the unauthenticated challenge points a client at: the least the
 * server can hand out. Every further scope is named by the tool that needs
 * it (tools/list securitySchemes, or the insufficient_scope challenge).
 */
export const PLUGIN_UNAUTHORIZED_CHALLENGE_SCOPE = "identity:read";

export const PLUGIN_INSUFFICIENT_SCOPE_CODE = "INSUFFICIENT_SCOPE";

/** RFC 6750 auth-param: every value here is server-fixed ASCII or a registry scope token. */
function quoted(value: string): string {
  return `"${value}"`;
}

function withoutTrailingSlash(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

/** The canonical identifier of the MCP endpoint - the `resource` a client names when it authorizes. */
export function pluginMcpResourceUrl(baseUrl: string): string {
  return `${withoutTrailingSlash(baseUrl)}${PLUGIN_MCP_PATH}`;
}

export function pluginProtectedResourceMetadataUrl(baseUrl: string): string {
  return `${withoutTrailingSlash(baseUrl)}${PLUGIN_PROTECTED_RESOURCE_MCP_PATH}`;
}

/**
 * RFC 9728 Protected Resource Metadata. `authorization_servers` holds exactly
 * the `issuer` of buildPluginAuthorizationServerMetadata() - the same value,
 * read verbatim - because a client accepts a listed server only when its
 * metadata issuer matches.
 */
export function buildPluginProtectedResourceMetadata(baseUrl: string): object {
  return {
    resource: pluginMcpResourceUrl(baseUrl),
    authorization_servers: [baseUrl],
    bearer_methods_supported: ["header"],
    scopes_supported: [...PLUGIN_PERMISSION_SCOPES],
  };
}

/**
 * The `WWW-Authenticate` value of the 401 at the MCP edge. Without a
 * configured public base URL there is no metadata document to point at, so
 * the challenge keeps the scope hint only (never a relative or guessed URL).
 */
export function buildPluginUnauthorizedChallenge(resourceMetadataUrl: string | undefined): string {
  const parameters = ['Bearer realm="ipenovel-plugin"'];
  if (resourceMetadataUrl) parameters.push(`resource_metadata=${quoted(resourceMetadataUrl)}`);
  parameters.push(`scope=${quoted(PLUGIN_UNAUTHORIZED_CHALLENGE_SCOPE)}`);
  return parameters.join(", ");
}

/**
 * The challenge of a tool call that holds a valid token without the scope the
 * tool requires. Names the one scope this call needs (all of it, in a single
 * challenge) and nothing else - which scopes to add to the request is the
 * client's decision.
 */
export function buildPluginInsufficientScopeChallenge(input: {
  requiredScope: PluginPermissionScope;
  resourceMetadataUrl?: string;
}): string {
  const parameters = [
    `error="insufficient_scope"`,
    `scope=${quoted(input.requiredScope)}`,
    ...(input.resourceMetadataUrl ? [`resource_metadata=${quoted(input.resourceMetadataUrl)}`] : []),
    `error_description=${quoted(`Additional scope ${input.requiredScope} is required to use this tool`)}`,
  ];
  // The scheme, a space, then the comma-separated auth-params (RFC 9728 §5.1).
  return `Bearer ${parameters.join(", ")}`;
}

/**
 * The in-band form of the challenge above: a FAILED tool result (the tool was
 * not run) whose `_meta["mcp/www_authenticate"]` carries the challenge as an
 * array of single-quoted `WWW-Authenticate` values - the wire shape of the
 * OpenAI Apps SDK documentation. A host that understands it offers the
 * re-authorization for this tool; one that does not still reads `isError`,
 * the text and `structuredContent.code`.
 */
export function buildPluginInsufficientScopeToolResult(input: {
  requiredScope: PluginPermissionScope;
  resourceMetadataUrl?: string;
}): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: { code: typeof PLUGIN_INSUFFICIENT_SCOPE_CODE; requiredScope: PluginPermissionScope };
  isError: true;
  _meta: { "mcp/www_authenticate": string[] };
} {
  return {
    content: [
      {
        type: "text",
        text:
          `This tool needs an additional authorization scope (${input.requiredScope}) that this connection has not been granted. ` +
          "Ask the user to re-authorize the application with that scope approved, then call the tool again.",
      },
    ],
    structuredContent: { code: PLUGIN_INSUFFICIENT_SCOPE_CODE, requiredScope: input.requiredScope },
    isError: true,
    _meta: {
      "mcp/www_authenticate": [`'${buildPluginInsufficientScopeChallenge(input)}'`],
    },
  };
}

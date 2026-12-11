/**
 * The in-band scope denial of a plugin MCP tool call (IPE-PLUGIN-002B-R4A),
 * read off a JSON-RPC body: a FAILED tool result whose structuredContent names
 * the missing scope and whose `_meta["mcp/www_authenticate"]` carries the
 * authorization challenge.
 *
 * Null for any other body - a successful call, an in-band NOT_FOUND or
 * CONFLICT, or a JSON-RPC error. Deliberately independent of the module that
 * builds the denial: the wire shape is spelled out here, so a test that uses
 * this reader checks what a client actually receives.
 */
export type PluginScopeDenial = {
  code: "INSUFFICIENT_SCOPE";
  /** The one scope the called tool needs and the token does not hold. */
  requiredScope: string;
  /** The raw `_meta["mcp/www_authenticate"]` value: one single-quoted challenge per entry. */
  challenges: string[];
  /** What a client that ignores the challenge shows instead. */
  text: string;
};

export function readPluginScopeDenial(body: unknown): PluginScopeDenial | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const envelope = body as { error?: unknown; result?: unknown };
  if (envelope.error !== undefined) return null;
  const result = envelope.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const tool = result as { isError?: unknown; structuredContent?: unknown; _meta?: unknown; content?: unknown };
  if (tool.isError !== true) return null;
  const structured = tool.structuredContent as { code?: unknown; requiredScope?: unknown } | null | undefined;
  if (!structured || structured.code !== "INSUFFICIENT_SCOPE") return null;
  const challenges = (tool._meta as { "mcp/www_authenticate"?: unknown } | undefined)?.["mcp/www_authenticate"];
  const content = tool.content as Array<{ type?: unknown; text?: unknown }> | undefined;
  const first = content ? content[0] : undefined;
  return {
    code: "INSUFFICIENT_SCOPE",
    requiredScope: String(structured.requiredScope),
    challenges: Array.isArray(challenges) ? challenges.map(String) : [],
    text: first && first.type === "text" ? String(first.text) : "",
  };
}

/** The challenge of a denial without the single quotes the wire shape wraps it in. */
export function pluginScopeDenialChallenge(denial: PluginScopeDenial): string {
  if (denial.challenges.length !== 1) {
    throw new Error(`expected exactly one challenge on the denial, got ${denial.challenges.length}`);
  }
  const wrapped = denial.challenges[0] ?? "";
  if (!wrapped.startsWith("'") || !wrapped.endsWith("'")) {
    throw new Error(`challenge is not single-quoted: ${wrapped}`);
  }
  return wrapped.slice(1, -1);
}

/** The value of one auth-param of a Bearer challenge. */
export function pluginChallengeParam(challenge: string, name: string): string | null {
  const match = new RegExp(`(?:^|[ ,])${name}="([^"]*)"`).exec(challenge);
  return match && match[1] !== undefined ? match[1] : null;
}

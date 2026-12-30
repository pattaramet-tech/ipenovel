const DISABLED_MESSAGE = "Automatic settlement disabled";
const TEST_DATABASE_PATH = "/ipenovel_test";
const ALLOWED_DATABASE_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

function reject(): never {
  throw new Error(DISABLED_MESSAGE);
}

function isEnvironmentObject(value: unknown): value is NodeJS.ProcessEnv {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSettlementKind(value: unknown): value is "points" | "coupon" {
  return value === "points" || value === "coupon";
}

function hasForbiddenUrlCharacters(value: string): boolean {
  return (
    /\s/.test(value) ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#")
  );
}

function isValidTestDatabaseUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  if (hasForbiddenUrlCharacters(value)) {
    return false;
  }
  if (!value.startsWith("mysql://")) {
    return false;
  }

  const afterScheme = value.slice("mysql://".length);
  const pathStart = afterScheme.indexOf("/");
  if (pathStart <= 0) {
    return false;
  }

  const authority = afterScheme.slice(0, pathStart);
  const rawPath = afterScheme.slice(pathStart);

  // Validate the raw path before URL normalization can collapse traversal segments.
  if (rawPath !== TEST_DATABASE_PATH) {
    return false;
  }

  const atIndex = authority.lastIndexOf("@");
  if (atIndex === 0 || (atIndex > 0 && authority.indexOf("@") !== atIndex)) {
    return false;
  }

  const hostPort = atIndex === -1 ? authority : authority.slice(atIndex + 1);
  const hostPortMatch =
    /^(127\.0\.0\.1|\[::1\]|localhost)(?::([1-9]\d{0,4}))?$/.exec(hostPort);
  if (!hostPortMatch) {
    return false;
  }

  const rawHost = hostPortMatch[1];
  const rawPort = hostPortMatch[2] ?? "";
  if (rawHost === undefined || !ALLOWED_DATABASE_HOSTS.has(rawHost)) {
    return false;
  }
  if (rawPort !== "" && Number(rawPort) > 65535) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  if (parsed.protocol !== "mysql:") {
    return false;
  }
  if (parsed.hostname !== rawHost) {
    return false;
  }
  if (parsed.port !== rawPort) {
    return false;
  }
  if (parsed.host !== hostPort) {
    return false;
  }
  if (parsed.pathname !== TEST_DATABASE_PATH) {
    return false;
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return false;
  }

  return true;
}

export function assertSettlementGate(
  env: NodeJS.ProcessEnv,
  kind: "points" | "coupon"
): void {
  if (!isEnvironmentObject(env) || !isSettlementKind(kind)) {
    reject();
  }

  if (env.NODE_ENV !== "test") {
    reject();
  }

  const deploymentEnvironment = env.DEPLOYMENT_ENVIRONMENT;
  if (
    deploymentEnvironment !== undefined &&
    deploymentEnvironment !== "local"
  ) {
    reject();
  }

  const testDatabaseUrl = env.TEST_DATABASE_URL;
  if (!isValidTestDatabaseUrl(testDatabaseUrl)) {
    reject();
  }

  const databaseUrl = env.DATABASE_URL;
  if (databaseUrl !== undefined && databaseUrl !== testDatabaseUrl) {
    reject();
  }

  if (env.SPORTS_AUTO_ENABLED !== "1") {
    reject();
  }
  if (env.SPORTS_AUTO_SETTLE_ENABLED !== "1") {
    reject();
  }
  if (env.SPORTS_AUTO_STOP !== "0") {
    reject();
  }

  if (kind === "points") {
    if (env.SPORTS_AUTO_POINTS_ENABLED !== "1") {
      reject();
    }
  } else if (env.SPORTS_AUTO_COUPONS_ENABLED !== "1") {
    reject();
  }
}

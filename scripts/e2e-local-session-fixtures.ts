/**
 * IPE-STAGING-AUTH-01 LOCAL FIXTURE HARNESS - operator-invoked via tsx. NEVER
 * runs in production: it seeds two synthetic accounts (one reader, one
 * admin) directly in the disposable `ipenovel_test` database and mints
 * LOCAL-ONLY session cookies with the SAME claims contract as
 * server/_core/sdk.signSession (openId/appId, iss ipenovel-session,
 * JWT_SECRET). It exists so the session assertions (e2e/support/session.ts),
 * the real auth/admin smoke specs and the capture script's --verify-only can
 * be exercised on a local server for all four session classes - valid,
 * expired, anonymous, wrong role - without any real account.
 *
 * Output (always outside the repository; secrets are never printed):
 *   --cookies-file <abs path>  E2E_SESSION_COOKIES_FILE for the @local-fixture spec
 *   --states-dir <abs dir>     Playwright storageState files:
 *                                user.json / admin.json            valid sessions
 *                                expired-user.json                 cookie expiry in the past
 *                                jwt-expired-user.json             cookie live, JWT past exp
 *                                anonymous-user.json / anonymous-admin.json
 *                                wrong-role-user.json              admin token as a reader state
 *                                wrong-role-admin.json             reader token as an admin state
 *
 * Required environment:
 *   TEST_DATABASE_URL=...ipenovel_test         (guard-enforced)
 *   TEST_DATABASE_TRANSPORT=internal_plaintext (local container)
 *   E2E_LOCAL_DB_ATTESTED=ipenovel_test         (isolation attestation)
 *   JWT_SECRET=<>=32 bytes, SAME value the local server boots with>
 *   VITE_APP_ID=<same value the local server boots with>
 *   E2E_BASE_URL=http://127.0.0.1[:port]        (origin of that local server)
 *
 *   node_modules/.bin/tsx scripts/e2e-local-session-fixtures.ts \
 *     --cookies-file <abs path> --states-dir <abs dir>
 */
import fs from "node:fs";
import path from "node:path";
import { SignJWT } from "jose";
import { users } from "../drizzle/schema";
import { COOKIE_NAME } from "../shared/const";
import { getTestDb } from "../server/test-helpers/testDb";
import { assertSafeTestDatabaseUrl } from "../server/test-helpers/testDatabaseGuard";

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function requireOutputPath(raw: string, label: string): string {
  const resolved = path.resolve(raw);
  if (!path.isAbsolute(raw) || resolved.startsWith(process.cwd() + path.sep)) {
    throw new Error(`${label} must be an absolute path OUTSIDE the repository`);
  }
  return resolved;
}

function parseArgs(argv: string[]): { cookiesFile: string; statesDir: string } {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    // "--name=value" and "--name value" are both accepted: Git Bash (MSYS)
    // rewrites "--name=C:\\path" into two argv entries before node sees it.
    const separator = arg.indexOf("=");
    const name = separator === -1 ? arg : arg.slice(0, separator);
    if (name !== "--cookies-file" && name !== "--states-dir") {
      throw new Error(`Unknown argument: ${arg}`);
    }
    if (values[name]) throw new Error(`${name} was given twice`);
    const value = separator === -1 ? argv[index + 1] : arg.slice(separator + 1);
    if (value === undefined || value.trim() === "" || value.startsWith("--")) {
      throw new Error(`${name} needs a value`);
    }
    values[name] = value.trim();
    if (separator === -1) index += 1;
  }
  if (!values["--cookies-file"] || !values["--states-dir"]) {
    throw new Error("Usage: --cookies-file=<abs path> --states-dir=<abs dir>");
  }
  return { cookiesFile: values["--cookies-file"], statesDir: values["--states-dir"] };
}

type FixtureCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
};

async function main(): Promise<void> {
  const databaseUrl = requireEnv("TEST_DATABASE_URL");
  assertSafeTestDatabaseUrl(databaseUrl);
  if (process.env.E2E_LOCAL_DB_ATTESTED !== "ipenovel_test") {
    throw new Error("Refusing to seed without E2E_LOCAL_DB_ATTESTED=ipenovel_test");
  }
  const jwtSecret = requireEnv("JWT_SECRET");
  if (Buffer.byteLength(jwtSecret) < 32) {
    throw new Error("JWT_SECRET must be at least 32 bytes (the server refuses shorter)");
  }
  const appId = requireEnv("VITE_APP_ID");
  const target = new URL(requireEnv("E2E_BASE_URL"));
  if (
    target.protocol !== "http:" ||
    target.hostname !== "127.0.0.1" ||
    target.username !== "" ||
    target.password !== "" ||
    target.search !== "" ||
    target.hash !== ""
  ) {
    throw new Error("E2E_BASE_URL must be a strict http://127.0.0.1[:port] origin");
  }
  const { cookiesFile, statesDir } = parseArgs(process.argv.slice(2));
  const cookiesPath = requireOutputPath(cookiesFile, "--cookies-file");
  const statesPath = requireOutputPath(statesDir, "--states-dir");

  const db = getTestDb();
  const tag = Date.now().toString(36);
  async function seedUser(role: "user" | "admin"): Promise<{ id: number; openId: string }> {
    const openId = `sa01-local-${tag}-${role}`;
    const result = await db.insert(users).values({
      openId,
      name: `SA01 Local ${role}`,
      email: `${openId}@example.test`,
      loginMethod: "test",
      role,
    });
    const id = Number((result as any)?.[0]?.insertId ?? (result as any)?.insertId);
    if (!Number.isInteger(id) || id <= 0) throw new Error(`seed ${role}: no insert id`);
    return { id, openId };
  }
  async function mintToken(openId: string, name: string, expiresAtSeconds: number): Promise<string> {
    return new SignJWT({ openId, appId, name })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuedAt(expiresAtSeconds - 24 * 3600)
      .setExpirationTime(expiresAtSeconds)
      .setIssuer("ipenovel-session")
      .setAudience(appId)
      .sign(new TextEncoder().encode(jwtSecret));
  }

  const reader = await seedUser("user");
  const admin = await seedUser("admin");
  const nowSeconds = Math.floor(Date.now() / 1000);
  const userToken = await mintToken(reader.openId, "SA01 Local user", nowSeconds + 24 * 3600);
  const adminToken = await mintToken(admin.openId, "SA01 Local admin", nowSeconds + 24 * 3600);
  const expiredUserToken = await mintToken(reader.openId, "SA01 Local user", nowSeconds - 3600);

  // A cookie as the local server would set it over plain http (no Secure flag).
  const cookieFor = (value: string, expires: number): FixtureCookie => ({
    name: COOKIE_NAME,
    value,
    domain: "127.0.0.1",
    path: "/",
    expires,
    httpOnly: true,
    secure: false,
    sameSite: "Lax",
  });
  const state = (cookies: FixtureCookie[]) => ({ cookies, origins: [] });
  const in24h = nowSeconds + 24 * 3600;
  const anHourAgo = nowSeconds - 3600;
  const states: Record<string, ReturnType<typeof state>> = {
    "user.json": state([cookieFor(userToken, in24h)]),
    "admin.json": state([cookieFor(adminToken, in24h)]),
    "expired-user.json": state([cookieFor(userToken, anHourAgo)]),
    "jwt-expired-user.json": state([cookieFor(expiredUserToken, in24h)]),
    "anonymous-user.json": state([]),
    "anonymous-admin.json": state([]),
    "wrong-role-user.json": state([cookieFor(adminToken, in24h)]),
    "wrong-role-admin.json": state([cookieFor(userToken, in24h)]),
  };

  fs.mkdirSync(statesPath, { recursive: true });
  for (const [name, content] of Object.entries(states)) {
    fs.writeFileSync(path.join(statesPath, name), `${JSON.stringify(content, null, 2)}\n`, {
      mode: 0o600,
    });
  }
  fs.mkdirSync(path.dirname(cookiesPath), { recursive: true });
  fs.writeFileSync(
    cookiesPath,
    `${JSON.stringify(
      {
        cookieName: COOKIE_NAME,
        userToken,
        adminToken,
        expiredUserToken,
        openIds: { user: reader.openId, admin: admin.openId },
        seededAt: new Date().toISOString(),
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  );

  console.log(
    `[session-fixtures] seeded user.id=${reader.id} admin.id=${admin.id} -> ${Object.keys(states).length} storage states + cookies file written (secrets not printed)`
  );
  const { closeTestDb } = await import("../server/test-helpers/testDb");
  await closeTestDb().catch(() => {});
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error("[session-fixtures] FAILED:", error instanceof Error ? error.message : error);
    process.exit(1);
  });

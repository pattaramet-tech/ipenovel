export type StorageKind = "user" | "admin";
export type CaptureTarget = "staging" | "preview" | "local";
export type SessionStatusName = "ok" | "expiring" | "expired" | "missing";

export type SessionUser = { id: number; role: string };
export type StorageStateLike = { cookies?: unknown; origins?: unknown };
export type CapturePolicy =
  | { allowed: false; reason: string }
  | { allowed: true; target: CaptureTarget; requireEnvironment: string | null };

export const SESSION_COOKIE_NAME: string;
export const AUTH_ME_PATH: string;
export const SESSIONS_LIST_PATH: string;
export const STAGING_HOST: string;
export const STAGING_ENVIRONMENT: string;
export const PRODUCTION_ENVIRONMENT: string;
export const PREVIEW_HOST: string;
export const STORAGE_KINDS: readonly string[];
export const ALLOWED_ROLES: Readonly<Record<StorageKind, readonly string[]>>;
export function roleAllowedFor(kind: StorageKind, role: unknown): boolean;
export function requiredRolesLabel(kind: StorageKind): string;
export function parseSessionUser(body: unknown): SessionUser | null;
export function cookieAppliesTo(
  cookie: { name?: string; domain?: string; path?: string; secure?: boolean; expires?: number } | null | undefined,
  url: URL
): boolean;
export function applicableCookies(
  storageState: StorageStateLike | null | undefined,
  url: URL,
  now?: number
): Array<{ name: string; value: string; domain?: string; path?: string; secure?: boolean; expires?: number }>;
export function cookieHeaderFor(
  storageState: StorageStateLike | null | undefined,
  url: URL,
  now?: number
): string;
export function sessionStatus(
  storageState: StorageStateLike | null | undefined,
  url: URL,
  now?: number,
  options?: { minRemainingMs?: number }
): {
  status: SessionStatusName;
  expiresAtMs: number | null;
  remainingMs: number | null;
  cookieName: string;
};
export function fetchSessionUser(
  url: URL,
  cookieHeader: string,
  fetchImpl?: typeof fetch
): Promise<SessionUser | null>;
export function verifyStorageStateSession(options: {
  storageState: StorageStateLike | null | undefined;
  baseURL: string;
  kind: StorageKind;
  label?: string;
  now?: number;
  fetchImpl?: typeof fetch;
  minRemainingMs?: number;
}): Promise<
  | { ok: true; user: SessionUser; expiresAtMs: number | null }
  | { ok: false; code: string; message: string }
>;
export function resolveCaptureTarget(baseURL: string): CapturePolicy;
export function verifyCaptureEnvironment(
  policy: CapturePolicy,
  baseURL: string,
  fetchImpl?: typeof fetch
): Promise<
  | { ok: true; environment: string | null; warning: string }
  | { ok: false; environment: string | null; warning: string; reason: string }
>;
export function githubSecretNameFor(target: CaptureTarget, kind: StorageKind): string | null;
export function defaultStatePathFor(target: CaptureTarget, kind: StorageKind): string;
export function isRepoSlug(repo: unknown): boolean;
export function stagingCaptureCommand(kind: StorageKind): string;
export function assertSignedInUi(
  page: import("@playwright/test").Page,
  baseURL: string,
  kind: StorageKind
): Promise<void>;
export function captureVerifiedStorageState(options: {
  context: import("@playwright/test").BrowserContext;
  page: import("@playwright/test").Page;
  baseURL: string;
  kind: StorageKind;
  statePath: string;
  label?: string;
  minRemainingMs?: number;
  now?: number;
  fetchImpl?: typeof fetch;
}): Promise<
  | { ok: true; user: SessionUser; expiresAtMs: number | null; storageState: unknown; statePath: string }
  | { ok: false; stage: "session" | "page"; message: string; storageState: unknown }
>;
export function publishStorageStateSecret(options: {
  statePath: string;
  secretName: string;
  repo: string;
  cwd: string;
  spawnImpl?: typeof import("node:child_process").spawn;
}): Promise<string | null>;

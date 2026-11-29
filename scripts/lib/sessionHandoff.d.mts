import type { Browser } from "@playwright/test";

export type HandoffResult = { ok: true; role: string; id: number; expiresAt: string | null } | { ok: false; message: string };
export type HandoffServer = { url: string; port: number; close: () => Promise<void> };

export const DEFAULT_HANDOFF_PORT: number;
export const HANDOFF_TOOL_ID: string;
export function handoffCookieToStorageState(payload: unknown, options: {
  baseURL: string;
  cookieName?: string;
}): { cookies: Array<Record<string, unknown>>; origins: never[] };
export function startHandoffServer(options: {
  port?: number;
  origin: string;
  kind: "user" | "admin";
  cookieName?: string;
  onHandoff: (payload: unknown) => Promise<HandoffResult> | HandoffResult;
}): Promise<HandoffServer>;
export function createLatch(): {
  resolve: (value?: unknown) => void;
  reject: (error: Error) => void;
  wait: (timeoutMs: number, message: string) => Promise<unknown>;
};
export function openSystemBrowser(url: string, options?: { browserPath?: string }): void;
export function captureFromHandoff(options: {
  payload: unknown;
  baseURL: string;
  kind: "user" | "admin";
  statePath: string;
  label?: string;
  minRemainingMs?: number;
  launch?: () => Promise<Browser>;
}): Promise<unknown>;

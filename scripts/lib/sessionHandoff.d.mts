import type { Browser } from "@playwright/test";

export type Pairing = { id: string; secret: Buffer; code: string; expiresAt: number };
export type HandoffResult = { ok: true; role: string; id: number; expiresAt: string | null } | { ok: false; message: string };
export type HandoffServer = {
  url: string;
  port: number;
  close: () => Promise<void>;
  reissue: () => void;
  stats: () => { pairingId: string; consumed: string | null; invalid: number; handoffs: number; challenges: number };
};

export const DEFAULT_HANDOFF_PORT: number;
export const HANDOFF_TOOL_ID: string;
export const MAX_HANDOFFS: number;
export const MAX_INVALID_HANDOFFS: number;
export function normalizePairingCode(text: unknown): string;
export function createPairing(options?: { ttlMs?: number; deadline?: number | null; now?: () => number }): Pairing;
export function deriveHandoffKeys(secret: Buffer, pairingId: string): { enc: Buffer; mac: Buffer };
export function pairingProof(macKey: Buffer, challenge: Buffer): Buffer;
export function proofMatches(macKey: Buffer, challenge: Buffer, proof: Buffer): boolean;
export function sealHandoff<T>(encKey: Buffer, payload: T, iv?: Buffer): { iv: string; ciphertext: string };
export function openHandoff(encKey: Buffer, sealed: { iv: string; ciphertext: string }): unknown;
export function handoffCookieToStorageState(payload: unknown, options: {
  baseURL: string;
  cookieName?: string;
}): { cookies: Array<Record<string, unknown>>; origins: never[] };
export function startHandoffServer(options: {
  port?: number;
  target: string;
  kind: "user" | "admin";
  cookieName?: string;
  onHandoff: (payload: unknown) => Promise<HandoffResult> | HandoffResult;
  onPairing?: (pairing: Pairing) => void;
  onRevoked?: () => void;
  deadline?: number;
  ttlMs?: number;
  maxHandoffs?: number;
  maxInvalid?: number;
  now?: () => number;
}): Promise<HandoffServer>;
export function createLatch(): {
  resolve: () => void;
  reject: (error: Error) => void;
  wait: (timeoutMs: number, message: string) => Promise<void>;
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

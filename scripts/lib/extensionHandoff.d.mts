export function materializeExtension(options: {
  sourceDir: string;
  targetDir: string;
  origin: string;
  cookieName?: string;
}): string;
export function handOffWithExtension(options: {
  extensionDir: string;
  origin: string;
  port: number;
  cookie?: { name: string; value: string; expiresAt?: number } | null;
  code?: string;
  timeoutMs?: number;
}): Promise<{ extensionId: string; target: string; status: string }>;

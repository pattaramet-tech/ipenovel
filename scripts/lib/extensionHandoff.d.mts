export function handOffWithExtension(options: {
  extensionDir: string;
  origin: string;
  port: number;
  cookie?: { name: string; value: string; expiresAt?: number } | null;
  timeoutMs?: number;
}): Promise<{ extensionId: string; target: string; status: string }>;

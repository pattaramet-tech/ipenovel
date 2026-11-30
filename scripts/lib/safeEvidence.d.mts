export type SecretPattern = { name: string; regex: RegExp };
export type RemovedEvidence = { file: string; reasons: string[] };
export type EvidenceCollection = {
  copied: string[];
  skipped: string[];
  removed: RemovedEvidence[];
  writtenTo: string;
  skippedNote?: string;
};

export const SESSION_COOKIE_NAME: string;
export const SECRET_PATTERNS: readonly SecretPattern[];
export const EVIDENCE_MARKER: string;
export function findSecrets(text: string): string[];
export function isEvidenceFile(fileName: string): boolean;
export function assertDisposableOutputDir(to: string, cwd: string): void;
export function collectSafeEvidence(options: {
  from: string;
  to: string;
  cwd?: string;
}): EvidenceCollection;

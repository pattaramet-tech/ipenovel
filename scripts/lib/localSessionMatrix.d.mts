export type DisposableDatabase = {
  host: string;
  port: string;
  database: string;
  password: string;
};
export const DISPOSABLE_DATABASE: string;
export function parseDisposableDatabaseUrl(raw: unknown, label: string): DisposableDatabase;
export function redact(text: unknown, secrets: ReadonlyArray<unknown>): string;
export function findRecordingArtifacts(directory: string): string[];

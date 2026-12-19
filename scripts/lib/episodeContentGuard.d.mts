export interface GuardSource {
  file: string;
  text: string;
}
export interface GuardViolation {
  rule: "STAR_SELECT" | "RAW_CONTENT" | "NOVEL_WIDE_LOADER" | "REMOVED";
  file: string;
  line: number;
  detail: string;
}
export interface GuardResult {
  violations: GuardViolation[];
  sites: { starSelect: number; rawContent: number; novelWideLoader: number };
  scanned: number;
}
export const STAR_SELECT_FILES: ReadonlyMap<string, string>;
export const MULTI_ROW_READS: ReadonlyMap<string, string>;
export const RAW_CONTENT_FILES: ReadonlyMap<string, string>;
export const NOVEL_WIDE_LOADER_FILES: ReadonlyMap<string, string>;
export function scanEpisodeContentLoading(sources: readonly GuardSource[]): GuardResult;

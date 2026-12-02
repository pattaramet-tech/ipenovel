// Calendar days are Bangkok time (UTC+07), not the browser/server timezone.
const DAY_MS = 86_400_000;
const BANGKOK_OFFSET_MS = 7 * 3_600_000;

export function isPackageScanDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function packageScanDateBounds(from?: string, to?: string) {
  if ((from !== undefined && !isPackageScanDay(from)) ||
      (to !== undefined && !isPackageScanDay(to)) ||
      (from && to && from > to)) {
    throw new RangeError("Invalid package scan date range");
  }
  return {
    start: from ? new Date(from + "T00:00:00+07:00") : undefined,
    endExclusive: to ? new Date(new Date(to + "T00:00:00+07:00").getTime() + DAY_MS) : undefined,
  };
}

export function bangkokPackageScanDay(daysAgo = 0, now = new Date()): string {
  return new Date(now.getTime() + BANGKOK_OFFSET_MS - daysAgo * DAY_MS).toISOString().slice(0, 10);
}

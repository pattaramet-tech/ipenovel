/** Select eligible rows on this page without exceeding the batch cap. */
export type SelectablePackageRow = { packageEpisodeId: number; status: string };
export function selectVisiblePackages(selected: number[], rows: SelectablePackageRow[], limit: number): number[] {
  const next = new Set(selected.slice(0, limit));
  for (const row of rows) {
    if (next.size >= limit) break;
    if (row.status === "splittable") next.add(row.packageEpisodeId);
  }
  return Array.from(next);
}
export function clearVisiblePackages(selected: number[], rows: SelectablePackageRow[]): number[] {
  const visible = new Set(rows.map(row => row.packageEpisodeId));
  return selected.filter(id => !visible.has(id));
}

// Quoting alone is insufficient in spreadsheet applications: neutralize formulas first.
export function csvCell(value: unknown): string {
  let text = String(value ?? "");
  if (/^[\u0000-\u0020\uFEFF]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

// CSV for every export (the API's spend export and the browser's table exports): one cell rule, so a value that
// came from outside (a request path, a user agent, an email address) can't run as a spreadsheet formula.

/**
 * One CSV cell. A value a spreadsheet would read as a formula (it starts with =, +, -, @, a tab or a carriage return,
 * also after leading spaces) gets a leading apostrophe; separators, quotes, line breaks and edge spaces are quoted.
 * Numbers stay numbers (a negative amount isn't a formula).
 */
export function csvCell(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let s = String(v);
  if (/^(\s*[=+\-@]|[\t\r])/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}
/** A CSV row from cell values. */
export const csvRow = (cells: readonly unknown[]): string => cells.map(csvCell).join(',');
/** A whole CSV: header row, then one row per item. */
export const toCsv = (header: readonly string[], rows: ReadonlyArray<readonly unknown[]>): string => [csvRow(header), ...rows.map(csvRow)].join('\n');

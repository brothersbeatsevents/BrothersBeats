// Neutralizes spreadsheet formula injection (CSV injection) before standard
// RFC 4180 double-quote escaping.
const FORMULA_PREFIX = /^[\s]*[=+\-@\t\r]/;

export function escapeCsvCell(value: unknown): string {
  const raw = String(value ?? '');
  const safe = FORMULA_PREFIX.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

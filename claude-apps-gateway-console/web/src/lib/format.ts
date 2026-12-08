export const fmtInt = (n: number | null | undefined) => (n == null || Number.isNaN(n) ? '—' : new Intl.NumberFormat().format(Math.round(n)));
export const fmtMs = (n: number | null | undefined) => (n == null || Number.isNaN(n) ? '—' : n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`);
export const fmtPct = (num: number, den: number) => (den ? `${((100 * num) / den).toFixed(1)}%` : '—');
/** `$131,927.48`: thousands separators, like every other count in the console. */
export const fmtUsd = (n: number | null | undefined, digits = 2) => (n == null ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`);
export const fmtTime = (iso: string | null | undefined) => (iso ? new Date(iso).toISOString().slice(11, 19) + 'Z' : '—');
export const fmtDateTime = (iso: string | null | undefined) => (iso ? new Date(iso).toISOString().replace('T', ' ').slice(0, 19) + 'Z' : '—');
export const ago = (iso: string | null | undefined) => {
  if (!iso) return '—';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`; if (s < 3600) return `${Math.floor(s / 60)}m ago`; if (s < 86400) return `${Math.floor(s / 3600)}h ago`; return `${Math.floor(s / 86400)}d ago`;
};
export const short = (s: string | null | undefined, n = 12) => (s ? (s.length > n ? s.slice(0, n) + '…' : s) : '—');
export const fmtCompact = (n: number | null | undefined) => (n == null || Number.isNaN(n) ? '—' : new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n));
export const bytesGb = (b: number | null | undefined) => (b == null ? '—' : `${(b / 1024 ** 3).toFixed(1)} GB`);

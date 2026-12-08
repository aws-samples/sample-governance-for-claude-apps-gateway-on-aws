/**
 * Stable per-model colors shared by chips, legends and charts. Known model families get a fixed
 * hue; anything else hashes into MODEL_FALLBACK so the same id always renders the same color.
 * Literal hex (not CSS vars) because SVG presentation attributes cannot resolve variables.
 *
 * This file and styles/tokens.css are the only places in web/src allowed to hold literal hex.
 */
export const MODEL_FALLBACK = ['#5F3DC4', '#0B7285', '#3B5BDB', '#495057'];

const RULES: Array<[RegExp, string]> = [
  // Ink palette: cool, distinct hues that read on light and dark and stay clear of the status colours.
  [/opus-5-5/, '#4C6EF5'], // blue
  [/opus-5/, '#1098AD'], // teal (checked after opus-5-5)
  [/fable-5/, '#845EF7'], // violet
  [/haiku-4-5/, '#74819A'], // slate
];

/** Req/min sparkline on the navy hero surface (lighter than --accent so it reads on the gradient). */
export const HERO_SPARK = '#A9BBF5';

/**
 * Dark-theme fallback for every CSS token charts.tsx reads through `cssVar()` (used before the
 * stylesheet is available, e.g. SSR or a detached render). Keys are the token names.
 */
export const TOKEN_FALLBACK: Record<string, string> = {
  '--chart-grid': '#262B35',
  '--chart-tick': '#959DAC',
  '--fg-2': '#BCC3CF',
  '--chart-accent': '#8FB0FF',
  '--chart-ok': '#6FD39C',
  '--chart-warn': '#EDC15A',
  '--chart-bad': '#FF8A80',
  '--chart-429': '#D08700',
  '--chart-401': '#845EF7',
  '--chart-403': '#74819A',
  '--chart-series-1': '#8FB0FF',
  '--chart-series-2': '#845EF7',
  '--chart-series-3': '#1098AD',
  '--chart-series-4': '#74819A',
  '--chart-series-5': '#495057',
  '--panel': '#13161C',
  '--line': '#262B35',
  '--hero-line': '#A9BBF5',
  '--hero-err': '#FF8A80',
  '--hero-tooltip-bg': '#0A1124',
  '--hero-tooltip-border': '#2A3454',
  '--hero-muted': '#A8B3D2',
  '--hero-text': '#E8ECF6',
};

export function strHash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export function modelColor(id: string): string {
  for (const [re, color] of RULES) if (re.test(id)) return color;
  return MODEL_FALLBACK[strHash(id) % MODEL_FALLBACK.length];
}

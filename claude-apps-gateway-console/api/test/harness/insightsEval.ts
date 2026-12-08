// In-memory evaluator for the exact Logs Insights grammar the routes emit (plan D5):
//   fields <list> | filter <expr> | stats <agg> as <alias>[, …] [by <g>[, bin(<n><unit>) as t]] | sort <f> asc|desc | limit N
// filter: and / or / not / parentheses; `f = != < <= > >= literal`; `f in ["a","b"]`; `ispresent(f)`; `f like /re/`
//         (`@message like /re/` matches the JSON of the whole line).
// stats:  sum(<cond or field>), count(), count_distinct(f), pct(f,p) (nearest-rank), max(f), min(f), latest(f).
// Semantics follow what the recorded fixtures show Insights doing: a comparison on an absent field is false, group
// fields that are absent on the row are omitted from the output row (not emitted as ''), only non-empty groups are
// returned, bin labels are 'YYYY-MM-DD HH:MM:SS.000' UTC floors, and every output value is a string.
// Anything outside this grammar throws `Unsupported Insights construct: … in query: …` so a route that starts
// emitting new syntax fails loudly instead of silently returning [].
import type { Row } from '../../src/core/logs.js';
import type { AuditLine } from './logGen.js';
import { nearestRank } from './percentile.js';

type Line = AuditLine & Record<string, unknown>;
type Pred = (row: Line) => boolean;

// a function declaration (not an arrow) so TypeScript narrows after `if (!x) unsupported(...)`
function unsupported(what: string, query: string): never { throw new Error(`Unsupported Insights construct: ${what} in query: ${query}`); }

/* ---------- lexer ---------- */
type Tok = { k: 'id' | 'str' | 'num' | 're' | 'op' | 'lp' | 'rp' | 'lb' | 'rb' | 'comma'; v: string };
function lex(src: string, query: string): Tok[] {
  const out: Tok[] = []; let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '(') { out.push({ k: 'lp', v: c }); i++; continue; }
    if (c === ')') { out.push({ k: 'rp', v: c }); i++; continue; }
    if (c === '[') { out.push({ k: 'lb', v: c }); i++; continue; }
    if (c === ']') { out.push({ k: 'rb', v: c }); i++; continue; }
    if (c === ',') { out.push({ k: 'comma', v: c }); i++; continue; }
    if (c === '"') { const j = src.indexOf('"', i + 1); if (j < 0) unsupported('unterminated string', query); out.push({ k: 'str', v: src.slice(i + 1, j) }); i = j + 1; continue; }
    if (c === '/') { const j = src.indexOf('/', i + 1); if (j < 0) unsupported('unterminated regex', query); out.push({ k: 're', v: src.slice(i + 1, j) }); i = j + 1; continue; }
    const op = /^(<=|>=|!=|=|<|>)/.exec(src.slice(i)); if (op) { out.push({ k: 'op', v: op[1] }); i += op[1].length; continue; }
    const num = /^-?\d+(\.\d+)?/.exec(src.slice(i)); if (num) { out.push({ k: 'num', v: num[0] }); i += num[0].length; continue; }
    const id = /^[@A-Za-z_][@A-Za-z0-9_.]*/.exec(src.slice(i)); if (id) { out.push({ k: 'id', v: id[0] }); i += id[0].length; continue; }
    unsupported(`character '${c}'`, query);
  }
  return out;
}

/* ---------- filter expression parser (recursive descent) ---------- */
const fieldOf = (row: Line, f: string): unknown => (f === '@message' ? JSON.stringify(row) : row[f]);
const isNumeric = (v: unknown) => typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v));

function compare(v: unknown, op: string, lit: { k: 'str' | 'num'; v: string }): boolean {
  if (v === undefined || v === null) return false;
  let cmp: number;
  if (lit.k === 'num' && isNumeric(v)) cmp = Number(v) - Number(lit.v);
  else { const a = String(v), b = lit.v; cmp = a < b ? -1 : a > b ? 1 : 0; }
  switch (op) {
    case '=': return cmp === 0; case '!=': return cmp !== 0; case '<': return cmp < 0;
    case '<=': return cmp <= 0; case '>': return cmp > 0; case '>=': return cmp >= 0;
  }
  return false;
}

class ExprParser {
  private i = 0;
  constructor(private toks: Tok[], private query: string) {}
  private peek() { return this.toks[this.i]; }
  private next() { return this.toks[this.i++]; }
  private isKw(w: string) { const t = this.peek(); return !!t && t.k === 'id' && t.v.toLowerCase() === w; }
  private expect(k: Tok['k'], v?: string): Tok { const t = this.next(); if (!t || t.k !== k || (v !== undefined && t.v !== v)) unsupported(`expected ${v ?? k} near '${t?.v ?? 'end'}'`, this.query); return t; }
  parseAll(): Pred { const p = this.or(); if (this.i < this.toks.length) unsupported(`trailing '${this.peek().v}'`, this.query); return p; }
  private or(): Pred { let l = this.and(); while (this.isKw('or')) { this.next(); const r = this.and(); const ll = l; l = (row) => ll(row) || r(row); } return l; }
  private and(): Pred { let l = this.not(); while (this.isKw('and')) { this.next(); const r = this.not(); const ll = l; l = (row) => ll(row) && r(row); } return l; }
  private not(): Pred { if (this.isKw('not')) { this.next(); const p = this.not(); return (row) => !p(row); } return this.atom(); }
  private atom(): Pred {
    const t = this.peek();
    if (!t) unsupported('empty expression', this.query);
    if (t.k === 'lp') { this.next(); const p = this.or(); this.expect('rp'); return p; }
    if (t.k === 'id' && t.v.toLowerCase() === 'ispresent') { this.next(); this.expect('lp'); const f = this.expect('id').v; this.expect('rp'); return (row) => { const v = fieldOf(row, f); return v !== undefined && v !== null && v !== ''; }; }
    if (t.k !== 'id') unsupported(`token '${t.v}'`, this.query);
    const f = this.next().v;
    if (this.isKw('like')) { this.next(); const r = this.expect('re').v; const re = new RegExp(r); return (row) => { const v = fieldOf(row, f); return v !== undefined && v !== null && re.test(String(v)); }; }
    if (this.isKw('in')) {
      this.next(); this.expect('lb'); const set = new Set<string>();
      for (;;) { const x = this.next(); if (!x || (x.k !== 'str' && x.k !== 'num')) unsupported(`in-list element '${x?.v ?? 'end'}'`, this.query); set.add(x.v); if (this.peek()?.k === 'comma') { this.next(); continue; } break; }
      this.expect('rb');
      return (row) => { const v = fieldOf(row, f); return v !== undefined && v !== null && set.has(String(v)); };
    }
    const op = this.peek();
    if (!op || op.k !== 'op') unsupported(`operator near '${f}'`, this.query);
    this.next();
    const lit = this.next();
    if (!lit || (lit.k !== 'str' && lit.k !== 'num')) unsupported(`literal near '${f} ${op.v}'`, this.query);
    return (row) => compare(fieldOf(row, f), op.v, lit as { k: 'str' | 'num'; v: string });
  }
}
function parseExpr(src: string, query: string): Pred { return new ExprParser(lex(src, query), query).parseAll(); }

/* ---------- helpers ---------- */
const splitTop = (s: string, sep: string) => {
  const out: string[] = []; let depth = 0, inStr = false, cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') inStr = !inStr;
    if (!inStr) { if (c === '(' || c === '[') depth++; else if (c === ')' || c === ']') depth--; }
    if (!inStr && depth === 0 && s.startsWith(sep, i)) { out.push(cur.trim()); cur = ''; i += sep.length - 1; continue; }
    cur += c;
  }
  if (cur.trim() !== '' || out.length) out.push(cur.trim());
  return out;
};
const BIN_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3600e3, d: 86400e3 };
export const binLabel = (tsMs: number, binMs: number) => new Date(Math.floor(tsMs / binMs) * binMs).toISOString().replace('T', ' ').replace('Z', '');
const fmt = (n: number) => (Number.isNaN(n) ? '' : Number.isInteger(n) ? String(n) : String(Number(n.toFixed(4))));
const tsOf = (row: Line) => Date.parse(row.ts);

/* ---------- stats ---------- */
type Agg = (rows: Line[]) => string;
function parseAgg(text: string, query: string): { alias: string; fn: Agg } {
  const m = /^(\w+)\s*\((.*)\)\s*(?:as\s+([@\w.]+))?$/s.exec(text.trim());
  if (!m) unsupported(`aggregate '${text}'`, query);
  const [, name, argsRaw, aliasRaw] = m; const args = argsRaw.trim(); const alias = aliasRaw ?? text.trim();
  const numericValues = (rows: Line[], f: string) => rows.map((r) => fieldOf(r, f)).filter(isNumeric).map(Number);
  switch (name) {
    case 'count': if (args !== '') unsupported(`count(${args})`, query); return { alias, fn: (rows) => String(rows.length) };
    case 'count_distinct': return { alias, fn: (rows) => String(new Set(rows.map((r) => fieldOf(r, args)).filter((v) => v !== undefined && v !== null && v !== '').map(String)).size) };
    case 'sum': {
      if (/^[@A-Za-z_][@A-Za-z0-9_.]*$/.test(args)) return { alias, fn: (rows) => fmt(numericValues(rows, args).reduce((a, b) => a + b, 0)) };
      const pred = parseExpr(args, query);
      return { alias, fn: (rows) => String(rows.filter(pred).length) };
    }
    case 'pct': {
      const [f, p] = splitTop(args, ',');
      if (!f || !p || !isNumeric(p)) unsupported(`pct(${args})`, query);
      return { alias, fn: (rows) => fmt(nearestRank(numericValues(rows, f), Number(p))) };
    }
    case 'max': case 'min': {
      const pick = name === 'max' ? Math.max : Math.min;
      return { alias, fn: (rows) => {
        const vals = rows.map((r) => fieldOf(r, args)).filter((v) => v !== undefined && v !== null && v !== '');
        if (!vals.length) return '';
        if (vals.every(isNumeric)) return fmt(pick(...vals.map(Number)));
        const s = vals.map(String).sort(); return name === 'max' ? s[s.length - 1] : s[0];
      } };
    }
    case 'latest': return { alias, fn: (rows) => { let best: Line | null = null; for (const r of rows) { if (fieldOf(r, args) === undefined) continue; if (!best || r['@timestamp'] > best['@timestamp']) best = r; } return best ? String(fieldOf(best, args)) : ''; } };
    default: return unsupported(`stats ${name}()`, query);
  }
}
type Group = { alias: string; of: (row: Line) => string | undefined };
function parseGroup(text: string, query: string): Group {
  const bin = /^bin\s*\(\s*(\d+)\s*([smhd])\s*\)\s*(?:as\s+([@\w.]+))?$/.exec(text.trim());
  if (bin) { const w = Number(bin[1]) * BIN_MS[bin[2]]; return { alias: bin[3] ?? 'bin', of: (row) => binLabel(tsOf(row), w) }; }
  const f = /^([@A-Za-z_][@A-Za-z0-9_.]*)(?:\s+as\s+([@\w.]+))?$/.exec(text.trim());
  if (!f) unsupported(`group '${text}'`, query);
  return { alias: f[2] ?? f[1], of: (row) => { const v = fieldOf(row, f[1]); return v === undefined || v === null ? undefined : String(v); } };
}
function runStats(spec: string, rows: Line[], query: string): Row[] {
  const by = splitTop(spec, ' by ');
  if (by.length > 2) unsupported('multiple by clauses', query);
  const aggs = splitTop(by[0], ',').map((a) => parseAgg(a, query));
  const groups = by[1] ? splitTop(by[1], ',').map((g) => parseGroup(g, query)) : [];
  const buckets = new Map<string, { vals: Array<string | undefined>; rows: Line[] }>();
  for (const r of rows) {
    const vals = groups.map((g) => g.of(r)); const key = JSON.stringify(vals);
    (buckets.get(key) ?? buckets.set(key, { vals, rows: [] }).get(key)!).rows.push(r);
  }
  if (!groups.length && !buckets.size) buckets.set('[]', { vals: [], rows: [] }); // ungrouped stats always yields one row
  return [...buckets.values()].map(({ vals, rows: rs }) => {
    const out: Row = {};
    groups.forEach((g, i) => { if (vals[i] !== undefined) out[g.alias] = vals[i]!; });
    for (const a of aggs) out[a.alias] = a.fn(rs);
    return out;
  });
}

/* ---------- pipeline ---------- */
export function evaluate(query: string, events: AuditLine[], from: Date, to: Date): Row[] {
  const stages = splitTop(query, ' | ').map((s) => s.trim()).filter(Boolean);
  const lo = from.getTime(), hi = to.getTime();
  let rows: Line[] = (events as Line[]).filter((e) => { const t = tsOf(e); return t >= lo && t <= hi; });
  let fields: string[] | null = null;
  let aggregated: Row[] | null = null;
  // Numeric-aware stable sort (numeric when every value is numeric, else string order); absent values sort last.
  const sortBy = <T>(list: T[], key: (r: T) => unknown, desc: boolean): T[] => {
    const vals = list.map(key);
    const numeric = vals.length > 0 && vals.every((v) => v !== undefined && isNumeric(v));
    const cmp = (a: unknown, b: unknown) => { if (a === undefined) return b === undefined ? 0 : 1; if (b === undefined) return -1; if (numeric) return Number(a) - Number(b); const x = String(a), y = String(b); return x < y ? -1 : x > y ? 1 : 0; };
    return list.map((r, i) => ({ r, i })).sort((p, q) => (desc ? cmp(vals[q.i], vals[p.i]) : cmp(vals[p.i], vals[q.i])) || p.i - q.i).map((x) => x.r);
  };
  for (const stage of stages) {
    const m = /^(\w+)\b\s*(.*)$/s.exec(stage); if (!m) unsupported(`stage '${stage}'`, query);
    const [, kw, rest] = m;
    switch (kw) {
      case 'fields': fields = splitTop(rest, ',').map((f) => f.trim()); if (fields.some((f) => !/^[@A-Za-z_][@A-Za-z0-9_.]*$/.test(f))) unsupported(`fields ${rest}`, query); break;
      case 'filter': { if (aggregated) unsupported('filter after stats', query); const p = parseExpr(rest, query); rows = rows.filter(p); break; }
      case 'stats': if (aggregated) unsupported('second stats', query); aggregated = runStats(rest, rows, query); break;
      case 'sort': {
        const s = /^([@\w.]+)(?:\s+(asc|desc))?$/i.exec(rest.trim()); if (!s) unsupported(`sort ${rest}`, query);
        const desc = (s[2] ?? 'asc').toLowerCase() === 'desc';
        if (aggregated) aggregated = sortBy(aggregated, (r) => r[s[1]], desc);
        else rows = sortBy(rows, (r) => fieldOf(r, s[1]), desc);
        break;
      }
      case 'limit': { const n = Number(rest.trim()); if (!Number.isInteger(n) || n < 0) unsupported(`limit ${rest}`, query); if (aggregated) aggregated = aggregated.slice(0, n); else rows = rows.slice(0, n); break; }
      default: unsupported(`stage '${kw}'`, query);
    }
  }
  if (aggregated) return aggregated;
  const list = fields ?? ['@timestamp', '@message'];
  return rows.map((r) => {
    const out: Row = { '@timestamp': r['@timestamp'] };
    for (const f of list) { const v = fieldOf(r, f); if (v !== undefined && v !== null) out[f] = String(v); }
    return out;
  });
}

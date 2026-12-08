// Spend meter pricing (pricing.overrides), compared with the AWS Price List when the table is shown.
// Read-only on the Models page; editable inside a catalog draft.
// Nothing about the comparison is stored: "Custom" simply means the row differs from today's AWS rates.
import { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { RATE_KEYS, priceKey, type Lint, type RateKey, type Rates, type RawModel, type RawPriceRow } from '@shared/policyEdit';
import { Badge, cn } from '@/components/ui';
import { FIELD } from '@/components/policy/edit/inputs';
import { BTN } from '@/components/policy/edit/DraftsPanel';
import { SCOPE_LABEL, fmtRate, sameRate, usePrices, type PriceResp } from '@/lib/catalog';

const RATE_LABEL: Record<RateKey, string> = { input: 'Input', output: 'Output', cache_read: 'Cache read', cache_write: 'Cache write (1 h)' };

/** One line of the table: a (model, upstream) the catalog maps, or a saved row whose model isn't mapped. */
export interface PriceLine { key: string; model: string; label: string; upstream: string; profile: string | null; row: RawPriceRow | null }
export function priceLines(models: RawModel[], rows: RawPriceRow[]): PriceLine[] {
  const out: PriceLine[] = [];
  for (const m of models) for (const [u, profile] of Object.entries(m.upstream_model ?? {})) {
    const key = priceKey({ upstream: u, model: m.id });
    out.push({ key, model: m.id, label: m.label ?? m.id, upstream: u, profile: profile || null, row: rows.find((r) => priceKey(r) === key) ?? null });
  }
  for (const r of rows) if (!out.some((l) => l.key === priceKey(r))) out.push({ key: priceKey(r), model: r.model, label: r.model, upstream: r.upstream, profile: null, row: r });
  return out;
}
const awsRates = (p: PriceResp | undefined): Partial<Rates> | null => (p && (p.status === 'found' || p.status === 'not_listed') ? p.rates : null);
const differing = (row: RawPriceRow, aws: Partial<Rates>) => RATE_KEYS.filter((k) => aws[k] !== undefined && !sameRate(row[k], aws[k]));
export const withRates = (line: PriceLine, rates: Partial<Rates>): RawPriceRow => ({ ...(line.row ?? {}), upstream: line.upstream, model: line.model, ...rates });

/** What today's AWS Price List says about a line, as a short chip plus detail. */
function Compare({ line, price, loading }: { line: PriceLine; price: PriceResp | undefined; loading: boolean }) {
  if (!line.profile) return <span className="text-xs text-fg-3">Not mapped in the catalog</span>;
  if (loading) return <span className="text-xs text-fg-3">Reading the AWS price list…</span>;
  if (!price) return <span className="text-xs text-fg-3">Unknown</span>;
  if (price.status === 'unsupported' || price.status === 'unreachable') return <span className="text-xs text-fg-3" title={price.message}>Can't compare: {price.message}</span>;
  const aws = price.rates;
  if (price.status === 'not_listed' && !Object.keys(aws).length) return <span className="text-xs text-fg-3">Not in the AWS price list ({price.source.service})</span>;
  if (!line.row) return <Badge sev="warn">No price row</Badge>;
  const diff = differing(line.row, aws);
  if (!diff.length) return <Badge sev="ok">Matches AWS</Badge>;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Badge sev="info">Custom</Badge>
      <span className="text-xs text-warn">AWS now {diff.map((k) => `${RATE_LABEL[k].toLowerCase()} ${fmtRate(aws[k])}`).join(' · ')}</span>
    </span>
  );
}

/** 2.2 → "2.20"; keeps extra decimals (0.375 stays 0.375). */
const rateText = (n: number | undefined) => { if (n === undefined) return ''; const dec = (String(n).split('.')[1] ?? '').length; return n.toFixed(Math.max(2, dec)); };
/** Rate cell: keeps what's typed ("2.") until it parses, so decimals can be entered naturally. */
export function RateInput({ label, value, onChange, disabled, invalid }: { label: string; value: number | undefined; onChange: (n: number | undefined) => void; disabled?: boolean; invalid?: boolean }) {
  const [text, setText] = useState(rateText(value));
  useEffect(() => { if (Number(text) !== value || (text === '' && value !== undefined)) setText(rateText(value)); }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input aria-label={label} inputMode="decimal" disabled={disabled} value={text}
      onChange={(e) => { const t = e.target.value; setText(t); if (t.trim() === '') onChange(undefined); else if (Number.isFinite(Number(t))) onChange(Number(t)); }}
      className={cn(FIELD, 'w-24 text-right font-mono tabular-nums', invalid && 'border-bad')} />
  );
}

export function PricingTable({ models, rows, editable, onChange, lints = [], changedProfiles, onKeepRates }: {
  models: RawModel[]; rows: RawPriceRow[]; editable?: boolean; onChange?: (rows: RawPriceRow[]) => void; lints?: Lint[];
  /** Lines whose profile changed in this draft: offer the new profile's AWS rates. */
  changedProfiles?: Set<string>; onKeepRates?: (key: string) => void;
}) {
  const lines = priceLines(models, rows);
  const prices = usePrices(lines.filter((l) => l.profile).map((l) => ({ profile: l.profile!, upstream: l.upstream })));
  const priceOf = (l: PriceLine) => (l.profile ? prices.get(`${l.profile}|${l.upstream}`) : undefined);
  const put = (line: PriceLine, next: RawPriceRow | null) => {
    const others = rows.filter((r) => priceKey(r) !== line.key);
    if (!next) return onChange?.(others);
    const at = rows.findIndex((r) => priceKey(r) === line.key);
    onChange?.(at >= 0 ? rows.map((r, i) => (i === at ? next : r)) : [...others, next]);
  };
  const readAt = [...prices.values()].map((p) => (p.data && 'source' in p.data ? p.data.source.readAt : null)).find(Boolean);
  if (!lines.length) return <p className="px-4 py-3 text-sm text-fg-3">No models in the catalog.</p>;
  return (
    <div className="space-y-2">
      <div className="overflow-x-auto rounded-ctl border border-line">
        <table className="tbl min-w-[760px]" aria-label="Pricing for the spend meter">
          <thead><tr>
            <th scope="col">Model</th>
            {RATE_KEYS.map((k) => <th key={k} scope="col" className="text-right">{RATE_LABEL[k]}</th>)}
            <th scope="col">vs AWS today</th>
            {editable && <th scope="col"><span className="sr-only">Actions</span></th>}
          </tr></thead>
          <tbody>
            {lines.map((l) => {
              const p = priceOf(l); const aws = awsRates(p?.data);
              const rowLints = lints.filter((x) => x.key === `pricing.${l.key}`);
              const canReset = editable && aws && RATE_KEYS.every((k) => aws[k] !== undefined) && (!l.row || differing(l.row, aws).length > 0);
              const prompt = editable && changedProfiles?.has(l.key) && l.row && aws && differing(l.row, aws).length > 0 && p?.data && 'source' in p.data;
              return (
                <tr key={l.key} className="align-top">
                  <td>
                    <div className="font-medium text-fg">{l.label}</div>
                    <div className="font-mono text-xs text-fg-3">{l.model}{models.length && new Set(lines.map((x) => x.upstream)).size > 1 ? ` · ${l.upstream}` : ''}</div>
                    {p?.data && 'source' in p.data && <div className="text-xs text-fg-3">{SCOPE_LABEL[p.data.source.scope]} profile</div>}
                  </td>
                  {RATE_KEYS.map((k) => (
                    <td key={k} className="text-right">
                      {editable
                        ? <RateInput label={`${l.model} ${RATE_LABEL[k]}`} value={l.row?.[k] as number | undefined} invalid={rowLints.some((x) => x.severity === 'error' && x.message.includes(k))}
                            onChange={(n) => put(l, { ...withRates(l, {}), [k]: n })} />
                        : <span className="font-mono tabular-nums">{fmtRate(l.row?.[k] as number | undefined)}</span>}
                    </td>
                  ))}
                  <td>
                    <Compare line={l} price={p?.data} loading={!!p?.loading} />
                    {prompt && (
                      <div role="status" className="mt-1.5 rounded-ctl border border-line border-l-[3px] border-l-warn px-2.5 py-1.5 text-xs text-fg-2">
                        The profile changed; this row still has the previous rates. Use the {SCOPE_LABEL[(p!.data as { source: { scope: 'geo' | 'global' | 'region' } }).source.scope].toLowerCase()} AWS rates?
                        <span className="mt-1 flex gap-1.5">
                          <button type="button" className={BTN} onClick={() => { put(l, withRates(l, aws!)); onKeepRates?.(l.key); }}>Update</button>
                          <button type="button" className={BTN} onClick={() => onKeepRates?.(l.key)}>Keep rates</button>
                        </span>
                      </div>
                    )}
                    {rowLints.map((x, i) => <p key={i} role={x.severity === 'error' ? 'alert' : undefined} className={cn('mt-1 text-xs', x.severity === 'error' ? 'text-bad' : 'text-warn')}>{x.message}</p>)}
                  </td>
                  {editable && (
                    <td className="whitespace-nowrap text-right">
                      {canReset && <button type="button" className={BTN} onClick={() => put(l, withRates(l, aws!))}><RefreshCw size={12} aria-hidden /> {l.row ? 'Reset to AWS price' : 'Use AWS price'}</button>}
                      {l.row && !l.profile && <button type="button" className={BTN} onClick={() => put(l, null)} aria-label={`Remove the price row for ${l.model}`}><X size={12} aria-hidden /> Remove row</button>}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-fg-3">
        $ per million tokens. AWS rates: the AWS Price List for each upstream's region, Standard tier, the profile's type, read when this table opened{readAt ? ` (${new Date(readAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})` : ''}. Nothing is stored. Private pricing isn't in the price list, so a Custom row can differ on purpose.
      </p>
    </div>
  );
}

/** One model's meter rates (every upstream it maps) with today's AWS comparison: the Models page side sheet. */
export function ModelRates({ model, rows }: { model: RawModel; rows: RawPriceRow[] }) {
  // Only this model's rows: priceLines also lists saved rows for models outside the list it's given.
  const lines = priceLines([model], rows.filter((r) => r.model === model.id));
  const prices = usePrices(lines.filter((l) => l.profile).map((l) => ({ profile: l.profile!, upstream: l.upstream })));
  if (!lines.length) return <p className="text-sm text-fg-3">Not mapped to an upstream.</p>;
  return (
    <div className="space-y-3">
      {lines.map((l) => {
        const p = l.profile ? prices.get(`${l.profile}|${l.upstream}`) : undefined;
        return (
          <div key={l.key} className="space-y-1.5">
            {lines.length > 1 && <div className="kicker">{l.upstream}</div>}
            <div className="overflow-x-auto rounded-ctl border border-line">
              <table className="tbl" aria-label={`Meter rates for ${l.model}${lines.length > 1 ? ` on ${l.upstream}` : ''}`}>
                <thead><tr>{RATE_KEYS.map((k) => <th key={k} scope="col" className="text-right">{RATE_LABEL[k]}</th>)}</tr></thead>
                <tbody><tr>{RATE_KEYS.map((k) => <td key={k} className="text-right font-mono tabular-nums">{fmtRate(l.row?.[k] as number | undefined)}</td>)}</tr></tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-fg-3">
              <Compare line={l} price={p?.data} loading={!!p?.loading} />
              {p?.data && 'source' in p.data && <span>AWS list price · {SCOPE_LABEL[p.data.source.scope].toLowerCase()} profile · read when this opened</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

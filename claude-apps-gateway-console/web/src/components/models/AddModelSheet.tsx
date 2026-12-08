// Add a model: pick a model Bedrock offers in this account and its profile type (or type a
// profile id), check it's ready to serve, take the AWS price (editable), then choose who gets it. Every state is drawn:
// listing (1a), pick (1b), listing failed (1c), nothing new (1d), typed id invalid (1e), checking (2a), ready (2b),
// blocking check (2c), warning only (2d), price unreachable / not listed (2e), test call failed (2f), offer (3a), many
// policies (3b). Next is disabled only with a stated reason. Closing with choices made asks first. Nothing is written
// until "Add to catalog draft"; policies change in their own draft after the catalog publishes.
import { useEffect, useMemo, useState } from 'react';
import { Check, CircleAlert, CircleDashed, RefreshCw } from 'lucide-react';
import { MODEL_ID_RE, RATE_KEYS, isBase, matchKey, modelDisplayName, policyLabel, suggestModelId, type RateKey, type Rates, type RawModel, type RawPolicy, type RawPriceRow } from '@shared/policyEdit';
import { Sheet, Skeleton, cn } from '@/components/ui';
import { confirmAction, errorText } from '@/components/feedback';
import { FIELD } from '@/components/policy/edit/inputs';
import { BTN, PRIMARY } from '@/components/policy/edit/DraftsPanel';
import { FlowTracker } from '@/components/flow/FlowBar';
import { RateInput } from './Pricing';
import { hhmm } from './TestCall';
import { PROFILE_RE, SCOPE_LABEL, fmtRate, runProbe, sameRate, useDiscover, usePrice, useReadiness, type DiscoverVariant, type ProbeResp } from '@/lib/catalog';

const RATE_LABEL: Record<RateKey, string> = { input: 'Input', output: 'Output', cache_read: 'Cache read', cache_write: 'Cache write (1 h)' };
const lbl = 'mb-1 block text-xs font-medium text-fg-3';
const rateOk = (n: number | undefined) => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 10000;
/** Many policies: search, tick all, and a count. */
const MANY_POLICIES = 6;

export interface AddResult { model: RawModel; row: RawPriceRow; offer: string[] }

/** Model → Ready & priced → Offer, in the change flow's tracker style. */
function Steps({ step }: { step: number }) {
  return <FlowTracker width={null} steps={['Model', 'Ready & priced', 'Offer'].map((label, i) => ({ label, state: step === i ? 'current' : step > i ? 'done' : 'todo' }))} />;
}

function Variant({ v, on, upstream, onPick }: { v: DiscoverVariant; on: boolean; upstream: string; onPick: () => void }) {
  const price = usePrice(v.profileId, upstream);
  const r = price.data && (price.data.status === 'found' || price.data.status === 'not_listed') ? price.data.rates : null;
  return (
    <button type="button" role="radio" aria-checked={on} onClick={onPick} className={cn('rounded-ctl border p-2.5 text-left text-xs', on ? 'border-accent ring-1 ring-accent bg-accent/5' : 'border-line hover:bg-panel-2')}>
      <div className="font-medium text-fg">{SCOPE_LABEL[v.scope]} <span className="font-mono font-normal text-fg-3">{v.profileId}</span></div>
      <div className="mt-1 text-fg-2">{v.scope === 'global' ? 'May route to any commercial AWS region.' : v.scope === 'geo' ? `Stays in this geography${v.regions.length ? `: ${v.regions.join(', ')}` : ''}.` : 'This region only.'}</div>
      <div className="mt-1 text-fg-3">{v.status !== 'ACTIVE' ? `Profile ${v.status.toLowerCase()} · ` : ''}{r?.input !== undefined ? `AWS $${fmtRate(r.input)} in · $${fmtRate(r.output)} out per M tokens` : price.isLoading ? 'Reading AWS price…' : 'AWS price not listed'}</div>
    </button>
  );
}

const Icon = ({ state, blocking }: { state: 'ok' | 'fail' | 'unknown' | 'pending'; blocking?: boolean }) =>
  state === 'ok' ? <Check size={14} className="shrink-0 text-ok" aria-label="ok" />
    : state === 'fail' ? <CircleAlert size={14} className={cn('shrink-0', blocking ? 'text-bad' : 'text-warn')} aria-label={blocking ? 'blocking' : 'warning'} />
    : <CircleDashed size={14} className="shrink-0 text-fg-3" aria-label={state === 'pending' ? 'checking' : 'unknown'} />;

export function AddModelSheet({ models, upstreams, policies, onAdd, onClose }: { models: RawModel[]; upstreams: string[]; policies: RawPolicy[]; onAdd: (r: AddResult) => void; onClose: () => void }) {
  const [step, setStep] = useState(0);
  const disc = useDiscover();
  const [q, setQ] = useState('');
  const [base, setBase] = useState<string | null>(null);
  const [profile, setProfile] = useState('');
  const [manual, setManual] = useState(false);
  const [upstream, setUpstream] = useState(upstreams[0] ?? '');
  const [id, setId] = useState('');
  const [label, setLabel] = useState('');
  const mapped = useMemo(() => new Map(models.flatMap((m) => Object.values(m.upstream_model ?? {}).map((p) => [p, m.label ?? m.id] as const))), [models]);
  const fresh = (disc.data?.models ?? []).filter((m) => !m.variants.some((v) => mapped.has(v.profileId)));
  const list = fresh.filter((m) => m.name.toLowerCase().includes(q.trim().toLowerCase()));
  const chosen = disc.data?.models.find((m) => m.base === base);
  const pickProfile = (p: string, name?: string) => { setProfile(p); setId(suggestModelId(p)); setLabel(name ?? modelDisplayName(p)); };
  const idErr = !id ? null : !MODEL_ID_RE.test(id) ? 'Lowercase letters, digits, ".", "_" and "-", up to 64.' : models.some((m) => m.id === id) ? 'Another model already uses this id.' : null;
  const profileErr = profile && !PROFILE_RE.test(profile) ? 'Use an Anthropic inference profile id such as us.anthropic.claude-sonnet-5-5.' : profile && mapped.has(profile) ? `The catalog already maps this profile (${mapped.get(profile)}).` : null;
  const listFailed = disc.error ? errorText(disc.error) : disc.data && !disc.data.available ? disc.data.reason ?? 'Bedrock didn\'t answer.' : null;

  // Step 2: readiness and price.
  const ready = useReadiness(step >= 1 ? profile : null, step >= 1 ? upstream : null);
  const price = usePrice(step >= 1 ? profile : null, step >= 1 ? upstream : null);
  const aws: Partial<Rates> = price.data && (price.data.status === 'found' || price.data.status === 'not_listed') ? price.data.rates : {};
  const [rates, setRates] = useState<Partial<Rates>>({});
  const [touched, setTouched] = useState(false);
  useEffect(() => { if (!touched) setRates(aws); }, [JSON.stringify(aws)]); // eslint-disable-line react-hooks/exhaustive-deps
  const [probe, setProbe] = useState<{ r: ProbeResp | null; error: string | null; profile: string } | null>(null);
  const [probing, setProbing] = useState(false);
  const runTest = async (freshCall: boolean) => {
    if (probing) return;
    setProbing(true);
    try { setProbe({ r: await runProbe(profile, freshCall), error: null, profile }); }
    catch (e) { setProbe({ r: null, error: errorText(e), profile }); }
    finally { setProbing(false); }
  };
  const test = probe?.profile === profile ? probe : null;
  const blockingCheck = ready.data?.checks.find((c) => c.blocking && c.state === 'fail');
  const badRates = RATE_KEYS.filter((k) => !rateOk(rates[k]));
  const customRates = RATE_KEYS.filter((k) => aws[k] !== undefined && rates[k] !== undefined && !sameRate(rates[k], aws[k]));

  // Step 3: who gets it. Policies with their own model list can take it; group policies without one inherit the base.
  const baseP = policies.find(isBase);
  const own = (p: RawPolicy) => Array.isArray(p.cli?.availableModels);
  const [offer, setOffer] = useState<Set<string>>(() => new Set(baseP && own(baseP) ? [matchKey(baseP)] : []));
  const [catalogOnly, setCatalogOnly] = useState(false);
  const [pq, setPq] = useState('');
  const many = policies.length > MANY_POLICIES;
  const ownList = policies.filter(own);
  const shownPolicies = policies.filter((p) => !pq || policyLabel(p).toLowerCase().includes(pq.toLowerCase()) || (p.match.groups ?? []).some((g) => g.toLowerCase().includes(pq.toLowerCase())));

  const name = label.trim() || id || profile;
  const dirty = profile ? `You picked ${name}${step >= 1 ? ' and checked it' : ''}. Nothing has been added to the draft.` : false;
  const cancel = async () => {
    if (dirty && !(await confirmAction({ title: 'Discard this model?', body: <p>{dirty}</p>, confirmLabel: 'Discard', cancelLabel: 'Keep going' }))) return;
    onClose();
  };
  const next0 = !profile ? 'Pick a model or enter a profile id' : profileErr ?? (!id ? 'Enter a gateway id' : idErr ? `Gateway id: ${idErr}` : !upstream ? 'Choose an upstream' : null);
  const next1 = ready.isLoading ? 'Checking…' : blockingCheck ? `Blocked: ${blockingCheck.text}` : badRates.length ? `Enter ${badRates.map((k) => RATE_LABEL[k].toLowerCase()).join(', ')}: each above 0 and at most 10000` : null;
  const next2 = !catalogOnly && offer.size === 0 ? 'Tick a policy, or choose Catalog only' : null;

  const finish = () => onAdd({
    model: { id, ...(label.trim() ? { label: label.trim() } : {}), upstream_model: { [upstream]: profile } },
    row: { upstream, model: id, ...(rates as Rates) },
    offer: catalogOnly ? [] : [...offer],
  });
  const why = step === 0 ? next0 : step === 1 ? next1 : next2;
  const footer = (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {why && <span className="mr-auto text-xs text-fg-3">Next: {why}{why.endsWith('…') ? '' : '.'}</span>}
      {step === 0 ? <button type="button" className={BTN} onClick={() => { void cancel(); }}>Cancel</button> : <button type="button" className={BTN} onClick={() => setStep(step - 1)}>Back</button>}
      {step === 0 && <button type="button" className={PRIMARY} disabled={!!next0} title={next0 ?? undefined} onClick={() => setStep(1)}>Next</button>}
      {step === 1 && <button type="button" className={PRIMARY} disabled={!!next1} title={next1 ?? undefined} onClick={() => setStep(2)}>Next</button>}
      {step === 2 && <button type="button" className={PRIMARY} disabled={!!next2} title={next2 ?? undefined} onClick={finish}>Add to catalog draft</button>}
    </div>
  );

  return (
    // ✕, Esc, the scrim and ‹ back all go through cancel(), so they ask the same "Discard this model?" as Cancel.
    <Sheet open onClose={() => { void cancel(); }} title="Add a model" width={620} footer={footer} backLabel="Catalog draft">
      <div className="space-y-4 text-sm">
        <div className="sticky -top-4 z-10 -mx-4 -mt-4 border-b border-line bg-panel pt-1"><Steps step={step} /></div>
        {step === 0 && (
          <>
            {!manual && (
              <div>
                <span className={lbl}>Available on Bedrock in this account{disc.data?.available && fresh.length ? ' · Anthropic profiles not in the catalog' : ''}</span>
                {disc.isLoading && (
                  <div aria-busy className="space-y-1.5 rounded-ctl border border-line p-3">
                    <p className="text-xs text-fg-3">Listing Bedrock inference profiles…</p>
                    {[0, 1, 2].map((i) => <Skeleton key={i} h={18} w={`${80 - i * 12}%`} />)}
                  </div>
                )}
                {listFailed && (
                  <div role="alert" className="rounded-ctl border border-line border-l-[3px] border-l-warn px-3 py-2 text-xs text-fg-2">
                    <p className="font-semibold text-fg">Couldn't list Bedrock profiles.</p>
                    <p className="mt-0.5 font-mono">{listFailed}</p>
                    <p className="mt-1"><button type="button" className="text-accent" onClick={() => disc.refetch()}>Retry</button> · <button type="button" className="text-accent" onClick={() => setManual(true)}>Enter a profile id instead</button></p>
                  </div>
                )}
                {disc.data?.available && !fresh.length && (
                  <p className="rounded-ctl border border-line px-3 py-2 text-xs text-fg-2">Every Anthropic inference profile in this account is already in the catalog. <button type="button" className="text-accent" onClick={() => setManual(true)}>Enter a profile id</button> for one that isn't listed yet.</p>
                )}
                {disc.data?.available && fresh.length > 0 && (
                  <>
                    <input aria-label="Search models" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search models" className={cn(FIELD, 'mb-1.5 w-full')} />
                    <ul role="listbox" aria-label="Models" className="max-h-56 divide-y divide-line/60 overflow-y-auto rounded-ctl border border-line">
                      {list.map((m) => (
                        <li key={m.base} role="option" aria-selected={base === m.base}>
                          <button type="button" onClick={() => { setBase(m.base); const v = m.variants[0]; pickProfile(v.profileId, m.name); }} className={cn('flex w-full items-center justify-between px-3 py-1.5 text-left', base === m.base ? 'bg-accent/5 shadow-[inset_3px_0_0_rgb(var(--accent))]' : 'hover:bg-panel-2')}>
                            <span><span className="font-medium text-fg">{m.name}</span> <span className="text-xs text-fg-3">{m.variants.map((v) => SCOPE_LABEL[v.scope]).join(' · ')}</span></span>
                            <span className="text-xs text-fg-3">{m.variants.every((v) => v.status === 'ACTIVE') ? 'Active' : m.variants.map((v) => v.status.toLowerCase()).join(' / ')}</span>
                          </button>
                        </li>
                      ))}
                      {!list.length && <li className="px-3 py-2 text-xs text-fg-3">No other Anthropic profiles match "{q}".</li>}
                    </ul>
                    <p className="mt-1 text-xs text-fg-3">{models.length} model{models.length === 1 ? '' : 's'} already in the catalog {models.length === 1 ? 'is' : 'are'} left out.</p>
                  </>
                )}
              </div>
            )}
            {upstreams.length > 1 && (
              <label className="block"><span className={lbl}>Upstream</span>
                <select aria-label="Upstream" value={upstream} onChange={(e) => setUpstream(e.target.value)} className={cn(FIELD, 'w-full')}>{upstreams.map((u) => <option key={u} value={u}>{u}</option>)}</select></label>
            )}
            {chosen && !manual && (
              <div><span className={lbl}>Profile type for {chosen.name}</span>
                <div role="radiogroup" aria-label="Profile type" className="grid gap-2 sm:grid-cols-2">{chosen.variants.map((v) => <Variant key={v.profileId} v={v} on={profile === v.profileId} upstream={upstream} onPick={() => pickProfile(v.profileId, chosen.name)} />)}</div>
              </div>
            )}
            {manual && (
              <label className="block"><span className={lbl}>Inference profile id</span>
                <input aria-label="Inference profile id" value={profile} onChange={(e) => pickProfile(e.target.value.trim())} placeholder="us.anthropic.claude-sonnet-5-5" className={cn(FIELD, 'w-full font-mono', profileErr && 'border-bad')} />
                {profileErr ? <span role="alert" className="mt-1 block text-xs text-bad">{profileErr}</span> : <span className="mt-1 block text-xs text-fg-3">Readiness and the AWS price are checked on it in the next step.</span>}</label>
            )}
            {profile && (
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block"><span className={lbl}>Gateway id</span>
                  <input aria-label="Gateway id" value={id} onChange={(e) => setId(e.target.value.trim())} className={cn(FIELD, 'w-full font-mono', idErr && 'border-bad')} />
                  <span className={cn('mt-1 block text-xs', idErr ? 'text-bad' : 'text-fg-3')} role={idErr ? 'alert' : undefined}>{idErr ?? 'What clients and policies use. Lowercase, unique.'}</span></label>
                <label className="block"><span className={lbl}>Label</span>
                  <input aria-label="Label" value={label} onChange={(e) => setLabel(e.target.value)} className={cn(FIELD, 'w-full')} />
                  <span className="mt-1 block text-xs text-fg-3">Shown in Desktop's model picker.</span></label>
              </div>
            )}
            {!manual && disc.data?.available && fresh.length > 0 && <p className="text-xs text-fg-3">Not listed? <button type="button" className="text-accent" onClick={() => setManual(true)}>Enter a profile id</button></p>}
            {next0 && profile && <p className="text-xs text-fg-3">Next: {next0}.</p>}
          </>
        )}

        {step === 1 && (
          <>
            <div>
              <span className={cn(lbl, 'flex flex-wrap items-baseline justify-between gap-2')}><span>Ready to serve <span className="font-mono">{profile}</span> on {upstream}</span>{ready.data && !ready.isFetching && !blockingCheck && <button type="button" className="text-xs font-normal text-accent" onClick={() => ready.refetch()}>Check again</button>}</span>
              <ul className="divide-y divide-line/60 rounded-ctl border border-line" aria-busy={ready.isLoading || undefined}>
                {ready.isLoading && [0, 1, 2].map((i) => <li key={i} className="flex items-center gap-2 px-3 py-1.5 text-xs"><Icon state="pending" /><Skeleton h={12} w={`${70 - i * 10}%`} /></li>)}
                {ready.error && (
                  <li className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs"><Icon state="unknown" /><span className="flex-1 text-fg-2">The readiness checks couldn't run: <span className="font-mono">{errorText(ready.error)}</span></span><button type="button" className="text-accent" onClick={() => ready.refetch()}>Check again</button></li>
                )}
                {(ready.data?.checks ?? []).map((c) => (
                  <li key={c.id} className="flex gap-2 px-3 py-1.5 text-xs">
                    <Icon state={c.state} blocking={c.blocking} />
                    <span className="min-w-0"><span className="text-fg">{c.text}</span>
                      {c.fix && <span className="block text-fg-3">Fix: {c.fix}{c.blocking && c.state === 'fail' && <> · <button type="button" className="text-accent" onClick={() => ready.refetch()}>Check again</button></>}</span>}
                      {c.state === 'fail' && !c.blocking && <span className="block text-fg-3">{c.id === 'retention' ? 'You can add it and switch the mode in Bedrock settings later; until then calls fail.' : c.id === 'guardrail' ? 'You can add it now. Until that deploy runs, calls to it work but aren\'t checked by the guardrail.' : 'You can still add it and fix this in AWS later; until then calls fail.'}</span>}</span>
                  </li>
                ))}
                <li className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs">
                  <Icon state={!test ? 'unknown' : test.r?.ok ? 'ok' : 'fail'} />
                  <span className="min-w-0 flex-1" aria-live="polite">
                    {probing ? <span className="text-fg">Calling Bedrock…</span>
                      : !test ? <span className="text-fg">Test call · optional, sends 5 tokens</span>
                      : test.r?.ok ? <><span className="text-fg">Test call answered in {test.r.ms} ms · {hhmm(test.r.at)}</span><span className="block text-fg-3">as the Admin Center's own role, not the gateway's</span></>
                      : <span role="alert"><span className="text-fg">Test call failed · </span><span className="font-mono">{test.error ?? test.r?.error ?? 'no answer'}</span><span className="block text-fg-3">The checks above decide readiness; the test uses the Admin Center's role.</span></span>}
                  </span>
                  <button type="button" className={BTN} disabled={probing} onClick={() => { void runTest(true); }}>{probing ? 'Running…' : !test ? 'Run' : test.r?.ok ? 'Run again' : 'Retry'}</button>
                </li>
              </ul>
            </div>
            <div>
              <span className={lbl}>Price for the spend meter · $ per million tokens</span>
              {price.isLoading && <p className="text-fg-3">Reading the AWS price list…</p>}
              {price.error && <p className="mb-1.5 text-xs text-warn">The AWS price couldn't be read: {errorText(price.error)}. Enter all four rates, or <button type="button" className="text-accent" onClick={() => price.refetch()}><RefreshCw size={11} className="inline" aria-hidden /> retry</button>.</p>}
              {price.data?.status === 'not_listed' && <p className="mb-1.5 text-xs text-warn">{Object.keys(aws).length ? `The AWS price list has no ${price.data.missing.join(', ')} rate for ${price.data.source.service}.` : `${price.data.source.service} isn't in the AWS price list for ${price.data.source.region} yet.`} Enter the missing rates.</p>}
              {(price.data?.status === 'unreachable' || price.data?.status === 'unsupported') && <p className="mb-1.5 text-xs text-warn">{price.data.message} Enter all four rates{price.data.status === 'unreachable' ? <>, or <button type="button" className="text-accent" onClick={() => price.refetch()}><RefreshCw size={11} className="inline" aria-hidden /> retry</button></> : ''}.</p>}
              <table className="tbl" aria-label="Price">
                <thead><tr><th scope="col">Rate</th><th scope="col" className="text-right">AWS price</th><th scope="col" className="text-right">Gateway uses</th><th scope="col"><span className="sr-only">State</span></th></tr></thead>
                <tbody>{RATE_KEYS.map((k) => {
                  const custom = aws[k] !== undefined && rates[k] !== undefined && !sameRate(rates[k], aws[k]);
                  return (
                    <tr key={k}>
                      <td>{RATE_LABEL[k]}</td>
                      <td className="text-right font-mono tabular-nums">{fmtRate(aws[k])}</td>
                      <td className="text-right"><RateInput label={`Gateway uses ${RATE_LABEL[k]}`} value={rates[k]} invalid={rates[k] !== undefined && !rateOk(rates[k])} onChange={(n) => { setTouched(true); setRates((r) => ({ ...r, [k]: n })); }} /></td>
                      <td className="whitespace-nowrap text-xs">{custom && <><span className="text-accent">Custom</span> <button type="button" className="text-accent underline" onClick={() => setRates((r) => ({ ...r, [k]: aws[k] }))}>Reset</button></>}</td>
                    </tr>
                  );
                })}</tbody>
              </table>
              {price.data && 'source' in price.data && price.data.status !== 'unreachable' && (
                <p className="mt-1 text-xs text-fg-3">AWS price list, {price.data.source.region}, {price.data.source.tier} tier, {SCOPE_LABEL[price.data.source.scope].toLowerCase()} profile{price.data.source.publishedAt ? `, published ${price.data.source.publishedAt.slice(0, 10)}` : ''}. The gateway meters with "Gateway uses"; edit a rate for private pricing.</p>
              )}
              {customRates.length > 0 && <p className="mt-1 text-xs text-fg-3">{customRates.map((k) => RATE_LABEL[k]).join(', ')} {customRates.length === 1 ? 'differs' : 'differ'} from AWS (private pricing). Reset restores the AWS rate.</p>}
              {badRates.length > 0 && <p className="mt-1 text-xs text-fg-3">All four rates are needed, each above 0 and at most 10000.{badRates.some((k) => rates[k] !== undefined) ? ` ${badRates.filter((k) => rates[k] !== undefined).map((k) => `${RATE_LABEL[k]} must be above 0 and at most 10000.`).join(' ')}` : ''}</p>}
            </div>
          </>
        )}

        {step === 2 && (
          <>
            <span className={lbl}>Who gets {name}?</span>
            <div role="radiogroup" aria-label="Offer" className="space-y-2">
              <div className={cn('rounded-ctl border p-3', !catalogOnly ? 'border-accent ring-1 ring-accent' : 'border-line')}>
                <label className="flex items-center gap-2 font-medium text-fg"><input type="radio" name="offer" checked={!catalogOnly} onChange={() => setCatalogOnly(false)} /> Add to policies{many ? ` · ${offer.size} of ${policies.length} ticked` : ''}</label>
                <p className="mt-0.5 text-xs text-fg-3">Adds it as the last model of each policy you tick, so no one's default changes.</p>
                {many && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                    <input type="search" aria-label="Search policies" value={pq} onChange={(e) => setPq(e.target.value)} placeholder={`Search ${policies.length} policies`} className={cn(FIELD, 'h-7 flex-1')} disabled={catalogOnly} />
                    <button type="button" className="text-accent disabled:opacity-50" disabled={catalogOnly} onClick={() => setOffer(new Set(ownList.map(matchKey)))}>Tick all {ownList.length} with their own list</button>
                    <span aria-hidden>·</span>
                    <button type="button" className="text-accent disabled:opacity-50" disabled={catalogOnly} onClick={() => setOffer(new Set())}>Clear</button>
                  </div>
                )}
                <ul className={cn('mt-2 space-y-1 text-xs', many && 'max-h-60 overflow-y-auto')}>
                  {shownPolicies.map((p) => {
                    const k = matchKey(p);
                    const n = own(p) ? (p.cli!.availableModels as unknown[]).length : 0;
                    const sub = isBase(p) ? 'base' : p.match.groups?.length ? `group ${p.match.groups.join(', ')}` : '';
                    return (
                      <li key={k}>
                        {own(p)
                          ? <label className="flex items-center gap-2"><input type="checkbox" disabled={catalogOnly} checked={offer.has(k)} onChange={(e) => setOffer((s) => { const x = new Set(s); if (e.target.checked) x.add(k); else x.delete(k); return x; })} /> {policyLabel(p)}{(sub || many) && <span className="text-fg-3">{sub ? ` · ${sub}` : ''}{many ? ` · ${n} model${n === 1 ? '' : 's'}` : ''}</span>}</label>
                          : <span className="pl-5 text-fg-3">{policyLabel(p)} · {isBase(p) ? 'has no model list' : 'inherits the base list'}</span>}
                      </li>
                    );
                  })}
                  {!shownPolicies.length && <li className="text-fg-3">No policy matches "{pq}".</li>}
                </ul>
              </div>
              <label className={cn('flex flex-col rounded-ctl border p-3', catalogOnly ? 'border-accent ring-1 ring-accent' : 'border-line')}>
                <span className="flex items-center gap-2 font-medium text-fg"><input type="radio" name="offer" checked={catalogOnly} onChange={() => setCatalogOnly(true)} /> Catalog only</span>
                <span className="mt-0.5 pl-5 text-xs text-fg-3">No policy lists it yet; Models shows it as offered nowhere.</span>
              </label>
            </div>
            <p className="rounded-ctl border border-line border-l-[3px] border-l-accent px-3 py-2 text-xs text-fg-2">Publishing the catalog draft adds the model and its price row. A policy can only list a model the published catalog has, so the policy change opens as its own draft right after that publish. People get it after the gateway image is built and deployed.</p>
          </>
        )}
      </div>
    </Sheet>
  );
}

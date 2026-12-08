import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import type { GuardrailCoverage, GuardrailResp } from '@/lib/api';
import { Badge, Empty, InfoHint, KV, LegendDots, Mono, Panel, Rows, Unavailable } from '@/components/ui';
import { C, StackedBars } from '@/components/charts';
import { fmtInt } from '@/lib/format';

// The Bedrock guardrail Bedrock applies to every call to the models it lists (account- or organization-level
// enforcement). Facts read from Bedrock now, which gateway models it covers, and block counts over the selected range
// from CloudWatch. Read-only: the guardrail is changed by the add-on stack, not here.

/** "Gateway models" row: every catalog model the gateway sends to Bedrock, checked or not by the enforced guardrail. */
function CoverageValue({ c }: { c: GuardrailCoverage | null | undefined }) {
  if (!c) return <span className="text-fg-3">—</span>;
  if (c.error && !c.models.length) return <span className="text-fg-3">{c.error}</span>;
  const off = c.models.filter((m) => m.covered === false), unknown = c.models.filter((m) => m.covered === null);
  const ids = (xs: GuardrailCoverage['models']) => [...new Set(xs.map((m) => m.id))].join(', ');
  const total = new Set(c.models.map((m) => m.id)).size, offN = new Set(off.map((m) => m.id)).size;
  return (
    <div className="space-y-1">
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {offN ? <Badge sev="warn">{offN} of {total} not checked</Badge> : unknown.length ? <Badge sev="off">{total - new Set(unknown.map((m) => m.id)).size} of {total} confirmed</Badge> : <Badge sev="ok">All {total} checked</Badge>}
        <InfoHint><div className="space-y-0.5">{c.models.map((m) => <div key={`${m.id}|${m.upstream}`} className="text-xs"><span className="font-mono">{m.id}</span> <span className="text-fg-3">→ {m.foundationModels.join(', ') || m.target}</span> · {m.covered === true ? 'checked' : m.covered === false ? 'not checked' : 'unknown'}</div>)}</div></InfoHint>
      </span>
      {offN > 0 && <div className="text-xs text-warn">Not checked: {ids(off)}. {c.fix}</div>}
      {unknown.length > 0 && <div className="text-xs text-fg-3">Couldn't tell for {ids(unknown)}{c.error ? ` (${c.error})` : ''}.</div>}
      {c.otherRegions.length > 0 && <div className="text-xs text-fg-3">Upstreams in {c.otherRegions.join(', ')} aren't covered by this Region's guardrail.</div>}
    </div>
  );
}

const PII_LABELS: Record<string, string> = {
  US_SOCIAL_SECURITY_NUMBER: 'US SSN', US_INDIVIDUAL_TAX_IDENTIFICATION_NUMBER: 'US ITIN', US_PASSPORT_NUMBER: 'US passport', DRIVER_ID: 'Driver ID',
  CA_HEALTH_NUMBER: 'Canada health number', UK_NATIONAL_HEALTH_SERVICE_NUMBER: 'UK NHS number', US_BANK_ACCOUNT_NUMBER: 'US bank account',
  CREDIT_DEBIT_CARD_NUMBER: 'Card number', EMAIL: 'Email', PHONE: 'Phone', NAME: 'Name', ADDRESS: 'Address', AGE: 'Age',
};
const piiLabel = (t: string) => PII_LABELS[t] ?? t.toLowerCase().split('_').map((w, i) => (i === 0 ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
const regexLabel = (n: string) => (n === 'medicare-beneficiary-id' ? 'Medicare ID (MBI)' : n);
/** Which sides a rule checks, from its input/output actions (null = side not checked). */
const sides = (input: string | null, output: string | null) => [input && input !== 'NONE' ? 'prompts' : null, output && output !== 'NONE' ? 'answers' : null].filter(Boolean).join(' and ') || 'not checked';
const scanLabel = (v: string) => (v === 'COMPREHENSIVE' ? 'all' : 'tagged content only');

// Series keys are the labels so the chart tooltip reads in words.
const P = 'Prompts blocked', A = 'Answers blocked';
const SERIES = [
  { key: P, label: P, get color() { return C.series[0]; } },
  { key: A, label: A, get color() { return C.series[1]; } },
];

export function GuardrailPanel({ q, hours }: { q: { data?: GuardrailResp; error?: unknown; isLoading?: boolean }; hours: number }) {
  const [hidden, setHidden] = useState<string[]>([]);
  const d = q.data;
  const e = d?.enforced[0];
  const g = d?.guardrail;
  const a = d?.activity;
  const note = (
    <div className="space-y-1.5">
      <p>Bedrock checks every call to the models listed, whoever makes it, so a modified client can't skip it. A blocked request still returns HTTP 200 with the blocked message as Claude's reply.</p>
      <p>Prompts and answers blocked, and the PHI and topic counts, are account-wide CloudWatch figures: they include any other guardrail used in this account and direct ApplyGuardrail test calls. CloudWatch doesn't split by topic or by person, and the gateway log doesn't mark blocked requests.</p>
      <p>Changes go through the add-on stack: <span className="font-mono">scripts/deploy.sh guardrail deploy</span> in claude-apps-gateway-addons.</p>
    </div>
  );

  return (
    <Panel icon={ShieldCheck} title="Bedrock guardrail" subtitle="PHI and restricted topics, checked by Bedrock" source="Bedrock · CloudWatch AWS/Bedrock/Guardrails" note={note}>
      {q.error ? <Unavailable title="Guardrail unavailable" message="The guardrail details did not load." hint="Retry with Refresh all in the top bar." />
        : !d ? <Rows n={6} />
        : d.error && !e ? <Empty title="Couldn't read the enforced guardrail" detail={d.error} />
        : !e ? <Empty title="No guardrail enforced" detail="Bedrock applies no guardrail to model calls in this account and region." />
        : (
          <div className="grid gap-6 lg:grid-cols-[1fr_1.1fr]">
            <KV rows={[
              ['Guardrail', <span className="inline-flex flex-wrap items-center gap-1.5">{g?.name ?? e.guardrailId}<Badge sev="ok">Enforced · v{e.version}</Badge><Mono className="text-xs text-fg-3">{e.guardrailId}</Mono></span>],
              ['Applies to', <span className="inline-flex items-center gap-1">
                {e.owner === 'ORGANIZATION' ? 'Organization policy' : 'This account'} · {!e.includedModels.length || e.includedModels.includes('ALL') ? 'all models' : `${e.includedModels.length} models`}{e.excludedModels.length ? ` (${e.excludedModels.length} excluded)` : ''}
                {e.includedModels.length > 0 && !e.includedModels.includes('ALL') && <InfoHint><div className="space-y-0.5">{e.includedModels.map((m) => <div key={m} className="font-mono text-xs break-all">{m}</div>)}</div></InfoHint>}
              </span>],
              ['Gateway models', <CoverageValue c={d.coverage} />],
              ['Checks', `Messages: ${scanLabel(e.scan.messages)} · System prompt: ${scanLabel(e.scan.system)}`],
              ['Sensitive info', !g ? '—' : g.pii.length + g.regexes.length === 0 ? <span className="text-fg-3">none</span> : (
                <div className="space-y-1">
                  <div className="flex flex-wrap gap-1">{g.pii.map((p) => <Badge key={p.type} sev="off">{piiLabel(p.type)}</Badge>)}{g.regexes.map((r) => <Badge key={r.name} sev="off">{regexLabel(r.name)}</Badge>)}</div>
                  <div className="text-xs text-fg-3">Blocked in {sides(g.pii[0]?.input ?? g.regexes[0]?.input ?? null, g.pii[0]?.output ?? g.regexes[0]?.output ?? null)}</div>
                </div>
              )],
              ['Restricted topics', !g ? '—' : !g.topics.length ? <span className="text-fg-3">none</span> : (
                <div className="space-y-1">{g.topics.map((t) => (
                  <div key={t.name} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-medium">{t.name}</span>
                    <InfoHint><div className="space-y-1"><div>{t.definition}</div>{t.examples.length > 0 && <div className="text-fg-3">Examples: {t.examples.map((x) => `“${x}”`).join(' · ')}</div>}</div></InfoHint>
                    <span className="text-xs text-fg-3">{sides(t.input, t.output)}</span>
                  </div>
                ))}</div>
              )],
              ...(g && g.contentFilters.length ? [['Content filters', g.contentFilters.map((f) => f.type.toLowerCase().replace(/_/g, ' ')).join(', ')] as [string, string]] : []),
              ...(g && (g.words || g.managedWordLists.length) ? [['Word filters', [g.words ? `${g.words} words` : '', ...g.managedWordLists.map((w) => w.toLowerCase())].filter(Boolean).join(' · ')] as [string, string]] : []),
              ['Prompt blocked', g?.blockedInputMessage ? <span className="text-fg-2">“{g.blockedInputMessage}”</span> : '—'],
              ['Answer blocked', g?.blockedOutputMessage ? <span className="text-fg-2">“{g.blockedOutputMessage}”</span> : '—'],
            ]} />

            <div className="stat-grid-host min-w-0 space-y-3">
              {d.activityError ? <Empty title="Block counts unavailable" detail={d.activityError} /> : !a ? <Rows n={4} /> : (<>
                <dl className="stat-grid">
                  {([
                    ['Prompts checked', a.totals.requests, 'Prompts Bedrock checked in the range (every guardrail in the account).'],
                    ['Prompts blocked', a.totals.prompts, 'Requests stopped before reaching the model.'],
                    ['Answers blocked', a.totals.answers, "Answers replaced with the answer blocked message."],
                    ['PHI · topics', `${fmtInt(a.totals.sensitive)} · ${fmtInt(a.totals.topics)}`, 'Blocks by the sensitive-information policy and by restricted topics. One request can count in both.'],
                  ] as Array<[string, number | string, string]>).map(([k, v, hint]) => (
                    <div key={k} className="min-w-0">
                      <dt className="flex items-center gap-1 text-xs text-fg-3"><span className="truncate">{k}</span><InfoHint>{hint}</InfoHint></dt>
                      <dd className="mt-1 text-xl font-semibold tabular-nums text-fg">{typeof v === 'number' ? fmtInt(v) : v}</dd>
                    </div>
                  ))}
                </dl>
                <LegendDots items={SERIES} hidden={hidden} onToggle={(k) => setHidden((h) => (h.includes(k) ? h.filter((x) => x !== k) : [...h, k]))} />
                {a.series.some((p) => p.prompts || p.answers)
                  ? <StackedBars data={a.series.map((p) => ({ t: p.t, [P]: p.prompts, [A]: p.answers }))} keys={[P, A]} hours={hours} height={220} hidden={hidden} colorFor={(k) => (k === P ? C.series[0] : C.series[1])} />
                  : <div className="grid place-items-center text-sm text-fg-3 h-[220px]">Nothing blocked in this range</div>}
              </>)}
            </div>
          </div>
        )}
    </Panel>
  );
}

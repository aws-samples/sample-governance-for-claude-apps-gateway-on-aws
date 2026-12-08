// Security page · Bedrock guardrail: the "Gateway models" row says which catalog models the enforced guardrail checks.
// The add-on enforces only on the gateway's models, so a model added to the catalog is unchecked until its deploy runs.
import { describe, expect, test } from 'vitest';
import { screen } from '@testing-library/react';
import { GuardrailPanel } from '@/components/GuardrailPanel';
import type { GuardrailCoverage, GuardrailResp } from '@/lib/api';
import { renderWithProviders } from '../utils';

const model = (id: string, covered: boolean | null) => ({ id, upstream: 'bedrock', target: `us.anthropic.${id}`, foundationModels: covered === null ? [] : [`anthropic.${id}`], covered });
const resp = (coverage: GuardrailCoverage | null): GuardrailResp => ({
  enforced: [{ configId: 'c', guardrailId: 'gr1', guardrailArn: 'arn:aws:bedrock:us-east-1:111122223333:guardrail/gr1', version: '3', owner: 'ACCOUNT', updatedAt: null,
    includedModels: ['anthropic.claude-opus-5-5', 'anthropic.claude-haiku-4-5'], excludedModels: [], scan: { system: 'SELECTIVE', messages: 'COMPREHENSIVE' } }],
  guardrail: null, activity: null, coverage, error: null, activityError: null,
});
const row = () => screen.getByText('Gateway models').closest('div, tr, li')!.parentElement!;

describe('GuardrailPanel · Gateway models', () => {
  test('every catalog model checked', () => {
    renderWithProviders(<GuardrailPanel q={{ data: resp({ models: [model('claude-opus-5-5', true), model('claude-haiku-4-5', true)], otherRegions: [], error: null, fix: null }) }} hours={24} />);
    expect(screen.getByText('All 2 checked')).toBeInTheDocument();
  });
  test('a catalog model the guardrail doesn\'t list is named, with the fix', () => {
    renderWithProviders(<GuardrailPanel q={{ data: resp({ models: [model('claude-opus-5-5', true), model('claude-sonnet-5-5', false)], otherRegions: [], error: null, fix: 'Run the guardrail add-on deploy again.' }) }} hours={24} />);
    expect(screen.getByText('1 of 2 not checked')).toBeInTheDocument();
    expect(screen.getByText(/Not checked: claude-sonnet-5-5\. Run the guardrail add-on deploy again\./)).toBeInTheDocument();
  });
  test('unknown is never shown as checked', () => {
    renderWithProviders(<GuardrailPanel q={{ data: resp({ models: [model('claude-opus-5-5', true), model('claude-x', null)], otherRegions: ['us-west-2'], error: null, fix: null }) }} hours={24} />);
    expect(screen.queryByText(/All \d+ checked/)).toBeNull();
    expect(screen.getByText('1 of 2 confirmed')).toBeInTheDocument();
    expect(screen.getByText(/Couldn't tell for claude-x/)).toBeInTheDocument();
    expect(screen.getByText(/Upstreams in us-west-2 aren't covered/)).toBeInTheDocument();
    expect(row()).toBeTruthy();
  });
});

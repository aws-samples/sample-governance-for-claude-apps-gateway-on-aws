#!/usr/bin/env node
// Brands the gateway's Cognito pool (it isn't in any CloudFormation stack, so this script owns these settings):
//   1. LambdaConfig.CustomMessage → ClaudeConsoleStack's CustomMessageFn (branded invite / reset / verify emails)
//   2. a managed login style (logo, footer caption, colours) for EVERY app client on the pool's domain
//   3. the pool domain's ManagedLoginVersion → 2 (managed login), only after every client has a style:
//      on version 2 a client without a style has no sign-in page.
//
// Dry run by default: prints the plan and changes nothing. --apply makes the changes, after writing the pool's
// current settings to .local/backups/ (gitignored) for rollback. scripts/deploy.sh runs --apply itself before the
// console admin's first invitation on a pool that doesn't have the trigger yet (CONSOLE_BRANDING=false skips it).
//   node api/scripts/cognito-branding.mjs            # plan
//   node api/scripts/cognito-branding.mjs --apply    # do it
//   node api/scripts/cognito-branding.mjs --rollback-domain   # domain back to the hosted UI (classic), styles kept
// Reads COGNITO_USER_POOL_ID / AWS_REGION / AWS_PROFILE from the console .env and the function ARN from
// cdk/outputs.json (override with --pool, --lambda-arn).
//
// UpdateUserPool resets every setting it isn't given, so step 1 re-sends the pool's current settings with only
// LambdaConfig.CustomMessage changed, and verifies afterwards that nothing else moved.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CognitoIdentityProviderClient, DescribeUserPoolCommand, UpdateUserPoolCommand, ListUserPoolClientsCommand,
  DescribeUserPoolDomainCommand, UpdateUserPoolDomainCommand, DescribeManagedLoginBrandingByClientCommand,
  DescribeManagedLoginBrandingCommand, CreateManagedLoginBrandingCommand, UpdateManagedLoginBrandingCommand,
  DeleteManagedLoginBrandingCommand,
} from '@aws-sdk/client-cognito-identity-provider';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const flag = (k) => args.includes(`--${k}`);
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const APPLY = flag('apply');

const env = {};
if (existsSync(path.join(ROOT, '.env'))) for (const l of readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n')) {
  const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m) env[m[1]] = m[2].replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '');
}
const region = process.env.AWS_REGION ?? env.AWS_REGION ?? 'us-east-1';
if (!process.env.AWS_PROFILE && env.AWS_PROFILE) process.env.AWS_PROFILE = env.AWS_PROFILE;
const poolId = opt('pool') ?? env.COGNITO_USER_POOL_ID;
let lambdaArn = opt('lambda-arn');
if (!lambdaArn && existsSync(path.join(ROOT, 'cdk/outputs.json'))) {
  const o = JSON.parse(readFileSync(path.join(ROOT, 'cdk/outputs.json'), 'utf8'));
  lambdaArn = Object.values(o).map((s) => s.CustomMessageFunctionArn).find(Boolean);
}
if (!poolId) { console.error('cognito-branding: set COGNITO_USER_POOL_ID in .env or pass --pool'); process.exit(1); }
const cog = new CognitoIdentityProviderClient({ region });
const log = (...a) => console.log('cognito-branding:', ...a);

// ── Brand ────────────────────────────────────────────────────────────────────
const hex = (h) => `${h.replace('#', '').toLowerCase()}ff`;
const B = { navy: '#0C1A2C', accent: '#1F3266', blue: '#3D6BFF', ink: '#0E1320', body: '#465063', muted: '#5E677A', line: '#DFE7F5', strong: '#B9C8E2', tint: '#F5F8FF', tint2: '#E8EEFB', white: '#FFFFFF' };
// Managed login's SVG sanitizer rejects ARIA attributes on <svg>; strip them (the page labels the form itself).
// No image assets: a sample ships no logo, so the sign-in page shows its text and colours only.

/** Our colours and switches applied over Cognito's full default settings (so every required key is present). */
function brandSettings(base) {
  const s = structuredClone(base);
  const c = s.components, k = s.componentClasses, g = s.categories;
  g.global.colorSchemeMode = 'LIGHT'; // the colours below are chosen for light backgrounds
  g.global.pageFooter = { enabled: true };
  g.global.pageHeader = { enabled: false };
  c.pageBackground = { ...c.pageBackground, image: { enabled: false }, lightMode: { color: hex(B.tint) } };
  c.form = { ...c.form, borderRadius: 12, backgroundImage: { enabled: false }, lightMode: { backgroundColor: hex(B.white), borderColor: hex(B.line) },
    logo: { location: 'CENTER', position: 'TOP', enabled: false, formInclusion: 'IN' } };
  c.pageText = { ...c.pageText, lightMode: { headingColor: hex(B.ink), bodyColor: hex(B.body), descriptionColor: hex(B.muted) } };
  c.primaryButton.lightMode = { ...c.primaryButton.lightMode,
    defaults: { backgroundColor: hex(B.accent), textColor: hex(B.white) },
    hover: { backgroundColor: hex(B.navy), textColor: hex(B.white) },
    active: { backgroundColor: hex(B.navy), textColor: hex(B.white) } };
  c.secondaryButton.lightMode = {
    defaults: { backgroundColor: hex(B.white), borderColor: hex(B.accent), textColor: hex(B.accent) },
    hover: { backgroundColor: hex(B.tint), borderColor: hex(B.navy), textColor: hex(B.navy) },
    active: { backgroundColor: hex(B.tint2), borderColor: hex(B.navy), textColor: hex(B.navy) } };
  c.pageFooter = { ...c.pageFooter, backgroundImage: { enabled: false }, logo: { location: 'CENTER', enabled: false },
    lightMode: { borderColor: hex(B.tint), background: { color: hex(B.tint) } } };
  c.favicon = { enabledTypes: [] }; // no favicon: a sample ships no logo
  k.buttons = { ...k.buttons, borderRadius: 8 };
  k.input = { ...k.input, borderRadius: 8, lightMode: { ...k.input.lightMode, defaults: { backgroundColor: hex(B.white), borderColor: hex(B.strong) } } };
  k.focusState.lightMode = { borderColor: hex(B.blue) };
  k.link.lightMode = { defaults: { textColor: hex(B.accent) }, hover: { textColor: hex(B.blue) } };
  k.optionControls.lightMode = { ...k.optionControls.lightMode, selected: { backgroundColor: hex(B.accent), foregroundColor: hex(B.white) } };
  k.inputLabel.lightMode = { textColor: hex(B.ink) };
  k.divider.lightMode = { borderColor: hex(B.line) };
  return s;
}

// ── Pool trigger ─────────────────────────────────────────────────────────────
/** DescribeUserPool → UpdateUserPool input that changes nothing except what `patch` says. */
function updateInput(p, patch) {
  const pick = (o, keys) => Object.fromEntries(keys.filter((x) => o?.[x] !== undefined && o?.[x] !== null).map((x) => [x, o[x]]));
  const acu = { ...(p.AdminCreateUserConfig ?? {}) };
  // Deprecated twin of PasswordPolicy.TemporaryPasswordValidityDays; sending both is rejected.
  if (p.Policies?.PasswordPolicy?.TemporaryPasswordValidityDays !== undefined) delete acu.UnusedAccountValidityDays;
  return {
    UserPoolId: p.Id,
    ...pick(p, ['Policies', 'DeletionProtection', 'AutoVerifiedAttributes', 'SmsVerificationMessage', 'SmsAuthenticationMessage',
      'UserAttributeUpdateSettings', 'MfaConfiguration', 'DeviceConfiguration', 'EmailConfiguration', 'SmsConfiguration', 'UserPoolTags',
      'UserPoolAddOns', 'AccountRecoverySetting', 'UserPoolTier']),
    // VerificationMessageTemplate supersedes EmailVerificationMessage/Subject; sending both can conflict.
    ...(p.VerificationMessageTemplate ? { VerificationMessageTemplate: p.VerificationMessageTemplate } : pick(p, ['EmailVerificationMessage', 'EmailVerificationSubject'])),
    AdminCreateUserConfig: acu,
    PoolName: p.Name,
    LambdaConfig: { ...(p.LambdaConfig ?? {}), ...patch.LambdaConfig },
  };
}
const comparable = (p) => JSON.stringify({ ...updateInput(p, { LambdaConfig: {} }), LambdaConfig: undefined });

async function main() {
  const pool = (await cog.send(new DescribeUserPoolCommand({ UserPoolId: poolId }))).UserPool;
  const domainName = pool.Domain;
  const domain = domainName ? (await cog.send(new DescribeUserPoolDomainCommand({ Domain: domainName }))).DomainDescription : null;
  const clients = [];
  let token;
  do { const r = await cog.send(new ListUserPoolClientsCommand({ UserPoolId: poolId, MaxResults: 60, NextToken: token })); clients.push(...(r.UserPoolClients ?? [])); token = r.NextToken; } while (token);
  log(`pool ${poolId} (${pool.Name}), tier ${pool.UserPoolTier}, domain ${domainName} (managed login version ${domain?.ManagedLoginVersion ?? '?'})`);

  if (flag('rollback-domain')) {
    log(`${APPLY ? 'setting' : 'would set'} domain ${domainName} → version 1 (hosted UI classic)`);
    if (APPLY) await cog.send(new UpdateUserPoolDomainCommand({ Domain: domainName, UserPoolId: poolId, ManagedLoginVersion: 1 }));
    return;
  }

  // Plan
  const current = pool.LambdaConfig?.CustomMessage ?? null;
  const triggerTodo = lambdaArn && current !== lambdaArn;
  if (!lambdaArn) log('WARN no CustomMessageFunctionArn (deploy ClaudeConsoleStack first, or pass --lambda-arn); skipping the email trigger');
  else log(`custom message trigger: ${current ?? 'none'} → ${triggerTodo ? lambdaArn : 'unchanged'}`);
  const styles = [];
  for (const c of clients) {
    let existing = null;
    try { existing = (await cog.send(new DescribeManagedLoginBrandingByClientCommand({ UserPoolId: poolId, ClientId: c.ClientId }))).ManagedLoginBranding; }
    catch (e) { if (e.name !== 'ResourceNotFoundException') throw e; }
    styles.push({ client: c, existing });
    const imgs = (existing?.Assets ?? []).length;
    log(`style for ${c.ClientName} (${c.ClientId}): ${!existing ? 'create' : imgs ? `replace ${existing.ManagedLoginBrandingId} (drops ${imgs} uploaded image(s))` : `update ${existing.ManagedLoginBrandingId}`}`);
  }
  log(`domain: ${domain?.ManagedLoginVersion === 2 ? 'already managed login (2)' : 'switch to managed login (2) after styles'}`);
  if (!APPLY) { log('dry run: nothing changed. Re-run with --apply.'); return; }

  // Backup
  // Inside the console's gitignored .local/ (was ../.backups, outside the repo): deploy.sh
  // now runs this on a new pool, so the backup must not land in whatever directory holds the checkout.
  const dir = path.join(ROOT, '.local/backups'); mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `cognito-${poolId}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify({ pool, domain, clients }, null, 2));
  log(`backup written: ${file}`);

  // 1. Trigger
  if (triggerTodo) {
    await cog.send(new UpdateUserPoolCommand(updateInput(pool, { LambdaConfig: { CustomMessage: lambdaArn } })));
    const after = (await cog.send(new DescribeUserPoolCommand({ UserPoolId: poolId }))).UserPool;
    if (after.LambdaConfig?.CustomMessage !== lambdaArn) throw new Error('custom message trigger did not stick');
    if (comparable(after) !== comparable(pool)) { console.error('before', comparable(pool)); console.error('after ', comparable(after)); throw new Error('UpdateUserPool changed other settings; restore from the backup'); }
    log('custom message trigger attached; other pool settings unchanged');
  }

  // 2. Styles. Cognito's defaults (merged) are the base, so every required key is present.
  for (const { client, existing } of styles) {
    let id = existing?.ManagedLoginBrandingId;
    if (!id) id = (await cog.send(new CreateManagedLoginBrandingCommand({ UserPoolId: poolId, ClientId: client.ClientId, UseCognitoProvidedValues: true }))).ManagedLoginBranding.ManagedLoginBrandingId;
    // A style an earlier version branded still holds its uploaded images (logos, favicon), and an update keeps them.
    // Replace that style with a new default one; the update below applies our settings. The client's sign-in page has
    // no style for the second between the two calls.
    const own = (await cog.send(new DescribeManagedLoginBrandingCommand({ UserPoolId: poolId, ManagedLoginBrandingId: id }))).ManagedLoginBranding;
    if ((own?.Assets ?? []).length) {
      await cog.send(new DeleteManagedLoginBrandingCommand({ UserPoolId: poolId, ManagedLoginBrandingId: id }));
      id = (await cog.send(new CreateManagedLoginBrandingCommand({ UserPoolId: poolId, ClientId: client.ClientId, UseCognitoProvidedValues: true }))).ManagedLoginBranding.ManagedLoginBrandingId;
      log(`style for ${client.ClientName}: replaced to drop ${own.Assets.length} uploaded image(s); new style ${id}`);
    }
    const merged = (await cog.send(new DescribeManagedLoginBrandingCommand({ UserPoolId: poolId, ManagedLoginBrandingId: id, ReturnMergedResources: true }))).ManagedLoginBranding;
    // No Assets: every category keeps Cognito's default. Re-sending the merged defaults is rejected (e.g.
    // IDP_BUTTON_ICON for providers this pool doesn't have).
    await cog.send(new UpdateManagedLoginBrandingCommand({ UserPoolId: poolId, ManagedLoginBrandingId: id, UseCognitoProvidedValues: false, Settings: brandSettings(merged.Settings) }));
    log(`style ${id} applied to ${client.ClientName}`);
  }

  // 3. Domain version, last.
  if (domain && domain.ManagedLoginVersion !== 2) {
    await cog.send(new UpdateUserPoolDomainCommand({ Domain: domainName, UserPoolId: poolId, ManagedLoginVersion: 2 }));
    log(`domain ${domainName} → managed login (2). Roll back with --rollback-domain --apply`);
  }
  log('done');
}

main().catch((e) => { console.error('cognito-branding: FAILED', e.name, e.message); process.exit(1); });

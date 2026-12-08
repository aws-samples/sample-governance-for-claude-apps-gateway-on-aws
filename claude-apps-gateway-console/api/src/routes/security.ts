import { DescribeLoadBalancersCommand, DescribeListenersCommand, DescribeTargetHealthCommand, DescribeTargetGroupsCommand } from '@aws-sdk/client-elastic-load-balancing-v2';
import { DescribeSecurityGroupsCommand, DescribeVpcsCommand, DescribeVpcBlockPublicAccessOptionsCommand, DescribeVpcBlockPublicAccessExclusionsCommand, DescribeNatGatewaysCommand } from '@aws-sdk/client-ec2';
import { DescribeCertificateCommand } from '@aws-sdk/client-acm';
import { DescribeUserPoolCommand, DescribeUserPoolClientCommand } from '@aws-sdk/client-cognito-identity-provider';
import { ListSecretsCommand, ListSecretVersionIdsCommand } from '@aws-sdk/client-secrets-manager';
import { GetModelInvocationLoggingConfigurationCommand, ListGuardrailsCommand } from '@aws-sdk/client-bedrock';
import { DescribeImagesCommand } from '@aws-sdk/client-ecr';
import { DescribeServicesCommand, DescribeTaskDefinitionCommand } from '@aws-sdk/client-ecs';
import { getCtx } from '../core/ctx.js';
import { loadConfig } from '../core/config.js';
import { ok, parseRange, route, type Route } from '../core/http.js';
import { cached, TTL } from '../core/cache.js';
import { insights, AUDIT_FIELDS } from '../core/logs.js';
import { stackOutputs } from './config.js';
import type { Enforcement } from '../shared/types.js';
import { enforcedGuardrails, guardrailActivity, guardrailPolicy, type EnforcedGuardrail } from '../core/guardrail.js';
import { foundationModelsOf, guardrailCovers, inferenceProfiles, GUARDRAIL_FIX } from '../core/catalog.js';
import type { NormalizedConfig } from '../shared/types.js';

/**
 * Which of the gateway's catalog models the enforced guardrail checks, for each Bedrock upstream in the console's
 * Region (the guardrail it reads is regional). `covered` is null when the console can't tell which Bedrock models a
 * profile reaches. Read live on every request, so it changes as soon as the catalog or the enforcement does.
 */
export async function guardrailCoverage(cfg: NormalizedConfig, g: EnforcedGuardrail) {
  const { s } = getCtx();
  const regionOf = new Map(cfg.upstreams.filter((u) => u.provider === 'bedrock').map((u) => [String(u.name ?? u.provider), String(u.region ?? '')]));
  let profiles: Awaited<ReturnType<typeof inferenceProfiles>> = [], err: string | null = null;
  try { profiles = await inferenceProfiles(); } catch (e) { err = errText(e, 'bedrock:ListInferenceProfiles'); }
  const models = cfg.models.flatMap((m) => Object.entries(m.upstreamModel).filter(([u]) => regionOf.get(u) === s.region).map(([u, target]) => {
    const fms = err ? null : foundationModelsOf(target, profiles);
    return { id: m.id, upstream: u, target, foundationModels: fms ?? [], covered: fms?.length ? guardrailCovers(g, fms) : null };
  }));
  const otherRegions = [...new Set(cfg.models.flatMap((m) => Object.keys(m.upstreamModel)).filter((u) => regionOf.has(u) && regionOf.get(u) !== s.region).map((u) => regionOf.get(u)!))];
  return { models, otherRegions, error: err, fix: models.some((m) => m.covered === false) ? GUARDRAIL_FIX : null };
}

/** Error text for the UI; names the missing permission on AccessDenied. */
const errText = (e: unknown, action: string) => ((e as Error).name === 'AccessDeniedException' ? `The Admin Center's IAM role can't read it (needs ${action}).` : `${(e as Error).name}: ${(e as Error).message}`);
const safe = async <T>(f: () => Promise<T>): Promise<T | { error: string }> => { try { return await f(); } catch (e) { return { error: (e as Error).message }; } };

function ipInCidr(ip: string, cidr: string): boolean {
  const [base, bitsS] = cidr.split('/'); const bits = Number(bitsS ?? 32);
  const toN = (a: string) => a.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || !/^\d+\.\d+\.\d+\.\d+$/.test(base)) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (toN(ip) & mask) === (toN(base) & mask);
}

/** Enforcement-map row for the Bedrock guardrail Bedrock applies to every call to the models it lists (account or organization enforcement). */
function guardrailRow(gr: Awaited<ReturnType<typeof enforcedGuardrails>> | { error: string }): { control: string; enforcement: Enforcement; bypassable: string; state: string } {
  const control = 'PHI & restricted topics';
  if ('error' in gr) return { control, enforcement: 'n/a', bypassable: '—', state: "couldn't read the enforced guardrail" };
  if (!gr.length) return { control, enforcement: 'off', bypassable: '—', state: 'no enforced Bedrock guardrail' };
  const models = (g: (typeof gr)[number]) => (!g.includedModels.length || g.includedModels.includes('ALL') ? 'all models' : `${g.includedModels.length} models`);
  return { control, enforcement: 'bedrock', bypassable: 'No (Bedrock checks every call to the models listed)', state: gr.map((g) => `${g.guardrailId} v${g.version} · ${models(g)}`).join('; ') };
}

export async function posture(viewerIp: string | null) {
  const { aws, s } = getCtx();
  const [cfg, outputs] = await Promise.all([loadConfig(aws, s), stackOutputs()]);
  const albDns = outputs.AlbDnsName;
  const [lbs, pool, client, secrets, bpa, excl, logging, guardrails, svc, enforcedGr] = await Promise.all([
    cached('elb:lb', TTL.medium, () => aws.elb.send(new DescribeLoadBalancersCommand({}))),
    safe(() => aws.cognito.send(new DescribeUserPoolCommand({ UserPoolId: s.cognitoUserPoolId }))),
    safe(() => aws.cognito.send(new DescribeUserPoolClientCommand({ UserPoolId: s.cognitoUserPoolId, ClientId: String(cfg.oidc.client_id ?? '') }))),
    safe(() => aws.secrets.send(new ListSecretsCommand({ Filters: [{ Key: 'name', Values: [s.gatewayName] }] }))),
    safe(() => aws.ec2.send(new DescribeVpcBlockPublicAccessOptionsCommand({}))),
    safe(() => aws.ec2.send(new DescribeVpcBlockPublicAccessExclusionsCommand({ MaxResults: 50 }))),
    safe(() => aws.bedrock.send(new GetModelInvocationLoggingConfigurationCommand({}))),
    safe(() => aws.bedrock.send(new ListGuardrailsCommand({}))),
    cached('ecs:service', TTL.short, () => aws.ecs.send(new DescribeServicesCommand({ cluster: s.gatewayName, services: [s.gatewayName] }))),
    safe(() => enforcedGuardrails()),
  ]);
  const lb = lbs.LoadBalancers?.find((l) => l.DNSName === albDns);
  const [sgs, listeners, vpc, nat, taskDef] = await Promise.all([
    lb?.SecurityGroups?.length ? aws.ec2.send(new DescribeSecurityGroupsCommand({ GroupIds: lb.SecurityGroups })) : Promise.resolve(null),
    lb ? aws.elb.send(new DescribeListenersCommand({ LoadBalancerArn: lb.LoadBalancerArn })) : Promise.resolve(null),
    lb?.VpcId ? aws.ec2.send(new DescribeVpcsCommand({ VpcIds: [lb.VpcId] })) : Promise.resolve(null),
    lb?.VpcId ? safe(() => aws.ec2.send(new DescribeNatGatewaysCommand({ Filter: [{ Name: 'vpc-id', Values: [lb.VpcId!] }, { Name: 'state', Values: ['available'] }] }))) : Promise.resolve(null),
    svc.services?.[0]?.taskDefinition ? aws.ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: svc.services[0].taskDefinition })) : Promise.resolve(null),
  ]);
  const certArn = outputs.CertArn ?? listeners?.Listeners?.find((l) => l.Protocol === 'HTTPS')?.Certificates?.[0]?.CertificateArn;
  const cert = certArn ? await safe(() => aws.acm.send(new DescribeCertificateCommand({ CertificateArn: certArn }))) : null;
  // The listener that forwards by default (443). The mutual-TLS admin listener (8443) answers a fixed 404 by default and
  // DescribeListeners returns the two in no fixed order, so don't take [0].
  const forwardAction = (listeners?.Listeners ?? []).flatMap((l) => l.DefaultActions ?? []).find((a) => a.Type === 'forward');
  const tgArn = forwardAction?.TargetGroupArn ?? forwardAction?.ForwardConfig?.TargetGroups?.[0]?.TargetGroupArn;
  const health = tgArn ? await safe(() => aws.elb.send(new DescribeTargetHealthCommand({ TargetGroupArn: tgArn }))) : null;
  const tg = tgArn ? await safe(() => aws.elb.send(new DescribeTargetGroupsCommand({ TargetGroupArns: [tgArn] }))) : null;

  const albIngress = (sgs?.SecurityGroups ?? []).flatMap((g) => (g.IpPermissions ?? []).filter((p) => p.FromPort === 443 || p.IpProtocol === '-1').flatMap((p) => [...(p.IpRanges ?? []).map((r) => r.CidrIp!), ...(p.UserIdGroupPairs ?? []).map((u) => `sg:${u.GroupId}`)]));
  const gwAllow = cfg.accessControl.allow_cidrs;
  const drift = albIngress.filter((c) => !c.startsWith('sg:') && !gwAllow.includes(c)).concat(gwAllow.filter((c) => !albIngress.includes(c)));
  const exclusions = 'VpcBlockPublicAccessExclusions' in (excl as object) ? (excl as { VpcBlockPublicAccessExclusions?: Array<{ ResourceArn?: string; State?: string }> }).VpcBlockPublicAccessExclusions ?? [] : [];
  const vpcExcl = exclusions.find((e) => lb?.VpcId && e.ResourceArn?.endsWith(lb.VpcId));

  // Secrets: metadata only.
  const secretRows = 'SecretList' in (secrets as object)
    ? await Promise.all(((secrets as { SecretList?: Array<{ Name?: string; ARN?: string; CreatedDate?: Date; LastChangedDate?: Date; LastRotatedDate?: Date; RotationEnabled?: boolean }> }).SecretList ?? []).map(async (sec) => {
        const v = await safe(() => aws.secrets.send(new ListSecretVersionIdsCommand({ SecretId: sec.ARN!, IncludeDeprecated: false })));
        return { name: sec.Name, created: sec.CreatedDate?.toISOString(), lastChanged: sec.LastChangedDate?.toISOString(), lastRotated: sec.LastRotatedDate?.toISOString() ?? null, rotationEnabled: !!sec.RotationEnabled, versions: 'Versions' in (v as object) ? ((v as { Versions?: unknown[] }).Versions ?? []).length : null };
      }))
    : [];

  const certObj = cert && 'Certificate' in (cert as object) ? (cert as { Certificate?: { Issuer?: string; NotAfter?: Date; Status?: string; SubjectAlternativeNames?: string[]; RenewalEligibility?: string } }).Certificate : undefined;
  const daysLeft = certObj?.NotAfter ? Math.floor((certObj.NotAfter.getTime() - Date.now()) / 86400e3) : null;
  const poolObj = 'UserPool' in (pool as object) ? (pool as { UserPool?: { MfaConfiguration?: string; Policies?: { PasswordPolicy?: Record<string, unknown> }; AdminCreateUserConfig?: { AllowAdminCreateUserOnly?: boolean }; EstimatedNumberOfUsers?: number; UserPoolAddOns?: { AdvancedSecurityMode?: string } } }).UserPool : undefined;
  const clientObj = 'UserPoolClient' in (client as object) ? (client as { UserPoolClient?: { AllowedOAuthFlows?: string[]; AllowedOAuthScopes?: string[]; CallbackURLs?: string[]; RefreshTokenValidity?: number; TokenValidityUnits?: { RefreshToken?: string }; ExplicitAuthFlows?: string[] } }).UserPoolClient : undefined;
  const container = taskDef?.taskDefinition?.containerDefinitions?.find((c) => c.name === 'web');
  const imageRef = container?.image ?? null;
  const tag = imageRef?.split(':').pop();
  const ecrImage = tag ? await safe(() => aws.ecr.send(new DescribeImagesCommand({ repositoryName: s.gatewayName, imageIds: [{ imageTag: tag }] }))) : null;
  const img = ecrImage && 'imageDetails' in (ecrImage as object) ? (ecrImage as { imageDetails?: Array<{ imagePushedAt?: Date; imageScanStatus?: { status?: string }; imageScanFindingsSummary?: { findingSeverityCounts?: Record<string, number> } }> }).imageDetails?.[0] : undefined;

  // No findings, warnings or score: nothing re-checks these between page loads or keeps their history, so the
  // response reports facts only. (Live status AWS checks itself, like target health, comes from /monitoring.)
  const catchAll = cfg.policies.find((p) => p.isCatchAll);

  const denials = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt in ["auth.denied","access.denied","access.public_client","admin.denied","desktop_bootstrap.denied"] | stats count() as n by evt, reason`, new Date(Date.now() - 86400e3), new Date());

  const enforcement: Array<{ control: string; enforcement: Enforcement; bypassable: string; state: string }> = [
    { control: 'Sign-in / identity', enforcement: 'server', bypassable: 'No', state: `issuer ${String(cfg.oidc.issuer ?? '')}` },
    { control: 'Model allowlist', enforcement: 'server', bypassable: 'No (400 at /v1/messages)', state: `${catchAll ? (catchAll.cli.availableModels as string[] | undefined)?.length ?? 0 : 0} models in catch-all` },
    { control: 'Spend caps', enforcement: cfg.admin.enabled ? 'server' : 'off', bypassable: 'No', state: cfg.admin.enabled ? 'enabled' : 'admin: block disabled' },
    { control: 'IP allowlist', enforcement: 'server', bypassable: 'No', state: gwAllow.join(', ') || 'open' },
    guardrailRow(enforcedGr),
    { control: 'Tools · egress · files · MCP · tabs · banner', enforcement: 'device', bypassable: 'Yes, by a modified client', state: 'delivered via managed settings / bootstrap' },
    { control: 'forceLogin / allowedProviders / bootstrapUrl', enforcement: 'mdm', bypassable: 'Only if not MDM-managed', state: 'device-resident' },
  ];

  return {
    network: {
      alb: lb ? { name: lb.LoadBalancerName, scheme: lb.Scheme, dns: lb.DNSName, vpcId: lb.VpcId, ipType: lb.IpAddressType, state: lb.State?.Code, ingress443: albIngress, listeners: (listeners?.Listeners ?? []).map((l) => ({ port: l.Port, protocol: l.Protocol, sslPolicy: l.SslPolicy, mutualTls: l.MutualAuthentication?.Mode ?? 'off' })).sort((a, b) => (a.port ?? 0) - (b.port ?? 0)), idleTimeout: null } : null,
      targets: health && 'TargetHealthDescriptions' in (health as object) ? (health as { TargetHealthDescriptions?: Array<{ Target?: { Id?: string }; TargetHealth?: { State?: string } }> }).TargetHealthDescriptions?.map((t) => ({ id: t.Target?.Id, state: t.TargetHealth?.State })) : [],
      healthCheckPath: tg && 'TargetGroups' in (tg as object) ? (tg as { TargetGroups?: Array<{ HealthCheckPath?: string }> }).TargetGroups?.[0]?.HealthCheckPath : null,
      vpc: vpc?.Vpcs?.[0] ? { id: vpc.Vpcs[0].VpcId, cidr: vpc.Vpcs[0].CidrBlock } : null,
      natGateways: nat && 'NatGateways' in (nat as object) ? ((nat as { NatGateways?: unknown[] }).NatGateways ?? []).length : null,
      blockPublicAccess: 'VpcBlockPublicAccessOptions' in (bpa as object) ? { mode: (bpa as { VpcBlockPublicAccessOptions?: { InternetGatewayBlockMode?: string; State?: string } }).VpcBlockPublicAccessOptions?.InternetGatewayBlockMode, state: (bpa as { VpcBlockPublicAccessOptions?: { State?: string } }).VpcBlockPublicAccessOptions?.State, exclusionForVpc: vpcExcl ? vpcExcl.State : null } : null,
      gatewayAllowCidrs: gwAllow, gatewayDenyCidrs: cfg.accessControl.deny_cidrs, trustedProxies: cfg.listen.trusted_proxies ?? [], drift,
      viewerIp, viewerAllowed: viewerIp ? gwAllow.length === 0 || gwAllow.some((c) => ipInCidr(viewerIp, c)) : null,
    },
    tls: certObj ? { issuer: certObj.Issuer, status: certObj.Status, notAfter: certObj.NotAfter?.toISOString(), daysLeft, sans: certObj.SubjectAlternativeNames, renewalEligibility: certObj.RenewalEligibility } : { error: 'CertArn output not found or ACM access denied' },
    identity: {
      issuer: cfg.oidc.issuer, clientId: cfg.oidc.client_id, allowedEmailDomains: cfg.oidc.allowed_email_domains ?? [], allowedGroups: cfg.oidc.allowed_groups ?? [], groupsClaim: cfg.oidc.groups_claim ?? null, scopes: cfg.oidc.scopes ?? ['openid', 'profile', 'email', 'offline_access'], pkce: cfg.oidc.use_pkce !== false, sessionTtlHours: cfg.session.ttl_hours ?? 1, jwtSecretEntries: cfg.session.jwt_secret_entries,
      pool: poolObj ? { mfa: poolObj.MfaConfiguration, passwordPolicy: poolObj.Policies?.PasswordPolicy, adminCreateOnly: poolObj.AdminCreateUserConfig?.AllowAdminCreateUserOnly, estimatedUsers: poolObj.EstimatedNumberOfUsers, advancedSecurity: poolObj.UserPoolAddOns?.AdvancedSecurityMode ?? 'OFF' } : null,
      client: clientObj ? { oauthFlows: clientObj.AllowedOAuthFlows, scopes: clientObj.AllowedOAuthScopes, callbackUrls: clientObj.CallbackURLs, refreshTokenValidity: `${clientObj.RefreshTokenValidity} ${clientObj.TokenValidityUnits?.RefreshToken ?? 'days'}`, explicitAuthFlows: clientObj.ExplicitAuthFlows } : null,
    },
    secrets: secretRows,
    dataHandling: {
      bedrockInvocationLogging: 'loggingConfig' in (logging as object) ? !!(logging as { loggingConfig?: unknown }).loggingConfig : null,
      // Whether that logging keeps prompt and response text (the Admin Center's own is metadata only).
      bedrockInvocationLoggingStoresText: 'loggingConfig' in (logging as object) && (logging as { loggingConfig?: { textDataDeliveryEnabled?: boolean } }).loggingConfig
        ? !!(logging as { loggingConfig: { textDataDeliveryEnabled?: boolean } }).loggingConfig.textDataDeliveryEnabled : null,
      guardrails: 'guardrails' in (guardrails as object) ? ((guardrails as { guardrails?: Array<{ name?: string; status?: string }> }).guardrails ?? []).map((g) => ({ name: g.name, status: g.status })) : [],
      upstreamGuardrail: cfg.upstreams.some((u) => u.guardrail),
      telemetrySignals: cfg.telemetry.forward_to, gatewayRetention: cfg.admin.retention, promptStorage: 'none at gateway',
    },
    image: imageRef ? { ref: imageRef, pushedAt: img?.imagePushedAt?.toISOString() ?? null, scanStatus: img?.imageScanStatus?.status ?? null, findings: img?.imageScanFindingsSummary?.findingSeverityCounts ?? null } : null,
    denials24h: denials.map((d) => ({ evt: d.evt, reason: d.reason || null, n: +d.n })),
    enforcement,
    devicePosture: [
      { id: 'trust-anchor', text: 'Desktop bootstrapUrl delivered by import file is user-removable; an MDM profile locks it. (Inferred: the Admin Center cannot inspect devices.)' },
      { id: 'consent', text: 'Without trustBootstrapDelivery via MDM, Desktop shows a consent dialog for pushed helper scripts, endpoints and connectors.' },
      { id: 'cli-file', text: 'Claude Code managed-settings.json (forceLogin*, allowedProviders) is device-resident and not visible to the gateway.' },
    ],
  };
}

export const securityRoutes: Route[] = [
  route('GET', '/security/posture', async (req) => ok(await cached('posture:' + (req.viewerIp ?? ''), TTL.short, () => posture(req.viewerIp)))),
  route('GET', '/security/denials', async (req) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query);
    const rows = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt in ["auth.denied","access.denied","access.public_client","admin.denied","desktop_bootstrap.denied","spend.blocked"] or (evt = "inference" and path = "/v1/messages" and status >= 400) | stats count() as n by bin(1h) as t, evt`, from, to);
    return ok(rows.map((r) => ({ t: r.t, evt: r.evt, n: +r.n })));
  }),
  // Bedrock guardrail(s) enforced on model calls: what they block and how often they blocked in the range.
  route('GET', '/security/guardrail', async (req) => {
    const { from, to } = parseRange(req.query);
    let enforced: Awaited<ReturnType<typeof enforcedGuardrails>> = [];
    try { enforced = await enforcedGuardrails(); }
    catch (e) { return ok({ enforced: [], guardrail: null, activity: null, error: errText(e, 'bedrock:ListEnforcedGuardrailsConfiguration'), activityError: null }); }
    const g = enforced[0];
    if (!g) return ok({ enforced, guardrail: null, activity: null, coverage: null, error: null, activityError: null });
    const { aws, s } = getCtx();
    const [policy, activity, coverage] = await Promise.all([
      guardrailPolicy(g.guardrailId, g.version).then((v) => ({ v }), (e) => ({ e: errText(e, 'bedrock:GetGuardrail') })),
      guardrailActivity(g.guardrailArn, from, to).then((v) => ({ v }), (e) => ({ e: errText(e, 'cloudwatch:GetMetricData') })),
      loadConfig(aws, s).then((cfg) => guardrailCoverage(cfg, g)).catch((e) => ({ models: [], otherRegions: [], error: `Couldn't read the gateway's catalog: ${(e as Error).message}`, fix: null })),
    ]);
    return ok({
      enforced,
      guardrail: 'v' in policy ? { ...policy.v, id: g.guardrailId, arn: g.guardrailArn } : null,
      activity: 'v' in activity ? activity.v : null,
      coverage,
      error: 'e' in policy ? policy.e : null,
      activityError: 'e' in activity ? activity.e : null,
    });
  }),
  // Sign-in outcomes for the range: issued / refreshed / denied, plus denial reasons and the paths hit.
  route('GET', '/security/signins', async (req) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query);
    const rows = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt in ["auth.denied","desktop_bootstrap.denied","session.mint","session.refresh"] | stats count() as n by evt, reason, result, path`, from, to);
    let issued = 0, refreshes = 0, denied = 0;
    const byReason = new Map<string, { evt: string; reason: string | null; n: number }>();
    const byPath = new Map<string, number>();
    for (const r of rows) {
      const n = +r.n;
      if (r.evt === 'session.mint') { if (!r.result || r.result === 'success') issued += n; }
      else if (r.evt === 'session.refresh') refreshes += n;
      else {
        denied += n;
        const key = `${r.evt}|${r.reason ?? ''}`;
        const cur = byReason.get(key) ?? { evt: r.evt, reason: r.reason || null, n: 0 };
        cur.n += n; byReason.set(key, cur);
        if (r.path) byPath.set(r.path, (byPath.get(r.path) ?? 0) + n);
      }
    }
    return ok({
      issued, refreshes, denied,
      byReason: [...byReason.values()].sort((a, b) => b.n - a.n),
      byPath: [...byPath.entries()].map(([path, n]) => ({ path, n })).sort((a, b) => b.n - a.n),
      note: 'issued = session.mint (browser sign-in completed); denied = auth.denied + desktop_bootstrap.denied. Unauthenticated probes of /user/bootstrap and /api/hello before sign-in show up as auth.denied/missing_token.',
    });
  }),
];

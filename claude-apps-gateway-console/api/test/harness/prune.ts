// Keep recorded AWS answers to what belongs to the recorded gateway, so a fixture set recorded in a shared account
// carries nothing about the account's other projects.
//
// Some Admin Center reads cover the whole account or Region: every load balancer, every CloudWatch alarm, every
// Bedrock guardrail, the VPC Block Public Access exclusions, all Bedrock spend by usage type, every Bedrock quota and
// every system inference profile. Here each of those answers keeps only the gateway's own entries, plus the entries the
// Admin Center itself keeps (Claude quotas, Anthropic profiles). record-fixtures.ts prunes each answer before the route
// sees it, so the recorded responses agree with the recorded answers; sanitizeSet.ts prunes an existing fixture set.
//
// Generic rules only, like sanitize.ts: what the gateway owns is read from the recording itself (the gateway stack's
// outputs, its load balancer, the saved gateway.yaml), never from names written here.

/** What identifies the gateway's resources in the recording account. */
export interface Own {
  /** The gateway stack's name; CDK names its resources and alarms after it. */
  stackName: string;
  /** The gateway's name (its ECS cluster and service); the add-on guardrail is named after it too. */
  gatewayName: string;
  /** DNS names of the gateway's load balancer, from the stack outputs. */
  albDns: Set<string>;
  /** VPCs the gateway's load balancer sits in. */
  vpcIds: Set<string>;
  /** CloudWatch dimension values of the gateway's resources: load balancer (app/<name>/<id>), cluster, service, database. */
  dimensions: Set<string>;
  /** The saved gateway.yaml, for the guardrails it names. */
  gatewayYaml: string;
  /** Every Bedrock model in gateway.yaml goes through a geographic or in-Region profile, so global-tier usage isn't the gateway's. */
  noGlobal: boolean;
}

type Obj = Record<string, unknown>;
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? (v as Obj[]) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Bedrock model ids in gateway.yaml (`bedrock: <id>` under a model's upstream_model; comment lines don't count). */
export function bedrockModelIds(yaml: string): string[] {
  return [...yaml.matchAll(/^[ \t]*(?:-[ \t]+)?(?:upstream_model:[ \t]*\{[ \t]*)?bedrock:[ \t]*["']?([A-Za-z0-9.:/_-]+)/gm)].map((m) => m[1]);
}

/**
 * `stack`: the gateway stack from DescribeStacks. `loadBalancers`: DescribeLoadBalancers' list, unfiltered.
 */
export function ownFrom(opts: { stack?: Obj; loadBalancers?: Obj[]; gatewayName?: string; gatewayYaml?: string }): Own {
  const stack = opts.stack ?? {};
  const outputs = arr(stack.Outputs);
  const out = (pred: (k: string) => boolean) => outputs.filter((o) => pred(str(o.OutputKey))).map((o) => str(o.OutputValue)).filter(Boolean);
  const albDns = new Set(out((k) => k === 'AlbDnsName' || /LoadBalancerDNS/.test(k)));
  const db = out((k) => k === 'RdsEndpoint')[0]?.split('.')[0];
  const gatewayName = opts.gatewayName ?? '';
  const ids = bedrockModelIds(opts.gatewayYaml ?? '');
  const own: Own = {
    stackName: str(stack.StackName),
    gatewayName,
    albDns,
    vpcIds: new Set(),
    dimensions: new Set([gatewayName, db].filter((v): v is string => !!v)),
    gatewayYaml: opts.gatewayYaml ?? '',
    noGlobal: ids.length > 0 && !ids.some((id) => id.startsWith('global.')),
  };
  for (const lb of ownLoadBalancers(opts.loadBalancers ?? [], own)) {
    if (str(lb.VpcId)) own.vpcIds.add(str(lb.VpcId));
    const suffix = /:loadbalancer\/(.+)$/.exec(str(lb.LoadBalancerArn))?.[1];
    if (suffix) own.dimensions.add(suffix);
  }
  return own;
}

/** The gateway's load balancers. When the stack outputs name none, nothing can be told apart and all are kept. */
function ownLoadBalancers(lbs: Obj[], own: Own): Obj[] {
  return own.albDns.size ? lbs.filter((lb) => own.albDns.has(str(lb.DNSName))) : lbs;
}

const alarmIsOwn = (a: Obj, own: Own) =>
  (own.stackName !== '' && str(a.AlarmName).startsWith(`${own.stackName}-`)) ||
  arr(a.Dimensions).some((d) => own.dimensions.has(str(d.Value))) ||
  arr((a.Metrics as unknown)).some((m) => arr(((m.MetricStat as Obj | undefined)?.Metric as Obj | undefined)?.Dimensions).some((d) => own.dimensions.has(str(d.Value))));

const guardrailIsOwn = (g: Obj, own: Own) =>
  (str(g.id) !== '' && own.gatewayYaml.includes(str(g.id))) ||
  (str(g.arn) !== '' && own.gatewayYaml.includes(str(g.arn))) ||
  (own.gatewayName !== '' && str(g.name).startsWith(own.gatewayName));

/** One recorded answer, with other projects' entries removed. Answers this has no rule for come back unchanged. */
export function pruneAnswer(client: string, command: string, output: unknown, own: Own): unknown {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return output;
  const o = output as Obj;
  const keep = (key: string, pred: (x: Obj) => boolean): Obj => (Array.isArray(o[key]) ? { ...o, [key]: arr(o[key]).filter(pred) } : o);
  switch (`${client}.${command}`) {
    case 'elb.DescribeLoadBalancersCommand':
      return Array.isArray(o.LoadBalancers) ? { ...o, LoadBalancers: ownLoadBalancers(arr(o.LoadBalancers), own) } : o;
    case 'ec2.DescribeVpcBlockPublicAccessExclusionsCommand':
      return own.vpcIds.size ? keep('VpcBlockPublicAccessExclusions', (e) => [...own.vpcIds].some((v) => str(e.ResourceArn).endsWith(`/${v}`))) : o;
    case 'cw.DescribeAlarmsCommand':
      return { ...keep('MetricAlarms', (a) => alarmIsOwn(a, own)), ...(Array.isArray(o.CompositeAlarms) ? { CompositeAlarms: arr(o.CompositeAlarms).filter((a) => alarmIsOwn(a, own)) } : {}) };
    case 'bedrock.ListGuardrailsCommand':
      return keep('guardrails', (g) => guardrailIsOwn(g, own));
    case 'ce.GetCostAndUsageCommand':
      if (!own.noGlobal || !Array.isArray(o.ResultsByTime)) return o;
      return { ...o, ResultsByTime: arr(o.ResultsByTime).map((r) => (Array.isArray(r.Groups) ? { ...r, Groups: arr(r.Groups).filter((g) => !arr(g.Keys).some((k) => /global/i.test(str(k)))) } : r)) };
    // The Admin Center keeps only these itself (routes/monitoring.ts, core/catalog.ts).
    case 'quotas.ListServiceQuotasCommand':
      return keep('Quotas', (q) => /claude/i.test(str(q.QuotaName)));
    case 'bedrock.ListInferenceProfilesCommand':
      return keep('inferenceProfileSummaries', (p) => /(^|\.)anthropic\./.test(str(p.inferenceProfileId)));
    default:
      return output;
  }
}

/** A recorded client file (`Command:input` → answer), pruned. */
export function pruneClient(client: string, store: Record<string, unknown>, own: Own): Record<string, unknown> {
  return Object.fromEntries(Object.entries(store).map(([k, v]) => [k, pruneAnswer(client, k.slice(0, k.indexOf(':')), v, own)]));
}

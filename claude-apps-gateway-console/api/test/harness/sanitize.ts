// Make recorded test data safe to publish: replace everything that identifies the account it was recorded in (account
// ids, people's emails and Cognito subs, the user pool and app client ids, hostnames, VPC resource ids, load balancer and
// database hostnames, certificate and secret ids, the random parts of generated resource names and of stack, load
// balancer and task ids, public IP addresses, local paths) with stable placeholders, and removes credentials (app client
// secrets, temporary access keys) outright. Other projects' resources in the recording account are dropped by prune.ts.
//
// Generic rules only: this file never names a real value. A value is replaced by the same placeholder everywhere it
// appears (the placeholder is derived from a hash of it), so a fixture key, the response built from it and a test that
// names it still agree. Values that have no shape of their own (app client ids, the organisation's email domains) are
// collected from the whole set of files first (collect), then replaced in each file (sanitize).
// record-fixtures.ts runs it on everything it writes; scripts/sanitize-fixtures.ts reruns it in place.
import { createHash } from 'node:crypto';

const h = (v: string, n: number) => createHash('sha256').update(`console-fixture:${v}`).digest('hex').slice(0, n);
const num = (v: string, mod: number) => parseInt(h(v, 8), 16) % mod;

/** What a recorded credential becomes. Not derived from the value, so nothing about the real one is kept. */
export const SECRET_PLACEHOLDER = 'EXAMPLE-not-a-real-secret';
/** Recorded accounts map onto 123456789012, the AWS documentation account id that secret
 * scanners skip (semgrep's detected-aws-account-id flags 444455556666 and 111122223333 next to an account key). */
export const PLACEHOLDER_ACCOUNTS = ['123456789012'];
const KEEP_ACCOUNT = /^(?:111122223333|444455556666|777788889999|123456789012|0{6,}\d*|(\d)\1{11})$/;
/** Email domains reserved for documentation and tests (RFC 2606, RFC 6761), AWS service domains, GitHub no-reply. */
const KEEP_EMAIL_DOMAIN = /^(?:example\.(?:com|org|net)|[\w-]+\.example\.(?:com|org|net)|(?:[\w-]+\.)*(?:test|example|invalid|localhost)|localhost|(?:[\w-]+\.)*amazonaws\.com|users\.noreply\.github\.com)$/i;
/** Words that make a local part read as made up or as a role, not as a person. */
const GENERIC_WORDS = new Set(('admin viewer view dev app new old boss stray owner someone nobody seat first second third other me you ops ' +
  'security finance it support noreply reply no team platform help billing alerts recorder alice bob carol dave erin frank grace ' +
  'heidi alex blair casey drew emery frankie user person test demo mint and activity sub cap captest seat').split(' '));
const isGenericLocal = (local: string) => local.toLowerCase().split(/[-_.]/).every((w) => w === '' || /^[a-z]{1,3}\d*$|^\d+$/.test(w) || GENERIC_WORDS.has(w.replace(/\d+$/, '')) || /^person-?[0-9a-f]{6}$/.test(w) || /^[0-9a-f]{6}$/.test(w));
// RFC 5737 documentation, private, shared, loopback, link-local, multicast and broadcast ranges stay as they are.
const KEEP_IP = /^(?:192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|22[4-9]\.|2[3-5]\d\.)/;

export interface SanitizeOptions {
  /** Exact strings to replace first, e.g. the recording's gateway hostname → claude-gateway.example.com. */
  pairs?: Array<[string, string]>;
  /** App client ids, email domains and IP addresses found anywhere in the set being sanitized (see collect). */
  found?: Found;
  /** 'all' (recorded data): every public IPv4 host address. 'found' (hand-written tests): only the addresses
   *  collected from recorded data, so a test's own CIDR arithmetic and made-up addresses keep their meaning. */
  ips?: 'all' | 'found';
}
/** clientIds: app client ids seen next to a label. emailDomains: registrable domain (last two labels) → addresses seen.
 *  ips: public IPv4 host addresses seen in recorded data. */
export interface Found { clientIds: Set<string>; emailDomains: Map<string, number>; ips: Set<string> }
export const emptyFound = (): Found => ({ clientIds: new Set(), emailDomains: new Map(), ips: new Set() });
const IPV4 = /(?<![\d.])((\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}))(?![\d.])(\/\d{1,2}\b)?/g;
const isPublicHost = (ip: string, octets: string[], cidr: string | undefined) =>
  !octets.some((x) => Number(x) > 255) && !KEEP_IP.test(ip) && (!cidr || cidr === '/32');

const CLIENT_ID_LABELS = /(?:"ClientId"\s*:\s*\\?"|ClientId\\?"\s*:\s*\\?"|client_?[iI]d\\?"?\s*[:=]\s*\\?['"]?|"aud\\?"\s*:\s*\\?"|client_id%3D)([a-z0-9]{25,26})\b/g;
// An address, or one URL-encoded in a path (u-a%40<domain>).
const EMAIL = /(?<![A-Za-z0-9._+%-])([A-Za-z0-9._+-]+)(@|%40)([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const baseOf = (domain: string) => domain.toLowerCase().split('.').slice(-2).join('.');

/** A documentation domain with text run on after it ("a@example.comEveryone"): already safe. */
const keptRunOn = (domain: string) => /^(?:[\w-]+\.)*example\.(?:com|org|net)(?=[^.]*$)./i.test(domain);

/** Values with no shape of their own, from one file's text; merge the results over every file before sanitizing.
 *  `recorded`: the text is recorded data, so its public IP addresses are collected too. */
export function collect(text: string, into: Found = emptyFound(), recorded = false): Found {
  for (const m of text.matchAll(CLIENT_ID_LABELS)) if (!m[1].startsWith('exampleclient')) into.clientIds.add(m[1]);
  if (recorded) for (const m of text.matchAll(IPV4)) if (isPublicHost(m[1], m.slice(2, 6), m[6])) into.ips.add(m[1]);
  for (const m of text.matchAll(EMAIL)) {
    if (KEEP_EMAIL_DOMAIN.test(m[3]) || keptRunOn(m[3]) || /\.(?:png|svg|jpe?g|js|mjs|ts|tsx|css|json|ya?ml)$/i.test(m[3])) continue;
    const base = baseOf(m[3]);
    into.emailDomains.set(base, (into.emailDomains.get(base) ?? 0) + 1);
  }
  return into;
}

/** Collected domains without run-ons: text content joined in a test ("a@<domain>Everyone", "a@<domain>no cap") reads
 *  as a longer domain; it is one when a shorter collected domain starts it. */
function trueDomains(found: Found): string[] {
  const all = [...found.emailDomains.keys()];
  return all.filter((d) => !all.some((e) => e !== d && d.startsWith(e)));
}
/** The real domain inside a matched one, and the run-on text after it ('' when there is none). */
function splitRunOn(domain: string, known: string[]): [string, string] | null {
  const lower = domain.toLowerCase();
  if (known.includes(baseOf(domain))) return [domain, ''];
  for (const b of [...known].sort((x, y) => y.length - x.length)) {
    for (let i = lower.indexOf(b); i >= 0; i = lower.indexOf(b, i + 1)) {
      const end = i + b.length;
      if ((i === 0 || lower[i - 1] === '.') && end < lower.length && lower[end] !== '.') return [domain.slice(0, end), domain.slice(end)];
    }
  }
  return null;
}

/** The organisation's domain (the one most addresses use) becomes example.com; any other a.b becomes a-b.example,
 *  so distinct domains stay distinct and a subdomain stays a subdomain. */
function domainMapper(found: Found): (domain: string) => string {
  const known = new Set(trueDomains(found));
  const primary = [...found.emailDomains].filter(([d]) => known.has(d)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  return (domain) => {
    const labels = domain.split('.');
    const base = labels.slice(-2).join('.');
    const to = base.toLowerCase() === primary ? 'example.com' : `${base.toLowerCase().replace('.', '-')}.example`;
    return [...labels.slice(0, -2), caseLike(labels[labels.length - 2], to)].join('.');
  };
}

/** The deployment's own names, from the settings a recording used, to replace before the generic rules. */
export function pairsFromSettings(s: { gatewayPublicUrl?: string; configFile?: string }): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  try {
    const host = s.gatewayPublicUrl ? new URL(s.gatewayPublicUrl).hostname : '';
    if (host && !/(^|\.)example\.com$|\.test$/.test(host)) {
      const [first, ...rest] = host.split('.');
      out.push([host, `${first}.example.com`]);
      // the zone it sits in (ACM validation records, Route 53 names, other hosts in the zone)
      if (rest.length > 1) out.push([rest.join('.'), 'example.com']);
    }
  } catch { /* not a URL */ }
  // The recording machine's checkout: keep the path inside the repo, drop where it lived.
  const m = s.configFile ? /^(.*?)\/(?:infra\/)?claude-apps-gateway\/cdk\/gateway\.yaml$/.exec(s.configFile) : null;
  if (m && m[1] && m[1] !== '/home/user') out.push([m[1], '/home/user']);
  return out;
}

/** Same case shape as `like`: Example.com for a capitalised domain, Person-… for a capitalised name. */
const caseLike = (like: string, v: string) => (/^[A-Z]/.test(like) ? v[0].toUpperCase() + v.slice(1) : v);

export function sanitize(text: string, opts: SanitizeOptions = {}): string {
  let t = text;
  for (const [from, to] of opts.pairs ?? []) t = t.split(from).join(to);
  const found = opts.found ?? collect(t);
  const mapDomain = domainMapper(found);
  // Role sessions can name the person who assumed the role: assumed-role/<role>/<session>. AWS service sessions stay.
  t = t.replace(/(assumed-role\/[\w+=,.@-]+\/)([\w+=,.@-]+)/g, (m, pre: string, sess: string) => (sess === 'session' || /^AWS|^aws-/.test(sess) ? m : `${pre}session`));
  // Emails: made-up local parts keep their name; real-looking ones become person-<hash>. A +tag and the case shape stay.
  const known = trueDomains(found);
  t = t.replace(EMAIL, (m, local: string, at: string, matched: string) => {
    if (KEEP_EMAIL_DOMAIN.test(matched) || keptRunOn(matched)) return m;
    const split = splitRunOn(matched, known);
    if (!split) return m;
    const [domain, rest] = split;
    const [base, ...tags] = local.split('+');
    const name = isGenericLocal(base) ? base : caseLike(base, `person-${h(base.toLowerCase(), 6)}`);
    return `${[name, ...tags].join('+')}${at}${mapDomain(domain)}${rest}`;
  });
  // The same domains on their own (allowed_email_domains lists, "@domain" hints) follow the addresses.
  for (const d of known) {
    const rx = new RegExp(`(?<![\\w.-])${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-]|\\.[A-Za-z])`, 'gi');
    t = t.replace(rx, (m) => mapDomain(m));
  }
  // Account ids: in ARNs, bucket names, ECR hosts, policy documents. Twelve digits that aren't part of a longer id or a decimal.
  // Inside names (claude-gateway-console-config-<account>, …-exec-role-<account>-<region>) and URL-encoded (%3A<account>)
  // too, but not as the last group of a UUID (…-8317-000000000002).
  t = t.replace(/(?<=^|[^\w.]|%[0-9A-F]{2})(?<![0-9a-f]{4}-)(\d{12})(?!\w|\.\d)/gm, (m, v: string) => (KEEP_ACCOUNT.test(v) ? m : PLACEHOLDER_ACCOUNTS[num(v, PLACEHOLDER_ACCOUNTS.length)]));
  // Cognito user pool ids.
  t = t.replace(/(?<=^|\W|%[0-9A-F]{2})([a-z]{2}-[a-z]+-\d)_([A-Za-z0-9]{9})\b/gm, (m, region: string, id: string) => (/^(EXAMPLE|TEST|XXXX)/i.test(id) ? m : `${region}_EXAMPLE${String(num(id, 90) + 10)}`));
  // App client ids have no shape of their own: the ones found next to a client-id label are replaced wherever they appear.
  for (const id of found.clientIds) t = t.split(id).join(`exampleclient${h(id, 13)}`);
  // Cognito subs (characters 1, 3, 5, 7 are 4, 8, 4, 8): a synthetic sub of the same shape, marked -0000-7000-8000-.
  t = t.replace(/(?<=^|\W|%[0-9A-F]{2})([0-9a-f])4([0-9a-f])8([0-9a-f])4([0-9a-f])8-([0-9a-f]{4})-7([0-9a-f]{3})-([0-9a-f]{4})-([0-9a-f]{12})\b/gm, (m) => {
    if (m.includes('-0000-7000-8000-')) return m;
    const x = h(m, 16);
    return `${x[0]}4${x[1]}8${x[2]}4${x[3]}8-0000-7000-8000-${x.slice(4, 16)}`;
  });
  // CloudFront distribution domains → the AWS documentation one.
  t = t.replace(/\bd(?!111111abcdef8)[a-z0-9]{13}\.cloudfront\.net\b/g, 'd111111abcdef8.cloudfront.net');
  // VPC resource ids.
  t = t.replace(/\b(vpc|subnet|sg|eni|eipalloc|eipassoc|nat|igw|rtb|vpce|acl|tgw|pl)-((?!0example)[0-9a-f]{8,17})\b/g, (_m, kind: string, id: string) => `${kind}-0example${h(`${kind}-${id}`, Math.max(1, id.length - 8))}`);
  // Load balancer and RDS hostnames, and the names CloudFormation generates for them, carry generated ids.
  t = t.replace(/\b([A-Za-z0-9-]+?)-(\d{9,10})\.([a-z0-9-]+)\.elb\.amazonaws\.com\b/g, (m, name: string, id: string, region: string) => (/EXAMPLE/.test(name) ? m : `claude-gateway-alb-EXAMPLE-${String(num(id, 9e8) + 1e8)}.${region}.elb.amazonaws.com`));
  t = t.replace(/\.(?!cexample)([a-z0-9]{12})\.([a-z0-9-]+)\.rds\.amazonaws\.com\b/g, (_m, id: string, region: string) => `.cexample${h(id, 5)}.${region}.rds.amazonaws.com`);
  t = t.replace(/\b(Claude-Gatew-|ClaudeG-)([A-Za-z0-9]{12})\b/g, (m, pre: string, id: string) => (/^EXAMPLE/.test(id) ? m : `${pre}EXAMPLE${h(id, 5)}`));
  // CloudFormation names a stack's resources <Stack>-<LogicalId>-<random 12> (IAM roles, security groups), lower-cased
  // for RDS instances. The stack id, load balancer and target group ids and ECS task ids are random too; a task id
  // also ends the task's log stream names (<prefix>/<container>/<task id>) and appears in service events ("(task <id>)").
  t = t.replace(/(?<![A-Za-z0-9])([A-Za-z0-9]+Stack-[A-Za-z0-9]+-)([A-Za-z0-9]{12})(?![A-Za-z0-9])/g, (m, pre: string, id: string) => (/^EXAMPLE/.test(id) ? m : `${pre}EXAMPLE${h(id, 5)}`));
  t = t.replace(/(?<![a-z0-9])([a-z0-9]+stack-[a-z0-9]+-)([a-z0-9]{12})(?![a-z0-9])/g, (m, pre: string, id: string) => (/^example/.test(id) ? m : `${pre}example${h(id, 5)}`));
  t = t.replace(/(:stack\/[\w-]+\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/g, (m, pre: string, id: string) => (id.startsWith('00000000') ? m : `${pre}00000000-0000-0000-0000-${h(id, 12)}`));
  t = t.replace(/\b((?:app|net)\/[\w-]+\/|targetgroup\/[\w-]+\/)([0-9a-f]{16})\b/g, (m, pre: string, id: string) => (id.startsWith('0000') ? m : `${pre}0000${h(id, 12)}`));
  t = t.replace(/(?<![\w-])([\w-]+\/[\w-]+\/|\(task )([0-9a-f]{32})(?![0-9a-f])/g, (m, pre: string, id: string) => (id.startsWith('00000000') ? m : `${pre}00000000${h(id, 24)}`));
  // ACM certificate ids, KMS key ids, Secrets Manager suffixes, and ACM DNS validation records.
  t = t.replace(/(certificate\/|key\/)([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})/g, (m, pre: string, a: string) => (a === '00000000' ? m : `${pre}00000000-0000-0000-0000-${h(m, 12)}`));
  t = t.replace(/(:secret:[\w/+=.@-]+?)-([A-Za-z0-9]{6})(?=["'\\\s,}\]:]|$)/gm, (m, pre: string, sfx: string) => (sfx === 'AbCdEf' ? m : `${pre}-AbCdEf`));
  t = t.replace(/\b_([0-9a-f]{32})\.(?=[\w-]+\.example\.com|[a-z0-9]{10}\.acm-validations\.aws)/g, (m, id: string) => (id.startsWith('00000000') ? m : `_00000000${h(id, 24)}.`));
  t = t.replace(/\.(?!abcdefghij)([a-z0-9]{10})\.acm-validations\.aws\b/g, '.abcdefghij.acm-validations.aws');
  // Cognito hosted UI domains carry a deployment-chosen prefix: <name>-<suffix>.auth.<region>.amazoncognito.com
  t = t.replace(/(?<![\w-])([a-z0-9-]+?)(?:-[a-z0-9]*\d[a-z0-9]*)?\.auth\.([a-z0-9-]+)\.amazoncognito\.com\b/g, (m, name: string, region: string) => (name.endsWith('-example') || name === 'example' ? m : `${name}-example.auth.${region}.amazoncognito.com`));
  // The same prefix on its own, as DescribeUserPool's Domain.
  t = t.replace(/((?<!\\)"|\\")Domain(\\?"\s*:\s*\\?")([a-z0-9-]+?)-([a-z0-9]*\d[a-z0-9]*)(?=\\?")/g, (m, q: string, sep: string, name: string) => (name.endsWith('-example') ? m : `${q}Domain${sep}${name}-example`));
  // Bedrock AgentCore gateway hosts: <name>-<10 chars>.gateway.bedrock-agentcore.<region>.amazonaws.com
  t = t.replace(/\b([a-z0-9-]+)-(?!abcdefghij)([a-z0-9]{10})\.gateway\.bedrock-agentcore\./g, (_m, name: string) => `${name}-abcdefghij.gateway.bedrock-agentcore.`);
  // Public IPv4 host addresses (people's, and the deployment's own) → RFC 5737 documentation addresses. Network ranges
  // (a prefix shorter than /32) stay: they can't map onto a documentation range faithfully, and the release scan lists them.
  const ipScope = opts.ips ?? 'all';
  t = t.replace(IPV4, (m, ip: string, a: string, b: string, c: string, d: string, cidr: string | undefined) => {
    if (!isPublicHost(ip, [a, b, c, d], cidr) || (ipScope === 'found' && !found.ips.has(ip))) return m;
    const k = num(ip, 3 * 254);
    return `${['192.0.2', '198.51.100', '203.0.113'][Math.floor(k / 254)]}.${(k % 254) + 1}${cidr ?? ''}`;
  });
  // Credentials in AWS responses (an app client's secret, temporary access keys) never stay, whatever they look like.
  // JSON keys only, also JSON inside a JSON string: gateway.yaml's client_secret is a ${...} reference, not a value.
  t = t.replace(/((?<!\\)"|\\")(ClientSecret|client_secret|SecretAccessKey|SessionToken)(\\?"\s*:\s*\\?")([^"\\]+)(?=\\?")/g,
    (m, q: string, key: string, sep: string, v: string) => (v.startsWith('EXAMPLE') ? m : `${q}${key}${sep}${SECRET_PLACEHOLDER}`));
  // Pagination tokens in AWS responses are opaque, account-bound data: keep that a next page exists, not the token.
  t = t.replace(/((?<!\\)"|\\")(NextToken|nextToken|NextMarker|PaginationToken)(\\?"\s*:\s*\\?")([^"\\]+)(?=\\?")/g,
    (m, q: string, key: string, sep: string, v: string) => (v.startsWith('EXAMPLE') ? m : `${q}${key}${sep}EXAMPLE-next-page-token`));
  // Local machine paths.
  t = t.replace(/\/Users\/[A-Za-z0-9._-]+/g, '/home/user').replace(/\/home\/(?!user\b)[a-z][a-z0-9_-]+/g, '/home/user');
  return t;
}

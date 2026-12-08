# Admin Center for the Claude apps gateway

A sample that shows how to run Claude as a company service: who gets in, what they can use, what it costs,
and a check that what's running is what you approved. The Admin Center stays outside the request path, so the gateway keeps
serving without it.

> **Sample code, not for production use as is: an add-on to [`../claude-apps-gateway`](../claude-apps-gateway).**
> Deploy that sample first; this directory adds one CloudFormation stack next to it. It changes nothing in
> `ClaudeGatewayStack` except, with managed editing on, the stack's `ImageTag` parameter when you
> deploy a version from the Admin Center. Test, secure and adapt it to your own requirements before you use it
> with production accounts or data; read [Security](#security) and [Cost](#cost) first.
> [Teardown](#teardown) removes it. See the [Disclaimer](#disclaimer).
>
> This is sample code, for non-production usage. You should work with your security and legal teams to meet your organizational security, regulatory and compliance requirements before deployment.

Once the gateway is running, the questions start: who is using it, what can each person do, which
policy applies to them, how much are we spending, and does the running gateway match the config we
think we deployed? Answering them today means reading `gateway.yaml` by hand and writing CloudWatch
Logs Insights queries. The Admin Center answers them in a browser, and — with two opt-in flags — also
invites and offboards people, sets spend caps, and edits and publishes the gateway's configuration.

| The gateway on its own | With the Admin Center |
|---|---|
| Config is a hand-edited `gateway.yaml`; mistakes show up at deploy | Drafts, a check that boots the real gateway image on the new file, versioned publish, deploy with rollback, and a check that the running config matches the saved one |
| People are managed directly in Cognito | Invite, suspend, restore and offboard, with a record per person |
| Spend caps mean calling the admin API with a key | Caps per person, group and organization over mutual TLS, spend against each cap, and cost from Cost Explorer and Budgets |
| Usage and audit need Logs Insights queries | Usage, health, an audit log explorer and the WAF edge log |
| Device rollout means writing MDM files by hand | MDM files and client config generated from the policies |
| No single security view | Network, TLS, WAF, secret metadata and guardrails on one page |

This README covers architecture, install and operations. For using the Admin Center, page by page, see
the **[User guide](docs/user-guide/README.md)**.

![The Overview page: running config matches saved, gateway healthy, active users and model requests, the live request path from clients through the load balancer and gateway to Bedrock, and top spenders. Simulated data.](docs/screenshots/overview-light.png)

## How it works

![Architecture diagram. An administrator's browser reaches CloudFront, which serves the app from a private S3 site bucket and forwards /api/* to an HTTP API with a Cognito JWT authorizer. The HTTP API invokes one Lambda function, the Admin Center API. The Lambda reads CloudWatch Logs Insights, CloudWatch metrics, Cost Explorer and Budgets, and makes describe-only calls to other services; reads and writes the Cognito user pool and the versioned S3 config bucket; calls the gateway's admin API on port 8443 over mutual TLS through the load balancer; and, with managed editing on, starts a CodeBuild config check and image build, after which a deploy function updates only the gateway stack's ImageTag parameter.](images/architecture.png)

1. An administrator opens the CloudFront URL. Sign-in redirects to your identity provider through
   the gateway's own Cognito pool; only members of the Admin Center's admin or viewer group get in.
2. CloudFront serves the single-page app from a private S3 bucket (Origin Access Control) and
   forwards `/api/*` to an HTTP API that rejects any request without a valid Cognito ID token.
3. The HTTP API invokes one Lambda — the entire Admin Center API. It re-checks group membership on every
   request, so losing access takes effect immediately.
4. The Lambda reads your account: Logs Insights for the gateway's audit log and the WAF log,
   CloudWatch metrics and the PromQL API for per-person tokens and USD, Cost Explorer and Budgets,
   and describe-only calls to ECS, ELB, EC2, ACM, RDS, ECR, IAM and WAF.
5. For spend caps it calls the gateway's admin API on port 8443, presenting a client certificate.
   Port 443 refuses those paths, so a leaked admin key alone is not enough.
6. It reads every version of `gateway.yaml` from a versioned S3 bucket and writes its own state
   there (settings, offboarding records); people management writes go to Cognito.
7. With managed editing on, it starts a CodeBuild project that checks a candidate config against the
   real gateway image and pushes a new image to the gateway's ECR repository. Deploy then rolls the
   gateway onto that image: a separate function updates the gateway stack's `ImageTag` parameter
   (its deployed template, nothing else), and CloudFormation rolls the service and rolls back if the new
   tasks don't settle.

The diagram source is [`images/architecture.drawio`](images/architecture.drawio).

## How it connects to the gateway

Everything hinges on two values you set in `.env`: the gateway's **stack name** and its
**`gatewayName`** prefix. From those the Admin Center derives every resource name it needs — so if you
renamed things in the gateway, set `GATEWAY_NAME` to match or the lookups miss.

| Connection point | On the gateway's side | How the Admin Center reaches it |
|---|---|---|
| Resource discovery | stack outputs `AlbDnsName`, `TaskRoleArn`, `RdsEndpoint`, `CertArn` | `DescribeStacks` on `GATEWAY_STACK_NAME` |
| Naming convention | ECS cluster and service `<gatewayName>`; ECR repo `<gatewayName>`; WAF ACL `<gatewayName>-waf` | derived from `GATEWAY_NAME`, then describe-only calls |
| Audit log | the gateway writes every auth, inference and policy event to `/<gatewayName>/gateway` | Logs Insights queries |
| Edge log | the WAF (if deployed) logs to `aws-waf-logs-<gatewayName>` | Logs Insights queries |
| Client telemetry | the gateway relays Claude Desktop and Claude Code OTLP metrics to CloudWatch | PromQL queries, grouped by user and model |
| Identity | the gateway's Cognito user pool | the Admin Center adds its own app client, two groups and a custom-message trigger. Additive: the gateway's client is untouched |
| Config of record | the stamped `gateway.yaml`, baked into the image; the image tag is `<version>-<sha256(gateway.yaml)[:12]>`, or `<version>-r<N>-<…>` for a rebuild of the same config | `deploy.sh` uploads the file to the config bucket; the Admin Center compares that hash with the running task's image tag to prove they match |
| Spend caps | the `admin:` block plus `<gatewayName>-admin-read-key` and `-admin-write-key` | HTTPS to `<publicUrl>:8443` with the client certificate from `<gatewayName>-admin-mtls-client`. If the gateway's certificate comes from a private CA, add that CA's PEM to the secret as `ca` (JSON `{cert, key, ca}`): the Admin Center then trusts only that CA for the gateway |
| Network (internal gateway only) | `CONNECTIVITY=internal` adds the outputs `Connectivity`, `VpcId`, `PrivateSubnetIds` and `ConsoleSecurityGroupId` | `deploy.sh` reads them and runs the API Lambda in those subnets with that security group |
| Image builds (opt-in) | the gateway's `Dockerfile` and `rds-ca-bundle.pem`, and its ECR repo | CodeBuild copies the Dockerfile, builds exactly as the gateway does, pushes to the same repo |
| One hook inside the gateway repo | `cdk/scripts/console-config-guard.sh`, sourced by its `deploy.sh` and `setup.sh` | refuses to build from a template that is behind config published from the Admin Center |

The only network call from the Admin Center to the gateway is step 5, and the client certificate is the
credential. Everything else is an AWS API call. Where the API runs depends on how the gateway is
reached (gateway README
[How the gateway is reached](../claude-apps-gateway/README.md#how-the-gateway-is-reached)):

- **Internet-facing gateway** (`CONNECTIVITY=public`): the API runs outside any VPC and calls `:8443` over
  the internet. The gateway admits no one on 8443 until its `ADMIN_INGRESS_CIDRS`
  says who. Either give the Admin Center a fixed IP (`CONSOLE_FIXED_EGRESS=true`) and set the gateway's
  `ADMIN_INGRESS_CIDRS` to its `AdminEgressIp` output as a /32, or set `ADMIN_INGRESS_CIDRS=0.0.0.0/0` on
  purpose, which leaves the client certificate and the admin keys as the admin API's only lock.
- **Internal gateway** (`CONNECTIVITY=internal`): the gateway answers only inside its VPC, so `deploy.sh`
  runs the API Lambda in the gateway's private subnets, with the security group the gateway admits on
  8443. It reaches Cognito, Cost Explorer and the other AWS APIs through the gateway's NAT gateway, and
  S3, Logs, CloudWatch and Secrets Manager through its VPC endpoints. The other functions stay outside
  any VPC. Nothing is created in the gateway's VPC, and `CONSOLE_FIXED_EGRESS` doesn't apply.

After switching the gateway between the two, run `./scripts/deploy.sh` again: it reads the gateway's
outputs on every deploy. The Admin Center website and its sign-in stay public either way. The Edge requests page
reads the gateway's WAF log, so it says so when the gateway has no WAF.

**What it never touches:** the gateway's Route 53 record, its WAF rules, its RDS instance, or any
secret value other than the two admin keys and its own client certificate. It changes
`ClaudeGatewayStack` only with managed editing on, and only when you choose **Deploy**: one stack
update that keeps the deployed template and changes the `ImageTag` parameter, so CloudFormation
rolls the ECS service onto that image (step 7).

## What you get

**Always read-only:** configuration and policies in evaluation order with the payloads each client
would receive; people joined with their activity and resolved policy; the full audit log with facets,
saved queries and a live tail; health and traffic; models and their Bedrock readiness; cost from Cost
Explorer and Budgets; deployment state and config history; security posture.

**Writes, if you turn them on:**

- **People management** (`CONSOLE_ONBOARDING`, on by default) — invite, resend, grant and revoke
  view-only access, set monthly caps, suspend, restore, remove, revoke an unused invitation, and
  create or delete policy groups. On the gateway's Cognito pool and nothing else.
- **Configuration editing** (`CONSOLE_MANAGED_EDITING`, off by default) — edit policies as forms,
  validate, check against the real gateway image, publish a new `gateway.yaml` version, build and
  push the image, and deploy it (or roll back by deploying an older version).
- **Spend cap requests** (`CONSOLE_QUOTA_REQUESTS`, off by default) — everyone in the gateway's pool can
  see their own cap and spend on **My spend** and ask for more; the admin approves for this month only,
  as a standing cap, or with no cap, or denies, with a note. Adds an Aurora Serverless v2 PostgreSQL
  database in the gateway's VPC that pauses when idle
  ([Handling spend cap requests](docs/user-guide/spend-requests.md)).

Every control is labelled **SERVER** (the gateway enforces it on every request), **DEVICE** (the
client applies it; a modified client could ignore it) or **MDM** (device-resident, invisible to the
gateway), so the Admin Center never implies it enforces what it merely delivers.

**What it does not do.** It does not proxy Claude traffic — deleting it cannot break Claude for your
users. It cannot sign someone out of Claude instantly: suspending disables the Cognito user, signs
them out and sets their cap to $0, which refuses their *next* request, but a token already issued
works until the gateway's `session.ttl_hours` expires. It has no anonymous view. And empty pages on
day one are normal — see [First sign-in](#first-sign-in).

## Prerequisites

| In your AWS account | Check |
|---|---|
| A deployed `claude-apps-gateway` in **this** account and region, with a running task, from its CDK track (`cdk/scripts/deploy.sh`): `setup.sh` has no mutual-TLS admin listener | `aws ecs describe-services --cluster claude-gateway --services claude-gateway` |
| The stamped `gateway.yaml` the running image was built from | produced by the gateway's `stamp-config.sh` at `../claude-apps-gateway/cdk/gateway.yaml` |
| Its Cognito user pool, **with a Hosted UI domain** ([how to create it](../claude-apps-gateway/docs/cognito.md)) | `aws cognito-idp describe-user-pool --user-pool-id <pool> --query UserPool.Domain` — `None` means you need to create a domain prefix |
| A versioned S3 bucket for config history | created in [step 2](#install) below |
| CDK bootstrapped here | `npx cdk bootstrap aws://<account>/<region>` |
| Cost Explorer enabled (Cost page only) | one-time opt-in in the Billing console; data lags up to 24 h |
| *Optional:* an ACM certificate **in us-east-1** and a Route 53 zone | only for a custom Admin Center hostname; CloudFront requires us-east-1 |

Locally you need Node 20+, the AWS CLI v2, and credentials that can create the stack. Use an
administrator profile for the deploy only — the Admin Center's own Lambda role is least-privilege. Keep
the gateway checked out as a sibling directory, or override `GATEWAY_CONFIG_FILE` and
`gatewayDockerfile`.

Decide three things before you start, because they are awkward to change later: **who the single
admin is** (`CONSOLE_ADMIN_EMAIL` — every deploy makes exactly that person the only admin),
**whether people writes are on** (this decides whether the Lambda gets any Cognito write permission
at all), and **your audit retention** (`CONSOLE_AUDIT_LOG_RETENTION_DAYS`, default 365).

Then verify everything at once:

```bash
./scripts/preflight.sh
```

Read-only — every call is a describe or get. It checks the toolchain, credentials, required `.env`
values, the gateway's stack, service and log group, the Cognito domain, the stamped config, the
bucket's versioning and the CDK bootstrap, then reports which optional capabilities are available.
`✗` blocks the deploy and exits non-zero; `–` just means a capability will be unavailable.

## Install

There is no package to download: clone the repo and run one script. `web/` builds a static SPA into
the site bucket, `api/` is bundled by CDK into the Lambda, `cdk/` is the stack. `scripts/deploy.sh`
runs all three and uploads your `gateway.yaml`. It is idempotent.

**1. Get the code.**

```bash
git clone https://github.com/aws-samples/sample-governance-for-claude-apps-gateway-on-aws.git
cd sample-governance-for-claude-apps-gateway-on-aws/claude-apps-gateway-console
```

**2. Create the config bucket.** This is the Admin Center's durable state: every `gateway.yaml` you
deploy, its settings and its offboarding records. Versioning is what makes history and diffs
possible, so the deploy refuses a bucket without it.

```bash
export AWS_REGION=us-east-1
BUCKET="claude-gateway-console-config-$(aws sts get-caller-identity --query Account --output text)"

# outside us-east-1 this also needs --create-bucket-configuration LocationConstraint="$AWS_REGION"
aws s3api create-bucket --bucket "$BUCKET" --region "$AWS_REGION"
aws s3api put-bucket-versioning --bucket "$BUCKET" --versioning-configuration Status=Enabled
aws s3api put-public-access-block --bucket "$BUCKET" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
```

**3. Configure `.env`.** `cp .env.example .env`, then set these; everything else has a working
default and is documented in `.env.example`.

| Variable | Where it comes from |
|---|---|
| `AWS_REGION`, `AWS_PROFILE` | the gateway's region; your local profile (the Lambda never uses it) |
| `GATEWAY_STACK_NAME`, `GATEWAY_NAME` | the gateway's stack name and `gatewayName` prefix |
| `GATEWAY_PUBLIC_URL` | the gateway's hostname (its `PublicUrl` output) |
| `COGNITO_USER_POOL_ID` | the pool the gateway authenticates against |
| `CONSOLE_ADMIN_EMAIL` | the one admin |
| `GATEWAY_CONFIG_FILE` | path to the stamped `gateway.yaml` |
| `CONFIG_S3_URI` | `s3://<bucket>/gateway.yaml` from step 2 |

**4. Deploy.**

```bash
./scripts/preflight.sh && ./scripts/deploy.sh
```

Expect 8–12 minutes the first time, most of it CloudFront; later runs take 1–3 minutes. Bad input
fails before anything is created — a missing variable, a pool with no Hosted UI domain, an
unversioned bucket, a missing stamped config, or an out-of-range session or retention value.

```
deploy: [1/3] building web
deploy: [2/3] cdk deploy
deploy: [3/3] uploading gateway.yaml
ClaudeConsoleStack.ConsoleUrl = https://d111111abcdef8.cloudfront.net
```

No manual group step is needed: the deploy makes `CONSOLE_ADMIN_EMAIL` the only member of
`console-admins`, creating and inviting that person if necessary. Re-running with a different email
moves the seat; the Admin Center itself can never promote anyone.

The invitation and every later Cognito email (invites, password resets) are branded once the pool's
CustomMessage trigger is the Admin Center's function. The pool isn't in any stack, so
`api/scripts/cognito-branding.mjs` attaches it, and also applies the Admin Center's style to the managed
sign-in pages of every app client on the pool. On a pool that doesn't have the trigger yet, the
deploy creates the admin without an email, runs that script with `--apply`, then sends the
invitation, so the first email is branded:

```
deploy: [2/3] branding the pool's emails and sign-in pages before the admin's first invitation
deploy: invitation sent to admin@example.com
```

Set `CONSOLE_BRANDING=false` to skip the script; the invitation still goes, in Cognito's default
wording. The script writes the pool's previous settings to `.local/backups/` first. Run it on its
own at any time: `(cd api && node scripts/cognito-branding.mjs)` prints the plan, `--apply` makes
the changes.

**5. Verify.**

```bash
URL=$(aws cloudformation describe-stacks --stack-name ClaudeConsoleStack \
  --query "Stacks[0].Outputs[?OutputKey=='ConsoleUrl'].OutputValue" --output text)

curl -s -o /dev/null -w '%{http_code}\n' "$URL"             # 200 — the SPA is public
curl -s -o /dev/null -w '%{http_code}\n' "$URL/api/overview" # 401 — the data is not
```

## First sign-in

Open the `ConsoleUrl`; if the deploy created your user, set a password from the invitation email
first. You land on Overview. Expect this:

| What you see | Why |
|---|---|
| Config, policies, deployment, security and network populated | they come from your config and AWS resources |
| "Running config matches saved" green | the image tag's config hash matches the file you just uploaded. Amber means the gateway is running a different config than the file you deployed |
| Logs, Health and activity thin or empty | they need gateway traffic in the selected range |
| Usage showing no tokens or USD | client telemetry is not reaching CloudWatch |
| Spend limits saying "admin: block disabled" | the gateway's admin API is not enabled — a gateway-side change |
| Cost empty for today | Cost Explorer lags up to 24 hours |

None of those is an error: the Admin Center distinguishes "there is no data" from "I could not read it",
and says which. Every page is time-ranged from the control in the top right and the range lives in
the URL, so any view can be pasted to a colleague. `⌘K` jumps to any page, person or policy.

## What each capability needs

Most of the Admin Center works with nothing beyond a deployed gateway. These need something switched on,
and the Admin Center names the fix when it is missing.

| Capability | Needs |
|---|---|
| Edge requests (the Logs page's second source) | the gateway deployed with its WAF and WAF logging |
| Usage: tokens, sessions and USD per person | `telemetry.forward_to` in `gateway.yaml` plus the gateway's ADOT sidecar |
| Spend limits: caps, spend-to-date, audit trail | the gateway's `admin:` block with a **read** key in Secrets Manager |
| Setting caps, caps on invitation, suspend-to-$0 | also the **write** key, and `CONSOLE_ONBOARDING=true` |
| Spend limits from the deployed Admin Center | the gateway's mutual-TLS admin listener and `<gatewayName>-admin-mtls-client` |
| Invite, offboard, groups, Admin Center access | `CONSOLE_ONBOARDING=true` (the default) |
| Config drafts, check, publish, image build | `CONSOLE_MANAGED_EDITING=true`, plus the gateway's `Dockerfile` on disk at deploy time |
| Spend cap requests and approvals | `CONSOLE_QUOTA_REQUESTS=true`; decisions also need `CONSOLE_ONBOARDING=true`. The gateway's `CONSOLE_URL` makes its 429 link to My spend |
| Image build, and upgrading the gateway's version | `GATEWAY_VERSION` set to the claude version to install ([Gateway versions](docs/gateway-versions.md)) |
| Deploy from the Admin Center | managed editing, and a gateway stack with the `ImageTag` parameter (gateway deployed after 2026-10-17) |
| Cost & invoice | Cost Explorer enabled; Budgets for that panel |
| Bedrock guardrail panel | a guardrail configured in the account |

## Options

Set in `.env`; `deploy.sh` maps them onto CDK context. An invalid value fails `cdk synth`.

| Variable | Default | Effect |
|---|---|---|
| `CONSOLE_ONBOARDING` | `true` | People writes |
| `CONSOLE_MANAGED_EDITING` | `false` | Config drafts, publish, CodeBuild image build, deploy |
| `CONSOLE_ADMIN_MTLS` | `true` | Call the admin API on `:8443` with a client certificate |
| `CONSOLE_BRANDING` | `true` | Brand the pool before the admin's first invitation, on a pool without the Admin Center's email trigger |
| `CONSOLE_DEFAULT_MONTHLY_CAP_USD` | `10` | Cap applied to invited people (`none` for no cap) |
| `CONSOLE_AUDIT_LOG_RETENTION_DAYS` | `365` | A CloudWatch retention value, or `never` |
| `CONSOLE_SESSION_IDLE_MINUTES` | `60` | Idle sign-out, 5–1440, with a countdown two minutes before |
| `CONSOLE_SESSION_MAX_HOURS` | `12` | Hard session lifetime, 1–168 |
| `CONSOLE_DOMAIN_NAME` + `CONSOLE_CERT_ARN` + `CONSOLE_ZONE_ID` + `CONSOLE_ZONE_NAME` | unset | Custom hostname; certificate must be in us-east-1 |
| `CONFIG_S3_URI` | unset | Existing versioned bucket for config history. Strongly recommended. A redeploy keeps the bucket the stack already uses: unset, it reuses an imported one; another bucket stops the deploy unless `CONFIG_BUCKET_CHANGE=1` |
| `GATEWAY_VERSION` | unset | The claude version the next image Build installs, and the version drafts are checked against. Required for Build; see [Gateway versions](docs/gateway-versions.md) |

## Day 2

The gateway bakes its config into the container image, so "what is deployed" is a property of the
image, not of a file. Three consequences:

- **After any gateway config change, re-run `./scripts/deploy.sh`** so the Admin Center describes what the
  gateway actually runs. Skip it and "running config matches saved" turns amber.
- **If you edit config in the Admin Center**, the gateway repo's `gateway.yaml.template` does not know.
  Run `cd api && npm run pull-config` to bring it back in line; the gateway's own
  `console-config-guard.sh` refuses to build from a stale template in the meantime.
- **Upgrading the Admin Center** is another `deploy.sh`. It is stateless: durable state is the config
  bucket and Cognito.

## Security

- **Authentication**: the SPA is public, every `/api/*` call needs a valid Cognito ID token, enforced
  by the authorizer *and* re-checked in the Lambda.
- **Authorization**: one admin, fixed at deploy. Viewers are read-only; the Admin Center cannot grant
  admin, and neither the admin seat nor the caller can be offboarded.
- **IAM**: one Lambda role, scoped per capability. It can read exactly two secret *values* — the
  admin read key and its own client certificate — plus the write key when people writes are on.
  Everything else about secrets is metadata only. It cannot modify the gateway's stack, service, task
  definition or IAM. With managed editing on, a separate deploy function holds
  `cloudformation:UpdateStack` on the gateway stack (an update that names a service role is denied); its code
  takes only an image tag and reuses the deployed template, and the API Lambda can only invoke it.
- **Secrets in the UI**: never. Key *ids*, secret names and version counts, and `gateway.yaml` with
  every literal secret redacted (`${VAR}` references stay visible). The file is parsed, so values in any YAML form
  are covered: passwords in URLs, flow maps, lists, header values and sensitive env names. Drafts, their review
  changes and rebase conflicts carry `<redacted>` instead of the value, for admins and viewers alike; the server
  puts the saved value back on save and refuses to save or publish the placeholder itself.
- **Audit**: every write is logged (`console.invite`, `console.access`, `console.cap`,
  `console.offboard`) with actor, target and reason. A deploy the Admin Center refuses or can't start is logged
  as `console.deploy.refused` with the reason. Offboarding also writes a versioned record so a
  departed user's history stays labelled after their Cognito user is gone. Every API request also goes to
  the HTTP API access log: time, source IP, route, status and the caller's Cognito `sub`, never headers or
  bodies. It is kept as long as the audit log.
- **Static checks**: `cdk/test/nag.test.ts` runs the cdk-nag AWS Solutions rules on every configuration
  of the stack and fails on any finding without a written reason. The reasons are in `cdk/lib/nag.ts`. To
  run the checks on your own settings, add `-c nag=true` to `cdk synth`.
- **Sessions**: sign-out is real — the refresh token is revoked and the Cognito session ended — and it signs out
  every Admin Center tab in the browser. A token renewal that fails for a temporary reason (no network, a Cognito
  5xx or 429) is retried and doesn't end the session.

## Pages

How to use each page, task by task, is in the [User guide](docs/user-guide/README.md).

| Page | Route | Shows |
|---|---|---|
| Overview | `/` | Four KPIs, the live request path with per-hop counts, a card per section, recent activity, top spenders |
| Health | `/activity/health` | Dependency probes, requests and errors, outcomes, latency, capacity |
| Logs | `/activity/logs` | Every audit event: facets, saved queries, histogram brush, live tail, per-event explanation, CSV. A source switch shows the WAF's edge requests instead |
| People · Person | `/access/people` | Directory joined with activity, segments, groups to policies, CSV; per person their activity, cap, clients, resolved policy and events |
| Groups | `/access/groups` | Cognito groups, the policy each selects, group caps, create and delete |
| Policies · Policy | `/access/policies` | Evaluation order and match rules; per policy every control area plus the derived client payloads |
| Sign-in | `/access/sign-in` | Identity provider, app clients, sign-in outcomes, denials, device flow |
| Network | `/access/network` | Listeners and connectivity, allowlist drift, VPC and endpoints, WAF rules, TLS certificate |
| Apps & versions | `/clients/apps` | Desktop and Claude Code delivery, version distribution, outdated clients |
| Rollout | `/clients/rollout` | The MDM files to deploy, OS paths, readiness checklist |
| Telemetry | `/clients/telemetry` | OTLP targets, collector probe, resource attributes, privacy |
| Models · Model | `/spend/models` | Catalog with Bedrock profile, status, IAM, retention, policies, requests; per model usage, metrics, a reachability probe and pricing |
| Usage | `/spend/usage` | Tokens, sessions and estimated USD by model and person |
| Spend limits | `/spend/limits` | Caps at org, group and user scope; spend against cap; meter warnings; cap audit trail |
| Cost & invoice | `/spend/cost` | Bedrock invoice by usage type, stack cost, Budgets, per-person cost in three labelled lenses |
| Deployment | `/platform/deployment` | Running image and task definition, config integrity, rollout events, history and compare; build and deploy a version, and follow the rollout |
| Security | `/platform/security` | Identity, secrets metadata, data handling, the enforcement map, the enforced Bedrock guardrail |
| Admin API | `/platform/admin-api` | The `admin:` block as loaded, key ids, admin groups, endpoint availability |
| Configuration | `/platform/config` | `gateway.yaml` by section, redacted raw, Admin Center settings |
| Connect | `/connect` | A shareable page with client configuration and MDM files |

Both themes ship; force one with `?theme=light|dark`.

## Cost

The Admin Center adds no always-on compute, no NAT gateway and no database. Its bill is almost entirely
**query volume against observability APIs**, which scales with how much you browse and how many
people the gateway serves — not with the size of any provisioned resource.

**Everything below is the Admin Center's own spend — nothing else.** Delete this stack and every line goes
to zero, while the gateway's bill does not change by a cent. The gateway's own costs are
[excluded](#not-included-above).

Three scenarios. The first group of assumptions describes *your existing gateway*, which sets how
much data each Admin Center query has to read; the second describes *how much the Admin Center is used*, which
sets how many queries run.

| Your gateway (sizes each query) | Pilot | Team | Org |
|---|---|---|---|
| People using Claude through the gateway | 25 | 200 | 1,000 |
| Gateway audit log volume | 0.2 GB/mo | 1.5 GB/mo | 8 GB/mo |
| WAF (edge) log volume | 0.1 GB/mo | 1 GB/mo | 5 GB/mo |

| Admin Center usage (counts the queries) | Pilot | Team | Org |
|---|---|---|---|
| Admin Center admins and viewers | 1 | 3 | 6 |
| Admin Center page views per working day | 20 | 80 | 250 |
| Range selected on log-backed pages | 7 days | 7 days | 7 days |
| Image builds per month (managed editing) | 0 | 4 | 20 |

Also assumed: 22 working days; 8 route calls and 1.5 uncached Logs Insights queries per page view
(the Admin Center caches each query 15–60 s); 15% of views land on **Usage** or **Apps & versions**, the
two pages that request one metric series per person, at 4 models × 3 token types; 10% of views
trigger the four Cost-Explorer-backed routes, which are cached 10 minutes; Lambda at 512 MB averaging
0.85 s per call; the Admin Center's own log groups kept 365 days.

Note the headcount row is an **upper bound**: those two pages return a series per person *with
telemetry in the selected range*, not per person in the pool. A 1,000-seat deployment where 60% were
active in the last 7 days sees roughly 60% of the PromQL line below.

What each scenario is billed for, and by what. Prices change and differ by Region, so this
section gives the drivers, not amounts: estimate them with the [AWS Pricing Calculator](https://calculator.aws/) and
the pricing pages linked below.

| Service | Billed by | Pricing |
|---|---|---|
| CloudWatch PromQL: per-person tokens and USD (Usage, Apps & versions, People) | Samples scanned | [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/) |
| CloudWatch Logs Insights: audit and edge log queries | GB of log scanned | [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/) |
| CloudWatch GetMetricData: the Health page's infrastructure metrics | Metrics requested | [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/) |
| Cost Explorer API | Requests | [Cost Explorer pricing](https://aws.amazon.com/aws-cost-management/aws-cost-explorer/pricing/) |
| Lambda | Requests and GB-seconds | [Lambda pricing](https://aws.amazon.com/lambda/pricing/) |
| API Gateway (HTTP API), CloudFront, S3 | Requests, data out, storage | [API Gateway](https://aws.amazon.com/api-gateway/pricing/), [CloudFront](https://aws.amazon.com/cloudfront/pricing/), [S3](https://aws.amazon.com/s3/pricing/) |
| The Admin Center's own log groups | GB ingested and stored | [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/) |
| Secrets Manager calls | API calls | [Secrets Manager pricing](https://aws.amazon.com/secrets-manager/pricing/) |

In the scenarios above, Logs Insights scanning and the per-person PromQL reads grow with the gateway's size; Cost
Explorer requests grow with how often the Cost page is opened; Lambda, the HTTP API, CloudFront and S3 stay small.

**The three levers**, in order:

1. **Per-person metrics** dominate at scale, and they scale with the number of people the *gateway*
   serves, not with the number of Admin Center users. A Usage or Apps & versions view queries roughly
   `active people × models × token types` series, so 1,000 active people is ~12,000 series in one
   uncached view — the same view scans about 40× the samples it does at 25 people, even if only one
   administrator ever signs in. Narrow the default range and avoid leaving either page open on a wall
   dashboard.
2. **Logs Insights scans by time range**, not by filter — a 30-day range scans a month of log however
   specific your query. This is the one place where idle browsing costs real money: an admin leaving
   the Logs page on a 30-day range with a one-minute refresh for eight hours a day would scan about
   2,100 GB/month in the Pilot case, 15,800 GB in Team and 84,500 GB in Org.
   The Admin Center bounds every window and caches, but it cannot un-scan what you ask for.
3. **Cost Explorer** is billed per request and the Cost page issues four. The 10-minute cache means repeated
   visits inside that window don't call it again.

### Not included above

CodeBuild build-minutes for managed editing (0 / 32 / 160 minutes per month in the three scenarios —
billed per build minute, see [CodeBuild pricing](https://aws.amazon.com/codebuild/pricing/)), and everything the **gateway** pays for:
ECS, RDS, the load balancer, NAT, WAF, its CloudWatch log *ingestion and storage*, its Cognito MAU,
the secret-months for the admin keys, and Bedrock tokens. Those belong to
[the gateway's own README](../claude-apps-gateway); the Admin Center adds none of them.

The division is that the gateway pays to *produce and store* its logs and metrics, and the Admin Center
pays to *query* them. One caveat if you try to reconcile this table against your invoice: both halves
appear under the same service names — the gateway's log ingestion and the Admin Center's Logs Insights
scanning are both "AmazonCloudWatch" — and query charges are not attributable to a taggable resource,
so cost-allocation tags will not separate them either.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `the Cognito pool has no Hosted UI domain` | Create a domain prefix, or set `COGNITO_DOMAIN` |
| `<bucket> must have versioning enabled` | `aws s3api put-bucket-versioning --bucket <name> --versioning-configuration Status=Enabled` |
| `stamped gateway.yaml not found` | Run the gateway's `stamp-config.sh`, or fix `GATEWAY_CONFIG_FILE` |
| `cdk synth` fails on a retention or session value | Intentional validation: a CloudWatch retention value or `never`; idle 5–1440; max 1–168; idle ≤ max |
| Sign-in loops back to sign-in | The user is in neither Admin Center group. Re-run the deploy, or have the admin grant view access |
| Spend limits: `no_cert` | The Lambda cannot read `<gatewayName>-admin-mtls-client`. Re-run the gateway's `cdk/scripts/deploy.sh` (Step 0 creates it when absent; `setup.sh` Phase 4 does too) and deploy with `CONSOLE_ADMIN_MTLS` on |
| Spend limits: `network` with a TLS error | Check the 8443 listener exists, its security group admits the caller, and the certificate is signed by the CA in its trust store |
| Spend limits: `denied` / `disabled` | The gateway refused the key (check `admin.read_keys`) / the `admin:` block is off |
| "Running config matches saved" amber | Re-run the Admin Center deploy if the uploaded file is stale; rebuild the gateway image if the file is ahead |
| Logs slow or costly | Narrow the range. Insights bills per GB scanned |

## Teardown

Remove the add-ons first, then delete the stack (it needs no CDK context this way; `npx cdk destroy`
fails without every value `deploy.sh` passes):

```bash
aws cloudformation delete-stack --stack-name ClaudeConsoleStack
aws cloudformation wait stack-delete-complete --stack-name ClaudeConsoleStack
```

The stack removes CloudFront, the site and directory buckets, the HTTP API, the Lambdas and the log
groups it declares, the CodeBuild project, and the Cognito app client, groups and email function it
created. It keeps the config bucket (versioned, so `s3 rb --force` can't empty it), three log groups
that CDK's helper functions created, every Cognito user, and the pool's custom message trigger, which
then points at a deleted function and breaks invitations and password resets until you remove it.
`ClaudeGatewayStack` is untouched.

**[docs/teardown.md](docs/teardown.md)** has every step and command, tested end to end, and what to
keep first (the config history and offboarding records exist nowhere else). To remove the whole
solution, continue with the gateway's [teardown](../claude-apps-gateway/docs/teardown.md).

## Local development and testing

```bash
(cd api && npm ci && npm run dev)     # http://127.0.0.1:8787/api — loopback only, no auth
(cd web && npm ci && npm run dev)     # http://localhost:5180 — proxies /api
```

No sign-in locally: the API binds to loopback, uses your AWS profile and treats you as the admin. Set
`GATEWAY_ADMIN_URL` and `GATEWAY_ADMIN_MTLS_SECRET` to exercise the spend-limit pages against a real
gateway.

```bash
npm test            # api contract + accuracy, then web; a few seconds, fully offline
npm run typecheck   # api + web, production and test configs
(cd cdk && npm test)  # stack synth tests, including the cdk-nag AWS Solutions checks
```

Three layers. **Contract** dispatches every route in-process against recorded AWS, PromQL and
admin-API fixtures, checks response key sets against `shapes.json` as an additive-only contract, and
pins the error paths. **Accuracy** replays a seeded synthetic audit log through an in-memory Insights
evaluator, so each route must equal a plain reduction of the same events — this is where the
definitions live (what counts as a request, an error, p50/p95/p99, "never signed in", "outdated
client", how delta-temporality telemetry is summed). **Web** renders components and pages against the
same fixtures.

Fixtures are recorded, never hand-edited: `cd api && npm run fixtures:record`. The recorder replaces anything that
identifies the account, and keeps only the gateway's own resources from reads that cover the whole account (load
balancers, alarms, guardrails, Bedrock spend), so other projects in a shared account stay out of the fixtures. A GitHub Actions
workflow is provided as an example in `.github/workflows-example/console-tests.yml`.

## Known limitations

- **Per-person USD from telemetry is the client's own list-price estimate.** Invoice-exact
  attribution needs the gateway's per-developer assume-role session naming plus CUR 2.0.
- **The gateway meter falls back to a default tier** for models without `pricing.overrides`, so caps
  for those models are inaccurate. The Admin Center warns and names them.
- **Suspension is not instant** for an already-issued gateway session token.
- **Bedrock metrics** are account-wide per model, not gateway-only.
- **`count_tokens` calls** are excluded from request and error counts and reported separately.
- **One admin by design.** Several administrators means changing the admin-seat custom resource.
- **Claude Desktop's Code tab doesn't receive a policy's Claude Code settings.** Desktop applies them
  there only when the file writes every policy under `code:`, which the Admin Center reads but never
  writes. Cowork does receive them, through `serve_to_desktop`.
- **What each gateway version supports** — which settings need a newer gateway, what the Admin Center
  predicts per version, and what it deliberately doesn't manage: [Gateway versions](docs/gateway-versions.md).

## Related samples

- [Claude apps gateway documentation](https://code.claude.com/docs/en/claude-apps-gateway), Anthropic: the gateway this Admin Center manages.
- [aws-samples/anthropic-on-aws `claude-apps-gateway`](https://github.com/aws-samples/anthropic-on-aws/tree/main/claude-apps-gateway): the gateway deployment
  sample that [`../claude-apps-gateway`](../claude-apps-gateway) is based on; its `UPSTREAM.md` names the commit and the changes.
- [aws-samples/sample-claude-apps-gateway-on-aws](https://github.com/aws-samples/sample-claude-apps-gateway-on-aws): another AWS sample for the gateway, with its own admin console.
- [`../claude-apps-gateway`](../claude-apps-gateway) — the gateway itself. Deploy it first.
- [`claude-apps-gateway-bootstrap`](https://github.com/aws-samples/anthropic-on-aws/tree/main/claude-apps-gateway-bootstrap) in aws-samples/anthropic-on-aws — *delivery* of per-user
  Claude Desktop configuration from an S3 document, replacing the gateway's `/user/bootstrap`. This
  Admin Center is the *administration* surface over the gateway's own `managed.policies`: it edits,
  versions and publishes them and never serves configuration to a client. The two compose.
- [`../claude-apps-gateway-addons`](../claude-apps-gateway-addons) — opt-in add-ons (web search
  through AgentCore, a Bedrock guardrail) that reach users as policy entries the Admin Center manages.

## Disclaimer

The sample code; software libraries; command line tools; proofs of concept; templates; or other related technology (including any of the foregoing that are provided by our personnel) is provided to you as AWS Content under the AWS Customer Agreement, or the relevant written agreement between you and AWS (whichever applies). You should not use this AWS Content in your production accounts, or on production or other critical data. You are responsible for testing, securing, and optimizing the AWS Content, such as sample code, as appropriate for production grade use based on your specific quality control practices and standards. Deploying AWS Content may incur AWS charges for creating or using AWS chargeable resources, such as running Amazon EC2 instances or using Amazon S3 storage.

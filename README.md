# Governance for Claude apps gateway on AWS

These are sample code, not for production use as is. Each deploys working stacks for the features its README
describes, to show one way to build them on AWS. Test, secure and adapt them to your own requirements before you use
them with production accounts or data. See the [Disclaimer](#disclaimer).

This is sample code, for non-production usage. You should work with your security and legal teams to meet your
organizational security, regulatory and compliance requirements before deployment.
This repository is a sample for demonstration, not a supported project. We plan to archive it on 2027-12-14.

The [Claude apps gateway](https://code.claude.com/docs/en/claude-apps-gateway) is Anthropic's self-hosted gateway, built into the
`claude` binary: developers sign in with your identity provider, and the gateway sends Claude Code and Claude
Desktop requests to Amazon Bedrock with one IAM role. This repository deploys it on AWS and adds an Admin
Center and optional add-ons.

| Folder | What it is | Source |
|---|---|---|
| `claude-apps-gateway/` | Deploys the Claude apps gateway on Amazon ECS (Fargate), behind an Application Load Balancer, with Amazon RDS for PostgreSQL and Amazon Bedrock | Based on the gateway sample in [aws-samples/anthropic-on-aws](https://github.com/aws-samples/anthropic-on-aws/tree/f52fd93594a6fc9de33e5f696eefacfb63c1c552/claude-apps-gateway) at commit `f52fd93`, updated. [`claude-apps-gateway/UPSTREAM.md`](claude-apps-gateway/UPSTREAM.md) lists every file changed, added or removed. |
| `claude-apps-gateway-console/` | Admin Center for the Claude apps gateway: people, policies, spend, logs and deployment | New in this repository |
| `claude-apps-gateway-addons/` | Optional add-ons: web search (Amazon Bedrock AgentCore Web Search) and an Amazon Bedrock guardrail | New in this repository |

**Third-party software.** This code installs and runs Anthropic's Claude apps gateway (the `claude` package), the use of
which is subject to terms published at https://code.claude.com/docs/en/legal-and-compliance. Model use is billed by Amazon Bedrock,
with pricing described at https://aws.amazon.com/bedrock/pricing/. You should be familiar with the pricing and confirm
that your use case complies with the terms before proceeding.


## Architecture
Both diagrams show the gateway, the Admin Center and the add-ons as the stacks deploy them. They differ in how people
reach the gateway; [Network](#network-choose-how-the-gateway-is-reached) explains the choice. The editable source is
[`images/architecture.drawio`](images/architecture.drawio).

**`CONNECTIVITY=public`**: an internet-facing load balancer behind AWS WAF. Claude Desktop works without a VPN; Claude
Code's `/login` refuses a gateway on public addresses.

![Public gateway architecture. Claude Desktop and browsers reach AWS WAF and an internet-facing Application Load Balancer, which forwards to gateway tasks on Amazon ECS (Fargate) in public subnets. The tasks reach Amazon Bedrock, Secrets Manager, ECR and CloudWatch through VPC endpoints and store state in Amazon RDS for PostgreSQL in isolated private subnets. Admins open the Admin Center through CloudFront; its /api calls go to an HTTP API with a Cognito JWT authorizer and Lambda functions, which call the gateway's admin API on port 8443 over mutual TLS from a fixed NAT address. Optional CodeBuild, ECR and a deploy function build and roll out config changes; the add-ons are an AgentCore Gateway for web search and a Bedrock guardrail.](images/architecture-public.png)

**`CONNECTIVITY=internal`**: an internal load balancer on private addresses, reached over your Site-to-Site VPN or
Direct Connect. Claude Code and Claude Desktop both work.

![Internal gateway architecture. Claude Code, Claude Desktop and browsers on the corporate network reach an internal Application Load Balancer over Site-to-Site VPN or Direct Connect. Gateway tasks on Amazon ECS (Fargate) run in private subnets with no public IP and leave through a NAT gateway only for Cognito and AWS APIs; Amazon Bedrock, Secrets Manager, ECR and CloudWatch are reached through VPC endpoints, and state is in Amazon RDS for PostgreSQL. The Admin Center website and Cognito sign-in stay public; the Admin Center API Lambda runs inside the VPC and calls the gateway's admin API on port 8443 over mutual TLS.](images/architecture-internal.png)

## The Admin Center
Screenshots from a test deployment during a load test: 1,000 synthetic people (`example.com` addresses) using Claude
Haiku 4.5 on Amazon Bedrock. The load-test clients export no Claude Code telemetry, so telemetry figures such as tokens
on Health read zero; tokens and cost per request come from Bedrock's model invocation log, on each person's page.

| | |
|---|---|
| ![Overview page: running config matches saved, gateway healthy, 1,000 active users, 141,932 model requests, and the live request path from clients through the load balancer and gateway to Bedrock.](images/screenshots/overview.png)<br>**Overview**: whether the running config matches the saved one, gateway health, active people and requests, and the live request path from clients to Bedrock | ![Health page: requests and errors per 5 minutes over 6 hours, p95 latency and error rate against targets, dependency probes, and responses by HTTP status.](images/screenshots/health.png)<br>**Health**: requests and errors over time, latency and error rate against targets, dependency probes and responses by status |
| ![People page: everyone in the Cognito user pool with status, groups, spend this month from the gateway meter, requests and last seen, with segment filters.](images/screenshots/people.png)<br>**People**: everyone in the user pool with status, groups, spend this month and requests, with segments and bulk actions | ![One person's page: requests, errors and sign-ins, their Cognito status, groups and resolved policy, and each request with model, status, duration, tokens and estimated cost.](images/screenshots/person.png)<br>**A person**: their requests with tokens and estimated cost each, their sign-ins and the policy that applies to them |
| ![Spend limits page: spend this month across 1,011 people from the gateway's spend meter, people at 75% of a cap, caps, the default cap for new people, spend against caps per person and recent cap changes.](images/screenshots/spend-limits.png)<br>**Spend limits**: spend against caps from the gateway's meter, caps per person or group, and every change to a cap | ![Models page: four models offered, the default model, requests in range, and a catalog with each model's Bedrock profile, readiness, price per million tokens and requests.](images/screenshots/models.png)<br>**Models**: the catalog with Bedrock readiness checks, prices, routing and who gets which model |

## Versions

| Component | Version | Where it is set |
|---|---|---|
| Claude apps gateway (the `claude` binary, Anthropic's) | `2.1.319` | `CLAUDE_VERSION` in `claude-apps-gateway/cdk/scripts/setup.sh`, and `GATEWAY_VERSION` in `claude-apps-gateway-console/.env.example`. The image build downloads this version from Anthropic and checks it against Anthropic's GPG-signed release manifest. |
| Gateway deployment sample | [aws-samples/anthropic-on-aws `claude-apps-gateway`](https://github.com/aws-samples/anthropic-on-aws/tree/f52fd93594a6fc9de33e5f696eefacfb63c1c552/claude-apps-gateway), commit `f52fd93` (2026-11-17), which pins gateway `2.1.299` | The base of `claude-apps-gateway/`; [`claude-apps-gateway/UPSTREAM.md`](claude-apps-gateway/UPSTREAM.md) has the changes and the upstream commits made after it |

The Admin Center checks every draft config by booting the pinned gateway version on it before the draft can be
published. [`claude-apps-gateway-console/docs/gateway-versions.md`](claude-apps-gateway-console/docs/gateway-versions.md)
records what the Admin Center supports on that version and how to move to a newer one.

## References

- [Claude apps gateway documentation](https://code.claude.com/docs/en/claude-apps-gateway), Anthropic: what the gateway does, a quickstart, and
  limitations. Also its [configuration reference](https://code.claude.com/docs/en/claude-apps-gateway-config) and
  [deployment guide](https://code.claude.com/docs/en/claude-apps-gateway-deploy).
- [aws-samples/anthropic-on-aws `claude-apps-gateway`](https://github.com/aws-samples/anthropic-on-aws/tree/main/claude-apps-gateway): the gateway deployment sample this
  repository's `claude-apps-gateway/` is based on.
- [aws-samples/sample-claude-apps-gateway-on-aws](https://github.com/aws-samples/sample-claude-apps-gateway-on-aws): another AWS sample that deploys the
  Claude apps gateway, with its own admin console. Its [`LICENSE`](https://github.com/aws-samples/sample-claude-apps-gateway-on-aws/blob/main/LICENSE) is MIT No
  Attribution (MIT-0), the aws-samples default.

## What is included, and what you create yourself

Included: source code, CDK apps, deploy scripts, documentation, tests with their recorded
fixtures, and the `package-lock.json` files that pin every dependency.

Not included, because each machine or account creates its own:

| Not included | How you get it |
|---|---|
| Dependencies (`node_modules/`) | `npm ci` in each project folder installs the exact versions in its `package-lock.json`. The Admin Center and add-on deploy scripts run it for you. |
| The Claude Code linux-x64 binary that the gateway image needs | Download the pinned version (step 1 below) |
| Build output (`cdk.out/`, `web/dist/`) | Created when you synth or deploy |
| Your settings (`.env`) | Copy `.env.example` to `.env` in each project and fill it in |
| Keys and certificates | The gateway's `deploy.sh` creates them in AWS Secrets Manager on the first deploy |

## Prerequisites

### On your machine

- Node.js 20.19 or later, with npm. The Admin Center requires 20.19; the gateway works with 18 or
  later, so 20.19 covers all three.
- AWS CLI v2, with credentials that can create the stacks.
- `openssl`, `python3`, `curl` and `git`. The gateway's `deploy.sh` uses `openssl` and `python3`
  to create its certificates and keys.
- Docker is not needed: the gateway image is built in AWS CodeBuild.

### In your AWS account

- Amazon Bedrock model access for each Claude model you list. This is a one-time, account-level
  subscription, not an IAM permission (`claude-apps-gateway/README.md`, Prerequisites 3).
- Permission to create ECS, Elastic Load Balancing, RDS, IAM, ECR, Route 53, ACM, S3 and
  CodeBuild resources (`claude-apps-gateway/cdk/README.md`, prerequisite 3).
- A VPC for the gateway, usually an existing one your network already reaches (`VPC_ID`), with
  subnets in two Availability Zones. `CREATE_VPC=true` creates a new one instead
  (`claude-apps-gateway/README.md`, "How the gateway is reached").
- A Route 53 hosted zone in the account that is the parent of the gateway's hostname
  (`claude-apps-gateway/cdk/README.md`, prerequisite 1).
- An ACM certificate imported for the gateway's hostname
  (`claude-apps-gateway/cdk/README.md`, "TLS: bring an ACM cert").
- CDK bootstrapped in the account and Region: `npx cdk bootstrap aws://<account>/<region>`.
- For the Admin Center's Cost page only: Cost Explorer enabled, a one-time opt-in in the Billing
  console.

### Identity

- An OIDC identity provider with an app registered for the gateway. Its redirect URI is
  `https://<gateway-hostname>/oauth/callback` (`claude-apps-gateway/README.md`, Prerequisites 2).
- The Admin Center needs that provider to be an Amazon Cognito user pool with a domain. To create one,
  follow `claude-apps-gateway/docs/cognito.md`.

### Network: choose how the gateway is reached

Set `CONNECTIVITY` in `claude-apps-gateway/cdk/.env`. There is no default
(`claude-apps-gateway/README.md`, "How the gateway is reached"):

| | `CONNECTIVITY=public` | `CONNECTIVITY=internal` |
|---|---|---|
| Load balancer | Internet-facing | Internal (private IPs) |
| Claude Code `/login` | Refused: it accepts only a gateway on private addresses | Works |
| Claude Desktop | Works from anywhere | Works over your private network path |
| You also need | Nothing | A private path to the VPC: Site-to-Site VPN or Direct Connect, usually through a Transit Gateway |

`INGRESS_CIDR` lists where traffic arrives from: your client or office ranges, as they reach the
VPC over Site-to-Site VPN or Direct Connect.

The [Architecture](#architecture) diagrams show both options.

## Install

```bash
git clone https://github.com/aws-samples/sample-governance-for-claude-apps-gateway-on-aws.git
cd sample-governance-for-claude-apps-gateway-on-aws
```

Keep the three folders side by side. The Admin Center reads the gateway's stamped `gateway.yaml` from
`../claude-apps-gateway/cdk/`.

### 1. Gateway

Follow `claude-apps-gateway/cdk/README.md`, "How to deploy". In short:

```bash
cd claude-apps-gateway/cdk
cp .env.example .env    # fill in your values, CONNECTIVITY and VPC_ID included; .env.example documents each one
npm ci

# The Claude Code linux-x64 binary, at the version this release pins (prerequisite 5)
VERSION=$(sed -n 's/^CLAUDE_VERSION="${CLAUDE_VERSION:-\(.*\)}"$/\1/p' scripts/setup.sh)
mkdir -p linux-x64
curl -fL -o linux-x64/claude \
  "https://downloads.claude.ai/claude-code-releases/${VERSION}/linux-x64/claude"
chmod +x linux-x64/claude

./scripts/deploy.sh
```

Then run "Quick verification after deployment" in `claude-apps-gateway/README.md`.

### 2. Admin Center

Follow `claude-apps-gateway-console/README.md`, "Prerequisites" and "Install". It needs the gateway
running in the same account and Region, and a versioned S3 bucket for config history (Install,
step 2). Then:

```bash
cd claude-apps-gateway-console
cp .env.example .env    # fill in your values (Install, step 3)
./scripts/preflight.sh && ./scripts/deploy.sh
```

`preflight.sh` only reads; it reports anything missing before the deploy creates resources. With
`CONNECTIVITY=internal`, `deploy.sh` runs the Admin Center's API in the gateway's private subnets on its own.

With `CONNECTIVITY=public`, the gateway admits its admin API (port 8443) from no one until you name the Admin
Center's address, so it takes one more gateway deploy:

1. Deploy the Admin Center with `CONSOLE_FIXED_EGRESS=true` in its `.env`. It outputs `AdminEgressIp`.
2. In `claude-apps-gateway/cdk/.env`, set `ADMIN_INGRESS_CIDRS` and `ADMIN_API_ALLOW_CIDRS` to that address as a
   `/32`. If you narrowed `INGRESS_CIDR`, also set `ALLOW_CIDR` to your client ranges plus that `/32`.
3. Run `claude-apps-gateway/cdk/scripts/deploy.sh` again, then the Admin Center's `./scripts/deploy.sh` again, so it
   records the image the gateway now runs.

Then follow "First sign-in" in the same README.

### 3. Add-ons (optional)

Follow `claude-apps-gateway-addons/README.md`. Each add-on is its own stack. For web search:

```bash
cd claude-apps-gateway-addons
cp .env.example .env    # set COGNITO_USER_POOL_ID
scripts/deploy.sh websearch diff
scripts/deploy.sh websearch deploy
```

Web search is available in us-east-1, eu-west-1 and ap-northeast-1. The guardrail add-on has its
own steps in the same README ("guardrail", then "Deploy").

## Run the tests

The tests need no AWS account or credentials.

```bash
(cd claude-apps-gateway/cdk && npm ci && npm test)
for t in claude-apps-gateway/test/*.test.sh; do bash "$t"; done
(cd claude-apps-gateway-console/api && npm ci && npm test)
(cd claude-apps-gateway-console/web && npm ci && npm test)
(cd claude-apps-gateway-console/cdk && npm ci && npm test)
(cd claude-apps-gateway-addons/cdk && npm ci && npm test)
```

## Accepted security findings

Each CDK app runs the cdk-nag AwsSolutions checks in its tests (`cdk/test/nag.test.ts`), which fail on any finding
without a written reason. The reasons are in each folder's `cdk/lib/nag.ts`, and the shipped stacks have no open
finding. The gateway stack accepts these:

| Rule | Where | Why it is accepted |
|---|---|---|
| IAM5 | Task role | `cloudwatch:PutMetricData` on `*` (its only resource type is optional), limited to the gateway's namespace by a condition; Bedrock calls on the Anthropic model family in the three US Regions and on `us.anthropic.*` inference profiles, so new models work without a policy change |
| IAM5 | Task execution role | `ecr:GetAuthorizationToken` on `*`, which has no resource type; image pulls are limited to the gateway's repository |
| ECS2 | Task definition | The plain environment variables hold no secret; every secret comes from Secrets Manager |
| ECS4 | Cluster | Container Insights is off by default; the service still reports CPU and memory, and the load balancer replaces unhealthy tasks. `CONTAINER_INSIGHTS=true` turns it on |
| RDS3 | Database | Single-AZ by default: an Availability Zone outage stops sign-ins until the instance is replaced or restored. Backups, deletion protection and a final snapshot are on; `DB_MULTI_AZ=true` adds a standby |
| RDS11 | Database | Default port 5432; the database is private and admits only the gateway tasks' security group |
| SMG4 | Database password, JWT secret, OIDC client secret | No scheduled rotation: each is rotated with a planned redeploy (the OIDC secret at the identity provider) |
| S1 | Load balancer access log bucket | The log bucket itself: private, encrypted, TLS-only, objects expire after 90 days |
| EC23 | Load balancer security group | `0.0.0.0/0` on 443 only when you choose `CONNECTIVITY=public` with an open `INGRESS_CIDR`, behind the WAF |

The gateway task's telemetry sidecar (the AWS Distro for OpenTelemetry collector) has known findings in Go modules it
compiles in, which need a new collector release. Its receiver listens only on `127.0.0.1` inside the task, and the
sidecar is non-essential: if it stops, the gateway keeps serving.

The images are pinned by digest, so their contents change only when you refresh a pin, though new advisories can still
appear against them. Trivy on 2026-12-03 (linux/amd64):

- **Gateway runtime base** (distroless `cc-debian13`): 0 critical, 2 high, both in `libssl3t64` (CVE-2026-107494,
  CVE-2026-124709), with no Debian fix yet. The image holds only the `claude` binary, the stamped config and the RDS
  CA bundle.
- **`tls-init`** (Alpine 3.24): 0 critical, 7 high in OpenSSL and BusyBox. Alpine has fixed packages, but no rebuilt
  `alpine:3.24` image is published yet. ECS passes it the load balancer-to-gateway certificate and key from Secrets
  Manager; it writes them to the task's volume and exits before the gateway starts. It runs no network service.
- **Admin Center build images** (the configuration check's database and the gpg helper) run `apk upgrade` when they are
  built, so they take Alpine's fixed packages.

Re-pin the base images when fixed builds are published, then rebuild the gateway image (`REBUILD=1`).

## Remove everything

Remove in the reverse order of install:

1. Add-ons: `claude-apps-gateway-addons/README.md`, "Removing the add-ons".
2. Admin Center: `claude-apps-gateway-console/docs/teardown.md`.
3. Gateway: `claude-apps-gateway/docs/teardown.md`.

Some resources live outside the stacks, such as the gateway's secrets, the Cognito user pool and
the Admin Center's config bucket. The teardown documents list each one and how to delete it.

## License

This repository is licensed under MIT No Attribution (MIT-0), the aws-samples default; see [LICENSE](LICENSE).
The Claude apps gateway software, the `claude` binary, is Anthropic's: the image build downloads it from
Anthropic, and it isn't part of this repository or covered by this licence.

## Disclaimer

The sample code; software libraries; command line tools; proofs of concept; templates; or other related technology (including any of the foregoing that are provided by our personnel) is provided to you as AWS Content under the AWS Customer Agreement, or the relevant written agreement between you and AWS (whichever applies). You should not use this AWS Content in your production accounts, or on production or other critical data. You are responsible for testing, securing, and optimizing the AWS Content, such as sample code, as appropriate for production grade use based on your specific quality control practices and standards. Deploying AWS Content may incur AWS charges for creating or using AWS chargeable resources, such as running Amazon EC2 instances or using Amazon S3 storage.

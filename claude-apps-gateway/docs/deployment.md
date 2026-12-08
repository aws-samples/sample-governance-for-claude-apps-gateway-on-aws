# Deployment guide

The canonical install walkthrough for this example: prerequisites, then one of two
deployment tracks, then verification. Both tracks provision the **same** ECS Fargate
deployment (internal ALB, RDS PostgreSQL, ECR, Secrets Manager, IAM task role);
pick by what you want:

| Track | Tool | Best when | Teardown |
|---|---|---|---|
| **A — `setup.sh`** | idempotent `aws`-CLI script | You want to read/adapt every AWS call, no IaC abstraction | By hand ([`teardown.md`](teardown.md)) |
| **B — CDK** | TypeScript → CloudFormation | You want managed lifecycle, drift detection | One stack deletion ([`teardown.md`](teardown.md#track-b--cdk)) |

EKS is a documented alternative, not automated — see [`eks-notes.md`](eks-notes.md).

> [!TIP]
> Read [`gotchas.md`](gotchas.md) before you deploy. Most gateway failures are in
> the environment around it (DNS, VPN, Bedrock model access), not the gateway.

## Prerequisites (both tracks)

These are **out of band** — the example does not create them, and missing any one is
a common failure:

1. **Bedrock access to each Claude model** in `gateway.yaml`'s `availableModels`.
   Commercial AWS Regions no longer have a *Model access* page: Bedrock
   subscribes the account to a model the first time anyone invokes it
   ([Request access to models](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html)).
   That first call needs an identity with `aws-marketplace:Subscribe`,
   `aws-marketplace:Unsubscribe` and `aws-marketplace:ViewSubscriptions`, which the
   gateway's task role deliberately doesn't have
   ([gotcha 8](gotchas.md#8-bedrock-model-access-is-a-separate-non-iam-prerequisite)).
   Anthropic models earlier than Claude Opus 4.7 (in this catalog, Claude Haiku 4.5) also
   need Anthropic's one-time use case form: Bedrock console → **Model catalog** → the
   model, or `aws bedrock put-use-case-for-model-access`. So, as an account admin, invoke
   each model once before the gateway does. The gateway uses **US geo** cross-region
   inference profiles (`us.anthropic.*`), so run the check in a US Region. Missing access
   yields `AccessDeniedException` on invoke even when IAM is correct, and a new
   subscription can take up to 15 minutes. A 5-token invoke per model (success = access
   is enabled):

   ```bash
   aws bedrock-runtime converse --region us-east-1 --model-id us.anthropic.claude-opus-5 \
     --messages '[{"role":"user","content":[{"text":"ping"}]}]' \
     --inference-config '{"maxTokens":5}' >/dev/null && echo model access OK
   ```

   Not every model has a short-alias inference profile. `claude-opus-5-5`,
   `claude-opus-5` and `claude-fable-5` do, but **Haiku 4.5 exists only as the dated
   profile** `us.anthropic.claude-haiku-4-5-20251001-v1:0`. Run
   `aws bedrock list-inference-profiles --region us-east-1` for the exact IDs. In
   `gateway.yaml`'s `models:` block the friendly name (`claude-haiku-4-5`) maps to the
   dated profile.
2. **An ACM cert** for your gateway hostname, passed as `CERT_ARN` / `-c certArn`.
   On first `/login` the CLI pins the cert's SHA-256 fingerprint and prompts the
   developer to confirm it — intended behavior (the CLI pinning the authentic
   gateway). **Want no first-login prompt?** Request a **public** ACM cert for the
   hostname, DNS-validate it, and pass its ARN as `CERT_ARN`: ACM public certs
   validate by DNS, not endpoint reachability, so the cert is browser-trusted with
   no prompt while the ALB stays internal.
3. **A Route 53 hosted zone** (`ZONE_ID`/`ZONE_NAME` / `-c zoneId -c zoneName`)
   for the gateway A-record. The real requirement is that the hostname resolves
   to a **private** IP on developer laptops — the CLI rejects public gateway
   addresses. Two topologies satisfy it:
   - **Public zone, private answer** (simplest, verified live): put the A-record
     in the public delegated zone; it answers the internal ALB's private IPs, so
     laptops need no special DNS — only a network route into the VPC. On Track B
     (CDK), pass `-c zoneId` explicitly for this topology: the automatic zone
     lookup filters for a *private* zone (`fromLookup(..., { privateZone: true })`)
     and won't find a public one.
   - **Private hosted zone**: keeps the record out of the public DNS tree, but
     note the example does **not** associate the zone with the VPC it creates
     (associate it yourself for in-VPC resolution), and off-VPC laptops then need
     a Route 53 Resolver inbound endpoint or corp-DNS forwarding — see
     [`connectivity.md`](connectivity.md).

   Either way the zone is **required** and must live in the deploying account:
   both tracks write the A-record unconditionally and neither has an
   external-DNS opt-out. If DNS is in another account or isn't Route 53, you
   still need an in-account zone to deploy, and you publish the name developers
   resolve in your own DNS after the deploy.
4. **Connectivity + private DNS from developer laptops to the internal ALB** — a
   VPN / Direct Connect / Transit Gateway path. This is the #1 "internal ALB doesn't
   work from my laptop" failure — see [`connectivity.md`](connectivity.md).
5. **An OIDC client** registered in your IdP with redirect URI
   `<public_url>/oauth/callback`. Note the issuer URL, client ID, and client secret.
   The Admin Center works only with an Amazon Cognito user pool that has a domain;
   to create one with the settings this example is tested with, see
   [Create the Amazon Cognito user pool](cognito.md).
6. **Tooling**: `aws` CLI with credentials, a container tool (`setup.sh`
   auto-detects `docker`/`podman`/`finch`; override with `CONTAINER_TOOL=…`),
   `jq`, `openssl`, `gpg`, `curl`. Track A runs on stock macOS bash 3.2 — it
   deliberately avoids bash-4-isms (see [`gotchas.md`](gotchas.md) §13 before
   extending it). Track B additionally needs Node.js 18+. No global CDK
   install: `npm ci` in `cdk/` installs the pinned CDK CLI (2.1148.0), which the
   commands run as `npx cdk`.

`public_url` is chosen **up front** — it's `https://claude-gateway.<your-zone>`,
known before anything is created — so neither track has a "deploy to learn the URL"
round trip.

## Track A — `setup.sh`

> Track A deploys the gateway with an internal load balancer only, and serves no
> mutual-TLS admin listener on 8443, so the [Admin Center](../../claude-apps-gateway-console/README.md) needs
> Track B. The admin API keys are created here too; the load balancer answers 403 on admin paths on 443.

One command deploys end to end (the image is built and pushed before the service is
created, within the same run):

```bash
PUBLIC_URL=https://claude-gateway.example.com \
AWS_REGION=us-east-1 \
OIDC_ISSUER=https://example.okta.com \
OIDC_CLIENT_ID=0oa1example2 \
OIDC_CLIENT_SECRET=your-oidc-client-secret \
ALLOWED_EMAIL_DOMAINS=example.com \
CERT_ARN=arn:aws:acm:us-east-1:123456789012:certificate/abc-123 \
ZONE_ID=Z0123456789ABCDEFGHIJ \
ZONE_NAME=example.com \
INGRESS_CIDR=10.100.0.0/16 \
cdk/scripts/setup.sh
```

> `INGRESS_CIDR` is the VPN/corp **client** CIDR developers
> connect from — **not** the VPC CIDR — *unless* that path is **AWS Client VPN**,
> which source-NATs client traffic to the association subnet's IP: then use the
> VPC CIDR (`10.20.0.0/16` for the VPC this script creates). See the Client VPN
> gotchas in [`connectivity.md`](connectivity.md).
>
> `OIDC_CLIENT_SECRET` is seeded straight into Secrets Manager (never baked into
> the image or logged). Prefer not to have it in your shell env? Omit it —
> preflight then fails fast with the `create-secret`/`put-secret-value` command
> to run out of band, after which a plain re-run works.

What it does, in order: stamps `gateway.yaml` from the template (refusing to
continue if any placeholder is unresolved), downloads the pinned `claude` binary and
verifies its SHA-256 against the GPG-signed release manifest, builds and pushes the
distroless image, then provisions VPC + endpoints, RDS, Secrets Manager, the
internal IPv4 ALB (idle timeout 3600s, `/healthz` health check), the gateway ECS
service, DNS, and IAM.

It is **idempotent** — re-run it any time to roll a new image or reconcile drift.
It finishes by printing the ALB hostname, the OAuth redirect URI to register, and
the cert SHA-256 fingerprint to publish to developers.

Optional flags: `VPC_ID=vpc-...` (reuse an existing VPC). The full list with
defaults is at the top of [`setup.sh`](../cdk/scripts/setup.sh).

> Reusing a VPC with `VPC_ID` has constraints — fixed subnet CIDRs, and endpoint
> security groups you must authorize yourself. See
> [Reusing an existing VPC](#reusing-an-existing-vpc).

## Track B — CDK (two-pass)

The stack is parameterized by **CDK context** (`-c key=value`); the full table is in
[`../cdk/README.md`](../cdk/README.md#cdk-context-variables). Two passes because the
ECS service needs the image to exist first.

**Before pass 2 — the secrets the stack reads by name.** The
stack references five Secrets Manager secrets it doesn't create, and pass 2 won't
synthesize without `cdk/mtls/admin-ca.pem`. A missing secret fails only when ECS starts
the task, and the circuit breaker then rolls pass 2 back. `deploy.sh` creates whichever
are missing (its Step 0). By hand, use the recipes in `cdk/README.md` and the README:

| Secret | Recipe |
|---|---|
| `<gatewayName>-backend-tls` | [TLS inside the VPC](../cdk/README.md#tls-inside-the-vpc-alb--gateway-gateway--rds) |
| `<gatewayName>-admin-mtls-ca`, `-admin-mtls-client`, and the file `cdk/mtls/admin-ca.pem` | [Admin API over mutual TLS](../cdk/README.md#admin-api-over-mutual-tls-admin-center--gateway) |
| `<gatewayName>-admin-write-key`, `-admin-read-key` | [Spend caps, step 1](../README.md#5-spend-caps-per-user-budget-enforcement) |

**Pass 1 — create the ECR repo** (first deploy only):

```bash
cd cdk
npm ci
npx cdk bootstrap -c imageReady=false    # first time in the account/region only
npx cdk deploy -c imageReady=false
```

> [!CAUTION]
> Run pass 1 **only on a first deploy**. Its template holds one resource, so
> deploying it over a stack that already reached pass 2 tells CloudFormation to
> delete everything else — the RDS instance and its data included. To update an
> existing deployment, build the image and run **pass 2 only**. (`deploy.sh` skips
> pass 1 automatically when the stack exists.)

That skip is the only stack-status decision `deploy.sh` makes — it deliberately does
not pre-check the rest of CloudFormation's status list, because `cdk deploy` recovers
most of them and bailing early would turn a self-healing case into a hard failure.
Read off CDK 2.1133.0, the version pinned when this was checked (`cdk/package.json` now pins 2.1148.0):

- Any `*_IN_PROGRESS` — CDK **waits** for the operation to settle, then deploys.
- `ROLLBACK_COMPLETE` / `ROLLBACK_FAILED` — a failed *first* create, so CDK deletes
  the stack and recreates it. `ROLLBACK_COMPLETE` is on `deploy.sh`'s pass-1
  allowlist; `ROLLBACK_FAILED` is not, because its rollback failed and resources may
  be orphaned, so it stops at the `EcrRepositoryUri` check instead.
- `CREATE_FAILED` / `UPDATE_FAILED` / `UPDATE_ROLLBACK_FAILED` — CDK calls these
  "fail-paused" and **asks** to roll back first. `--require-approval never` does not
  waive that prompt (it only covers security-group/IAM approval); only `--force`
  does. So an interactive run stops for a y/n and a non-TTY run fails with
  `TtyNotAttached` — both *after* the image build. Run `npx cdk rollback` if you land
  there.

**Between passes — build and push the image** to the ECR URI from the pass-1
output. The stamped config and verified binary must sit next to the `Dockerfile` in
`cdk/`:

```bash
# Stamp gateway.yaml from the template (fails if any placeholder is unresolved)
PUBLIC_URL=https://claude-gateway.example.com AWS_REGION=us-east-1 \
OIDC_ISSUER=https://example.okta.com OIDC_CLIENT_ID=0oa1example2 \
ALLOWED_EMAIL_DOMAINS=example.com ALLOW_CIDR=10.100.0.0/16 \
./scripts/stamp-config.sh

# Download the pinned linux-x64 binary and verify it (versions must match the
# claudeVersion pin in bin/app.ts). setup.sh's phase 2 shows the full
# GPG-signed-manifest verification; the abbreviated form:
CLAUDE_VERSION=2.1.319
curl -fL -o claude "https://downloads.claude.ai/claude-code-releases/${CLAUDE_VERSION}/linux-x64/claude"
curl -fsSL "https://downloads.claude.ai/claude-code-releases/${CLAUDE_VERSION}/manifest.json" \
  | jq -r '.platforms["linux-x64"].checksum' | xargs -I{} sh -c 'echo "{}  claude" | shasum -a 256 -c'

# Build (amd64, plain image — some runtimes reject buildx OCI indexes) and push.
# Building with podman/finch instead? Omit --provenance=false (buildx-only flag).
ECR_URI=<EcrRepositoryUri from pass-1 outputs>
aws ecr get-login-password | docker login --username AWS --password-stdin "${ECR_URI%%/*}"
docker build --platform=linux/amd64 --provenance=false -t "${ECR_URI}:${CLAUDE_VERSION}" .
docker push "${ECR_URI}:${CLAUDE_VERSION}"
```

**Pass 2 — deploy the full stack:**

```bash
npx cdk deploy -c connectivity=internal -c createVpc=true \
  -c publicUrl=https://claude-gateway.example.com \
  -c zoneName=example.com -c zoneId=Z0123456789ABCDEFGHIJ \
  -c certArn=arn:aws:acm:us-east-1:123456789012:certificate/abc-123 \
  -c ingressCidr=10.100.0.0/16
```
> `connectivity` is required, with no default: `internal` is the private load balancer this
> walkthrough describes; `public` is internet-facing. So is the VPC choice: `-c createVpc=true` (a new VPC, as here)
> or `-c vpcId=vpc-...` (an existing one). See [How the gateway is reached](../README.md#how-the-gateway-is-reached).

> Reusing a VPC: `-c vpcId=vpc-...` and, if it already has the service endpoints,
> `-c createVpcEndpoints=false`. Read
> [Reusing an existing VPC](#reusing-an-existing-vpc) first — the endpoint SGs need
> authorizing by hand, and the ordering is fiddly.

The stack creates `claude-gateway-oidc-client-secret` with a CDK-**generated**
placeholder (a real secret can't ride in CDK context — it would land in
`cdk.context.json`). The value is generated, not a fixed string, on purpose:
CloudFormation sets it only at create time and never overwrites it on later
deploys, so the real value you seed below survives future `cdk deploy` runs.
After pass 2, set the real value and bounce the service so tasks pick it up:

```bash
aws secretsmanager put-secret-value --secret-id claude-gateway-oidc-client-secret \
  --secret-string '<your-oidc-client-secret>'
aws ecs update-service --cluster claude-gateway --service claude-gateway --force-new-deployment
```

To roll a new image later: push a new tag, then `npx cdk deploy --parameters ImageTag=<tag> ...`
The tag is the stack's `ImageTag` parameter. `-c imageTag` is only its default
when the stack is created; on an existing stack `cdk deploy` keeps the deployed tag. Without a synth:
`aws cloudformation update-stack --stack-name ClaudeGatewayStack --use-previous-template --capabilities
CAPABILITY_IAM CAPABILITY_NAMED_IAM CAPABILITY_AUTO_EXPAND --parameters ParameterKey=ImageTag,ParameterValue=<tag>
ParameterKey=BootstrapVersion,UsePreviousValue=true`.

> [!IMPORTANT]
> **A config change needs a new image tag.** `gateway.yaml` is baked into the image,
> not mounted (ECS `secrets:` injects env vars only, never files — see
> [`gotchas.md` §13](gotchas.md#13-config-is-baked--the-image-is-per-environment)), so
> editing `gateway.yaml.template` has no effect until you rebuild **and** point the
> service at the new image. The tag above is the bare `CLAUDE_VERSION`, which does not
> change when only the config does — so re-running the build would overwrite
> `:2.1.309` in place, and re-running pass 2 with the same tag leaves the
> task definition unchanged, meaning ECS may not redeploy at all. Either symptom looks
> like a successful deploy that silently kept the old config.
>
> Include the config in the tag so this can't happen (this is what `setup.sh` does by
> default):
>
> ```bash
> CONFIG_HASH=$(shasum -a 256 gateway.yaml | cut -c1-12)
> IMAGE_TAG="${CLAUDE_VERSION}-${CONFIG_HASH}"
> docker build --platform=linux/amd64 --provenance=false -t "${ECR_URI}:${IMAGE_TAG}" .
> docker push "${ECR_URI}:${IMAGE_TAG}"
> # then pass 2 with the matching tag (first deploy: -c imageTag sets the default; later: --parameters):
> npx cdk deploy -c imageTag="${IMAGE_TAG}" ...            # stack creation
> npx cdk deploy --parameters ImageTag="${IMAGE_TAG}" ...   # existing stack
> ```

> [!NOTE]
> `cdk/scripts/deploy.sh` is a separate convenience script that runs both passes
> from `.env`: it maps your values onto the CDK context above and builds the image in
> CodeBuild, so no local Docker is needed. It shares this track's tracked
> `Dockerfile` and `stamp-config.sh` (distroless image, placeholder guard) and builds
> the same `--platform=linux/amd64 --provenance=false` image. Two differences from the
> walkthrough above: it uses whatever `claude` binary you have already staged rather
> than downloading and SHA-verifying one itself. Like `setup.sh`, it tags the image
> `<claude version>-<config hash>` and skips the build when that tag is already in ECR.
> To build the same config again (a refreshed base image pin in the `Dockerfile`, for
> example), run it with `REBUILD=1`: the image gets the next free `<claude version>-r<N>-<config hash>` tag (r2
> first) and is deployed under it, so the running image is never overwritten. `setup.sh` takes `REBUILD=1` too.
> Before pass 1 it creates the secrets the stack reads by name, and
> `cdk/mtls/admin-ca.pem`, when they're absent (Step 0); it never overwrites one.

### If the first full deploy rolls back

When pass 2 fails on a first deploy (for example the ECS circuit breaker stops tasks that
can't start), CloudFormation rolls back the resources it just created. The database has deletion protection, so it
can't delete it, nor its subnet group, its security group, the private subnet and the VPC. The stack then stays in
`UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS` for an hour or more, and those resources are left behind.

Find the cause first: the task's container logs and the service events (`aws ecs describe-services --cluster
<gatewayName> --services <gatewayName>`) are deleted with the rollback, so read them while it runs. Then, for the
empty database a first deploy created:

```bash
DB=<the instance in the stack's events>
aws rds modify-db-instance --db-instance-identifier "$DB" --no-deletion-protection --apply-immediately
aws rds delete-db-instance --db-instance-identifier "$DB" --skip-final-snapshot --delete-automated-backups
```

Once the stack is `UPDATE_ROLLBACK_COMPLETE`, delete what's left in the VPC it tagged `ClaudeGatewayStack` (subnet
group, security group, subnet, then the VPC), and run `cdk/scripts/deploy.sh` again. Never do this to a database
that has served people: it holds their sign-ins and spend.

The rollback also leaves the load balancer's access log bucket, which the stack retains. The next deploy creates a
new one and doesn't use it, so delete it unless its logs help find the cause. If you deployed into this account
before, more than one bucket can match; delete only the failed attempt's (its creation date):

```bash
aws s3api list-buckets --query "Buckets[?starts_with(Name,'claudegatewaystack-albaccesslogs')].[Name,CreationDate]" --output text
aws s3 rb "s3://<bucket>" --force   # not versioned, so this removes every object, then the bucket
```

## Reusing an existing VPC

Both tracks can deploy into a VPC you already have — `VPC_ID=vpc-...` for `setup.sh`,
`-c vpcId=vpc-...` for CDK. On the CDK track it's the usual case: a VPC your network
already reaches, whose routing and connections the stack leaves as they are (`CREATE_VPC=true` creates one
instead). Four things to know.

**CIDR.** `setup.sh` creates subnets at fixed CIDRs (`10.20.0.0/24`, `10.20.1.0/24`,
`10.20.10.0/24`, `10.20.11.0/24`), so the VPC must be `10.20.0.0/16` or a superset
with those four ranges free; anything else fails at `create-subnet`. The CDK track
imports the VPC's existing subnets instead, so any CIDR works.

**Endpoint security groups.** If the VPC already has the Bedrock / Secrets Manager /
ECR / CloudWatch **interface** endpoints, tell the CDK track not to recreate them with
`CREATE_VPC_ENDPOINTS=false` (`deploy.sh`) or `-c createVpcEndpoints=false` (by hand)
— AWS allows one private-DNS endpoint per service per VPC. `setup.sh` has no such
flag and needs none: it describes before creating, so it adopts endpoints already in
the VPC. Neither track then touches those endpoints' security groups, so **you** must
allow 443 from the gateway tasks on each — see **Ordering** below for which source to
use when — or tasks time out fetching secrets, images, and logs. S3 is a *gateway*
endpoint: no SG, no 443 — it just needs an association with the tasks' private route
table.

**Ordering, which differs by track.** `setup.sh` creates its task SG (`$P-task-sg`)
early in its run, so you can authorize that SG on the endpoints and re-run — tasks
that failed to reach them come good on the next deployment. CDK's `TaskSg` only
appears in pass 2, so it can't be preauthorized, and a pass 2 whose tasks can't reach
the endpoints rolls back and *deletes* the SG you were about to authorize. So allow
443 from the **VPC CIDR** on the interface endpoints' SGs before the first deploy: a
CIDR rule needs nothing to exist yet, and pass 2 then stabilizes with rollback left
on. If the VPC has secondary CIDR blocks, use the block the private subnets sit in.

Once the stack is up, tighten each rule to the task SG (`TaskSg`, or `$P-task-sg` for
`setup.sh`) and drop the CIDR rule. From then on, recreating `TaskSg` would silently
drop the rule referencing it — one more reason to deploy **pass 2 only** and never
re-run pass 1 (see the caution under [Track B](#track-b--cdk-two-pass));
`deploy.sh` skips it for you.

**One subnet per AZ for the ALB (CDK track).** The CDK stack places the internal ALB in every
subnet CDK classifies as private, and an ALB accepts only one subnet per Availability Zone. If
the reused VPC has more than one private subnet per AZ, pass 2 fails at the load balancer. Pin
the ALB to one subnet per AZ before deploying. `setup.sh` isn't affected: it puts the ALB in
the two private subnets it creates. See
[`gotchas.md` §23](gotchas.md#23-reusing-a-vpc-with-more-than-one-private-subnet-per-az-fails-at-the-alb--hit-live).

Tearing down a reused VPC needs care too — see
[Reused VPC](teardown.md#reused-vpc) in the teardown guide.

## Verify

Run these in order; each failure points at a different layer:

```bash
# 1. Gateway is up and OIDC discovery works (TLS + ALB + task healthy)
curl https://claude-gateway.example.com/.well-known/oauth-authorization-server

# 2. Postgres is writable (device-auth flow works end to end)
curl -X POST https://claude-gateway.example.com/oauth/device_authorization

# 3. Full sign-in from a developer laptop (on the VPN)
claude /login
```

Both must return JSON. If (1) times out, it's connectivity/DNS
([`connectivity.md`](connectivity.md)); if (1) works but (2) errors, check RDS and
the task logs in CloudWatch (`/claude-gateway/gateway`).

Then push the managed-settings file to developer machines via MDM:

```json
{
  "forceLoginMethod": "gateway",
  "forceLoginGatewayUrl": "https://claude-gateway.example.com",
  "parentSettingsBehavior": "merge"
}
```

| Platform | Path |
|---|---|
| macOS | `/Library/Application Support/ClaudeCode/managed-settings.json` |
| Linux / WSL | `/etc/claude-code/managed-settings.json` |
| Windows | `C:\Program Files\ClaudeCode\managed-settings.json` |

`parentSettingsBehavior: "merge"` is the key that's easy to drop. Claude Code ignores
settings supplied by a launching process (*parent settings*) on any machine with an
admin-deployed managed source unless the winning source sets it — and Claude Desktop
delivers the gateway's policy to the embedded Claude Code sessions it launches *as* parent
settings. Omit it and those sessions run unpoliced with no warning. Only the
highest-priority admin source's value counts and the sources don't merge, so if you deliver
policy via an HKLM registry policy or a macOS managed-preferences plist (both outrank the
`managed-settings.json` file), put all three keys there instead — and mirror
`parentSettingsBehavior` into the gateway policy's `cli` block, which outranks both on
connected machines.

Publish the cert's SHA-256 fingerprint (printed by `setup.sh`, or the
`CertFingerprintHint` stack output) so developers can confirm the prompt on first
`/login`. (A public, browser-trusted ACM cert shows no prompt — see prerequisite 2.)

### Claude Desktop

Claude Desktop connects to the same gateway, but through Desktop's own managed
configuration and a different key — `bootstrapUrl`, pointed at `<public_url>/user/bootstrap`
— plus a server-side opt-in: the policy matching the user must carry a `desktop` key or
`/user/bootstrap` returns `404`. The gateway server must be on v2.1.203 or later (this
example pins 2.1.309). Desktop then runs the same browser SSO and fetches its config from
the gateway; per-group model access and policy match the CLI's. The endpoint shares the
gateway's host and port, so the ALB needs no extra listener rule. See the
[config reference](https://code.claude.com/docs/en/claude-apps-gateway-config#claude-desktop-overlay)
and the README's capability 2 for the `desktop:` feature gates.

## Telemetry

`gateway.yaml`'s `telemetry.forward_to` sends OTLP metrics to an **ADOT collector
sidecar** running in the same Fargate task. The gateway pushes to
`http://localhost:4318` (the ADOT collector's OTLP receiver), and the collector
forwards to CloudWatch's native OTLP endpoint using **SigV4 via the ECS task
role** — no bearer token or API key, so no key rotation or expiration concerns.

The ADOT sidecar:
- Authenticates automatically using the task role (needs `cloudwatch:PutMetricData`,
  already granted in the CDK stack / `setup.sh` IAM policy)
- Is marked **non-essential** — if the agent crashes, the gateway continues serving
  inference traffic uninterrupted
- Requires `CLAUDE_GATEWAY_ALLOW_LOOPBACK=1` on the gateway container (already set)
  to permit forwarding to a localhost destination (the gateway's SSRF guard blocks
  loopback by default)

Both tracks provision this automatically — no manual credential setup required for
telemetry. The task role's `cloudwatch:PutMetricData` permission is the only
prerequisite.

Metrics only: the ADOT sidecar in this example is configured for metrics. Logs and
traces need additional ADOT pipeline configuration and are out of scope here. See
[`workshop/03-telemetry/README.md`](../workshop/03-telemetry/README.md) and
[`gotchas.md`](gotchas.md) §1 for more.

### CloudWatch Coding Agent Insights

Because the sidecar forwards to CloudWatch's **native OTLP metrics endpoint**
(`monitoring.<region>.amazonaws.com/v1/metrics`), these metrics also populate
**[Coding Agent Insights](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/coding-agents-insights.html)** —
ready-made dashboards under the console's **GenAI Observability → Coding Agent
Insights** (Claude Code tab). No extra wiring beyond the telemetry setup above; the
dashboards appear automatically and populate from metrics in the expected OTel shape.
AWS's [gateway setup guide](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/coding-agents-claude-code-gateway.html)
describes this path, and our ADOT config mirrors AWS's recommended metrics-collector
config (same `otlp_http`→`monitoring/v1/metrics` exporter, `sigv4auth` service
`monitoring`, `cloudwatch:PutMetricData` via the task role). These native-OTLP metrics
are queryable with PromQL and live in the GenAI Observability store — they do **not**
appear under classic CloudWatch `list-metrics`.

**What populates automatically.** The gateway stamps each export with the signed-in
developer's identity as OTel *resource* attributes — `user.email`, `user.id`,
`identity.source` — and Claude Code adds `model` and token `type`. So the per-user,
per-model, and per-token-type views work with no developer- or admin-side config.

**By team / department / cost center is *not* automatic.** The gateway's identity
stamping is user-level only; it does not emit `team.id`, `department`, `cost_center`,
or `organization`. It does stamp `user.groups` when your IdP emits them, but that lands
as a *comma-separated string* of all group memberships — it is not one of the
dashboards' grouping dimensions and does not become `team.id`/`department` on its own.
To drive the team/department/cost-center segments, push them as resource attributes via
[`OTEL_RESOURCE_ATTRIBUTES`](https://code.claude.com/docs/en/monitoring-usage) (a
standard OpenTelemetry variable the CLI honors) through a group-scoped
[managed policy](https://code.claude.com/docs/en/claude-apps-gateway-config#managed)'s
`env` block:

```yaml
managed:
  policies:
    - match: { groups: [team-payments] }
      cli:
        env:
          OTEL_RESOURCE_ATTRIBUTES: "team.id=payments,department=engineering,cost_center=CC-1234"
```

The CLI stamps these into the OTLP resource block, the gateway relays them verbatim,
and CloudWatch retains them so the by-team/department/cost-center dashboard segments
populate. The values are static per policy, so you map one policy per team/group rather
than deriving attributes from a directory. `OTEL_RESOURCE_ATTRIBUTES` isn't on the CLI's `env` safe list, so it rides
the same one-time managed-settings approval dialog the pushed OTLP endpoint already
triggers.

**Availability.** Coding Agent Insights is in all commercial regions except Middle
East (UAE), Middle East (Bahrain), and Israel (Tel Aviv). Standard CloudWatch OTLP
metric-ingestion pricing applies.

## Cost expectations

A live deploy bills by the hour even when idle. The always-on items with the defaults:
the **six interface VPC endpoints × two AZs** (easy to miss), the **NAT gateway** (`CONNECTIVITY=internal`;
plus data processed) or the **public IPv4 addresses** (`CONNECTIVITY=public`), **Fargate** (2× gateway), the **load
balancer**, the **WAF** (on by default with `public`) and RDS `db.t4g.micro`. The VPC flow log and the load balancer
access logs add log storage. The [Client VPN sketch](connectivity.md) adds per-subnet-association and per-client hours.
Prices change and differ by Region: estimate yours with the [AWS Pricing Calculator](https://calculator.aws/).
Tear down when idle ([`teardown.md`](teardown.md)).

## Removing a deployment

Follow [`teardown.md`](teardown.md). Remove the add-ons and the Admin Center first, since they
depend on the gateway's roles and Cognito pool. Then, on the CDK track, turn off the database's
deletion protection and delete the stack (`aws cloudformation delete-stack` needs no CDK context);
on the `setup.sh` track, delete by hand in reverse dependency order. Both tracks leave out-of-band
secrets, build artifacts, the certificate and DNS records for you to delete.

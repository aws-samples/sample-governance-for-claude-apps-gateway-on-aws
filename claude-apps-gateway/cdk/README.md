# Claude Apps Gateway: Deploy on AWS with CDK

This CDK stack deploys the Claude apps gateway on Amazon ECS Fargate with everything it needs to run: load balancer, database, DNS, TLS, and IAM roles. After deployment, you push a config file to developer machines and they can sign in with corporate SSO.

![Claude Apps Gateway Architecture](../images/architecture.png)

## What you are deploying

The Claude apps gateway is a proxy that sits between your developers and Amazon Bedrock (or Claude Platform on AWS). Developers authenticate with corporate SSO instead of holding AWS credentials. The gateway holds a single IAM role, enforces who can use which models, and tracks usage per developer.

> **Note:** This CDK stack deploys with Amazon Bedrock as the upstream. To use Claude Platform on AWS instead, change `provider: bedrock` to `provider: anthropicAws` in the gateway.yaml template and add your `workspace_id`. See the [routing module](../workshop/04-routing/README.md) for details.

This CDK stack creates all the AWS infrastructure needed to run it:

| Resource | Why it's needed |
|----------|----------------|
| **ECS Fargate cluster + service** | Runs the gateway container. Stateless, no instances to manage. |
| **Application Load Balancer** | Entry point for developers. Terminates TLS so traffic is encrypted. Internal (private IPs) with `CONNECTIVITY=internal`, which the CLI's `/login` needs; internet-facing with `CONNECTIVITY=public` ([How the gateway is reached](../README.md#how-the-gateway-is-reached)). |
| **NAT gateway** (`CONNECTIVITY=internal`) | The private subnets' way out, for the identity provider and the public images. Bedrock and the other AWS services use VPC endpoints. |
| **AWS WAF** (`CONNECTIVITY=public`, or `WAF=true`) | IP reputation, known bad inputs, unknown paths and per-IP rate limits in front of the load balancer. |
| **ACM certificate** | Free TLS certificate for the ALB. Auto-renews. |
| **RDS PostgreSQL (db.t4g.micro)** | Stores short-lived sign-in state (device codes, rate limits). Smallest tier is sufficient. |
| **ECR repository** | Holds the gateway container image you build and push. |
| **IAM task role** | Gives the gateway container permission to call Bedrock (`InvokeModel` + `InvokeModelWithResponseStream`, plus `CountTokens`, which the gateway uses for free token counts where Bedrock supports it: aborted requests from 2.1.260, `/context` and large file reads from 2.1.295). No static keys. |
| **IAM execution role** | Lets ECS pull the image from ECR and write logs to CloudWatch. |
| **Security groups** | Network rules: ALB accepts HTTPS on 443 and the mutual-TLS admin API on 8443, ECS accepts traffic from the ALB only (HTTPS, 8443), RDS accepts traffic from ECS only (5432). |
| **Route53 A record** | Points your gateway hostname at the ALB so developers can reach it by name. |
| **CloudWatch log group** | Gateway logs go here. Boot messages, auth events, errors. |
| **ADOT collector sidecar** | Runs *in the same Fargate task* as the gateway (not a separate service, no extra ALB listener). Receives per-user usage telemetry (OTLP) from the gateway on `localhost:4318` and forwards it to CloudWatch metrics (namespace `ClaudeGateway`) via SigV4 on the task role. The gateway container sets `CLAUDE_GATEWAY_ALLOW_LOOPBACK=1` so it can push to the loopback sidecar past its SSRF guard. See "Telemetry" below. |

## How traffic flows

**Sign-in (one time per developer):**

1. Developer runs `claude /login` on their laptop (connected to VPN)
2. CLI connects to the gateway (via ALB) and gets a device code
3. Developer opens a browser link, clicks "Approve", and is redirected to their corporate IdP (Okta, Entra, etc.)
4. After SSO login, the IdP redirects back to the gateway. Gateway writes the session to PostgreSQL.
5. CLI picks up the session token. Developer is signed in.

**Inference (every request after sign-in):**

1. Developer asks Claude a question in Claude Code
2. CLI sends the request to the gateway (via ALB) with the session token
3. Gateway validates the token, checks the developer's model access policy
4. Gateway calls Amazon Bedrock using the ECS task role
5. Amazon Bedrock streams the response back through the gateway to the developer

**Telemetry (fire-and-forget, alongside every request):**

1. After each request the gateway exports OTLP metrics — stamped with the developer's identity — to `telemetry.forward_to` in `gateway.yaml`
2. That target is `http://localhost:4318`, the ADOT collector sidecar in the same task
3. The sidecar forwards the metrics to CloudWatch (namespace `ClaudeGateway`) via SigV4 on the task role — for per-user cost and usage dashboards
4. This leg is fire-and-forget: if the sidecar is down, inference is unaffected

> [!NOTE]
> **Client events.** The collector also has a logs pipeline into `/<gatewayName>/client-events`
> (kept 3 months, stack output `ClientEventsLogGroupName`). It stays empty until the `forward_to` entry for the sidecar
> sets `logs: true`. The gateway then tells clients to send Claude Code's per-request events (and Claude Desktop's own)
> and relays them unchanged. The collector keeps only `user_prompt`, `api_request`, `api_error`, `tool_result` and
> `tool_decision` from Claude Code, and removes content fields before writing: prompt and response text, tool
> parameters and inputs, a failed tool's error message, and Desktop's workspace folders. The Admin Center's Settings ›
> Insights page turns this on and off.

> The gateway only forwards telemetry when **both** `telemetry.forward_to` and `listen.public_url` are set. Both deploy paths (`setup.sh` and `deploy.sh`) stamp `gateway.yaml` from [`gateway.yaml.template`](gateway.yaml.template), whose `telemetry:` block points `forward_to` at the localhost sidecar — so telemetry is on by default and metrics-only (no prompt/tool-input content). To send to your *own* external collector (Datadog, Splunk, etc.) instead, edit that block (swap `url` for an `https://` endpoint and add `headers` if needed). To turn telemetry off, delete the block; the sidecar then just receives nothing (it shares the gateway task, so there's no separate service to remove).

## What you need before deploying

Before running `cdk deploy`, make sure you have:

### 1. A DNS hostname for the gateway, in a Route 53 zone in this account

The gateway needs a DNS name that resolves to a **private** IP: the CLI rejects a gateway whose hostname resolves to any public address at `/login` ([prerequisite](https://code.claude.com/docs/en/claude-apps-gateway#prerequisites)). The one exception is an internal network numbered from public IPv4 space your organization owns, which you declare with the `gatewayInternalNetworks` managed setting ([allow a gateway on public address space you own](https://code.claude.com/docs/en/claude-apps-gateway#allow-a-gateway-on-public-address-space-you-own)).

Both tracks satisfy that by upserting an alias A-record into a Route 53 hosted zone **in the deploying account**, so a zone is **required** — neither track has a "skip the record, I'll manage DNS myself" mode:

- Track A (`setup.sh`) requires both `ZONE_ID` and `ZONE_NAME`, then always upserts the record.
- Track B (CDK) requires `HOSTED_ZONE_NAME` (`-c zoneName`). `HOSTED_ZONE_ID` is optional only because the stack looks the zone up from the name when it is omitted — and that lookup filters for a **private** zone, so pass the id explicitly if your zone is public.

The zone must be the parent of `GATEWAY_HOSTNAME`. If your DNS is in another AWS account or isn't Route 53 (corporate DNS, Active Directory, Infoblox), you still need an in-account zone to deploy, and you publish the name developers resolve in your own DNS out of band. See [`../docs/deployment.md`](../docs/deployment.md) prerequisite 3 for the two zone topologies.

TLS is separate and always required: `CERT_ARN` is an **imported** ACM cert for the hostname, which the stack does not create or validate for you — see [TLS: bring an ACM cert](#tls-bring-an-acm-cert).

### 2. An OIDC identity provider with a registered app

Register an OAuth/OIDC application in your IdP (Okta, Entra, Google Workspace, Cognito, Keycloak, etc.) with:
- **Redirect URI**: `https://<your-gateway-hostname>/oauth/callback`
- Note the **issuer URL**, **client ID**, and **client secret**

### 3. AWS CLI configured

Your terminal must have AWS credentials with permission to create ECS, ALB, RDS, IAM, ECR, Route53, ACM, S3, and CodeBuild resources. The `deploy.sh` script uses S3 to stage the container build artifacts and CodeBuild to build and push the image without needing Docker installed locally. If you prefer to build the image yourself with Docker, you only need ECS, ALB, RDS, IAM, ECR, Route53, and ACM permissions.

### 4. Node.js 18+ and CDK CLI

No global install: `npm ci` ([Step 2](#step-2-install-dependencies)) installs the CDK CLI
this project pins (`aws-cdk` 2.1148.0 in `package.json`), and every command here runs it as `npx cdk`.

### 5. The Claude Code linux-x64 binary

The gateway container needs the Linux build of Claude Code, **at the version this example
pins**. Take it from `setup.sh` rather than resolving a release channel: `stable` and
`latest` move independently of the pin, so either one bakes a binary the CDK and `setup.sh`
do not describe.

```bash
VERSION=$(sed -n 's/^CLAUDE_VERSION="${CLAUDE_VERSION:-\(.*\)}"$/\1/p' scripts/setup.sh)
mkdir -p linux-x64
curl -fL -o linux-x64/claude \
  "https://downloads.claude.ai/claude-code-releases/${VERSION}/linux-x64/claude"
chmod +x linux-x64/claude
```

Or download it via the standard installer on a Linux machine.

## TLS: bring an ACM cert

The gateway needs a TLS cert on the internal ALB. Import one with `certArn` and the
ALB uses it as-is. On first `/login` the CLI **pins the cert's SHA-256 fingerprint**
and prompts the developer to confirm it — this is intended behavior (the CLI pinning
the authentic gateway). The stack prints the command to read that fingerprint (the
`CertFingerprintHint` output; `setup.sh` prints it too) so you can publish it.

**Want no first-login prompt?** Request a **public** ACM cert for the gateway
hostname, DNS-validate it, and pass its ARN as `certArn`. ACM public certs validate
by **DNS, not endpoint reachability**, so the cert is browser-trusted (no prompt, no
`NODE_EXTRA_CA_CERTS`, no keychain import) while the ALB stays internal — DNS
validation never needs the hostname to be publicly resolvable.

### TLS inside the VPC (ALB → gateway, gateway → RDS)

Both inside hops are encrypted too:

- **ALB → gateway.** The gateway terminates TLS itself on 8443 (`listen.tls` in
  `gateway.yaml`) and the target group forwards over HTTPS. The certificate comes from
  the Secrets Manager secret `<gatewayName>-backend-tls` (JSON `{cert, key}`); a
  one-shot `tls-init` container copies it into an in-task volume at boot, so the key
  is never in the image. The ALB does not validate backend certificates, so a
  long-lived self-signed cert is enough. `scripts/deploy.sh` creates it in Step 0 and
  `setup.sh` in Phase 4, each only when it doesn't exist; by hand:

  ```bash
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout key.pem -out cert.pem \
    -subj "/CN=claude-gateway-backend" -addext "subjectAltName=DNS:claude-gateway-backend"
  aws secretsmanager create-secret --name claude-gateway-backend-tls \
    --description "Claude gateway: certificate served to the ALB (listen.tls)" \
    --secret-string "$(python3 -c 'import json;print(json.dumps({"cert":open("cert.pem").read(),"key":open("key.pem").read()}))')"
  rm -f key.pem cert.pem
  ```

  Rotate with `put-secret-value` and a forced ECS deployment; tasks read it only at
  start. Expiry causes no outage (the ALB ignores it), so rotation is hygiene, not a
  deadline.
- **Gateway → RDS.** `store.postgres_url` uses `sslmode=verify-full`: the connection is
  encrypted *and* the server certificate must chain to the Amazon RDS root CAs for the
  region and match `DB_HOST`. The CAs are baked into the image as
  `/etc/claude/rds-ca-bundle.pem` (from
  `https://truststore.pki.rds.amazonaws.com/<region>/<region>-bundle.pem`, public) and
  trusted via `NODE_EXTRA_CA_CERTS`. With the wrong CA the gateway refuses to boot
  ("unable to verify the first certificate") and the ECS circuit breaker rolls back.
  The RDS instance also has `rds.force_ssl = 1`, so plaintext is refused on both ends.

### Admin API over mutual TLS (Admin Center → gateway)

The admin API (`/v1/organizations/*`: spend limits and their
audit trail) is served **only** on a second ALB listener, `<publicUrl>:8443`, in mutual-TLS
verify mode. The ALB checks the caller's client certificate against a trust store holding
our own CA (`cdk/mtls/admin-ca.pem`, a CDK asset; the key never enters the stack), then
forwards only `/v1/organizations` and `/v1/organizations/*` to the gateway (anything else
on 8443 is a fixed 404). Port 443 answers a fixed 403 on those paths. So reaching the admin
API takes a certificate from that CA **and** an admin key (`admin.read_keys` /
`write_keys`): a leaked key alone no longer suffices. Both listeners share the ACM
certificate, so callers verify the server as usual. The Admin Center presents
`<gatewayName>-admin-mtls-client`; its stack grants the Lambda `GetSecretValue` on it.

Secrets (JSON `{cert, key}`, PEM): `<gatewayName>-admin-mtls-ca` (the CA; used only to
issue client certificates) and `<gatewayName>-admin-mtls-client` (the Admin Center's).
`scripts/deploy.sh` (Step 0) and `setup.sh` (Phase 4) create both when absent and write
`cdk/mtls/admin-ca.pem`. `cdk/mtls/` is gitignored, so on a fresh clone of an existing
deployment `deploy.sh` re-writes the file from the CA secret; it never creates a second CA.
It stops instead of guessing when the CA secret is missing but the client secret exists,
when a secret is scheduled for deletion, or when `admin-ca.pem` doesn't contain the CA
secret's certificate. By hand:

```bash
umask 077; d=$(mktemp -d)
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve -nodes -days 3650 \
  -keyout $d/ca-key.pem -out $d/ca.pem -subj "/CN=claude-gateway admin API CA" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve -nodes \
  -keyout $d/client-key.pem -out $d/client.csr -subj "/CN=claude-gateway-console"
printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n' > $d/client.ext
openssl x509 -req -sha256 -in $d/client.csr -CA $d/ca.pem -CAkey $d/ca-key.pem -CAcreateserial -days 1095 \
  -out $d/client.pem -extfile $d/client.ext
j() { python3 -c 'import json,sys;print(json.dumps({"cert":open(sys.argv[1]).read(),"key":open(sys.argv[2]).read()}))' "$@"; }
aws secretsmanager create-secret --name claude-gateway-admin-mtls-ca \
  --description "Claude gateway: CA that signs admin API client certificates" --secret-string "$(j $d/ca.pem $d/ca-key.pem)"
aws secretsmanager create-secret --name claude-gateway-admin-mtls-client \
  --description "Admin Center for the Claude apps gateway: client certificate for the admin API (8443)" --secret-string "$(j $d/client.pem $d/client-key.pem)"
install -m 644 $d/ca.pem mtls/admin-ca.pem && rm -rf $d
```

Rotate a client certificate by issuing a new one from the CA (`get-secret-value` the CA
secret, sign a new CSR, `put-secret-value` the client secret; the Admin Center re-reads it within
10 minutes). Rotate the CA by replacing `mtls/admin-ca.pem` and deploying (the trust store is
modified in place; until the Admin Center has a certificate from the new CA its admin calls fail,
so issue that first — a bundle with both CAs in one PEM also works during the switch).
Moving an existing gateway over without a gap: deploy once with `-c adminApiPublic=true`
(adds 8443, keeps 443 answering), redeploy the Admin Center (it switches to 8443), then deploy
the gateway again without the flag (443 → 403). The `AdminApiUrl` output names the origin.

## How to deploy

> [!IMPORTANT]
> The canonical, verified walkthrough (for both this CDK track and `setup.sh`) is
> [`../docs/deployment.md`](../docs/deployment.md) — a two-pass `cdk deploy` driven
> by the [context variables below](#cdk-context-variables), with the image built
> from the tracked distroless `Dockerfile` and SHA-verified binary. The
> `.env` + `deploy.sh` flow in the steps below is a convenience path: `deploy.sh`
> maps your `.env` values onto the CDK context (`-c`) the stack requires and runs both
> deploy passes for you, building the image in CodeBuild (from this directory's tracked
> `Dockerfile` and `stamp-config.sh`) so no local Docker is needed. It does not
> download or SHA-verify the binary — stage that yourself, per
> [prerequisite 5](#5-the-claude-code-linux-x64-binary). It tags the image
> `<claude version>-<config hash>`, so a config change always ships as a new image.
> Driving `npx cdk deploy` directly (Option B below) means supplying that context
> yourself.

### Step 1: Configure

```bash
cp .env.example .env
```

Open `.env` and fill in your values:

```bash
# Name prefix for all resources (e.g., "claude-gateway")
GATEWAY_NAME=claude-gateway

# The hostname developers will connect to
GATEWAY_HOSTNAME=claude-gateway.internal.company.com

# From your Route53 hosted zone
HOSTED_ZONE_ID=ZXXXXXXXXXXXXXXXXX
HOSTED_ZONE_NAME=internal.company.com

# From your OIDC identity provider registration
OIDC_ISSUER=https://company.okta.com/
OIDC_CLIENT_ID=your-client-id
OIDC_CLIENT_SECRET=your-client-secret

# Comma-separated list of email domains allowed to sign in
ALLOWED_EMAIL_DOMAINS=company.com

# AWS region where Amazon Bedrock models are available
BEDROCK_REGION=us-east-1

# Imported ACM cert ARN for GATEWAY_HOSTNAME (use a public, browser-trusted cert)
CERT_ARN=arn:aws:acm:us-east-1:123456789012:certificate/abc-123

# How the gateway is reached: public (internet-facing) or internal (private; needs a VPN
# or another private path). No default. See ../README.md "How the gateway is reached".
CONNECTIVITY=internal
# The existing VPC the gateway runs in (or CREATE_VPC=true for a new one)
VPC_ID=vpc-0123456789abcdef0
# VPN/corp CLIENT CIDRs developers connect from, comma-separated — NOT the VPC CIDR
INGRESS_CIDR=10.0.0.0/8
```

### Step 2: Install dependencies

```bash
npm ci
```

`npm ci` installs exactly the versions in `package-lock.json`, the ones this example was
tested with.

### Step 3: Deploy

**Option A: Full deploy (recommended).** This runs CDK, builds the container image via CodeBuild, and starts the service:

> [!IMPORTANT]
> Requires the Linux `claude` binary staged first — see [step 5](#5-the-claude-code-linux-x64-binary)
> above. `deploy.sh` checks for it before creating any AWS resources and exits with
> a clear error if it's missing.

```bash
./scripts/deploy.sh
```

**Option B: Drive CDK yourself.** Run the two passes by hand, supplying the
context the stack requires (`deploy.sh` does this for you from `.env`). Pass 1
creates just the ECR repo; build and push the image to the ECR URI shown in its
outputs; then pass 2 brings up the full stack (the service starts automatically
at `desiredCount 2` — no manual scale-up):

```bash
npx cdk bootstrap -c imageReady=false    # first time only

# Pass 1: ECR repo only — FIRST DEPLOY ONLY (re-running it over a pass-2 stack
# deletes the RDS instance and everything else; update via pass 2 alone).
npx cdk deploy -c imageReady=false \
  -c publicUrl=https://claude-gateway.internal.company.com \
  -c zoneName=internal.company.com -c ingressCidr=10.0.0.0/8 \
  -c certArn=arn:aws:acm:us-east-1:123456789012:certificate/abc-123

# ...build + push the image to the ECR repo...

# Pass 2: full stack (imageReady defaults to true)
npx cdk deploy -c connectivity=internal -c vpcId=vpc-0123456789abcdef0 \
  -c publicUrl=https://claude-gateway.internal.company.com \
  -c zoneName=internal.company.com -c ingressCidr=10.0.0.0/8 \
  -c certArn=arn:aws:acm:us-east-1:123456789012:certificate/abc-123
```

See [CDK context variables](#cdk-context-variables) for the full list, or
[`../docs/deployment.md`](../docs/deployment.md) for the canonical walkthrough.

### Step 4: Verify

```bash
# Should return a JSON discovery document
curl https://<your-gateway-hostname>/.well-known/oauth-authorization-server

# Should return a device code and verification URL
curl -X POST https://<your-gateway-hostname>/oauth/device_authorization
```

If both return valid JSON, the gateway is running and ready for developers.

### Step 5: Connect developers

Push this JSON file to developer machines via your MDM tool (Jamf, Intune, Ansible, etc.):

```json
{
  "forceLoginMethod": "gateway",
  "forceLoginGatewayUrl": "https://claude-gateway.internal.company.com",
  "parentSettingsBehavior": "merge"
}
```

| Platform | File path |
|----------|-----------|
| macOS | `/Library/Application Support/ClaudeCode/managed-settings.json` |
| Linux and WSL | `/etc/claude-code/managed-settings.json` |
| Windows | `C:\Program Files\ClaudeCode\managed-settings.json` |

Developers then run `claude /login`, press Enter, complete browser SSO, and they're connected.

`parentSettingsBehavior: "merge"` lets Claude Desktop deliver the gateway's policy to the
embedded Claude Code sessions it launches; without it those sessions ignore the parent
settings and run unpoliced on any managed machine. It's harmless on CLI-only machines, so
push all three keys everywhere. If you deploy Claude Desktop as a client in its own right,
it also needs `bootstrapUrl` (→ `<public_url>/user/bootstrap`) in Desktop's own managed
configuration and a `desktop` key on the matching gateway policy — see the root
[README](../README.md#claude-desktop) and the config reference.

## Configuration reference

All values come from `.env`. The CDK code reads them at deploy time.

| Variable | What it is |
|----------|-----------|
| `GATEWAY_NAME` | Prefix for the stack's named resources (repo, cluster, service, secrets, log group); `deploy.sh` passes it to the `gatewayName` context so the stack matches. **Fixed once deployed** — changing it replaces the ECR repo, so `deploy.sh` refuses; to rename, tear down and deploy fresh |
| `GATEWAY_HOSTNAME` | The full DNS name developers connect to |
| `HOSTED_ZONE_ID` | Optional. Route 53 zone ID the gateway A-record is written into. Omit it and the stack looks the zone up from `HOSTED_ZONE_NAME` instead — but that lookup filters for a **private** zone, so a public zone needs the id passed explicitly |
| `HOSTED_ZONE_NAME` | **Required.** Route 53 zone name (public or private) in this account, the parent of `GATEWAY_HOSTNAME`. The stack always creates the A-record; there is no external-DNS opt-out |
| `OIDC_ISSUER` | Your IdP's OIDC discovery URL (must serve `/.well-known/openid-configuration`) |
| `OIDC_CLIENT_ID` | OAuth client ID from your IdP app registration |
| `OIDC_CLIENT_SECRET` | OAuth client secret from your IdP app registration; `deploy.sh` seeds it into Secrets Manager (never baked into the image) and refuses to deploy while it's still the placeholder |
| `ALLOWED_EMAIL_DOMAINS` | Only users with these email domains can sign in |
| `BEDROCK_REGION` | Region whose Bedrock endpoint the gateway calls (the upstream `region:` + the inference-profile IAM ARN). A US Region (`us-east-1`, `us-east-2` or `us-west-2`): the gateway uses US geo inference profiles. See [Regions & data residency](#regions--data-residency) |
| `DEPLOY_REGION` | Optional. Region the **stack** deploys into (VPC/ALB/RDS/ECR/ECS/CodeBuild). Defaults to `BEDROCK_REGION`; `deploy.sh` exports it as `AWS_REGION`/`AWS_DEFAULT_REGION` so every `aws` call and CDK agree. `deploy.sh` targets **one active region per account** (see the scope note at its Step 3). See [Regions & data residency](#regions--data-residency) |
| `CERT_ARN` | Imported ACM cert ARN for `GATEWAY_HOSTNAME` (required; `deploy.sh` maps it to the `certArn` context) |
| `CONNECTIVITY` | **Required**, no default. `public` (internet-facing load balancer) or `internal` (private load balancer); maps to `connectivity`. See [How the gateway is reached](../README.md#how-the-gateway-is-reached) |
| `INGRESS_CIDR` | VPN/corp **client** CIDRs developers connect from, comma-separated — **not** the VPC CIDR (required; maps to `ingressCidr`). `0.0.0.0/0` only with `CONNECTIVITY=public` |
| `WAF` | Optional. `true`/`false` overrides the default: on for `CONNECTIVITY=public`, off for `internal`; maps to `waf` |
| `ALLOW_CIDR` | Optional. The gateway's own allowlist (`access_control.allow_cidrs`), comma-separated. Default `INGRESS_CIDR`, plus the VPC range with `CONNECTIVITY=internal` |
| `VPC_ID` | **Required** unless `CREATE_VPC=true`. The existing VPC the gateway runs in; maps to `vpcId`. `deploy.sh` refuses a VPC that this stack created |
| `CREATE_VPC` | `true` creates a new VPC (`10.30.0.0/16`, two Availability Zones) instead of using `VPC_ID`; maps to `createVpc`. Set it for a gateway deployed before this setting existed |
| `CREATE_VPC_ENDPOINTS` | Optional. Set `false` with `VPC_ID` when the reused VPC already has the interface endpoints; maps to `createVpcEndpoints`. You must then authorize 443 from the task SG on those endpoints yourself — see [Reusing an existing VPC](../docs/deployment.md#reusing-an-existing-vpc) |

### CDK context variables

The stack itself is parameterized by CDK context (`-c key=value`, or set them in
`cdk.json` / `cdk.context.json`). The two-pass deploy exists because the ECS service
needs the image to exist: pass 1 (`-c imageReady=false`) creates just the ECR repo,
pass 2 (default) deploys the full stack.

| Context | Pass | Required | Meaning |
|---|---|---|---|
| `region` | both | no | Region the **stack** deploys into — VPC/ALB/RDS/ECR/ECS (default `CDK_DEFAULT_REGION` or `us-east-1`) |
| `bedrockRegion` | both | no | Region of the Bedrock endpoint — the upstream `region:` + inference-profile ARN (default: `region`). A US Region: the gateway uses US geo inference profiles. See [Regions & data residency](#regions--data-residency) |
| `imageReady` | both | no | `false` = pass 1 (repo only); omit/`true` = pass 2 |
| `connectivity` | 2 | **yes** | `public` or `internal`, no default ([How the gateway is reached](../README.md#how-the-gateway-is-reached)) |
| `publicUrl` | 2 | **yes** | The gateway's https origin, e.g. `https://claude-gateway.example.com` |
| `imageTag` | 2 | no | Default of the `ImageTag` stack parameter, used at stack creation (default = pinned claude version). Move a deployed stack with `--parameters ImageTag=<tag>` |
| `certArn` | 2 | **yes** | ACM cert ARN for `publicUrl`'s hostname (imported) |
| `zoneName` | 2 | **yes** | Route 53 hosted-zone name, e.g. `example.com` |
| `zoneId` | 2 | no | Hosted-zone id (looked up from `zoneName` if omitted) |
| `ingressCidr` | 2 | **yes** | Source CIDRs admitted on 443, comma-separated (`ingressCidrs` is the same), and on 8443 with `connectivity=internal`. `0.0.0.0/0` only with `connectivity=public` |
| `adminIngressCidrs` | 2 | no | Sources admitted on 8443, the admin API's mutual-TLS listener (`ADMIN_INGRESS_CIDRS`). Default: `ingressCidr` with `connectivity=internal`; with `public`, `adminApiAllowCidrs` when set, otherwise nobody. Give the Admin Center's fixed egress IP as a /32, or `0.0.0.0/0` on purpose (the client certificate and admin keys are then the only lock) |
| `dbMultiAz` | 2 | no | `true`: a Multi-AZ database (`DB_MULTI_AZ`; a standby instance, about twice the database cost). Default `false` |
| `containerInsights` | 2 | no | `true`: CloudWatch Container Insights on the cluster (`CONTAINER_INSIGHTS`; billed as custom metrics). Default `false` |
| `nag` | any | no | `true`: run the cdk-nag AwsSolutions checks at synth; `lib/nag.ts` holds the reason for each accepted finding |
| `waf` | 2 | no | `true`/`false`: AWS WAF in front of the load balancer (default: on for `public`, off for `internal`) |
| `vpcId` | 2 | **yes**, or `createVpc` | The existing VPC the gateway runs in |
| `createVpc` | 2 | **yes**, or `vpcId` | `true` creates a new VPC (`10.30.0.0/16`) |
| `adminCaFile` | 2 | no | PEM of the CA that signs admin API client certificates; the trust store of the mutual-TLS listener on 8443 (default `cdk/mtls/admin-ca.pem`; synth fails if missing). See [Admin API over mutual TLS](#admin-api-over-mutual-tls-admin-center--gateway) |
| `adminApiPublic` | 2 | no | `true` keeps `/v1/organizations/*` answering on 443 too (no client certificate) for the one deploy during which the Admin Center moves to 8443; default `false` (443 → 403) |
| `createVpcEndpoints` | 2 | no | Default `true`. Set `false` **only** when reusing a `vpcId` that already has the Bedrock/Secrets Manager/ECR/CloudWatch interface endpoints (+ the S3 gateway endpoint) — AWS allows one private-DNS endpoint per service per VPC, so recreating them fails the deploy. Then authorize 443 yourself: [Reusing an existing VPC](../docs/deployment.md#reusing-an-existing-vpc) |

### Regions & data residency

There are two region concepts, and they are **separate**:

- **Deploy region** (`region` context / `DEPLOY_REGION` env) — where the stack's
  own resources live: VPC, ALB, RDS, ECR, ECS, CodeBuild, S3.
- **Bedrock region** (`bedrockRegion` context / `BEDROCK_REGION` env) — the Bedrock
  endpoint the gateway calls: the upstream `region:` in `gateway.yaml` and the region
  in the inference-profile IAM ARN.

They **default to the same value**. `deploy.sh` resolves the deploy region as
`DEPLOY_REGION → BEDROCK_REGION → shell AWS_REGION → profile default` and exports it
as `AWS_REGION`/`AWS_DEFAULT_REGION`, so every `aws` CLI call and CDK agree on one
region regardless of what your shell had set. (Before this, region-less `aws` calls
silently followed the shell while CDK followed `.env`, so a mismatched shell
`AWS_REGION` broke the deploy.)

**Inference stays in US Regions.** The `gateway.yaml` model catalog maps each
model to a **US geo cross-region inference profile** (`us.anthropic.*`), and the IAM
policy grants `inference-profile/us.anthropic.*` to match. A US profile routes requests
only among `us-east-1`, `us-east-2` and `us-west-2` (checked for this catalog with
`aws bedrock get-inference-profile`), so `BEDROCK_REGION` is one of those. The gateway
still connects only to the Bedrock endpoint in `BEDROCK_REGION` over the private VPC
interface endpoint; the cross-region routing happens inside Bedrock, so the "AWS traffic
never leaves the VPC" posture is unchanged.

**Another geography.** To keep inference in a different geography, change the catalog
and the IAM prefix together:

- Edit the `models:` block in [`gateway.yaml.template`](gateway.yaml.template) (both
  deploy paths stamp from it) — replace each `us.` prefix with that geography's
  profile (`eu.` / `au.`, and `jp.` for some models — geo coverage varies per model,
  so it isn't uniform across the catalog). Confirm the exact id per model with
  `aws bedrock list-inference-profiles --region <your-region>` — they're not a clean
  substitution (e.g. Claude Haiku 4.5 has no short alias, only a dated id).
- Change `inference-profile/us.anthropic.*` → your geo prefix in
  `claude-gateway-stack.ts` (and in `setup.sh`'s task-role policy for the CLI track).
- Pick a `BEDROCK_REGION` the profile actually spans, and re-check the
  `pricing.overrides` rows in the template against that Region's rates.

**Default model set.** The shipped catalog is Claude Opus 5.5, Opus 5, Fable 5 and
Haiku 4.5, each through its `us.` profile. **Claude Fable 5** needs the account's Bedrock
data-retention mode set to `aws_review` in `BEDROCK_REGION`; without it Bedrock returns
`ValidationException: data retention mode 'default' is not available for this model`.
To leave it out, remove `claude-fable-5` from both `availableModels` and the `models:`
block of `gateway.yaml.template`.

> **Driving CDK by hand (Option B)?** The two-pass `cdk deploy` creates the OIDC
> client secret with a generated placeholder — it does **not** seed your real
> secret. After pass 2, seed it yourself (and re-run the service so tasks pick it up):
> ```bash
> aws secretsmanager put-secret-value \
>   --secret-id <GATEWAY_NAME>-oidc-client-secret \
>   --secret-string '<your-oidc-client-secret>'
> aws ecs update-service --cluster <GATEWAY_NAME> --service <GATEWAY_NAME> --force-new-deployment
> ```
> `deploy.sh` (Option A) does both automatically from `.env`.

## Before going to production

This stack is a worked example — it already ships the security-relevant defaults
(internal IPv4-only ALB, `desiredCount: 2`, ECS tasks in private subnets, the OIDC
client secret and DB credentials pulled from Secrets Manager). The database is
already protected (below); what remains is availability and retention. Before using it with
real workloads, edit `claude-gateway-stack.ts` to:

- **Protect the database.** The RDS instance already uses
  `deletionProtection: true`, `removalPolicy: SNAPSHOT` and 7-day backups, because the admin API
  makes Postgres the record of spend and its audit trail (so teardown turns protection off first:
  [`docs/teardown.md`](../docs/teardown.md#track-b--cdk)). It is still single-AZ; set `DB_MULTI_AZ=true`
  (`-c dbMultiAz=true`) for production. A created VPC has a flow log and the load
  balancer writes access logs (both kept 90 days); `CONTAINER_INSIGHTS=true` adds Container Insights.
- **Retain the other stateful resources.** The ECR repository (`emptyOnDelete: true`)
  and the log group set `removalPolicy: DESTROY`, and the secrets default to it. Switch
  them to `RETAIN` so a `cdk destroy` can't wipe images, credentials, or audit logs.
- **Populate the OIDC client secret.** The stack creates it in Secrets Manager with a
  placeholder — set the real value from your IdP before developers sign in.
- **Set up VPN or Direct Connect** so developers on the corporate network can reach the
  internal ALB (its hostname must resolve to private IPs only, which is why the ALB is
  internal in the first place).

## Testing without VPC network access (local workaround)

In production, the gateway runs behind an internal ALB and developers reach it over a private network path to the VPC (VPN, Direct Connect, Transit Gateway, etc.). But for testing on your own laptop without that access, you can run the gateway locally.

This works because the Claude Code CLI accepts `127.0.0.1` (loopback) as a valid private address.

### What you need

- PostgreSQL running locally (`brew install postgresql@16 && brew services start postgresql@16`)
- The gateway binary for your platform (macOS: `darwin-arm64/claude`, from a Claude Code install or the releases endpoint used in step 5)
- An OIDC provider configured (Auth0 free tier works for testing)
- A self-signed TLS certificate

### Steps

**1. Create a local database:**

```bash
createdb gateway
```

**2. Generate a self-signed certificate:**

```bash
openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 365 -nodes \
  -subj "/CN=gateway.test.example.com" \
  -addext "subjectAltName=DNS:gateway.test.example.com"
```

**3. Add a /etc/hosts entry so the hostname resolves to localhost:**

```bash
echo "127.0.0.1 gateway.test.example.com" | sudo tee -a /etc/hosts
sudo dscacheutil -flushcache && sudo killall -HUP mDNSResponder
```

**4. Write a local gateway.yaml:**

```yaml
listen:
  host: 0.0.0.0
  port: 443
  public_url: https://gateway.test.example.com
  tls:
    cert: ./cert.pem
    key: ./key.pem

oidc:
  issuer: https://your-auth0-tenant.us.auth0.com/
  client_id: your-client-id
  client_secret: your-client-secret
  allowed_email_domains: [yourcompany.com]
  userinfo_fallback: true

session:
  jwt_secret: your-jwt-secret   # >= 32 bytes, e.g. `openssl rand -base64 32`
  ttl_hours: 1

store:
  postgres_url: postgres://yourusername@localhost:5432/gateway

upstreams:
  - provider: bedrock
    region: us-east-1
    auth: {}

# US geo inference profiles (see "Regions & data residency")
auto_include_builtin_models: false
models:
  - id: claude-opus-5
    label: Claude Opus 5
    upstream_model: { bedrock: us.anthropic.claude-opus-5 }
```

**5. Trust the self-signed cert:**

```bash
# Add to macOS system keychain
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain cert.pem

# Tell Claude Code to trust it
echo '{"env":{"NODE_EXTRA_CA_CERTS":"'$(pwd)'/cert.pem"}}' > ~/.claude/settings.json
```

**6. Start the gateway:**

```bash
sudo CLAUDE_CONFIG_DIR=/tmp/.claude ./darwin-arm64/claude gateway --config ./gateway.yaml
```

**7. Deploy managed settings:**

```bash
sudo mkdir -p "/Library/Application Support/ClaudeCode"
echo '{"forceLoginMethod":"gateway","forceLoginGatewayUrl":"https://gateway.test.example.com"}' | \
  sudo tee "/Library/Application Support/ClaudeCode/managed-settings.json"
```

**8. Test:**

```bash
claude /login
```

You should see the Cloud gateway screen. Press Enter, complete browser SSO, and Claude Code will route through your local gateway to Amazon Bedrock.

### Notes on the local workaround

- The Auth0 callback URL must be set to `https://gateway.test.example.com/oauth/callback`
- Your local machine needs AWS credentials configured (`~/.aws/credentials` or env vars) for Amazon Bedrock access
- `.dev` domains have HSTS preloaded in browsers, so avoid them for the hostname (self-signed certs won't work in the browser)
- The Claude Code binary must be v2.1.195+. If your standard install is older, replace it with the gateway binary
- This is for testing only. Customers with a private network path to the VPC (VPN, Direct Connect, etc.) do not need any of this.

---

## Cleanup

Follow [docs/teardown.md](../docs/teardown.md#track-b--cdk), not a bare `npx cdk destroy`.
The RDS instance has deletion protection on, so `cdk destroy` fails on it until you turn
protection off, and the stack then keeps a final snapshot of the database
(`removalPolicy: SNAPSHOT`). The teardown guide gives the order: remove the Admin Center and
add-ons first, turn off deletion protection, run `cdk destroy`, then delete what sits outside
the stack: the secrets `deploy.sh` creates, the S3 bucket, CodeBuild project and build role
([CodeBuild build artifacts](../docs/teardown.md#codebuild-build-artifacts-only-if-you-deployed-with-deploysh)),
and the final snapshot if you don't keep it.

## Cost

What this stack bills for, so you can price it for your Region in the
[AWS Pricing Calculator](https://calculator.aws/). The cost depends on the Region, the traffic and the options you
deploy, so this example quotes no total.

| Resource | What is billed | When |
|---|---|---|
| ECS Fargate | 2 tasks around the clock, each 0.5 vCPU and 1 GB (the gateway and the ADOT collector sidecar). [Fargate pricing](https://aws.amazon.com/fargate/pricing/) | Always |
| Amazon RDS for PostgreSQL | One db.t4g.micro instance (Single-AZ), 20 GB of gp3 storage, 7 days of backups. [RDS for PostgreSQL pricing](https://aws.amazon.com/rds/postgresql/pricing/) | Always |
| Application Load Balancer | One load balancer with listeners on 443 and 8443, per hour and per LCU. [Elastic Load Balancing pricing](https://aws.amazon.com/elasticloadbalancing/pricing/) | Always |
| VPC interface endpoints | Six (Bedrock Runtime, Secrets Manager, ECR API, ECR Docker, CloudWatch Logs, CloudWatch Monitoring), per endpoint per Availability Zone per hour and per GB. The S3 gateway endpoint is free. [AWS PrivateLink pricing](https://aws.amazon.com/privatelink/pricing/) | Unless `createVpcEndpoints=false` |
| NAT gateway | One, per hour and per GB. [Amazon VPC pricing](https://aws.amazon.com/vpc/pricing/) | `createVpc=true` with `connectivity=internal`. An existing VPC uses its own routing. |
| AWS WAF | One web ACL with its rules and three AWS managed rule groups, per million requests, and its log group. [AWS WAF pricing](https://aws.amazon.com/waf/pricing/) | `connectivity=public` (on by default), or `waf=true` |
| AWS Secrets Manager | Six secrets (JWT signing key, OIDC client secret, database credentials, two admin API keys, backend TLS certificate) and their API calls. [Secrets Manager pricing](https://aws.amazon.com/secrets-manager/pricing/) | Always |
| Amazon CloudWatch | Log ingestion and storage (gateway log kept 3 months, WAF log 1 month) and the usage metrics the collector sends. [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/) | Always |
| Amazon ECR, CodeBuild, S3 | Image storage, and the image builds `deploy.sh` runs with their staging bucket. [ECR pricing](https://aws.amazon.com/ecr/pricing/), [CodeBuild pricing](https://aws.amazon.com/codebuild/pricing/) | When you build |
| AWS Certificate Manager | Public certificates are free. | — |

The ADOT collector runs as a sidecar inside the gateway's Fargate task (a small memory reservation), so per-user usage telemetry adds no separate compute cost; CloudWatch bills the metrics it receives. Turning telemetry off (deleting the `telemetry:` block — see "Telemetry" under "How traffic flows") saves nothing here, since there's no idle task to remove.

No license or per-seat fee from Anthropic. Amazon Bedrock inference costs are separate and the same as calling Amazon Bedrock directly without the gateway.

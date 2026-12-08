# Setting up the Admin Center

The Admin Center is one AWS CloudFormation stack, `ClaudeConsoleStack`, deployed next to a running
gateway in the same AWS account and Region. Deploying it doesn't change the gateway's stack; later,
with configuration editing on, [Deploy](changes-and-deployment.md#deploying-a-version) changes only
the gateway stack's `ImageTag` parameter. This page takes you from a running gateway to your first
sign-in.

**Topics**
- [Prerequisites](#prerequisites)
- [Step 1: Get the code](#step-1-get-the-code)
- [Step 2: Create the config bucket](#step-2-create-the-config-bucket)
- [Step 3: Configure .env](#step-3-configure-env)
- [Step 4: Check the prerequisites](#step-4-check-the-prerequisites)
- [Step 5: Deploy](#step-5-deploy)
- [Step 6: Verify the deployment](#step-6-verify-the-deployment)
- [Step 7: Sign in for the first time](#step-7-sign-in-for-the-first-time)
- [Deployment options](#deployment-options)
- [Keeping the Admin Center current](#keeping-the-admin-center-current)
- [Removing the Admin Center](#removing-the-admin-center)

## Prerequisites

| You need | How to check or get it |
|---|---|
| A running gateway in **this** account and Region | `aws ecs describe-services --cluster claude-gateway --services claude-gateway` |
| The stamped `gateway.yaml` the running image was built from | The gateway's deploy writes it to `../claude-apps-gateway/cdk/gateway.yaml` |
| The gateway's Amazon Cognito user pool, **with a domain** | [Create the Amazon Cognito user pool](../../../claude-apps-gateway/docs/cognito.md). Check: `aws cognito-idp describe-user-pool --user-pool-id <pool> --query UserPool.Domain` (`None` means it has no domain). |
| AWS CDK bootstrapped in the account and Region | `npx cdk bootstrap aws://<account>/<region>` |
| Cost Explorer enabled (for **Cost & invoice** only) | A one-time opt-in in the Billing and Cost Management console. Its data lags up to 24 hours. |
| *Optional:* an ACM certificate **in us-east-1** and a Route 53 hosted zone | Only for a custom Admin Center hostname. CloudFront requires the certificate in us-east-1. |
| On your computer: Node.js 20 or later, the AWS CLI v2, credentials that can create the stack | Use an administrator profile for the deploy only. The Admin Center's own Lambda role is least-privilege. |

> [!IMPORTANT]
> Decide three things before you deploy, because they're awkward to change later:
> - **Who the admin is** (`CONSOLE_ADMIN_EMAIL`). Every deploy makes exactly that person
>   the only admin.
> - **Whether people management is on** (`CONSOLE_ONBOARDING`). Off means the Admin Center's Lambda
>   gets no Cognito write permission at all.
> - **How long to keep the Admin Center's audit log** (`CONSOLE_AUDIT_LOG_RETENTION_DAYS`, default 365).

Spend caps need the gateway's admin API. The gateway's CDK deploy (`cdk/scripts/deploy.sh`)
creates the admin keys and the client certificate the Admin Center uses. Without them the Admin Center
works, but **Spend limits** can't read or set caps.

## Step 1: Get the code

Clone the repository and keep the gateway checked out next to the Admin Center:

```bash
git clone https://github.com/aws-samples/sample-governance-for-claude-apps-gateway-on-aws.git
cd sample-governance-for-claude-apps-gateway-on-aws/claude-apps-gateway-console
```

## Step 2: Create the config bucket

The config bucket holds the Admin Center's durable state: every `gateway.yaml` you deploy, the Admin Center's
settings and the offboarding records. Versioning is what gives you history and diffs, so the deploy
refuses a bucket without it.

**To create the config bucket**

1. Run the following commands. Outside us-east-1, add
   `--create-bucket-configuration LocationConstraint="$AWS_REGION"` to `create-bucket`.

   ```bash
   export AWS_REGION=us-east-1
   BUCKET="claude-gateway-console-config-$(aws sts get-caller-identity --query Account --output text)"
   aws s3api create-bucket --bucket "$BUCKET" --region "$AWS_REGION"
   aws s3api put-bucket-versioning --bucket "$BUCKET" --versioning-configuration Status=Enabled
   aws s3api put-public-access-block --bucket "$BUCKET" \
     --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
   ```

2. Note the bucket name. You use it in the next step.

## Step 3: Configure .env

**To configure the deployment**

1. Copy the example file: `cp .env.example .env`.
2. Set the following values. Everything else has a working default, described in `.env.example`
   and in [Deployment options](#deployment-options).

   | Variable | Value |
   |---|---|
   | `AWS_REGION`, `AWS_PROFILE` | The gateway's Region, and your local AWS profile. The Lambda never uses the profile. |
   | `GATEWAY_STACK_NAME`, `GATEWAY_NAME` | The gateway's stack name (default `ClaudeGatewayStack`) and resource prefix (default `claude-gateway`) |
   | `GATEWAY_PUBLIC_URL` | The gateway's URL, its `PublicUrl` stack output |
   | `COGNITO_USER_POOL_ID` | The pool the gateway signs people in with |
   | `CONSOLE_ADMIN_EMAIL` | The admin's email address |
   | `GATEWAY_CONFIG_FILE` | The path to the stamped `gateway.yaml` (default `../claude-apps-gateway/cdk/gateway.yaml`) |
   | `CONFIG_S3_URI` | `s3://<bucket>/gateway.yaml`, with the bucket from Step 2 |
   | `GATEWAY_VERSION` | The gateway version to build images with, for example `2.1.309`. Required for **Build image**; see [Gateway versions](../gateway-versions.md). |

## Step 4: Check the prerequisites

Run the preflight check. It's read-only: every call is a describe or a get.

```bash
./scripts/preflight.sh
```

It checks your tools, credentials, the required `.env` values, the gateway's stack, service and log
group, the Cognito domain, the stamped config, the bucket's versioning and the CDK bootstrap. Then it
reports which optional capabilities are available.

| Result | Meaning |
|---|---|
| `✗` | Blocks the deploy. The script exits non-zero. |
| `–` | A capability will be unavailable, for example spend caps without the admin keys |
| `preflight: ready — run ./scripts/deploy.sh` | Everything required is in place |

## Step 5: Deploy

**To deploy the Admin Center**

1. Run the deploy script:

   ```bash
   ./scripts/deploy.sh
   ```

2. Wait for it to finish. The first deploy takes 8–12 minutes, most of it CloudFront. Later runs take
   1–3 minutes. The script prints its steps:

   ```
   deploy: [1/3] building web
   deploy: [2/3] cdk deploy
   deploy: [2/3] branding the pool's emails and sign-in pages before the admin's first invitation
   deploy: invitation sent to admin@example.com
   deploy: [3/3] uploading gateway.yaml → s3://<bucket>/gateway.yaml
   ```

3. Note the Admin Center URL at the end of the output (`Admin Center:`), and the setup page for people you
   invite (`Setup page for invitees:`, the Admin Center URL plus `/connect`).

What the deploy does to the Cognito pool:

- It adds the Admin Center's own app client, the groups `console-admins` and `console-viewers`, and an
  email function. The gateway's app client is unchanged.
- It makes `CONSOLE_ADMIN_EMAIL` the only member of `console-admins`, and creates that person in
  the pool if they aren't there yet.
- On a pool that doesn't use the Admin Center's email function yet, it brands the pool before the
  admin's invitation goes out, so the first email is the Admin Center's: it attaches the email function
  and styles the sign-in pages of every app client on the pool's domain (with
  `api/scripts/cognito-branding.mjs --apply`, which saves the pool's previous settings in
  `.local/backups/` first). Set `CONSOLE_BRANDING=false` to skip that; the invitation is still
  sent, in Cognito's default wording.

> [!NOTE]
> Bad input fails before anything is created: a missing variable, a pool without a domain, an
> unversioned bucket, a missing stamped config, or an out-of-range session or retention value.

## Step 6: Verify the deployment

```bash
URL=$(aws cloudformation describe-stacks --stack-name ClaudeConsoleStack \
  --query "Stacks[0].Outputs[?OutputKey=='ConsoleUrl'].OutputValue" --output text)
curl -s -o /dev/null -w '%{http_code}\n' "$URL"              # 200: the web app is public
curl -s -o /dev/null -w '%{http_code}\n' "$URL/api/overview"  # 401: the data is not
```

## Step 7: Sign in for the first time

**To sign in as the admin**

1. If the deploy created your user, open the invitation email and note the temporary password. It's
   valid for the number of days the email states.
2. Open the Admin Center URL and choose **Sign in**.
3. Sign in with your email address and the temporary password, then choose your own password.

You land on **Overview**. On a new gateway, expect this:

| What you see | Why |
|---|---|
| Configuration, policies, deployment, security and network filled in | They come from your configuration and AWS resources |
| **Running config** shows **Matches saved** | The running image's config hash matches the file the deploy uploaded |
| Logs, health and activity thin or empty | They need gateway traffic in the selected time range |
| **Usage** shows no tokens or USD | Client telemetry isn't reaching CloudWatch yet |
| **Spend limits** says the admin block is disabled | The gateway's admin API isn't on. That's a gateway-side change. |
| **Cost & invoice** empty for today | Cost Explorer lags up to 24 hours |

None of these is an error. The Admin Center tells "there's no data" apart from "I couldn't read it",
and says which.

**Next steps**
- [Invite people](people.md#inviting-people)
- [Give someone view-only access](people.md#giving-admin-center-access)
- [Set a default cap for new people](spend-limits.md#setting-the-cap-for-new-people)

## Deployment options

Set these in `.env`. `deploy.sh` passes them to the stack, and an invalid value fails before
deployment.

| Variable | Default | Effect |
|---|---|---|
| `CONSOLE_ONBOARDING` | `true` | People management: invite, Admin Center access, groups, caps, suspend, restore, remove |
| `CONSOLE_MANAGED_EDITING` | `false` | Configuration drafts, gateway check, save, image build and deploy from the Admin Center |
| `CONSOLE_INVOCATION_LOGS` | `true` | Tokens and an estimated cost for each request on a person's page, for every client. Turns on Bedrock model invocation logging in this account and Region, metadata only, into `/<gateway>/bedrock-invocations` (kept 3 months). If the account and Region already have an invocation logging configuration, the deploy keeps it as it is, prints what is there, and a person's page shows no tokens. `false` leaves the account's setting alone. See [Requests and tokens](people.md#requests-and-tokens) |
| `CONSOLE_QUOTA_REQUESTS` | `false` | Spend cap requests: everyone in the pool can see their own cap and ask for more; the admin decides. Creates an Aurora Serverless v2 PostgreSQL database in the gateway's VPC that pauses when idle. See [Handling spend cap requests](spend-requests.md) |
| `CONSOLE_QUOTA_DB_MAX_ACU` | `2` | Highest capacity of that database, in ACU (1 to 256) |
| `CONSOLE_GATEWAY_VPC_ID` | — | The gateway's VPC, when the deploy can't find it by the gateway stack's tag (spend cap requests with an internet-facing gateway) |
| `CONSOLE_BRANDING` | `true` | Brand the pool before the admin's first invitation, on a pool without the Admin Center's email function |
| `CONSOLE_ADMIN_MTLS` | `true` | Call the gateway's admin API on port 8443 with a client certificate. Set `false` only for a gateway deployed before 2026-10-14. |
| `CONSOLE_DEFAULT_MONTHLY_CAP_USD` | `10` | The monthly cap each invited person starts with. `none` means no cap. The admin can change it later on **Spend limits**. |
| `CONSOLE_AUDIT_LOG_RETENTION_DAYS` | `365` | How long the Admin Center's audit log is kept: a CloudWatch Logs retention value in days, or `never` |
| `CONSOLE_SESSION_IDLE_MINUTES` | `60` | Sign out after this many idle minutes, 5–1440. A countdown appears 2 minutes before. |
| `CONSOLE_SESSION_MAX_HOURS` | `12` | Require a new sign-in after this many hours, 1–168. Must be at least the idle limit. |
| `CONSOLE_FIXED_EGRESS` | `false` | Give the Admin Center's API one fixed public IP address (a NAT gateway and an Elastic IP in the gateway's VPC, billed hourly), so the gateway can admit its admin API from the Admin Center only: set the gateway's `ADMIN_INGRESS_CIDRS` (and, with the WAF, `ADMIN_API_ALLOW_CIDRS`) to the `AdminEgressIp` output as a /32, then deploy the gateway again. An internet-facing gateway admits no one on 8443 until `ADMIN_INGRESS_CIDRS` is set. Internet-facing gateway only: with an internal gateway the API runs in the gateway's VPC, and `deploy.sh` refuses this setting. |
| `CONSOLE_DOMAIN_NAME`, `CONSOLE_CERT_ARN`, `CONSOLE_ZONE_ID`, `CONSOLE_ZONE_NAME` | unset | A custom hostname for the Admin Center. The certificate must be in us-east-1. |
| `COGNITO_ADMIN_GROUP`, `COGNITO_VIEWER_GROUP` | `console-admins`, `console-viewers` | The Admin Center's two Cognito groups |
| `COGNITO_DOMAIN` | the pool's domain | Override the domain prefix the Admin Center signs in through |
| `CONSOLE_STACK_NAME` | `ClaudeConsoleStack` | The Admin Center's stack name |
| `SKIP_CONSOLE_CONFIG_CHECK` | unset | `1` uploads the local `gateway.yaml` even when the latest saved version was published from the Admin Center |

## Keeping the Admin Center current

The gateway bakes its configuration into its image, so what's deployed is a property of the image,
not of a file. Three consequences:

- **After a gateway configuration change made outside the Admin Center, run `./scripts/deploy.sh`
  again** so the Admin Center describes what the gateway runs. Until then, **Running config** shows that
  the running image doesn't match the saved version.
- **After you save a version in the Admin Center**, the gateway repository's `gateway.yaml.template`
  doesn't have it. Run `npm --prefix api run pull-config -- --apply` from the Admin Center folder
  before the next laptop deploy of the gateway. The gateway's deploy refuses to build from a stale
  template until you do.
- **To upgrade the Admin Center**, run `./scripts/deploy.sh` again. The Admin Center keeps no state of its own
  outside the config bucket and Cognito.

## Removing the Admin Center

Removing the Admin Center doesn't affect people's access to Claude apps or their spend caps. Before you
start, copy anything you need from the config bucket: its configuration history and offboarding
records exist nowhere else.

**To remove the Admin Center**

1. Remove the add-ons, if you deployed any. The guardrail add-on attaches a policy to the Admin Center's
   role, which blocks the stack's deletion.
2. Delete the stack:

   ```bash
   aws cloudformation delete-stack --stack-name ClaudeConsoleStack
   aws cloudformation wait stack-delete-complete --stack-name ClaudeConsoleStack
   ```

3. Delete the config bucket, including every object version, and three leftover log groups.
4. If you keep the Cognito pool, remove its **Custom message** trigger. It points at the deleted email
   function, and Cognito fails invitations and password resets until you do.

For the commands for each step, see [Tearing down the Admin Center](../teardown.md).

---
**Previous:** [What is the Admin Center?](what-is-the-console.md) · **Next:** [Getting around the Admin Center](console-basics.md)

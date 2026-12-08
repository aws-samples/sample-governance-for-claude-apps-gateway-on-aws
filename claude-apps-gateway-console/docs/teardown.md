# Tearing down the Admin Center

This page removes the Admin Center stack, `ClaudeConsoleStack`, and the pieces it leaves behind. The
gateway keeps running. To remove the whole solution, do this first, then follow the gateway's
[teardown](../../claude-apps-gateway/docs/teardown.md).

Steps 1 to 6 were run end to end on a test deployment (Admin Center with managed editing, both add-ons, the
gateway on the CDK track) on 2026-11-09. Step 7, for fixed egress, was added later and hasn't been run end to end.

**Topics**
- [Before you begin](#before-you-begin)
- [Step 1: Remove the add-ons](#step-1-remove-the-add-ons)
- [Step 2: Keep what you need from the config bucket](#step-2-keep-what-you-need-from-the-config-bucket)
- [Step 3: Delete the stack](#step-3-delete-the-stack)
- [Step 4: Delete the config bucket](#step-4-delete-the-config-bucket)
- [Step 5: Delete leftover log groups](#step-5-delete-leftover-log-groups)
- [Step 6: Reset the Cognito pool, if you keep it](#step-6-reset-the-cognito-pool-if-you-keep-it)
- [Step 7: Remove the egress IP from the gateway's allow lists (fixed egress)](#step-7-remove-the-egress-ip-from-the-gateways-allow-lists-fixed-egress)
- [What the stack deletion removes and keeps](#what-the-stack-deletion-removes-and-keeps)
- [Verify](#verify)

## Before you begin

- Use credentials for the account and Region the Admin Center runs in. Check with
  `aws sts get-caller-identity` before you delete anything.
- Set the names. They are the defaults from `.env`; use yours if you changed them.

  ```bash
  export AWS_REGION=us-east-1
  STACK=ClaudeConsoleStack
  ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
  BUCKET=claude-gateway-console-config-$ACCOUNT_ID   # the bucket in CONFIG_S3_URI
  POOL_ID=<the gateway's pool, COGNITO_USER_POOL_ID>
  GATEWAY_NAME=claude-gateway                       # GATEWAY_NAME in .env
  ```
- With fixed egress (`CONSOLE_FIXED_EGRESS=true`), note the API's public IP before you delete the stack. You need it in
  [Step 7](#step-7-remove-the-egress-ip-from-the-gateways-allow-lists-fixed-egress):
  ```bash
  EGRESS_IP=$(aws cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='AdminEgressIp'].OutputValue" --output text)
  echo "$EGRESS_IP"
  ```

- With spend cap requests (`CONSOLE_QUOTA_REQUESTS=true`), the stack has a database with deletion protection on.
  Lift it, or [Step 3](#step-3-delete-the-stack) fails ():
  ```bash
  DB=$(aws cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='QuotaDbClusterId'].OutputValue" --output text)
  aws rds modify-db-cluster --db-cluster-identifier "$DB" --no-deletion-protection --apply-immediately
  ```
  The deletion leaves a final snapshot of it, `<stack logical id>-snapshot-…`; delete it once you don't need the
  request history: `aws rds describe-db-cluster-snapshots --db-cluster-identifier "$DB"`, then
  `aws rds delete-db-cluster-snapshot --db-cluster-snapshot-identifier <id>`.
- Removing the Admin Center doesn't sign anyone out of Claude apps and doesn't change their spend caps.
  Caps live in the gateway's database and keep applying.

## Step 1: Remove the add-ons

Remove the add-ons first, while the Admin Center and the gateway still exist. The guardrail add-on attaches
an IAM policy to the Admin Center's API role, and CloudFormation can't delete a role with another stack's
policy on it.

```bash
cd ../claude-apps-gateway-addons
scripts/deploy.sh guardrail destroy
scripts/deploy.sh websearch destroy
```

`scripts/deploy.sh guardrail destroy` reads the gateway's stack to work out its settings, so it fails
once that stack is gone, and `cdk destroy` asks you to confirm each one. To avoid both, delete the add-on
stacks directly; this needs no settings and took about 30 seconds each in the test:

```bash
for s in ClaudeAddonGuardrail ClaudeAddonWebSearch; do
  aws cloudformation delete-stack --stack-name "$s"
  aws cloudformation wait stack-delete-complete --stack-name "$s"
done
```

Deleting `ClaudeAddonGuardrail` stops guardrail enforcement for every Claude call in the account.

## Step 2: Keep what you need from the config bucket

The config bucket holds every `gateway.yaml` the Admin Center saved, the Admin Center's settings, and the
offboarding records (who was suspended or removed, when, by whom and why). Nothing else keeps that
history. If you need it, copy it first:

```bash
aws s3 sync "s3://$BUCKET" ./console-config-backup
```

`sync` copies the current version of each object. To keep every saved `gateway.yaml`, also export the
versions: `aws s3api list-object-versions --bucket "$BUCKET" --prefix gateway.yaml`, then
`aws s3api get-object --version-id` for each.

## Step 3: Delete the stack

```bash
aws cloudformation delete-stack --stack-name "$STACK"
aws cloudformation wait stack-delete-complete --stack-name "$STACK"
```

It takes about 4 minutes, most of it CloudFront, when the API runs outside a VPC.
When it runs in one (fixed egress, or an internal gateway with `CONNECTIVITY=internal`), plan for about an
hour or more: CloudFormation can delete the subnets and security group only after Lambda releases the network
interfaces the API used in them. Deleting a fresh install with fixed egress took about 70 minutes. The `wait`
command stops after 120 checks 30 seconds apart (an hour) with exit code 255 while the deletion goes on; run it
again. With an internal gateway, delete the Admin Center before the gateway too, because those
interfaces use a security group in the gateway's stack. `deploy.sh` has no destroy mode, and
`npx cdk destroy ClaudeConsoleStack` fails with `Missing context -c gatewayPublicUrl=...`: CDK must
synthesize the app before it deletes the stack, and that needs every context value `deploy.sh`
passes. Deleting the stack directly needs none.

With fixed egress, the deletion also removes the API's two subnets and their route tables, the NAT gateway,
and its Elastic IP. The NAT gateway is billed until it's deleted, and the subnets go only after Lambda releases
the API's network interfaces in them (the hour above).

## Step 4: Delete the config bucket

The stack doesn't delete the config bucket: you created it in step 2 of the install and passed it in
`CONFIG_S3_URI`, and a bucket the stack creates itself is set to be retained. The bucket is versioned,
so `aws s3 rb --force` isn't enough: it deletes only the current objects and then fails because the
older versions remain. Delete every version and delete marker, then the bucket:

```bash
while :; do
  BATCH=$(aws s3api list-object-versions --bucket "$BUCKET" --max-items 1000 --output json \
    --query '{Objects: [Versions, DeleteMarkers][][].{Key: Key, VersionId: VersionId}, Quiet: `true`}')
  [ "$(echo "$BATCH" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["Objects"] or []))')" = 0 ] && break
  aws s3api delete-objects --bucket "$BUCKET" --delete "$BATCH" >/dev/null
done
aws s3api delete-bucket --bucket "$BUCKET"
```

> [!WARNING]
> This deletes the configuration history and the offboarding records for good. Do
> [Step 2](#step-2-keep-what-you-need-from-the-config-bucket) first if you need them.

## Step 5: Delete leftover log groups

The stack deletes the log groups it declares (API, admin seat, directory refresh, build, deploy and
email function). Three helper functions that CDK adds write to log groups Lambda creates on first
use, which no stack owns: the custom resource provider, the site upload and the bucket auto-delete.
List them, check each belongs to this stack, then delete them:

```bash
aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/$STACK-" \
  --query 'logGroups[].logGroupName' --output text
aws logs delete-log-group --log-group-name <name>
```

## Step 6: Reset the Cognito pool, if you keep it

Skip this step if you're about to delete the pool with the gateway (see
[Delete the user pool](../../claude-apps-gateway/docs/cognito.md#delete-the-user-pool)).

The stack's own Cognito resources go with it: its app client, the `console-admins` and
`console-viewers` groups, and the email function. Two settings that `deploy.sh` set with
`api/scripts/cognito-branding.mjs` aren't in the stack, so they stay on the pool:

| Setting | Effect after the stack is gone | What to do |
|---|---|---|
| The pool's custom message trigger, pointing at the deleted email function | Cognito fails the operations that call it, such as invitations and password resets ([Troubleshoot errors with Lambda triggers](https://repost.aws/knowledge-center/cognito-lambda-trigger-errors)) | Remove the **Custom message** trigger in the pool's Lambda trigger settings in the Amazon Cognito console |
| The domain's managed login version (2) and the styles on the remaining app clients | Sign-in pages keep the Admin Center's styling | Optional. Run `(cd api && node scripts/cognito-branding.mjs --rollback-domain --apply)` to put the domain back on the classic hosted UI. It needs only the pool, not the stack. |

> [!IMPORTANT]
> Remove the trigger in the Amazon Cognito console, not with `aws cognito-idp update-user-pool
> --lambda-config ...`. [UpdateUserPool](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_UpdateUserPool.html)
> sets every setting you leave out back to its default, so a call that passes only the Lambda
> configuration would also reset the password policy, MFA and the other pool settings.

The people in the pool, and the groups you created on **Groups**, stay. They keep using Claude apps
through the gateway.

## Step 7: Remove the egress IP from the gateway's allow lists (fixed egress)

Skip this without fixed egress. The Elastic IP is released with the stack, and AWS can assign a released address
to another account. If the gateway still allows it on the admin API port, that account's traffic would reach the
port. The listener still requires the admin client certificate, but remove the address anyway:

1. In `claude-apps-gateway/cdk/.env`, take `$EGRESS_IP/32` out of `ADMIN_INGRESS_CIDRS` and, if you set it,
   `ADMIN_API_ALLOW_CIDRS`. Leave them empty if it was the only entry.
2. Redeploy the gateway so the security group and the WAF allow list change: run `scripts/deploy.sh` from
   `claude-apps-gateway/cdk` (see the gateway's `cdk/README.md`).
3. Check that nothing still names the address:
   ```bash
   aws ec2 describe-security-groups --filters Name=ip-permission.cidr,Values="$EGRESS_IP/32" \
     --query 'SecurityGroups[].GroupId' --output text
   ```
   It prints nothing when the address is gone from every security group.

## What the stack deletion removes and keeps

| Removed with the stack | Kept |
|---|---|
| CloudFront distribution, site bucket, directory bucket | The config bucket ([Step 4](#step-4-delete-the-config-bucket)) |
| HTTP API, the API Lambda and its role | Three helper log groups ([Step 5](#step-5-delete-leftover-log-groups)) |
| Directory refresh function and its schedule | Every Cognito user, and the groups you created |
| Admin seat function, email function, deploy function | The pool's custom message trigger and login styles ([Step 6](#step-6-reset-the-cognito-pool-if-you-keep-it)) |
| CodeBuild project and its role (managed editing) | Spend caps, in the gateway's database |
| The Admin Center's app client, `console-admins` and `console-viewers` | Images the Admin Center built, in the gateway's ECR repository |
| The log groups the stack declares | The gateway stack, unchanged |
| With spend cap requests: the database cluster, its functions and security group | Its final snapshot (see [Before you begin](#before-you-begin)) |
| With invocation logs (the default): the Bedrock invocation logging setting (turned off, if it is still the Admin Center's), its log group and role | |
| With fixed egress: the API's subnets, route tables, NAT gateway and Elastic IP | The egress IP in the gateway's `ADMIN_INGRESS_CIDRS` and WAF allow list ([Step 7](#step-7-remove-the-egress-ip-from-the-gateways-allow-lists-fixed-egress)) |

## Verify

```bash
aws cloudformation describe-stacks --stack-name "$STACK" 2>&1 | grep -q 'does not exist' && echo "stack: gone"
aws s3api head-bucket --bucket "$BUCKET" 2>&1 | grep -q 'Not Found\|404' && echo "config bucket: gone"
aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/$STACK-" --query 'logGroups[].logGroupName' --output text
aws iam list-roles --query "Roles[?starts_with(RoleName,'$STACK-')].RoleName" --output text
aws ec2 describe-addresses --filters "Name=tag:Name,Values=$GATEWAY_NAME-console-egress" --query 'Addresses[].PublicIp' --output text
aws ec2 describe-nat-gateways --filter "Name=tag:Name,Values=$GATEWAY_NAME-console-egress" \
  --query 'NatGateways[?State!=`deleted`].NatGatewayId' --output text
```

The last four print nothing when everything is gone.

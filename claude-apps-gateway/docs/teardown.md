# Teardown — removing the gateway deployment

How to cleanly remove everything this example creates. The steps below
were run end to end against a test deployment (CDK track with `deploy.sh`, the Admin Center and
both add-ons); the order and the gotchas come from that run.

**Topics**
- [Before you start: remove what depends on the gateway](#before-you-start-remove-what-depends-on-the-gateway)
- [Track B — CDK](#track-b--cdk)
- [Track A — `setup.sh` (hand teardown)](#track-a--setupsh-hand-teardown)
- [Shared cleanup (both tracks)](#shared-cleanup-both-tracks)
- [Verify nothing's left (and still billing)](#verify-nothings-left-and-still-billing)

> [!IMPORTANT]
> **The two tracks tear down differently.** The **CDK** track is one stack deletion, because
> CloudFormation tracks every resource in it. The **`setup.sh`** track has **no teardown mode**:
> `setup.sh` creates resources directly with the AWS CLI, so you remove them by hand (or with the
> script below). Know which track you deployed with.

A few things are created **out of band** on both tracks, not by the automation, and must be cleaned
up regardless: the **ACM certificate** and its **Route 53 validation record**, the **Cognito user
pool** if you created one for the gateway, a **delegated hosted zone** if you made one, and the
**Client VPN** if you built one.

## Before you start: remove what depends on the gateway

Remove things in this order. Each step depends only on what is still standing.

| Order | What | Why it goes first | How |
|---|---|---|---|
| 1 | Add-ons (`ClaudeAddonGuardrail`, `ClaudeAddonWebSearch`) | The guardrail stack attaches IAM policies to the gateway's task role and the Admin Center's API role; web search adds an app client to the gateway's Cognito pool. A role with someone else's policy attached can't be deleted. | `scripts/deploy.sh guardrail destroy`, `scripts/deploy.sh websearch destroy` in `claude-apps-gateway-addons`, or `aws cloudformation delete-stack` on each |
| 2 | The Admin Center (`ClaudeConsoleStack`) | It reads the gateway's stack, secrets and logs, and adds a client, groups and an email trigger to its pool | [The Admin Center's teardown](../../claude-apps-gateway-console/docs/teardown.md) |
| 3 | The gateway stack | | [Track B](#track-b--cdk) or [Track A](#track-a--setupsh-hand-teardown) |
| 4 | Out-of-band secrets, build artifacts | The stack reads them by name but doesn't own them | [Shared cleanup](#shared-cleanup-both-tracks) |
| 5 | Cognito pool, ACM certificate and validation record | The load balancer and the stack's clients are gone by now | [Shared cleanup](#shared-cleanup-both-tracks) |
| 6 | DNS: the delegation in the parent zone, then a delegated zone | Delete the parent's NS record **before** the zone, so the name is never delegated to name servers nobody holds | [Delegated hosted zone](#delegated-hosted-zone) |

Leave the CDK bootstrap stack (`CDKToolkit`) alone unless you bootstrapped the account only for this
example: other CDK apps in the account deploy through it.

---

## Track B — CDK

**1. Turn off the database's deletion protection.** On this track the RDS
instance has deletion protection on, 7-day backups and `RemovalPolicy.SNAPSHOT`, because the admin
API makes Postgres the record of spend and its audit trail. Deleting the stack fails on the instance
until protection is off:

```bash
export AWS_REGION=us-east-1
DB=$(aws cloudformation describe-stack-resources --stack-name ClaudeGatewayStack \
  --query "StackResources[?ResourceType=='AWS::RDS::DBInstance'].PhysicalResourceId" --output text)
aws rds modify-db-instance --db-instance-identifier "$DB" --no-deletion-protection --apply-immediately
aws rds wait db-instance-available --db-instance-identifier "$DB"
```

**2. Delete the stack.** Either command works; the first needs no CDK context:

```bash
aws cloudformation delete-stack --stack-name ClaudeGatewayStack
aws cloudformation wait stack-delete-complete --stack-name ClaudeGatewayStack
```

```bash
# Alternative: CDK needs the same context values you deployed with, to synthesize the stack it deletes.
cd cdk
npx cdk destroy ClaudeGatewayStack \
  -c imageReady=true -c connectivity=<public|internal> -c <vpcId=vpc-...|createVpc=true> \
  -c publicUrl=https://claude-gateway.example.com \
  -c certArn=arn:aws:acm:us-east-1:<acct>:certificate/<id> \
  -c zoneName=example.com -c zoneId=<zoneId> -c ingressCidr=<cidr>
```

It takes about 15 minutes, most of it the database's final snapshot. This removes the VPC and its
endpoints, the RDS instance, the load balancer, listeners and target groups, the WAF and its log
group (when the stack has them), the NAT gateway and its Elastic IP (`CONNECTIVITY=internal`), the Fargate service, the ECR repository (emptied first), the JWT and OIDC client secrets, the
IAM roles, the gateway's log group, the VPC flow log and its log group, and the Route 53 A record — everything in
the stack except the access log bucket below.

**3. Delete the final snapshot** if you don't need the data. It's billed as snapshot storage until
you do:

```bash
aws rds describe-db-snapshots --db-instance-identifier "$DB" --snapshot-type manual \
  --query 'DBSnapshots[].DBSnapshotIdentifier' --output text
aws rds delete-db-snapshot --db-snapshot-identifier <snapshot id>
```

**4. Delete the load balancer's access log bucket** if you don't need the logs. The stack
retains it (its name is the stack output `AlbAccessLogBucket`); objects expire after 90 days, but the bucket stays.
Read the name before you delete the stack, or find it afterwards by its prefix:

```bash
aws s3api list-buckets --query "Buckets[?starts_with(Name,'claudegatewaystack-albaccesslogs')].Name" --output text
aws s3 rb "s3://<bucket>" --force   # not versioned, so this removes every object, then the bucket
```

**Not removed by deleting the stack** (delete these separately, see [Shared cleanup](#shared-cleanup-both-tracks)):
- the **load balancer access log bucket** (step 4)
- the **ACM certificate** (imported into the stack, not created by it) and its **validation CNAME**
- the **five secrets the stack reads by name** (`-admin-write-key`, `-admin-read-key`,
  `-backend-tls`, `-admin-mtls-ca`, `-admin-mtls-client`) and your local
  `cdk/mtls/admin-ca.pem`, see [Out-of-band secrets](#out-of-band-secrets)
- the **S3 build bucket, CodeBuild project, build role and the build's log group** if you deployed
  with `deploy.sh`, which creates them with the CLI
- the **Cognito user pool**, a **delegated hosted zone** and any **Client VPN**

---

## Track A — `setup.sh` (hand teardown)

`setup.sh` has no `--destroy`. Delete in **reverse dependency order** — services
before the cluster, listeners/target groups before the ALB, everything network
before the VPC. Set your project/region first:

```bash
export AWS_REGION=us-east-1
P=claude-gateway            # PROJECT
```

### 1. ECS service + cluster

```bash
# scale to 0, delete the service, then the cluster
aws ecs update-service --cluster "$P" --service "$P" --desired-count 0 --region "$AWS_REGION" 2>/dev/null
aws ecs delete-service  --cluster "$P" --service "$P" --force --region "$AWS_REGION" 2>/dev/null
aws ecs delete-cluster --cluster "$P" --region "$AWS_REGION"
```

### 2. ALB — listeners, then load balancer, then target groups

```bash
ALB_ARN=$(aws elbv2 describe-load-balancers --names "$P-alb" --region "$AWS_REGION" \
  --query 'LoadBalancers[0].LoadBalancerArn' --output text)
for L in $(aws elbv2 describe-listeners --load-balancer-arn "$ALB_ARN" --region "$AWS_REGION" \
    --query 'Listeners[].ListenerArn' --output text); do
  aws elbv2 delete-listener --listener-arn "$L" --region "$AWS_REGION"
done
aws elbv2 delete-load-balancer --load-balancer-arn "$ALB_ARN" --region "$AWS_REGION"
sleep 30   # let the ALB finish deleting before removing its target group
# $P-tls-tg is the HTTPS:8443 group; $P-tg is the HTTP:8080 group of a deployment from before 2026-11-10
for TG in "$P-tls-tg" "$P-tg"; do
  ARN=$(aws elbv2 describe-target-groups --names "$TG" --region "$AWS_REGION" \
    --query 'TargetGroups[0].TargetGroupArn' --output text 2>/dev/null)
  [ -n "$ARN" ] && [ "$ARN" != "None" ] && aws elbv2 delete-target-group --target-group-arn "$ARN" --region "$AWS_REGION"
done
```

### 3. RDS (no final snapshot — example posture)

```bash
aws rds delete-db-instance --db-instance-identifier "$P-db" \
  --skip-final-snapshot --delete-automated-backups --region "$AWS_REGION"
aws rds wait db-instance-deleted --db-instance-identifier "$P-db" --region "$AWS_REGION"
aws rds delete-db-subnet-group --db-subnet-group-name "$P-db-subnets" --region "$AWS_REGION"
```

### 4. Secrets, IAM roles, log groups

```bash
# gateway-owned secrets (the RDS-managed master secret is deleted with the instance)
for SEC in "$P-jwt-secret" "$P-oidc-client-secret" "$P-admin-write-key" "$P-admin-read-key" \
           "$P-backend-tls" "$P-admin-mtls-client" "$P-admin-mtls-ca"; do
  aws secretsmanager delete-secret --secret-id "$SEC" --force-delete-without-recovery --region "$AWS_REGION"
done
# IAM roles: delete inline policies + detach managed, then the role
for R in "$P-exec-role" "$P-task-role"; do
  for P_INLINE in $(aws iam list-role-policies --role-name "$R" --query 'PolicyNames[]' --output text 2>/dev/null); do
    aws iam delete-role-policy --role-name "$R" --policy-name "$P_INLINE"
  done
  for A in $(aws iam list-attached-role-policies --role-name "$R" --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
    aws iam detach-role-policy --role-name "$R" --policy-arn "$A"
  done
  aws iam delete-role --role-name "$R" 2>/dev/null
done
# log group
aws logs delete-log-group --log-group-name /claude-gateway/gateway --region "$AWS_REGION" 2>/dev/null
```

### 5. ECR repo

```bash
aws ecr delete-repository --repository-name "$P" --force --region "$AWS_REGION"
```

### 6. Network — VPC endpoints, NAT (+ EIP), IGW, subnets, SGs, route tables, VPC

Deleting the VPC last requires every dependency gone first. The NAT gateway takes
a few minutes to delete; its Elastic IP is only releasable afterward.

> [!WARNING]
> **The block below is for a VPC `setup.sh` created. If you deployed into a reused
> VPC (`VPC_ID=...`), don't run it — delete that VPC's resources by hand instead
> (see [Reused VPC](#reused-vpc) below).**
>
> The loops are scoped to the `Project=$P` tag `setup.sh` stamps on what it creates,
> which is enough to protect a shared VPC only if nothing pre-existing carries that
> tag — and `setup.sh` can't guarantee that. It adopts a matching subnet, IGW, NAT,
> or SG when it finds one and tags only what it creates, so an adopted resource keeps
> whatever tags *you* gave it. Tag a subnet `Project=claude-gateway` yourself and the
> loops can't tell it from one `setup.sh` made. Ownership isn't inferable, so for a
> reused VPC we don't pretend otherwise.
>
> The final `delete-vpc` is gated twice regardless — it skips whenever you supplied
> `VPC_ID`, and skips anything not tagged `Project=$P` — so a stray paste can't take
> the VPC itself.
>
> (Endpoint tagging is recent: if you are tearing down a **dedicated** VPC from an
> older `setup.sh` and `delete-vpc` fails with `DependencyViolation`, that deployment
> left untagged endpoints — re-run the endpoint loop filtering on `vpc-id` alone,
> then retry.)

```bash
# Record reuse intent BEFORE the lookup fills VPC_ID in: if you set VPC_ID yourself,
# the VPC is yours to keep, whatever tags it carries. (A pre-existing VPC can legally
# be tagged Project=claude-gateway — e.g. you built it for this project and put the
# Client VPN in it — so the tag alone does NOT prove setup.sh created it.)
#
# Decided once, on the FIRST paste, and remembered: the lookup below writes to VPC_ID
# as well, so re-deriving this from VPC_ID would make a re-paste of this block (the
# SG-straggler note after it asks for exactly that) read the looked-up id as "you
# supplied it", conclude reuse, and skip delete-vpc on a VPC setup.sh created. To
# start over in the same shell: unset VPC_REUSED VPC_ID.
if [ -z "${VPC_REUSED:-}" ]; then
  VPC_REUSED=0
  [ -n "${VPC_ID:-}" ] && VPC_REUSED=1
fi
# For a setup.sh-created VPC this finds it by tag. For a REUSED VPC, export
# VPC_ID=vpc-... yourself first (setup.sh doesn't tag a VPC it didn't create) —
# the ${VPC_ID:-...} keeps a value you set instead of clobbering it with the lookup.
VPC_ID="${VPC_ID:-$(aws ec2 describe-vpcs --filters "Name=tag:Project,Values=$P" \
  --query 'Vpcs[0].VpcId' --output text --region "$AWS_REGION")}"
if [ -z "$VPC_ID" ] || [ "$VPC_ID" = "None" ]; then
  echo "⚠  No VPC_ID set and none tagged Project=$P — set VPC_ID=vpc-... and re-run this block."
fi

# VPC endpoints (interface + gateway) — project-tagged only
for E in $(aws ec2 describe-vpc-endpoints \
    --filters "Name=vpc-id,Values=$VPC_ID" "Name=tag:Project,Values=$P" \
    --query 'VpcEndpoints[].VpcEndpointId' --output text --region "$AWS_REGION"); do
  aws ec2 delete-vpc-endpoints --vpc-endpoint-ids "$E" --region "$AWS_REGION"
done
# NAT gateway, then release its EIP — project-tagged only
NAT=$(aws ec2 describe-nat-gateways \
  --filter "Name=vpc-id,Values=$VPC_ID" "Name=tag:Project,Values=$P" "Name=state,Values=available" \
  --query 'NatGateways[0].NatGatewayId' --output text --region "$AWS_REGION")
if [ -n "$NAT" ] && [ "$NAT" != "None" ]; then
  EIP=$(aws ec2 describe-nat-gateways --nat-gateway-ids "$NAT" --region "$AWS_REGION" \
    --query 'NatGateways[0].NatGatewayAddresses[0].AllocationId' --output text)
  aws ec2 delete-nat-gateway --nat-gateway-id "$NAT" --region "$AWS_REGION"
  aws ec2 wait nat-gateway-deleted --nat-gateway-ids "$NAT" --region "$AWS_REGION"
  [ -n "$EIP" ] && [ "$EIP" != "None" ] && aws ec2 release-address --allocation-id "$EIP" --region "$AWS_REGION"
fi
# detach + delete IGW — project-tagged only (a reused VPC's pre-existing IGW is
# untagged, so it is spared; setup.sh only tags an IGW it created itself)
IGW=$(aws ec2 describe-internet-gateways \
  --filters "Name=attachment.vpc-id,Values=$VPC_ID" "Name=tag:Project,Values=$P" \
  --query 'InternetGateways[0].InternetGatewayId' --output text --region "$AWS_REGION")
if [ -n "$IGW" ] && [ "$IGW" != "None" ]; then
  aws ec2 detach-internet-gateway --internet-gateway-id "$IGW" --vpc-id "$VPC_ID" --region "$AWS_REGION"
  aws ec2 delete-internet-gateway --internet-gateway-id "$IGW" --region "$AWS_REGION"
fi
# subnets — project-tagged only
for SN in $(aws ec2 describe-subnets \
    --filters "Name=vpc-id,Values=$VPC_ID" "Name=tag:Project,Values=$P" \
    --query 'Subnets[].SubnetId' --output text --region "$AWS_REGION"); do
  aws ec2 delete-subnet --subnet-id "$SN" --region "$AWS_REGION"
done
# non-default security groups — project-tagged only
for SG in $(aws ec2 describe-security-groups \
    --filters "Name=vpc-id,Values=$VPC_ID" "Name=tag:Project,Values=$P" \
    --query "SecurityGroups[?GroupName!='default'].GroupId" --output text --region "$AWS_REGION"); do
  aws ec2 delete-security-group --group-id "$SG" --region "$AWS_REGION" 2>/dev/null
done
# non-main route tables — project-tagged only
for RT in $(aws ec2 describe-route-tables \
    --filters "Name=vpc-id,Values=$VPC_ID" "Name=tag:Project,Values=$P" \
    --query 'RouteTables[?Associations[0].Main!=`true`].RouteTableId' --output text --region "$AWS_REGION"); do
  aws ec2 delete-route-table --route-table-id "$RT" --region "$AWS_REGION" 2>/dev/null
done
# finally the VPC — deletes ONLY a VPC setup.sh created. Two gates, either of which
# skips it: you supplied VPC_ID (reuse — deleting it would take shared resources with
# it), or it isn't tagged Project=$P. No need to hand-edit or remove this line.
if [ "$VPC_REUSED" = 1 ]; then
  echo "VPC $VPC_ID was supplied for reuse — skipping delete-vpc (yours to keep)."
elif [ "$(aws ec2 describe-vpcs --vpc-ids "$VPC_ID" --filters "Name=tag:Project,Values=$P" \
      --query 'Vpcs[0].VpcId' --output text --region "$AWS_REGION" 2>/dev/null)" = "$VPC_ID" ]; then
  aws ec2 delete-vpc --vpc-id "$VPC_ID" --region "$AWS_REGION"
else
  echo "VPC $VPC_ID is not tagged Project=$P — skipping delete-vpc."
fi
```

> SGs reference each other (three-tier chain), so a `delete-security-group` may fail
> until the SGs that reference it are gone. Re-run the SG loop once if the first pass
> leaves stragglers, or revoke the cross-SG rules first.

#### Reused VPC

Keep the VPC and delete only what this deployment added. List the candidates, then
delete the ones you recognise — `setup.sh` names everything it creates after `$P`,
so the `Name` tags tell you which are yours:

```bash
export VPC_ID=vpc-...   # the VPC you passed to setup.sh / the CDK
aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC_ID" --output table --region "$AWS_REGION" \
  --query "Subnets[].[SubnetId,CidrBlock,Tags[?Key=='Name']|[0].Value,Tags[?Key=='Project']|[0].Value]"
aws ec2 describe-security-groups --filters "Name=vpc-id,Values=$VPC_ID" --output table --region "$AWS_REGION" \
  --query "SecurityGroups[].[GroupId,GroupName,Tags[?Key=='Project']|[0].Value]"
aws ec2 describe-route-tables --filters "Name=vpc-id,Values=$VPC_ID" --output table --region "$AWS_REGION" \
  --query "RouteTables[].[RouteTableId,Tags[?Key=='Name']|[0].Value,Tags[?Key=='Project']|[0].Value]"
aws ec2 describe-vpc-endpoints --filters "Name=vpc-id,Values=$VPC_ID" --output table --region "$AWS_REGION" \
  --query "VpcEndpoints[].[VpcEndpointId,ServiceName,Tags[?Key=='Project']|[0].Value]"
# note: describe-nat-gateways takes --filter, singular
aws ec2 describe-nat-gateways --filter "Name=vpc-id,Values=$VPC_ID" --output table --region "$AWS_REGION" \
  --query "NatGateways[].[NatGatewayId,State,Tags[?Key=='Project']|[0].Value]"
```

A `Project=$P` tag is a hint, not proof: `setup.sh` adopts a pre-existing subnet,
IGW, NAT, or SG that matches what it wants rather than creating one, and tags only
resources it creates — so anything it adopted still carries your tags. Delete what
you know you added; leave the rest. The four subnets `setup.sh` creates are
`$P-public-a/b` and `$P-private-a/b`; its SGs are `$P-alb-sg`, `$P-task-sg`,
`$P-rds-sg`, and `$P-vpce-sg` (created even when the endpoints themselves were
adopted, so it may be unused — delete it either way).

---

## Shared cleanup (both tracks)

### CodeBuild build artifacts (only if you deployed with `deploy.sh`)

`cdk destroy` doesn't know about these — `deploy.sh` creates them with the CLI, outside
the stack. The bucket holds your stamped `gateway.yaml` and the staged `claude` binary,
so empty it rather than leaving it behind.

```bash
export AWS_REGION=us-east-1   # the region you deployed into
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
aws codebuild delete-project --name claude-gateway-build --region "$AWS_REGION"
aws iam delete-role-policy --role-name claude-gateway-codebuild --policy-name build-perms
aws iam delete-role --role-name claude-gateway-codebuild
# the region-suffixed build bucket (one per region you deployed into)
aws s3 rb "s3://claude-gateway-build-${ACCOUNT_ID}-${AWS_REGION}" --force
# the build's log group, which CodeBuild created on the first build (nothing deletes it)
aws logs delete-log-group --log-group-name /aws/codebuild/claude-gateway-build --region "$AWS_REGION"
```

> The bucket name gained its `-$AWS_REGION` suffix when multi-region support landed
> (CodeBuild requires its source bucket in the project's region). If you deployed with
> an earlier `deploy.sh`, an unsuffixed `claude-gateway-build-<account-id>` bucket is
> still sitting there, unused since your first re-run and still holding that run's
> stamped config — `aws s3 rb s3://claude-gateway-build-${ACCOUNT_ID} --force` it too.
> The role and project keep their fixed names across regions, so delete those once.

### Out-of-band secrets

`deploy.sh` (Step 0) and `setup.sh` (Phase 4) create these
with the CLI, so neither `cdk destroy` nor the hand teardown above removes them. The
Admin Center reads `-admin-read-key`, `-admin-write-key` and `-admin-mtls-client`, so tear
the Admin Center down first. Deleting the CA secret is final: a later deploy creates a new
CA, and certificates from the old one stop working.

```bash
P=claude-gateway   # GATEWAY_NAME / PROJECT
for SEC in "$P-admin-write-key" "$P-admin-read-key" "$P-backend-tls" "$P-admin-mtls-client" "$P-admin-mtls-ca"; do
  aws secretsmanager delete-secret --secret-id "$SEC" --force-delete-without-recovery --region "$AWS_REGION"
done
rm -f cdk/mtls/admin-ca.pem   # from the gateway repo root
```

Leave out `--force-delete-without-recovery` to keep a 30-day recovery window instead;
until it ends, the names can't be reused and `deploy.sh` stops with the
`restore-secret` command.

The stack's own secrets (`-jwt-secret`, `-oidc-client-secret` and the RDS-managed one) go with
the stack, with no recovery window: after the test teardown,
`aws secretsmanager list-secrets --include-planned-deletion` no longer listed them.

### Cognito user pool

If you created a pool for the gateway with [Create the Amazon Cognito user pool](cognito.md), delete
it last among the identity pieces: the Admin Center and the web search add-on each add an app client to it,
and their stacks remove only their own. Deleting the pool deletes every user, group and app client in
it. See [Delete the user pool](cognito.md#delete-the-user-pool).

### ACM certificate + Route 53 records

The A record is in the stack (CDK track) and goes with it. The DNS-validation CNAME you added when you
requested the certificate doesn't. Delete it, then the certificate (once the load balancer that used
it is gone, `InUseBy` is empty):

```bash
CERT=<certArn>; ZONE_ID=<zoneId>
RR=$(aws acm describe-certificate --certificate-arn "$CERT" \
  --query 'Certificate.DomainValidationOptions[0].ResourceRecord.Name' --output text)
REC=$(aws route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" \
  --query "ResourceRecordSets[?Name=='$RR' && Type=='CNAME'] | [0]" --output json)
aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" \
  --change-batch "{\"Changes\":[{\"Action\":\"DELETE\",\"ResourceRecordSet\":$REC}]}"
aws acm delete-certificate --certificate-arn "$CERT"
```

On the `setup.sh` track, also delete the gateway A record it UPSERTed: list it with
`list-resource-record-sets` and delete it the same way, with the exact record.

### Delegated hosted zone

If you made a zone just for the gateway (for example `gateway.example.com`, delegated from
`example.com`), remove it in this order:

1. In the **parent** zone (possibly in another account), delete the NS record that delegates the
   subdomain. Deleting the zone first would leave the name delegated to Route 53 name servers that
   no longer host it.
2. Check the zone holds only its NS and SOA records, then delete it:

```bash
aws route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" \
  --query "ResourceRecordSets[?Type!='NS' && Type!='SOA'].[Name,Type]" --output text   # expect nothing
aws route53 delete-hosted-zone --id "$ZONE_ID"
```

### Client VPN (if you built the `docs/connectivity.md` appendix for laptop access)

Disassociate target networks **before** deleting the endpoint, or the delete fails.

```bash
CVPN=<cvpn-endpoint-id>
for A in $(aws ec2 describe-client-vpn-target-networks --client-vpn-endpoint-id "$CVPN" \
    --query 'ClientVpnTargetNetworks[].AssociationId' --output text --region "$AWS_REGION"); do
  aws ec2 disassociate-client-vpn-target-network --client-vpn-endpoint-id "$CVPN" \
    --association-id "$A" --region "$AWS_REGION"
done
# associations take a few minutes to clear; then:
aws ec2 delete-client-vpn-endpoint --client-vpn-endpoint-id "$CVPN" --region "$AWS_REGION"
# delete the VPN's ACM certs (server + client) and its connection-log group:
aws acm delete-certificate --certificate-arn <vpn-server-cert-arn> --region "$AWS_REGION"
aws acm delete-certificate --certificate-arn <vpn-client-cert-arn> --region "$AWS_REGION"
aws logs delete-log-group --log-group-name /claude-gateway/clientvpn --region "$AWS_REGION"
```

### Developer machines

```bash
# remove the machine-wide managed settings that pointed the CLI at the gateway
# (macOS shown; restore any pre-existing corporate file instead of deleting):
sudo rm -f "/Library/Application Support/ClaudeCode/managed-settings.json"
```

---

## Verify nothing's left (and still billing)

The cost items are RDS (and its snapshots), the ALB, the interface VPC endpoints, the Fargate tasks,
the NAT gateway on the `setup.sh` track, and the hosted zone. Confirm each is gone, and that nothing
named after the gateway is left behind (`P` is your `GATEWAY_NAME`):

```bash
export AWS_REGION=us-east-1 P=claude-gateway
aws cloudformation describe-stacks --stack-name ClaudeGatewayStack 2>&1 | grep -q 'does not exist' && echo "CDK stack: gone"
aws ec2 describe-nat-gateways --filter "Name=state,Values=available" \
  --query "NatGateways[?Tags[?Value=='$P']].NatGatewayId" --output text
aws rds describe-db-instances --query "DBInstances[?contains(DBInstanceIdentifier,'$P') || contains(DBInstanceIdentifier,'claudegatewaystack')].DBInstanceIdentifier" --output text
aws rds describe-db-snapshots --snapshot-type manual \
  --query "DBSnapshots[?contains(DBSnapshotIdentifier,'claudegatewaystack') || contains(DBSnapshotIdentifier,'$P')].DBSnapshotIdentifier" --output text
aws elbv2 describe-load-balancers --query "LoadBalancers[?contains(LoadBalancerName,'Claude') || contains(DNSName,'$P')].DNSName" --output text
aws ec2 describe-vpc-endpoints --filters "Name=tag:Project,Values=$P" --query 'VpcEndpoints[].VpcEndpointId' --output text
aws acm list-certificates --query "CertificateSummaryList[?contains(DomainName,'$P')].CertificateArn" --output text
aws secretsmanager list-secrets --include-planned-deletion --filters Key=name,Values=$P- --query 'SecretList[].Name' --output text
aws s3api list-buckets --query "Buckets[?starts_with(Name,'$P') || starts_with(Name,'claudegatewaystack-albaccesslogs')].Name" --output text
aws codebuild list-projects --query "projects[?starts_with(@,'$P')]" --output text
aws ecr describe-repositories --query "repositories[?repositoryName=='$P'].repositoryName" --output text
for pre in "/$P/" /aws/codebuild/$P "aws-waf-logs-$P" /aws/lambda/ClaudeGatewayStack- /aws/lambda/ClaudeConsoleStack-; do
  aws logs describe-log-groups --log-group-name-prefix "$pre" --query 'logGroups[].logGroupName' --output text
done
```

All of those returning empty means teardown is complete and billing has stopped.

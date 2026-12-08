#!/usr/bin/env bash
# Deploys the Admin Center next to an existing ClaudeGatewayStack.
#   1. builds the SPA (web/dist)
#   2. cdk deploy ClaudeConsoleStack (CloudFront + S3 + HTTP API + Lambda + Cognito client/group)
#      then, when the stack just made someone admin on a pool without the console's email trigger: brands the
#      pool (api/scripts/cognito-branding.mjs --apply; CONSOLE_BRANDING=false skips it) and sends their invitation
#   3. uploads the stamped gateway.yaml to the private config bucket
# Re-run any time: after a gateway config change (to refresh step 3) or a console code change.
# Nothing in ClaudeGatewayStack is modified.
set -euo pipefail

# Which config bucket this deploy uses. The config history lives in that bucket, so a
# redeploy keeps the one the stack already uses: without CONFIG_S3_URI the stack creates its own bucket, and
# redeploying a stack that imported one would otherwise quietly move the Admin Center to a new, empty history.
#   config_bucket_choice <CONFIG_S3_URI's bucket or ""> <the stack's ConfigBucketName output, "" if no stack>
#                        <the config bucket the stack created itself, or ""> <CONFIG_BUCKET_CHANGE>
# Prints the bucket for -c configBucketName ("" = the stack's own bucket), or explains and fails.
config_bucket_choice() {
  local given="$1" deployed="$2" owned="$3" change="$4"
  if [[ -z "$deployed" ]]; then printf '%s' "$given"; return 0; fi                        # first deploy
  if [[ -z "$given" && "$deployed" != "$owned" ]]; then printf '%s' "$deployed"; return 0; fi  # keep the imported bucket
  if [[ "${given:-$owned}" == "$deployed" || "$change" == 1 ]]; then printf '%s' "$given"; return 0; fi
  echo "deploy: the stack keeps its config history in $deployed, but this deploy would use ${given:-a new bucket}." >&2
  echo "deploy: set CONFIG_S3_URI=s3://$deployed/gateway.yaml in .env to keep it, or CONFIG_BUCKET_CHANGE=1 to move on purpose." >&2
  return 1
}
# describe-stacks failed: only "does not exist" means a first deploy. Any other failure (expired credentials,
# throttling, no permission) would hide which bucket the stack uses, so it stops the deploy.
stack_missing() { grep -q 'does not exist' <<<"$1"; }
# Tests load only the functions above (test/deploy-config-bucket.test.sh).
[[ "${DEPLOY_SH_LIB_ONLY:-}" == 1 ]] && return 0

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

[[ -f .env ]] || { echo "deploy: copy .env.example to .env and fill it in" >&2; exit 1; }
# Via a temp file, not `source <(...)`: macOS's bash 3.2 sometimes reads the process substitution before it's
# written and silently loads nothing.
ENV_TMP="$(mktemp)"; grep -E '^[A-Z0-9_]+=' .env | sed 's/[[:space:]]*#.*$//' > "$ENV_TMP"
set -a; # shellcheck disable=SC1090
source "$ENV_TMP"; set +a; rm -f "$ENV_TMP"
: "${GATEWAY_PUBLIC_URL:?}"; : "${COGNITO_USER_POOL_ID:?}"
# The one console admin. Every deploy makes this person the only admin (others in the admin group are removed).
: "${CONSOLE_ADMIN_EMAIL:?set CONSOLE_ADMIN_EMAIL in .env to the email of the admin}"
AWS_REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION CDK_DEFAULT_REGION="$AWS_REGION"
[[ -n "${AWS_PROFILE:-}" ]] && export AWS_PROFILE

CDK_DEFAULT_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"; export CDK_DEFAULT_ACCOUNT
COGNITO_DOMAIN="${COGNITO_DOMAIN:-$(aws cognito-idp describe-user-pool --user-pool-id "$COGNITO_USER_POOL_ID" --query 'UserPool.Domain' --output text)}"
[[ -n "$COGNITO_DOMAIN" && "$COGNITO_DOMAIN" != "None" ]] || { echo "deploy: the Cognito pool has no Hosted UI domain; set COGNITO_DOMAIN" >&2; exit 1; }

CONFIG_FILE="${GATEWAY_CONFIG_FILE:-../claude-apps-gateway/cdk/gateway.yaml}"
[[ "$CONFIG_FILE" = /* ]] || CONFIG_FILE="$ROOT/$CONFIG_FILE"
[[ -f "$CONFIG_FILE" ]] || { echo "deploy: stamped gateway.yaml not found at $CONFIG_FILE (run stamp-config.sh in claude-apps-gateway first)" >&2; exit 1; }

STACK="${CONSOLE_STACK_NAME:-ClaudeConsoleStack}"
# Existing versioned bucket for config history (CONFIG_S3_URI=s3://<bucket>/gateway.yaml). Imported, not created.
CONFIG_BUCKET_NAME=""
if [[ -n "${CONFIG_S3_URI:-}" ]]; then
  CONFIG_BUCKET_NAME="$(sed -E 's#^s3://([^/]+)/.*$#\1#' <<<"$CONFIG_S3_URI")"
  aws s3api get-bucket-versioning --bucket "$CONFIG_BUCKET_NAME" --query Status --output text | grep -q Enabled \
    || { echo "deploy: $CONFIG_BUCKET_NAME must have versioning enabled (config history)" >&2; exit 1; }
fi
# Keep the config bucket the stack already uses (config_bucket_choice above).
STACK_ERR="$(mktemp)"; DEPLOYED_BUCKET=""; OWNED_BUCKET=""
if STACK_JSON="$(aws cloudformation describe-stacks --stack-name "$STACK" --output json 2>"$STACK_ERR")"; then
  DEPLOYED_BUCKET="$(python3 -c 'import json,sys; o={x["OutputKey"]: x["OutputValue"] for x in json.loads(sys.argv[1])["Stacks"][0].get("Outputs") or []}; print(o.get("ConfigBucketName", ""))' "$STACK_JSON")"
  # The bucket the stack created itself, if any (list-stack-resources pages; describe-stack-resources stops at 100).
  OWNED_BUCKET="$(aws cloudformation list-stack-resources --stack-name "$STACK" --output text \
    --query "StackResourceSummaries[?ResourceType=='AWS::S3::Bucket' && starts_with(LogicalResourceId, 'ConfigBucket')].PhysicalResourceId | [0]")"
  [[ "$OWNED_BUCKET" == None ]] && OWNED_BUCKET=""
elif ! stack_missing "$(cat "$STACK_ERR")"; then
  echo "deploy: could not read $STACK: $(tail -1 "$STACK_ERR")" >&2; rm -f "$STACK_ERR"; exit 1
fi
rm -f "$STACK_ERR"
GIVEN_BUCKET="$CONFIG_BUCKET_NAME"
CONFIG_BUCKET_NAME="$(config_bucket_choice "$GIVEN_BUCKET" "$DEPLOYED_BUCKET" "$OWNED_BUCKET" "${CONFIG_BUCKET_CHANGE:-}")" || exit 1
if [[ -z "$GIVEN_BUCKET" && -n "$CONFIG_BUCKET_NAME" ]]; then
  echo "deploy: CONFIG_S3_URI is unset; keeping the config bucket $STACK already imports. Add to .env: CONFIG_S3_URI=s3://$CONFIG_BUCKET_NAME/gateway.yaml"
fi
# The gateway's image tag embeds the config hash; record it on the uploaded object so history can be audited by eye too.
IMAGE_TAG="$(aws ecs describe-services --cluster "${GATEWAY_NAME:-claude-gateway}" --services "${GATEWAY_NAME:-claude-gateway}" --query 'services[0].taskDefinition' --output text 2>/dev/null \
  | xargs -I{} aws ecs describe-task-definition --task-definition {} --query 'taskDefinition.containerDefinitions[?name==`web`].image | [0]' --output text 2>/dev/null | sed 's/.*://')"
echo "deploy: account $CDK_DEFAULT_ACCOUNT region $AWS_REGION stack $STACK${CONFIG_BUCKET_NAME:+ config-bucket $CONFIG_BUCKET_NAME}"

echo "deploy: [1/3] building web"
(cd web && npm ci --no-audit --no-fund >/dev/null && npm run build >/dev/null)
(cd api && npm ci --no-audit --no-fund >/dev/null)
(cd cdk && npm ci --no-audit --no-fund >/dev/null)

echo "deploy: [2/3] cdk deploy"
CTX=(-c "stackName=$STACK" -c "region=$AWS_REGION"
  -c "gatewayStackName=${GATEWAY_STACK_NAME:-ClaudeGatewayStack}" -c "gatewayName=${GATEWAY_NAME:-claude-gateway}"
  -c "gatewayPublicUrl=$GATEWAY_PUBLIC_URL" -c "gatewayVersion=${GATEWAY_VERSION:-}" -c "adminMtls=${CONSOLE_ADMIN_MTLS:-true}"
  -c "cognitoUserPoolId=$COGNITO_USER_POOL_ID" -c "cognitoDomain=$COGNITO_DOMAIN" -c "adminGroup=${COGNITO_ADMIN_GROUP:-console-admins}"
  -c "viewerGroup=${COGNITO_VIEWER_GROUP:-console-viewers}" -c "adminEmail=$CONSOLE_ADMIN_EMAIL"
  -c "configBucketName=$CONFIG_BUCKET_NAME"
  -c "domainName=${CONSOLE_DOMAIN_NAME:-}" -c "certArn=${CONSOLE_CERT_ARN:-}" -c "zoneId=${CONSOLE_ZONE_ID:-}" -c "zoneName=${CONSOLE_ZONE_NAME:-}"
  # Invite people from the console (Cognito AdminCreateUser on the gateway pool). Set CONSOLE_ONBOARDING=false to keep it read-only.
  -c "onboarding=${CONSOLE_ONBOARDING:-true}"
  # Managed editing: drafts + publish in the config bucket and a CodeBuild project that checks and builds images.
  -c "managedEditing=${CONSOLE_MANAGED_EDITING:-false}"
  # Tokens of each request on a person's page: Bedrock model invocation logging, metadata only,
  # on by default. One setting per account and Region: one that is already there is kept, never replaced (printed at
  # the end). The time makes every deploy check the setting again. See docs/user-guide/people.md.
  -c "invocationLogs=${CONSOLE_INVOCATION_LOGS:-true}" -c "invocationLogsCheck=$(date -u +%Y%m%dT%H%M%SZ)"
  # One fixed public IP for the API (VPC + NAT), so the gateway WAF can allow its admin API from the console only.
  -c "fixedEgress=${CONSOLE_FIXED_EGRESS:-false}"
  # Spend cap requests and approvals: every person in the pool can ask for more, admins decide.
  # Adds an Aurora Serverless v2 PostgreSQL database (pauses when idle) in the gateway's VPC. See docs/user-guide/spend-requests.md.
  -c "quotaRequests=${CONSOLE_QUOTA_REQUESTS:-false}" -c "quotaDbMaxAcu=${CONSOLE_QUOTA_DB_MAX_ACU:-}"
  # Monthly spend cap (USD) for people invited from the console, until changed there. "none" = no cap.
  -c "defaultMonthlyCapUsd=${CONSOLE_DEFAULT_MONTHLY_CAP_USD:-10}"
  -c "auditLogRetentionDays=${CONSOLE_AUDIT_LOG_RETENTION_DAYS:-365}"
  # Console sign-in: sign out after this many idle minutes, and require a new sign-in after this many hours.
  -c "sessionIdleMinutes=${CONSOLE_SESSION_IDLE_MINUTES:-60}" -c "sessionMaxHours=${CONSOLE_SESSION_MAX_HOURS:-12}")
# An internal gateway (CONNECTIVITY=internal) answers only inside its VPC, so the API runs there:
# in the gateway's private subnets, with the security group the gateway admits on 8443. The gateway stack outputs all
# three. An internet-facing gateway has no Connectivity output and the API stays outside any VPC. A failed read stops the
# deploy rather than reading as "internet-facing", which would move the API out of an internal gateway's VPC.
GW_STACK="${GATEWAY_STACK_NAME:-ClaudeGatewayStack}"
GW_OUTPUTS="$(aws cloudformation describe-stacks --stack-name "$GW_STACK" --query 'Stacks[0].Outputs' --output json)" \
  || { echo "deploy: could not read the outputs of $GW_STACK" >&2; exit 1; }
gw_out() { python3 -c 'import json,sys; print({o["OutputKey"]: o["OutputValue"] for o in json.loads(sys.argv[1]) or []}.get(sys.argv[2], ""))' "$GW_OUTPUTS" "$1"; }
if [[ "$(gw_out Connectivity)" == internal ]]; then
  [[ "${CONSOLE_FIXED_EGRESS:-false}" != true ]] \
    || { echo "deploy: CONSOLE_FIXED_EGRESS is for an internet-facing gateway; $GW_STACK is internal, so the API runs in its VPC. Unset it." >&2; exit 1; }
  CTX+=(-c "gatewayVpcId=$(gw_out VpcId)" -c "gatewaySubnetIds=$(gw_out PrivateSubnetIds)" -c "gatewaySecurityGroupId=$(gw_out ConsoleSecurityGroupId)")
  echo "deploy: $GW_STACK is internal: the API runs in its private subnets"
elif [[ "${CONSOLE_QUOTA_REQUESTS:-false}" == true && -n "${CONSOLE_GATEWAY_VPC_ID:-}" ]]; then
  # The quota database goes in the gateway's VPC; without this it's found by the gateway stack's tag.
  CTX+=(-c "gatewayVpcId=$CONSOLE_GATEWAY_VPC_ID")
fi
# The admin seat's invitation token before this deploy (see "The admin's invitation" below). Absent on a first deploy.
PREV_INVITE="$(aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='AdminInvitePending'].OutputValue | [0]" --output text 2>/dev/null || true)"
(cd cdk && npx cdk deploy "$STACK" --require-approval never "${CTX[@]}" --outputs-file "$ROOT/cdk/outputs.json")

out() { python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]].get(sys.argv[3],''))" "$ROOT/cdk/outputs.json" "$STACK" "$1"; }
BUCKET="$(out ConfigBucketName)"
URL="$(out ConsoleUrl)"
[[ -n "$BUCKET" && -n "$URL" ]] || { echo "deploy: cdk/outputs.json has no ConfigBucketName or ConsoleUrl for $STACK" >&2; exit 1; }

# The admin's invitation. When this deploy made someone admin who has no password yet and
# the pool doesn't have the console's CustomMessage trigger (a new pool), the admin seat created them without an
# email and reported a new AdminInvitePending token. Attach the branded emails and sign-in pages now, then send the
# invitation, so the first email they get is the branded one. CONSOLE_BRANDING=false skips the branding (the
# invitation still goes, in Cognito's default wording). A token seen before this deploy was handled by that deploy.
NEW_INVITE="$(out AdminInvitePending)"
# The admin seat stores the email lowercased and trimmed; match it.
ADMIN_EMAIL_LC="$(printf '%s' "$CONSOLE_ADMIN_EMAIL" | tr '[:upper:]' '[:lower:]' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
RESEND_CMD="aws cognito-idp admin-create-user --user-pool-id $COGNITO_USER_POOL_ID --username $ADMIN_EMAIL_LC --message-action RESEND --desired-delivery-mediums EMAIL"
BRANDED_NOW=""; INVITED_NOW=""
if [[ -n "$NEW_INVITE" && "$NEW_INVITE" != "none" && "$NEW_INVITE" != "$PREV_INVITE" ]]; then
  if [[ "${CONSOLE_BRANDING:-true}" != "false" ]]; then
    echo "deploy: [2/3] branding the pool's emails and sign-in pages before the admin's first invitation"
    if (cd api && node scripts/cognito-branding.mjs --apply); then BRANDED_NOW=1
    else echo "deploy: branding failed (see above), so the invitation goes in Cognito's default wording. Re-run the script later." >&2; fi
  fi
  if aws cognito-idp admin-create-user --user-pool-id "$COGNITO_USER_POOL_ID" --username "$ADMIN_EMAIL_LC" \
      --message-action RESEND --desired-delivery-mediums EMAIL >/dev/null; then
    echo "deploy: invitation sent to $ADMIN_EMAIL_LC"; INVITED_NOW=1
  else
    echo "deploy: couldn't send the admin's invitation (see above). Send it with:" >&2
    echo "  $RESEND_CMD" >&2
    exit 1
  fi
fi

echo "deploy: [3/3] uploading gateway.yaml → s3://$BUCKET/gateway.yaml${IMAGE_TAG:+ (image-tag=$IMAGE_TAG)}"
# Skip the upload when the latest version already has this content, so history only grows on real changes.
LOCAL_SHA="$(shasum -a 256 "$CONFIG_FILE" | cut -c1-64)"
REMOTE_SHA="$(aws s3 cp "s3://$BUCKET/gateway.yaml" - --only-show-errors 2>/dev/null | shasum -a 256 | cut -c1-64 || true)"
# A version published from the console (managed editing) must not be buried under a local file that lacks it.
REMOTE_PUBLISH="$(aws s3api head-object --bucket "$BUCKET" --key gateway.yaml --query 'Metadata."console-publish"' --output text 2>/dev/null || true)"
if [[ "$LOCAL_SHA" == "$REMOTE_SHA" ]]; then
  echo "deploy: unchanged (sha256 ${LOCAL_SHA:0:12}); not creating a new version"
elif [[ "$REMOTE_PUBLISH" == "1" && "${SKIP_CONSOLE_CONFIG_CHECK:-}" != "1" ]]; then
  echo "deploy: the latest saved gateway.yaml was published from the Admin Center and differs from $CONFIG_FILE; not uploading over it." >&2
  echo "deploy: run 'npm --prefix api run pull-config -- --apply' to bring it into the local files (or SKIP_CONSOLE_CONFIG_CHECK=1 to upload anyway)." >&2
else
  aws s3 cp "$CONFIG_FILE" "s3://$BUCKET/gateway.yaml" --only-show-errors ${IMAGE_TAG:+--metadata "image-tag=$IMAGE_TAG"}
fi

ADMIN_STATUS="$(aws cognito-idp admin-get-user --user-pool-id "$COGNITO_USER_POOL_ID" --username "$ADMIN_EMAIL_LC" \
  --query UserStatus --output text 2>/dev/null || true)"

cat <<EOF

Admin Center:  $URL
Setup page for invitees: $URL/connect
EOF
if [[ -n "$BRANDED_NOW" ]]; then
  echo "Branded emails + sign-in pages: applied in this deploy (backup of the pool's settings in .local/backups/)."
else
  cat <<EOF
Branded emails + sign-in pages (pool isn't in a stack; dry run first):
  (cd api && node scripts/cognito-branding.mjs)            # plan
  (cd api && node scripts/cognito-branding.mjs --apply)    # apply
EOF
fi
# What the invocation logging setting is now (absent with CONSOLE_INVOCATION_LOGS=false).
INV_STATUS="$(out InvocationLogging)"
case "$INV_STATUS" in
  on) echo "Bedrock invocation logging: on in $AWS_REGION, metadata only (tokens of each request on a person's page)" ;;
  kept:*) echo "Bedrock invocation logging: this account and Region already had a configuration, left as it is (${INV_STATUS#kept: })."
    echo "  A person's page shows no tokens until that one is turned off and the Admin Center is deployed again." ;;
  "") echo "Bedrock invocation logging: not managed (CONSOLE_INVOCATION_LOGS=false)" ;;
esac
echo "Admin: $CONSOLE_ADMIN_EMAIL (change CONSOLE_ADMIN_EMAIL and redeploy to move it)"
if [[ "$ADMIN_STATUS" == "FORCE_CHANGE_PASSWORD" && -z "$INVITED_NOW" ]]; then
  echo "  hasn't signed in yet. To send a new invitation (it replaces the temporary password):"
  echo "  $RESEND_CMD"
fi
echo "View-only access: grant it from the Admin Center, on the person's page under People."

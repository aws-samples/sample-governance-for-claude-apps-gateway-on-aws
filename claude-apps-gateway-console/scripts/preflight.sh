#!/usr/bin/env bash
# preflight.sh — checks everything ./scripts/deploy.sh needs, before it creates anything.
#
# Read-only: every AWS call is a describe/get. Nothing is created, changed or deleted.
# Exits 0 when the deploy can proceed, 1 when a required check failed.
#
# Usage: ./scripts/preflight.sh
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

[[ -f .env ]] || { echo "preflight: no .env — copy .env.example to .env and fill it in" >&2; exit 1; }
# Via a temp file, not process substitution: macOS bash 3.2 sometimes reads the latter before it is written.
ENV_TMP="$(mktemp)"; grep -E '^[A-Z0-9_]+=' .env | sed 's/[[:space:]]*#.*$//' > "$ENV_TMP"
set -a; # shellcheck disable=SC1090
source "$ENV_TMP"; set +a; rm -f "$ENV_TMP"

AWS_REGION="${AWS_REGION:-us-east-1}"; export AWS_REGION
[[ -n "${AWS_PROFILE:-}" ]] && export AWS_PROFILE
GATEWAY_STACK_NAME="${GATEWAY_STACK_NAME:-ClaudeGatewayStack}"
GATEWAY_NAME="${GATEWAY_NAME:-claude-gateway}"
CONFIG_FILE="${GATEWAY_CONFIG_FILE:-../claude-apps-gateway/cdk/gateway.yaml}"

FAIL=0
ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$1"; FAIL=1; }
note() { printf '  \033[33m–\033[0m %s\n' "$1"; }

echo "preflight: region $AWS_REGION${AWS_PROFILE:+ profile $AWS_PROFILE}"

echo "Toolchain"
NODE_V="$(node -v 2>/dev/null || true)"
[[ "$NODE_V" =~ ^v(2[0-9]|[3-9][0-9]) ]] && ok "Node $NODE_V" || bad "Node 20 or newer required (found ${NODE_V:-none})"
command -v aws >/dev/null && ok "AWS CLI $(aws --version 2>&1 | awk '{print $1}')" || bad "AWS CLI not on PATH"
CALLER="$(aws sts get-caller-identity --query Arn --output text 2>/dev/null || true)"
[[ -n "$CALLER" ]] && ok "credentials: $CALLER" || bad "no usable AWS credentials (set AWS_PROFILE or run aws configure)"

echo "Required settings in .env"
for v in GATEWAY_PUBLIC_URL COGNITO_USER_POOL_ID CONSOLE_ADMIN_EMAIL CONFIG_S3_URI; do
  [[ -n "${!v:-}" ]] && ok "$v set" || bad "$v is empty in .env"
done
[[ "${CONSOLE_ADMIN_EMAIL:-}" == *@*.* ]] || bad "CONSOLE_ADMIN_EMAIL does not look like an email address"

echo "The gateway"
STATUS="$(aws cloudformation describe-stacks --stack-name "$GATEWAY_STACK_NAME" \
  --query 'Stacks[0].StackStatus' --output text 2>/dev/null || true)"
[[ "$STATUS" == *COMPLETE ]] && ok "stack $GATEWAY_STACK_NAME is $STATUS" \
  || bad "stack $GATEWAY_STACK_NAME not found or not in a COMPLETE state (${STATUS:-absent})"
for out in AlbDnsName TaskRoleArn; do
  aws cloudformation describe-stacks --stack-name "$GATEWAY_STACK_NAME" \
    --query "Stacks[0].Outputs[?OutputKey=='$out'].OutputValue" --output text 2>/dev/null | grep -q . \
    && ok "stack output $out" || bad "stack output $out missing (is this the gateway stack?)"
done
RUNNING="$(aws ecs describe-services --cluster "$GATEWAY_NAME" --services "$GATEWAY_NAME" \
  --query 'services[0].runningCount' --output text 2>/dev/null || true)"
[[ "${RUNNING:-0}" =~ ^[0-9]+$ && "${RUNNING:-0}" -gt 0 ]] && ok "ECS service $GATEWAY_NAME: $RUNNING task(s) running" \
  || bad "ECS service $GATEWAY_NAME has no running task (cluster/service name comes from GATEWAY_NAME)"
aws logs describe-log-groups --log-group-name-prefix "/$GATEWAY_NAME/gateway" \
  --query 'logGroups[0].logGroupName' --output text 2>/dev/null | grep -q . \
  && ok "audit log group /$GATEWAY_NAME/gateway" || bad "log group /$GATEWAY_NAME/gateway not found"

echo "Identity"
DOMAIN="$(aws cognito-idp describe-user-pool --user-pool-id "${COGNITO_USER_POOL_ID:-none}" \
  --query 'UserPool.Domain' --output text 2>/dev/null || true)"
[[ -n "$DOMAIN" && "$DOMAIN" != None ]] && ok "Cognito Hosted UI domain: $DOMAIN" \
  || bad "pool ${COGNITO_USER_POOL_ID:-?} has no Hosted UI domain (create one, or set COGNITO_DOMAIN)"

echo "Configuration of record"
[[ "$CONFIG_FILE" = /* ]] || CONFIG_FILE="$PWD/$CONFIG_FILE"
[[ -f "$CONFIG_FILE" ]] && ok "stamped gateway.yaml at $CONFIG_FILE" \
  || bad "stamped gateway.yaml not found at $CONFIG_FILE (run the gateway's stamp-config.sh first)"
BUCKET="$(sed -E 's#^s3://([^/]+)/.*#\1#' <<<"${CONFIG_S3_URI:-}")"
if [[ -n "$BUCKET" ]]; then
  VERS="$(aws s3api get-bucket-versioning --bucket "$BUCKET" --query Status --output text 2>/dev/null || true)"
  [[ "$VERS" == Enabled ]] && ok "config bucket $BUCKET has versioning enabled" \
    || bad "config bucket $BUCKET missing, or versioning is '${VERS:-off}' (see README step 2)"
fi

echo "Deploy target"
aws cloudformation describe-stacks --stack-name CDKToolkit --query 'Stacks[0].StackStatus' --output text >/dev/null 2>&1 \
  && ok "CDK is bootstrapped in $AWS_REGION" || bad "CDK not bootstrapped in $AWS_REGION (npx cdk bootstrap)"

echo "Optional capabilities"
for s in admin-read-key admin-write-key admin-mtls-client; do
  if aws secretsmanager describe-secret --secret-id "$GATEWAY_NAME-$s" >/dev/null 2>&1; then
    ok "secret $GATEWAY_NAME-$s present"
  else
    note "$GATEWAY_NAME-$s absent — spend-limit pages will say so (see README §6)"
  fi
done
if aws cloudformation describe-stacks --stack-name "$GATEWAY_STACK_NAME" \
     --query "Stacks[0].Outputs[?OutputKey=='AdminApiUrl'].OutputValue" --output text 2>/dev/null | grep -q .; then
  ok "gateway exposes a mutual-TLS admin listener"
else
  note "no AdminApiUrl output — the gateway serves no mutual-TLS admin API; set CONSOLE_ADMIN_MTLS=false"
fi
# The exact name: a prefix match also finds other projects' groups (and the CLI prints "None").
aws logs describe-log-groups --log-group-name-prefix "aws-waf-logs-$GATEWAY_NAME" \
  --query "logGroups[?logGroupName=='aws-waf-logs-$GATEWAY_NAME'].logGroupName | [0]" --output text 2>/dev/null \
  | grep -qx "aws-waf-logs-$GATEWAY_NAME" \
  && ok "WAF log group present (edge requests available)" \
  || note "no WAF log group — the Logs page's edge source will be empty"

echo
if [[ "$FAIL" == 0 ]]; then
  echo "preflight: ready — run ./scripts/deploy.sh"
else
  echo "preflight: not ready — fix the ✗ items above" >&2
fi
exit "$FAIL"

#!/usr/bin/env bash
# Deploys or removes one opt-in add-on next to an existing Claude apps gateway. Nothing in ClaudeGatewayStack or
# ClaudeConsoleStack is modified; add-ons reach users only through policy entries published from the console.
#   scripts/deploy.sh websearch|guardrail [diff|deploy|destroy]     (default: diff)
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
ADDON="${1:-}"; ACTION="${2:-diff}"
case "$ADDON" in
  websearch) STACK=ClaudeAddonWebSearch ;;
  guardrail) STACK=ClaudeAddonGuardrail ;;
  *) echo "usage: scripts/deploy.sh websearch|guardrail [diff|deploy|destroy]" >&2; exit 2 ;;
esac
case "$ACTION" in diff|deploy|destroy) ;; *) echo "deploy: action must be diff, deploy or destroy" >&2; exit 2 ;; esac
[[ -f .env ]] || { echo "deploy: copy .env.example to .env and fill it in" >&2; exit 1; }
# Add-on settings given on the command line win over .env (GUARDRAIL_ENFORCE=true scripts/deploy.sh guardrail deploy).
OVERRIDES="$(env | grep -E '^(GUARDRAIL|WEBSEARCH)_[A-Z0-9_]+=' || true)"
# Via a temp file, not `source <(...)`: macOS's bash 3.2 sometimes reads the process substitution before it's written.
ENV_TMP="$(mktemp)"; grep -E '^[A-Z0-9_]+=' .env | sed 's/[[:space:]]*#.*$//' > "$ENV_TMP"
set -a; # shellcheck disable=SC1090
source "$ENV_TMP"; set +a; rm -f "$ENV_TMP"
# shellcheck disable=SC2163  # kv is NAME=value: export it as an assignment, not by name
while IFS= read -r kv; do [[ -n "$kv" ]] && export "$kv"; done <<<"$OVERRIDES"
: "${COGNITO_USER_POOL_ID:?set COGNITO_USER_POOL_ID in .env to the Cognito pool of the gateway}"
AWS_REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION CDK_DEFAULT_REGION="$AWS_REGION"
[[ -n "${AWS_PROFILE:-}" ]] && export AWS_PROFILE
CDK_DEFAULT_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"; export CDK_DEFAULT_ACCOUNT
# websearchAllowedGroups: Cognito groups allowed to search (comma-separated); empty = anyone who can sign in to the gateway.
# websearchCallbackPort: loopback port for the OAuth redirect on users' machines (registered on the add-on's Cognito client).
# websearchExcludeDomains: comma-separated root domains never returned in search results.
CTX=(-c "region=$AWS_REGION" -c "cognitoUserPoolId=$COGNITO_USER_POOL_ID"
  -c "websearchAllowedGroups=${WEBSEARCH_ALLOWED_GROUPS:-}"
  -c "websearchCallbackPort=${WEBSEARCH_CALLBACK_PORT:-53280}"
  -c "websearchExcludeDomains=${WEBSEARCH_EXCLUDE_DOMAINS:-}")
# Guardrail models (GUARDRAIL_SCOPE). Account-level enforcement checks every call to these models in the account,
# whoever makes it, and a caller without bedrock:ApplyGuardrail on the guardrail gets AccessDenied.
#   gateway (default): the Claude models the gateway serves, from its saved gateway.yaml: the console's config bucket
#                      (the latest version and the one the running gateway was built from), GATEWAY_CONFIG=<file|s3://…>,…
#                      or ../claude-apps-gateway/cdk/gateway.yaml. Other Claude callers in the account are left alone.
#   all:               every Anthropic model in the region.
# GUARDRAIL_MODELS=<id,…> sets the list outright. Re-run this deploy after adding a model to the gateway's catalog.
sha_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -c1-64; else shasum -a 256 "$1" | cut -c1-64; fi; }
all_claude() { aws bedrock list-foundation-models --by-provider anthropic --region "$AWS_REGION" --query 'modelSummaries[].modelId' --output text | tr '\t' '\n' | grep -v '^None$' | sort -u | paste -sd, -; }
gateway_models() {
  local tmp="$1" configs=() bucket tag sha12 v n=0 src
  if [[ -n "${GATEWAY_CONFIG:-}" ]]; then
    IFS=',' read -r -a srcs <<<"$GATEWAY_CONFIG"
    for src in "${srcs[@]}"; do
      n=$((n + 1))
      if [[ "$src" == s3://* ]]; then aws s3 cp --quiet "$src" "$tmp/config$n.yaml" || return 1; configs+=("$tmp/config$n.yaml")
      else [[ -f "$src" ]] || { echo "deploy: GATEWAY_CONFIG: no file $src" >&2; return 1; }; configs+=("$src"); fi
    done
    echo "deploy: gateway models from GATEWAY_CONFIG" >&2
  else
    bucket="$(aws cloudformation describe-stacks --stack-name "${CONSOLE_STACK_NAME:-ClaudeConsoleStack}" --query "Stacks[0].Outputs[?OutputKey=='ConfigBucketName'].OutputValue" --output text 2>/dev/null || true)"
    if [[ -n "$bucket" && "$bucket" != None ]]; then
      aws s3api get-object --bucket "$bucket" --key gateway.yaml "$tmp/latest.yaml" >/dev/null || return 1
      configs+=("$tmp/latest.yaml")
      # The running gateway's config: the saved version whose SHA-256 starts with the image tag's suffix (<version>-<sha12>).
      tag="$(aws cloudformation describe-stacks --stack-name "${GATEWAY_STACK_NAME:-ClaudeGatewayStack}" --query "Stacks[0].Parameters[?ParameterKey=='ImageTag'].ParameterValue" --output text 2>/dev/null || true)"
      [[ "$tag" =~ -[0-9a-f]{12}$ ]] || { echo "deploy: can't read the running gateway's image tag from ${GATEWAY_STACK_NAME:-ClaudeGatewayStack} (got '$tag'); set GATEWAY_CONFIG" >&2; return 1; }
      sha12="${tag##*-}"
      if [[ "$(sha_of "$tmp/latest.yaml" | cut -c1-12)" != "$sha12" ]]; then
        for v in $(aws s3api list-object-versions --bucket "$bucket" --prefix gateway.yaml --query 'Versions[?Key==`gateway.yaml`].VersionId' --output text); do
          aws s3api get-object --bucket "$bucket" --key gateway.yaml --version-id "$v" "$tmp/v.yaml" >/dev/null || return 1
          if [[ "$(sha_of "$tmp/v.yaml" | cut -c1-12)" == "$sha12" ]]; then mv "$tmp/v.yaml" "$tmp/running.yaml"; configs+=("$tmp/running.yaml"); break; fi
        done
        [[ -f "$tmp/running.yaml" ]] || { echo "deploy: the running gateway ($tag) wasn't built from a saved version of s3://$bucket/gateway.yaml; set GATEWAY_CONFIG to its gateway.yaml" >&2; return 1; }
      fi
      echo "deploy: gateway models from s3://$bucket/gateway.yaml (latest version and the running gateway's, $tag)" >&2
    elif [[ -f "$ROOT/../claude-apps-gateway/cdk/gateway.yaml" ]]; then
      configs+=("$ROOT/../claude-apps-gateway/cdk/gateway.yaml")
      echo "deploy: gateway models from ../claude-apps-gateway/cdk/gateway.yaml" >&2
    else
      echo "deploy: can't find the gateway's gateway.yaml: set GATEWAY_CONFIG, or GUARDRAIL_SCOPE=all" >&2; return 1
    fi
  fi
  (cd "$ROOT/cdk" && node_modules/.bin/ts-node --prefer-ts-exts bin/gateway-models.ts "${configs[@]}") >"$tmp/targets.tsv" || return 1
  # The gateway's built-in models and unmapped catalog entries aren't in the config: cover every Claude model instead.
  if grep -q $'^auto_include\ttrue$' "$tmp/targets.tsv"; then echo "deploy: the gateway also serves its built-in models (auto_include_builtin_models isn't false), which gateway.yaml doesn't list: enforcing on every Claude model" >&2; echo ALL; return 0; fi
  if grep -q '^unmapped' "$tmp/targets.tsv"; then echo "deploy: catalog models without upstream_model ($(grep '^unmapped' "$tmp/targets.tsv" | cut -f2 | paste -sd, -)): enforcing on every Claude model" >&2; echo ALL; return 0; fi
  : >"$tmp/models.txt"
  while IFS=$'\t' read -r kind region what value model; do
    [[ "$kind" == target ]] || continue
    [[ "$region" == "$AWS_REGION" ]] || echo "deploy: WARNING $model goes to Bedrock in $region, but this guardrail is enforced in $AWS_REGION only, so those calls aren't checked (deploy the add-on with AWS_REGION=$region too)" >&2
    case "$what" in
      foundation) echo "$value" >>"$tmp/models.txt" ;;
      profile) aws bedrock get-inference-profile --region "$region" --inference-profile-identifier "$value" --query 'models[].modelArn' --output text | tr '\t' '\n' | sed -E 's#^.*foundation-model/##' >>"$tmp/models.txt" || return 1 ;;
      *) echo "deploy: $model ($value) isn't a Claude model on Bedrock; not covered" >&2 ;;
    esac
  done <"$tmp/targets.tsv"
  grep '^anthropic\.' "$tmp/models.txt" | sort -u | paste -sd, -
}
if [[ "$ADDON" == guardrail ]]; then
  (cd cdk && npm ci --no-audit --no-fund >/dev/null)
  GUARDRAIL_SCOPE="$(tr '[:upper:]' '[:lower:]' <<<"${GUARDRAIL_SCOPE:-gateway}")"
  case "$GUARDRAIL_SCOPE" in gateway|all) ;; *) echo "deploy: GUARDRAIL_SCOPE must be gateway or all" >&2; exit 2 ;; esac
  if [[ -n "${GUARDRAIL_MODELS:-}" ]]; then MODELS="$GUARDRAIL_MODELS"; SCOPE=list
  elif [[ "$GUARDRAIL_SCOPE" == all ]]; then MODELS="$(all_claude)"; SCOPE=all
  else
    GM_TMP="$(mktemp -d)"
    MODELS="$(gateway_models "$GM_TMP")" || { rm -rf "$GM_TMP"; echo "deploy: couldn't read the gateway's models (see above)" >&2; exit 1; }
    rm -rf "$GM_TMP"
    if [[ "$MODELS" == ALL ]]; then MODELS="$(all_claude)"; SCOPE=all; else SCOPE=gateway; fi
  fi
  [[ -n "$MODELS" ]] || { echo "deploy: no Claude models to enforce the guardrail on" >&2; exit 1; }
  echo "deploy: guardrail enforced on $(tr ',' '\n' <<<"$MODELS" | wc -l | tr -d ' ') Claude models ($SCOPE): $MODELS"
  # Roles that call Claude and get ApplyGuardrail: the gateway task role and the console API role unless GUARDRAIL_CALLER_ROLES lists them.
  if [[ -z "${GUARDRAIL_CALLER_ROLES:-}" ]]; then
    GW_ROLE="$(aws cloudformation describe-stacks --stack-name "${GATEWAY_STACK_NAME:-ClaudeGatewayStack}" --query "Stacks[0].Outputs[?OutputKey=='TaskRoleArn'].OutputValue" --output text)"
    CONSOLE_FN="$(aws cloudformation describe-stacks --stack-name "${CONSOLE_STACK_NAME:-ClaudeConsoleStack}" --query "Stacks[0].Outputs[?OutputKey=='ApiFunctionName'].OutputValue" --output text 2>/dev/null || true)"
    CONSOLE_ROLE=""; [[ -n "$CONSOLE_FN" && "$CONSOLE_FN" != None ]] && CONSOLE_ROLE="$(aws lambda get-function-configuration --function-name "$CONSOLE_FN" --query Role --output text)"
    GUARDRAIL_CALLER_ROLES="$GW_ROLE${CONSOLE_ROLE:+,$CONSOLE_ROLE}"
  fi
  echo "deploy: ApplyGuardrail granted to $GUARDRAIL_CALLER_ROLES"
  CTX+=(-c "guardrailCallerRoles=$GUARDRAIL_CALLER_ROLES")
  CTX+=(-c "guardrailModels=$MODELS" -c "guardrailPiiTypes=${GUARDRAIL_PII_TYPES:-}" -c "guardrailMbi=${GUARDRAIL_MBI:-true}"
    -c "guardrailRegexes=${GUARDRAIL_REGEXES:-}" -c "guardrailBlockedInput=${GUARDRAIL_BLOCKED_INPUT:-}" -c "guardrailBlockedOutput=${GUARDRAIL_BLOCKED_OUTPUT:-}" -c "guardrailEnforce=${GUARDRAIL_ENFORCE:-false}")
  # Safeguard tier of the denied topics: STANDARD (default; cross-Region inference through the Region's guardrail
  # profile, inside one geography) or CLASSIC (stays in the Region; its topic check fails on prompts over 200 text units).
  GUARDRAIL_TIER="$(tr '[:lower:]' '[:upper:]' <<<"${GUARDRAIL_TIER:-STANDARD}")"
  case "$GUARDRAIL_TIER" in STANDARD|CLASSIC) ;; *) echo "deploy: GUARDRAIL_TIER must be STANDARD or CLASSIC" >&2; exit 2 ;; esac
  echo "deploy: denied topics on the $GUARDRAIL_TIER tier${GUARDRAIL_PROFILE:+ via $GUARDRAIL_PROFILE}"
  CTX+=(-c "guardrailTier=$GUARDRAIL_TIER" -c "guardrailProfile=${GUARDRAIL_PROFILE:-}" -c "guardrailScope=$SCOPE")
fi
echo "deploy: $ACTION $STACK in $CDK_DEFAULT_ACCOUNT/$AWS_REGION"
[[ "$ADDON" == guardrail ]] || (cd cdk && npm ci --no-audit --no-fund >/dev/null)
cd cdk
if [[ "$ACTION" == diff ]]; then
  npx cdk diff "$STACK" "${CTX[@]}"
elif [[ "$ACTION" == deploy ]]; then
  npx cdk deploy "$STACK" --require-approval never "${CTX[@]}" --outputs-file "$ROOT/cdk/outputs.json"
else
  [[ "$ADDON" == websearch ]] && echo "deploy: first remove the add-on server from every policy in the Admin Center, or clients keep a dead entry"
  [[ "$ADDON" == guardrail ]] && echo "deploy: destroying removes enforcement; Claude calls in this account run without the guardrail afterwards"
  npx cdk destroy "$STACK" "${CTX[@]}"
fi

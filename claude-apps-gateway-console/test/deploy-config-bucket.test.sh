#!/usr/bin/env bash
# Tests for scripts/deploy.sh's config bucket choice (DEPLOY_SH_LIB_ONLY=1 gate).
# Self-contained (no bats): plain bash assertions, no AWS account, no network.
#   ./test/deploy-config-bucket.test.sh
# The config history (every saved gateway.yaml version) lives in the config bucket, so a redeploy must never move the
# Admin Center to another bucket by accident:
#   - config_bucket_choice: keep the bucket the stack uses; a different one only with CONFIG_BUCKET_CHANGE=1
#   - stack_missing:        only "does not exist" reads as a first deploy; any other failure stops the deploy
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; [[ -n "${2:-}" ]] && echo "         $2"; }
# shellcheck disable=SC1091
DEPLOY_SH_LIB_ONLY=1 source "$ROOT/scripts/deploy.sh" || { echo "FATAL: could not source scripts/deploy.sh"; exit 1; }
set +e
echo "deploy-config-bucket.test.sh"

IMPORTED=claude-gateway-console-config-111111111111 OWN=claudeconsolestack-configbucket2112c5ec-abc OTHER=other-config-bucket
# expect <label> <want rc> <want stdout> <given> <deployed> <owned> <change>
expect() {
  local label="$1" rc_want="$2" out_want="$3" out rc
  out="$(config_bucket_choice "$4" "$5" "$6" "$7" 2>/dev/null)"; rc=$?
  if [[ "$rc" == "$rc_want" && "$out" == "$out_want" ]]; then pass "$label"; else fail "$label" "got rc=$rc out='$out', want rc=$rc_want out='$out_want'"; fi
}
expect 'first deploy, CONFIG_S3_URI set: import it'                       0 "$IMPORTED" "$IMPORTED" ''          ''     ''
expect 'first deploy, CONFIG_S3_URI unset: the stack creates its own'      0 ''          ''          ''          ''     ''
expect 'imported before, CONFIG_S3_URI unset: keep the imported bucket'    0 "$IMPORTED" ''          "$IMPORTED" ''     ''
expect 'imported before, same CONFIG_S3_URI: keep it'                      0 "$IMPORTED" "$IMPORTED" "$IMPORTED" ''     ''
expect 'imported before, another CONFIG_S3_URI: refuse'                    1 ''          "$OTHER"    "$IMPORTED" ''     ''
expect '… unless CONFIG_BUCKET_CHANGE=1'                                   0 "$OTHER"    "$OTHER"    "$IMPORTED" ''     1
expect 'own bucket, CONFIG_S3_URI unset: keep the own bucket'              0 ''          ''          "$OWN"      "$OWN" ''
expect 'own bucket, CONFIG_S3_URI names another bucket: refuse'            1 ''          "$IMPORTED" "$OWN"      "$OWN" ''
expect '… unless CONFIG_BUCKET_CHANGE=1'                                   0 "$IMPORTED" "$IMPORTED" "$OWN"      "$OWN" 1
expect 'own bucket, CONFIG_S3_URI names that same bucket: allowed'         0 "$OWN"      "$OWN"      "$OWN"      "$OWN" ''
msg="$(config_bucket_choice '' "$IMPORTED" '' '' 2>&1 >/dev/null)"
[[ -z "$msg" ]] && pass 'keeping the imported bucket prints nothing on stderr' || fail 'keeping the imported bucket prints nothing on stderr' "$msg"
msg="$(config_bucket_choice "$OTHER" "$IMPORTED" '' '' 2>&1 >/dev/null)"
[[ "$msg" == *"CONFIG_S3_URI=s3://$IMPORTED/gateway.yaml"* && "$msg" == *CONFIG_BUCKET_CHANGE=1* ]] \
  && pass 'the refusal names the bucket to keep and the override' || fail 'the refusal names the bucket to keep and the override' "$msg"

stack_missing 'An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id ClaudeConsoleStack does not exist' \
  && pass 'stack_missing: ValidationError does-not-exist is a first deploy' || fail 'stack_missing: ValidationError does-not-exist is a first deploy'
for err in \
  'An error occurred (ExpiredToken) when calling the DescribeStacks operation: The security token included in the request is expired' \
  'An error occurred (Throttling) when calling the DescribeStacks operation: Rate exceeded' \
  'An error occurred (AccessDenied) when calling the DescribeStacks operation: not authorized' \
  'Could not connect to the endpoint URL: "https://cloudformation.us-east-1.amazonaws.com/"' \
  ''
do
  label="${err:0:46}"; label="${label:-<empty stderr>}"
  stack_missing "$err" && fail "stack_missing stops on: $label" || pass "stack_missing stops on: $label"
done

echo "$PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]

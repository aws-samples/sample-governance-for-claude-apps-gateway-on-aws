#!/usr/bin/env bash
# harden-cognito.sh — require MFA (TOTP authenticator app) on the gateway's Cognito user pool once the gateway is
# reachable from the internet, so a stolen password alone no longer signs anyone in. The pool is created outside
# this CDK app, so this is an API call, not a stack change.
#
# Uses only SetUserPoolMfaConfig, which changes MFA and nothing else. Deliberately NOT UpdateUserPool: that call
# resets every setting you don't pass back to its default (it could silently re-enable self sign-up), so turn on
# deletion protection in the Cognito console instead (User pool → Settings → Deletion protection).
#
# MFA required affects every user at their next sign-in: Cognito's sign-in page asks each one to set up an
# authenticator app before it lets them through. New users see the same step on their first sign-in.
#
# Dry run by default. Usage: USER_POOL_ID=us-east-1_xxx [AWS_PROFILE=…] [AWS_REGION=us-east-1] ./scripts/harden-cognito.sh [--apply]
set -euo pipefail
: "${USER_POOL_ID:?set USER_POOL_ID}"
REGION="${AWS_REGION:-us-east-1}"
APPLY=false; [[ "${1:-}" == "--apply" ]] && APPLY=true

state() {
  local mfa totp del
  mfa="$(aws cognito-idp get-user-pool-mfa-config --region "$REGION" --user-pool-id "$USER_POOL_ID" --query 'MfaConfiguration' --output text)"
  totp="$(aws cognito-idp get-user-pool-mfa-config --region "$REGION" --user-pool-id "$USER_POOL_ID" --query 'SoftwareTokenMfaConfiguration.Enabled' --output text)"
  del="$(aws cognito-idp describe-user-pool --region "$REGION" --user-pool-id "$USER_POOL_ID" --query 'UserPool.DeletionProtection' --output text)"
  echo "$mfa $totp $del"
}
read -r MFA TOTP DEL <<<"$(state)"
echo "pool $USER_POOL_ID ($REGION): MFA=$MFA, TOTP=$TOTP, deletion protection=$DEL"
[[ "$DEL" != "ACTIVE" ]] && echo "  note: turn on deletion protection in the Cognito console (not changed here)."
if [[ "$MFA" == "ON" && "$TOTP" == "True" ]]; then echo "MFA already required with TOTP; nothing to do."; exit 0; fi
echo "→ set MFA required with TOTP (authenticator app)"
if ! $APPLY; then echo "(dry run — re-run with --apply to change)"; exit 0; fi
aws cognito-idp set-user-pool-mfa-config --region "$REGION" --user-pool-id "$USER_POOL_ID" \
  --software-token-mfa-configuration Enabled=true --mfa-configuration ON >/dev/null
read -r MFA TOTP DEL <<<"$(state)"
echo "now: MFA=$MFA, TOTP=$TOTP"

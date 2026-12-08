#!/usr/bin/env bash
# Tests for stamp-config.sh — the template-stamping step shared by setup.sh and
# the CDK build. Self-contained (no bats / no pip): plain bash assertions plus a
# tiny Python YAML parse. Run from anywhere:
#   ./test/stamp-config.test.sh
#
# Covers: placeholder substitution, the REPLACE_ME/unstamped-placeholder guard,
# and the Google- and Cognito-issuer oidc-block auto-injection (and its absence for others).

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAMP="${REPO_ROOT}/cdk/scripts/stamp-config.sh"
# The script defaults TEMPLATE to ./gateway.yaml.template (CWD-relative), so pin
# it to the tracked template regardless of where the tests are run from.
export TEMPLATE="${REPO_ROOT}/cdk/gateway.yaml.template"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; [[ -n "${2:-}" ]] && echo "         $2"; }

# Run stamp-config.sh with a given issuer; echo the output path (or empty on fail).
# Usage: run_stamp <issuer> <out>
run_stamp() {
  local issuer="$1" out="$2"
  PUBLIC_URL=https://gw.example.com AWS_REGION=us-east-1 OIDC_ISSUER="${issuer}" \
    OIDC_CLIENT_ID=abc OIDC_CLIENT_SECRET=x ALLOWED_EMAIL_DOMAINS=example.com ALLOW_CIDR=203.0.113.0/24 \
    OUT="${out}" "${STAMP}" >/dev/null 2>&1
}

TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

echo "stamp-config.test.sh"

# ── 1. A non-Google issuer stamps cleanly, valid YAML, no scopes key ──────────
if run_stamp "https://example.okta.com" "${TMP}/okta.yaml"; then
  pass "okta issuer stamps successfully"
else
  fail "okta issuer stamps successfully" "stamp-config exited non-zero"
fi

if grep -q '@@' "${TMP}/okta.yaml" 2>/dev/null; then
  fail "no unstamped placeholder remains (okta)" "$(grep -n '@@' "${TMP}/okta.yaml")"
else
  pass "no unstamped placeholder remains (okta)"
fi

if python3 -c 'import yaml,sys; yaml.safe_load(open(sys.argv[1]))' "${TMP}/okta.yaml" 2>/dev/null; then
  pass "okta output is valid YAML"
else
  fail "okta output is valid YAML"
fi

if python3 -c 'import yaml,sys; d=yaml.safe_load(open(sys.argv[1])); sys.exit(0 if "scopes" not in d["oidc"] else 1)' "${TMP}/okta.yaml" 2>/dev/null; then
  pass "okta output has NO scopes key (keeps gateway defaults)"
else
  fail "okta output has NO scopes key (keeps gateway defaults)"
fi

# ── 2. Google issuer injects the scope + extra_auth_params block ──────────────
if run_stamp "https://accounts.google.com" "${TMP}/google.yaml"; then
  pass "google issuer stamps successfully"
else
  fail "google issuer stamps successfully" "stamp-config exited non-zero"
fi

if python3 - "${TMP}/google.yaml" <<'PY' 2>/dev/null
import yaml, sys
d = yaml.safe_load(open(sys.argv[1]))
o = d["oidc"]
assert o.get("scopes") == ["openid", "profile", "email"], o.get("scopes")
assert o.get("extra_auth_params") == {"access_type": "offline", "prompt": "consent"}, o.get("extra_auth_params")
PY
then
  pass "google output has correct scopes + extra_auth_params"
else
  fail "google output has correct scopes + extra_auth_params"
fi

# ── 3. Google detection matches a trailing-slash issuer too ───────────────────
if run_stamp "https://accounts.google.com/" "${TMP}/google2.yaml" \
  && python3 -c 'import yaml,sys; d=yaml.safe_load(open(sys.argv[1])); sys.exit(0 if d["oidc"].get("scopes")==["openid","profile","email"] else 1)' "${TMP}/google2.yaml" 2>/dev/null; then
  pass "google issuer with trailing slash still injects the block"
else
  fail "google issuer with trailing slash still injects the block"
fi

# ── 4. A Google-substring-but-not-Google issuer does NOT trigger injection ────
# (guards the anchored regex — e.g. a self-hosted host containing the string)
if run_stamp "https://accounts.google.com.evil.example" "${TMP}/notgoogle.yaml" \
  && python3 -c 'import yaml,sys; d=yaml.safe_load(open(sys.argv[1])); sys.exit(0 if "scopes" not in d["oidc"] else 1)' "${TMP}/notgoogle.yaml" 2>/dev/null; then
  pass "look-alike issuer does NOT trigger Google injection"
else
  fail "look-alike issuer does NOT trigger Google injection"
fi

# ── 4b. Cognito issuer stamps its scopes + groups claim ─
if run_stamp "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_EXAMPLE12" "${TMP}/cognito.yaml" \
  && python3 - "${TMP}/cognito.yaml" <<'PY' 2>/dev/null
import yaml, sys
o = yaml.safe_load(open(sys.argv[1]))["oidc"]
assert o.get("scopes") == ["openid", "email", "profile"], o.get("scopes")
assert o.get("groups_claim") == "cognito:groups", o.get("groups_claim")
assert "extra_auth_params" not in o
PY
then
  pass "cognito issuer stamps scopes + cognito:groups claim"
else
  fail "cognito issuer stamps scopes + cognito:groups claim"
fi

if python3 -c 'import yaml,sys; d=yaml.safe_load(open(sys.argv[1])); sys.exit(0 if "groups_claim" not in d["oidc"] else 1)' "${TMP}/okta.yaml" 2>/dev/null; then
  pass "okta output has NO groups_claim (keeps the gateway default)"
else
  fail "okta output has NO groups_claim (keeps the gateway default)"
fi

if run_stamp "https://cognito-idp.us-east-1.amazonaws.com.evil.example/us-east-1_EXAMPLE12" "${TMP}/notcognito.yaml" \
  && python3 -c 'import yaml,sys; d=yaml.safe_load(open(sys.argv[1])); sys.exit(0 if "scopes" not in d["oidc"] and "groups_claim" not in d["oidc"] else 1)' "${TMP}/notcognito.yaml" 2>/dev/null; then
  pass "look-alike Cognito host does NOT trigger Cognito injection"
else
  fail "look-alike Cognito host does NOT trigger Cognito injection"
fi

# PyYAML keeps the last of two duplicate keys silently; the gateway's parser may not.
# Count raw `scopes:` lines in the oidc block so a second hard-coded one can't hide.
dupes=0
for f in google cognito; do
  n="$(awk '/^oidc:/{o=1;next} /^[^ #]/{o=0} o && /^  scopes:/{c++} END{print c+0}' "${TMP}/${f}.yaml" 2>/dev/null)"
  [[ "$n" == "1" ]] || dupes=$((dupes + 1))
done
if [[ "$dupes" -eq 0 ]]; then
  pass "exactly one oidc.scopes key (google, cognito)"
else
  fail "exactly one oidc.scopes key (google, cognito)"
fi

# ── 5. The REPLACE_ME / missing-input guard: a missing required var fails ─────
if PUBLIC_URL=https://gw.example.com AWS_REGION=us-east-1 \
   OIDC_CLIENT_ID=abc ALLOWED_EMAIL_DOMAINS=example.com \
   OUT="${TMP}/nope.yaml" "${STAMP}" >/dev/null 2>&1; then
  fail "missing OIDC_ISSUER fails loudly" "expected non-zero exit"
else
  pass "missing OIDC_ISSUER fails loudly"
fi

# ── 6. ALLOW_CIDR lists and the stamped VPC range ─────
# The allow_cidrs items and the trusted_proxies item of a stamped file, one per line.
allow_items() { awk '/^  allow_cidrs:/{a=1;next} a && /^    - /{print $2;next} {a=0}' "$1"; }
proxy_items() { awk '/^  trusted_proxies:/{t=1;next} t && /^    - /{print $2;next} {t=0}' "$1"; }
stamp_with() {  # <out> <ALLOW_CIDR> [VPC_CIDR]
  PUBLIC_URL=https://gw.example.com AWS_REGION=us-east-1 OIDC_ISSUER=https://idp.example.com/ \
    OIDC_CLIENT_ID=abc OIDC_CLIENT_SECRET=x ALLOWED_EMAIL_DOMAINS=example.com ALLOW_CIDR="$2" \
    VPC_CIDR="${3:-}" OUT="$1" "${STAMP}" >/dev/null 2>&1  # empty VPC_CIDR: the script's default
}
if stamp_with "${TMP}/one.yaml" 203.0.113.0/24 && [[ "$(allow_items "${TMP}/one.yaml")" == "203.0.113.0/24" ]]; then
  pass "one ALLOW_CIDR stamps one allow_cidrs item"
else
  fail "one ALLOW_CIDR stamps one allow_cidrs item" "got: $(allow_items "${TMP}/one.yaml" | tr '\n' ' ')"
fi
if stamp_with "${TMP}/list.yaml" "10.100.0.0/16, 172.20.0.0/22,10.30.0.0/16" \
   && [[ "$(allow_items "${TMP}/list.yaml" | tr '\n' ' ')" == "10.100.0.0/16 172.20.0.0/22 10.30.0.0/16 " ]]; then
  pass "a comma-separated ALLOW_CIDR stamps one item per CIDR, in order"
else
  fail "a comma-separated ALLOW_CIDR stamps one item per CIDR, in order" "got: $(allow_items "${TMP}/list.yaml" | tr '\n' ' ')"
fi
if stamp_with "${TMP}/bad.yaml" "10.100.0.0/16,not-a-cidr"; then
  fail "a malformed ALLOW_CIDR item fails" "expected non-zero exit"
else
  pass "a malformed ALLOW_CIDR item fails"
fi
if [[ "$(proxy_items "${TMP}/one.yaml")" == "10.30.0.0/16" ]] && stamp_with "${TMP}/vpc.yaml" 203.0.113.0/24 10.20.0.0/16 \
   && [[ "$(proxy_items "${TMP}/vpc.yaml")" == "10.20.0.0/16" ]]; then
  pass "trusted_proxies is VPC_CIDR (default 10.30.0.0/16, the CDK stack's range)"
else
  fail "trusted_proxies is VPC_CIDR (default 10.30.0.0/16, the CDK stack's range)" "got: $(proxy_items "${TMP}/one.yaml") / $(proxy_items "${TMP}/vpc.yaml")"
fi

# ── admin.blocked_message points at the Admin Center when CONSOLE_URL is set ──────────────
blocked() { python3 -c 'import sys,yaml; print(yaml.safe_load(open(sys.argv[1]))["admin"]["blocked_message"])' "$1"; }
stamp_console() {
  PUBLIC_URL=https://gw.example.com AWS_REGION=us-east-1 OIDC_ISSUER=https://example.okta.com OIDC_CLIENT_ID=abc \
    ALLOWED_EMAIL_DOMAINS=example.com ALLOW_CIDR=203.0.113.0/24 CONSOLE_URL="$2" OUT="$1" "${STAMP}" >/dev/null 2>&1
}
if stamp_console "${TMP}/nocon.yaml" "" && [[ "$(blocked "${TMP}/nocon.yaml")" == "contact the gateway operator to raise it" ]]; then
  pass "without CONSOLE_URL the blocked message says to contact the operator"
else
  fail "without CONSOLE_URL the blocked message says to contact the operator" "got: $(blocked "${TMP}/nocon.yaml" 2>&1)"
fi
if stamp_console "${TMP}/con.yaml" "https://admin.example.com/" && [[ "$(blocked "${TMP}/con.yaml")" == "ask for a higher cap at https://admin.example.com/my/spend" ]]; then
  pass "with CONSOLE_URL the blocked message links to My spend"
else
  fail "with CONSOLE_URL the blocked message links to My spend" "got: $(blocked "${TMP}/con.yaml" 2>&1)"
fi
for bad in 'http://admin.example.com' 'https://admin.example.com/x" y: "z' 'https://admin.example.com/path'; do
  if stamp_console "${TMP}/badcon.yaml" "$bad"; then fail "CONSOLE_URL '$bad' is refused" "expected non-zero exit"; else pass "CONSOLE_URL '$bad' is refused"; fi
done
echo ""
echo "stamp-config.test.sh: ${PASS} passed, ${FAIL} failed"
[[ "${FAIL}" -eq 0 ]]

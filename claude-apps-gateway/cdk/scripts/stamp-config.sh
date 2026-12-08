#!/usr/bin/env bash
# stamp-config.sh — produce gateway.yaml from gateway.yaml.template by substituting
# the build-time @@TOKEN@@ placeholders with real literal deploy values.
#
# Shared by both deploy tracks: setup.sh and the CDK build step call this before
# `docker build` so the stamped gateway.yaml is COPYed into the image (baked
# config: one image per environment, secrets stay as ${VAR} for boot-time env expansion).
#
# It substitutes ONLY the @@TOKEN@@ placeholders. The gateway's own ${VAR} runtime
# expansions (secrets + deploy-created DB facts) are left untouched on purpose.
#
# Inputs (env vars, all required unless noted):
#   PUBLIC_URL             externally visible https origin (the internal ALB name)
#   AWS_REGION             Bedrock endpoint region
#   OIDC_ISSUER            OIDC discovery base
#   OIDC_CLIENT_ID         OAuth client id
#   ALLOWED_EMAIL_DOMAINS  comma-separated, e.g. "example.com,corp.example.com"
#   DB_NAME                Postgres database name (default: claude_gateway)
#   CONSOLE_URL            optional : the Admin Center's https origin. Set when it serves
#                          spend cap requests: the 429 a capped person sees then says "ask at <CONSOLE_URL>/my/spend"
#   TEMPLATE               input template path  (default: ./gateway.yaml.template)
#   OUT                    output config path    (default: ./gateway.yaml)
#
# Usage:
#   PUBLIC_URL=https://claude-gateway.example.com AWS_REGION=us-east-1 \
#   OIDC_ISSUER=https://example.okta.com OIDC_CLIENT_ID=0oa1example2 \
#   ALLOWED_EMAIL_DOMAINS=example.com ./stamp-config.sh

set -euo pipefail

TEMPLATE="${TEMPLATE:-./gateway.yaml.template}"
OUT="${OUT:-./gateway.yaml}"
DB_NAME="${DB_NAME:-claude_gateway}"

die() { echo "stamp-config: ERROR: $*" >&2; exit 1; }

[[ -f "${TEMPLATE}" ]] || die "template not found: ${TEMPLATE}"

# Required, no defaults — fail loudly rather than bake an empty value into the image.
: "${PUBLIC_URL:?set PUBLIC_URL (the internal ALB https origin)}"
: "${AWS_REGION:?set AWS_REGION (Bedrock endpoint region)}"
: "${OIDC_ISSUER:?set OIDC_ISSUER (OIDC discovery base)}"
: "${OIDC_CLIENT_ID:?set OIDC_CLIENT_ID (OAuth client id)}"
: "${ALLOWED_EMAIL_DOMAINS:?set ALLOWED_EMAIL_DOMAINS (comma-separated)}"

# allowed_email_domains is rendered as a YAML flow sequence: example.com,corp.com
# -> "example.com, corp.com" so the template's [@@ALLOWED_EMAIL_DOMAINS@@] is valid.
domains_yaml="$(printf '%s' "${ALLOWED_EMAIL_DOMAINS}" | sed 's/[[:space:]]*,[[:space:]]*/, /g')"

# IdP-specific oidc keys, chosen from the issuer (anchored matches, so a look-alike
# host doesn't trigger them; http(s) and an optional trailing slash are accepted so a
# copy-pasted issuer still matches):
#   Google Workspace rejects the default `offline_access` scope with invalid_scope, so
#     stamp the scopes + extra_auth_params that yield a refresh token instead.
#   Amazon Cognito has no `offline_access` scope either, and
#     puts group membership in `cognito:groups`, so stamp the scope set the app client
#     allows and that claim name. (This used to be hard-coded in the template, which
#     gave every non-Cognito issuer Cognito's keys and a Google issuer a duplicate
#     `scopes:` key.)
#   Any other issuer stamps to nothing, leaving the gateway's defaults untouched.
# The \n sequences below are literal backslash-n on purpose: the awk `subst`
# helper expands escapes in its -v value, so this becomes a real multi-line block.
# (A value with actual newlines would break awk's command-line -v assignment.)
if printf '%s' "${OIDC_ISSUER}" | grep -qiE '^https?://accounts\.google\.com/?$'; then
  idp_block='  # Google Workspace: offline_access is rejected; refresh token comes\n  # from access_type=offline + prompt=consent (auto-stamped by stamp-config.sh).\n  scopes: [openid, profile, email]\n  extra_auth_params: { access_type: offline, prompt: consent }'
  echo "stamp-config: detected Google issuer — stamping Google scope block" >&2
elif printf '%s' "${OIDC_ISSUER}" | grep -qE '^https://cognito-idp\.[a-z0-9-]+\.amazonaws\.com/[a-z0-9-]+_[A-Za-z0-9]+/?$'; then
  idp_block='  # Amazon Cognito (auto-stamped by stamp-config.sh): no offline_access scope;\n  # group membership is in the cognito:groups claim.\n  scopes: [openid, email, profile]\n  groups_claim: cognito:groups'
  echo "stamp-config: detected Amazon Cognito issuer — stamping Cognito scopes + groups claim" >&2
else
  idp_block=''
fi

# Substitute with awk using literal string replacement (no regex interpretation of
# the values — URLs/issuers contain '/', '.', etc. that would break sed s///).
subst() {
  awk -v k="$1" -v v="$2" '
    { while ((i = index($0, k)) > 0) {
        $0 = substr($0, 1, i-1) v substr($0, i+length(k))
      }
      print }
  '
}

# ALLOW_CIDR is one CIDR or a comma-separated list; each becomes an allow_cidrs item
# (awk's -v turns the \n into a newline, as for idp_block). VPC_CIDR is the range trusted_proxies names: the load
# balancer's nodes live in it. Defaults to the range the CDK stack gives a VPC it creates.
: "${ALLOW_CIDR:?set ALLOW_CIDR (client IP/CIDR admitted by access_control; comma-separated for several)}"
allow_yaml=""
IFS=',' read -r -a allow_items <<< "${ALLOW_CIDR// /}"
for c in "${allow_items[@]}"; do
  [ -n "$c" ] || continue
  printf '%s' "$c" | grep -qE '^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$' || die "ALLOW_CIDR: '$c' isn't an IPv4 CIDR like 10.100.0.0/16"
  allow_yaml="${allow_yaml:+${allow_yaml}\n    - }${c}"
done
[ -n "$allow_yaml" ] || die "ALLOW_CIDR is empty"
VPC_CIDR="${VPC_CIDR:-10.30.0.0/16}"
printf '%s' "$VPC_CIDR" | grep -qE '^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$' || die "VPC_CIDR: '$VPC_CIDR' isn't an IPv4 CIDR"
# admin.blocked_message: where a capped person can ask for more. The value sits inside YAML
# double quotes, so CONSOLE_URL must be a plain https origin (no quotes, backslashes or spaces). The gateway (2.1.319)
# writes "spend limit reached · resets Dec 1 · " before it, so this is only the next step, lower case like its own text.
BLOCKED_MESSAGE="contact the gateway operator to raise it"
if [ -n "${CONSOLE_URL:-}" ]; then
  printf '%s' "${CONSOLE_URL}" | grep -qE '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/?$' || die "CONSOLE_URL: '${CONSOLE_URL}' isn't an https origin like https://admin.example.com"
  BLOCKED_MESSAGE="ask for a higher cap at ${CONSOLE_URL%/}/my/spend"
fi
tmp="$(mktemp "${OUT}.XXXXXX")"
# Clean the temp file on any failure so we never leave a half-stamped artifact.
trap 'rm -f "${tmp}"' EXIT INT TERM

# @@OIDC_GOOGLE_BLOCK@@ is the upstream name of @@OIDC_IDP_BLOCK@@; both are stamped so an
# older template still builds.
subst '@@PUBLIC_URL@@'            "${PUBLIC_URL}"            < "${TEMPLATE}" \
  | subst '@@AWS_REGION@@'            "${AWS_REGION}" \
  | subst '@@OIDC_ISSUER@@'           "${OIDC_ISSUER}" \
  | subst '@@OIDC_CLIENT_ID@@'        "${OIDC_CLIENT_ID}" \
  | subst '@@ALLOWED_EMAIL_DOMAINS@@' "${domains_yaml}" \
  | subst '@@OIDC_IDP_BLOCK@@'        "${idp_block}" \
  | subst '@@OIDC_GOOGLE_BLOCK@@'     "${idp_block}" \
  | subst '@@DB_NAME@@'               "${DB_NAME}" \
  | subst '@@ALLOW_CIDR@@'            "${allow_yaml}" \
  | subst '@@VPC_CIDR@@'              "${VPC_CIDR}" \
  | subst '@@BLOCKED_MESSAGE@@'       "${BLOCKED_MESSAGE}" \
  > "${tmp}"

# Guard: refuse to emit a config that still has an unstamped @@...@@ placeholder —
# that would bake a literal placeholder into the image. (The runtime ${VAR}
# expansions are expected to remain and are NOT checked here.)
if grep -nE '@@[A-Z_]+@@' "${tmp}"; then
  die "unstamped @@PLACEHOLDER@@ remains in output (see lines above) — missing input?"
fi

mv "${tmp}" "${OUT}"
trap - EXIT INT TERM
echo "stamp-config: wrote ${OUT} (public_url=${PUBLIC_URL}, region=${AWS_REGION})"

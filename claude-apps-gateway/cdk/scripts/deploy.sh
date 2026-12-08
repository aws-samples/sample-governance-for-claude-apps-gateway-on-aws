#!/bin/bash
# Claude Gateway — Full Deploy Script
# Deploys CDK stack, builds container image, and starts the service.
#
# Prerequisites:
#   1. .env file configured (cp .env.example .env)
#   2. claude linux-x64 binary staged (see cdk/README.md step 5) as either
#      linux-x64/claude or ./claude — the latter is where the tracked CDK Dockerfile expects it
#   3. AWS CLI configured
#   4. npm ci already run in cdk/ (the versions in package-lock.json)
#   5. openssl and python3 on PATH (Step 0 creates the secrets the stack reads by name)
#
# Usage:
#   ./scripts/deploy.sh

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
cd "$PROJECT_DIR"

# ──────────────────────────────────────────────────────────────────────────────
# Helpers for the pass-1 safety gate (Step 1). Defined up here, before any config
# or AWS call, so tests can source them in isolation — see the DEPLOY_SH_LIB_ONLY
# gate below and test/deploy-helpers.test.sh. The gate decides whether to run a
# deploy that DELETES a live data plane, so its string→branch logic is tested
# rather than reasoned about.
# ──────────────────────────────────────────────────────────────────────────────

# classify_stack_query — turn a `describe-stacks` result into a stack status.
# Prints the status on success, prints NOTHING when the stack is genuinely absent,
# and returns non-zero when the query failed for any OTHER reason — callers must
# abort on that. This query is itself a safety control, so it must not fail open: a
# throttle, an expired credential, or a network blip would otherwise look like "no
# stack yet" and run the destructive pass against a live stack.
#
# stdout and stderr are passed in SEPARATELY on purpose. The CLI can print a
# warning to stderr while still succeeding (urllib3's NotOpenSSLWarning on some
# macOS Pythons); folding stderr into stdout would prepend that text to the status,
# and a recoverable ROLLBACK_COMPLETE stack would then read as an unknown status and
# skip the pass 1 it needs.
classify_stack_query() {
  local rc="$1" out="$2" err="$3"
  if [ "$rc" -eq 0 ]; then
    printf '%s' "$out"
    return 0
  fi
  case "$err" in
    *ValidationError*"does not exist"*) return 0 ;;  # genuinely absent → first deploy
    *) return 1 ;;
  esac
}

# needs_pass_one — should the ECR-repo-only pass 1 run for this stack status?
# Running pass 1 is the DESTRUCTIVE branch, so it gets the narrow allowlist: only a
# stack that is absent or provably holds nothing. Every other status — including one
# neither this script nor today's CloudFormation knows about — skips to pass 2,
# which is always the safe default.
needs_pass_one() {
  case "$1" in
    # "" is no stack at all. ROLLBACK_COMPLETE is a failed FIRST create (nothing
    # provisioned); CDK deletes and recreates it. REVIEW_IN_PROGRESS is a
    # change-set-only stack. DELETE_COMPLETE is listed because it belongs in the
    # "holds nothing" set, but nothing relies on it: describe-stacks by NAME never
    # returns a deleted stack (that needs the stack ID), so the arm is unreachable
    # from the call site below.
    ""|ROLLBACK_COMPLETE|REVIEW_IN_PROGRESS|DELETE_COMPLETE) return 0 ;;
    *) return 1 ;;
  esac
}

# find_linux_binary — locate the staged linux-x64 claude binary Step 3 builds
# into the image. Prints the path and returns 0; prints nothing and returns 1
# when absent. $1 (optional) is the directory to search from — the script cds
# to cdk/ up front, so the default ($PWD) reproduces the call-site layout and
# tests pass a scratch dir instead (no AWS calls, no .env involved).
find_linux_binary() {
  local base="${1:-$PWD}"
  local candidate
  for candidate in \
    "$base/../linux-x64/claude" \
    "$base/linux-x64/claude" \
    "$base/claude" \
    "$base/../claude"
  do
    if [ -f "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

# ──────────────────────────────────────────────────────────────────────────────
# Step 0 helpers: the secrets the stack references by name
# but doesn't create, and the admin API CA file pass 2 can't synthesize without.
#   <gatewayName>-admin-write-key / -admin-read-key   admin API keys (44-char base64)
#   <gatewayName>-backend-tls                          ALB → gateway certificate
#   <gatewayName>-admin-mtls-ca / -admin-mtls-client   admin API CA + the console's cert
#   cdk/mtls/admin-ca.pem                              that CA's certificate (trust store)
# A missing secret otherwise surfaces only when ECS launches the task, and the
# circuit breaker rolls pass 2 back. Each helper creates what's absent and leaves
# what exists alone: it never overwrites a secret and never mints a second CA. The
# stack itself creates -jwt-secret and -oidc-client-secret, so they aren't here.
# Same recipes as setup.sh Phase 4 (and cdk/README.md), which work with LibreSSL.
# ──────────────────────────────────────────────────────────────────────────────

# classify_secret_query — turn a `describe-secret --query DeletedDate` result into
# present | absent | deleted. Like classify_stack_query, it fails CLOSED: only
# ResourceNotFoundException means absent. An expired credential or a throttle read
# as "absent" would try to create a secret that may exist, or mint a second CA.
classify_secret_query() {
  local rc="$1" out="$2" err="$3"
  if [ "$rc" -eq 0 ]; then
    case "$out" in
      ""|None) printf 'present' ;;
      *) printf 'deleted' ;;  # DeletedDate set: scheduled for deletion, name still taken
    esac
    return 0
  fi
  case "$err" in
    *ResourceNotFoundException*) printf 'absent'; return 0 ;;
    *) return 1 ;;
  esac
}

# secret_state <name> — prints present | absent | deleted, or reports the CLI error
# and returns non-zero.
secret_state() {
  local errf out rc err
  errf="$(mktemp)" || return 1
  if out="$(aws secretsmanager describe-secret --secret-id "$1" --query DeletedDate --output text 2>"$errf")"; then
    rc=0
  else
    rc=$?
  fi
  err="$(cat "$errf")"; rm -f "$errf"
  if ! classify_secret_query "$rc" "$out" "$err"; then
    echo "❌ Could not check Secrets Manager for $1, so deploy.sh can't tell whether to create it:" >&2
    echo "   ${err:-the AWS CLI exited $rc with no message}" >&2
    return 1
  fi
}

secret_pending_deletion() {
  echo "❌ $1 is scheduled for deletion, so its name can't be reused yet. Restore it, then re-run:" >&2
  echo "     aws secretsmanager restore-secret --secret-id $1" >&2
}

# The value is passed as file:// rather than on the command line, so it never shows
# in the process list. The file lives in a mktemp -d directory (mode 700).
create_secret_from_file() {
  aws secretsmanager create-secret --name "$1" --description "$2" --secret-string "file://$3" >/dev/null
}

# _pem_json <cert.pem> <key.pem> <out.json> — the {cert, key} JSON the stack and the console read.
_pem_json() {
  python3 -c 'import json,sys;json.dump({"cert":open(sys.argv[1]).read(),"key":open(sys.argv[2]).read()},open(sys.argv[3],"w"))' "$1" "$2" "$3"
}

# ensure_random_secret <name> <description> — 32 random bytes, base64 (44 chars).
ensure_random_secret() {
  local name="$1" desc="$2" state dir rc=1
  state="$(secret_state "$name")" || return 1
  case "$state" in
    present) echo "   ✓ ${name} exists (left as is)"; return 0 ;;
    deleted) secret_pending_deletion "$name"; return 1 ;;
  esac
  dir="$(mktemp -d)" || return 1
  # tr: no trailing newline in the stored key (callers send it verbatim as x-api-key).
  if openssl rand -base64 32 | tr -d '\n' > "$dir/value" && [ -s "$dir/value" ] \
     && create_secret_from_file "$name" "$desc" "$dir/value"; then
    rc=0
    echo "   + created ${name}"
  fi
  rm -rf "$dir"
  return "$rc"
}

# ensure_backend_tls <name> <common name> — self-signed RSA-2048, 10 years. The ALB
# doesn't validate backend certificates; this encrypts the ALB → gateway hop.
ensure_backend_tls() {
  local name="$1" cn="$2" state dir rc=1
  state="$(secret_state "$name")" || return 1
  case "$state" in
    present) echo "   ✓ ${name} exists (left as is)"; return 0 ;;
    deleted) secret_pending_deletion "$name"; return 1 ;;
  esac
  dir="$(mktemp -d)" || return 1
  if openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout "$dir/key.pem" -out "$dir/cert.pem" \
       -subj "/CN=${cn}" -addext "subjectAltName=DNS:${cn}" 2>"$dir/err" \
     && _pem_json "$dir/cert.pem" "$dir/key.pem" "$dir/secret.json" \
     && create_secret_from_file "$name" "Claude gateway: certificate served to the ALB (listen.tls)" "$dir/secret.json"; then
    rc=0
    echo "   + created ${name} (self-signed, CN=${cn}, 10 years)"
  else
    [ -s "$dir/err" ] && sed 's/^/   /' "$dir/err" >&2
  fi
  rm -rf "$dir"
  return "$rc"
}

# _ca_from_secret <ca secret> <dir> <with key: 0|1> — writes <dir>/ca.pem, and
# <dir>/ca-key.pem only when the key is needed to sign a client certificate.
_ca_from_secret() {
  local json
  json="$(aws secretsmanager get-secret-value --secret-id "$1" --query SecretString --output text)" || return 1
  printf '%s' "$json" | (umask 077; python3 -c '
import json, os, sys
d = json.loads(sys.stdin.read()); out = sys.argv[1]
open(os.path.join(out, "ca.pem"), "w").write(d["cert"])
if sys.argv[2] == "1":
    open(os.path.join(out, "ca-key.pem"), "w").write(d["key"])
' "$2" "$3")
}

# _make_admin_client <dir> <prefix> — EC P-256 client certificate, 3 years, signed by
# <dir>/ca.pem + ca-key.pem with SHA-256 (Node refuses LibreSSL's SHA-1 default).
_make_admin_client() {
  local d="$1"
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve -nodes \
    -keyout "$d/client-key.pem" -out "$d/client.csr" -subj "/CN=$2-console" 2>>"$d/err" || return 1
  printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n' > "$d/client.ext"
  openssl x509 -req -sha256 -in "$d/client.csr" -CA "$d/ca.pem" -CAkey "$d/ca-key.pem" -CAcreateserial \
    -days 1095 -out "$d/client.pem" -extfile "$d/client.ext" 2>>"$d/err" || return 1
  _pem_json "$d/client.pem" "$d/client-key.pem" "$d/client.json"
}

# ensure_admin_mtls <ca secret> <client secret> <ca file> <prefix> — the admin API's
# own CA (EC P-256, 10 years; its key only issues client certificates), the console's
# client certificate, and the CA certificate file the stack uploads as the 8443
# listener's trust store.
#   CA absent, client absent  → create both; write the file once the CA secret exists
#   CA present, file missing  → write the file from the secret (never a new CA)
#   CA present, file differs  → refuse: deploying would swap the trust store and cut
#                               the console off the admin API
#   CA present, client absent → issue a client certificate from the existing CA
#   CA absent, client present → refuse: a new CA wouldn't trust that certificate
ensure_admin_mtls() {
  local ca_name="$1" client_name="$2" ca_file="$3" prefix="$4" ca_state client_state dir rc=0
  ca_state="$(secret_state "$ca_name")" || return 1
  client_state="$(secret_state "$client_name")" || return 1
  [ "$ca_state" = deleted ] && { secret_pending_deletion "$ca_name"; return 1; }
  [ "$client_state" = deleted ] && { secret_pending_deletion "$client_name"; return 1; }
  if [ "$ca_state" = absent ] && [ "$client_state" = present ]; then
    echo "❌ ${client_name} exists but the CA secret ${ca_name} doesn't. A new CA wouldn't trust that" >&2
    echo "   client certificate. Restore the CA secret, or delete ${client_name} so both are created fresh." >&2
    return 1
  fi
  dir="$(mktemp -d)" || return 1
  if [ "$ca_state" = absent ]; then
    if (umask 077; openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve \
          -nodes -days 3650 -keyout "$dir/ca-key.pem" -out "$dir/ca.pem" -subj "/CN=${prefix} admin API CA" \
          -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>>"$dir/err") \
       && _pem_json "$dir/ca.pem" "$dir/ca-key.pem" "$dir/ca.json" \
       && create_secret_from_file "$ca_name" "Claude gateway: CA that signs admin API client certificates (mutual-TLS listener 8443)" "$dir/ca.json" \
       && mkdir -p "$(dirname "$ca_file")" && install -m 644 "$dir/ca.pem" "$ca_file"; then
      echo "   + created ${ca_name} (EC P-256, 10 years) and wrote ${ca_file}"
    else
      rc=1
    fi
  else
    local need_key=0
    [ "$client_state" = absent ] && need_key=1
    if ! _ca_from_secret "$ca_name" "$dir" "$need_key"; then
      rc=1
    elif [ ! -f "$ca_file" ]; then
      if mkdir -p "$(dirname "$ca_file")" && install -m 644 "$dir/ca.pem" "$ca_file"; then
        echo "   ✓ ${ca_name} exists; wrote ${ca_file} from it"
      else
        rc=1
      fi
    elif python3 -c 'import sys;c=open(sys.argv[1]).read().strip();sys.exit(0 if c and c in open(sys.argv[2]).read() else 1)' "$dir/ca.pem" "$ca_file"; then
      echo "   ✓ ${ca_name} exists and ${ca_file} holds its certificate"
    else
      echo "❌ ${ca_file} doesn't contain the certificate in ${ca_name}. Deploying it would replace the" >&2
      echo "   admin API trust store, and the Admin Center's certificate would stop working. Move the file aside" >&2
      echo "   and re-run (it is re-written from the secret), or see cdk/README.md for rotating the CA." >&2
      rc=1
    fi
  fi
  if [ "$rc" -eq 0 ] && [ "$client_state" = absent ]; then
    if (umask 077; _make_admin_client "$dir" "$prefix") \
       && create_secret_from_file "$client_name" "Admin Center for the Claude apps gateway: client certificate for the admin API (mutual-TLS listener 8443)" "$dir/client.json"; then
      echo "   + created ${client_name} (CN=${prefix}-console, 3 years)"
    else
      rc=1
    fi
  elif [ "$rc" -eq 0 ]; then
    echo "   ✓ ${client_name} exists (left as is)"
  fi
  [ "$rc" -ne 0 ] && [ -s "$dir/err" ] && sed 's/^/   /' "$dir/err" >&2
  rm -rf "$dir"
  return "$rc"
}

# next_rebuild_tag <version>-<sha12> [tag ...] — the next free <version>-r<N>-<sha12>
# among the given tags (the first rebuild is r2). REBUILD=1 builds a config that is already in ECR again under it, for
# a refreshed Dockerfile base image or binary, without overwriting the image that runs. Same rule as the Admin
# Center's build (build/build.sh).
next_rebuild_tag() {
  local base="$1"; shift
  local version="${base%-*}" sha12="${base##*-}" last
  last="$(printf '%s\n' "$@" | sed -nE "s/^${version//./\\.}-r([0-9]+)-${sha12}\$/\1/p" | sort -n | tail -1)"
  printf '%s-r%s-%s\n' "${version}" "$(( ${last:-1} + 1 ))" "${sha12}"
}
# ensure_build_bucket — make sure the CodeBuild source bucket exists AND belongs to
# this account. Returns 0 only when it does; prints the reason and returns 1 otherwise.
# Args: bucket, expected owner account ID, region.
#
# The name is derived from the account ID and region, and the bucket is in S3's
# shared global namespace, where a name belongs to whichever account creates it
# first. Step 3 uploads the build input here and CodeBuild builds from it, so the
# bucket must be one this account owns.
#
# So: head-bucket with --expected-bucket-owner (S3 returns 403 when another account
# owns the bucket). Create ONLY on a 404. Any other failure (403, expired credentials,
# throttling) aborts, as does any create error, including BucketAlreadyExists when
# someone takes the name between the check and the create. Creating only on a 404 also
# avoids re-creating a bucket we own, which in us-east-1 succeeds and resets its ACLs.
# https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucket-owner-condition.html
ensure_build_bucket() {
  local bucket="$1" owner="$2" region="$3" err
  if err="$(aws s3api head-bucket --bucket "$bucket" --expected-bucket-owner "$owner" \
      --region "$region" 2>&1 >/dev/null)"; then
    return 0
  fi
  case "$err" in
    *"(404)"*) ;;  # absent: create it below
    *)
      echo "❌ Could not confirm that account $owner owns the build bucket s3://$bucket:"
      printf '%s\n' "$err" | sed '/^[[:space:]]*$/d; s/^/   /'
      echo "   A 403 usually means another account owns this name (or your credentials"
      echo "   lack s3:ListBucket on it). Do not deploy into a bucket you don't own:"
      echo "   CodeBuild would build whatever it holds."
      return 1
      ;;
  esac
  if ! aws s3 mb "s3://$bucket" --region "$region" >/dev/null; then
    echo "❌ Could not create the build bucket s3://$bucket (error above)."
    return 1
  fi
}

# put_build_input — upload one build-input file, refusing a bucket another account
# owns. Args: bucket, key, file, expected owner account ID, region. Uses put-object
# rather than `aws s3 cp`, which has no --expected-bucket-owner flag, so every write
# repeats the ownership check and the stamped gateway.yaml never lands elsewhere.
put_build_input() {
  aws s3api put-object --bucket "$1" --key "$2" --body "$3" \
    --expected-bucket-owner "$4" --region "$5" >/dev/null
}

# VPC Block Public Access (an account-and-Region setting) blocks internet-gateway traffic in
# every VPC it doesn't exclude. With CONNECTIVITY=public the tasks reach the identity provider, and the load balancer
# receives clients, through the internet gateway, so under BPA the gateway exits at boot (it can't fetch the OIDC
# discovery document) and the circuit breaker rolls pass 2 back after ~30 minutes. Decided from the account's mode, the
# exclusions on the VPC, and BPA_EXCLUSION. Prints the verdict; returns 1 to refuse.
#   bpa_verdict <connectivity> <mode: off|block-ingress|block-bidirectional> <vpc excluded: yes|no|new> <BPA_EXCLUSION>
bpa_verdict() {
  local conn="$1" mode="$2" excluded="$3" want="$4"
  if [ "$conn" != public ] || [ "$mode" = off ] || [ -z "$mode" ]; then echo ok; return 0; fi
  if [ "$excluded" = yes ]; then echo "ok: VPC Block Public Access is ${mode}, and the gateway's VPC is excluded"; return 0; fi
  if [ "$want" = true ]; then echo "ok: VPC Block Public Access is ${mode}; the stack adds an exclusion for the gateway's VPC (BPA_EXCLUSION=true)"; return 0; fi
  echo "refuse: VPC Block Public Access is ${mode} in this account and Region, so an internet-facing gateway can't reach its identity provider or receive clients"
  return 1
}

# Test hook: `DEPLOY_SH_LIB_ONLY=1 source deploy.sh` loads only the helpers above
# (see test/deploy-helpers.test.sh) — no .env, no required env, no AWS calls.
# shellcheck disable=SC2317  # the exit is the executed-not-sourced fallback
if [ "${DEPLOY_SH_LIB_ONLY:-}" = "1" ]; then return 0 2>/dev/null || exit 0; fi

# Load .env
if [ ! -f .env ]; then
  echo "❌ .env file not found. Run: cp .env.example .env and fill in your values."
  exit 1
fi
# shellcheck source=/dev/null
source .env

echo "=== Claude Gateway Deploy ==="
echo "Gateway: https://$GATEWAY_HOSTNAME"
echo ""

# The stack is parameterized by CDK context (-c), not .env — deploy.sh bridges the
# two. These are required for the pass-2 (full) deploy; fail early with a clear
# message rather than letting `cdk synth` throw a cryptic "Missing required context".
# How the gateway is reached. No default on purpose: switching replaces the load balancer
# (new address, short outage), so a deployment must never change kind because a default did.
case "${CONNECTIVITY:-}" in
  public|internal) ;;
  *) echo "❌ set CONNECTIVITY in .env: public (internet-facing load balancer; Claude Desktop works without a VPN)"
     echo "   or internal (private load balancer; people need a VPN or another private path to the VPC)."
     echo "   See README \"How the gateway is reached\"."
     exit 1 ;;
esac
# Which VPC, with no default: an existing one (VPC_ID, the usual case) or a new one the
# stack creates (CREATE_VPC=true). Moving a stack between the two would delete or orphan its VPC.
if [ -n "${VPC_ID:-}" ] && [ "${CREATE_VPC:-false}" = true ]; then
  echo "❌ set VPC_ID (an existing VPC) or CREATE_VPC=true (a new VPC) in .env, not both."; exit 1
fi
if [ -z "${VPC_ID:-}" ] && [ "${CREATE_VPC:-false}" != true ]; then
  echo "❌ set VPC_ID in .env to the existing VPC the gateway runs in, or CREATE_VPC=true to create one."
  echo "   A gateway deployed before this setting existed created its VPC: set CREATE_VPC=true."
  exit 1
fi
: "${GATEWAY_HOSTNAME:?set GATEWAY_HOSTNAME in .env (e.g. claude-gateway.internal.company.com)}"
: "${HOSTED_ZONE_NAME:?set HOSTED_ZONE_NAME in .env (your Route53 hosted zone, public or private, e.g. internal.company.com)}"
: "${CERT_ARN:?set CERT_ARN in .env (imported ACM cert ARN for the GATEWAY_HOSTNAME)}"
: "${INGRESS_CIDR:?set INGRESS_CIDR in .env (VPN/corp CLIENT CIDRs developers connect from, comma-separated — NOT the VPC CIDR)}"
: "${BEDROCK_REGION:?set BEDROCK_REGION in .env}"

# GATEWAY_NAME is the name prefix for the stack's resources (repo, cluster, service,
# secrets, log group). The stack honors it via -c gatewayName, so any value works —
# but it MUST match what CDK creates, hence we thread the same value everywhere below.
GATEWAY_NAME="${GATEWAY_NAME:-claude-gateway}"

# OIDC client secret preflight. deploy.sh seeds Secrets Manager from this AFTER
# pass 2 (see Step 4b) — but bail now, before the long CDK/CodeBuild run, if it's
# unset or still the .env.example placeholder. Otherwise the stack comes up with a
# REPLACE_ME secret and OIDC login fails at the IdP with no obvious cause.
: "${OIDC_CLIENT_SECRET:?set OIDC_CLIENT_SECRET in .env (the real OIDC client secret; it is seeded into Secrets Manager, never baked into the image)}"
if [ "${OIDC_CLIENT_SECRET}" = "your-oidc-client-secret" ]; then
  echo "❌ OIDC_CLIENT_SECRET is still the .env.example placeholder. Set the real value in .env."
  exit 1
fi

# Linux binary preflight (#262). Step 3 builds the image around the staged
# linux-x64 claude binary, but without this check the script creates the ECR
# repo, S3 bucket, and IAM role first and only then dies with a bare "not
# found". Bail here — before the first AWS call below — with the exact fix.
#
# The printed commands are cdk/README.md step 5 verbatim, including deriving
# VERSION from setup.sh's pin rather than the `stable` channel: `stable` and
# `latest` move independently of the pin, so either one stages a binary this
# stack does not describe — and nothing downstream catches that, because the
# the binary is never version- or SHA-checked here.
if ! LINUX_BINARY="$(find_linux_binary)"; then
  echo "❌ claude binary not found (looked for linux-x64/claude and ./claude)."
  echo "   No AWS resources were created. Download it first, then re-run:"
  # Quoted heredoc, not echo: these four lines are README step 5 verbatim, so
  # they must survive as literal text. Escaping them for echo is what let the
  # two copies drift apart, and it trips SC2028 on the sed backreference.
  cat <<'BINARY_HINT'
     VERSION=$(sed -n 's/^CLAUDE_VERSION="${CLAUDE_VERSION:-\(.*\)}"$/\1/p' scripts/setup.sh)
     mkdir -p linux-x64
     curl -fL -o linux-x64/claude \
       "https://downloads.claude.ai/claude-code-releases/${VERSION}/linux-x64/claude"
     chmod +x linux-x64/claude
BINARY_HINT
  echo "   (see cdk/README.md step 5)"
  exit 1
fi

# Region resolution. DEPLOY_REGION is where the STACK and all its resources live
# (VPC, ALB, RDS, ECR, ECS, CodeBuild, S3); BEDROCK_REGION is only the upstream
# model endpoint (gateway.yaml `region:` + the inference-profile IAM ARN). They
# default to the same value — the common single-region case. Precedence for the
# deploy region: explicit DEPLOY_REGION → BEDROCK_REGION → shell AWS_REGION →
# profile default. Exporting AWS_REGION/AWS_DEFAULT_REGION pins EVERY bare `aws`
# call AND CDK to this one value, so a region-less call can't silently follow a
# different shell setting (the mismatch this replaces).
DEPLOY_REGION="${DEPLOY_REGION:-${BEDROCK_REGION:-${AWS_REGION:-$(aws configure get region 2>/dev/null || true)}}}"
: "${DEPLOY_REGION:?could not resolve a deploy region (set DEPLOY_REGION or BEDROCK_REGION in .env, or a default region in your AWS profile)}"
export AWS_REGION="$DEPLOY_REGION" AWS_DEFAULT_REGION="$DEPLOY_REGION"
echo "Deploy region: $DEPLOY_REGION   Bedrock region: $BEDROCK_REGION"
echo "Connectivity: $CONNECTIVITY   Ingress: $INGRESS_CIDR"
echo ""
# VPC Block Public Access, before anything is created (see bpa_verdict above).
if [ "$CONNECTIVITY" = public ]; then
  BPA_MODE="$(aws ec2 describe-vpc-block-public-access-options --query 'VpcBlockPublicAccessOptions.InternetGatewayBlockMode' --output text 2>/dev/null || echo off)"
  # yes when a bidirectional exclusion covers the VPC (one the stack already created, or VPC_ID); new for a VPC yet to come.
  bpa_excluded() {
    local n
    n="$(aws ec2 describe-vpc-block-public-access-exclusions --max-results 100 --query \
      "length(VpcBlockPublicAccessExclusions[?ResourceArn != null && ends_with(ResourceArn, 'vpc/$1') && InternetGatewayExclusionMode == 'allow-bidirectional' && !starts_with(State, 'delete')])" \
      --output text 2>/dev/null || echo 0)"
    [ "$n" != 0 ] && [ "$n" != None ] && echo yes || echo no
  }
  BPA_EXCLUDED=new
  STACK_VPC="$(aws cloudformation describe-stack-resource --stack-name ClaudeGatewayStack --logical-resource-id Vpc8378EB38 \
    --query StackResourceDetail.PhysicalResourceId --output text 2>/dev/null || true)"
  if [ -n "${VPC_ID:-}" ]; then BPA_EXCLUDED="$(bpa_excluded "$VPC_ID")"
  elif [ -n "$STACK_VPC" ] && [ "$STACK_VPC" != None ]; then BPA_EXCLUDED="$(bpa_excluded "$STACK_VPC")"; fi
  if ! BPA_MSG="$(bpa_verdict "$CONNECTIVITY" "$BPA_MODE" "$BPA_EXCLUDED" "${BPA_EXCLUSION:-false}")"; then
    echo "❌ ${BPA_MSG#refuse: }."
    echo "   Either set BPA_EXCLUSION=true in .env (the stack adds a bidirectional exclusion for the gateway's own VPC;"
    echo "   ask whoever owns the account's network policy first), exclude the VPC yourself, or use CONNECTIVITY=internal."
    echo "   See README \"How the gateway is reached\"."
    exit 1
  fi
  if [ "$BPA_MSG" != ok ]; then echo "   ${BPA_MSG#ok: }"; echo ""; fi
fi
# The VPC's range. The gateway trusts X-Forwarded-For only from it (the load balancer's
# nodes), and with CONNECTIVITY=internal also admits it: the console's API runs inside the VPC.
if [ -n "${VPC_ID:-}" ]; then
  VPC_CIDR="$(aws ec2 describe-vpcs --vpc-ids "$VPC_ID" --query 'Vpcs[0].CidrBlock' --output text)" \
    || { echo "❌ could not read the range of VPC_ID=$VPC_ID"; exit 1; }
  # A VPC this stack created must stay CREATE_VPC=true: deploying it as VPC_ID would remove it from the stack.
  VPC_OWNER="$(aws ec2 describe-vpcs --vpc-ids "$VPC_ID" --query "Vpcs[0].Tags[?Key=='aws:cloudformation:stack-name'].Value | [0]" --output text)"
  if [ "$VPC_OWNER" = ClaudeGatewayStack ]; then
    echo "❌ VPC_ID=$VPC_ID was created by ClaudeGatewayStack. Unset VPC_ID and set CREATE_VPC=true."; exit 1
  fi
else
  VPC_CIDR="10.30.0.0/16"  # the range the stack gives a VPC it creates (VPC_CIDR in lib/claude-gateway-stack.ts)
fi
# The gateway's own allowlist (gateway.yaml access_control.allow_cidrs), comma-separated. Defaults to INGRESS_CIDR,
# the ranges the load balancer admits, plus the VPC range with CONNECTIVITY=internal. Set it in .env to admit fewer
# clients at the gateway than at the load balancer.
if [ "$CONNECTIVITY" = internal ]; then
  ALLOW_CIDR="${ALLOW_CIDR:-${INGRESS_CIDR},${VPC_CIDR}}"
else
  ALLOW_CIDR="${ALLOW_CIDR:-$INGRESS_CIDR}"
fi

# Map .env → CDK context. The image tag is added in Step 4, once Step 3 has stamped the config and derived
# <claude version>-<config hash> from it (the stack would otherwise default to the bare pinned
# claude version tag, which this convenience path never pushes.
CDK_CTX=(
  -c "region=${DEPLOY_REGION}"
  -c "bedrockRegion=${BEDROCK_REGION}"
  -c "gatewayName=${GATEWAY_NAME}"
  -c "connectivity=${CONNECTIVITY}"
  -c "publicUrl=https://${GATEWAY_HOSTNAME}"
  -c "zoneName=${HOSTED_ZONE_NAME}"
  -c "ingressCidr=${INGRESS_CIDR}"
  -c "certArn=${CERT_ARN}"
)
# zoneId is optional (looked up from zoneName if omitted). Pass it only when the
# user set a real value, not the .env.example placeholder.
if [ -n "${HOSTED_ZONE_ID:-}" ] && [ "${HOSTED_ZONE_ID}" != "ZXXXXXXXXXXXXXXXXX" ]; then
  CDK_CTX+=(-c "zoneId=${HOSTED_ZONE_ID}")
fi
# The VPC (checked above): VPC_ID, an existing one, or CREATE_VPC=true. If the existing VPC already has the
# Bedrock/Secrets Manager/ECR/CloudWatch/S3 endpoints, also set CREATE_VPC_ENDPOINTS=false — the stack refuses
# to recreate them.
[ -n "${VPC_ID:-}" ] && CDK_CTX+=(-c "vpcId=${VPC_ID}")
[ "${CREATE_VPC:-false}" = true ] && CDK_CTX+=(-c "createVpc=true")
[ -n "${CREATE_VPC_ENDPOINTS:-}" ] && CDK_CTX+=(-c "createVpcEndpoints=${CREATE_VPC_ENDPOINTS}")
# WAF: WAF_ENFORCE=false puts the unknown-path / strict-rate / anonymous-IP rules in count (default block), and the
# optional admin API allowlist (e.g. the console's AdminEgressIp output when it runs with fixed egress). See lib/claude-gateway-stack.ts.
[ -n "${WAF_ENFORCE:-}" ] && CDK_CTX+=(-c "wafEnforce=${WAF_ENFORCE}")
# WAF=true|false overrides the default (on for CONNECTIVITY=public, off for internal).
[ -n "${WAF:-}" ] && CDK_CTX+=(-c "waf=${WAF}")
[ -n "${ADMIN_API_ALLOW_CIDRS:-}" ] && CDK_CTX+=(-c "adminApiAllowCidrs=${ADMIN_API_ALLOW_CIDRS}")
# Sources for 8443 (admin API), and the two cost options. See .env.example.
[ -n "${ADMIN_INGRESS_CIDRS:-}" ] && CDK_CTX+=(-c "adminIngressCidrs=${ADMIN_INGRESS_CIDRS}")
[ "${DB_MULTI_AZ:-false}" = true ] && CDK_CTX+=(-c "dbMultiAz=true")
[ "${CONTAINER_INSIGHTS:-false}" = true ] && CDK_CTX+=(-c "containerInsights=true")
# BPA_EXCLUSION=true: the stack excludes the gateway's VPC from VPC Block Public Access.
[ "${BPA_EXCLUSION:-false}" = true ] && CDK_CTX+=(-c "bpaExclusion=true")

# --- Step 0: Secrets the stack references but doesn't create ---
# Creates whichever of the five are absent, and
# cdk/mtls/admin-ca.pem; never overwrites one that exists (see the helpers above).
# They live outside the stack, so `cdk destroy` leaves them: docs/teardown.md.
echo "Step 0/5: Secrets the stack reads by name..."
for tool in openssl python3; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "❌ $tool not found; deploy.sh needs it to create the gateway's certificates and keys."
    exit 1
  fi
done
ensure_random_secret "${GATEWAY_NAME}-admin-write-key" "Claude gateway: admin API write key (GATEWAY_ADMIN_WRITE_KEY)" || exit 1
ensure_random_secret "${GATEWAY_NAME}-admin-read-key" "Claude gateway: admin API read key (GATEWAY_ADMIN_READ_KEY)" || exit 1
ensure_backend_tls "${GATEWAY_NAME}-backend-tls" "${GATEWAY_NAME}-backend" || exit 1
ensure_admin_mtls "${GATEWAY_NAME}-admin-mtls-ca" "${GATEWAY_NAME}-admin-mtls-client" \
  "${PROJECT_DIR}/mtls/admin-ca.pem" "${GATEWAY_NAME}" || exit 1
echo ""

# --- Step 1: CDK pass 1 — ECR repository only ---
# The ECS service can't start until its image exists, so the stack splits the
# deploy in two: pass 1 creates just the ECR repo; we build+push; pass 2 (below)
# brings up the full stack. See cdk/README.md "CDK context variables".
#
# Pass 1 is FIRST-DEPLOY ONLY. Its template holds exactly one resource (the ECR
# repo), so deploying it over a stack that already reached pass 2 makes
# CloudFormation delete the ~50 resources absent from it: the RDS instance
# (deletionProtection false + RemovalPolicy.DESTROY + 1-day backups, so the
# gateway's store is gone), the ALB, the ECS service, the secrets, the log group,
# the VPC. Re-running deploy.sh must therefore go straight to build + pass 2, which
# is also what preserves TaskSg — recreating it would silently drop any rule on a
# reused endpoint's SG that references it (docs/deployment.md, "Reusing an existing
# VPC").
#
# Read the current status, keeping stderr out of the value (see classify_stack_query).
STACK_ERR_FILE="$(mktemp)"
set +e
STACK_OUT="$(aws cloudformation describe-stacks --stack-name ClaudeGatewayStack \
  --query 'Stacks[0].StackStatus' --output text 2>"$STACK_ERR_FILE")"
STACK_RC=$?
set -e
STACK_ERR="$(cat "$STACK_ERR_FILE")"
rm -f "$STACK_ERR_FILE"

STACK_STATUS="$(classify_stack_query "$STACK_RC" "$STACK_OUT" "$STACK_ERR")" || {
  echo "❌ Could not determine the ClaudeGatewayStack status, so deploy.sh cannot"
  echo "   tell a first deploy from an existing one — refusing to continue, because"
  echo "   guessing wrong runs a repo-only deploy that would delete the RDS instance"
  echo "   and the rest of the running stack. Fix the AWS call and re-run:"
  echo "   $STACK_ERR"
  exit 1
}

# Only the pass-1 decision is made here. Every other status is CDK's to report — this
# script does not re-implement CloudFormation's status list, because cdk deploy
# already recovers most of them and a pre-emptive bail would turn self-healing cases
# into hard failures. Which statuses those are, and what to do about the ones CDK
# can't take unattended: docs/deployment.md, "Track B — CDK (two-pass)".
if needs_pass_one "$STACK_STATUS"; then
  echo "Step 1/5: Pass 1 — creating the ECR repository (CDK)..."
  npx cdk deploy --require-approval never -c imageReady=false "${CDK_CTX[@]}"
  echo "✅ ECR repository created"
else
  echo "Step 1/5: stack exists ($STACK_STATUS) — skipping pass 1 (a repo-only deploy would delete the ALB/RDS/service)."
fi
echo ""

# --- Step 2: Get outputs ---
echo "Step 2/5: Reading stack outputs..."
ECR_URI=$(aws cloudformation describe-stacks --stack-name ClaudeGatewayStack \
  --query "Stacks[0].Outputs[?OutputKey=='EcrRepositoryUri'].OutputValue" --output text)
# Now that pass 1 can be skipped, this can run against a stack that has no
# EcrRepositoryUri output at all — and `--output text` prints the literal string
# "None" for a query that matched nothing. Catch that here: left alone it flows into
# REPO_NAME and the rename guard below blames a GATEWAY_NAME change that never
# happened.
if [ -z "$ECR_URI" ] || [ "$ECR_URI" = "None" ]; then
  echo "❌ ClaudeGatewayStack has no EcrRepositoryUri output, so there is nowhere to"
  echo "   push the image. This is NOT a GATEWAY_NAME problem: either the stack predates"
  echo "   that output, or its pass 1 never completed. (Status before this run:"
  echo "   ${STACK_STATUS:-absent}.) Deploy pass 2 by hand (docs/deployment.md, Track B)"
  echo "   or tear down and deploy fresh (docs/teardown.md)."
  exit 1
fi
# The repo name the stack actually created, taken from the URI — this is what the
# CodeBuild IAM policy and docker tags must reference (never assume GATEWAY_NAME
# alone, so a name mismatch with the stack can't break the push).
REPO_NAME="${ECR_URI##*/}"
echo "   ECR: $ECR_URI (repo: $REPO_NAME)"

# Renaming a deployed gateway in place isn't supported: pass 2 would replace the ECR
# repo, leaving the service pulling from an empty one. Fail here rather than at a
# confusing ECS pull error. See cdk/README.md (GATEWAY_NAME).
if [ "$REPO_NAME" != "$GATEWAY_NAME" ]; then
  echo "❌ GATEWAY_NAME is '$GATEWAY_NAME' but this stack's repo is '$REPO_NAME'. Set it"
  echo "   back, or tear down (docs/teardown.md) and deploy fresh under the new name."
  exit 1
fi
echo ""

# --- Step 3: Build and push image ---
echo "Step 3/5: Building and pushing gateway image..."

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
# Region-suffixed: CodeBuild requires its S3 source bucket in the PROJECT's region,
# so the bucket name must vary by region (an account-global name would leave the
# bucket in the first region and fail a build in any other). See the single-region
# scope note below.
BUCKET="claude-gateway-build-${ACCOUNT_ID}-${DEPLOY_REGION}"
# Create the S3 build bucket BEFORE the CodeBuild project, which references it as
# its source location — create-project fails with "Bucket ... does not exist"
# otherwise (only bites a first-ever run, where the project doesn't yet exist).
# Fails closed if another account owns the name; see ensure_build_bucket.
ensure_build_bucket "$BUCKET" "$ACCOUNT_ID" "$DEPLOY_REGION" || exit 1

# CodeBuild role + policy. The project has a FIXED name (CodeBuild projects are
# region-scoped, so the same name in another region is a separate project); the
# role has a FIXED name and IAM is global. The inline policy is scoped to THIS
# deploy's ECR repo + region, so re-assert it on EVERY run (idempotent overwrite)
# instead of only at first project creation — otherwise redeploying with a
# different gatewayName leaves the role authorized for the previous repo and the
# build fails with an opaque ECR AccessDenied.
#
# SCOPE: deploy.sh targets ONE active region per account. The shared global role
# means concurrent deployments in multiple regions (or under different gateway
# names) overwrite each other's policy — give the role + project per-region/-name
# suffixes if you truly need them side by side. See cdk/README.md (DEPLOY_REGION).
# A bare `|| true` here would also swallow "you may not create roles", which then
# resurfaces as a baffling put-role-policy failure below. Tolerate ONLY "the role is
# already there"; anything else aborts with the API's own message.
ROLE_ERR_FILE="$(mktemp)"
set +e
aws iam create-role --role-name claude-gateway-codebuild \
  --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"codebuild.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
  >/dev/null 2>"$ROLE_ERR_FILE"
ROLE_RC=$?
set -e
if [ "$ROLE_RC" -ne 0 ] && ! grep -q 'EntityAlreadyExists' "$ROLE_ERR_FILE"; then
  echo "❌ Could not create the CodeBuild role claude-gateway-codebuild:"
  sed 's/^/   /' "$ROLE_ERR_FILE"
  rm -f "$ROLE_ERR_FILE"
  exit 1
fi
rm -f "$ROLE_ERR_FILE"

# The build writes its logs to one group, named explicitly on the project below, so the
# role may write only there. was "Resource":"*".
CB_LOG_GROUP="/aws/codebuild/claude-gateway-build"
CB_LOG_GROUP_ARN="arn:aws:logs:${DEPLOY_REGION}:${ACCOUNT_ID}:log-group:${CB_LOG_GROUP}"
CB_LOGS="{\"cloudWatchLogs\":{\"status\":\"ENABLED\",\"groupName\":\"${CB_LOG_GROUP}\"}}"

# The S3 grant is conditioned on aws:ResourceAccount, so the role can read source only
# from a bucket in THIS account. If the build bucket is ever deleted (teardown) and
# someone else takes the name, a later start-build fails instead of building their files.
#
# No 2>/dev/null: put-role-policy is quiet on success, and this now runs on EVERY
# deploy — silencing it would turn a real IAM failure into the script dying right
# after "Step 3/5" with nothing printed (set -e, no `|| true`).
aws iam put-role-policy --role-name claude-gateway-codebuild --policy-name build-perms \
  --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"s3:GetObject\",\"s3:ListBucket\"],\"Resource\":[\"arn:aws:s3:::${BUCKET}\",\"arn:aws:s3:::${BUCKET}/*\"],\"Condition\":{\"StringEquals\":{\"aws:ResourceAccount\":\"${ACCOUNT_ID}\"}}},{\"Effect\":\"Allow\",\"Action\":[\"ecr:GetAuthorizationToken\"],\"Resource\":\"*\"},{\"Effect\":\"Allow\",\"Action\":[\"ecr:BatchCheckLayerAvailability\",\"ecr:GetDownloadUrlForLayer\",\"ecr:BatchGetImage\",\"ecr:PutImage\",\"ecr:InitiateLayerUpload\",\"ecr:UploadLayerPart\",\"ecr:CompleteLayerUpload\"],\"Resource\":\"arn:aws:ecr:${DEPLOY_REGION}:${ACCOUNT_ID}:repository/${REPO_NAME}\"},{\"Effect\":\"Allow\",\"Action\":[\"logs:CreateLogGroup\",\"logs:CreateLogStream\",\"logs:PutLogEvents\"],\"Resource\":[\"${CB_LOG_GROUP_ARN}\",\"${CB_LOG_GROUP_ARN}:*\"]}]}"

# IAM is eventually consistent, and the policy above is scoped to THIS deploy's ECR
# repo and region — so any repo/region change rewrites it, on a run where the project
# already exists. Wait after every (re)assertion, not only at project creation, or a
# build can start against a policy that hasn't propagated → ECR AccessDenied.
sleep 10  # IAM propagation for the (re)asserted role policy

# The project's S3 source must track $BUCKET, so assert it on EVERY run — create it
# on a first deploy, else UPDATE an existing project's source. A project created by
# an earlier version of this script points at the old unsuffixed
# claude-gateway-build-${ACCOUNT_ID} bucket; since we now upload to the
# region-suffixed bucket and the role policy above grants only that one, leaving the
# stale source in place makes start-build fail while downloading its source.
CB_SOURCE="{\"type\":\"S3\",\"location\":\"${BUCKET}/\",\"buildspec\":\"buildspec.yml\"}"
if ! aws codebuild batch-get-projects --names claude-gateway-build --query "projects[0].name" --output text 2>/dev/null | grep -q claude-gateway-build; then
  echo "   Creating CodeBuild project..."
  aws codebuild create-project --name claude-gateway-build \
    --source "$CB_SOURCE" \
    --artifacts '{"type":"NO_ARTIFACTS"}' \
    --environment '{"type":"LINUX_CONTAINER","image":"aws/codebuild/standard:7.0","computeType":"BUILD_GENERAL1_SMALL","privilegedMode":true}' \
    --logs-config "$CB_LOGS" \
    --service-role "arn:aws:iam::${ACCOUNT_ID}:role/claude-gateway-codebuild" >/dev/null
else
  aws codebuild update-project --name claude-gateway-build \
    --source "$CB_SOURCE" \
    --logs-config "$CB_LOGS" \
    --service-role "arn:aws:iam::${ACCOUNT_ID}:role/claude-gateway-codebuild" >/dev/null
fi

# LINUX_BINARY was resolved by the preflight above (before any AWS call), so a
# missing binary fails fast there instead of here — after the ECR repo, S3
# bucket, and IAM role already exist (#262).

# Stamp gateway.yaml from the COMMITTED template via stamp-config.sh — the SAME
# path setup.sh uses (setup.sh Step 2a) — instead of maintaining a second inline
# copy of the config here. This is what wires telemetry: the template's
# `telemetry.forward_to: http://localhost:4318` block (the gateway's own ADOT
# collector sidecar, which relays to CloudWatch via SigV4 on the task role) only
# reaches the image through this stamp. The old inline heredoc omitted it, so
# telemetry forwarding was silently off even though the CDK task runs the sidecar.
# The sidecar + `CLAUDE_GATEWAY_ALLOW_LOOPBACK=1` (needed to push to localhost past
# the SSRF guard) come from the CDK stack this script deploys, so no extra wiring is
# needed here. Stamping also keeps the model catalog + store wiring in lockstep with
# the template, so a template change can't skip this convenience path.
# AWS_REGION here is the Bedrock endpoint region (the upstream `region:` the
# template bakes); DB_NAME defaults inside stamp-config.sh to match the stack.
# Refuse to build from a template that's behind config published from the Admin Center (see the helper).
# shellcheck source=console-config-guard.sh
source "${SCRIPT_DIR}/console-config-guard.sh"
console_config_guard "${PROJECT_DIR}" || exit 1
# Written next to the Dockerfile like setup.sh does (gitignored): the Admin Center reads this stamped file.
echo "   Stamping gateway.yaml from gateway.yaml.template..."
PUBLIC_URL="https://${GATEWAY_HOSTNAME}" \
AWS_REGION="${BEDROCK_REGION}" \
OIDC_ISSUER="${OIDC_ISSUER}" \
OIDC_CLIENT_ID="${OIDC_CLIENT_ID}" \
ALLOWED_EMAIL_DOMAINS="${ALLOWED_EMAIL_DOMAINS}" \
ALLOW_CIDR="${ALLOW_CIDR}" \
VPC_CIDR="${VPC_CIDR}" \
CONSOLE_URL="${CONSOLE_URL:-}" \
TEMPLATE="${PROJECT_DIR}/gateway.yaml.template" \
OUT="${PROJECT_DIR}/gateway.yaml" \
  "${SCRIPT_DIR}/stamp-config.sh"
# Tag = <claude version>-<first 12 hex of the stamped config's sha256>, as setup.sh does: the config is baked into
# the image, so a config edit gets a new tag (and a real rollout) by construction, and the console can tell which
# saved config is running. CLAUDE_VERSION defaults to setup.sh's pin, the version the staged binary must match.
CLAUDE_VERSION="${CLAUDE_VERSION:-$(sed -n 's/^CLAUDE_VERSION="${CLAUDE_VERSION:-\(.*\)}"$/\1/p' "${SCRIPT_DIR}/setup.sh")}"
PINNED_TAG="${IMAGE_TAG:-}"
IMAGE_TAG="${IMAGE_TAG:-${CLAUDE_VERSION}-$(shasum -a 256 "${PROJECT_DIR}/gateway.yaml" | cut -c1-12)}"
if [[ "${REBUILD:-}" == 1 ]]; then  # see next_rebuild_tag
  [[ -z "${PINNED_TAG}" ]] || { echo "❌ REBUILD=1 picks the tag itself: unset IMAGE_TAG" >&2; exit 1; }
  # shellcheck disable=SC2046  # one tag per word
  IMAGE_TAG="$(next_rebuild_tag "${IMAGE_TAG}" $(aws ecr describe-images --repository-name "${REPO_NAME}" --query 'imageDetails[].imageTags[]' --output text))"
  echo "   REBUILD=1: building the same config again"
fi
echo "   Image tag: ${IMAGE_TAG}"

# Build via the COMMITTED distroless Dockerfile (cdk/Dockerfile), not a second
# inline copy. It expects ./claude and ./gateway.yaml in the build context and must
# be built --platform=linux/amd64 --provenance=false (the binary is linux/amd64;
# buildx OCI image indexes are rejected by some runtimes). Mirrors setup.sh's build.
cat > /tmp/gw-buildspec.yml <<EOF
version: 0.2
phases:
  pre_build:
    commands:
      - aws ecr get-login-password --region ${DEPLOY_REGION} | docker login --username AWS --password-stdin ${ECR_URI}
  build:
    commands:
      - docker build --platform=linux/amd64 --provenance=false -t ${REPO_NAME} .
      - docker tag ${REPO_NAME}:latest ${ECR_URI}:${IMAGE_TAG}
  post_build:
    commands:
      - docker push ${ECR_URI}:${IMAGE_TAG}
EOF

put_build_input "$BUCKET" buildspec.yml /tmp/gw-buildspec.yml "$ACCOUNT_ID" "$DEPLOY_REGION"
# The Dockerfile bakes the RDS CA bundle too (store.postgres_url uses sslmode=verify-full).
put_build_input "$BUCKET" rds-ca-bundle.pem "${PROJECT_DIR}/rds-ca-bundle.pem" "$ACCOUNT_ID" "$DEPLOY_REGION"
put_build_input "$BUCKET" Dockerfile "${PROJECT_DIR}/Dockerfile" "$ACCOUNT_ID" "$DEPLOY_REGION"
put_build_input "$BUCKET" gateway.yaml "${PROJECT_DIR}/gateway.yaml" "$ACCOUNT_ID" "$DEPLOY_REGION"
put_build_input "$BUCKET" claude "$LINUX_BINARY" "$ACCOUNT_ID" "$DEPLOY_REGION"

if aws ecr describe-images --repository-name "${REPO_NAME}" --image-ids imageTag="${IMAGE_TAG}" >/dev/null 2>&1; then
  echo "✅ ${IMAGE_TAG} is already in ECR (same binary and config); not rebuilding"
else
echo "   Starting build..."
BUILD_ID=$(aws codebuild start-build --project-name claude-gateway-build --query "build.id" --output text)

# buildStatus is one of SUCCEEDED | FAILED | FAULT | TIMED_OUT | IN_PROGRESS | STOPPED, so
# every value except IN_PROGRESS is terminal. FAULT (CodeBuild-side fault) and TIMED_OUT
# (the project's 60-minute default) must be caught here too, or this loop polls a finished
# build forever and the deploy never returns.
echo "   Waiting for build to complete..."
while true; do
  STATUS=$(aws codebuild batch-get-builds --ids "$BUILD_ID" --query "builds[0].buildStatus" --output text)
  if [ "$STATUS" = "SUCCEEDED" ]; then
    echo "✅ Image built and pushed to ECR"
    break
  elif [ "$STATUS" = "FAILED" ] || [ "$STATUS" = "STOPPED" ] || [ "$STATUS" = "FAULT" ] || [ "$STATUS" = "TIMED_OUT" ]; then
    echo "❌ Build failed: $STATUS"
    exit 1
  fi
  sleep 10
done
fi
echo ""

# --- Step 4: CDK pass 2 — full stack incl. the Fargate service ---
# The image now exists in ECR, so pass 2 brings up the service (desiredCount 2)
# behind the internal ALB. cdk deploy blocks until the service is stable, so no
# manual `update-service` scale-up is needed.
#
# Reusing a VPC? The tasks this pass starts must be able to reach the reused
# interface endpoints on 443 or the service never stabilizes and the whole pass rolls
# back. Authorize that BEFORE the first run — from the VPC CIDR, which needs no
# resource to exist yet — then tighten to TaskSg afterwards. See docs/deployment.md,
# "Reusing an existing VPC".
echo "Step 4/5: Pass 2 — deploying the full stack (CDK)..."
npx cdk deploy --require-approval never -c imageReady=true "${CDK_CTX[@]}" -c "imageTag=${IMAGE_TAG}" --parameters "ImageTag=${IMAGE_TAG}"
echo "✅ Full stack deployed"
echo ""

# --- Step 4b: Seed the OIDC client secret ---
# The stack creates <gatewayName>-oidc-client-secret with a CDK-generated
# placeholder (NOT a fixed value — so this seed survives future deploys instead of
# being reset). Inject the real secret from .env now that the secret exists (pass 1
# doesn't create it). The task reads it as the OIDC_CLIENT_SECRET env var; it is
# never baked into the image. This mirrors setup.sh's Secrets Manager seeding.
echo "Step 4b: Seeding the OIDC client secret into Secrets Manager..."
aws secretsmanager put-secret-value \
  --secret-id "${GATEWAY_NAME}-oidc-client-secret" \
  --secret-string "${OIDC_CLIENT_SECRET}" >/dev/null
# ECS resolves Secrets Manager values at task launch, so the tasks pass 2 already
# started still hold the old placeholder. Force a fresh deployment to pick up the
# seeded value, then block until the service is stable. (cluster + service are both
# named GATEWAY_NAME.)
aws ecs update-service --cluster "${GATEWAY_NAME}" --service "${GATEWAY_NAME}" \
  --force-new-deployment >/dev/null
echo "   Waiting for the service to redeploy with the seeded secret..."
aws ecs wait services-stable --cluster "${GATEWAY_NAME}" --services "${GATEWAY_NAME}"
echo "✅ OIDC client secret seeded and service redeployed"
echo ""

# --- Step 5: Verify ---
# The gateway sits behind an INTERNAL ALB (private IPs by design), so this probe
# only succeeds from a host with a private network path to the VPC (in-VPC, VPN,
# Direct Connect, peering, Transit Gateway, etc.). Bound the curl with an explicit
# --connect-timeout/--max-time: without them it hangs on the TCP connect when run
# from a host that can't route to the private ALB, making an already-finished
# deploy look stuck. A failure here is EXPECTED when there is no network path and
# does NOT mean the deploy failed — the stack/service are already up by this point.
echo "Step 5/5: Verifying the gateway..."
RESPONSE=$(curl -s --connect-timeout 5 --max-time 15 \
  "https://${GATEWAY_HOSTNAME}/.well-known/oauth-authorization-server" 2>/dev/null || echo "")
if echo "$RESPONSE" | grep -q "device_authorization_endpoint"; then
  echo "✅ Gateway is live at https://${GATEWAY_HOSTNAME}"
else
  echo "ℹ️  Could not reach the gateway from here within the timeout — this is EXPECTED"
  echo "    when this host has no private network path to the VPC (VPN, Direct Connect,"
  echo "    in-VPC, etc.); the ALB is internal (private IPs only). The deploy itself is"
  echo "    complete. Verify from a host with a network path to the VPC with:"
  echo "      curl https://${GATEWAY_HOSTNAME}/.well-known/oauth-authorization-server"
fi

echo ""
echo "=== Deploy Complete ==="
echo ""
echo "Next steps:"
echo "  1. Push managed settings to developer machines:"
echo "     {\"forceLoginMethod\":\"gateway\",\"forceLoginGatewayUrl\":\"https://${GATEWAY_HOSTNAME}\"}"
echo ""
echo "  2. Developers run: claude /login"
echo ""
echo "  To tear down: see docs/teardown.md (aws cloudformation delete-stack --stack-name ClaudeGatewayStack, then the secrets)"

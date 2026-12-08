#!/usr/bin/env bash
# Tests for deploy.sh's pass-1 safety gate (DEPLOY_SH_LIB_ONLY=1 gate). Self-
# contained (no bats): plain bash assertions, no AWS account, no network.
# Run from anywhere:
#   ./test/deploy-helpers.test.sh
#
# Why this file exists: pass 1 (`-c imageReady=false`) deploys a template holding
# only the ECR repo, so running it over a stack that reached pass 2 tells
# CloudFormation to delete the ~50 resources absent from it — the RDS instance and
# the gateway's store included. The whole protection is two string→branch decisions,
# so they get asserted here rather than reasoned about:
#   - classify_stack_query: not-found means "first deploy"; ANY other failure aborts
#   - needs_pass_one:       the destructive branch's narrow allowlist
# It also covers ensure_build_bucket, which keeps Step 3 from uploading build input
# to a same-named bucket in someone else's account.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="${REPO_ROOT}/cdk/scripts/deploy.sh"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; [[ -n "${2:-}" ]] && echo "         $2"; }

# Load only the helpers (the gate returns before the .env load and the required-env
# checks, so no AWS credentials or config are involved).
# shellcheck disable=SC1090
DEPLOY_SH_LIB_ONLY=1 source "${DEPLOY}" || { echo "FATAL: could not source ${DEPLOY}"; exit 1; }
# deploy.sh sets -e when sourced; undo it so a failed assertion doesn't abort the run.
set +e

echo "deploy-helpers.test.sh"

# ── 1. classify_stack_query — the query is a safety control, so it fails CLOSED ──
NOT_FOUND='An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id ClaudeGatewayStack does not exist'

out="$(classify_stack_query 0 'CREATE_COMPLETE' '')"
if [[ "$?" -eq 0 && "${out}" == "CREATE_COMPLETE" ]]; then
  pass "rc=0 yields the status verbatim"
else
  fail "rc=0 yields the status verbatim" "got '${out}'"
fi

out="$(classify_stack_query 255 '' "${NOT_FOUND}")"
if [[ "$?" -eq 0 && -z "${out}" ]]; then
  pass "ValidationError/does-not-exist yields an empty status (first deploy)"
else
  fail "ValidationError/does-not-exist yields an empty status (first deploy)" "got '${out}'"
fi

# Anything that is not an explicit not-found must abort. An empty status here would
# read as "no stack yet" and run the destructive pass against a live stack.
for err in \
  'An error occurred (ExpiredToken) when calling the DescribeStacks operation: The security token included in the request is expired' \
  'An error occurred (Throttling) when calling the DescribeStacks operation: Rate exceeded' \
  'An error occurred (AccessDenied) when calling the DescribeStacks operation: not authorized' \
  'Could not connect to the endpoint URL: "https://cloudformation.us-east-1.amazonaws.com/"' \
  ''
do
  label="${err:0:46}"; label="${label:-<empty stderr>}"
  if classify_stack_query 255 '' "${err}" >/dev/null 2>&1; then
    fail "query failure aborts: ${label}" "expected non-zero exit"
  else
    pass "query failure aborts: ${label}"
  fi
done

# A CLI that succeeds while warning on stderr (urllib3 NotOpenSSLWarning on some
# macOS Pythons) must not contaminate the status — this is why stdout and stderr are
# captured separately at the call site instead of with 2>&1.
out="$(classify_stack_query 0 'ROLLBACK_COMPLETE' 'urllib3/__init__.py:35: NotOpenSSLWarning: urllib3 v2 only supports OpenSSL 1.1.1+')"
if [[ "${out}" == "ROLLBACK_COMPLETE" ]] && needs_pass_one "${out}"; then
  pass "a stderr warning alongside a successful query leaves the status recoverable"
else
  fail "a stderr warning alongside a successful query leaves the status recoverable" "got '${out}'"
fi

# ── 2. needs_pass_one — the destructive branch's allowlist ─────────────────────
# RUN pass 1: no stack, or a stack provably holding no resources.
for status in "" ROLLBACK_COMPLETE REVIEW_IN_PROGRESS DELETE_COMPLETE; do
  if needs_pass_one "${status}"; then
    pass "runs pass 1 for '${status:-<absent>}'"
  else
    fail "runs pass 1 for '${status:-<absent>}'" "expected the pass-1 branch"
  fi
done

# SKIP pass 1: anything holding resources. The invented status stands in for a future
# CloudFormation value, which must fail closed (skip) rather than fall into the
# destructive branch.
for status in CREATE_COMPLETE UPDATE_COMPLETE UPDATE_ROLLBACK_COMPLETE \
              UPDATE_FAILED IMPORT_COMPLETE IMPORT_ROLLBACK_COMPLETE \
              UPDATE_COMPLETE_CLEANUP_IN_PROGRESS DELETE_FAILED CREATE_FAILED \
              SOME_FUTURE_STATUS_CLOUDFORMATION_ADDS_LATER
do
  if needs_pass_one "${status}"; then
    fail "skips pass 1 for '${status}'" "would deploy the repo-only template over a live stack"
  else
    pass "skips pass 1 for '${status}'"
  fi
done

# ── 3. Statuses whose recovery is deliberately left to CDK ────────────────────
# deploy.sh does not re-implement CloudFormation's status list, so these must all
# take the SKIP branch rather than being special-cased. Checked against the pinned
# CDK's own handling (2.1133.0): it waits out *_IN_PROGRESS, deletes and recreates a
# failed first create, and asks before rolling a fail-paused stack forward.
for status in CREATE_IN_PROGRESS UPDATE_IN_PROGRESS DELETE_IN_PROGRESS \
              ROLLBACK_IN_PROGRESS UPDATE_ROLLBACK_IN_PROGRESS \
              UPDATE_COMPLETE_CLEANUP_IN_PROGRESS \
              ROLLBACK_FAILED UPDATE_ROLLBACK_FAILED DELETE_FAILED
do
  if needs_pass_one "${status}"; then
    fail "leaves '${status}' to CDK" "took the destructive pass-1 branch"
  else
    pass "leaves '${status}' to CDK"
  fi
done

# ── 4. find_linux_binary — the Step 3 prerequisite, checked before any AWS call ─
# #262: the binary used to be located in Step 3, after the ECR repo, S3 bucket,
# and IAM role already existed. It is now resolved by the preflight up front,
# so these assert the locator itself against scratch dirs (the script's own cwd
# layout: cdk/ with an optional linux-x64/ beside it).
SCRATCH="$(mktemp -d)"
trap 'rm -rf "${SCRATCH}"' EXIT
mkdir -p "${SCRATCH}/cdk/linux-x64" "${SCRATCH}/linux-x64"
touch "${SCRATCH}/cdk/linux-x64/claude" "${SCRATCH}/linux-x64/claude"
touch "${SCRATCH}/cdk/claude" "${SCRATCH}/claude"

# Every accepted layout resolves (first match wins, mirroring the call site).
# Paths keep their ../ form — identical file, same as the script always used.
out="$(find_linux_binary "${SCRATCH}/cdk")"
if [[ "$?" -eq 0 && "${out}" == "${SCRATCH}/cdk/../linux-x64/claude" ]]; then
  pass "prefers the README step 5 linux-x64/ layout beside cdk/"
else
  fail "prefers the README step 5 linux-x64/ layout beside cdk/" "got '${out}'"
fi
rm "${SCRATCH}/linux-x64/claude"
out="$(find_linux_binary "${SCRATCH}/cdk")"
if [[ "$?" -eq 0 && "${out}" == "${SCRATCH}/cdk/linux-x64/claude" ]]; then
  pass "falls back to linux-x64/ inside cdk/"
else
  fail "falls back to linux-x64/ inside cdk/" "got '${out}'"
fi
rm "${SCRATCH}/cdk/linux-x64/claude"
out="$(find_linux_binary "${SCRATCH}/cdk")"
if [[ "$?" -eq 0 && "${out}" == "${SCRATCH}/cdk/claude" ]]; then
  pass "falls back to ./claude (the tracked Dockerfile's location)"
else
  fail "falls back to ./claude (the tracked Dockerfile's location)" "got '${out}'"
fi
rm "${SCRATCH}/cdk/claude"
out="$(find_linux_binary "${SCRATCH}/cdk")"
if [[ "$?" -eq 0 && "${out}" == "${SCRATCH}/cdk/../claude" ]]; then
  pass "falls back to ../claude"
else
  fail "falls back to ../claude" "got '${out}'"
fi

# Absent everywhere: silent, non-zero — the caller prints the fix, not this.
rm "${SCRATCH}/claude"
out="$(find_linux_binary "${SCRATCH}/cdk")"
if [[ "$?" -ne 0 && -z "${out}" ]]; then
  pass "missing binary fails silently for the caller to report"
else
  fail "missing binary fails silently for the caller to report" "got '${out}'"
fi

# ── 5. Step 0: the secrets the stack reads by name ──
# classify_secret_query fails closed, like classify_stack_query.
RNF='An error occurred (ResourceNotFoundException) when calling the DescribeSecret operation: Secrets Manager can'"'"'t find the specified secret.'
[[ "$(classify_secret_query 0 None '')" == "present" ]] && pass "secret: rc=0, no DeletedDate → present" || fail "secret: rc=0, no DeletedDate → present"
[[ "$(classify_secret_query 0 '2026-11-01T00:00:00+00:00' '')" == "deleted" ]] && pass "secret: rc=0 with DeletedDate → deleted" || fail "secret: rc=0 with DeletedDate → deleted"
[[ "$(classify_secret_query 254 '' "${RNF}")" == "absent" ]] && pass "secret: ResourceNotFoundException → absent" || fail "secret: ResourceNotFoundException → absent"
for err in \
  'An error occurred (ExpiredTokenException) when calling the DescribeSecret operation: The security token included in the request is expired' \
  'An error occurred (AccessDeniedException) when calling the DescribeSecret operation: not authorized' \
  'An error occurred (ThrottlingException) when calling the DescribeSecret operation: Rate exceeded' \
  ''
do
  label="${err:0:48}"; label="${label:-<empty stderr>}"
  if classify_secret_query 255 '' "${err}" >/dev/null 2>&1; then
    fail "secret query failure aborts: ${label}" "expected non-zero exit"
  else
    pass "secret query failure aborts: ${label}"
  fi
done

# A stand-in for the AWS CLI, backed by files in $STORE: <name> is a secret's value,
# <name>.deleted marks one scheduled for deletion. create-secret appends to
# created.log. AWS_STUB_FAIL makes describe-secret fail; AWS_STUB_CREATE_FAIL makes
# create-secret fail. Shell functions take precedence over the aws binary.
STORE="${SCRATCH}/store"
reset_store() { rm -rf "${STORE}"; mkdir -p "${STORE}"; : > "${STORE}/created.log"; unset AWS_STUB_FAIL AWS_STUB_CREATE_FAIL; }
aws() {
  local op="$2" id="" name="" val=""
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
      --secret-id) id="$2"; shift 2 ;;
      --name) name="$2"; shift 2 ;;
      --secret-string) val="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  case "$op" in
    describe-secret)
      if [ -n "${AWS_STUB_FAIL:-}" ]; then echo "${AWS_STUB_FAIL}" >&2; return 255; fi
      if [ -f "${STORE}/${id}.deleted" ]; then echo '2026-11-01T00:00:00+00:00'; return 0; fi
      if [ -f "${STORE}/${id}" ]; then echo None; return 0; fi
      echo "${RNF}" >&2; return 254 ;;
    get-secret-value) cat "${STORE}/${id}" ;;
    create-secret)
      if [ -n "${AWS_STUB_CREATE_FAIL:-}" ]; then echo "An error occurred (AccessDeniedException) when calling the CreateSecret operation" >&2; return 254; fi
      case "$val" in file://*) cp "${val#file://}" "${STORE}/${name}" ;; *) printf '%s' "$val" > "${STORE}/${name}" ;; esac
      echo "${name}" >> "${STORE}/created.log" ;;
    *) echo "aws stub: unexpected $op" >&2; return 1 ;;
  esac
}
created() { grep -c . "${STORE}/created.log"; }
pem_field() { python3 -c 'import json,sys;sys.stdout.write(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }
CAF="${SCRATCH}/cdk/mtls/admin-ca.pem"

# Random keys: created once, 44 base64 chars, no trailing newline, never overwritten.
reset_store
if ensure_random_secret gw-admin-write-key "d" >/dev/null && [[ "$(created)" == 1 ]] \
   && [[ "$(wc -c < "${STORE}/gw-admin-write-key" | tr -d ' ')" == 44 ]]; then
  # 32 bytes base64-encode to exactly 44 characters, so 44 bytes on disk means no newline.
  pass "admin key: created as 44 base64 chars with no newline"
else
  fail "admin key: created as 44 base64 chars with no newline" "$(cat "${STORE}/created.log")"
fi
before="$(cat "${STORE}/gw-admin-write-key")"
if ensure_random_secret gw-admin-write-key "d" >/dev/null && [[ "$(created)" == 1 && "$(cat "${STORE}/gw-admin-write-key")" == "${before}" ]]; then
  pass "admin key: an existing secret is left as is"
else
  fail "admin key: an existing secret is left as is"
fi
touch "${STORE}/gw-admin-read-key.deleted"
out="$(ensure_random_secret gw-admin-read-key "d" 2>&1)"
if [[ "$?" -ne 0 && "${out}" == *"restore-secret --secret-id gw-admin-read-key"* && "$(created)" == 1 ]]; then
  pass "admin key: a secret pending deletion stops the deploy with the restore command"
else
  fail "admin key: a secret pending deletion stops the deploy with the restore command" "${out}"
fi
AWS_STUB_FAIL='An error occurred (ExpiredTokenException) when calling the DescribeSecret operation: expired'
out="$(ensure_random_secret gw-other-key "d" 2>&1)"
if [[ "$?" -ne 0 && "${out}" == *ExpiredTokenException* && "$(created)" == 1 ]]; then
  pass "admin key: a failed lookup stops the deploy and creates nothing"
else
  fail "admin key: a failed lookup stops the deploy and creates nothing" "${out}"
fi

# Backend TLS: JSON {cert, key} with the requested CN and SAN.
reset_store
if ensure_backend_tls gw-backend-tls gw-backend >/dev/null \
   && pem_field "${STORE}/gw-backend-tls" cert | openssl x509 -noout -text 2>/dev/null | grep -q 'DNS:gw-backend' \
   && pem_field "${STORE}/gw-backend-tls" key | grep -q 'PRIVATE KEY'; then
  pass "backend TLS: created with CN/SAN gw-backend and its key"
else
  fail "backend TLS: created with CN/SAN gw-backend and its key"
fi

# Admin mTLS, fresh: CA + client created, CA file written 644 and equal to the secret,
# client chains to the CA, carries clientAuth, and is signed with SHA-256.
reset_store; rm -rf "${SCRATCH}/cdk/mtls"
if ensure_admin_mtls gw-admin-mtls-ca gw-admin-mtls-client "${CAF}" gw >/dev/null 2>&1 \
   && [[ "$(created)" == 2 && -f "${CAF}" ]]; then
  pass "mtls fresh: CA and client secrets created, CA file written"
else
  fail "mtls fresh: CA and client secrets created, CA file written" "$(cat "${STORE}/created.log")"
fi
pem_field "${STORE}/gw-admin-mtls-ca" cert > "${SCRATCH}/ca.pem"
pem_field "${STORE}/gw-admin-mtls-client" cert > "${SCRATCH}/client.pem"
[[ "$(stat -f %Lp "${CAF}" 2>/dev/null || stat -c %a "${CAF}")" == 644 ]] && pass "mtls fresh: CA file is mode 644" || fail "mtls fresh: CA file is mode 644"
cmp -s "${CAF}" "${SCRATCH}/ca.pem" && pass "mtls fresh: CA file is the CA secret's certificate" || fail "mtls fresh: CA file is the CA secret's certificate"
if openssl verify -CAfile "${CAF}" "${SCRATCH}/client.pem" >/dev/null 2>&1; then
  pass "mtls fresh: client certificate chains to the CA"
else
  fail "mtls fresh: client certificate chains to the CA"
fi
ctext="$(openssl x509 -in "${SCRATCH}/client.pem" -noout -text 2>/dev/null)"
if [[ "${ctext}" == *"TLS Web Client Authentication"* && "${ctext}" == *"ecdsa-with-SHA256"* && "${ctext}" == *"CN"*"gw-console"* ]]; then
  pass "mtls fresh: client is CN=gw-console, clientAuth, ecdsa-with-SHA256"
else
  fail "mtls fresh: client is CN=gw-console, clientAuth, ecdsa-with-SHA256"
fi
openssl x509 -in "${CAF}" -noout -text 2>/dev/null | grep -q 'CA:TRUE' && pass "mtls fresh: CA has CA:TRUE" || fail "mtls fresh: CA has CA:TRUE"

# Re-run with everything present: nothing created, file untouched.
cp "${CAF}" "${SCRATCH}/ca.before"
if ensure_admin_mtls gw-admin-mtls-ca gw-admin-mtls-client "${CAF}" gw >/dev/null 2>&1 \
   && [[ "$(created)" == 2 ]] && cmp -s "${CAF}" "${SCRATCH}/ca.before"; then
  pass "mtls re-run: nothing created, CA file unchanged"
else
  fail "mtls re-run: nothing created, CA file unchanged"
fi

# CA present, file missing (fresh clone of an existing deployment): file re-written from
# the secret, no second CA.
rm -f "${CAF}"
if ensure_admin_mtls gw-admin-mtls-ca gw-admin-mtls-client "${CAF}" gw >/dev/null 2>&1 \
   && [[ "$(created)" == 2 ]] && cmp -s "${CAF}" "${SCRATCH}/ca.pem"; then
  pass "mtls fresh clone: CA file re-written from the secret, no new CA"
else
  fail "mtls fresh clone: CA file re-written from the secret, no new CA"
fi

# CA file that isn't this CA: refuse (deploying it would swap the trust store).
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -keyout "${SCRATCH}/other-key.pem" \
  -out "${CAF}" -subj "/CN=other" >/dev/null 2>&1
out="$(ensure_admin_mtls gw-admin-mtls-ca gw-admin-mtls-client "${CAF}" gw 2>&1)"
if [[ "$?" -ne 0 && "${out}" == *"doesn't contain the certificate"* && "$(created)" == 2 ]]; then
  pass "mtls: a CA file from another CA stops the deploy"
else
  fail "mtls: a CA file from another CA stops the deploy" "${out}"
fi
# A bundle holding this CA and another (CA rotation) is accepted.
cat "${SCRATCH}/ca.pem" >> "${CAF}"
if ensure_admin_mtls gw-admin-mtls-ca gw-admin-mtls-client "${CAF}" gw >/dev/null 2>&1; then
  pass "mtls: a bundle that includes this CA is accepted (rotation)"
else
  fail "mtls: a bundle that includes this CA is accepted (rotation)"
fi
cp "${SCRATCH}/ca.pem" "${CAF}"

# CA present, client absent: issue a client from the EXISTING CA.
rm -f "${STORE}/gw-admin-mtls-client"
if ensure_admin_mtls gw-admin-mtls-ca gw-admin-mtls-client "${CAF}" gw >/dev/null 2>&1 \
   && [[ "$(created)" == 3 && "$(tail -1 "${STORE}/created.log")" == gw-admin-mtls-client ]] \
   && pem_field "${STORE}/gw-admin-mtls-client" cert > "${SCRATCH}/client2.pem" \
   && openssl verify -CAfile "${SCRATCH}/ca.pem" "${SCRATCH}/client2.pem" >/dev/null 2>&1; then
  pass "mtls: a missing client is issued by the existing CA"
else
  fail "mtls: a missing client is issued by the existing CA" "$(cat "${STORE}/created.log")"
fi

# CA absent, client present: refuse rather than mint a CA that wouldn't trust it.
rm -f "${STORE}/gw-admin-mtls-ca" "${CAF}"
out="$(ensure_admin_mtls gw-admin-mtls-ca gw-admin-mtls-client "${CAF}" gw 2>&1)"
if [[ "$?" -ne 0 && "${out}" == *"A new CA wouldn't trust"* && "$(created)" == 3 && ! -f "${CAF}" ]]; then
  pass "mtls: client without its CA stops the deploy, creates nothing"
else
  fail "mtls: client without its CA stops the deploy, creates nothing" "${out}"
fi

# CA create fails: no CA file is written (the stack would otherwise trust a CA no secret holds).
reset_store; rm -f "${CAF}"; AWS_STUB_CREATE_FAIL=1
out="$(ensure_admin_mtls gw-admin-mtls-ca gw-admin-mtls-client "${CAF}" gw 2>&1)"
if [[ "$?" -ne 0 && ! -f "${CAF}" ]]; then
  pass "mtls: a failed CA create writes no CA file"
else
  fail "mtls: a failed CA create writes no CA file" "${out}"
fi
reset_store

# Lookup failure: stop before creating anything.
AWS_STUB_FAIL='An error occurred (AccessDeniedException) when calling the DescribeSecret operation: denied'
out="$(ensure_admin_mtls gw-admin-mtls-ca gw-admin-mtls-client "${CAF}" gw 2>&1)"
if [[ "$?" -ne 0 && "$(created)" == 0 && ! -f "${CAF}" ]]; then
  pass "mtls: a failed lookup stops the deploy and creates nothing"
else
  fail "mtls: a failed lookup stops the deploy and creates nothing" "${out}"
fi
reset_store
unset -f aws

echo ""
# ── next_rebuild_tag — REBUILD=1 never reuses a tag ──
echo "next_rebuild_tag"
got="$(next_rebuild_tag 2.1.309-61834fd66f86 2.1.309-61834fd66f86)"
[[ "$got" == 2.1.309-r2-61834fd66f86 ]] && pass "first rebuild is r2" || fail "first rebuild is r2" "got $got"
got="$(next_rebuild_tag 2.1.309-61834fd66f86 2.1.309-61834fd66f86 2.1.309-r2-61834fd66f86 2.1.309-r10-61834fd66f86 2.1.309-r3-61834fd66f86)"
[[ "$got" == 2.1.309-r11-61834fd66f86 ]] && pass "after r10 comes r11 (numeric, not text order)" || fail "after r10 comes r11" "got $got"
got="$(next_rebuild_tag 2.1.309-61834fd66f86 2.1.3090-r7-61834fd66f86 2x1x309-r8-61834fd66f86 2.1.309-r4-aaaaaaaaaaaa)"
[[ "$got" == 2.1.309-r2-61834fd66f86 ]] && pass "other versions and configs don't count" || fail "other versions and configs don't count" "got $got"

# ── 6. ensure_build_bucket — never build from a bucket another account owns ──
# The bucket name is derived from the account ID and region, so another account can
# create it first. `aws` is stubbed: head-bucket prints HEAD_ERR to stderr and returns
# HEAD_RC (0 = ours); `s3 mb` returns MB_RC. CALLS records whether the create ran
# (head-bucket runs inside $(...), so its own call isn't recorded here).
NOT_FOUND_ERR='An error occurred (404) when calling the HeadBucket operation: Not Found'
FORBIDDEN_ERR='An error occurred (403) when calling the HeadBucket operation: Forbidden'
CALLS=""
# shellcheck disable=SC2329  # invoked indirectly, by ensure_build_bucket
aws() {
  CALLS+="$1:$2 "
  case "$1 $2" in
    "s3api head-bucket") [[ -n "${HEAD_ERR}" ]] && echo "${HEAD_ERR}" >&2; return "${HEAD_RC}" ;;
    "s3 mb")             return "${MB_RC}" ;;
    *)                   return 99 ;;
  esac
}

HEAD_RC=0 HEAD_ERR="" MB_RC=0 CALLS=""
if ensure_build_bucket b 123456789012 us-east-1 >/dev/null && [[ "${CALLS}" != *"s3:mb"* ]]; then
  pass "a bucket we already own is reused without a create"
else
  fail "a bucket we already own is reused without a create" "calls: ${CALLS}"
fi

HEAD_RC=254 HEAD_ERR="${NOT_FOUND_ERR}" MB_RC=0 CALLS=""
if ensure_build_bucket b 123456789012 us-east-1 >/dev/null && [[ "${CALLS}" == *"s3:mb"* ]]; then
  pass "an absent bucket (404) is created"
else
  fail "an absent bucket (404) is created" "calls: ${CALLS}"
fi

# Another account holds the name, so head-bucket with the expected owner gets 403.
# Abort without trying to create.
HEAD_RC=254 HEAD_ERR="${FORBIDDEN_ERR}" MB_RC=0 CALLS=""
if ensure_build_bucket b 123456789012 us-east-1 >/dev/null 2>&1; then
  fail "a bucket owned by another account (403) aborts the deploy" "expected non-zero exit"
elif [[ "${CALLS}" == *"s3:mb"* ]]; then
  fail "a bucket owned by another account (403) aborts the deploy" "create was attempted: ${CALLS}"
else
  pass "a bucket owned by another account (403) aborts the deploy"
fi

# Any other head-bucket failure (expired credentials, throttling) also aborts.
HEAD_RC=254 HEAD_ERR='An error occurred (400) when calling the HeadBucket operation: Bad Request' MB_RC=0 CALLS=""
if ! ensure_build_bucket b 123456789012 us-east-1 >/dev/null 2>&1 && [[ "${CALLS}" != *"s3:mb"* ]]; then
  pass "a non-404 head-bucket failure aborts without a create"
else
  fail "a non-404 head-bucket failure aborts without a create" "calls: ${CALLS}"
fi

# Someone takes the name between the 404 and our create: BucketAlreadyExists aborts.
HEAD_RC=254 HEAD_ERR="${NOT_FOUND_ERR}" MB_RC=1 CALLS=""
if ensure_build_bucket b 123456789012 us-east-1 >/dev/null 2>&1; then
  fail "a failed create after a 404 aborts the deploy" "expected non-zero exit"
else
  pass "a failed create after a 404 aborts the deploy"
fi

# The ownership check must actually pass the expected owner, or S3 never refuses.
# head-bucket runs inside $(...), so log to a file rather than a variable.
CALLS_FILE="$(mktemp)"
# shellcheck disable=SC2329  # invoked indirectly, by ensure_build_bucket
aws() { echo "$*" >>"${CALLS_FILE}"; return 0; }
ensure_build_bucket b 123456789012 us-east-1 >/dev/null
CALLS="$(cat "${CALLS_FILE}")"; rm -f "${CALLS_FILE}"
if [[ "${CALLS}" == *"head-bucket --bucket b --expected-bucket-owner 123456789012"* ]]; then
  pass "head-bucket is called with --expected-bucket-owner"
else
  fail "head-bucket is called with --expected-bucket-owner" "calls: ${CALLS}"
fi

# Uploads repeat the check on every write.
CALLS=""
# shellcheck disable=SC2329  # invoked indirectly, by put_build_input
aws() { CALLS+="$* "; return 0; }
put_build_input b claude /tmp/x 123456789012 us-east-1
if [[ "${CALLS}" == *"put-object"*"--expected-bucket-owner 123456789012"* ]]; then
  pass "put_build_input sends --expected-bucket-owner"
else
  fail "put_build_input sends --expected-bucket-owner" "calls: ${CALLS}"
fi
unset -f aws

# The CodeBuild role may read source only from a bucket in this account, so a
# same-named bucket created after teardown can't feed a build.
# shellcheck disable=SC2016  # ${ACCOUNT_ID} is matched literally, as deploy.sh spells it
if grep 'put-role-policy --role-name claude-gateway-codebuild' -A1 "${DEPLOY}" \
    | grep -q '\\"s3:GetObject\\".*\\"Condition\\":{\\"StringEquals\\":{\\"aws:ResourceAccount\\":\\"${ACCOUNT_ID}\\"}}'; then
  pass "CodeBuild role's S3 grant is conditioned on aws:ResourceAccount"
else
  fail "CodeBuild role's S3 grant is conditioned on aws:ResourceAccount"
fi

# The helpers only help if Step 3 uses them. Check the call sites, so restoring the
# old `aws s3 mb ... || true` or `aws s3 cp ... s3://$BUCKET` fails here.
BODY="$(sed -n '/^if \[ "\${DEPLOY_SH_LIB_ONLY:-}" = "1" \]/,$p' "${DEPLOY}" | grep -v '^[[:space:]]*#')"
# shellcheck disable=SC2016  # the \$ names are matched literally
if grep -qx 'ensure_build_bucket "\$BUCKET" "\$ACCOUNT_ID" "\$DEPLOY_REGION" || exit 1' <<<"${BODY}"; then
  pass "Step 3 gates on ensure_build_bucket"
else
  fail "Step 3 gates on ensure_build_bucket"
fi
missing=""
# rds-ca-bundle.pem too: the Dockerfile bakes it in.
for key in buildspec.yml rds-ca-bundle.pem Dockerfile gateway.yaml claude; do
  grep -qE "^put_build_input \"\\\$BUCKET\" ${key} .* \"\\\$ACCOUNT_ID\" \"\\\$DEPLOY_REGION\"$" <<<"${BODY}" || missing+="${key} "
done
if [[ -z "${missing}" ]]; then
  pass "all five build inputs upload through put_build_input"
else
  fail "all five build inputs upload through put_build_input" "missing: ${missing}"
fi
if grep -qE 'aws s3 (mb|cp|sync|mv)\b' <<<"${BODY}"; then
  fail "no unchecked aws s3 mb/cp/sync/mv after the helpers" "$(grep -nE 'aws s3 (mb|cp|sync|mv)\b' <<<"${BODY}")"
else
  pass "no unchecked aws s3 mb/cp/sync/mv after the helpers"
fi

# bpa_verdict: VPC Block Public Access refuses a public gateway unless its VPC is excluded.
for c in "internal block-bidirectional new false|0" "public off new false|0" "public block-ingress yes false|0" \
         "public block-bidirectional new true|0" "public block-ingress new false|1" "public block-bidirectional no false|1"; do
  args="${c%|*}"; want="${c#*|}"
  # shellcheck disable=SC2086
  out="$(bpa_verdict $args)"; rc=$?
  if [[ "$rc" == "$want" ]]; then pass "bpa_verdict $args -> $rc"; else fail "bpa_verdict $args" "rc=$rc out=$out"; fi
done
out="$(bpa_verdict public block-ingress new false)"
[[ "$out" == *"block-ingress"*"can't reach its identity provider"* ]] && pass "bpa_verdict names the mode and the effect" || fail "bpa_verdict message" "$out"
grep -q 'bpa_verdict "$CONNECTIVITY"' "$DEPLOY" && [[ "$(grep -n 'bpa_verdict "$CONNECTIVITY"' "$DEPLOY" | cut -d: -f1)" -lt "$(grep -n '^# --- Step 0' "$DEPLOY" | cut -d: -f1)" ]] \
  && pass "deploy.sh checks Block Public Access before Step 0 creates anything" || fail "bpa check placement"
echo "deploy-helpers.test.sh: ${PASS} passed, ${FAIL} failed"
[[ "${FAIL}" -eq 0 ]]

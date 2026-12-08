#!/usr/bin/env bash
# Tests for cdk/scripts/console-config-guard.sh (the laptop deploy guard deploy.sh and setup.sh source).
# Self-contained: a fake `aws` on PATH answers head-object; no AWS account, no network.
#   ./test/console-config-guard.test.sh
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=../cdk/scripts/console-config-guard.sh
source "${REPO_ROOT}/cdk/scripts/console-config-guard.sh" || { echo "FATAL: could not source the guard"; exit 1; }
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; [[ -n "${2:-}" ]] && echo "         $2"; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/cdk"
# Fake aws: prints $FAKE_HEAD (tab-separated) for head-object, or fails with $FAKE_ERR. Records its args.
cat >"$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_LOG"
if [[ -n "${FAKE_ERR:-}" ]]; then echo "$FAKE_ERR" >&2; exit 254; fi
printf '%s\n' "$FAKE_HEAD"
EOF
chmod +x "$TMP/bin/aws"
export PATH="$TMP/bin:$PATH" FAKE_LOG="$TMP/aws.log"
unset SKIP_CONSOLE_CONFIG_CHECK CONSOLE_CONFIG_S3_URI
export CONSOLE_ENV_FILE="$TMP/console.env"
run() { console_config_guard "$TMP/cdk" >"$TMP/out" 2>&1; echo $?; }
TAB=$'\t'

echo "console-config-guard.test.sh"

# 1. No console configured → nothing to check, aws not called.
: >"$FAKE_LOG"; rm -f "$CONSOLE_ENV_FILE"
[[ "$(run)" == 0 && ! -s "$FAKE_LOG" ]] && pass "no console configured: passes without calling aws" || fail "no console configured"

# The bucket comes from the sibling console's .env.
printf 'GATEWAY_CONFIG_FILE=../x\nCONFIG_S3_URI=s3://cfg-bucket/gateway.yaml   # history\n' >"$CONSOLE_ENV_FILE"

# 2. Latest version not published from the console → passes.
export FAKE_HEAD="v1${TAB}None${TAB}None${TAB}None"; unset FAKE_ERR; : >"$FAKE_LOG"
rc="$(run)"
if [[ "$rc" == 0 ]] && grep -q -- "--bucket cfg-bucket --key gateway.yaml" "$FAKE_LOG"; then pass "latest not console-published: passes (bucket read from console .env)"; else fail "not console-published" "rc=$rc log=$(cat "$FAKE_LOG")"; fi

# 3. Console-published, never pulled → refuses, names the version, title and the fix.
export FAKE_HEAD="v7${TAB}1${TAB}Block%20.env%20reads${TAB}a%40example.com"
rc="$(run)"
if [[ "$rc" != 0 ]] && grep -q 'version v7, "Block .env reads" by a@example.com' "$TMP/out" && grep -q "pull-config -- --apply" "$TMP/out" && grep -q "SKIP_CONSOLE_CONFIG_CHECK=1" "$TMP/out"; then pass "console-published, not pulled: refuses with the fix"; else fail "not pulled" "rc=$rc out=$(cat "$TMP/out")"; fi

# 4. Pulled an older version → still refuses, says which.
printf '{\n  "versionId": "v5",\n  "sha256": "x"\n}\n' >"$TMP/cdk/.console-pull.json"
rc="$(run)"
[[ "$rc" != 0 ]] && grep -q "last pulled: v5" "$TMP/out" && pass "pulled an older version: refuses" || fail "older pull" "rc=$rc out=$(cat "$TMP/out")"

# 5. Pulled the latest → passes.
printf '{\n  "versionId": "v7"\n}\n' >"$TMP/cdk/.console-pull.json"
[[ "$(run)" == 0 ]] && pass "pulled the latest: passes" || fail "pulled latest" "$(cat "$TMP/out")"

# 6. Override.
rm -f "$TMP/cdk/.console-pull.json"
SKIP_CONSOLE_CONFIG_CHECK=1 console_config_guard "$TMP/cdk" >"$TMP/out" 2>&1 && grep -q skipped "$TMP/out" && pass "SKIP_CONSOLE_CONFIG_CHECK=1 overrides" || fail "override"

# 7. Can't read the bucket → fails closed, with the override named.
export FAKE_ERR="An error occurred (403) when calling the HeadObject operation: Forbidden"
rc="$(run)"
[[ "$rc" != 0 ]] && grep -q "Forbidden" "$TMP/out" && grep -q "SKIP_CONSOLE_CONFIG_CHECK=1" "$TMP/out" && pass "unreadable bucket: refuses (fails closed)" || fail "unreadable" "rc=$rc out=$(cat "$TMP/out")"

# 7b. Nothing saved yet (first install: the gateway before the Admin Center) → passes.
for err in "An error occurred (404) when calling the HeadObject operation: Not Found" \
           "An error occurred (NoSuchBucket) when calling the HeadObject operation: The specified bucket does not exist"; do
  export FAKE_ERR="$err"
  rc="$(run)"
  [[ "$rc" == 0 ]] && grep -q "nothing saved at s3://cfg-bucket/gateway.yaml yet" "$TMP/out" && pass "nothing saved yet (${err:19:14}): passes" || fail "nothing saved yet" "rc=$rc out=$(cat "$TMP/out")"
done
unset FAKE_ERR

# 8. CONSOLE_CONFIG_S3_URI wins over the console .env.
: >"$FAKE_LOG"; export FAKE_HEAD="v1${TAB}None${TAB}None${TAB}None"
CONSOLE_CONFIG_S3_URI="s3://other/cfg/gateway.yaml" console_config_guard "$TMP/cdk" >/dev/null 2>&1
grep -q -- "--bucket other --key cfg/gateway.yaml" "$FAKE_LOG" && pass "CONSOLE_CONFIG_S3_URI wins" || fail "uri override" "$(cat "$FAKE_LOG")"

# 9. Both scripts source the guard before stamping.
for s in deploy.sh setup.sh; do
  f="${REPO_ROOT}/cdk/scripts/$s"
  g="$(grep -n 'console_config_guard ' "$f" | head -1 | cut -d: -f1)"; st="$(grep -n 'stamp-config.sh"' "$f" | head -1 | cut -d: -f1)"
  [[ -n "$g" && -n "$st" && "$g" -lt "$st" ]] && pass "$s runs the guard before stamping" || fail "$s guard placement" "guard=$g stamp=$st"
done

echo "${PASS} passed, ${FAIL} failed"
[[ "$FAIL" -eq 0 ]]

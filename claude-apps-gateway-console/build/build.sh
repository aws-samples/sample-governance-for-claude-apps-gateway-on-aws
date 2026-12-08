#!/usr/bin/env bash
# build.sh — check, build and push the gateway image for ONE saved version of gateway.yaml, or only check a
# candidate config (MODE=check, the draft check of the deployed console). The same script runs in the console's
# CodeBuild project and on a laptop with Docker, so it's tested before the project exists.
#
#   MODE=build  1 config   read the saved version (CONFIG_VERSION_ID) → tag <GATEWAY_VERSION>-<sha12>
#               2 exists   tag already in ECR → "already built", record the tag, stop
#   REBUILD=1   build it again anyway (a newer Dockerfile, base image or binary), as the next free
#               <GATEWAY_VERSION>-r<N>-<sha12> (r2, r3, …), so the image that runs is never overwritten
#               3 check    boot the gateway (CHECK_IMAGE) on the config against a throwaway Postgres
#               4 binary   the pinned linux-x64 claude: GPG-signed manifest + SHA256 (cached copy or download)
#               5 build    docker build with the gateway's Dockerfile
#               6 push     docker push to ECR
#               7 record   tag the S3 version image-tag=<tag> (object tags don't create a new version)
#   MODE=check  1 config (CHECK_KEY, a candidate object) → 3 check
#
# Progress goes to stdout as marker lines the console parses (api/src/core/builds.ts):
#   ##tag <tag>     ##step <name> running|done|failed|skipped [detail]     ##result <outcome> [detail]
#   ##log-begin check … ##log-end check   (the gateway's own log from the check)
# Any failure stops the script; nothing is pushed unless check, binary and build all succeeded.
set -euo pipefail

: "${CONFIG_BUCKET:?}" "${CONFIG_KEY:?}" "${GATEWAY_VERSION:?}" "${ECR_REPO_URI:?}" "${AWS_REGION:?}"
MODE="${MODE:-build}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOCKER="${DOCKER:-docker}"
RELEASES_URL="${RELEASES_URL:-https://downloads.claude.ai/claude-code-releases}"
KEYS_URL="${KEYS_URL:-https://downloads.claude.ai/keys/claude-code.asc}"
GPG_FINGERPRINT="${GPG_FINGERPRINT:-31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE}"
BINARY_CACHE_PREFIX="${BINARY_CACHE_PREFIX:-console/build/claude}"
# The check database: built from check-db.Dockerfile (tagged by its content), unless PG_IMAGE names another image.
CHECK_DB_DOCKERFILE="${CHECK_DB_DOCKERFILE:-$SCRIPT_DIR/check-db.Dockerfile}"
PG_IMAGE="${PG_IMAGE:-}"
# gpg for a machine without GnuPG: built from gpg.Dockerfile (tagged by its content), unless GPG_IMAGE names another.
GPG_DOCKERFILE="${GPG_DOCKERFILE:-$SCRIPT_DIR/gpg.Dockerfile}"
GPG_IMAGE="${GPG_IMAGE:-}"
CHECK_SECONDS="${CHECK_SECONDS:-60}"
CHECK_SETTLE_SECONDS="${CHECK_SETTLE_SECONDS:-3}"
if [[ -z "${DOCKERFILE:-}" ]]; then
  if [[ -f "$SCRIPT_DIR/Dockerfile" ]]; then DOCKERFILE="$SCRIPT_DIR/Dockerfile"; else DOCKERFILE="$SCRIPT_DIR/../../claude-apps-gateway/cdk/Dockerfile"; fi
fi
REGISTRY="${ECR_REPO_URI%%/*}"
REPO_NAME="${ECR_REPO_URI#*/}"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/console-build.XXXXXX")"
NET="console-build-net-$$" PG="console-build-pg-$$" GW="console-build-gw-$$"
cleanup() {
  "$DOCKER" rm -f "$GW" "$PG" >/dev/null 2>&1 || true
  "$DOCKER" network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

step() { echo "##step $1 $2${3:+ $3}"; }
# fail <step> <detail>: the step failed; say so once and stop. Nothing after it runs (so nothing is pushed).
fail() { step "$1" failed "$2"; echo "##result failed $1"; exit 1; }
sha_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -c1-64; else shasum -a 256 "$1" | cut -c1-64; fi; }
ecr_login() {
  [[ -n "${ECR_LOGGED_IN:-}" ]] && return 0
  aws ecr get-login-password --region "$AWS_REGION" | "$DOCKER" login --username AWS --password-stdin "$REGISTRY" >/dev/null 2>"$WORK/login.err" \
    || return 1
  ECR_LOGGED_IN=1
}

# ── 1. config ───────────────────────────────────────────────────────────────
step config running
if [[ "$MODE" == check ]]; then
  : "${CHECK_KEY:?}"
  aws s3api get-object --bucket "$CONFIG_BUCKET" --key "$CHECK_KEY" "$WORK/gateway.yaml" >/dev/null 2>"$WORK/err" || fail config "couldn't read s3://$CONFIG_BUCKET/$CHECK_KEY: $(tail -1 "$WORK/err")"
else
  : "${CONFIG_VERSION_ID:?}"
  aws s3api get-object --bucket "$CONFIG_BUCKET" --key "$CONFIG_KEY" --version-id "$CONFIG_VERSION_ID" "$WORK/gateway.yaml" >/dev/null 2>"$WORK/err" \
    || fail config "couldn't read version $CONFIG_VERSION_ID of s3://$CONFIG_BUCKET/$CONFIG_KEY: $(tail -1 "$WORK/err")"
fi
SHA="$(sha_of "$WORK/gateway.yaml")"
TAG="${GATEWAY_VERSION}-${SHA:0:12}"
if [[ "$MODE" == build && "${REBUILD:-}" == 1 ]]; then
  # The highest r<N> of this config and version in ECR, plus one; the first rebuild is r2. The CLI reads every page.
  # A failed listing stops here: guessing r2 could reuse a tag that exists and overwrite its image.
  tags="$(aws ecr describe-images --repository-name "$REPO_NAME" --query 'imageDetails[].imageTags[]' --output text 2>"$WORK/err")" \
    || fail config "couldn't list the images in $REPO_NAME: $(tail -1 "$WORK/err")"
  last="$(tr '\t' '\n' <<<"$tags" | sed -nE "s/^${GATEWAY_VERSION//./\\.}-r([0-9]+)-${SHA:0:12}\$/\1/p" | sort -n | tail -1)" || true
  TAG="${GATEWAY_VERSION}-r$(( ${last:-1} + 1 ))-${SHA:0:12}"
fi
echo "##tag $TAG"
step config "done" "sha256 ${SHA:0:12}"

# The pinned linux-x64 binary for GATEWAY_VERSION, verified against the GPG-signed release manifest, in $WORK/ctx/claude.
# Runs once: the check needs it first when the build changes the gateway version (see step 3), step 4 otherwise.
BINARY_SRC=""
fetch_binary() {
  [[ -n "$BINARY_SRC" ]] && return 0
  mkdir -p "$WORK/gnupg" "$WORK/ctx"; chmod 700 "$WORK/gnupg"
  curl -fsSL -o "$WORK/key.asc" "$KEYS_URL" || { BINARY_ERR="couldn't download the release signing key"; return 1; }
  gpg_run --import "$WORK/key.asc" >/dev/null 2>&1 || { BINARY_ERR="couldn't import the release signing key"; return 1; }
  gpg_run --fingerprint security@anthropic.com 2>/dev/null | tr -d ' ' | grep -qi "$GPG_FINGERPRINT" || { BINARY_ERR="signing key fingerprint isn't $GPG_FINGERPRINT"; return 1; }
  curl -fsSL -o "$WORK/manifest.json" "$RELEASES_URL/$GATEWAY_VERSION/manifest.json" || { BINARY_ERR="couldn't download manifest.json for $GATEWAY_VERSION"; return 1; }
  curl -fsSL -o "$WORK/manifest.json.sig" "$RELEASES_URL/$GATEWAY_VERSION/manifest.json.sig" || { BINARY_ERR="couldn't download manifest.json.sig for $GATEWAY_VERSION"; return 1; }
  gpg_run --verify "$WORK/manifest.json.sig" "$WORK/manifest.json" >/dev/null 2>&1 || { BINARY_ERR="manifest signature verification failed"; return 1; }
  local expected; expected="$(jq -r '.platforms["linux-x64"].checksum' "$WORK/manifest.json")"
  [[ "$expected" =~ ^[a-f0-9]{64}$ ]] || { BINARY_ERR="no linux-x64 checksum in the signed manifest"; return 1; }
  local cache="s3://$CONFIG_BUCKET/$BINARY_CACHE_PREFIX/$GATEWAY_VERSION/linux-x64/claude"
  if aws s3 cp "$cache" "$WORK/ctx/claude" --only-show-errors >/dev/null 2>&1 && [[ "$(sha_of "$WORK/ctx/claude")" == "$expected" ]]; then
    BINARY_SRC="cached copy"
  else
    rm -f "$WORK/ctx/claude"
    curl -fsSL -o "$WORK/ctx/claude" "$RELEASES_URL/$GATEWAY_VERSION/linux-x64/claude" || { BINARY_ERR="binary download failed"; return 1; }
    [[ "$(sha_of "$WORK/ctx/claude")" == "$expected" ]] || { BINARY_ERR="SHA256 mismatch against the signed manifest"; return 1; }
    aws s3 cp "$WORK/ctx/claude" "$cache" --only-show-errors >/dev/null 2>&1 || echo "(couldn't update the binary cache; continuing)"
    BINARY_SRC="downloaded"
  fi
  chmod 0755 "$WORK/ctx/claude"
}
# gpg on the host when there is one (CodeBuild); otherwise in a small local image (a laptop without GnuPG).
gpg_run() {
  if command -v gpg >/dev/null 2>&1; then GNUPGHOME="$WORK/gnupg" gpg --batch "$@"
  else
    [[ -n "$GPG_IMAGE" ]] || GPG_IMAGE="console-build-gpg:$(sha_of "$GPG_DOCKERFILE" | cut -c1-12)"
    if ! "$DOCKER" image inspect "$GPG_IMAGE" >/dev/null 2>&1; then
      "$DOCKER" build -q -t "$GPG_IMAGE" - <"$GPG_DOCKERFILE" >/dev/null
    fi
    "$DOCKER" run --rm -v "$WORK:$WORK" -e GNUPGHOME="$WORK/gnupg" "$GPG_IMAGE" gpg --batch "$@"
  fi
}

# Whether TAG is in ECR: present, absent (ImageNotFoundException) or error (anything else: access, throttling,
# network). Only "absent" lets the build go on, so an image that exists is never pushed over.
image_state() {
  if aws ecr describe-images --repository-name "$REPO_NAME" --image-ids "imageTag=$1" >/dev/null 2>"$WORK/ecr.err"; then echo present
  elif grep -q 'ImageNotFoundException' "$WORK/ecr.err"; then echo absent
  else echo error; fi
}

record() {
  step record running
  aws s3api put-object-tagging --bucket "$CONFIG_BUCKET" --key "$CONFIG_KEY" --version-id "$CONFIG_VERSION_ID" \
    --tagging "TagSet=[{Key=image-tag,Value=$TAG}]" >/dev/null 2>"$WORK/err" || fail record "couldn't tag the saved version: $(tail -1 "$WORK/err")"
  step record "done" "image-tag=$TAG"
}

# ── 2. exists ───────────────────────────────────────────────────────────────
if [[ "$MODE" == build ]]; then
  step exists running
  state="$(image_state "$TAG")"
  if [[ "$state" == error ]]; then fail exists "error: couldn't check ECR for $TAG: $(tail -1 "$WORK/ecr.err")"; fi
  if [[ "${REBUILD:-}" == 1 ]]; then
    if [[ "$state" == present ]]; then fail exists "error: $TAG is already in ECR"; fi
    step exists "done" "rebuild as $TAG"
  elif [[ "$state" == present ]]; then
    step exists "done" "already in ECR"
    for s in check binary build push; do step "$s" skipped "already built"; done
    record
    echo "##result exists $TAG"
    exit 0
  else
    step exists "done" "not in ECR yet"
  fi
fi

# ── 3. check ────────────────────────────────────────────────────────────────
# The config is booted on the running image (its base, env and CA bundle). When this build changes the gateway
# version, the running image's binary is the OLD one, which can reject keys only the new version knows (and accept
# ones it dropped). So the check then runs the verified GATEWAY_VERSION binary inside the running image instead: the
# same environment, the binary that will ship.
: "${CHECK_IMAGE:?}"
RUNNING_VERSION="$(sed -nE 's#.*:([0-9]+\.[0-9]+\.[0-9]+)(-[^:/]*)?$#\1#p' <<<"$CHECK_IMAGE")"
CHECK_BINARY_MOUNT=()
if [[ -n "$RUNNING_VERSION" && "$RUNNING_VERSION" != "$GATEWAY_VERSION" ]]; then
  step check running "gateway $GATEWAY_VERSION (upgrade from $RUNNING_VERSION) on ${CHECK_IMAGE}"
  BINARY_ERR=""
  fetch_binary || fail check "error: couldn't get the gateway $GATEWAY_VERSION binary to check with: $BINARY_ERR"
  CHECK_BINARY_MOUNT=(-v "$WORK/ctx/claude:/usr/local/bin/claude:ro")
else
  step check running "gateway ${RUNNING_VERSION:-$GATEWAY_VERSION} on ${CHECK_IMAGE}"
fi
"$DOCKER" version --format '{{.Server.Version}}' >/dev/null 2>&1 || fail check "error: Docker isn't running"
if [[ "$CHECK_IMAGE" == *.dkr.ecr.* ]]; then ecr_login || fail check "error: docker login to $REGISTRY failed: $(tail -1 "$WORK/login.err")"; fi
"$DOCKER" pull --platform linux/amd64 "$CHECK_IMAGE" >/dev/null 2>"$WORK/err" || fail check "error: couldn't pull $CHECK_IMAGE: $(tail -1 "$WORK/err")"
if [[ -z "$PG_IMAGE" ]]; then
  [[ -f "$CHECK_DB_DOCKERFILE" ]] || fail check "error: $CHECK_DB_DOCKERFILE not found"
  PG_IMAGE="console-check-db:$(sha_of "$CHECK_DB_DOCKERFILE" | cut -c1-12)"
  if ! "$DOCKER" image inspect "$PG_IMAGE" >/dev/null 2>&1; then
    "$DOCKER" build --platform linux/amd64 -q -t "$PG_IMAGE" - <"$CHECK_DB_DOCKERFILE" >/dev/null 2>"$WORK/err" \
      || fail check "error: couldn't build the check database image: $(tail -1 "$WORK/err")"
  fi
fi
"$DOCKER" network create "$NET" >/dev/null 2>"$WORK/err" || fail check "error: couldn't create a docker network: $(tail -1 "$WORK/err")"
# The gateway config verifies the database certificate (store.postgres_url ?sslmode=verify-full, trusted CAs from
# NODE_EXTRA_CA_CERTS) and serves HTTPS itself (listen.tls, files the task's tls-init container writes). So the check
# database gets a certificate for its own hostname from a throwaway CA, the gateway trusts only that CA, and the
# gateway gets a throwaway listener certificate. All of it is made inside the database container (its image has
# openssl), so the check needs nothing but Docker, and none of it outlives the run.
"$DOCKER" run -d --name "$PG" --network "$NET" --platform linux/amd64 -e POSTGRES_PASSWORD=x -e POSTGRES_USER=x -e POSTGRES_DB=claude_gateway \
  -e CHECK_DB_HOST="$PG" --entrypoint sh "$PG_IMAGE" -c "$(cat <<'PGINIT'
set -e
d=/var/lib/postgresql/check-tls; mkdir -p "$d"; cd "$d"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=gateway-check-ca -keyout ca.key -out ca.pem 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=$CHECK_DB_HOST" -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:%s\n' "$CHECK_DB_HOST" >server.ext
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile server.ext -out server.crt 2>/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -keyout listen.key -out listen.crt 2>/dev/null
# check-db.Dockerfile runs as postgres already; a PG_IMAGE that starts as root hands the files to postgres.
if [ "$(id -u)" = 0 ]; then chown -R postgres:postgres "$d"; fi; chmod 0600 server.key ca.key
exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file="$d/server.crt" -c ssl_key_file="$d/server.key"
PGINIT
)" >/dev/null 2>"$WORK/err" \
  || fail check "error: couldn't start the check database: $(tail -1 "$WORK/err")"
ready=""
for _ in $(seq 1 60); do
  if "$DOCKER" exec "$PG" pg_isready -U x -d claude_gateway >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[[ -n "$ready" ]] || fail check "error: the check database didn't become ready"
mkdir -p "$WORK/tls"
for f in ca.pem listen.crt listen.key; do
  "$DOCKER" exec "$PG" cat "/var/lib/postgresql/check-tls/$f" >"$WORK/tls/$f" 2>"$WORK/err" || fail check "error: couldn't read the check certificates: $(tail -1 "$WORK/err")"
done
mv "$WORK/tls/listen.crt" "$WORK/tls/cert.pem"; mv "$WORK/tls/listen.key" "$WORK/tls/key.pem"
# The gateway runs as nonroot: the throwaway files must be readable by it.
chmod 0755 "$WORK/tls"; chmod 0644 "$WORK/tls/"*
# Every env name the running task definition declares (values for secrets are dummies), with this run's database
# and CA bundle.
: >"$WORK/check.env"
if [[ -n "${CHECK_ENV_B64:-}" ]]; then printf '%s' "$CHECK_ENV_B64" | base64 --decode | grep -v -E '^(DB_HOST|DB_USER|DB_PASSWORD|NODE_EXTRA_CA_CERTS)=' >"$WORK/check.env" || true; fi
printf 'DB_HOST=%s\nDB_USER=x\nDB_PASSWORD=x\nNODE_EXTRA_CA_CERTS=/tmp/check-ca.pem\n' "$PG" >>"$WORK/check.env"
chmod 0644 "$WORK/gateway.yaml"
"$DOCKER" run -d --name "$GW" --network "$NET" --platform linux/amd64 --env-file "$WORK/check.env" \
  -v "$WORK/gateway.yaml:/tmp/candidate.yaml:ro" -v "$WORK/tls/ca.pem:/tmp/check-ca.pem:ro" \
  -v "$WORK/tls/cert.pem:/etc/claude/tls/cert.pem:ro" -v "$WORK/tls/key.pem:/etc/claude/tls/key.pem:ro" \
  ${CHECK_BINARY_MOUNT[@]+"${CHECK_BINARY_MOUNT[@]}"} \
  --entrypoint /usr/local/bin/claude "$CHECK_IMAGE" gateway --config /tmp/candidate.yaml >/dev/null 2>"$WORK/err" \
  || fail check "error: couldn't start the gateway: $(tail -1 "$WORK/err")"
# Passed: still running CHECK_SETTLE_SECONDS (3) after it validated the policies ("managed settings:"), or, for a config
# without a managed: block, at the time limit. With policies and no such line by then, they were never validated: error.
start=$(date +%s); passed_at=""; exited=""
while :; do
  sleep 1
  running="$("$DOCKER" inspect -f '{{.State.Running}}' "$GW" 2>/dev/null || echo false)"
  "$DOCKER" logs "$GW" >"$WORK/check.log" 2>&1 || true
  if [[ "$running" != true ]]; then exited=1; break; fi
  if [[ -z "$passed_at" ]] && grep -q 'managed settings:' "$WORK/check.log"; then passed_at=$(date +%s); fi
  now=$(date +%s)
  if [[ -n "$passed_at" && $((now - passed_at)) -ge "$CHECK_SETTLE_SECONDS" ]]; then break; fi
  if [[ $((now - start)) -ge "$CHECK_SECONDS" ]]; then break; fi
done
echo "##log-begin check"; tail -n 200 "$WORK/check.log"; echo "##log-end check"
"$DOCKER" rm -f "$GW" "$PG" >/dev/null 2>&1 || true
if [[ -n "$exited" ]]; then
  if grep -q 'could not connect to Postgres' "$WORK/check.log"; then fail check "error: the check's own database didn't start in time"; fi
  fail check "rejected"
fi
if [[ -z "$passed_at" ]] && grep -q '^managed:' "$WORK/gateway.yaml"; then
  fail check "error: the gateway was still starting after ${CHECK_SECONDS}s and hadn't validated the policies yet, so the result is unknown; run the check again"
fi
step check "done" "gateway $GATEWAY_VERSION accepted the config"
if [[ "$MODE" == check ]]; then echo "##result passed"; exit 0; fi

# ── 4. binary ───────────────────────────────────────────────────────────────
step binary running "claude $GATEWAY_VERSION linux-x64"
BINARY_ERR=""
fetch_binary || fail binary "$BINARY_ERR"
step binary "done" "$BINARY_SRC, signature and SHA256 verified"

# ── 5. build ────────────────────────────────────────────────────────────────
step build running "docker build · linux/amd64"
[[ -f "$DOCKERFILE" ]] || fail build "Dockerfile not found at $DOCKERFILE"
cp "$DOCKERFILE" "$WORK/ctx/Dockerfile"; cp "$WORK/gateway.yaml" "$WORK/ctx/gateway.yaml"
# The Dockerfile bakes the region's Amazon RDS root CAs (store.postgres_url uses sslmode=verify-full). Take the copy next
# to the Dockerfile (the gateway repo's, or the one the console stack ships with it); otherwise fetch AWS's public bundle.
RDS_CA="${RDS_CA_BUNDLE:-$(dirname "$DOCKERFILE")/rds-ca-bundle.pem}"
if [[ -f "$RDS_CA" ]]; then cp "$RDS_CA" "$WORK/ctx/rds-ca-bundle.pem"
else
  curl -fsSL -o "$WORK/ctx/rds-ca-bundle.pem" "https://truststore.pki.rds.amazonaws.com/$AWS_REGION/$AWS_REGION-bundle.pem" || fail build "couldn't download the RDS CA bundle for $AWS_REGION"
fi
grep -q 'BEGIN CERTIFICATE' "$WORK/ctx/rds-ca-bundle.pem" || fail build "rds-ca-bundle.pem is not a PEM bundle"
"$DOCKER" build --platform=linux/amd64 --provenance=false -t "$ECR_REPO_URI:$TAG" "$WORK/ctx" >"$WORK/build.log" 2>&1 || { tail -n 30 "$WORK/build.log"; fail build "docker build failed: $(grep -E 'ERROR|error' "$WORK/build.log" | tail -1)"; }
step build "done" "$ECR_REPO_URI:$TAG"

# ── 6. push ─────────────────────────────────────────────────────────────────
step push running "$REPO_NAME:$TAG"
ecr_login || fail push "docker login to $REGISTRY failed: $(tail -1 "$WORK/login.err")"
"$DOCKER" push "$ECR_REPO_URI:$TAG" >"$WORK/push.log" 2>&1 || { tail -n 20 "$WORK/push.log"; fail push "docker push failed: $(tail -1 "$WORK/push.log")"; }
step push "done" "$REPO_NAME:$TAG"

# ── 7. record ───────────────────────────────────────────────────────────────
record
echo "##result built $TAG"

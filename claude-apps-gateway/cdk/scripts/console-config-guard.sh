#!/usr/bin/env bash
# console-config-guard.sh — sourced by deploy.sh and setup.sh before they stamp gateway.yaml.
#
# With the Admin Center in managed editing, a publish saves a new S3 version of gateway.yaml in the console's
# config bucket; gateway.yaml.template here only catches up when someone runs the console's pull-config. A laptop
# deploy before that would roll an image WITHOUT the published change. This check refuses that case:
#   the latest saved version was published from the console (x-amz-meta-console-publish: 1)
#   AND it isn't the version recorded in cdk/.console-pull.json (written by pull-config --apply).
#
# Bucket: CONSOLE_CONFIG_S3_URI, else CONFIG_S3_URI in the sibling console's .env
# (../claude-apps-gateway-console/.env, or CONSOLE_ENV_FILE). No console configured → nothing to check.
# Override: SKIP_CONSOLE_CONFIG_CHECK=1 deploys without the check.
#
# Usage: console_config_guard <cdk dir>   (returns non-zero to refuse)
console_config_guard() {
  local project_dir="$1"
  if [[ "${SKIP_CONSOLE_CONFIG_CHECK:-}" == "1" ]]; then
    echo "   Admin Center config check skipped (SKIP_CONSOLE_CONFIG_CHECK=1)"
    return 0
  fi
  local uri="${CONSOLE_CONFIG_S3_URI:-}"
  local console_env="${CONSOLE_ENV_FILE:-${project_dir}/../../claude-apps-gateway-console/.env}"
  if [[ -z "$uri" && -f "$console_env" ]]; then
    uri="$(sed -n 's/^[[:space:]]*CONFIG_S3_URI[[:space:]]*=[[:space:]]*\([^#[:space:]]*\).*/\1/p' "$console_env" | tail -1)"
  fi
  [[ -z "$uri" ]] && return 0
  # Parameter expansion rather than BASH_REMATCH, so the helper behaves the same when sourced from zsh.
  local rest="${uri#s3://}"
  local bucket="${rest%%/*}" key="${rest#*/}" out
  if [[ "$uri" != s3://* || -z "$bucket" || "$key" == "$rest" || -z "$key" ]]; then
    echo "✗ Admin Center config check: CONSOLE_CONFIG_S3_URI '$uri' isn't s3://<bucket>/<key>" >&2
    return 1
  fi
  # Fails closed: if the check can't run, say so and leave the decision to the override.
  if ! out="$(aws s3api head-object --bucket "$bucket" --key "$key" \
      --query '[VersionId, Metadata."console-publish", Metadata."console-title", Metadata."console-published-by"]' --output text 2>&1)"; then
    # Nothing saved yet (a first install deploys the gateway before the Admin Center creates
    # or fills its bucket): there is no console-published version to miss. Any other error still fails closed.
    if [[ "$out" == *"(404)"* || "$out" == *"Not Found"* || "$out" == *NoSuchKey* || "$out" == *NoSuchBucket* ]]; then
      echo "   Admin Center config: nothing saved at s3://${bucket}/${key} yet, so nothing published from the Admin Center"
      return 0
    fi
    echo "✗ Couldn't read s3://${bucket}/${key} to check for console-published config:" >&2
    echo "  ${out}" >&2
    echo "  Fix access, or set SKIP_CONSOLE_CONFIG_CHECK=1 to deploy without the check." >&2
    return 1
  fi
  local vid publish title by
  IFS=$'\t' read -r vid publish title by <<<"$out"
  [[ "$publish" == "1" ]] || return 0
  local marker="${project_dir}/.console-pull.json" pulled=""
  [[ -f "$marker" ]] && pulled="$(sed -n 's/.*"versionId"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$marker" | head -1)"
  if [[ -n "$pulled" && "$pulled" == "$vid" ]]; then
    echo "   Admin Center config: gateway.yaml.template has the latest saved version (${vid})"
    return 0
  fi
  # Metadata values are URI-encoded by the console. (sed, not ${v//%/…}: zsh reads a leading % as an end anchor.)
  _ccg_dec() { printf '%b' "$(printf '%s' "$1" | sed -e 's/[[:space:]]*$//' -e 's/%\([0-9A-Fa-f][0-9A-Fa-f]\)/\\x\1/g')"; }
  title="$(_ccg_dec "$title")"; by="$(_ccg_dec "$by")"
  echo "✗ The latest saved gateway.yaml (version ${vid}, \"${title}\" by ${by}) was published from the Admin Center" >&2
  echo "  and isn't in gateway.yaml.template yet${pulled:+ (last pulled: ${pulled})}. Deploying now would roll an image without it." >&2
  echo "  From the Admin Center folder run:  npm --prefix api run pull-config -- --apply" >&2
  echo "  then re-run this script. To deploy anyway: SKIP_CONSOLE_CONFIG_CHECK=1" >&2
  return 1
}

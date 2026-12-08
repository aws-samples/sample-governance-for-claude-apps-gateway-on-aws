// build/build.sh end to end with fake aws, docker, curl and gpg on PATH (no AWS, no Docker, no network).
// Asserts the step markers the console parses, the skip-if-built path, and that a failure at any step pushes nothing.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBuildLog } from '../../src/core/builds.js';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../build/build.sh');
const CONFIG = 'listen:\n  port: 8080\nmanaged:\n  policies: []\n';
const BINARY = 'fake-claude-binary\n';
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
const TAG = `2.1.274-${sha(CONFIG).slice(0, 12)}`;
let dir = '';

// Each fake appends "<tool> <args>" to $FAKE_LOG and behaves per FAKE_* env.
const FAKES: Record<string, string> = {
  aws: `#!/usr/bin/env bash
echo "aws $*" >>"$FAKE_LOG"
case "$1 $2" in
  "s3api get-object") out="\${@: -1}"; printf '%s' "$FAKE_CONFIG" >"$out"; echo '{}';;
  "ecr describe-images")
    # FAKE_ECR_ERROR: every ECR read fails the way an access or throttling error does (not ImageNotFound).
    if [[ -n "\${FAKE_ECR_ERROR:-}" ]]; then echo "An error occurred (\${FAKE_ECR_ERROR}) when calling the DescribeImages operation: denied" >&2; exit 254; fi
    # --query: list the repository's tags (FAKE_TAGS). Otherwise one tag: FAKE_EXISTS covers plain tags, FAKE_TAGS any.
    if [[ "$*" == *--query* ]]; then printf '%s\n' "\${FAKE_TAGS:-}" | tr ' ' '\t'; exit 0; fi
    tag=""; for x in "$@"; do [[ "$x" == imageTag=* ]] && tag="\${x#imageTag=}"; done
    if { [[ -n "\${FAKE_EXISTS:-}" ]] && ! [[ "$tag" =~ -r[0-9]+- ]]; } || [[ " \${FAKE_TAGS:-} \${FAKE_EXACT:-} " == *" $tag "* ]]; then echo '{}'; else echo "ImageNotFoundException" >&2; exit 254; fi;;
  "ecr get-login-password") echo pw;;
  "s3 cp") if [[ "$3" == s3://* ]]; then [[ -n "\${FAKE_CACHE:-}" ]] && cp "$FAKE_DIR/binary" "$4" || exit 1; fi;;
  "s3api put-object-tagging") ;;
  *) echo "unexpected aws $*" >&2; exit 2;;
esac
`,
  docker: `#!/usr/bin/env bash
echo "docker $*" >>"$FAKE_LOG"
case "$1" in
  version) [[ -n "\${FAKE_DOCKER_DOWN:-}" ]] && exit 1; echo 27.0;;
  inspect) [[ "\${FAKE_GW:-}" == reject ]] && echo false || echo true;;
  logs) if [[ "\${FAKE_GW:-}" == reject ]]; then printf 'info config.load\\nclaude gateway: managed.policies[0].desktop invalid:\\n  notAKey: unrecognized key\\n'; else printf 'info config.load\\ninfo managed settings: configured\\n'; fi;;
  build) [[ -n "\${FAKE_BUILD_FAIL:-}" ]] && { echo "ERROR: failed to solve"; exit 1; }; echo built;;
  # Read the password like the real --password-stdin does. Exiting without reading races the piped
  # \`aws ecr get-login-password\`: under load it gets SIGPIPE and pipefail fails the login.
  login) cat >/dev/null;;
  *) ;;
esac
`,
  curl: `#!/usr/bin/env bash
echo "curl $*" >>"$FAKE_LOG"
out=""; url=""
while [[ $# -gt 0 ]]; do case "$1" in -o) out="$2"; shift 2;; -*) shift;; *) url="$1"; shift;; esac; done
case "$url" in
  *.asc) echo KEY >"$out";;
  */manifest.json) printf '{"platforms":{"linux-x64":{"checksum":"%s"}}}' "$FAKE_BINARY_SHA" >"$out";;
  */manifest.json.sig) echo SIG >"$out";;
  */linux-x64/claude) cp "$FAKE_DIR/binary" "$out";;
  https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem) printf -- '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' >"$out";;
  *) exit 22;;
esac
`,
  gpg: `#!/usr/bin/env bash
echo "gpg $*" >>"$FAKE_LOG"
for a in "$@"; do
  case "$a" in
    --fingerprint) echo "      31DD DE24 DDFA B679 F42D  7BD2 BAA9 29FF 1A7E CACE"; exit 0;;
    --verify) [[ -n "\${FAKE_SIG_BAD:-}" ]] && exit 1; exit 0;;
  esac
done
exit 0
`,
};

function run(env: Record<string, string>): Promise<{ code: number; out: string; log: string }> {
  return new Promise((resolve) => {
    execFile('bash', [SCRIPT], {
      env: {
        PATH: `${dir}/bin:/usr/bin:/bin`, HOME: dir, TMPDIR: dir, FAKE_LOG: `${dir}/calls.log`, FAKE_DIR: dir, FAKE_CONFIG: CONFIG, FAKE_BINARY_SHA: sha(BINARY),
        CONFIG_BUCKET: 'cfg', CONFIG_KEY: 'gateway.yaml', CONFIG_VERSION_ID: 'v9', GATEWAY_VERSION: '2.1.274', AWS_REGION: 'us-east-1',
        ECR_REPO_URI: '111.dkr.ecr.us-east-1.amazonaws.com/claude-gateway', CHECK_IMAGE: '111.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:2.1.274-run',
        CHECK_ENV_B64: Buffer.from('CLAUDE_GATEWAY_ALLOW_LOOPBACK=1\nOIDC_CLIENT_SECRET=xxxx\nDB_HOST=real-db\n').toString('base64'),
        DOCKERFILE: `${dir}/Dockerfile`, CHECK_SETTLE_SECONDS: '0', CHECK_SECONDS: '5', ...env,
      },
      timeout: 60_000,
    }, async (err, stdout, stderr) => {
      const log = await readFile(`${dir}/calls.log`, 'utf8').catch(() => '');
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout + stderr, log });
    });
  });
}
const steps = (out: string) => out.split('\n').filter((l) => l.startsWith('##step ') || l.startsWith('##result ') || l.startsWith('##tag '));

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'build-sh-'));
  await rm(`${dir}/bin`, { recursive: true, force: true });
  await import('node:fs/promises').then((f) => f.mkdir(`${dir}/bin`));
  for (const [n, body] of Object.entries(FAKES)) { await writeFile(`${dir}/bin/${n}`, body); await chmod(`${dir}/bin/${n}`, 0o755); }
  await writeFile(`${dir}/binary`, BINARY);
  await writeFile(`${dir}/Dockerfile`, 'FROM scratch\n');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('build.sh', () => {
  it('checks, verifies the binary, builds, pushes and records the tag on the saved version', async () => {
    const r = await run({});
    expect(r.code, r.out).toBe(0);
    expect(steps(r.out)).toEqual([
      '##step config running', `##tag ${TAG}`, `##step config done sha256 ${sha(CONFIG).slice(0, 12)}`,
      '##step exists running', '##step exists done not in ECR yet',
      '##step check running gateway 2.1.274 on 111.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:2.1.274-run', '##step check done gateway 2.1.274 accepted the config',
      '##step binary running claude 2.1.274 linux-x64', '##step binary done downloaded, signature and SHA256 verified',
      '##step build running docker build · linux/amd64', `##step build done 111.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:${TAG}`,
      `##step push running claude-gateway:${TAG}`, `##step push done claude-gateway:${TAG}`,
      '##step record running', `##step record done image-tag=${TAG}`, `##result built ${TAG}`,
    ]);
    expect(r.log).toContain('aws s3api get-object --bucket cfg --key gateway.yaml --version-id v9');
    expect(r.log).toContain(`docker push 111.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:${TAG}`);
    expect(r.log).toContain(`aws s3api put-object-tagging --bucket cfg --key gateway.yaml --version-id v9 --tagging TagSet=[{Key=image-tag,Value=${TAG}}]`);
    // The verified download refreshes the cache; the check used the running image with the task's env names.
    expect(r.log).toMatch(/aws s3 cp \S+\/ctx\/claude s3:\/\/cfg\/console\/build\/claude\/2\.1\.274\/linux-x64\/claude/);
    expect(r.log).toMatch(/docker run -d --name console-build-gw-\d+ .*--env-file .*claude-gateway:2\.1\.274-run gateway --config \/tmp\/candidate\.yaml/);
    expect(r.log).toContain('docker build --platform=linux/amd64 --provenance=false');
    // The Dockerfile COPYs rds-ca-bundle.pem: with none next to the Dockerfile, the region's public bundle is fetched into the context.
    expect(r.log).toMatch(/curl .*-o \S+\/ctx\/rds-ca-bundle\.pem https:\/\/truststore\.pki\.rds\.amazonaws\.com\/us-east-1\/us-east-1-bundle\.pem/);
  }, 60_000);

  it('REBUILD=1 builds a config that is already built again, as the next free r<N> tag', async () => {
    const r2 = TAG.replace('-', '-r2-'), r3 = TAG.replace('-', '-r3-');
    const r = await run({ FAKE_EXISTS: '1', REBUILD: '1', FAKE_TAGS: `${TAG} ${r2}` });
    expect(r.code).toBe(0);
    const s = steps(r.out);
    expect(s).toContain(`##tag ${r3}`);
    expect(s).toContain(`##step exists done rebuild as ${r3}`);
    expect(s).not.toContain('##step exists done not in ECR yet');
    expect(s.at(-1)).toBe(`##result built ${r3}`);
    expect(r.log).toContain(`docker push 111.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:${r3}`);
    expect(r.log).not.toContain(`docker push 111.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:${TAG}`);
  });
  it('REBUILD=1 stops rather than overwrite a tag that is already in ECR', async () => {
    const r2 = TAG.replace('-', '-r2-');
    // The listing misses r2 (it can lag), the exact lookup finds it.
    const r = await run({ FAKE_EXISTS: '1', REBUILD: '1', FAKE_TAGS: '', FAKE_EXACT: r2 });
    expect(r.code).not.toBe(0);
    expect(steps(r.out).slice(-2)).toEqual([`##step exists failed error: ${r2} is already in ECR`, '##result failed exists']);
    expect(r.log).not.toMatch(/docker push|put-object-tagging/);
  });
  it('an ECR read that fails stops the build: it never counts as "not built yet", so nothing is pushed over an image', async () => {
    const r = await run({ FAKE_ECR_ERROR: 'AccessDeniedException' });
    expect(r.code).not.toBe(0);
    expect(steps(r.out).slice(-2)).toEqual([expect.stringMatching(/^##step exists failed error: couldn't check ECR for 2\.1\.274-\w{12}: An error occurred \(AccessDeniedException\)/), '##result failed exists']);
    expect(r.log).not.toMatch(/docker (build|push)/);
    // A rebuild can't list the tags to number the next one: it stops before guessing r2.
    const rb = await run({ FAKE_ECR_ERROR: 'ThrottlingException', REBUILD: '1' });
    expect(rb.code).not.toBe(0);
    expect(steps(rb.out).slice(-2)).toEqual([expect.stringMatching(/^##step config failed couldn't list the images in claude-gateway: An error occurred \(ThrottlingException\)/), '##result failed config']);
    expect(rb.log).not.toMatch(/docker (build|push)/);
  });
  it('skips everything but recording when the tag is already in ECR', async () => {
    const r = await run({ FAKE_EXISTS: '1' });
    expect(r.code).toBe(0);
    expect(steps(r.out)).toContain('##step exists done already in ECR');
    expect(steps(r.out).at(-1)).toBe(`##result exists ${TAG}`);
    expect(r.log).not.toMatch(/docker (build|push|run)/);
    expect(r.log).toContain('put-object-tagging');
  }, 60_000);

  it('stops at a rejected config with the gateway log, and pushes nothing', async () => {
    const r = await run({ FAKE_GW: 'reject' });
    expect(r.code).not.toBe(0);
    expect(steps(r.out).slice(-2)).toEqual(['##step check failed rejected', '##result failed check']);
    expect(r.out).toMatch(/##log-begin check\n[\s\S]*notAKey: unrecognized key[\s\S]*##log-end check/);
    expect(r.log).not.toMatch(/docker (build|push)|put-object-tagging/);
  }, 60_000);

  it('stops when the manifest signature does not verify', async () => {
    const r = await run({ FAKE_SIG_BAD: '1' });
    expect(steps(r.out).slice(-2)).toEqual(['##step binary failed manifest signature verification failed', '##result failed binary']);
    expect(r.log).not.toMatch(/docker (build|push)/);
  }, 60_000);

  it('uses a cached binary only when it matches the signed checksum', async () => {
    const r = await run({ FAKE_CACHE: '1' });
    expect(steps(r.out)).toContain('##step binary done cached copy, signature and SHA256 verified');
    expect(r.log).not.toContain('linux-x64/claude -');
    expect(r.log).not.toMatch(/curl .*\/linux-x64\/claude/);
  }, 60_000);

  it('a failed docker build names the step and pushes nothing', async () => {
    const r = await run({ FAKE_BUILD_FAIL: '1' });
    expect(steps(r.out).slice(-2)).toEqual(['##step build failed docker build failed: ERROR: failed to solve', '##result failed build']);
    expect(r.log).not.toMatch(/docker push|put-object-tagging/);
  }, 60_000);

  it('MODE=check reads the candidate object and stops after the check', async () => {
    const r = await run({ MODE: 'check', CHECK_KEY: 'console/checks/abc.yaml', CONFIG_VERSION_ID: '' });
    expect(r.code).toBe(0);
    expect(r.log).toContain('aws s3api get-object --bucket cfg --key console/checks/abc.yaml');
    expect(steps(r.out).at(-1)).toBe('##result passed');
    expect(r.log).not.toMatch(/describe-images|docker (build|push)|curl/);
  }, 60_000);

  it("says Docker isn't running instead of failing silently", async () => {
    const r = await run({ FAKE_DOCKER_DOWN: '1' });
    expect(steps(r.out).slice(-2)).toEqual(["##step check failed error: Docker isn't running", '##result failed check']);
  }, 60_000);

  // Upgrade: the running image is 2.1.274 and the build installs 2.1.309. The config must be checked by the binary it
  // will ship with (2.1.309 accepts keys 2.1.274 rejects, e.g. serve_to_desktop), so the verified binary is fetched
  // first and mounted over the running image's.
  const UPGRADE = { GATEWAY_VERSION: '2.1.309' };
  const UP_TAG = `2.1.309-${sha(CONFIG).slice(0, 12)}`;
  it('on a version change, checks with the verified new binary inside the running image', async () => {
    const r = await run(UPGRADE);
    expect(r.code, r.out).toBe(0);
    expect(steps(r.out)).toEqual([
      '##step config running', `##tag ${UP_TAG}`, `##step config done sha256 ${sha(CONFIG).slice(0, 12)}`,
      '##step exists running', '##step exists done not in ECR yet',
      '##step check running gateway 2.1.309 (upgrade from 2.1.274) on 111.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:2.1.274-run',
      '##step check done gateway 2.1.309 accepted the config',
      '##step binary running claude 2.1.309 linux-x64', '##step binary done downloaded, signature and SHA256 verified',
      '##step build running docker build · linux/amd64', `##step build done 111.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:${UP_TAG}`,
      `##step push running claude-gateway:${UP_TAG}`, `##step push done claude-gateway:${UP_TAG}`,
      '##step record running', `##step record done image-tag=${UP_TAG}`, `##result built ${UP_TAG}`,
    ]);
    // The signed manifest is verified before the gateway is booted, and only once.
    const log = r.log.split('\n');
    const verified = log.findIndex((l) => l.startsWith('gpg ') && l.includes('--verify'));
    const booted = log.findIndex((l) => /^docker run -d --name console-build-gw-/.test(l));
    expect(verified).toBeGreaterThanOrEqual(0);
    expect(booted).toBeGreaterThan(verified);
    expect(log.filter((l) => /^curl .*\/2\.1\.309\/linux-x64\/claude/.test(l))).toHaveLength(1);
    // The check runs the new binary, read-only, in the running image.
    expect(log[booted]).toMatch(/-v \S+\/ctx\/claude:\/usr\/local\/bin\/claude:ro .*claude-gateway:2\.1\.274-run gateway --config/);
  }, 60_000);

  it('on a version change, a bad signature fails the check before any gateway runs', async () => {
    const r = await run({ ...UPGRADE, FAKE_SIG_BAD: '1' });
    expect(steps(r.out).slice(-2)).toEqual(["##step check failed error: couldn't get the gateway 2.1.309 binary to check with: manifest signature verification failed", '##result failed check']);
    expect(r.log).not.toMatch(/docker run -d --name console-build-gw-|docker (build|push)/);
  }, 60_000);

  it('on a version change in MODE=check, checks with the new binary too', async () => {
    const r = await run({ ...UPGRADE, MODE: 'check', CHECK_KEY: 'console/checks/abc.yaml', CONFIG_VERSION_ID: '' });
    expect(r.code, r.out).toBe(0);
    expect(r.log).toMatch(/docker run -d --name console-build-gw-\d+ .*-v \S+\/ctx\/claude:\/usr\/local\/bin\/claude:ro /);
    expect(steps(r.out).at(-1)).toBe('##result passed');
    expect(r.log).not.toMatch(/describe-images|docker (build|push)/);
  }, 60_000);

  it('parses into the steps the console shows', async () => {
    const r = await run({ FAKE_BUILD_FAIL: '1' });
    const p = parseBuildLog(r.out, 'build', true);
    expect(p).toMatchObject({ tag: TAG, outcome: 'failed', failedStep: 'build' });
    expect(p.steps.map((s) => `${s.name}:${s.status}`)).toEqual(['config:done', 'exists:done', 'check:done', 'binary:done', 'build:failed', 'push:waiting', 'record:waiting']);
    expect(p.error).toMatch(/docker build failed/);
  }, 60_000);
});

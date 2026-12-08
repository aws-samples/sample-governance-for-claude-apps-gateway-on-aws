# Where this gateway deployment comes from

This folder is based on the Claude apps gateway sample in
[aws-samples/anthropic-on-aws](https://github.com/aws-samples/anthropic-on-aws/tree/main/claude-apps-gateway), at upstream commit
[`f52fd93`](https://github.com/aws-samples/anthropic-on-aws/tree/f52fd93594a6fc9de33e5f696eefacfb63c1c552/claude-apps-gateway) (2026-11-17).

| | Upstream at `f52fd93` | This repository |
|---|---|---|
| Claude apps gateway version (`CLAUDE_VERSION` in `cdk/scripts/setup.sh`) | `2.1.299` | `2.1.319` |
| Files | 38 | 45 (28 changed, 7 added, 0 removed) |

The gateway software is Anthropic's: the `claude` binary, described in the [Claude apps gateway documentation](https://code.claude.com/docs/en/claude-apps-gateway).
The image build downloads the version above from Anthropic and checks it against Anthropic's GPG-signed release
manifest. It isn't part of this repository.

## Main changes

- **Gateway version.** `CLAUDE_VERSION` defaults to 2.1.319 (upstream: 2.1.299), and the stack allows the routes
  that version added.
- **Image tag as a stack parameter.** The task definition takes `ImageTag`, so a deploy can roll to an image already
  in ECR, or back to a previous one, without a rebuild. `REBUILD=1` forces a new image build in `deploy.sh` and
  `setup.sh`.
- **Base images.** The runtime image is `distroless/cc-debian13` (upstream: `cc-debian12`), and the config build stage
  and the `tls-init` container use Alpine from the ECR Public mirror. Every base and sidecar image is pinned by digest.
- **How the gateway is reached.** `CONNECTIVITY=public|internal` chooses an internet-facing or internal load balancer,
  with no default. The admin API port (8443) has its own allow list, `ADMIN_INGRESS_CIDRS`, and isn't internet-facing
  by default. `ALLOW_CIDR` is passed to the stamped config and defaults to `INGRESS_CIDR`.
- **cdk-nag.** The stack runs the AWS Solutions checks: findings are fixed (a flow log on a VPC the stack creates, load balancer
  access logs, scoped CodeBuild log permissions) or suppressed with a written reason.
- **WAF.** The rate rules leave out admin API paths (`/v1/organizations`) and the admin allow list: the Admin Center
  makes one admin API call per person on a bulk edit, and counted, those calls hit the limit.
- **Build.** `deploy.sh` ships the RDS CA bundle to CodeBuild and tags each image by its config hash; dependencies
  install with `npm ci`.
- **Models.** The default model list uses US geo cross-Region inference profiles (`us.anthropic.*`).
- **OpenTelemetry collector.** The exporter is named `otlp_http`.
- **Admin API certificates.** `setup.sh` creates certificates that OpenSSL 3 accepts, including the OpenSSL that
  ships with macOS.
- **Dependencies.** aws-cdk-lib 2.276.0, aws-cdk 2.1148.0 and constructs 10.8.1, and `npm audit fix` for test-only
  dependencies. The CDK tests delete their temporary synth folders.
- **Documentation.** The sample code disclaimer, `assume_role` for upstreams in another account, a teardown guide (`docs/teardown.md`), the Admin Center by name, and
  corrections from review.

## Files that differ from upstream `f52fd93`

### Changed (28)

- `CLAUDE.md`
- `README.md`
- `cdk/.env.example`
- `cdk/.gitignore`
- `cdk/Dockerfile`
- `cdk/README.md`
- `cdk/bin/app.ts`
- `cdk/gateway.yaml.example`
- `cdk/gateway.yaml.template`
- `cdk/jest.config.js`
- `cdk/lib/claude-gateway-stack.ts`
- `cdk/package-lock.json`
- `cdk/package.json`
- `cdk/scripts/deploy.sh`
- `cdk/scripts/setup.sh`
- `cdk/scripts/stamp-config.sh`
- `cdk/scripts/test-gateway.sh`
- `cdk/test/gateway-stack.test.ts`
- `docs/deployment.md`
- `docs/eks-notes.md`
- `docs/gotchas.md`
- `docs/teardown.md`
- `test/deploy-helpers.test.sh`
- `test/setup-helpers.test.sh`
- `test/stamp-config.test.sh`
- `workshop/01-identity/README.md`
- `workshop/04-routing/README.md`
- `workshop/05-spend-caps/README.md`

### Added (7)

- `cdk/lib/nag.ts`
- `cdk/rds-ca-bundle.pem`
- `cdk/scripts/console-config-guard.sh`
- `cdk/scripts/harden-cognito.sh`
- `cdk/test/nag.test.ts`
- `docs/cognito.md`
- `test/console-config-guard.test.sh`

### Removed (0)

None.

## Upstream commits after `f52fd93`

None: the base is the newest upstream version of `claude-apps-gateway/`.

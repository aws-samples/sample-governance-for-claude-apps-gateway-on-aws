# Claude apps gateway — container image for the AWS / Bedrock worked example.
#
# Distroless glibc base: the standard Claude Code linux-x64 build's only dynamic
# dependencies are glibc libraries, so `cc-debian13` satisfies them with no shell
# and no package manager. We run the binary directly — no wrapper script — which
# is exactly why config is baked in rather than written at start by an entrypoint
# (a wrapper would need a shell this image doesn't have). See the header of
# gateway.yaml.template for why config is baked into the image.
#
# Build context must already contain (both staged by setup.sh / the CDK build step
# BEFORE `docker build`):
#   ./claude        the pinned, SHA-verified linux-x64 native binary
#   ./gateway.yaml  the STAMPED config (stamp-config.sh output — not the template)
#   ./rds-ca-bundle.pem  Amazon RDS root CAs for the region (public; from
#                   https://truststore.pki.rds.amazonaws.com/<region>/<region>-bundle.pem),
#                   so store.postgres_url can use sslmode=verify-full
#
# Build with (buildx OCI image indexes are rejected by some runtimes, hence
# --provenance=false; the binary is linux/amd64):
#   docker build --platform=linux/amd64 --provenance=false -t <repo>:<tag> .

# ── Stage 1: assemble /etc/claude with deterministic perms ──
# Distroless has no shell to chmod in, and a single
# `COPY --chmod=0644 gateway.yaml /etc/claude/gateway.yaml` is not enough: on
# Docker/BuildKit the --chmod also stamps the auto-created /etc/claude parent at
# 0644 (no traverse bit), so the nonroot uid 65532 can't enter the dir → EACCES
# crash-loop at boot. (podman's builder doesn't propagate the mode, which is why
# the single-COPY form appears to work there.) Build the tree here with explicit
# dir/file modes and copy the finished directory across — COPY --from preserves
# these modes verbatim on every builder. See docs/gotchas.md §2.
# The ECR Public mirror of the Docker Official Image: CodeBuild's shared addresses hit Docker Hub's anonymous pull
# limit (429 Too Many Requests), and the console's builds run there too.
# Both base images are pinned by digest (the tag is for readers), so every build gets the
# same bytes. Refresh the pins on purpose, after a vulnerability scan: `docker buildx imagetools inspect <image>:<tag>`
# (or `skopeo inspect docker://<image>:<tag>`) prints the current digest. Recorded 2026-11-16.
# Runtime on Debian 13 (trixie); this stage on Alpine, which has every tool it uses (mkdir,
# cp, chmod) and nothing it doesn't. Trivy on 2026-11-16: distroless cc-debian13:nonroot 0 critical, 0 high
# (cc-debian12: 1 high, libssl3); alpine:3.24 0 critical, 0 high (debian:13-slim: 48 high; 12-slim: 1 critical).
FROM public.ecr.aws/docker/library/alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS config
COPY gateway.yaml /tmp/gateway.yaml
COPY rds-ca-bundle.pem /tmp/rds-ca-bundle.pem
RUN mkdir -p /out/etc/claude/tls \
 && cp /tmp/gateway.yaml /out/etc/claude/gateway.yaml \
 && cp /tmp/rds-ca-bundle.pem /out/etc/claude/rds-ca-bundle.pem \
 && chmod 0755 /out/etc/claude /out/etc/claude/tls \
 && chmod 0644 /out/etc/claude/gateway.yaml /out/etc/claude/rds-ca-bundle.pem

# ── Stage 2: distroless runtime ──
# The :nonroot build of 2026-12-03 (fixes libzstd1 CVE-2026-124851). Trivy then: 0 critical,
# 2 high, both libssl3t64 (CVE-2026-107494, CVE-2026-124709) with no Debian fix yet. Refresh the pin on purpose.
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2

# The pinned native binary. setup.sh/CDK verify its SHA256 against the release's
# GPG-signed manifest.json before this COPY; the Dockerfile trusts what it's given.
COPY --chmod=0755 claude /usr/local/bin/claude

# The stamped config (real literal values; only secrets + DB facts remain as
# ${VAR} for boot-time env expansion). Read once at boot, never written. Copied
# from the config stage as a finished tree: /etc/claude lands 0755, gateway.yaml
# 0644 — readable and traversable by the nonroot uid regardless of builder.
COPY --from=config /out/etc/claude /etc/claude

# Minimal images have no writable home; the gateway needs a writable state dir.
ENV CLAUDE_CONFIG_DIR=/tmp/.claude
# Trust the Amazon RDS root CAs (in addition to the bundled public roots) so
# store.postgres_url's sslmode=verify-full can check the database's certificate.
ENV NODE_EXTRA_CA_CERTS=/etc/claude/rds-ca-bundle.pem

# listen.port (HTTPS; the task's tls-init container writes the cert and key into
# /etc/claude/tls). The ALB target group forwards here over HTTPS.
EXPOSE 8443

# distroless :nonroot runs as uid 65532 — no root, no shell.
USER nonroot

# No shell form (there is no shell): exec form straight to the gateway subcommand.
ENTRYPOINT ["/usr/local/bin/claude", "gateway", "--config", "/etc/claude/gateway.yaml"]

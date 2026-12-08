# GnuPG for build.sh's check of the release manifest's signature, on a machine without gpg (CodeBuild has it, so the
# Admin Center's builds don't use this). Alpine, pinned by digest. build.sh builds this image when it isn't there yet
# (a new tag whenever this file changes).
# apk upgrade takes Alpine's fixed packages (OpenSSL, BusyBox) that the pinned base doesn't
# have yet: no newer alpine:3.24 build is published on 2026-12-03.
FROM public.ecr.aws/docker/library/alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
RUN apk upgrade --no-cache && apk add --no-cache gnupg

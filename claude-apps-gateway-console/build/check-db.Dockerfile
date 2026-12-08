# The throwaway database of build.sh's config check (step 3): PostgreSQL 16 on Alpine, pinned by digest, plus openssl
# for the check's throwaway certificates, and without gosu. The container runs as the postgres user from the start, so
# nothing switches users, and gosu (a Go binary whose bundled standard library the scanners flag) isn't needed.
# Trivy on 2026-11-16: no findings. The stock postgres:16 image: 2 critical, 149 high; postgres:16-alpine: every
# finding in gosu. build.sh builds this image when it isn't there yet (a new tag whenever this file changes).
# apk upgrade takes Alpine's fixed packages (OpenSSL, BusyBox, libxml2) that the pinned base
# doesn't have yet: on 2026-12-03 the base had 16 high findings, all fixed upstream. The newer postgres:16-alpine build
# had more (1 critical, 39 high), so the pin stays.
FROM public.ecr.aws/docker/library/postgres:16-alpine@sha256:81e77a4833487b8132fe4b00bedd39dc3f74b8641e387f19312a48f7de218c2e
RUN apk upgrade --no-cache && apk add --no-cache openssl && rm -f /usr/local/bin/gosu
USER postgres

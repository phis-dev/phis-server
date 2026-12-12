# syntax=docker/dockerfile:1
# Preparation only: see docs/DOCKER.md for the required release artifact context.
# No application compilation, PHIS maintainer scripts, or schema migration here.
ARG NODE_IMAGE=node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
FROM ${NODE_IMAGE} AS unpack
ARG TARGETARCH
ARG PHIS_VERSION
WORKDIR /tmp/phis-package
COPY phis.deb ./phis.deb
RUN set -eu; \
    test -n "$PHIS_VERSION"; \
    test "$(dpkg-deb --field phis.deb Package)" = phis; \
    test "$(dpkg-deb --field phis.deb Architecture)" = "$TARGETARCH"; \
    case "$(dpkg-deb --field phis.deb Version)" in \
      *+trixie) ;; \
      *) echo 'Expected the trixie release artifact' >&2; exit 1 ;; \
    esac; \
    dpkg-deb --extract phis.deb /payload; \
    node -e 'const p = require("/payload/usr/lib/phis/server/package.json"); if (p.version !== process.argv[1]) throw new Error("PHIS_VERSION differs from the packaged application")' "$PHIS_VERSION"; \
    dpkg-deb --field phis.deb Depends | node -e 'let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => { const dependencies = s.trim().split(",").map(x => x.trim()).filter(x => x && !/^nodejs(?:\s|$)/.test(x)); process.stdout.write(dependencies.join(", ")); });' > /runtime-dependencies

FROM ${NODE_IMAGE} AS runtime
ARG PHIS_VERSION
LABEL org.opencontainers.image.title="PHIS server" \
      org.opencontainers.image.source="https://github.com/phis-dev/phis-server" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${PHIS_VERSION}"

# Honour the Debian artifact's native-library dependencies without installing the
# phis package itself (its maintainer scripts provision a host and restart units).
# The official image supplies Node; installing Debian's nodejs would add another.
COPY --from=unpack /runtime-dependencies /tmp/phis-runtime-dependencies
RUN set -eu; \
    dependencies="$(cat /tmp/phis-runtime-dependencies)"; \
    if [ -n "$dependencies" ]; then \
      apt-get update; \
      apt-get satisfy -y --no-install-recommends "$dependencies"; \
    fi; \
    rm -rf /var/lib/apt/lists/* /tmp/phis-runtime-dependencies

# Reuse the Debian packaging's tested layout, traced native modules and repaired
# links. Templates remain read-only resources, not installed host configuration;
# service units and mutable stage state are deliberately omitted.
COPY --from=unpack /payload/usr/lib/phis/ /usr/lib/phis/
COPY --from=unpack /payload/usr/share/phis/phis-config.json /usr/share/phis/phis-config.json
COPY --from=unpack /payload/usr/share/phis/templates/ /usr/share/phis/templates/
COPY --from=unpack /payload/usr/bin/phis /usr/local/bin/phis
COPY LICENSE NOTICE THIRD-PARTY-NOTICES.md /usr/share/doc/phis/

ENV NODE_ENV=production \
    PHIS_ROOT=/srv/phis/stages/prod \
    PHIS_APP_ROOT=/usr/lib/phis/server \
    HOSTNAME=0.0.0.0 \
    PORT=5301
WORKDIR /usr/lib/phis/server
RUN groupadd --gid 10001 phis \
    && useradd --uid 10001 --gid phis --home-dir /nonexistent \
       --no-create-home --shell /usr/sbin/nologin phis \
    && install -d -o phis -g phis -m 0700 /srv/phis/stages/prod \
    && install -d -o phis -g phis -m 0750 /srv/phis/media
USER phis:phis

# Resolve CLI imports and native bindings in the final layout at image-build time.
# --version reads no deployment state and applies no schema.
RUN phis --version \
    && node -e 'const { createRequire } = require("node:module"); const r = createRequire("/usr/lib/phis/server/dist/phis.mjs"); r("argon2"); console.log(r("sharp").versions.vips)'

EXPOSE 5301
STOPSIGNAL SIGTERM
# No custom entrypoint: the base image's exec wrapper starts Node. Deliberate
# CLI operations use --entrypoint phis. No build, package download, key
# generation, reconcile or migration runs on startup.
CMD ["node", "server.js"]

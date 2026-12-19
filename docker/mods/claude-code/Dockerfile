# syntax=docker/dockerfile:1
ARG BUSYBOX_IMAGE=busybox:1.37.0-uclibc
ARG PASEO_MOD_NAME=claude-code
ARG PASEO_MOD_PACKAGE=@anthropic-ai/claude-code
ARG PASEO_MOD_PACKAGE_VERSION=latest

# The loader runs the install hook while .done is not a regular file, then creates .done. The layer ships .done
# as a link to a name for this package version: extracting the layer replaces the .done an earlier version of the
# mod left, the link points at nothing until the hook has run, and so the hook runs once for each version, also in
# a container that has run this mod before.
FROM ${BUSYBOX_IMAGE} AS meta
ARG PASEO_MOD_NAME
ARG PASEO_MOD_PACKAGE
ARG PASEO_MOD_PACKAGE_VERSION
RUN set -eu; \
    install -d "/root-layer/etc/paseo-mods/${PASEO_MOD_NAME}"; \
    printf '%s\n' "${PASEO_MOD_PACKAGE}" > "/root-layer/etc/paseo-mods/${PASEO_MOD_NAME}/package"; \
    printf '%s\n' "${PASEO_MOD_PACKAGE_VERSION}" > "/root-layer/etc/paseo-mods/${PASEO_MOD_NAME}/package-version"; \
    ln -s ".done-${PASEO_MOD_PACKAGE_VERSION}" "/root-layer/etc/paseo-mods/${PASEO_MOD_NAME}/.done"

FROM scratch
ARG PASEO_MOD_NAME=claude-code
ARG PASEO_MOD_PACKAGE=@anthropic-ai/claude-code
ARG PASEO_MOD_PACKAGE_VERSION=latest
LABEL org.opencontainers.image.title="Paseo Docker Mod: ${PASEO_MOD_NAME}" \
      org.ovlerfork.paseo.mod.name="${PASEO_MOD_NAME}" \
      org.ovlerfork.paseo.mod.package="${PASEO_MOD_PACKAGE}" \
      org.ovlerfork.paseo.mod.package.version="${PASEO_MOD_PACKAGE_VERSION}"
COPY root-layer/ /
COPY --from=meta /root-layer/ /

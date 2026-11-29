# syntax=docker/dockerfile:1
FROM scratch
ARG TARGETARCH
COPY root-layer/ /
COPY manifest-${TARGETARCH}.json /etc/paseo-mods/agy/manifest.json

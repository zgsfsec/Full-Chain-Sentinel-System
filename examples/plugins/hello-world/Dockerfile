# syntax=docker/dockerfile:1
# Pinned by digest, as the developer guide asks: a mirror is a download route.
FROM docker.1ms.run/library/node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498

WORKDIR /app
COPY server.mjs .
COPY ui ./ui

ENV PORT=7801
EXPOSE 7801

# /artifacts and /data are mounted by the plugin host. The host builds this
# Dockerfile from the uploaded package; to check it locally:
#   docker build -t sentinel-plugin-hello:0.1.0 examples/plugins/hello-world
CMD ["node", "server.mjs"]

# syntax=docker/dockerfile:1
# subfinder is a static Go binary, so it can be copied out of its official image.
# naabu is copied the same way and its base image already carries libpcap.
# Both are pinned by version and digest: a moving tag is not something a build can trust.
# docker.1ms.run answers "not found" for these two repositories, so they come from Docker Hub.
FROM projectdiscovery/subfinder:v2.17.0@sha256:2f5ddea311db2a8b848e40f1b669fc655d0eb78b74a74ead93d3850e372b12bf AS subfinder
FROM projectdiscovery/naabu:v2.8.0@sha256:03f64a9708841df1faa84d91644836212df54f17fa684c6362dbb87a6fb4128a

COPY --from=subfinder /usr/local/bin/subfinder /usr/local/bin/subfinder
RUN apk add --no-cache python3

WORKDIR /app
COPY server.py .

ENV PORT=7801
EXPOSE 7801

CMD ["python3", "server.py"]

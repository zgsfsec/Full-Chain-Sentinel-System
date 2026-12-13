# MemShellParty plugin: Spring Boot backend + zero-dependency MCP adapter.
#
# The jar is downloaded at build time so the repository does not carry 72 MB of
# binary. Both the Alpine package mirror and the jar URL can be overridden:
#   docker build \
#     --build-arg APK_MIRROR=mirrors.tuna.tsinghua.edu.cn \
#     --build-arg JAR_URL=https://ghfast.top/https://github.com/... \
#     -t ... .
#
# The base image is pinned by digest and the jar by sha256. A mirror or a proxy is
# only a download route: the build accepts another one without editing these
# lines, and none of them can hand over a different file.
ARG BASE_IMAGE=node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498
ARG JAR_URL=https://github.com/ReaJason/MemShellParty/releases/download/v2.10.0/boot-2.10.0.jar

FROM ${BASE_IMAGE}

ARG JAR_URL
ARG APK_MIRROR=dl-cdn.alpinelinux.org

RUN if [ "$APK_MIRROR" != "dl-cdn.alpinelinux.org" ]; then \
		sed -i "s|dl-cdn.alpinelinux.org|${APK_MIRROR}|g" /etc/apk/repositories; \
	fi \
	&& apk add --no-cache openjdk21-jre-headless curl \
	&& mkdir -p /app

WORKDIR /app
# boot-2.10.0.jar as GitHub serves it: 75,393,088 bytes.
RUN curl -fL --retry 3 --retry-delay 2 --max-time 900 --connect-timeout 20 -o app.jar "$JAR_URL" \
	&& echo "e2943af510a4460000c209334fb7a63134210d098faaacfe06793611fce757ce  app.jar" | sha256sum -c -

COPY server.mjs entrypoint.sh ./
COPY ui ./ui

ENV MSP_URL=http://127.0.0.1:18080 \
	PORT=7801 \
	PLUGIN_ARTIFACTS_DIR=/artifacts \
	PLUGIN_DATA_DIR=/data

EXPOSE 7801
ENTRYPOINT ["sh", "/app/entrypoint.sh"]

# VShell MCP plugin: Go adapter + v_shell API client.
# All images and modules use mainland China mirrors.
#
# Both images are pinned by digest, so the mirror is only a download route: it
# cannot hand over something else under these tags. To take a newer build, look
# its digest up with `docker buildx imagetools inspect <image>` and change it here
# together with the tag.
ARG GO_IMAGE=docker.1ms.run/library/golang:1.25-alpine@sha256:1ae0735f00daffa3aaf1363a5184c0d2dc55c78e3db4ec70241cdac97bf84b59
ARG RUNTIME_IMAGE=docker.1ms.run/library/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f

FROM ${GO_IMAGE} AS build
ENV GOPROXY=https://goproxy.cn,direct \
	CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY main.go ./
COPY internal ./internal
COPY ui ./ui
RUN go build -trimpath -ldflags "-s -w" -o /out/vshell-mcp .

FROM ${RUNTIME_IMAGE}
RUN apk add --no-cache ca-certificates tzdata
COPY --from=build /src/ui /app/ui
COPY --from=build /out/vshell-mcp /usr/local/bin/vshell-mcp
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/vshell-mcp /usr/local/bin/entrypoint.sh
WORKDIR /app
ENV PORT=7801
EXPOSE 7801
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

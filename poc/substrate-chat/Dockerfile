FROM --platform=$BUILDPLATFORM oven/bun:1.4.4 AS bun
FROM --platform=$BUILDPLATFORM golang:1.27.5-bookworm AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /build
COPY build-ax.ts .
ARG TARGETOS TARGETARCH
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build bun build-ax.ts

FROM oven/bun:1.4.4
WORKDIR /app
COPY --from=build /build/ax-direct .
COPY server.ts auth.ts index.html ./
USER bun
CMD ["bun", "server.ts"]

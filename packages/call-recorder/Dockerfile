FROM golang:1.24-alpine AS builder
WORKDIR /src
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN --mount=type=cache,target=/root/.cache/go-build go test ./... && \
    go build -trimpath -ldflags="-s -w" -o /recorder ./cmd/recorder

FROM alpine:3.21
RUN apk add --no-cache ca-certificates ffmpeg && \
    mkdir /recordings && chown 65534:65534 /recordings
COPY --from=builder /recorder /usr/local/bin/recorder
USER 65534:65534
WORKDIR /recordings
EXPOSE 8091
ENTRYPOINT ["/usr/local/bin/recorder"]

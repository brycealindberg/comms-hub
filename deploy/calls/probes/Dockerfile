ARG UPSTREAM
FROM busybox:1.37.0-musl AS probe
FROM ${UPSTREAM}
COPY --from=probe /bin/busybox /bin/busybox

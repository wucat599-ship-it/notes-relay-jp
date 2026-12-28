# sing-box VLESS-WS (TLS terminated by Railway) -> WireGuard (Route64 Sydney)
# Secrets come from environment variables at runtime; nothing secret in the image.
FROM alpine:3.21

ARG SING_BOX_VERSION=1.14.11
ARG TARGETARCH

RUN apk add --no-cache ca-certificates curl tar jq \
 && case "${TARGETARCH:-amd64}" in \
      amd64) SB_ARCH=amd64 ;; \
      arm64) SB_ARCH=arm64 ;; \
      *) echo "unsupported arch: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/sing-box.tar.gz \
      "https://github.com/SagerNet/sing-box/releases/download/v${SING_BOX_VERSION}/sing-box-${SING_BOX_VERSION}-linux-${SB_ARCH}-musl.tar.gz" \
 && tar -xzf /tmp/sing-box.tar.gz -C /tmp \
 && install -m 0755 "/tmp/sing-box-${SING_BOX_VERSION}-linux-${SB_ARCH}-musl/sing-box" /usr/local/bin/sing-box \
 && rm -rf /tmp/sing-box.tar.gz "/tmp/sing-box-${SING_BOX_VERSION}-linux-${SB_ARCH}-musl" \
 && sing-box version

WORKDIR /app
COPY entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

# Railway injects PORT; 8080 is only a local default.
ENV PORT=8080
EXPOSE 8080

ENTRYPOINT ["/app/entrypoint.sh"]

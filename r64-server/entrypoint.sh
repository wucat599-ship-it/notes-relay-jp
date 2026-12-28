#!/bin/sh
# Generate sing-box config from environment variables, then exec sing-box.
# Required: UUID, WG_PRIVATE_KEY, WG_PUBLIC_KEY
# Optional: PORT (8080), WS_PATH (/ws-r64), WG_ADDRESS, WG_ENDPOINT_HOST,
#           WG_ENDPOINT_PORT, WG_MTU (1280), DNS64_1, DNS64_2, LOG_LEVEL (info)
set -eu

: "${UUID:?UUID env var is required}"
: "${WG_PRIVATE_KEY:?WG_PRIVATE_KEY env var is required}"
: "${WG_PUBLIC_KEY:?WG_PUBLIC_KEY env var is required}"

PORT="${PORT:-8080}"
WS_PATH="${WS_PATH:-/ws-r64}"
WG_ADDRESS="${WG_ADDRESS:-2a11:6c7:f47:32f::2/64}"
WG_ENDPOINT_HOST="${WG_ENDPOINT_HOST:-169.128.220.6}"
WG_ENDPOINT_PORT="${WG_ENDPOINT_PORT:-20839}"
WG_MTU="${WG_MTU:-1280}"
DNS64_1="${DNS64_1:-2001:67c:2960::64}"
DNS64_2="${DNS64_2:-2001:67c:2960::6464}"
LOG_LEVEL="${LOG_LEVEL:-info}"
CONFIG_PATH="${CONFIG_PATH:-/app/config.json}"

umask 077
jq -n \
  --arg uuid "$UUID" \
  --arg ws_path "$WS_PATH" \
  --arg wg_private_key "$WG_PRIVATE_KEY" \
  --arg wg_public_key "$WG_PUBLIC_KEY" \
  --arg wg_address "$WG_ADDRESS" \
  --arg wg_host "$WG_ENDPOINT_HOST" \
  --arg dns64_1 "$DNS64_1" \
  --arg dns64_2 "$DNS64_2" \
  --arg log_level "$LOG_LEVEL" \
  --argjson port "$PORT" \
  --argjson wg_port "$WG_ENDPOINT_PORT" \
  --argjson wg_mtu "$WG_MTU" \
  '{
    log: { level: $log_level, timestamp: true },
    dns: {
      servers: [
        { type: "udp", tag: "dns64",  server: $dns64_1, detour: "wg-out" },
        { type: "udp", tag: "dns64b", server: $dns64_2, detour: "wg-out" }
      ],
      final: "dns64",
      strategy: "prefer_ipv6"
    },
    inbounds: [
      {
        type: "vless",
        tag: "vless-in",
        listen: "::",
        listen_port: $port,
        users: [ { name: "r64", uuid: $uuid } ],
        transport: {
          type: "ws",
          path: $ws_path,
          max_early_data: 2048,
          early_data_header_name: "Sec-WebSocket-Protocol"
        }
      }
    ],
    endpoints: [
      {
        type: "wireguard",
        tag: "wg-out",
        mtu: $wg_mtu,
        address: [ $wg_address ],
        private_key: $wg_private_key,
        peers: [
          {
            address: $wg_host,
            port: $wg_port,
            public_key: $wg_public_key,
            allowed_ips: [ "::/0" ],
            persistent_keepalive_interval: 25
          }
        ]
      }
    ],
    outbounds: [
      { type: "direct", tag: "direct" }
    ],
    route: {
      rules: [
        { action: "sniff" },
        { protocol: "dns", action: "hijack-dns" },
        { port: 53, action: "hijack-dns" }
      ],
      final: "wg-out",
      default_domain_resolver: { server: "dns64", strategy: "prefer_ipv6" }
    }
  }' > "$CONFIG_PATH"
chmod 600 "$CONFIG_PATH"

sing-box check -c "$CONFIG_PATH"
echo "sing-box: VLESS-WS on :${PORT}${WS_PATH} -> WireGuard ${WG_ENDPOINT_HOST}:${WG_ENDPOINT_PORT} (TLS terminated by Railway)"
exec sing-box run -c "$CONFIG_PATH"

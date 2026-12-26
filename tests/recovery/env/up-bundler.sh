#!/usr/bin/env bash
# R3: starts a Rundler (pinned image, NORMAL safe mode, as tests/bundler/env) on the recovery dev chain started by ./up.sh (same BUNKER_GETH_NAME / BUNKER_GETH_PORT variables).
# Own container name and own ports (RPC, pool gRPC, builder gRPC, metrics): never touches bunker-rundler (3000). Defaults are the R2a/R3a values; override with the variables below.
# Run ./up.sh first (it must have funded nothing: this script funds the builder EOA at nonce 0 of the genesis-funded dev account).
set -euo pipefail
cd "$(dirname "$0")"
RUNDLER_IMAGE="alchemyplatform/rundler@sha256:ffdc5fca2d5566152af6fe96f88c50a4cf22ce88852bb626c591d3e8ea426178" # v0.11.0
BUILDER_KEY="0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"   # public throw-away key (anvil #1)
GPORT="${BUNKER_GETH_PORT:-8646}"; NAME="${BUNKER_RUNDLER_NAME:-bunker-rundler-rec}"
RPC_PORT="${BUNKER_RUNDLER_PORT:-3046}"; POOL_PORT="${BUNKER_RUNDLER_POOL_PORT:-50146}"; BUILDER_PORT="${BUNKER_RUNDLER_BUILDER_PORT:-50147}"; METRICS_PORT="${BUNKER_RUNDLER_METRICS_PORT:-8146}"
docker rm -f "$NAME" >/dev/null 2>&1 || true
BUNKER_GETH_PORT="$GPORT" node fund-builder.mjs
docker run -d --name "$NAME" --network host -e RUST_LOG=info "$RUNDLER_IMAGE" node --network dev --node_http "http://127.0.0.1:$GPORT" --enabled_entry_points v0.9 \
  --signer.private_keys "$BUILDER_KEY" --rpc.host 127.0.0.1 --rpc.port "$RPC_PORT" --rpc.api eth,rundler \
  --pool.host 127.0.0.1 --pool.port "$POOL_PORT" --builder.host 127.0.0.1 --builder.port "$BUILDER_PORT" --metrics.host 127.0.0.1 --metrics.port "$METRICS_PORT" >/dev/null
for i in $(seq 1 60); do curl -s "localhost:$RPC_PORT/health" | grep -q ok && break; sleep 1; done
curl -s "localhost:$RPC_PORT/health" | grep -q ok || { echo "rundler did not come up" >&2; docker logs "$NAME" 2>&1 | tail -20 >&2; exit 1; }
echo "rundler up: http://127.0.0.1:$RPC_PORT (container $NAME)"

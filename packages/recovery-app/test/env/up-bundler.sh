#!/usr/bin/env bash
# R3b: a REAL Rundler (pinned image and flags of tests/recovery/env/up-bundler.sh, plus Rundler's own --rpc.corsdomain '*' so that a page opened from file:// may talk to it directly) on the browser-test geth
# started by ./up.sh. Own container and ports; never touches bunker-rundler. Defaults: container bunker-rundler-r1c on RPC 3046; override with BUNKER_TEST_RUNDLER_NAME / _PORT / _POOL_PORT / _BUILDER_PORT /
# _METRICS_PORT (and BUNKER_TEST_GETH_PORT of the geth). Run ./up.sh first (it must not have sent any transaction from the dev account yet: the builder is funded at nonce 0).
set -euo pipefail
cd "$(dirname "$0")"
RUNDLER_IMAGE="alchemyplatform/rundler@sha256:ffdc5fca2d5566152af6fe96f88c50a4cf22ce88852bb626c591d3e8ea426178" # v0.11.0
BUILDER_KEY="0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"   # public throw-away key (anvil #1)
GPORT="${BUNKER_TEST_GETH_PORT:-8746}"; NAME="${BUNKER_TEST_RUNDLER_NAME:-bunker-rundler-r1c}"
RPC_PORT="${BUNKER_TEST_RUNDLER_PORT:-3046}"; POOL_PORT="${BUNKER_TEST_RUNDLER_POOL_PORT:-50146}"; BUILDER_PORT="${BUNKER_TEST_RUNDLER_BUILDER_PORT:-50147}"; METRICS_PORT="${BUNKER_TEST_RUNDLER_METRICS_PORT:-8146}"
docker rm -f "$NAME" >/dev/null 2>&1 || true
BUNKER_GETH_PORT="$GPORT" node ../../../../tests/recovery/env/fund-builder.mjs
docker run -d --name "$NAME" --network host -e RUST_LOG=info "$RUNDLER_IMAGE" node --network dev --node_http "http://127.0.0.1:$GPORT" --enabled_entry_points v0.9 \
  --signer.private_keys "$BUILDER_KEY" --rpc.host 127.0.0.1 --rpc.port "$RPC_PORT" --rpc.api eth,rundler --rpc.corsdomain '*' \
  --pool.host 127.0.0.1 --pool.port "$POOL_PORT" --builder.host 127.0.0.1 --builder.port "$BUILDER_PORT" --metrics.host 127.0.0.1 --metrics.port "$METRICS_PORT" >/dev/null
for i in $(seq 1 60); do curl -s "localhost:$RPC_PORT/health" | grep -q ok && break; sleep 1; done
curl -s "localhost:$RPC_PORT/health" | grep -q ok || { echo "rundler did not come up" >&2; docker logs "$NAME" 2>&1 | tail -20 >&2; exit 1; }
echo "rundler up: http://127.0.0.1:$RPC_PORT (container $NAME)"

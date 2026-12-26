#!/usr/bin/env bash
# Own geth dev chain for the browser tests (same pinned image and genesis as tests/bundler/env), CORS enabled for the app test; a second plain instance without CORS
# is provided by the test itself (a tiny node proxy), not by geth. Defaults: container bunker-geth-r1c on 127.0.0.1:8746; override with BUNKER_TEST_GETH_NAME,
# BUNKER_TEST_GETH_PORT (and BUNKER_TEST_GETH_AUTHPORT) to run next to another checkout. BUNKER_TEST_MINER_GASPRICE (wei, default 100000000) sets geth's minimum miner tip: the R3b
# fee-replacement test relies on it so that a transaction with a tiny tip stays PENDING in the real mempool (and can then be replaced there).
set -euo pipefail
cd "$(dirname "$0")"
NAME="${BUNKER_TEST_GETH_NAME:-bunker-geth-r1c}"; PORT="${BUNKER_TEST_GETH_PORT:-8746}"; AUTH="${BUNKER_TEST_GETH_AUTHPORT:-$((PORT + 1))}"
GETH_IMAGE="ethereum/client-go@sha256:052f659141f5683e2574c37d3115c8aa4eb0e0262fa18e222262aaadc24728ab"   # Geth 1.17.11-stable
GENESIS="$(cd ../../../../tests/bundler/env && pwd)/genesis.json"
RPC=http://127.0.0.1:$PORT
MINER=(--miner.gasprice "${BUNKER_TEST_MINER_GASPRICE:-100000000}")   # 0.1 gwei minimum miner tip (default here): a transaction with a 1 wei tip stays pending
./down.sh >/dev/null 2>&1 || true
docker volume create "$NAME-data" >/dev/null
docker run --rm -v "$NAME-data":/data -v "$GENESIS:/genesis.json:ro" "$GETH_IMAGE" init --datadir /data /genesis.json >/dev/null 2>&1
docker run -d --name "$NAME" --network host -v "$NAME-data":/data "$GETH_IMAGE" --dev --datadir /data \
  --http --http.addr 127.0.0.1 --http.port "$PORT" --http.api eth,net,web3,debug,txpool --http.vhosts '*' --http.corsdomain '*' --rpc.allow-unprotected-txs \
  --nodiscover --maxpeers 0 --verbosity 3 --miner.gaslimit 30000000 --dev.period 1 "${MINER[@]}" --authrpc.port "$AUTH" >/dev/null
for i in $(seq 1 60); do curl -s -X POST $RPC -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' | grep -q 0x539 && break; sleep 1; done
echo "geth up on $RPC"

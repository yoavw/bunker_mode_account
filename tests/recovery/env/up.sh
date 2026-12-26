#!/usr/bin/env bash
# Starts the recovery-core dev chain: its OWN geth container `bunker-geth-rec` on 127.0.0.1:8646 (chain id 1337, Prague, canonical EntryPoint v0.9.0 in genesis),
# the same pinned image and genesis as tests/bundler/env. It never touches the containers `bunker-geth` / `bunker-rundler` or their ports (8545 / 3000), and uses
# its own volume. Optional BUNKER_GETH_MINER_GASPRICE (wei) sets the miner's minimum tip: a transaction with a lower tip is accepted by the pool but never mined (R5a: real pending / replacement tests). No bundler: the tests submit handleOps from a plain EOA. --http.corsdomain '*' lets a browser page on another origin read it (loopback only).
set -euo pipefail
cd "$(dirname "$0")"
GETH_IMAGE="ethereum/client-go@sha256:052f659141f5683e2574c37d3115c8aa4eb0e0262fa18e222262aaadc24728ab"     # Geth 1.17.11-stable (as tests/bundler/env/up.sh)
GENESIS="$PWD/../../bundler/env/genesis.json"
NAME="${BUNKER_GETH_NAME:-bunker-geth-rec}"; PORT="${BUNKER_GETH_PORT:-8646}"; AUTH_PORT="${BUNKER_GETH_AUTH_PORT:-8651}"; P2P_PORT="${BUNKER_GETH_P2P_PORT:-30646}"
RPC=http://127.0.0.1:$PORT
./down.sh >/dev/null 2>&1 || true
docker volume create "$NAME-data" >/dev/null
docker run --rm -v "$NAME-data":/data -v "$GENESIS:/genesis.json:ro" "$GETH_IMAGE" init --datadir /data /genesis.json >/dev/null 2>&1
docker run -d --name "$NAME" --network host -v "$NAME-data":/data "$GETH_IMAGE" --dev --datadir /data \
  --http --http.addr 127.0.0.1 --http.port "$PORT" --http.api eth,net,web3,debug,txpool --http.vhosts '*' --http.corsdomain '*' --rpc.allow-unprotected-txs \
  --authrpc.port "$AUTH_PORT" --port "$P2P_PORT" --nodiscover --maxpeers 0 --verbosity 3 --miner.gaslimit 30000000 --dev.period 1 ${BUNKER_GETH_MINER_GASPRICE:+--miner.gasprice $BUNKER_GETH_MINER_GASPRICE} >/dev/null
for i in $(seq 1 60); do curl -s -X POST $RPC -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' | grep -q 0x539 && break; sleep 1; done
curl -s -X POST $RPC -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' | grep -q 0x539 || { echo "geth did not come up" >&2; exit 1; }
echo "recovery dev chain up: $RPC (container $NAME)"

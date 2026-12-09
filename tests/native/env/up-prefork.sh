#!/usr/bin/env bash
# A chain WITHOUT EIP-8141 (geth 1.17.11 --dev, Prague): used to show that the native opcodes fail closed before activation. Same RPC port as the 8141 client (stop that one first).
set -euo pipefail
cd "$(dirname "$0")"
bash down.sh; docker rm -f bunker-geth-prefork >/dev/null 2>&1 || true; docker volume rm -f bunker-geth-prefork-data >/dev/null 2>&1 || true
GETH_IMAGE="ethereum/client-go@sha256:052f659141f5683e2574c37d3115c8aa4eb0e0262fa18e222262aaadc24728ab"
docker volume create bunker-geth-prefork-data >/dev/null
docker run --rm -v bunker-geth-prefork-data:/data -v "$PWD/../../bundler/env/genesis.json:/genesis.json:ro" "$GETH_IMAGE" init --datadir /data /genesis.json >/dev/null 2>&1
docker run -d --name bunker-geth-prefork --network host -v bunker-geth-prefork-data:/data "$GETH_IMAGE" --dev --datadir /data --http --http.addr 127.0.0.1 --http.port 8545 --http.api eth,net,web3,debug,txpool --http.vhosts '*' --nodiscover --maxpeers 0 --miner.gaslimit 30000000 --dev.period 1 >/dev/null
for i in $(seq 1 60); do curl -s -X POST localhost:8545 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' | grep -q 0x539 && break; sleep 1; done
echo "pre-EIP-8141 chain up on http://127.0.0.1:8545"

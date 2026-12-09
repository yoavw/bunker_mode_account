#!/usr/bin/env bash
# Starts the reproducible bundler environment: geth dev chain (chain id 1337, Prague, canonical EntryPoint v0.9.0 + SenderCreator +
# system contracts in genesis) and Rundler in its NORMAL (safe) mode: no --unsafe, no unsafe fallback, default mempool.
# Images are pinned by digest. Needs docker. Ports: geth 8545, rundler 3000 (host network, loopback only).
set -euo pipefail
cd "$(dirname "$0")"
GETH_IMAGE="ethereum/client-go@sha256:052f659141f5683e2574c37d3115c8aa4eb0e0262fa18e222262aaadc24728ab"     # Geth 1.17.11-stable
RUNDLER_IMAGE="alchemyplatform/rundler@sha256:ffdc5fca2d5566152af6fe96f88c50a4cf22ce88852bb626c591d3e8ea426178" # v0.11.0
BUILDER_KEY="0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"   # public throw-away key (anvil #1)
RPC=http://127.0.0.1:8545
./down.sh >/dev/null 2>&1 || true
docker pull "$GETH_IMAGE" >/dev/null; docker pull "$RUNDLER_IMAGE" >/dev/null
docker volume create bunker-geth-data >/dev/null
docker run --rm -v bunker-geth-data:/data -v "$PWD/genesis.json:/genesis.json:ro" "$GETH_IMAGE" init --datadir /data /genesis.json >/dev/null 2>&1
docker run -d --name bunker-geth --network host -v bunker-geth-data:/data "$GETH_IMAGE" --dev --datadir /data \
  --http --http.addr 127.0.0.1 --http.port 8545 --http.api eth,net,web3,debug,txpool --http.vhosts '*' --rpc.allow-unprotected-txs \
  --nodiscover --maxpeers 0 --verbosity 3 --miner.gaslimit 30000000 --dev.period 1 >/dev/null
for i in $(seq 1 60); do curl -s -X POST $RPC -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' | grep -q 0x539 && break; sleep 1; done
node fund.mjs
docker run -d --name bunker-rundler --network host -e RUST_LOG=info "$RUNDLER_IMAGE" node --network dev --node_http $RPC --enabled_entry_points v0.9 \
  --signer.private_keys "$BUILDER_KEY" --rpc.host 127.0.0.1 --rpc.port 3000 --rpc.api eth,rundler >/dev/null
for i in $(seq 1 60); do curl -s localhost:3000/health | grep -q ok && break; sleep 1; done
curl -s -X POST localhost:3000 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_supportedEntryPoints","params":[]}'; echo
echo "environment up: geth $RPC, rundler http://127.0.0.1:3000"

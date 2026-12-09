#!/usr/bin/env bash
# EIP-8141 execution client for protocol-semantic tests: reth, image built for ethpandaops bogota-devnet-2 (frames devnet-2, EIP-8141 spec f1bcca1b).
# `reth node --dev` produces a block per second; Bogota (frame transactions) is active from genesis. Loopback only (host network): RPC 8545.
set -euo pipefail
cd "$(dirname "$0")"
IMAGE="ethpandaops/reth@sha256:dd00cefcf2ed3c3bcc3cc16d955cdfb283d759b9075ef08f2c6d312080228602"   # ethpandaops/reth:bogota-devnet-2, reth 2.11.0-dev, commit 9886f25201af45c6cc157952a7853592acb0f8bc (2026-12-02); digest recorded in docs/native/NATIVE_FEASIBILITY.md
docker rm -f bunker-reth8141 >/dev/null 2>&1 || true
docker volume rm -f bunker-reth8141-data >/dev/null 2>&1 || true
docker run -d --name bunker-reth8141 --network host -v "$PWD/genesis.json:/genesis.json:ro" -v bunker-reth8141-data:/data --entrypoint reth "$IMAGE" \
  node --dev --dev.block-time 1s --chain /genesis.json --datadir /data --http --http.addr 127.0.0.1 --http.port 8545 \
  --http.api eth,net,web3,debug,txpool,rpc --builder.gaslimit 300000000 --disable-discovery --port 30399 --authrpc.port 8651 >/dev/null
for i in $(seq 1 60); do curl -s -X POST localhost:8545 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' | grep -q 0x539 && break; sleep 1; done
echo "reth (EIP-8141 devnet-2) up on http://127.0.0.1:8545"

#!/usr/bin/env bash
# Deploys the CURRENT bunker implementation + factory to the dev chain through the canonical CREATE2 deployer (idempotent: the second run changes
# nothing), verifies the on-chain bytes against the build, deploys the test assets, and records the addresses under .bunker-dev/.
# Run from the repository root with the dev chain up. Needs: forge, node, jq, python3 (for verify-deployment.sh). The dev funder key is PUBLIC.
set -euo pipefail
cd "$(dirname "$0")/../.."
RPC=${RPC:-http://127.0.0.1:8545}
KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
node tests/bundler/env/install-create2-deployer.mjs
(cd contracts && forge script script/Deploy.s.sol --rpc-url "$RPC" --broadcast --private-key "$KEY" 2>&1 | grep -E "SUCCESSFUL|No transactions|Error|error" || true)
(cd contracts && bash script/verify-deployment.sh "$RPC" Deploy.s.sol SimpleBunkerModeAccount)
node tests/wallet/dev-tools.mjs register

# Environment for the local-dev-chain end-to-end procedure (docs/HARDWARE_E2E.md).  Usage:  source tests/wallet/hw-env.sh ledger|trezor|software
# Run it from the repository root, once in every terminal you use. It defines shell functions and variables only; it changes nothing on disk.
_HW_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export BUNKER_REPO="$_HW_ROOT"
case "${1:-}" in ledger|trezor|software) ;; *) echo "usage: source tests/wallet/hw-env.sh ledger|trezor|software" >&2; return 1 2>/dev/null || exit 1;; esac
export HW_SIGNER="$1"
export BUNKER_HOME="$BUNKER_REPO/.bunker-dev/$HW_SIGNER"          # one state directory per device
export RPC=http://127.0.0.1:8545 BUNDLER=http://127.0.0.1:3000 CHAIN_ID=1337
export SINK=0x000000000000000000000000000000000000cafe            # an address that only receives test transfers
export FACTORY="$(cat "$BUNKER_REPO/.bunker-dev/factory.txt" 2>/dev/null || true)"
export DEV_FUNDER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80   # PUBLIC well-known dev-chain key; never use it anywhere else
bunker()        { node "$BUNKER_REPO/packages/cli/dist/src/main.js" "$@"; }
bunker-verify() { node "$BUNKER_REPO/packages/verifier/dist/src/cli.js" "$@"; }
bunker-recover(){ node "$BUNKER_REPO/packages/recovery/dist/src/main.js" "$@"; }
devtools()      { node "$BUNKER_REPO/tests/wallet/dev-tools.mjs" "$@"; }
export -f bunker bunker-verify bunker-recover devtools 2>/dev/null || true
if [ "$HW_SIGNER" = software ]; then   # rehearsal only: a TEST mnemonic in memory, no device
  export BUNKER_TEST_MNEMONIC="test test test test test test test test test test test junk" BUNKER_INSECURE_SOFTWARE_SEED=1
fi
echo "signer=$HW_SIGNER  state=$BUNKER_HOME  factory=${FACTORY:-<not deployed yet: run bash tests/wallet/dev-setup.sh, then source this file again>}"

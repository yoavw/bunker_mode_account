# Environment for the INTERACTIVE SOFTWARE-SIGNER test (docs/SOFTWARE_E2E.md).  Usage, from the repository root, in every terminal you use:
#     source tests/wallet/sw-env.sh interactive        (give the profile EXPLICITLY: with no argument a sourced script sees the shell's current positional
#                                                       parameters ($1 from an earlier `set --`), which can silently select another profile)
# State directory .bunker-dev/sw-<profile>; disposable mnemonic .bunker-dev/sw-<profile>.mnemonic (created by tests/wallet/gen-mnemonic.mjs).
# This file only defines variables and shell functions. The mnemonic is read into the environment variable BUNKER_TEST_MNEMONIC (never printed).
# The software signer is refused by the CLI on any chain id other than a local dev chain.
_SW_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
unset ACCOUNT EOA   # never keep the previous profile's account/EOA when switching to one that is not initialised yet
export BUNKER_REPO="$_SW_ROOT" SW_PROFILE="${1:-${SW_PROFILE:-interactive}}"
export BUNKER_HOME="$BUNKER_REPO/.bunker-dev/sw-$SW_PROFILE"
_SW_MN="$BUNKER_REPO/.bunker-dev/sw-$SW_PROFILE.mnemonic"
export RPC=http://127.0.0.1:8545 BUNDLER=http://127.0.0.1:3000 CHAIN_ID=1337 SINK=0x000000000000000000000000000000000000cafe
export DEV_FUNDER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80   # PUBLIC well-known dev-chain key; never use it anywhere else
for _n in factory implementation reverter token nft multi; do
  _v="$(cat "$BUNKER_REPO/.bunker-dev/$_n.txt" 2>/dev/null || true)"; export "$(echo $_n | tr a-z A-Z)=$_v"
done
unset _n _v
if [ -r "$_SW_MN" ]; then
  BUNKER_TEST_MNEMONIC="$(grep -v '^#' "$_SW_MN" | head -1)"; export BUNKER_TEST_MNEMONIC BUNKER_INSECURE_SOFTWARE_SEED=1
else
  unset BUNKER_TEST_MNEMONIC; echo "NOTE: no mnemonic yet for profile '$SW_PROFILE': run  node tests/wallet/gen-mnemonic.mjs $SW_PROFILE  then source this file again" >&2
fi
if [ -f "$BUNKER_HOME/config.v2.json" ] || [ -f "$BUNKER_HOME/config.json" ]; then ACCOUNT="$(node "$BUNKER_REPO/packages/cli/dist/src/main.js" account 2>/dev/null || true)"; export ACCOUNT; EOA="$(node "$BUNKER_REPO/packages/cli/dist/src/main.js" eoa address 2>/dev/null || true)"; export EOA; fi
bunker()         { node "$BUNKER_REPO/packages/cli/dist/src/main.js" "$@"; }
bunker-verify()  { node "$BUNKER_REPO/packages/verifier/dist/src/cli.js" "$@"; }
bunker-recover() { node "$BUNKER_REPO/packages/recovery/dist/src/main.js" "$@"; }
devtools()       { node "$BUNKER_REPO/tests/wallet/dev-tools.mjs" "$@"; }
lasthash()       { bunker ops --porcelain | awk '{h=$1} END{print h}'; }   # hash of the most recent operation in the journal
activeidx()      { bunker keys list --active "$1" 2>/dev/null | awk '{print $1}'; }                       # activeidx normal|emergency : key indices of the ACTIVE keys
keyaddr()        { bunker keys list --role "$1" --key "$2" 2>/dev/null; }                                  # keyaddr normal|emergency N : the address of that key
signedhashes()   { bunker ops --porcelain | awk '$2=="signed"{print $1}'; }               # operations that are signed and not yet resolved
lastsigner()     { bunker ops --porcelain | awk '{s=$3} END{print s}'; }                    # signing key of the most recent operation
lasttx()         { node -e "const e=require('fs').readFileSync(process.env.BUNKER_HOME+'/journal.jsonl','utf8').trim().split('\\n').map(JSON.parse).filter(x=>x.type==='submit.attempt'&&x.data.txHash).pop(); console.log(e?e.data.txHash:'')"; }  # hash of the most recent outer transaction
# wipe the WALLET state of this profile (journal, config, submission EOA key); the mnemonic file is kept so the same disposable seed can be reused
sw-reset-state() { rm -rf "$BUNKER_HOME" && echo "removed $BUNKER_HOME (mnemonic kept)"; unset ACCOUNT EOA; }
export -f bunker bunker-verify bunker-recover devtools sw-reset-state lasthash keyaddr activeidx signedhashes lastsigner lasttx 2>/dev/null || true
echo "profile=$SW_PROFILE  state=$BUNKER_HOME  factory=${FACTORY:-<run dev-setup first>}  mnemonic=$([ -r "$_SW_MN" ] && echo present || echo MISSING)  account=${ACCOUNT:-<not deployed>}"

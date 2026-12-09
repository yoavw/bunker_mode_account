#!/usr/bin/env bash
# Bytecode reproducibility: clean-builds twice (cache and out removed) and compares the runtime/creation code hashes of the deployable contracts,
# then prints the deterministic addresses. Run from contracts/ (the deploy scripts under script/native are optional). Needs forge (version printed). The result is the same for anyone with the same
# pinned submodules, solc 0.8.28 (via_ir, optimizer 1,000,000 runs, evm cancun, bytecode_hash none) and foundry.toml.
set -euo pipefail
cd "$(dirname "$0")/.."
hashes() {
  forge build --force >/dev/null 2>&1
  for c in SimpleBunkerModeAccount $(ls src/native/*.sol 2>/dev/null | sed -n 's#src/native/\(Native[A-Za-z]*Account\)\.sol#\1#p') BunkerAccountFactory; do
    f="out/$c.sol/$c.json"
    printf '%s runtime=%s creation=%s\n' "$c" "$(jq -r .deployedBytecode.object "$f" | tr -d '\n' | xargs -I{} cast keccak {})" "$(jq -r .bytecode.object "$f" | tr -d '\n' | xargs -I{} cast keccak {})"
  done
}
echo "forge: $(forge --version | head -1)"; echo "solc pinned in foundry.toml: $(grep solc_version foundry.toml)"
rm -rf out cache; A=$(hashes); rm -rf out cache; B=$(hashes)
echo "$A"
[ "$A" = "$B" ] && echo "REPRODUCIBLE: two clean builds produce identical code hashes" || { echo "NOT REPRODUCIBLE"; echo "$B"; exit 1; }
echo "submodules:"; git submodule status | sed 's/^/  /'
for sc in script/Deploy.s.sol script/native/DeployNative.s.sol; do
  echo "$sc:"; forge script "$sc" --sig 'predictImplementation()' 2>&1 | grep -E "Return|0x" | tail -1 || true
  forge script "$sc" --sig 'predictFactory()' 2>&1 | grep -E "Return|0x" | tail -1 || true
done

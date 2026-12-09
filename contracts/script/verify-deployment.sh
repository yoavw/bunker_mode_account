#!/usr/bin/env bash
# Verifies a deployment made by script/Deploy.s.sol (or script/native/DeployNative.s.sol): for the implementation and the factory it fetches the on-chain
# runtime code, masks the immutable regions listed in the compiler artifact (the implementation embeds the EntryPoint address), and requires equality with
# the locally built `deployedBytecode`; it also requires that the code sits at the address the script PREDICTS (CREATE2, fixed salts).
# Usage: script/verify-deployment.sh <rpc-url> <Deploy.s.sol|native/DeployNative.s.sol> <AccountContract>   (run from contracts/ after `forge build`; needs forge, cast, jq, python3)
set -euo pipefail
cd "$(dirname "$0")/.."
RPC=$1; SCRIPT=$2; ACCT=$3
pred() { forge script "script/$SCRIPT" --sig "$1()" 2>&1 | grep -Eo '0x[0-9a-fA-F]{40}' | tail -1; }
check() { # name address artifact
  python3 - "$1" "$2" "$3" "$RPC" <<'PY'
import json, subprocess, sys
name, addr, art, rpc = sys.argv[1:5]
a = json.load(open(art))
local = bytearray.fromhex(a["deployedBytecode"]["object"][2:])
chain = bytearray.fromhex(subprocess.check_output(["cast", "code", addr, "--rpc-url", rpc]).decode().strip()[2:])
masked = 0
for refs in a["deployedBytecode"].get("immutableReferences", {}).values():
    for r in refs:
        for i in range(r["start"], r["start"] + r["length"]):
            local[i] = 0; chain[i] = 0; masked += 1
ok = bytes(local) == bytes(chain)
print(f"{name:34s} {addr}  code {len(chain)} bytes, {masked} immutable bytes masked: {'MATCH' if ok else 'MISMATCH'}")
sys.exit(0 if ok else 1)
PY
}
IMPL=$(pred predictImplementation); FACT=$(pred predictFactory)
check "$ACCT (implementation)" "$IMPL" "out/$ACCT.sol/$ACCT.json"
check "BunkerAccountFactory" "$FACT" "out/BunkerAccountFactory.sol/BunkerAccountFactory.json"
echo "code hashes: implementation $(cast codehash "$IMPL" --rpc-url "$RPC")  factory $(cast codehash "$FACT" --rpc-url "$RPC")"

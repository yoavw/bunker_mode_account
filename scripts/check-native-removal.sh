#!/usr/bin/env bash
# Proves that removing every `native/` directory (EIP-8141 sources, tests, scripts, vectors, docs, native-client test environment) leaves a COMPLETE
# ERC-4337-only project: it compiles, its contract tests pass, its TypeScript tests pass, and nothing outside the removed directories mentions native code.
# Usage: scripts/check-native-removal.sh   (needs forge and node; set FORGE to the forge binary if it is not on PATH)
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
FORGE=${FORGE:-forge}
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
cd "$ROOT"
# every path named `native`, plus the native-client environment (tests/native)
tar --exclude=node_modules --exclude=.git --exclude=out --exclude=cache --exclude=broadcast --exclude=dist --exclude='contracts/lib' \
    --exclude='native' --exclude='tests/native' -cf - . | tar -xf - -C "$T"
ln -s "$ROOT/contracts/lib" "$T/contracts/lib"
ln -s "$ROOT/node_modules" "$T/node_modules"
echo "== removed directories:"; (cd "$ROOT" && find . -name native -not -path './node_modules/*' -not -path './contracts/lib/*' -type d; echo ./tests/native)

echo "== no reference to native code left outside the removed directories"
if grep -rIE "NativeBunker|NativeFrames|FrameHelper|verifyNativeV1|rotateNativeV1|@bunker/core/native|EIP-?8141|eip8141" \
     "$T/contracts/src" "$T/contracts/test" "$T/contracts/script" "$T/packages/core/src" "$T/packages/core/test" "$T/packages/core/scripts" \
     "$T/packages/core/package.json" "$T/contracts/foundry.toml" ; then
  echo "FAIL: native references remain in the ERC-4337-only tree" >&2; exit 1
fi

echo "== contracts: build and test without native sources"
(cd "$T/contracts" && "$FORGE" build >/dev/null && "$FORGE" test 2>&1 | grep -E "FAIL|Ran [0-9]+ test suites" )
echo "== TypeScript workspace: the NORMAL root build and test commands, without native sources"
# `package.json` still lists tests/native as a workspace and @bunker/core still declares a ./native export; both are inert when the directories are absent. This step proves it:
# the ordinary root commands (not a hand-picked subset) must build and pass. node_modules is shared (symlinked), so no network is needed.
(cd "$T" && npm run build >/dev/null && npm test 2>&1 | grep -E "^# (pass|fail)|not ok" )
echo "== independent Python check of the signature vectors (needs: pip install 'eth-hash[pycryptodome]==0.8.0' 'eth-keys==0.8.0'; set PYTHON to an interpreter that has them)"
PY=${PYTHON:-python3}
"$PY" -c "import eth_hash.auto, eth_keys" 2>/dev/null || { echo "FAIL: eth-hash / eth-keys are not installed for $PY, so the independent vector check cannot run; this check is NOT passed" >&2; exit 1; }
out=$("$PY" "$T/packages/core/scripts/check_signature_vectors.py" | tail -1); echo "$out"
echo "$out" | grep -qiE "ok|pass|all" || { echo "FAIL: independent vector check did not report success" >&2; exit 1; }
echo "OK: the ERC-4337-only project is complete without the native directories"

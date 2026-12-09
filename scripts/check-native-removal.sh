#!/usr/bin/env bash
# Proves that the ERC-4337-only project (every EIP-8141 `native/` directory removed) is COMPLETE and INDEPENDENT of the native components, in a genuinely ISOLATED copy:
#   1. copies only the TRACKED files (git ls-files) minus every native path, plus the pinned submodule working trees; no untracked file, no build output, no node_modules
#   2. adjusts the declarations that mention native code (root `workspaces`, @bunker/core `exports`) and regenerates the lockfile for the reduced workspace
#      set, then proves that every remaining package is locked at EXACTLY the version/integrity/resolution of the original lockfile
#   3. performs a CLEAN `npm ci` in the copy (nothing is symlinked from the original tree)
#   4. proves that workspace resolution cannot escape the copy (every @bunker/* link and every resolution lands inside it)
#   5. builds and tests the normal way (root `npm run build`, `npm test`, forge build/test) and runs the independent Python signature-vector check
# Usage: scripts/check-native-removal.sh   Needs: git, node/npm (network for the clean install), forge (set FORGE if not on PATH),
#        python3 with `eth-hash[pycryptodome]==0.8.0` and `eth-keys==0.8.0` (set PYTHON to an interpreter that has them). Must be run from a git checkout with submodules.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
FORGE=${FORGE:-forge}; PYTHON=${PYTHON:-python3}
T=$(mktemp -d); LIST=$(mktemp)
trap 'rm -rf "$T" "$LIST"' EXIT
cd "$ROOT"

echo "== 1. isolated copy: tracked files only, every native path removed"
git ls-files -z | grep -zvE '(^|/)native(/|$)|^contracts/lib(/|$)' > "$LIST" || true
tar --null -T "$LIST" -cf - | tar -xf - -C "$T"
# the pinned submodules are required dependencies: copy their working trees (no .git), after proving they are at the commits this repository pins
mkdir -p "$T/contracts/lib"
for d in $(git ls-files -s contracts/lib | awk '$1==160000{print $4}'); do
  want=$(git ls-files -s "$d" | awk '{print $2}'); have=$(git -C "$d" rev-parse HEAD)
  [ "$want" = "$have" ] || { echo "FAIL: submodule $d is at $have, the repository pins $want" >&2; exit 1; }
  mkdir -p "$T/$d"; tar --exclude=.git -cf - -C "$d" . | tar -xf - -C "$T/$d"
done
echo "removed paths:"; git ls-files | grep -E '(^|/)native(/|$)' | sed -E 's#(^.*/native)/.*#\1#; s#^(tests/native)/.*#\1#' | sort -u
if find "$T" -path "$T/contracts/lib" -prune -o \( -name node_modules -o -name dist -o -name out -o -name cache \) -print | grep -q .; then echo "FAIL: build output or node_modules leaked into the copy" >&2; exit 1; fi

echo "== 2. declarations: root workspaces and @bunker/core exports; lockfile regenerated"
cd "$T"
node -e '
const fs = require("fs");
const root = JSON.parse(fs.readFileSync("package.json", "utf8"));
root.workspaces = root.workspaces.filter((w) => !/(^|\/)native(\/|$)/.test(w));
fs.writeFileSync("package.json", JSON.stringify(root, null, 2) + "\n");
const core = JSON.parse(fs.readFileSync("packages/core/package.json", "utf8"));
for (const k of Object.keys(core.exports ?? {})) if (/native/.test(k) || /native/.test(JSON.stringify(core.exports[k]))) delete core.exports[k];
fs.writeFileSync("packages/core/package.json", JSON.stringify(core, null, 2) + "\n");
'
cp package-lock.json "$LIST.orig-lock"
# the lockfile still lists each removed workspace (its directory and the node_modules link to its package name): drop exactly those entries, then let npm re-validate
# and prune the lockfile against the reduced workspace set (`--package-lock-only`: no installation, no network beyond metadata)
ROOT="$ROOT" node -e '
const fs = require("fs"), path = require("path");
const orig = JSON.parse(fs.readFileSync(path.join(process.env.ROOT, "package.json"), "utf8")).workspaces.filter((w) => /(^|\/)native(\/|$)/.test(w));
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
for (const w of orig) {
  const name = JSON.parse(fs.readFileSync(path.join(process.env.ROOT, w, "package.json"), "utf8")).name;
  delete lock.packages[w]; delete lock.packages["node_modules/" + name];
}
fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
'
npm install --package-lock-only --ignore-scripts --no-audit --no-fund >/dev/null
node -e '
const fs = require("fs");
const a = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).packages, b = JSON.parse(fs.readFileSync("package-lock.json", "utf8")).packages;
let bad = [];
for (const [k, v] of Object.entries(b)) {
  if (!k || v.link || (k.startsWith("packages/") || k.startsWith("tests/"))) continue;          // workspace members themselves
  const o = a[k]; if (!o) { bad.push(`NEW package ${k}`); continue; }
  for (const f of ["version", "resolved", "integrity"]) if (o[f] !== v[f]) bad.push(`${k}: ${f} changed`);
}
if (/native/.test(Object.keys(b).join("\n"))) bad.push("a native workspace is still in the lockfile");
if (bad.length) { console.error("FAIL: the regenerated lockfile is not the original one minus the native workspace:\n" + bad.join("\n")); process.exit(1); }
console.log(`lockfile OK: ${Object.keys(b).length} entries, every remaining package locked exactly as in the original lockfile`);
' "$LIST.orig-lock"
rm -f "$LIST.orig-lock"

echo "== 3. clean dependency installation (no symlinks to the original tree)"
npm ci --include=dev --no-audit --no-fund >/dev/null
[ ! -L node_modules ] || { echo "FAIL: node_modules is a symlink" >&2; exit 1; }

echo "== 4. workspace resolution stays inside the isolated copy"
node -e '
const fs = require("fs"), path = require("path");
const T = fs.realpathSync(process.cwd()); const inside = (p) => { const r = fs.realpathSync(p); return r === T || r.startsWith(T + path.sep); };
let n = 0, bad = [];
for (const d of fs.readdirSync("node_modules/@bunker")) { n++; if (!inside(path.join("node_modules/@bunker", d))) bad.push(`node_modules/@bunker/${d} -> ${fs.realpathSync(path.join("node_modules/@bunker", d))}`); }
for (const w of fs.readdirSync("packages")) {
  const pj = JSON.parse(fs.readFileSync(path.join("packages", w, "package.json"), "utf8"));
  for (const dep of Object.keys({ ...pj.dependencies, ...pj.devDependencies }).filter((x) => x.startsWith("@bunker/"))) {
    // Node resolution of a bare name looks in packages/<w>/node_modules, then the root node_modules: find the directory exactly as it would, and follow links
    const cand = [path.resolve("packages", w, "node_modules", dep), path.resolve("node_modules", dep)].find((c) => fs.existsSync(c));
    if (!cand) { bad.push(`${w} -> ${dep}: not installed`); continue; }
    n++; if (!inside(cand)) bad.push(`${w} -> ${dep} resolves to ${fs.realpathSync(cand)}`);
  }
}
if (bad.length) { console.error("FAIL: workspace resolution escapes the isolated tree:\n" + bad.join("\n")); process.exit(1); }
console.log(`${n} workspace links/resolutions checked, all inside ${T}`);
'

echo "== 5. no reference to native code in the code, tests and declarations of the ERC-4337-only tree"
# docs and README legitimately describe the optional native extension. tests/bundler/e2e keeps an optional IMPL=native selector (artifact names, a lazily loaded import); it is
# smoke-tested below instead of scanned.
if grep -rIE "NativeBunker|NativeFrames|FrameHelper|verifyNativeV1|rotateNativeV1|@bunker/core/native|EIP-?8141|eip8141" \
     contracts/src contracts/test contracts/script contracts/foundry.toml packages tests/wallet tests/extension tests/hardware tests/bundler/package.json tests/bundler/env package.json \
     --exclude-dir=node_modules --exclude="*.md" ; then
  echo "FAIL: native references remain in the ERC-4337-only tree" >&2; exit 1
fi

echo "== 6. contracts: build and test without native sources"
(cd contracts && "$FORGE" build >/dev/null && "$FORGE" test 2>&1 | tee "$LIST.forge" | grep -E "FAIL|Ran [0-9]+ test suites"; ! grep -qE "FAIL" "$LIST.forge"; rm -f "$LIST.forge")

echo "== 7. TypeScript workspace: the NORMAL root build and test commands, in the clean install"
npm run build >/dev/null
npm test 2>&1 | tee "$LIST.test" | grep -E "^# (pass|fail)|not ok"
! grep -qE "^# fail [1-9]|^not ok" "$LIST.test" || { echo "FAIL: unit tests failed" >&2; exit 1; }
rm -f "$LIST.test"
node --input-type=module -e "await import('./tests/bundler/e2e/lib.mjs'); console.log('tests/bundler/e2e/lib.mjs loads without native components')" 

echo "== 8. independent Python check of the signature vectors (pip install 'eth-hash[pycryptodome]==0.8.0' 'eth-keys==0.8.0')"
"$PYTHON" -c "import eth_hash.auto, eth_keys" 2>/dev/null || { echo "FAIL: eth-hash / eth-keys are not installed for $PYTHON, so the independent vector check cannot run; this check is NOT passed" >&2; exit 1; }
out=$("$PYTHON" packages/core/scripts/check_signature_vectors.py | tail -1); echo "$out"
echo "$out" | grep -q "signature vectors OK" || { echo "FAIL: independent vector check did not report success" >&2; exit 1; }
echo "OK: the ERC-4337-only project is complete and isolated: clean install, build, tests and independent vector check pass without any native component"

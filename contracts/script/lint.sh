#!/usr/bin/env bash
# Solidity linting, kept SEPARATE from `forge build` (foundry.toml sets lint_on_build = false because forge 1.10's post-build lint step crashes on
# one optional Yul helper under the optional native sources and makes `forge build` exit 1 although compilation succeeded).
# `forge lint` run on its own does not crash. Usage (from contracts/):  bash script/lint.sh [paths...]   (default: src script test)
# Prints a summary by lint id and the findings in the production sources; exits non-zero only if forge lint itself fails.
set -euo pipefail
cd "$(dirname "$0")/.."
paths=("$@"); [ ${#paths[@]} -eq 0 ] && paths=(src script test)
out=$(forge lint "${paths[@]}" 2>&1) || { echo "$out"; echo "forge lint FAILED"; exit 1; }
echo "$out" | grep -oE "(warning|note|error)\[[a-z-]+\]" | sort | uniq -c | sort -rn || true
echo "---- findings in production sources (src/, excluding native/):"
echo "$out" | grep -E "^\s*╭▸ src/" | grep -v "src/native/" | sed "s/^ *╭▸ //" | sort | uniq -c || true
echo "---- findings by file (all):"
echo "$out" | grep -E "╭▸" | sed "s/^ *╭▸ //; s/:[0-9]*:[0-9]*$//" | sort | uniq -c | sort -rn | head -12
